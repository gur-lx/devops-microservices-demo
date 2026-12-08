-- One schema per service: each service owns its own tables (database-per-service pattern).
-- Runs once, when the postgres volume is empty.

CREATE SCHEMA user_svc;
CREATE TABLE user_svc.users (
  id         SERIAL PRIMARY KEY,
  name       VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO user_svc.users (name) VALUES ('Alice'), ('Bob');

CREATE SCHEMA product_svc;
CREATE TABLE product_svc.products (
  id    SERIAL PRIMARY KEY,
  name  VARCHAR(100) NOT NULL UNIQUE,
  price NUMERIC(10,2) NOT NULL CHECK (price >= 0)
);
INSERT INTO product_svc.products (name, price) VALUES ('Keyboard', 29.99), ('Mouse', 14.99);

CREATE SCHEMA order_svc;
CREATE TABLE order_svc.orders (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL,            -- logical reference to user_svc.users (no cross-schema FK)
  product    VARCHAR(100) NOT NULL,
  quantity   INT NOT NULL CHECK (quantity > 0),
  status     VARCHAR(20) NOT NULL DEFAULT 'processing',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO order_svc.orders (user_id, product, quantity, status)
VALUES (1, 'Keyboard', 1, 'shipped'), (2, 'Mouse', 2, 'processing');

CREATE SCHEMA inventory_svc;
CREATE TABLE inventory_svc.inventory (
  id      SERIAL PRIMARY KEY,
  product VARCHAR(100) NOT NULL UNIQUE,
  stock   INT NOT NULL CHECK (stock >= 0)
);
INSERT INTO inventory_svc.inventory (product, stock) VALUES ('Keyboard', 120), ('Mouse', 85);

-- auth-service also creates this on startup (IF NOT EXISTS), so existing volumes get it too.
CREATE SCHEMA IF NOT EXISTS auth_svc;
CREATE TABLE IF NOT EXISTS auth_svc.accounts (
  id            SERIAL PRIMARY KEY,
  user_id       INT,                  -- logical reference to user_svc.users
  username      VARCHAR(30)  NOT NULL UNIQUE,
  full_name     VARCHAR(60),
  email         VARCHAR(254) NOT NULL UNIQUE,
  role          VARCHAR(20)  NOT NULL DEFAULT 'customer',
  password_hash VARCHAR(100) NOT NULL, -- bcrypt hash, never the plain password
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);
