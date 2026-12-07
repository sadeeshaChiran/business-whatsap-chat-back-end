/* Custom reports on a local Postgres made from the entities + migrations (DB "aih"). Runs only with AI_HELPER_LIVE_DB=1. */
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import * as XLSX from 'xlsx';
import { AiHelperService } from './ai-helper.service';
import { forgetHelperNumber } from './helper-whatsapp';
import { checkReportSql, runReportSql } from './report-sql';

jest.setTimeout(60_000);

describe('report SQL check (no DB)', () => {
  it('lets one plain SELECT through and refuses everything else', () => {
    expect(checkReportSql('SELECT * FROM orders;').error).toBeNull();
    expect(checkReportSql("WITH x AS (SELECT 1 AS a) SELECT a, 'drop table; update' AS t FROM x").error).toBeNull();   // words inside text are fine
    expect(checkReportSql('```sql\nSELECT 1\n```').sql).toBe('SELECT 1');
    for (const bad of ['DELETE FROM orders', 'SELECT 1; DROP TABLE orders', 'UPDATE orders SET total = 0', 'SELECT * INTO x FROM orders',
      'SELECT * FROM public.bot_order', 'SELECT pg_sleep(100)', "SELECT set_config('a','b',true)", 'SELECT * FROM orders FOR UPDATE',
      'SELECT * FROM ai_report_ctx', 'SELECT $$x$$', 'SET ROLE root', "SELECT current_setting('x')", 'SELECT * FROM information_schema.tables']) {
      expect([bad, checkReportSql(bad).error]).not.toEqual([bad, null]);
    }
  });
});

const live = process.env.AI_HELPER_LIVE_DB === '1' ? describe : describe.skip;

