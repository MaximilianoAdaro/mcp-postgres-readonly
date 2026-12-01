// Lo carga el `preload` de `bunfig.toml` antes que cualquier test.
//
// La base de la suite es `db-test` de `compose.yaml` (o el servicio de CI, que
// usa el mismo puerto). `DATABASE_URL_TEST` la cambia; `DATABASE_URL` nunca se
// lee acá: la suite borra y recrea esquemas, y esa puede ser una base real.
const puerto = process.env.TEST_PG_PORT || "54329"
const urlTest =
  process.env.DATABASE_URL_TEST ||
  `postgresql://postgres:postgres@127.0.0.1:${puerto}/test`

// Una URL mal editada no puede borrarle esquemas a una base remota. Si el
// Postgres de test corre en otro contenedor de la misma red de Docker, su
// nombre se declara a propósito en TEST_PG_TRUSTED_HOST.
const host = new URL(urlTest).hostname
const locales = ["127.0.0.1", "localhost", "::1", "[::1]"]
const confiable = process.env.TEST_PG_TRUSTED_HOST
if (!locales.includes(host) && host !== confiable) {
  throw new Error(
    `La base de test apunta a '${host}', que no es esta máquina: me niego a correr.`,
  )
}

process.env.DATABASE_URL_TEST = urlTest
