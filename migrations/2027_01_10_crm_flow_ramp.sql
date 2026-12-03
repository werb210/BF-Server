-- BF_SERVER_FLOW_STEADY_RATE_v1 - ramp_weekly = false keeps a flow at its daily_new every day instead of doubling it each week.
ALTER TABLE crm_flows ADD COLUMN IF NOT EXISTS ramp_weekly boolean NOT NULL DEFAULT true;
