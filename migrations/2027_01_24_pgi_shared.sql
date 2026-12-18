-- BI-only evidence. A source revision is immutable even after a lease expires.
CREATE TABLE IF NOT EXISTS pgi_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  silo text NOT NULL DEFAULT 'BI' CHECK (silo = 'BI'),
  source text NOT NULL CHECK (source IN ('linkedin_mail','linkedin_form','microsoft_bookings','pgi_page')),
  account text NOT NULL,
  external_id text NOT NULL,
  revision text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('acceptance_notice','message_notice','lead','created','updated','cancelled')),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  evidence jsonb NOT NULL,
  state text NOT NULL DEFAULT 'ready' CHECK (state IN ('review','ready','leased','delivered','dead','dismissed')),
  attempts int NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  reviewed_by uuid,
  reviewed_at timestamptz,
  resolution jsonb,
  delivered_at timestamptz,
  UNIQUE(source,account,external_id,revision)
);
CREATE INDEX IF NOT EXISTS pgi_events_due ON pgi_events(available_at,received_at) WHERE state IN ('ready','leased');
CREATE TABLE IF NOT EXISTS pgi_mail_consent (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  mailbox text NOT NULL UNIQUE,
  account text NOT NULL UNIQUE,
  granted_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE client_bookings ADD COLUMN IF NOT EXISTS pgi jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS pgi_same_slot ON client_bookings(lower(client_email),starts_at)
  WHERE pgi IS NOT NULL AND status = 'booked';
CREATE UNIQUE INDEX IF NOT EXISTS pgi_staff_slot ON client_bookings(staff_user_id,starts_at)
  WHERE pgi IS NOT NULL AND status = 'booked';
CREATE UNIQUE INDEX IF NOT EXISTS pgi_replacement ON client_bookings((pgi->>'previous'))
  WHERE pgi ? 'previous' AND status <> 'failed';

-- Publish only confirmed Graph bookings. The status change and evidence commit together.
CREATE OR REPLACE FUNCTION pgi_page_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE action text;
BEGIN
  IF NEW.graph_event_id IS NULL OR NEW.pgi->>'publish' IS DISTINCT FROM 'true' THEN RETURN NEW; END IF;
  IF OLD.graph_event_id IS NULL AND NEW.status = 'booked' THEN
    action := CASE WHEN NEW.pgi ? 'previous' THEN 'updated' ELSE 'created' END;
  ELSIF OLD.status = 'booked' AND NEW.status = 'cancelled' THEN
    action := 'cancelled';
  ELSE RETURN NEW;
  END IF;
  INSERT INTO pgi_events(source,account,external_id,revision,kind,occurred_at,evidence)
  VALUES ('pgi_page','pgi',NEW.id::text,action,action,now(),
          (NEW.pgi - 'publish') || jsonb_strip_nulls(jsonb_build_object(
            'start',NEW.starts_at,'duration',NEW.duration_min,'meeting',NEW.kind,
            'email',lower(NEW.client_email),'name',NEW.client_name,
            'phone',CASE WHEN NEW.kind='phone' THEN NEW.client_phone END)))
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS pgi_page_change ON client_bookings;
CREATE TRIGGER pgi_page_change AFTER UPDATE OF graph_event_id,status ON client_bookings
  FOR EACH ROW WHEN (NEW.pgi IS NOT NULL) EXECUTE FUNCTION pgi_page_change();

-- Reconnect required for PGI: requested OAuth scopes are not proof of grant.
ALTER TABLE linkedin_ads_connection ADD COLUMN IF NOT EXISTS grant_fingerprint text;
