-- BF_SERVER_INTEGRATION_ERRORS_v1 - one place for failures from SendGrid, Twilio, Microsoft email and SignNow.
CREATE TABLE IF NOT EXISTS integration_errors (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  silo         text NOT NULL DEFAULT 'BF',
  service      text NOT NULL,          -- sendgrid | twilio | microsoft | signnow
  kind         text NOT NULL,          -- e.g. send_failed, bounce, sms_undelivered, api_error
  message      text NOT NULL,
  target       text,                   -- the email, phone or document the failure was about
  context      jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  resolved_by  uuid
);
CREATE INDEX IF NOT EXISTS integration_errors_open_idx ON integration_errors (service, occurred_at DESC) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS integration_errors_time_idx ON integration_errors (occurred_at DESC);
