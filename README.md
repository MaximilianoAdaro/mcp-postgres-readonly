# mcp-postgres-readonly

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server for any Postgres
database. Point it at a connection string and an AI agent (Claude Desktop, Claude Code, or any MCP
client) can explore the schema and answer questions with SQL, without being able to change a row.

TypeScript on Bun, the official `@modelcontextprotocol/sdk` over stdio, Zod-typed inputs, and a
test suite that runs against a real Postgres.

## The five tools

| Tool | Input | What it returns |
| --- | --- | --- |
| `list_tables` | `schema?` | Tables and views in the allowed schemas, with kind, estimated row count and comment. |
| `describe_table` | `table`, `schema?` | Columns (type, nullability, default), primary key, foreign keys with what they reference, and indexes. |
| `query` | `sql`, `limit?` (default 100, max 1000) | The rows of one read-only `SELECT`, as JSON. |
| `sample_rows` | `table`, `schema?`, `limit?` (default 10, max 100) | The first rows of a table, to see what the data looks like. |
| `explain` | `sql` | The execution plan of a `SELECT` (`EXPLAIN`, never `ANALYZE`): planned, not executed. |

`query` and `sample_rows` answer with the same shape:

```json
{
  "columns": ["status", "n"],
  "rows": [{ "status": "paid", "n": "3" }, { "status": "pending", "n": "2" }],
  "row_count": 2,
  "truncated": false,
  "truncated_by": null
}
```

`bigint` and `numeric` come back as strings (no precision loss), timestamps as ISO 8601, `bytea`
as `\x` hex. A failure comes back as a tool error the agent can read and act on, with the Postgres
error code:

```
Postgres error 25006: cannot execute nextval() in a read-only transaction
```

## Safety model

Each layer below has a test in [`tests/safety.test.ts`](tests/safety.test.ts) that fails if the
layer is removed.

1. **Read-only transaction.** Every statement, including the server's own catalog queries, runs
   inside `BEGIN TRANSACTION READ ONLY` and is always rolled back. This is the real guarantee:
   Postgres itself rejects `INSERT`/`UPDATE`/`DELETE`/DDL, `SELECT ... FOR UPDATE`,
   `SELECT ... INTO`, sequence changes, and a `DELETE` hidden inside a CTE.
2. **One statement per call, enforced by the wire protocol.** SQL from the agent is sent with
   Postgres's extended query protocol, which refuses more than one statement per message. A
   `COMMIT; DELETE ...` cannot step out of the read-only transaction.
3. **Text filter before the database.** Input that is not a single `SELECT` (or `WITH ... SELECT`)
   is rejected without a round trip. The filter understands comments, string literals, quoted
   identifiers and dollar quoting, so a `;` inside a string is fine and one outside is not. It is
   defense in depth; layers 1 and 2 hold without it.
4. **Statement timeout.** `statement_timeout` is set for the transaction only, so a slow query is
   cancelled by Postgres and the pooled connection is left as it was.
5. **Schema allowlist.** `MCP_PG_SCHEMAS` (default `public`) limits what the tools can see.
   `list_tables`, `describe_table` and `sample_rows` refuse anything else. For free SQL, the server
   asks Postgres for the plan first and refuses it if it reads a table outside the allowlist; that
   covers unqualified names, subqueries, CTEs and views. `search_path` is set to the allowlist.
6. **Safe identifiers.** `sample_rows` looks the table up in the catalog by exact name, passed as a
   parameter, and builds its SQL from the catalog's answer with quoted identifiers.
7. **Result caps.** Rows are read through a cursor and stop at the row limit or at
   `MCP_PG_MAX_BYTES`, whichever comes first. A cut result says so: `"truncated": true` and
   `"truncated_by": "rows" | "bytes"`.
8. **The connection string stays private.** It is read from `DATABASE_URL` only, never logged, and
   error messages are redacted before they reach the agent.

### What this does not replace

Give the server a database role that can only `SELECT` what the agent should see. The role is the
boundary; the layers above are there for when something else goes wrong. Two things only the role
can stop: functions with side effects that Postgres allows in a read-only transaction (for example
`pg_terminate_backend` or advisory locks, when the role may call them), and a function that reads
another schema internally, which the plan check cannot see.

