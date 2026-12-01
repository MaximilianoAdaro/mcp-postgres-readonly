// Loaded by the `preload` of `bunfig.toml` before any test.
//
// The suite's database is `db-test` of `compose.yaml` (or the CI service,
// which uses the same port). `DATABASE_URL_TEST` changes it; `DATABASE_URL` is
// never read here: the suite drops and recreates schemas, and that one may be
// a real database.
const port = process.env.TEST_PG_PORT || "54329"
const testUrl =
  process.env.DATABASE_URL_TEST ||
  `postgresql://postgres:postgres@127.0.0.1:${port}/test`

// A badly edited URL must not drop schemas on a remote database. If the test
// Postgres runs in another container of the same Docker network, its name is
// declared on purpose in TEST_PG_TRUSTED_HOST.
const host = new URL(testUrl).hostname
const localHosts = ["127.0.0.1", "localhost", "::1", "[::1]"]
const trustedHost = process.env.TEST_PG_TRUSTED_HOST
if (!localHosts.includes(host) && host !== trustedHost) {
  throw new Error(
    `The test database points at '${host}', which is not this machine: refusing to run.`,
  )
}

process.env.DATABASE_URL_TEST = testUrl
