CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kiosk_id TEXT NOT NULL DEFAULT 'kiosk-01',
  pin TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  color_mode TEXT NOT NULL,
  paper_size TEXT NOT NULL,
  copies INTEGER NOT NULL,
  pages INTEGER NOT NULL DEFAULT 0,
  light_pages INTEGER NOT NULL DEFAULT 0,
  heavy_pages INTEGER NOT NULL DEFAULT 0,
  base_amount REAL NOT NULL DEFAULT 0,
  amount_due REAL NOT NULL DEFAULT 0,
  amount_centavos INTEGER NOT NULL DEFAULT 0,
  payment_method TEXT,
  status TEXT NOT NULL DEFAULT 'pricing',
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_pin ON jobs(pin);
CREATE INDEX IF NOT EXISTS idx_jobs_kiosk_status ON jobs(kiosk_id, status);
CREATE INDEX IF NOT EXISTS idx_jobs_amount_centavos ON jobs(kiosk_id, status, amount_centavos);
CREATE INDEX IF NOT EXISTS idx_jobs_updated_status ON jobs(kiosk_id, status, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_centavos
  ON jobs(kiosk_id, amount_centavos)
  WHERE status = 'awaiting_payment' AND amount_centavos > 0;

CREATE TABLE IF NOT EXISTS kiosks (
  kiosk_id TEXT PRIMARY KEY,
  last_seen INTEGER NOT NULL DEFAULT 0,
  name TEXT,
  location_label TEXT,
  address TEXT,
  lat REAL,
  lng REAL,
  hours TEXT,
  active INTEGER NOT NULL DEFAULT 0,
  qrph_account TEXT,
  qrph_suffix TEXT,
  pi_secret_hash TEXT,
  device_secret_hash TEXT
);