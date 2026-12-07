import type { DataSource } from 'typeorm';

/**
 * Custom reports: the AI writes ONE SELECT over the ai_report views (supabase_ai_reports.sql). It runs in a sandbox:
 *  - role ai_report_reader: may read only those views (no tables, no writes, no other schema),
 *  - every view shows only the business in ai_report_ctx for this connection,
 *  - Sri Lanka time zone, 20 s limit, at most MAX_ROWS rows, and the whole transaction is rolled back.
 * checkReportSql() also refuses anything that is not a single plain SELECT before it gets there.
 */
export const MAX_ROWS = 5000;

/** What the AI is told about the data (keep in step with the views). */
export const REPORT_SCHEMA = `All times are Sri Lanka local time (timestamp without time zone). now() / current_date are Sri Lanka time.
Money is in rupees (numeric). Only this business's data is in these views.

orders(id, order_no, customer_id, customer_name, customer_phone, status, total, delivery_fee, items_total, payment_method, delivery_area, address, weight_kg, made_by, agent_id, created_by_user_id, created_at, updated_at)
  status: Pending | Waiting | Confirmed | Processing | Shipped | Delivered | Cancelled. "Sales" = orders not Cancelled. total = items_total + delivery_fee.
  made_by: 'bot' = the AI bot made it, else the team / API. agent_id = the agent of the chat, created_by_user_id = team member who made it (team.id).
order_items(id, order_id, product_id, product_name, variant, quantity, unit_price, total_price, order_status, customer_id, order_created_at)
order_status_changes(id, order_id, status, reason, message, changed_by_name, changed_by_user_id, changed_at)   reason = cancel reason etc.
customers(id, name, phone_or_id, platform, language, bot_enabled, first_seen, last_seen)   platform: whatsapp | messenger | instagram | telegram | tiktok | app
chats(id, customer_id, status, lead_stage, assigned_agent_id, followup_status, created_at, last_message_at)   lead_stage: new | contacted | qualified | proposal | won | lost
messages(id, chat_id, customer_id, direction, sender, sender_user_id, type, text, platform, created_at)   direction: in | out. sender: customer | bot | team | broadcast | template | system
products(id, name, sku, category, brand, price, stock, is_available, track_stock, weight_kg, created_at)
product_variants(product_id, product_name, option_name, option_value, price, stock, available, sku)
bookings(id, customer_id, customer_name, service_name, date, time, status, price, agent_id, created_at)   date 'YYYY-MM-DD' text, time 'HH:MM' text
services(id, name, price, duration_min, is_active, is_available)
customer_notes(id, customer_id, text, written_by, checked, created_at)   notes the bot / team left for the team
handovers(id, chat_id, reason, created_at)   times the bot handed a chat to a person, with the reason
team(id, name, role, is_active)   role: owner | supervisor | agent
delivery_zones(area, fee, included_kg, per_extra_kg, days)`;

const FORBIDDEN = /\b(insert|update|delete|merge|upsert|drop|alter|create|grant|revoke|truncate|copy|vacuum|analy[sz]e|cluster|reindex|call|do|execute|prepare|deallocate|listen|notify|unlisten|lock|set|reset|refresh|security|comment|into|returning|checkpoint|discard|load|import|current_setting|set_config|dblink\w*|lo_\w+|pg_\w+|information_schema|public|ai_report_ctx|txid\w*|nextval|setval)\b/i;

