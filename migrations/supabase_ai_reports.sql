-- AI Helper custom reports (Dec 2026): the AI writes a SELECT for what the owner asked, it runs in a sandbox.
-- The sandbox: the role ai_report_reader can read ONLY the views in schema ai_report, and every view shows only the
-- business in ai_report_ctx for this connection (pg_backend_pid). The backend sets that row, runs the query as
-- ai_report_reader in a transaction and rolls everything back. All times in the views are Sri Lanka time.

CREATE TABLE IF NOT EXISTS ai_report_ctx (
  pid         INTEGER PRIMARY KEY,
  company_id  BIGINT NOT NULL
);

CREATE SCHEMA IF NOT EXISTS ai_report;

CREATE OR REPLACE VIEW ai_report.orders AS
SELECT o.id, o.order_no, o.bot_channel_user_id AS customer_id, o.customer_name, o.customer_phone, o.status::text AS status,
       o.total_amount::numeric AS total, COALESCE(o.delivery_fee, 0)::numeric AS delivery_fee,
       (o.total_amount - COALESCE(o.delivery_fee, 0))::numeric AS items_total,
       o.payment_method, o.delivery_area, o.address, o.total_weight_kg AS weight_kg, COALESCE(o.created_by, 'bot') AS made_by,
       o.agent_id, o.created_by_user_id,
       (o.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS created_at, (o.updated_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS updated_at
  FROM public.bot_order o
 WHERE CAST(o.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.order_items AS
SELECT i.id, i.order_id, i.product_id, i.product_name, COALESCE(i.variant_text, '') AS variant, i.quantity, i.unit_price::numeric AS unit_price,
       i.total_price::numeric AS total_price, o.status::text AS order_status, o.bot_channel_user_id AS customer_id,
       (o.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS order_created_at
  FROM public.bot_order_item i JOIN public.bot_order o ON o.id = i.order_id
 WHERE CAST(o.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.order_status_changes AS
SELECT h.id, h.order_id, h.status::text AS status, COALESCE(h.note, '') AS reason, COALESCE(h.message, '') AS message,
       COALESCE(h.changed_by_name, '') AS changed_by_name, h.changed_by_user_id, (h.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS changed_at
  FROM public.bot_order_status_history h JOIN public.bot_order o ON o.id = h.order_id
 WHERE CAST(o.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.customers AS
SELECT cu.id, cu.display_name AS name, cu.external_user_id AS phone_or_id, cu.platform, cu.language, cu.bot_enabled,
       (cu.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS first_seen, (cu.last_seen_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS last_seen
  FROM public.bot_channel_user cu
 WHERE cu.system_kind IS NULL
   AND CAST(cu.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.chats AS
SELECT c.id, c.bot_channel_user_id AS customer_id, c.status::text AS status, c.lead_stage::text AS lead_stage, c.assigned_agent_id,
       c.followup_status, (c.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS created_at,
       (c.last_message_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS last_message_at
  FROM public.bot_conversation c JOIN public.bot_channel_user cu ON cu.id = c.bot_channel_user_id
 WHERE CAST(cu.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.messages AS
SELECT m.id, m.conversation_id AS chat_id, c.bot_channel_user_id AS customer_id,
       CASE WHEN m.direction::text = 'inbound' THEN 'in' ELSE 'out' END AS direction,
       CASE WHEN m.direction::text = 'inbound' THEN 'customer' WHEN m.source = 'sales_bot' THEN 'bot'
            WHEN m.source IN ('agent', 'admin') THEN 'team' ELSE COALESCE(NULLIF(m.source, ''), 'system') END AS sender,
       m.sender_user_id, m.message_type::text AS type, m.content AS text, m.platform,
       (m.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS created_at
  FROM public.bot_message m JOIN public.bot_conversation c ON c.id = m.conversation_id JOIN public.bot_channel_user cu ON cu.id = c.bot_channel_user_id
 WHERE CAST(cu.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.products AS
SELECT p.id, p.name, p.sku, COALESCE(pc.name, '') AS category, p.brand, p.price::numeric AS price, p.quantity AS stock,
       p.is_available, p.track_stock, p.weight AS weight_kg, (p.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS created_at
  FROM public.product p LEFT JOIN public.product_catergory pc ON pc.id = p.category_id
 WHERE COALESCE(p.is_deleted, FALSE) = FALSE
   AND CAST(p.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.product_variants AS
SELECT pv.product_id, p.name AS product_name, COALESCE(v->>'variant_name', '') AS option_name, COALESCE(v->>'variant_value', '') AS option_value,
       NULLIF(v->>'price', '')::numeric AS price, NULLIF(v->>'quantity', '')::numeric AS stock, COALESCE((v->>'available')::boolean, TRUE) AS available,
       COALESCE(v->>'sku', '') AS sku
  FROM public.product_variant pv JOIN public.product p ON p.id = pv.product_id, jsonb_array_elements(COALESCE(pv.variants, '[]'::jsonb)) v
 WHERE COALESCE(p.is_deleted, FALSE) = FALSE
   AND CAST(p.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.bookings AS
SELECT b.id, b.bot_channel_user_id AS customer_id, b.customer_name, b.service_name, b.date, b.time, b.status::text AS status,
       b.price::numeric AS price, b.agent_id, (b.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS created_at
  FROM public.bot_booking b
 WHERE CAST(b.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.services AS
SELECT s.id, s.name, s.price::numeric AS price, s.duration_min, s.is_active, s.is_available
  FROM public.bot_service s
 WHERE CAST(s.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.customer_notes AS
SELECT n.id, n.bot_channel_user_id AS customer_id, n.content AS text, COALESCE(n.created_by_name, 'bot') AS written_by,
       n.checked_by_admin AS checked, (n.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS created_at
  FROM public.bot_customer_note n
 WHERE CAST(n.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.handovers AS
SELECT n.id, n.conversation_id AS chat_id, n.message AS reason, (n.created_at::timestamptz AT TIME ZONE 'Asia/Colombo') AS created_at
  FROM public.bot_notification n
 WHERE n.kind = 'handoff'
   AND CAST(n.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.team AS
SELECT u.id, u.name, CASE WHEN co.admin_user_id = u.id THEN 'owner' ELSE COALESCE(u.team_role, 'agent') END AS role, u.is_active
  FROM public.app_user u JOIN public.companies co ON co.id = CAST(u.company_id AS BIGINT)
 WHERE CAST(u.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

CREATE OR REPLACE VIEW ai_report.delivery_zones AS
SELECT z.area, z.fee::numeric AS fee, z.included_kg, z.per_extra_kg, z.days
  FROM public.bot_delivery_zone z
 WHERE CAST(z.company_id AS BIGINT) = (SELECT x.company_id FROM public.ai_report_ctx x WHERE x.pid = pg_backend_pid());

-- the reader role (no login): only these views. Needs a database user that may create roles. If not, the custom
-- reports stay off and the HOW-TO has the SQL for the database admin.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_report_reader') THEN
    CREATE ROLE ai_report_reader NOLOGIN;
  END IF;
  EXECUTE format('GRANT ai_report_reader TO %I', current_user);
  GRANT USAGE ON SCHEMA ai_report TO ai_report_reader;
  GRANT SELECT ON ALL TABLES IN SCHEMA ai_report TO ai_report_reader;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'ai_report_reader not made: %', SQLERRM;
END $$;

-- reports the owner asked for (the SQL is kept: run again or on a schedule without AI)
CREATE TABLE IF NOT EXISTS ai_helper_report (
  id            BIGSERIAL PRIMARY KEY,
  company_id    BIGINT NOT NULL,
  user_id       BIGINT NULL,
  title         VARCHAR(200) NOT NULL,
  request       TEXT NOT NULL DEFAULT '',
  sql           TEXT NOT NULL,
  format        VARCHAR(8) NOT NULL DEFAULT 'excel',
  columns       JSONB NOT NULL DEFAULT '[]'::jsonb,
  saved         BOOLEAN NOT NULL DEFAULT FALSE,
  schedule      VARCHAR(10) NOT NULL DEFAULT 'off',
  last_run_at   TIMESTAMPTZ NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_helper_report_company ON ai_helper_report (company_id, id DESC);
-- each run: the rows (kept 30 days) - Excel / PDF / CSV are made from them when downloaded or sent
CREATE TABLE IF NOT EXISTS ai_helper_report_run (
  id            BIGSERIAL PRIMARY KEY,
  company_id    BIGINT NOT NULL,
  report_id     BIGINT NOT NULL,
  rows          INTEGER NOT NULL DEFAULT 0,
  truncated     BOOLEAN NOT NULL DEFAULT FALSE,
  data          JSONB NOT NULL DEFAULT '{}'::jsonb,
  delivered_to  JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_helper_report_run_company ON ai_helper_report_run (company_id, id DESC);
ALTER TABLE ai_helper_message ADD COLUMN IF NOT EXISTS report_run_id BIGINT NULL;
