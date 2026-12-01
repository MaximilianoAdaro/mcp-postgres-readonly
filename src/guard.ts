// Filtro de texto previo a la base: deja pasar un único SELECT (o WITH ...
// SELECT) y nada más. Es defensa en profundidad, no la garantía: la garantía es
// la transacción READ ONLY de `db.ts`. Por eso no intenta entender SQL (un
// `WITH x AS (DELETE ...)` pasa por acá y lo frena Postgres); sólo saca del
// medio comentarios y literales para que un `;` adentro de un string no cuente
// como separador y uno afuera sí.

export class GuardError extends Error {
  override name = "GuardError"
}

// Postgres acepta letras no ASCII en identificadores y en el tag de `$tag$`.
const IDENT = /[A-Za-z0-9_$\P{ASCII}]/u
const DOLLAR_TAG = /^\$(?:[A-Za-z_\P{ASCII}][A-Za-z0-9_\P{ASCII}]*)?\$/u

/**
 * Devuelve el SQL con comentarios, strings, identificadores citados y bloques
 * `$tag$...$tag$` reemplazados por un espacio. Lo que queda es sólo la
 * estructura: palabras clave, nombres sin citar y puntuación.
 */
function skeleton(sql: string): string {
  let out = ""
  let i = 0
  while (i < sql.length) {
    const c = sql.charAt(i)
    const next = sql.charAt(i + 1)

    if (c === "-" && next === "-") {
      const fin = sql.indexOf("\n", i)
      i = fin === -1 ? sql.length : fin
      out += " "
      continue
    }

    if (c === "/" && next === "*") {
      // Los comentarios de bloque de Postgres se anidan.
      let profundidad = 1
      i += 2
      while (i < sql.length && profundidad > 0) {
        if (sql.startsWith("/*", i)) {
          profundidad += 1
          i += 2
        } else if (sql.startsWith("*/", i)) {
          profundidad -= 1
          i += 2
        } else {
          i += 1
        }
      }
      if (profundidad > 0) throw new GuardError("Unterminated block comment.")
      out += " "
      continue
    }

    if (c === "'") {
      // E'...' admite escapes con barra; el string común sólo duplica comillas.
      const previo = sql.charAt(i - 1)
      const conEscapes =
        (previo === "e" || previo === "E") && !IDENT.test(sql.charAt(i - 2))
      i = skipQuoted(sql, i, "'", conEscapes)
      out += " "
      continue
    }

    if (c === '"') {
      i = skipQuoted(sql, i, '"', false)
      out += " "
      continue
    }

    // `$tag$`, pero no `$1` (parámetro) ni un `$` en medio de un identificador.
    if (c === "$" && !IDENT.test(sql.charAt(i - 1))) {
      const tag = DOLLAR_TAG.exec(sql.slice(i))?.[0]
      if (tag !== undefined) {
        const fin = sql.indexOf(tag, i + tag.length)
        if (fin === -1)
          throw new GuardError("Unterminated dollar-quoted string.")
        i = fin + tag.length
        out += " "
        continue
      }
    }

    out += c
    i += 1
  }
  return out
}

function skipQuoted(
  sql: string,
  inicio: number,
  comilla: string,
  conEscapes: boolean,
): number {
  let i = inicio + 1
  while (i < sql.length) {
    const c = sql.charAt(i)
    if (conEscapes && c === "\\") {
      i += 2
    } else if (c === comilla) {
      // Comilla duplicada: sigue siendo el mismo literal.
      if (sql.charAt(i + 1) !== comilla) return i + 1
      i += 2
    } else {
      i += 1
    }
  }
  throw new GuardError(
    comilla === "'"
      ? "Unterminated string literal."
      : "Unterminated quoted identifier.",
  )
}

/** Lanza `GuardError` si `sql` no es exactamente una sentencia SELECT. */
export function assertSingleSelect(sql: string): void {
  // Los `;` del final son ruido habitual; cualquier otro separa sentencias.
  const cuerpo = skeleton(sql).replace(/[\s;]+$/, "")
  if (cuerpo.trim() === "") throw new GuardError("The SQL statement is empty.")
  if (cuerpo.includes(";")) {
    throw new GuardError(
      "Only a single statement is allowed: remove the ';' and send one SELECT.",
    )
  }
  // `(SELECT ...) UNION (SELECT ...)` también es un SELECT.
  const primera = /^[\s(]*([A-Za-z_]+)/.exec(cuerpo)?.[1]?.toLowerCase()
  const sigue = cuerpo.replace(/^[\s(]*[A-Za-z_]+/, "").charAt(0)
  const esPalabra = sigue === "" || !IDENT.test(sigue)
  if ((primera !== "select" && primera !== "with") || !esPalabra) {
    throw new GuardError(
      "Only SELECT statements (optionally starting with WITH) are allowed.",
    )
  }
}
