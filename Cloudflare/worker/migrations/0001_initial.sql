-- Anonymail, Cloudflare edition: initial schema.

-- One row per alias, ever. Rows are never deleted, so an address is never reissued.
CREATE TABLE aliases (
  address            TEXT PRIMARY KEY,                -- lower-case local@domain
  domain             TEXT NOT NULL,
  user_id            TEXT NOT NULL,                   -- Cloudflare Access `sub`
  user_email         TEXT NOT NULL,                   -- for administrators reading the table
  note               TEXT,
  tag                TEXT,                            -- sent as X-Anonymail-Tag
  status             TEXT NOT NULL CHECK (status IN ('Active', 'Removed')),
  created_at         TEXT NOT NULL,                   -- ISO 8601 UTC
  expires_at         TEXT,                            -- ISO 8601 UTC; NULL = never
  removed_at         TEXT,
  removed_reason     TEXT CHECK (removed_reason IN ('user', 'expiry', 'admin')),
  received_count     INTEGER NOT NULL DEFAULT 0,
  rejected_count     INTEGER NOT NULL DEFAULT 0,      -- mail refused after removal or expiry
  last_received_at   TEXT,
  last_sender_domain TEXT
);
CREATE INDEX aliases_by_user ON aliases (user_id, created_at);
CREATE INDEX aliases_by_created ON aliases (created_at);
CREATE INDEX aliases_by_expiry ON aliases (expires_at) WHERE status = 'Active' AND expires_at IS NOT NULL;

-- The real inbox a user's aliases forward to: a Cloudflare Email Routing destination address.
CREATE TABLE destinations (
  user_id     TEXT PRIMARY KEY,
  user_email  TEXT NOT NULL,
  email       TEXT NOT NULL,
  cf_id       TEXT NOT NULL,                          -- Email Routing destination address ID
  verified_at TEXT,                                   -- NULL until the user clicks Cloudflare's link
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE audit (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL,
  actor   TEXT NOT NULL,                              -- user email, or 'system'
  action  TEXT NOT NULL,
  target  TEXT,
  outcome TEXT NOT NULL,
  detail  TEXT
);
CREATE INDEX audit_by_at ON audit (at);