live('custom reports (live DB)', () => {
  let ds: DataSource;
  let helper: AiHelperService;
  const calls: Array<{ url: string; body: any }> = [];
  let botQueue: Record<string, any[]> = {};
  const plan = { limitsForCompany: async () => ({ features: { ai_helper: true }, numbers: { ai_helper_credits_per_month: 100 } }) } as any;
  const usage = [{ model: 'm', input_tokens: 100, output_tokens: 10, cost_usd: 0.0005 }];
  const owner = { id: 5, company_id: 16, role: 'admin', name: 'Owner', email: 'o@x.lk', is_super_admin: false } as any;

  beforeAll(async () => {
    ds = new DataSource({ type: 'postgres', host: '/var/run/postgresql', username: 'root', database: 'aih' });
    await ds.initialize();
    process.env.SALES_BOT_URL = 'http://bot.test';
    await ds.query(`TRUNCATE ai_helper_wallet, ai_helper_usage, ai_helper_phone, ai_helper_phone_state, ai_helper_seen, ai_helper_message, ai_helper_proposal, ai_helper_summary, ai_helper_report, ai_helper_report_run, ai_report_ctx`);
    await ds.query(`DELETE FROM bot_order_item; DELETE FROM bot_order; DELETE FROM bot_message; DELETE FROM bot_conversation; DELETE FROM bot_channel_user; DELETE FROM app_user; DELETE FROM companies`);
    await ds.query(`INSERT INTO companies (id, company_name) VALUES (16, 'Chu.lk'), (17, 'Other shop')`);
    await ds.query(`INSERT INTO app_user (id, name, email, password_hash, company_id) VALUES (5, 'Owner', 'o@x.lk', 'x', 16)`);
    await ds.query(`UPDATE companies SET admin_user_id = 5 WHERE id = 16`);
    await ds.query(`INSERT INTO bot_channel_user (id, company_id, platform, external_user_id, display_name) VALUES (1, 16, 'whatsapp', '94771234567', 'Nimali'), (2, 16, 'whatsapp', '94770000001', 'Kamal'), (3, 17, 'whatsapp', '94779999999', 'Other')`);
    await ds.query(`INSERT INTO bot_order (id, company_id, bot_channel_user_id, customer_name, customer_phone, status, total_amount, delivery_fee, delivery_area, created_at) VALUES
      (1, 16, 1, 'Nimali', '94771234567', 'Delivered', 2500, 425, 'Kandy', NOW() - INTERVAL '2 days'),
      (2, 16, 1, 'Nimali', '94771234567', 'Pending', 1500, 425, 'Kandy', NOW() - INTERVAL '1 day'),
      (3, 16, 2, 'Kamal', '94770000001', 'Cancelled', 900, 425, 'Colombo', NOW() - INTERVAL '1 day'),
      (4, 17, 3, 'Other', '94779999999', 'Delivered', 99999, 0, 'Kandy', NOW() - INTERVAL '1 day')`);
    await ds.query(`INSERT INTO bot_order_item (order_id, product_name, variant_text, quantity, unit_price, total_price) VALUES (1, 'පොඩි කලිසම', 'L', 2, 1037.5, 2075), (2, 'Kettle', NULL, 1, 1075, 1075), (4, 'Secret', NULL, 9, 1, 99999)`);
    await ds.query(`INSERT INTO platform_setting (key, value) VALUES ('ai_helper', '{"phone_number_id": "111", "access_token": "tok", "display_phone": "94770000000", "usd_per_credit": 0.001}')
                    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    forgetHelperNumber();
    (global as any).fetch = jest.fn(async (url: string, init?: any) => {
      const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : init?.body ?? null;
      calls.push({ url: String(url), body });
      if (String(url).startsWith('http://bot.test/helper/')) {
        const path = String(url).replace('http://bot.test/helper/', '');
        return { ok: true, json: async () => (botQueue[path] ?? []).shift() } as any;
      }
      if (String(url).endsWith('/111/media')) return { ok: true, json: async () => ({ id: 'media-77' }) } as any;
      return { ok: true, json: async () => ({ messages: [{ id: 'x' }] }) } as any;
    });
    helper = new AiHelperService(ds, plan);
  });
  afterAll(async () => { await ds.destroy(); });

  it('the sandbox shows only this business and keeps phone numbers as text', async () => {
    const result = await runReportSql(ds, 16, `SELECT o.customer_phone, SUM(o.total) AS sales, COUNT(*) AS orders FROM orders o GROUP BY 1 ORDER BY 2 DESC`);
    expect(result.rows).toEqual([{ customer_phone: '94771234567', sales: 4000, orders: 2 }, { customer_phone: '94770000001', sales: 900, orders: 1 }]);
    const other = await runReportSql(ds, 17, `SELECT SUM(total) AS s FROM orders`);
    expect(other.rows[0].s).toBe(99999);
    await expect(runReportSql(ds, 16, `SELECT * FROM bot_order`)).rejects.toThrow(/does not exist|permission/);   // only the views
    const [ctx] = await ds.query(`SELECT COUNT(*)::int AS n FROM ai_report_ctx`);
    expect(ctx.n).toBe(0);   // rolled back
  });

  it('report from the chat: a failed query goes back to the AI, then the rows, a note, Excel / PDF / CSV', async () => {
    botQueue = {
      understand: [{ intent: 'report', language: 'singlish', report: 'Products sold this week with quantity and sales', format: 'excel', usage }],
      report: [
        { title: 'Products this week', sql: 'SELECT product_nam FROM order_items', columns: [], totals: [], usage },
        { title: 'Products this week', sql: `SELECT product_name, SUM(quantity) AS qty, SUM(total_price) AS sales FROM order_items WHERE order_status <> 'Cancelled' AND order_created_at >= date_trunc('week', current_date) - interval '7 days' GROUP BY 1 ORDER BY 3 DESC`,
          columns: [{ key: 'product_name', label: 'Product', type: 'text' }, { key: 'qty', label: 'Qty', type: 'number' }, { key: 'sales', label: 'Sales', type: 'money' }], totals: ['qty', 'sales'], usage },
      ],
      'report-note': [{ text: 'Best: *පොඩි කලිසම* Rs 2,075', usage }],
    };
    const out = await helper.sendFromWeb(owner, 'me sathiye products report eka excel', null);
    const ai = out[1];
    expect(ai.text).toContain('Products this week');
    expect(ai.report).toMatchObject({ title: 'Products this week', rows: 2, totals: { qty: 3, sales: 3150 } });
    expect(ai.report!.preview.map((r) => r.product_name)).toEqual(['පොඩි කලිසම', 'Kettle']);   // never the other shop's "Secret"
    const retry = calls.filter((c) => c.url.endsWith('/helper/report'))[1];
    expect(retry.body.previous.error).toMatch(/product_nam/);
    expect(ai.credits).toBe(2);   // understand + 2 tries + note: 4 × USD 0.0005 = 0.002 → 2 credits

    const excel = await helper.reportFile(16, ai.report!.run_id, 'excel');
    const sheet = XLSX.read(excel.buffer).Sheets[XLSX.read(excel.buffer).SheetNames[0]];
    const table = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1 });
    expect(table[3]).toEqual(['Product', 'Qty', 'Sales']);
    expect(table[4]).toEqual(['පොඩි කලිසම', 2, 2075]);
    expect(table[6]).toEqual(['Total', 3, 3150]);
    const pdf = await helper.reportFile(16, ai.report!.run_id, 'pdf');
    expect(pdf.buffer.subarray(0, 4).toString()).toBe('%PDF');
    expect(pdf.fileName).toMatch(/^Products-this-week-\d{4}-\d{2}-\d{2}\.pdf$/);
    const csv = (await helper.reportFile(16, ai.report!.run_id, 'csv')).buffer.toString('utf8');
    expect(csv).toContain('Product,Qty,Sales');
  });

  it('save + weekly schedule: runs again on Monday without AI and goes to WhatsApp as a file', async () => {
    const list = await helper.reports(owner);
    const id = list[0].id;
    await helper.updateReport(owner, id, { schedule: 'weekly' });
    await ds.query(`UPDATE ai_helper_report SET last_run_at = NOW() - INTERVAL '3 days'`);
    await ds.query(`UPDATE ai_helper_wallet SET summary_mode = 'off'`);   // only the report here
    await ds.query(`INSERT INTO ai_helper_phone (company_id, user_id, phone) VALUES (16, 5, '94771234567')`);
    await ds.query(`INSERT INTO ai_helper_phone_state (phone, company_id, last_in_at) VALUES ('94771234567', 16, NOW())`);
    const before = calls.filter((c) => c.url.startsWith('http://bot.test')).length;
    const monday = new Date(Date.UTC(2026, 11, 7, 3, 30));   // Monday 9:00 Sri Lanka
    await helper.tick(monday);
    expect(calls.filter((c) => c.url.startsWith('http://bot.test')).length).toBe(before);   // no AI
    const [runs] = await ds.query(`SELECT COUNT(*)::int AS n FROM ai_helper_report_run WHERE report_id = $1`, [id]);
    expect(runs.n).toBe(2);
    const doc = calls.filter((c) => c.body?.type === 'document').pop()!;
    expect(doc.body.document).toMatchObject({ id: 'media-77', filename: expect.stringMatching(/\.xlsx$/) });
    await ds.query(`UPDATE ai_helper_report SET last_run_at = $1`, [monday]);   // (the test clock is a day ahead of NOW())
    await helper.tick(monday);   // not twice the same day
    const [again] = await ds.query(`SELECT COUNT(*)::int AS n FROM ai_helper_report_run WHERE report_id = $1`, [id]);
    expect(again.n).toBe(2);
  });
});