```sql
CREATE ROLE mcp_readonly LOGIN PASSWORD 'choose-one';
GRANT CONNECT ON DATABASE mydb TO mcp_readonly;
GRANT USAGE ON SCHEMA public TO mcp_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO mcp_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO mcp_readonly;
```

Other limits worth knowing: with the allowlist on, `pg_catalog` and `information_schema` are
refused in free SQL unless you list them; a view is refused when it reads a table outside the
allowlist; and two result columns with the same name collapse into one, so alias them.

## Setup

Requires [Bun](https://bun.sh) 1.4 or later and a Postgres database (tested on Postgres 18).

```bash
git clone https://github.com/MaximilianoAdaro/mcp-postgres-readonly.git
cd mcp-postgres-readonly
bun install
```

To try it with sample data, load the demo schema (`shop`: customers, orders, order items) into a
scratch database. It drops and recreates the `shop` schema:

```bash
psql "$DATABASE_URL" -f demo/seed.sql
```

The demo tables live in the `shop` schema, so set `MCP_PG_SCHEMAS=shop` in the configuration
below when you try it; with the default `public`, `list_tables` comes back empty.

### Claude Desktop

Add the server to `claude_desktop_config.json` (Settings, Developer, Edit Config) and restart
Claude Desktop:

```json
{
  "mcpServers": {
    "postgres-readonly": {
      "command": "bun",
      "args": ["/absolute/path/to/mcp-postgres-readonly/src/index.ts"],
      "env": {
        "DATABASE_URL": "postgresql://mcp_readonly:choose-one@127.0.0.1:5432/mydb",
        "MCP_PG_SCHEMAS": "public"
      }
    }
  }
}
```

If Claude Desktop cannot find `bun`, use its absolute path (`which bun`) as `command`.

### Claude Code

```bash
claude mcp add postgres-readonly \
  -e DATABASE_URL=postgresql://mcp_readonly:choose-one@127.0.0.1:5432/mydb \
  -e MCP_PG_SCHEMAS=public \
  -- bun /absolute/path/to/mcp-postgres-readonly/src/index.ts
```

Then ask something like "which customers have more than one paid order?" and watch it call
`list_tables`, `describe_table` and `query`.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | required | `postgres://` or `postgresql://` connection string. The only source of credentials. |
| `MCP_PG_SCHEMAS` | `public` | Comma-separated schema allowlist. The first one is the default for `describe_table` and `sample_rows`. |
| `MCP_PG_STATEMENT_TIMEOUT_MS` | `5000` | Per-statement timeout, in milliseconds. |
| `MCP_PG_MAX_BYTES` | `262144` | Maximum size of the rows one call returns, in bytes of JSON. |
| `MCP_PG_SSL` | unset | TLS mode: `disable`, `require` or `verify-full`. Unset, the `sslmode` in `DATABASE_URL` decides. See [Connection options](#connection-options). |
| `MCP_PG_SSL_CA_FILE` | unset | Path to a PEM bundle of the CA(s) to trust with `MCP_PG_SSL=verify-full`. |
| `MCP_PG_POOL_MAX` | `4` | Maximum number of connections the server opens (1 to 100). |
| `MCP_PG_CONNECT_TIMEOUT_S` | `10` | Seconds to wait for a connection before giving up (1 to 300). |

All of them are read and validated in one place, [`src/config.ts`](src/config.ts); the server
refuses to start on an invalid value and names the variable without printing it.

## Connection options

Each behaviour in this section has a test against a real server: TLS in
[`tests/tls.test.ts`](tests/tls.test.ts), which runs against a Postgres that only accepts TLS and
whose certificate is signed by a private CA, and the rest in
[`tests/connection.test.ts`](tests/connection.test.ts).

### TLS: `MCP_PG_SSL`

| Value | Encrypts | Verifies the server | Use it for |
| --- | --- | --- | --- |
| `disable` | no | no | A database on the same machine or on a network you fully trust. |
| `require` | yes | no | Encryption when you cannot get the CA. It accepts any certificate, so it does not stop someone who can intercept the connection. |
| `verify-full` | yes | certificate chain and hostname | Anything that crosses a network you do not control. |

`verify-full` trusts the public CAs bundled with Bun (the Mozilla list). For a server whose
certificate comes from a private CA, point `MCP_PG_SSL_CA_FILE` at a PEM file with that CA; it can
hold several certificates. With `MCP_PG_SSL_CA_FILE` set, only the CAs in that file are trusted.
The hostname in `DATABASE_URL` has to be one the certificate was issued for, so connect by name:
an IP address only works if the certificate lists it.

`MCP_PG_SSL_CA_FILE` is read at startup. If the file is missing or unreadable the server exits
with a message that names the variable. Setting it without `MCP_PG_SSL=verify-full` is also a
startup error, because the CA would not be used.

**The default is unset, on purpose.** Then the `sslmode` in `DATABASE_URL` decides, as it did
before this variable existed, and a URL without `sslmode` connects without TLS. A plain
`postgres://localhost` setup keeps working unchanged. A stricter default would break every local
database, and guessing the mode from the hostname would be a rule you could not see. For a
database that is not on your machine, set `MCP_PG_SSL=verify-full`.

**When `MCP_PG_SSL` is set, it wins over `sslmode` in the URL**, in both directions:
`MCP_PG_SSL=disable` with `?sslmode=require` connects without TLS, and `MCP_PG_SSL=verify-full`
with `?sslmode=require` verifies.

If you rely on the URL alone, this is what the driver ([postgres.js](https://github.com/porsager/postgres)
3.4) does with it, which is not what `psql` does:

- `sslmode=require` encrypts and does not verify, like `MCP_PG_SSL=require`.
- `sslmode=prefer` and `sslmode=allow` encrypt without verifying, and `prefer` falls back to an
  unencrypted connection when the server does not offer TLS.
- `sslmode=verify-full` and `sslmode=verify-ca` both verify chain and hostname against the public
  CAs. There is no chain-only mode.
- `sslrootcert=/path` is not read. The CA only comes from `MCP_PG_SSL_CA_FILE`.
- Any parameter the driver does not know, such as `sslrootcert` or `channel_binding`, is sent to
  the server as a startup parameter. A stock Postgres refuses the connection with
  `unrecognized configuration parameter`. Remove such parameters from the URL.

### Pool, timeout and application name

- `MCP_PG_POOL_MAX` (default `4`) caps the connections the server opens. Each tool call holds one
  for the length of its transaction; further calls wait for a free one. Connections are opened on
  demand and closed after 30 seconds idle. Keep it below what your role or pooler allows.
- `MCP_PG_CONNECT_TIMEOUT_S` (default `10`) is how long a connection attempt may take. Raise it
  for a serverless database that has to wake up.
- Every session sets `application_name` to `mcp-postgres-readonly`, so a DBA can find it:
  `SELECT pid, state, query FROM pg_stat_activity WHERE application_name = 'mcp-postgres-readonly'`.
  An `application_name` parameter in `DATABASE_URL` replaces it.

The server connects on the first tool call, not at startup. A wrong TLS mode or CA shows up there,
as an error such as `Database unavailable (UNABLE_TO_VERIFY_LEAF_SIGNATURE)` or
`Postgres error 28000: no pg_hba.conf entry ... no encryption`, never with the connection string.

### Recipes for managed Postgres

Mode and CA source come from each provider's documentation, read in November 2026. None of these
was run against a live account of the provider; the same settings are tested here against a local
TLS server with a private CA.

**Neon** ([docs](https://neon.com/docs/connect/connect-securely)). Neon rejects connections
without TLS and recommends `verify-full`. Its certificates chain to Let's Encrypt's ISRG Root X1,
which Bun already trusts, so no CA file is needed.

```bash
DATABASE_URL=postgresql://user:password@ep-example-123456.us-east-2.aws.neon.tech/dbname
MCP_PG_SSL=verify-full
```

The connection string Neon shows ends in `?sslmode=require&channel_binding=require`. The driver
does not implement channel binding and forwards `channel_binding` as a startup parameter (see
above). Not confirmed: whether Neon's proxy accepts it. If the connection fails with
`unrecognized configuration parameter "channel_binding"`, remove it from the URL.

**Supabase** ([docs](https://supabase.com/docs/guides/platform/ssl-enforcement)). Supabase
accepts connections without TLS unless you turn on SSL enforcement, so set the mode yourself. Its
certificates come from Supabase's own CA: download it from the dashboard (Database Settings, SSL
Configuration; the docs' example file is `prod-ca-2021.crt`).

```bash
DATABASE_URL=postgresql://postgres:password@db.abcdefghijklmnop.supabase.co:5432/postgres
MCP_PG_SSL=verify-full
MCP_PG_SSL_CA_FILE=/absolute/path/to/prod-ca-2021.crt
```

The direct host is IPv6 unless the project has the IPv4 add-on; on an IPv4-only network use the
pooler string from the Connect dialog. Not confirmed: that the pooler presents a certificate from
the same CA, and this server running through the transaction-mode pooler (port 6543). It already
avoids named prepared statements, which that mode does not support.

**Amazon RDS** ([docs](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html)).
RDS signs with its own CAs. Download the
[global bundle](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem) (or your
Region's) and connect to the instance endpoint, which is the name in the certificate.

```bash
DATABASE_URL=postgresql://user:password@mydb.abc123xyz.us-east-1.rds.amazonaws.com:5432/dbname
MCP_PG_SSL=verify-full
MCP_PG_SSL_CA_FILE=/absolute/path/to/global-bundle.pem
```

`rds.force_ssl` is on by default from PostgreSQL 15, so there a connection without TLS is
refused. RDS Proxy uses certificates from AWS Certificate Manager, not the RDS bundle (per the
docs; not tested here).

**Self-hosted with a private CA.** `MCP_PG_SSL=verify-full`, `MCP_PG_SSL_CA_FILE` pointing at the
CA that signed the server certificate, and a hostname in the URL that is in the certificate's
subject alternative names. This is the case the test suite runs.

## Tests

The suite uses a real Postgres, no database mocks. It includes an end-to-end test that starts the
server as a child process and calls every tool over stdio with the SDK's client, the same way
Claude Desktop does.

```bash
bun run db:test:up    # two Postgres 18 in Docker: 127.0.0.1:54329, and a TLS-only one on :54330
bun run verify        # typecheck + lint + tests
bun run db:test:down
```

To use another database, set `DATABASE_URL_TEST`. The suite drops and recreates the `shop` and
`shop_internal` schemas, so it refuses any host that is not local.

The TLS-only server creates its CA and server certificate each time it starts
([`tests/tls/entrypoint.sh`](tests/tls/entrypoint.sh)). The private keys never leave the container;
the two public certificates the tests need are written to `tests/tls/out/`, which git ignores.

CI runs the same `verify` on every pull request, against both servers
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

## When to use something else

This server does one thing: read one Postgres database over stdio. It has no support for other
database engines, several databases in one process, SSH tunnels, client certificates or an HTTP
transport, and adding them is not the goal.

If you need those, use a general-purpose server. [DBHub](https://dbhub.ai/)
([bytebase/dbhub](https://github.com/bytebase/dbhub), MIT) connects to PostgreSQL, MySQL, MariaDB,
SQL Server, Oracle, ClickHouse and SQLite, takes several databases from one TOML file, runs over
stdio or HTTP, and has SSH tunnelling (keys, agent, `ProxyJump`), `sslmode` from `disable` to
`verify-full` with `sslrootcert` and client certificates, row limits and query timeouts. Its
read-only mode is a per-tool setting (`readonly = true` on `execute_sql`); for PostgreSQL its docs
describe a SQL parser check backed by a `BEGIN READ ONLY` transaction, and call the mode a
guardrail, not a permission boundary. That is the same position as this README: the database role
is the boundary.

What this project is for instead:

- **A server small enough to audit.** About a thousand lines of TypeScript in [`src/`](src), three
  runtime dependencies, read-only with no switch to turn that off.
- **Safety claims you can check.** Every layer of the [safety model](#safety-model) and every
  connection option above has a test that runs against a real Postgres.
- **A base for domain tools.** When raw SQL is too open for your agents, fork it and replace the
  five generic tools with ones shaped around your data, on the same read-only transaction, caps
  and tests.

## What a paid engagement adds

This repository is the Basic package: a read-only MCP server with up to five tools over one
Postgres database or REST API, typed inputs, tests, and a README with setup for Claude Desktop and
Claude Code. The same foundation extends to:

- **Standard:** more tools shaped around your domain instead of raw SQL, write operations behind
  an explicit confirmation step, and token authentication over HTTP so a team can share one server.
- **Premium:** OAuth, multi-tenant isolation, deployment to your infrastructure with monitoring,
  and an evaluation suite that measures how well agents actually use the tools.

## About

Built by Maxi Adaro, freelance software engineer. This project was built with AI assistance; every
line is reviewed and tested.

MIT License. See [`LICENSE`](LICENSE).
