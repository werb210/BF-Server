-- BF_SERVER_TTS_RETIREMENT_v1 (Todd 2026-12-08) - OpenAI shuts off tts-1, tts-1-hd and gpt-4o-mini-tts on Jan 6 2027.
-- The phone receptionist's fixed lines are kept here once rendered, so callers keep hearing the same voice after
-- the models go away (the server reads this table before it asks for new speech). Idempotent.
CREATE TABLE IF NOT EXISTS reception_voice_audio (
  phrase_key text PRIMARY KEY,
  text_hash text NOT NULL,
  voice text NOT NULL,
  audio bytea NOT NULL,
  content_type text NOT NULL DEFAULT 'audio/mpeg',
  created_at timestamptz NOT NULL DEFAULT now()
);
