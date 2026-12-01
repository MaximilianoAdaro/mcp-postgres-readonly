import { describe, expect, test } from "bun:test"
import { assertSingleSelect, GuardError } from "../src/guard"

describe("assertSingleSelect acepta un único SELECT", () => {
  const validos = [
    "select 1",
    "SELECT * FROM shop.customers;",
    "  \n with recent as (select 1) select * from recent",
    "(select 1) union (select 2)",
    "select ';' as semicolon",
    "select 'it''s; fine'",
    "select 1 -- ; drop table x",
    "select /* ; delete from t */ 1",
    "select /* anidado /* ; */ ; */ 1",
    "select $$a; b$$",
    "select $tag$a; $$ b$tag$",
    'select "a;b" from t',
    "select E'a\\'; b'",
    "-- comentario inicial\nselect 1",
    "select $1::int;  ",
  ]
  for (const sql of validos) {
    test(JSON.stringify(sql), () => {
      expect(() => assertSingleSelect(sql)).not.toThrow()
    })
  }
})

describe("assertSingleSelect rechaza todo lo demás", () => {
  const invalidos: [string, RegExp][] = [
    ["", /empty/i],
    ["   ", /empty/i],
    ["-- sólo un comentario", /empty/i],
    [";", /empty/i],
    ["select 1; select 2", /single statement/i],
    ["select 1; drop table shop.customers", /single statement/i],
    ["select 1;;select 2", /single statement/i],
    ["commit; delete from shop.customers", /single statement/i],
    ["select $$ $$; delete from shop.customers", /single statement/i],
    ["select 'it''s'; delete from shop.customers", /single statement/i],
    ["select E'\\''; delete from shop.customers", /single statement/i],
    ["delete from shop.customers", /only SELECT/i],
    ["update shop.customers set full_name = 'x'", /only SELECT/i],
    ["insert into shop.customers default values", /only SELECT/i],
    ["drop table shop.customers", /only SELECT/i],
    ["truncate shop.customers", /only SELECT/i],
    ["/* select */ delete from shop.customers", /only SELECT/i],
    ["explain select 1", /only SELECT/i],
    ["(analyze) select 1", /only SELECT/i],
    ["set statement_timeout = 0", /only SELECT/i],
    ["show server_version", /only SELECT/i],
    ["begin", /only SELECT/i],
    ["selectx 1", /only SELECT/i],
    ["copy shop.customers to stdout", /only SELECT/i],
    ["select 'sin cerrar", /unterminated/i],
    ["select /* sin cerrar", /unterminated/i],
    ["select $q$ sin cerrar", /unterminated/i],
    ['select "sin cerrar', /unterminated/i],
  ]
  for (const [sql, mensaje] of invalidos) {
    test(JSON.stringify(sql), () => {
      expect(() => assertSingleSelect(sql)).toThrow(GuardError)
      expect(() => assertSingleSelect(sql)).toThrow(mensaje)
    })
  }
})
