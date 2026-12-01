// Text filter ahead of the database: it lets through a single SELECT (or WITH
// ... SELECT) and nothing else. It is defense in depth, not the guarantee: the
// guarantee is the READ ONLY transaction in `db.ts`. That is why it does not
// try to understand SQL (a `WITH x AS (DELETE ...)` gets through here and
// Postgres stops it); it only strips comments and literals so that a `;`
// inside a string does not count as a separator and one outside does.

export class GuardError extends Error {
  override name = "GuardError"
}

// Postgres accepts non-ASCII letters in identifiers and in the tag of `$tag$`.
const IDENT = /[A-Za-z0-9_$\P{ASCII}]/u
const DOLLAR_TAG = /^\$(?:[A-Za-z_\P{ASCII}][A-Za-z0-9_\P{ASCII}]*)?\$/u

/**
 * Returns the SQL with comments, strings, quoted identifiers and
 * `$tag$...$tag$` blocks replaced by a space. What is left is only the
 * structure: keywords, unquoted names and punctuation.
 */
function skeleton(sql: string): string {
  let out = ""
  let i = 0
  while (i < sql.length) {
    const c = sql.charAt(i)
    const next = sql.charAt(i + 1)

    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i)
      i = end === -1 ? sql.length : end
      out += " "
      continue
    }

    if (c === "/" && next === "*") {
      // Postgres block comments nest.
      let depth = 1
      i += 2
      while (i < sql.length && depth > 0) {
        if (sql.startsWith("/*", i)) {
          depth += 1
          i += 2
        } else if (sql.startsWith("*/", i)) {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      if (depth > 0) throw new GuardError("Unterminated block comment.")
      out += " "
      continue
    }

    if (c === "'") {
      // E'...' allows backslash escapes; the plain string only doubles quotes.
      const previous = sql.charAt(i - 1)
      const withEscapes =
        (previous === "e" || previous === "E") && !IDENT.test(sql.charAt(i - 2))
      i = skipQuoted(sql, i, "'", withEscapes)
      out += " "
      continue
    }

    if (c === '"') {
      i = skipQuoted(sql, i, '"', false)
      out += " "
      continue
    }

    // `$tag$`, but not `$1` (parameter) nor a `$` in the middle of an
    // identifier.
    if (c === "$" && !IDENT.test(sql.charAt(i - 1))) {
      const tag = DOLLAR_TAG.exec(sql.slice(i))?.[0]
      if (tag !== undefined) {
        const end = sql.indexOf(tag, i + tag.length)
        if (end === -1)
          throw new GuardError("Unterminated dollar-quoted string.")
        i = end + tag.length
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
  start: number,
  quote: string,
  withEscapes: boolean,
): number {
  let i = start + 1
  while (i < sql.length) {
    const c = sql.charAt(i)
    if (withEscapes && c === "\\") {
      i += 2
    } else if (c === quote) {
      // Doubled quote: still the same literal.
      if (sql.charAt(i + 1) !== quote) return i + 1
      i += 2
    } else {
      i += 1
    }
  }
  throw new GuardError(
    quote === "'"
      ? "Unterminated string literal."
      : "Unterminated quoted identifier.",
  )
}

/** Throws `GuardError` if `sql` is not exactly one SELECT statement. */
export function assertSingleSelect(sql: string): void {
  // Trailing `;` are usual noise; any other one separates statements.
  const body = skeleton(sql).replace(/[\s;]+$/, "")
  if (body.trim() === "") throw new GuardError("The SQL statement is empty.")
  if (body.includes(";")) {
    throw new GuardError(
      "Only a single statement is allowed: remove the ';' and send one SELECT.",
    )
  }
  // `(SELECT ...) UNION (SELECT ...)` is a SELECT too.
  const firstWord = /^[\s(]*([A-Za-z_]+)/.exec(body)?.[1]?.toLowerCase()
  const nextChar = body.replace(/^[\s(]*[A-Za-z_]+/, "").charAt(0)
  const isWholeWord = nextChar === "" || !IDENT.test(nextChar)
  if ((firstWord !== "select" && firstWord !== "with") || !isWholeWord) {
    throw new GuardError(
      "Only SELECT statements (optionally starting with WITH) are allowed.",
    )
  }
}
