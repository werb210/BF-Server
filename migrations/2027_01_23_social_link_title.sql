-- BF_SERVER_SOCIAL_HEADLINE_v1 (Todd 2026-12-13): the linked article's headline and summary, shown as LinkedIn's article card.
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS link_title text;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS link_description text;
