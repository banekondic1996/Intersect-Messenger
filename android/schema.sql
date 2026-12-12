-- Intersect Messenger: D1 schema. No passwords here, only a hash of a hash.
CREATE TABLE IF NOT EXISTS users (
  username     TEXT PRIMARY KEY,
  is_admin     INTEGER NOT NULL DEFAULT 0,
  verifier     TEXT NOT NULL,          -- sha256(authToken). authToken itself is derived client-side and is unrelated to the AES key
  display_name TEXT,
  avatar       TEXT,                   -- small JPEG data URL (<= 60 KB)
  created_at   INTEGER NOT NULL
);

-- Rows exist only until the receiver acknowledges them. Everything in body is AES-GCM ciphertext (base64).
CREATE TABLE IF NOT EXISTS messages (
  id         TEXT PRIMARY KEY,
  conv       TEXT NOT NULL,            -- the non-admin username that owns the conversation
  from_admin INTEGER NOT NULL,
  body       TEXT NOT NULL,
  r2_key     TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages (conv, from_admin, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_age ON messages (created_at);

CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  sub      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subs (username);

-- Admin multi-device delivery: a message to the admin is deleted only after every active admin device acked it.
CREATE TABLE IF NOT EXISTS devices (
  id        TEXT PRIMARY KEY,
  username  TEXT NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS acks (
  device TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  PRIMARY KEY (device, msg_id)
);

-- Server-side mute so muted chats never wake the phone. conv '*' = everything (admin only).
CREATE TABLE IF NOT EXISTS mutes (
  owner TEXT NOT NULL,
  conv  TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (owner, conv)
);

-- Google sign-in: one row per Google account (sub). pw_set = 0 while the chat still uses the username as its encryption password.
CREATE TABLE IF NOT EXISTS google_ids (
  sub      TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  pw_set   INTEGER NOT NULL DEFAULT 0
);
-- Server-issued login tokens (Google sign-in sessions). Only sha256(token) is stored.
CREATE TABLE IF NOT EXISTS tokens (
  username   TEXT NOT NULL,
  verifier   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (username, verifier)
);

-- Admin multi-device sync: a copy of what the admin sent, kept until every other active admin device has fetched it.
CREATE TABLE IF NOT EXISTS echoes (
  id         TEXT PRIMARY KEY,
  conv       TEXT NOT NULL,
  body       TEXT NOT NULL,
  r2_key     TEXT,
  created_at INTEGER NOT NULL
);

-- Small server-side key/value store (auto-generated Web Push keys live here when no VAPID secret is set).
CREATE TABLE IF NOT EXISTS fcm_tokens (
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fcm_user ON fcm_tokens (username);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- UnifiedPush endpoints of the Android app (optional alternative to Firebase)
CREATE TABLE IF NOT EXISTS up_endpoints (
  endpoint TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_up_user ON up_endpoints (username);
