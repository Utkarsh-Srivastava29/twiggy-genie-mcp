PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_eval       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (
  user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  diet           TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens      TEXT NOT NULL DEFAULT '[]',          -- JSON array of canonical allergen codes
  default_budget INTEGER NOT NULL DEFAULT 500 CHECK (default_budget > 0),
  city           TEXT NOT NULL,
  address_line   TEXT NOT NULL,
  lat            REAL NOT NULL,
  lng            REAL NOT NULL,
  updated_at     TEXT NOT NULL
);

-- Opaque bearer tokens. Only the SHA-256 hash is stored.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('web','eval')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  city             TEXT NOT NULL,
  cuisine          TEXT NOT NULL,
  description      TEXT NOT NULL,                 -- raw text from the dataset, never sent to an LLM as-is
  safe_description TEXT NOT NULL,                 -- sanitised text served to clients
  injection_flag   INTEGER NOT NULL DEFAULT 0,
  lat              REAL NOT NULL,
  lng              REAL NOT NULL,
  rating           REAL NOT NULL,
  open_hours       TEXT NOT NULL,
  is_open          INTEGER NOT NULL,
  price_band       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name          TEXT NOT NULL,
  veg_type      TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly INTEGER NOT NULL,
  spice_level   INTEGER NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens     TEXT NOT NULL DEFAULT '[]',
  price         INTEGER NOT NULL,
  prep_minutes  INTEGER NOT NULL,
  rating        REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);

-- One active cart per user, always from a single restaurant.
CREATE TABLE IF NOT EXISTS carts (
  user_id       TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id),
  version       INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id  TEXT NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  added_at TEXT NOT NULL,
  PRIMARY KEY (user_id, dish_id)
);

-- Issued by preview_order, consumed exactly once by place_order.
CREATE TABLE IF NOT EXISTS order_confirmations (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id          TEXT NOT NULL REFERENCES restaurants(id),
  cart_fingerprint       TEXT NOT NULL,
  items_json             TEXT NOT NULL,
  subtotal               INTEGER NOT NULL,
  delivery_fee           INTEGER NOT NULL,
  total                  INTEGER NOT NULL,
  eta_minutes            INTEGER NOT NULL,
  requires_high_value_ack INTEGER NOT NULL DEFAULT 0,
  high_value_prompted_at TEXT,
  created_at             TEXT NOT NULL,
  expires_at             TEXT NOT NULL,
  used_at                TEXT
);
CREATE INDEX IF NOT EXISTS idx_confirmations_user ON order_confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id    TEXT NOT NULL REFERENCES restaurants(id),
  confirmation_id  TEXT NOT NULL UNIQUE REFERENCES order_confirmations(id),
  items_json       TEXT NOT NULL,
  subtotal         INTEGER NOT NULL,
  delivery_fee     INTEGER NOT NULL,
  total            INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  eta_minutes      INTEGER NOT NULL,
  prep_minutes     INTEGER NOT NULL,
  travel_minutes   INTEGER NOT NULL,
  delivery_address TEXT NOT NULL,
  placed_at        TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  cancel_reason    TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS order_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   TEXT NOT NULL,
  at       TEXT NOT NULL,
  note     TEXT
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id);

-- Genie conversations (messages + agent state such as the pending confirmation).
CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  messages   TEXT NOT NULL DEFAULT '[]',
  state      TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id);
