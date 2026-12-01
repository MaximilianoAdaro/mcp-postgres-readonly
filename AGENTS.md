# AGENTS.md

mcp-postgres-readonly: a read-only MCP server over any Postgres database (five tools, stdio). It is
a public demo of a productized service, so the safety model in `README.md` is a promise: every
claim there has a test in `tests/safety.test.ts`.

## Learned User Preferences

- Never `any` or `as any`. Add only the code the task asks for: no extra validations, fields,
  refactors, tests or logs, and keep existing code unless told to remove it.
- Before calling a task done, run `bun run verify` (typecheck, lint, tests) and report the real
  output.

## Learned Workspace Facts

- **Stack:** Bun runs the TypeScript directly, no build. `@modelcontextprotocol/sdk` (stdio), Zod
  for inputs and config, `postgres` (postgres.js) as the driver.
- **Layout:** `src/server.ts` holds the MCP contract (names, descriptions, input schemas);
  `src/tools.ts` the five tools as plain functions; `src/db.ts` the read-only transaction and the
  row/byte caps; `src/guard.ts` the text filter; `src/catalog.ts` the `pg_catalog` reads;
  `src/errors.ts` what the agent sees on failure.
- **Every statement goes through `db.readOnly`** (`BEGIN TRANSACTION READ ONLY`, transaction-scoped
  `statement_timeout`, `ROLLBACK`). SQL written by the agent goes through `runCapped` or
  `runExtended`, never a bare `tx.unsafe(text)`: that one uses the simple protocol, which accepts
  several statements in one message.
- **Config:** `src/config.ts` (Zod) is the only reader of `process.env`; Biome's `noProcessEnv`
  enforces it in `src/`. A new variable goes in the schema, in `.env.example` and in the README.
  `DATABASE_URL` is never logged and never reaches a tool result (`safeMessage` redacts it).
- **stdout belongs to the protocol.** Anything the server prints goes to stderr.
- **Tests** run against a real Postgres, no mocks: `bun run db:test:up` once, then `bun run test`.
  The suite drops and recreates the `shop` and `shop_internal` schemas, so `tests/preload.ts`
  refuses a non-local `DATABASE_URL_TEST`. A change to a safety rule starts with its test in
  `tests/safety.test.ts`.
- **TLS tests** (`tests/tls.test.ts`) need `db-test-tls` of `compose.yaml`, a TLS-only Postgres
  that generates its CA and certificate at startup (`tests/tls/entrypoint.sh`) and writes the
  public certificates to `tests/tls/out/` (ignored by git). `db:test:up` starts both servers.
- **CI:** `.github/workflows/ci.yml` has one job, `verify`, with a Postgres 18 service and a step
  that starts `db-test-tls` with `docker compose`. It is the required check: keep its name.

## Language

README, tool names, tool descriptions and messages returned to the agent are in English. Code
comments, test titles and commits are in Rioplatense Spanish. Commits: `tipo: <asunto en español>`
(`feat`, `fix`, `docs`, `test`, `chore`), with the why in the body.
