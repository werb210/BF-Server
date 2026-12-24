-- BF_SERVER_TV_PAIRING_v1 (Todd 2026-12-23) - the Boreal Financial TV app pairs with this server directly (no Keystone
-- KS-Ops in between). The TV asks for a code, shows it, and an admin types it into Settings > Screens. Rows live ten
-- minutes; the screen token is cleared the moment the TV collects it. Idempotent.
CREATE TABLE IF NOT EXISTS tv_pairings (
  code text PRIMARY KEY,
  device_secret_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  screen_token text,
  collected_at timestamptz
);
CREATE INDEX IF NOT EXISTS tv_pairings_expires_idx ON tv_pairings (expires_at);
