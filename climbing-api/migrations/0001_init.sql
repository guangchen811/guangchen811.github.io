-- Climbing With Me: initial schema (Cloudflare D1 / SQLite).
-- Hao is not a row here: the admin is whoever signs in with ADMIN_EMAIL.

CREATE TABLE subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  first_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  -- pending -> active (after Confirm) -> paused / unsubscribed
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'paused', 'unsubscribed')),
  -- Long random secret used in every personal link. The email never appears in a URL.
  token TEXT NOT NULL UNIQUE,
  consented_at TEXT NOT NULL,
  confirmed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Local Berlin time, 'YYYY-MM-DDTHH:MM'. All times in the app are Europe/Berlin.
  starts_at TEXT NOT NULL,
  ends_at TEXT,
  kind TEXT NOT NULL DEFAULT 'gym' CHECK (kind IN ('gym', 'outdoor')),
  place_name TEXT NOT NULL,
  address TEXT,
  map_url TEXT,
  meeting_point TEXT,
  discipline TEXT,
  capacity INTEGER,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
  cancel_reason TEXT,
  notified_at TEXT,
  reminded_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX sessions_starts_at ON sessions (starts_at);

-- One row per friend per session; a second click overwrites the first.
-- No row means "hasn't answered".
CREATE TABLE responses (
  session_id INTEGER NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  subscriber_id INTEGER NOT NULL REFERENCES subscribers (id) ON DELETE CASCADE,
  answer TEXT NOT NULL CHECK (answer IN ('in', 'out')),
  note TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, subscriber_id)
);

-- Stops double sends and shows Hao what went out.
CREATE TABLE email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id INTEGER REFERENCES subscribers (id) ON DELETE CASCADE,
  session_id INTEGER REFERENCES sessions (id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('confirm', 'new', 'changed', 'cancelled', 'reminder', 'admin_login')),
  sent_at TEXT NOT NULL,
  provider_message_id TEXT
);

CREATE INDEX email_log_session ON email_log (session_id, type);
CREATE INDEX email_log_subscriber ON email_log (subscriber_id, type);

-- Small key/value store, e.g. the current invite code.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Single-use sign-in links for the admin.
CREATE TABLE admin_logins (
  nonce TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
