-- BF_SERVER_SCHEDULED_EMAIL_STATUS_v1 (Todd 2026-12-13) - a scheduled email showed "Sent" on the contact before it
-- went out. Tie each logged email to its scheduled send, so the timeline shows "Scheduled for ..." with Cancel.
ALTER TABLE crm_email_log ADD COLUMN IF NOT EXISTS scheduled_email_id uuid;
ALTER TABLE crm_email_log ADD COLUMN IF NOT EXISTS scheduled_for timestamptz;
CREATE INDEX IF NOT EXISTS crm_email_log_scheduled_idx ON crm_email_log (scheduled_email_id) WHERE scheduled_email_id IS NOT NULL;
-- Emails already scheduled before this change: link them by sender, subject and time.
UPDATE crm_email_log l SET scheduled_email_id = s.id, scheduled_for = s.send_at
  FROM scheduled_emails s
 WHERE l.scheduled_email_id IS NULL AND s.status = 'pending' AND l.owner_id = s.user_id
   AND l.subject = s.subject AND l.created_at BETWEEN s.created_at - interval '2 minutes' AND s.created_at + interval '2 minutes';
