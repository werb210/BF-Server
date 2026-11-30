-- BF_SERVER_ONE_TIME_JOBS_v1 - jobs that run once per database (claimed by name). Safe to run again.
CREATE TABLE IF NOT EXISTS bf_one_time_jobs (
  name text PRIMARY KEY,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz,
  result jsonb
);
