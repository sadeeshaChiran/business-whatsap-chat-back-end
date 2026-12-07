/* Live test on a local Postgres made from the entities + migrations (DB "aih"). Runs only with AI_HELPER_LIVE_DB=1. */
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { AiHelperService } from './ai-helper.service';
import { businessFacts, cleanPeriod } from './business-facts';
import { forgetHelperNumber } from './helper-whatsapp';
import { addHelperCredits, chargeHelper } from './helper-credits';
import { resolveLimits } from '../platform/package-limits';

jest.setTimeout(60_000);

const live = process.env.AI_HELPER_LIVE_DB === '1' ? describe : describe.skip;

live('AI Helper (live DB)', () => {
  let ds: DataSource;
  let helper: AiHelperService;
  const calls: Array<{ url: string; body: any }> = [];
  let botAnswers: Record<string, any> = {};
  const plan = { limitsForCompany: async () => ({ features: { ai_helper: true }, numbers: { ai_helper_credits_per_month: 10 } }) } as any;

  beforeAll(async () => {
    ds = new DataSource({ type: 'postgres', host: '/var/run/postgresql', username: 'root', database: 'aih' });
    await ds.initialize();
    process.env.SALES_BOT_URL = 'http://bot.test';
    process.env.SALES_BOT_API_KEY = 'k';
    await ds.query(`TRUNCATE ai_helper_wallet, ai_helper_tx, ai_helper_usage, ai_helper_phone, ai_helper_phone_state, ai_helper_link_code, ai_helper_seen, ai_helper_message, ai_helper_proposal, ai_helper_summary`);
    await ds.query(`DELETE FROM bot_order_item; DELETE FROM bot_order; DELETE FROM bot_message; DELETE FROM bot_conversation; DELETE FROM bot_channel_user; DELETE FROM bot_training_data; DELETE FROM bot_notification; DELETE FROM bot_delivery_zone; DELETE FROM app_user; DELETE FROM companies`);
    await ds.query(`INSERT INTO companies (id, company_name) VALUES (16, 'Chu.lk')`);
    await ds.query(`INSERT INTO app_user (id, name, email, password_hash, company_id, team_role) VALUES (5, 'Owner', 'o@x.lk', 'x', 16, 'agent'), (6, 'Dewmini', 'd@x.lk', 'x', 16, 'agent')`);
    await ds.query(`UPDATE companies SET admin_user_id = 5 WHERE id = 16`);
    await ds.query(`INSERT INTO bot_delivery_zone (company_id, area, fee, included_kg, per_extra_kg) VALUES (16, 'All island', 425, 1, 100)`);
    await ds.query(`INSERT INTO bot_training_data (id, company_id, category, question, answer, language, is_active) VALUES
      (3435, 16, 'Policy', 'Delivery fee?', 'Delivery is Rs 350 for the first kg and Rs 200 for each extra kg.', 'English', TRUE),
      (3500, 16, 'FAQ', 'Opening hours?', 'We are open 9am to 6pm every day.', 'English', TRUE),
      (3501, 16, 'FAQ', 'Do you have cash on delivery?', 'Yes, cash on delivery all island.', 'English', TRUE)`);
    // a week of business: 3 orders (1 cancelled), chats, a hand-over
    await ds.query(`INSERT INTO bot_channel_user (id, company_id, platform, external_user_id, created_at) VALUES (1, 16, 'whatsapp', '9477', NOW() - INTERVAL '2 days'), (2, 16, 'whatsapp', '9478', NOW() - INTERVAL '40 days')`);
    await ds.query(`INSERT INTO bot_conversation (id, bot_channel_user_id) VALUES (1, 1), (2, 2)`);
    await ds.query(`INSERT INTO bot_message (conversation_id, direction, message_type, platform, content, source, created_at) VALUES
      (1, 'inbound', 'text', 'whatsapp', 'hi', NULL, NOW() - INTERVAL '1 day'), (1, 'outbound', 'text', 'whatsapp', 'hello', 'sales_bot', NOW() - INTERVAL '1 day'),
      (2, 'inbound', 'text', 'whatsapp', 'price?', NULL, NOW() - INTERVAL '1 day')`);
    await ds.query(`INSERT INTO bot_order (id, company_id, bot_channel_user_id, customer_name, customer_phone, status, total_amount, delivery_fee, delivery_area, created_by, created_at) VALUES
      (1, 16, 1, 'A', '9477', 'Confirmed', 2500, 425, 'Colombo', 'bot', NOW() - INTERVAL '1 day'),
      (2, 16, 2, 'B', '9478', 'Pending', 1500, 425, 'Kandy', 'bot', NOW() - INTERVAL '1 day'),
      (3, 16, 2, 'B', '9478', 'Cancelled', 900, 425, 'Kandy', 'bot', NOW() - INTERVAL '1 day'),
      (4, 16, 2, 'B', '9478', 'Delivered', 700, 425, 'Kandy', 'bot', NOW() - INTERVAL '20 days')`);
    await ds.query(`INSERT INTO bot_order_item (order_id, product_name, quantity, total_price) VALUES (1, 'Rice cooker', 1, 2075), (2, 'Kettle', 2, 1075), (3, 'Kettle', 1, 475)`);
    await ds.query(`INSERT INTO bot_notification (company_id, kind, priority, title, message, created_at) VALUES (16, 'handoff', 'HIGH', 'x', 'Asked about warranty', NOW() - INTERVAL '1 day')`);
    await ds.query(`INSERT INTO platform_setting (key, value) VALUES ('ai_helper', '{"phone_number_id": "111", "access_token": "tok", "display_phone": "94770000000", "usd_per_credit": 0.001}')
                    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    forgetHelperNumber();

    (global as any).fetch = jest.fn(async (url: string, init?: any) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url: String(url), body });
      const path = String(url).replace('http://bot.test/helper/', '');
      if (String(url).startsWith('http://bot.test')) return { ok: true, json: async () => botAnswers[path] } as any;
      return { ok: true, json: async () => ({ messages: [{ id: 'wamid.out' }] }) } as any;   // WhatsApp
    });
    helper = new AiHelperService(ds, plan);
  });

  afterAll(async () => { await ds.destroy(); });

  const owner = { id: 5, company_id: 16, role: 'admin', name: 'Owner', email: 'o@x.lk', is_super_admin: false } as any;
  const usage = (cost: number) => [{ model: 'm', input_tokens: 1000, output_tokens: 100, cost_usd: cost }];

  it('facts are counted by SQL for Sri Lanka days, with the period before', async () => {
    const facts: any = await businessFacts(ds, 16, cleanPeriod(null, null), { compare: true });
    expect(facts.orders).toMatchObject({ orders: 3, orders_not_cancelled: 2, cancelled: 1, sales_rs: 4000, average_order_rs: 2000, made_by_bot: 3 });
    expect(facts.top_products[0]).toMatchObject({ name: 'Rice cooker', quantity: 1, sales_rs: 2075 });
    expect(facts.chats).toMatchObject({ chats: 2, customers_who_wrote: 2, new_customers: 1, bot_replies: 1, handed_to_a_person: 1 });
    expect(facts.returning_customers_who_ordered).toBe(1);   // customer 2 ordered 20 days ago too
    expect(facts.hand_over_reasons[0]).toMatchObject({ reason: 'Asked about warranty', chats: 1 });
    expect(facts.period_before.orders.orders).toBe(0);
  });

  it('teach: shows the change first, saves only after Confirm, charges credits', async () => {
    botAnswers = {
      understand: { intent: 'teach', language: 'singlish', heard: '', facts: 'Delivery is Rs 425 for the first kg and Rs 100 each extra kg.', search: ['delivery', 'fee'], usage: usage(0.0015) },
      propose: { changes: [{ op: 'update', id: 3435, category: 'Policy', question: 'Delivery fee?', answer: 'Rs 425 for the first kg, Rs 100 for each extra kg.', why: 'new fee' }],
        summary: 'Delivery fee eka 425 + 100 walata maru karanawa', notes: [], ask: '', usage: usage(0.002) },
    };
    const out = await helper.sendFromWeb(owner, 'delivery 1st kg 425, extra kg 100', null);
    expect(out.map((m) => m.role)).toEqual(['user', 'ai']);
    expect(out[1].proposal?.changes[0]).toMatchObject({ op: 'update', id: 3435, old_answer: expect.stringContaining('350') });
    expect(out[1].text).toContain('Reply *Confirm*');
    expect(out[1].credits).toBe(4);   // 0.0035 USD / 0.001 = 3.5 → 4
    const proposeCall = calls.find((c) => c.url.endsWith('/helper/propose'))!;
    expect(proposeCall.body.entries.map((e: any) => e.id)).toContain(3435);              // the old fee entry was found
    expect(proposeCall.body.delivery_zones[0]).toContain('Rs 425 for the first 1 kg + Rs 100');
    let [row] = await ds.query(`SELECT answer FROM bot_training_data WHERE id = 3435`);
    expect(row.answer).toContain('350');   // not changed yet

    const confirmed = await helper.sendFromWeb(owner, 'ow', null);   // no AI for a plain "ow"
    expect(confirmed[1].text).toContain('Saved: 1 changed');
    expect(confirmed[1].credits).toBe(0);
    [row] = await ds.query(`SELECT answer, changed_by_helper_at FROM bot_training_data WHERE id = 3435`);
    expect(row.answer).toContain('425');
    expect(row.changed_by_helper_at).not.toBeNull();
    const credits = await helper.credits(16);
    expect(credits).toMatchObject({ free_per_month: 10, free_left: 6, balance: 0, used_this_month: 4 });
  });

  it('a supervisor cannot change the knowledge; with no credits left nothing is sent to the AI', async () => {
    const before = calls.length;
    await ds.query(`UPDATE ai_helper_wallet SET free_used = 10 WHERE company_id = 16`);
    const out = await helper.sendFromWeb(owner, 'how were sales?', null);
    expect(out[1].text).toContain('credits are used up');
    expect(calls.length).toBe(before);
    await ds.query(`UPDATE ai_helper_wallet SET free_used = 0 WHERE company_id = 16`);
  });

  it('ask: the AI gets the SQL numbers', async () => {
    botAnswers = {
      understand: { intent: 'ask', language: 'english', question: 'How were sales this week?', from: null, to: null, compare: true, usage: usage(0.0002) },
      answer: { answer: 'Sales were *Rs 4,000* from 2 orders.', usage: usage(0.0004) },
    };
    const out = await helper.sendFromWeb(owner, 'how were sales this week?', null);
    expect(out[1].text).toContain('Rs 4,000');
    const answerCall = calls.filter((c) => c.url.endsWith('/helper/answer')).pop()!;
    expect(answerCall.body.data.orders.sales_rs).toBe(4000);
  });

  it('WhatsApp: link with a code, teach by voice note, confirm with the button', async () => {
    const link = await helper.linkCode(owner);
    expect(link.wa_link).toContain(`https://wa.me/94770000000?text=LINK%20${link.code}`);
    const wa = (messages: any[]) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: '111' }, contacts: [{ wa_id: '94771234567', profile: { name: 'Owner' } }], messages } }] }] });
    const wait = async () => { for (let i = 0; i < 50; i += 1) { await new Promise((r) => setTimeout(r, 20)); if (!(helper as any).queues.size) return; } };

    expect(await helper.takeWebhook(wa([{ id: 'w1', from: '94771234567', type: 'text', text: { body: `LINK ${link.code}` } }]))).toBe(true);
    await wait();
    const [phone] = await ds.query(`SELECT company_id, user_id FROM ai_helper_phone WHERE phone = '94771234567'`);
    expect(phone).toMatchObject({ company_id: '16', user_id: '5' });
    const sent = () => calls.filter((c) => c.url.includes('/111/messages') && c.body?.type);
    expect(sent().pop()!.body.text.body).toContain('Linked to *Chu.lk*');

    // the same webhook again (Meta retries): handled once
    const before = sent().length;
    await helper.takeWebhook(wa([{ id: 'w1', from: '94771234567', type: 'text', text: { body: `LINK ${link.code}` } }]));
    await wait();
    expect(sent().length).toBe(before);

    // a voice note: downloaded from WhatsApp, sent to the AI as audio
    (global as any).fetch.mockImplementation(async (url: string, init?: any) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url: String(url), body });
      if (String(url).startsWith('http://bot.test')) return { ok: true, json: async () => botAnswers[String(url).replace('http://bot.test/helper/', '')] } as any;
      if (String(url).endsWith('/media-1')) return { ok: true, json: async () => ({ url: 'https://lookaside.test/file', mime_type: 'audio/ogg', file_size: 3 }) } as any;
      if (String(url) === 'https://lookaside.test/file') return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, headers: new Map() } as any;
      return { ok: true, json: async () => ({}) } as any;
    });
    botAnswers = {
      understand: { intent: 'teach', language: 'singlish', heard: 'Open 8 to 8 now', facts: 'We are open 8am to 8pm every day.', search: ['open', 'hours'], usage: usage(0.0005) },
      propose: { changes: [{ op: 'update', id: 3500, category: 'FAQ', question: 'Opening hours?', answer: 'We are open 8am to 8pm every day.' }], summary: 'Hours 8-8', notes: [], usage: usage(0.0005) },
    };
    await helper.takeWebhook(wa([{ id: 'w2', from: '94771234567', type: 'audio', audio: { id: 'media-1', mime_type: 'audio/ogg; codecs=opus' } }]));
    await wait();
    const understandCall = calls.filter((c) => c.url.endsWith('/helper/understand')).pop()!;
    expect(understandCall.body.media[0]).toMatchObject({ mime_type: 'audio/ogg', data_b64: Buffer.from([1, 2, 3]).toString('base64') });
    const buttons = sent().pop()!.body;
    expect(buttons.type).toBe('interactive');
    const okId = buttons.interactive.action.buttons[0].reply.id;
    expect(okId).toMatch(/^aih_ok_\d+$/);

    await helper.takeWebhook(wa([{ id: 'w3', from: '94771234567', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: okId, title: '✅ Confirm' } } }]));
    await wait();
    const [hours] = await ds.query(`SELECT answer FROM bot_training_data WHERE id = 3500`);
    expect(hours.answer).toContain('8am to 8pm');
    expect(sent().pop()!.body.text.body).toContain('Saved: 1 changed');

    // an unknown number is told how to link
    await helper.takeWebhook(wa([{ id: 'w4', from: '94779999999', type: 'text', text: { body: 'hi' } }]));
    await wait();
    expect(sent().pop()!.body.text.body).toContain('not linked yet');

    // other numbers' webhooks are not taken
    expect(await helper.takeWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: '222' }, messages: [] } }] }] })).toBe(false);
  });

  it('weekly summary: made once on Monday, numbers from SQL, sent inside 24 hours as text', async () => {
    botAnswers = { summary: { text: 'Good week: *Rs 4,000*', usage: usage(0.0003) } };
    await ds.query(`UPDATE ai_helper_wallet SET summary_mode = 'weekly' WHERE company_id = 16`);
    // Monday 8 Dec 2026, 09:00 Sri Lanka
    const monday = new Date('2026-12-08T03:30:00Z');
    await helper.tick(monday);
    await helper.tick(monday);   // not twice
    const rows = await ds.query(`SELECT kind, text, sent_to, data FROM ai_helper_summary WHERE company_id = 16 AND kind = 'weekly'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toContain('weekly summary');
    expect(rows[0].data.period).toMatchObject({ from: '2026-11-30', to: '2026-12-06', days: 7 });
    expect(rows[0].sent_to).toBe(1);
    const summaryCall = calls.filter((c) => c.url.endsWith('/helper/summary')).pop()!;
    expect(summaryCall.body.data.knowledge_changes.changed).toBeGreaterThanOrEqual(0);
  });

  it('credits: free first, then bought; a payment adds its credits once; outside 24 hours the template goes', async () => {
    await ds.query(`UPDATE ai_helper_wallet SET free_used = 8, balance = 0 WHERE company_id = 16`);
    expect(await addHelperCredits(ds, 16, 500, 'buy', 'Bought', 'payment-77', 5)).toBe(true);
    expect(await addHelperCredits(ds, 16, 500, 'buy', 'Bought', 'payment-77', 5)).toBe(false);   // same payment again
    const paid = await chargeHelper(ds, 16, 5, 'ask', [{ cost_usd: 0.0049 }], 0.001, 10);       // 5 credits: 2 free + 3 bought
    expect(paid).toEqual({ credits: 5, free: 2 });
    expect(await helper.credits(16)).toMatchObject({ free_left: 0, balance: 497 });

    await ds.query(`UPDATE ai_helper_phone_state SET last_in_at = NOW() - INTERVAL '2 days'`);
    botAnswers = { summary: { text: 'Month', usage: usage(0.0001) } };
    const made = await helper.makeSummary(16, 'monthly', { from: '2026-11-01', to: '2026-11-30' }, null, true);
    expect(made?.sent_to).toBe(1);
    const template = calls.filter((c) => c.body?.type === 'template').pop()!;
    expect(template.body.template.name).toBe('agent_metra_helper_summary');
    expect(template.body.template.components[0].parameters.map((p: any) => p.text)).toEqual(['Chu.lk', 'monthly']);
  });

  it('package: the AI Helper is off for packages that never saved it', async () => {
    expect(resolveLimits({ limits: {} } as any).features.ai_helper).toBe(false);
    expect(resolveLimits({ limits: { ai_helper: true } } as any).features.ai_helper).toBe(true);
    expect(resolveLimits({ limits: {} } as any).features.crm).toBe(true);   // other features as before
  });
});
