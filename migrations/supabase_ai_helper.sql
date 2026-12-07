-- AI Helper (Dec 2026): owners teach the bot by WhatsApp (one Agent Metra number) or in the system with a voice note,
-- a document, a photo or text. The AI reads it, shows what it will change in the bot knowledge, and changes it only
-- after Confirm. Also asks about the business (sales, orders, chats) and a weekly / monthly summary.
-- Paid with AI Helper credits (separate from the bot credits): free credits every month from the package + packs.

-- credits of a business + its summary setting
CREATE TABLE IF NOT EXISTS ai_helper_wallet (
  company_id        BIGINT PRIMARY KEY,
  balance           INTEGER NOT NULL DEFAULT 0,
  free_month        VARCHAR(7) NULL,
  free_used         INTEGER NOT NULL DEFAULT 0,
  summary_mode      VARCHAR(10) NOT NULL DEFAULT 'weekly',
  language          VARCHAR(12) NOT NULL DEFAULT 'english',
  last_summary_at   TIMESTAMPTZ NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- credits bought or given (a ref is used once: a payment never adds credits twice)
CREATE TABLE IF NOT EXISTS ai_helper_tx (
  id          BIGSERIAL PRIMARY KEY,
  company_id  BIGINT NOT NULL,
  credits     INTEGER NOT NULL,
  kind        VARCHAR(12) NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  ref         VARCHAR(60) NULL,
  created_by  BIGINT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_helper_tx_company ON ai_helper_tx (company_id, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_helper_tx_ref ON ai_helper_tx (ref) WHERE ref IS NOT NULL;
-- every AI call (what it cost and the credits it took)
CREATE TABLE IF NOT EXISTS ai_helper_usage (
  id             BIGSERIAL PRIMARY KEY,
  company_id     BIGINT NOT NULL,
  user_id        BIGINT NULL,
  action         VARCHAR(20) NOT NULL,
  model          VARCHAR(80) NOT NULL DEFAULT '',
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  cost_usd       NUMERIC(12,6) NOT NULL DEFAULT 0,
  credits        INTEGER NOT NULL DEFAULT 0,
  credits_free   INTEGER NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_helper_usage_company ON ai_helper_usage (company_id, id DESC);
-- packs sold in Billing
CREATE TABLE IF NOT EXISTS ai_helper_pack (
  id          SERIAL PRIMARY KEY,
  name        VARCHAR(120) NOT NULL,
  credits     INTEGER NOT NULL,
  price       NUMERIC(12,2) NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO ai_helper_pack (name, credits, price, sort_order)
SELECT name, credits, price, sort_order FROM (VALUES ('500 AI Helper credits', 500, 300, 1), ('1,500 AI Helper credits', 1500, 800, 2), ('5,000 AI Helper credits', 5000, 2500, 3)) v(name, credits, price, sort_order)
 WHERE NOT EXISTS (SELECT 1 FROM ai_helper_pack);
ALTER TABLE platform_payment ADD COLUMN IF NOT EXISTS ai_helper_pack_id INTEGER NULL;
ALTER TABLE platform_payment ADD COLUMN IF NOT EXISTS ai_helper_credits INTEGER NULL;

-- WhatsApp numbers of team members that may use the AI Helper number (linked with a code they send)
CREATE TABLE IF NOT EXISTS ai_helper_phone (
  id            BIGSERIAL PRIMARY KEY,
  company_id    BIGINT NOT NULL,
  user_id       BIGINT NOT NULL,
  phone         VARCHAR(20) NOT NULL,
  get_summary   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, phone)
);
CREATE INDEX IF NOT EXISTS idx_ai_helper_phone_phone ON ai_helper_phone (phone);
-- a phone: the business it works with now (one phone can be in many businesses) and its last message (24-hour window)
CREATE TABLE IF NOT EXISTS ai_helper_phone_state (
  phone         VARCHAR(20) PRIMARY KEY,
  company_id    BIGINT NULL,
  last_in_at    TIMESTAMPTZ NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- the code shown in the system that a person sends from WhatsApp to link the number
CREATE TABLE IF NOT EXISTS ai_helper_link_code (
  code          VARCHAR(12) PRIMARY KEY,
  company_id    BIGINT NOT NULL,
  user_id       BIGINT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL
);
-- WhatsApp messages already handled (Meta can send a webhook twice)
CREATE TABLE IF NOT EXISTS ai_helper_seen (
  message_id    VARCHAR(120) PRIMARY KEY,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- the AI Helper chat (system and WhatsApp share it)
CREATE TABLE IF NOT EXISTS ai_helper_message (
  id            BIGSERIAL PRIMARY KEY,
  company_id    BIGINT NOT NULL,
  user_id       BIGINT NULL,
  channel       VARCHAR(10) NOT NULL DEFAULT 'web',
  role          VARCHAR(6) NOT NULL,
  text          TEXT NOT NULL DEFAULT '',
  media         JSONB NULL,
  proposal_id   BIGINT NULL,
  credits       INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_helper_message_company ON ai_helper_message (company_id, id DESC);
-- what the AI wants to change in the bot knowledge, applied only after Confirm
CREATE TABLE IF NOT EXISTS ai_helper_proposal (
  id            BIGSERIAL PRIMARY KEY,
  company_id    BIGINT NOT NULL,
  user_id       BIGINT NULL,
  status        VARCHAR(10) NOT NULL DEFAULT 'pending',
  summary       TEXT NOT NULL DEFAULT '',
  changes       JSONB NOT NULL DEFAULT '[]'::jsonb,
  facts         TEXT NOT NULL DEFAULT '',
  result        JSONB NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at    TIMESTAMPTZ NULL,
  decided_by    BIGINT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_helper_proposal_company ON ai_helper_proposal (company_id, status, id DESC);
-- weekly / monthly / asked summaries
CREATE TABLE IF NOT EXISTS ai_helper_summary (
  id            BIGSERIAL PRIMARY KEY,
  company_id    BIGINT NOT NULL,
  kind          VARCHAR(10) NOT NULL,
  period_from   TIMESTAMPTZ NOT NULL,
  period_to     TIMESTAMPTZ NOT NULL,
  text          TEXT NOT NULL,
  data          JSONB NOT NULL DEFAULT '{}'::jsonb,
  credits       INTEGER NOT NULL DEFAULT 0,
  sent_to       INTEGER NOT NULL DEFAULT 0,
  created_by    BIGINT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_helper_summary_company ON ai_helper_summary (company_id, id DESC);
-- one weekly / monthly summary per period (two servers never make it twice)
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_helper_summary_period ON ai_helper_summary (company_id, kind, period_from) WHERE kind IN ('weekly', 'monthly');
-- which knowledge entries the AI Helper made / changed (for the summary)
ALTER TABLE bot_training_data ADD COLUMN IF NOT EXISTS changed_by_helper_at TIMESTAMPTZ NULL;

-- Business and Pro packages get the AI Helper (the super admin can change it per package)
UPDATE platform_package SET limits = COALESCE(limits, '{}'::jsonb) || '{"ai_helper": true, "ai_helper_credits_per_month": 500}'::jsonb
 WHERE LOWER(TRIM(name)) = 'business' AND NOT (COALESCE(limits, '{}'::jsonb) ? 'ai_helper');
UPDATE platform_package SET limits = COALESCE(limits, '{}'::jsonb) || '{"ai_helper": true, "ai_helper_credits_per_month": 1500}'::jsonb
 WHERE LOWER(TRIM(name)) = 'pro' AND NOT (COALESCE(limits, '{}'::jsonb) ? 'ai_helper');
