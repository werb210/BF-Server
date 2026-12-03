-- BF_SERVER_FLOW_EXCLUDE_REF_v1 - a flow can leave out people who carry any of these tags (for example a held-aside list,
-- or a trade that already has its own flow). Empty = nobody left out.
ALTER TABLE crm_flows ADD COLUMN IF NOT EXISTS exclude_tags text[] NOT NULL DEFAULT ARRAY[]::text[];
