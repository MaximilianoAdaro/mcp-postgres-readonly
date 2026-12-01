-- Demo schema: a minimal shop with FKs, to try out the five tools.
-- The suite loads it (tests/helpers.ts) and it works for trying the server by
-- hand:
--   psql "$DATABASE_URL" -f demo/seed.sql
-- WARNING: it drops and recreates the `shop` schema.
DROP SCHEMA IF EXISTS shop CASCADE;
CREATE SCHEMA shop;

CREATE TABLE shop.customers (
  id         integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  email      text NOT NULL UNIQUE,
  full_name  text NOT NULL,
  country    char(2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE shop.customers IS 'People who have placed at least one order';

CREATE TABLE shop.orders (
  id          integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  customer_id integer NOT NULL REFERENCES shop.customers (id),
  status      text NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled')),
  placed_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_customer_id_idx ON shop.orders (customer_id);
CREATE INDEX orders_status_idx ON shop.orders (status);

CREATE TABLE shop.order_items (
  order_id    integer NOT NULL REFERENCES shop.orders (id) ON DELETE CASCADE,
  line_no     integer NOT NULL,
  sku         text NOT NULL,
  quantity    integer NOT NULL CHECK (quantity > 0),
  unit_price  numeric(10, 2) NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

INSERT INTO shop.customers (email, full_name, country, created_at) VALUES
  ('ada@example.com',     'Ada Lovelace',     'GB', '2026-01-05T10:00:00Z'),
  ('grace@example.com',   'Grace Hopper',     'US', '2026-01-12T15:30:00Z'),
  ('linus@example.com',   'Linus Torvalds',   'FI', '2026-02-01T09:15:00Z'),
  ('barbara@example.com', 'Barbara Liskov',   'US', '2026-02-20T18:45:00Z'),
  ('edsger@example.com',  'Edsger Dijkstra',  'NL', '2026-03-03T08:00:00Z');

INSERT INTO shop.orders (customer_id, status, placed_at) VALUES
  (1, 'paid',      '2026-03-10T12:00:00Z'),
  (1, 'shipped',   '2026-03-18T12:00:00Z'),
  (2, 'paid',      '2026-03-20T12:00:00Z'),
  (2, 'cancelled', '2026-03-21T12:00:00Z'),
  (3, 'pending',   '2026-04-02T12:00:00Z'),
  (4, 'shipped',   '2026-04-05T12:00:00Z'),
  (4, 'paid',      '2026-04-09T12:00:00Z'),
  (5, 'pending',   '2026-04-11T12:00:00Z');

INSERT INTO shop.order_items (order_id, line_no, sku, quantity, unit_price) VALUES
  (1, 1, 'KEYBOARD-01', 1,  89.90),
  (1, 2, 'MOUSE-02',    2,  24.50),
  (2, 1, 'MONITOR-27',  1, 329.00),
  (3, 1, 'KEYBOARD-01', 1,  89.90),
  (3, 2, 'CABLE-USBC',  3,   9.99),
  (4, 1, 'WEBCAM-HD',   1,  59.00),
  (5, 1, 'MONITOR-27',  2, 329.00),
  (6, 1, 'MOUSE-02',    1,  24.50),
  (6, 2, 'CABLE-USBC',  2,   9.99),
  (7, 1, 'DOCK-TB4',    1, 219.00),
  (8, 1, 'KEYBOARD-01', 1,  89.90),
  (8, 2, 'WEBCAM-HD',   1,  59.00);

-- Without this `reltuples` stays at -1 and list_tables has no estimate.
ANALYZE shop.customers;
ANALYZE shop.orders;
ANALYZE shop.order_items;
