// Generated from schema.sql by scripts/gen-schema.mjs. The Worker applies it on first request, so a fresh deploy needs no manual database step.
export const SCHEMA = [
 "CREATE TABLE IF NOT EXISTS users ( username TEXT PRIMARY KEY, is_admin INTEGER NOT NULL DEFAULT 0, verifier TEXT NOT NULL, display_name TEXT, avatar TEXT, created_at INTEGER NOT NULL )",
 "CREATE TABLE IF NOT EXISTS messages ( id TEXT PRIMARY KEY, conv TEXT NOT NULL, from_admin INTEGER NOT NULL, body TEXT NOT NULL, r2_key TEXT, created_at INTEGER NOT NULL )",
 "CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages (conv, from_admin, created_at)",
 "CREATE INDEX IF NOT EXISTS idx_messages_age ON messages (created_at)",
 "CREATE TABLE IF NOT EXISTS push_subs ( endpoint TEXT PRIMARY KEY, username TEXT NOT NULL, sub TEXT NOT NULL )",
 "CREATE INDEX IF NOT EXISTS idx_push_user ON push_subs (username)",
 "CREATE TABLE IF NOT EXISTS devices ( id TEXT PRIMARY KEY, username TEXT NOT NULL, last_seen INTEGER NOT NULL )",
 "CREATE TABLE IF NOT EXISTS acks ( device TEXT NOT NULL, msg_id TEXT NOT NULL, PRIMARY KEY (device, msg_id) )",
 "CREATE TABLE IF NOT EXISTS mutes ( owner TEXT NOT NULL, conv TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (owner, conv) )",
 "CREATE TABLE IF NOT EXISTS google_ids ( sub TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pw_set INTEGER NOT NULL DEFAULT 0 )",
 "CREATE TABLE IF NOT EXISTS tokens ( username TEXT NOT NULL, verifier TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (username, verifier) )",
 "CREATE TABLE IF NOT EXISTS echoes ( id TEXT PRIMARY KEY, conv TEXT NOT NULL, body TEXT NOT NULL, r2_key TEXT, created_at INTEGER NOT NULL )",
 "CREATE TABLE IF NOT EXISTS fcm_tokens ( token TEXT PRIMARY KEY, username TEXT NOT NULL, created_at INTEGER NOT NULL )",
 "CREATE INDEX IF NOT EXISTS idx_fcm_user ON fcm_tokens (username)",
 "CREATE TABLE IF NOT EXISTS kv ( k TEXT PRIMARY KEY, v TEXT NOT NULL )",
 "CREATE TABLE IF NOT EXISTS up_endpoints ( endpoint TEXT PRIMARY KEY, username TEXT NOT NULL, created_at INTEGER NOT NULL )",
 "CREATE INDEX IF NOT EXISTS idx_up_user ON up_endpoints (username)"
];
