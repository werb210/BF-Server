-- BF_SERVER_BOARD_ORDER_TASK_REMINDERS_v1 (Todd 2026-12-01, HubSpot parity)
-- 1. Manual sort on the pipeline board: staff drag a card above or below another in the same column. The position
--    lives on the application; a card that changes stage loses its position and falls back to the normal order.
-- 2. Extra task reminders: a task can carry up to five more reminders besides its main one.

ALTER TABLE applications ADD COLUMN IF NOT EXISTS board_position double precision;
CREATE INDEX IF NOT EXISTS applications_board_position_idx ON applications (silo, pipeline_state, board_position)
  WHERE board_position IS NOT NULL;

CREATE OR REPLACE FUNCTION bf_clear_board_position() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.pipeline_state IS DISTINCT FROM OLD.pipeline_state THEN
    NEW.board_position := NULL;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS bf_clear_board_position_trg ON applications;
CREATE TRIGGER bf_clear_board_position_trg BEFORE UPDATE OF pipeline_state ON applications
  FOR EACH ROW EXECUTE FUNCTION bf_clear_board_position();

CREATE TABLE IF NOT EXISTS task_extra_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  remind_at timestamptz NOT NULL,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_extra_reminders_task_idx ON task_extra_reminders (task_id);
CREATE INDEX IF NOT EXISTS task_extra_reminders_due_idx ON task_extra_reminders (remind_at) WHERE sent_at IS NULL;
