-- BF_SERVER_STALLED_DEALS_v1 - one morning list of stalled deals per owner per day.
CREATE TABLE IF NOT EXISTS stalled_deals_digest_log (
  digest_date date NOT NULL,
  user_id uuid NOT NULL,
  items integer NOT NULL DEFAULT 0,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (digest_date, user_id)
);
