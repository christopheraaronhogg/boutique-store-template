CREATE TABLE square_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  environment TEXT NOT NULL,
  token_sealed TEXT NOT NULL,
  merchant_id TEXT,
  business_name TEXT,
  location_id TEXT NOT NULL,
  location_name TEXT,
  webhook_id TEXT NOT NULL,
  signature_key_sealed TEXT NOT NULL,
  connected_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE square_pending (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  environment TEXT NOT NULL,
  token_sealed TEXT NOT NULL,
  merchant_id TEXT,
  business_name TEXT,
  choices TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