/** null = OK, else why it was refused. Returns the cleaned SQL (no trailing ;). */
export function checkReportSql(input: string): { sql: string; error: string | null } {
  let sql = String(input ?? '').trim().replace(/^```(?:sql)?\s*/i, '').replace(/```\s*$/, '').trim();
  while (sql.endsWith(';')) sql = sql.slice(0, -1).trim();
  if (!sql) return { sql, error: 'empty query' };
  if (sql.length > 20000) return { sql, error: 'query too long' };
  // look at the query without string literals, quoted names and comments
  const bare = sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '"x"')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (/\$\w*\$/.test(bare)) return { sql, error: 'dollar quotes are not allowed' };
  if (bare.includes(';')) return { sql, error: 'only one statement is allowed' };
  if (!/^\s*(select|with)\b/i.test(bare)) return { sql, error: 'the query must start with SELECT or WITH' };
  const bad = FORBIDDEN.exec(bare);
  if (bad) return { sql, error: `"${bad[1]}" is not allowed in a report query` };
  if (/\bfor\s+(update|share|no\s+key|key)\b/i.test(bare)) return { sql, error: 'locking is not allowed' };
  return { sql, error: null };
}

let readerReady: { at: number; ok: boolean } | null = null;

/** The sandbox role exists and this database user may use it. */
export async function reportSandboxReady(ds: DataSource): Promise<boolean> {
  if (readerReady && Date.now() - readerReady.at < 300_000) return readerReady.ok;
  const [row] = await ds.query(
    `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_report_reader') AND pg_has_role(current_user, 'ai_report_reader', 'MEMBER') AS ok`,
  ).catch(() => [{ ok: false }]);
  readerReady = { at: Date.now(), ok: row?.ok === true };
  return readerReady.ok;
}

export type ReportResult = { columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean };

/** Runs a checked SELECT for one business in the sandbox. Throws with the database message (the AI can fix its query). */
export async function runReportSql(ds: DataSource, companyId: number, sql: string, maxRows = MAX_ROWS): Promise<ReportResult> {
  const checked = checkReportSql(sql);
  if (checked.error) throw new Error(checked.error);
  if (!(await reportSandboxReady(ds))) throw new Error('REPORT_SANDBOX_MISSING');
  const runner = ds.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query(`INSERT INTO ai_report_ctx (pid, company_id) VALUES (pg_backend_pid(), $1) ON CONFLICT (pid) DO UPDATE SET company_id = EXCLUDED.company_id`, [companyId]);
    await runner.query(`SET LOCAL statement_timeout = '20s'`);
    await runner.query(`SET LOCAL TimeZone = 'Asia/Colombo'`);
    await runner.query(`SET LOCAL ROLE ai_report_reader`);
    await runner.query(`SET LOCAL search_path = ai_report`);
    // the pg client itself: it also gives the column names and types (numbers stay numbers, phone numbers stay text)
    const client = (runner as unknown as { databaseConnection: { query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>>; fields: Array<{ name: string; dataTypeID: number }> }> } }).databaseConnection;
    const result = await client.query(`SELECT * FROM (\n${checked.sql}\n) AS report LIMIT ${Math.max(1, Math.min(MAX_ROWS, maxRows)) + 1}`);
    const truncated = result.rows.length > maxRows;
    const kept = truncated ? result.rows.slice(0, maxRows) : result.rows;
    const numeric = new Set(result.fields.filter((f) => NUMBER_TYPES.has(f.dataTypeID)).map((f) => f.name));
    const columns = [...new Set(result.fields.map((f) => f.name))];
    return { columns, rows: kept.map((row) => cleanRow(row, numeric)), truncated };
  } finally {
    await runner.rollbackTransaction().catch(() => undefined);
    await runner.release();
  }
}

/** JSON-safe values: dates as "YYYY-MM-DD HH:MM", numbers stay numbers, big numbers from Postgres become numbers. */
const NUMBER_TYPES = new Set([20, 21, 23, 700, 701, 1700]); // int8, int2, int4, float4, float8, numeric

function cleanRow(row: Record<string, unknown>, numeric: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) {
      const iso = new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString();
      out[key] = iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ');
    } else if (numeric.has(key) && value !== null && value !== '' && Number.isFinite(Number(value))) out[key] = Number(value);
    else if (value !== null && typeof value === 'object') out[key] = JSON.stringify(value);
    else out[key] = value;
  }
  return out;
}
