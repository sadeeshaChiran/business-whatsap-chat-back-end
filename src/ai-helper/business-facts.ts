import type { DataSource } from 'typeorm';

/**
 * The numbers the AI Helper answers from (the AI never counts or guesses: everything here is SQL).
 * A period is Sri Lanka days, from and to included. The period before has the same length, just before it.
 * Some tables store "timestamp without time zone", others timestamptz: `::timestamptz` turns both into a real instant.
 */
const TZ = 'Asia/Colombo';
const num = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const money = (value: unknown) => Math.round(num(value));
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today in Sri Lanka, "YYYY-MM-DD". */
export const colomboDay = (at = new Date()) => new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10);

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** A safe period: valid dates, from <= to, not in the future, at most 366 days. Default: the last 7 days. */
export function cleanPeriod(from?: string | null, to?: string | null, today = colomboDay()): { from: string; to: string; days: number } {
  let end = to && DAY.test(to) ? to : today;
  if (end > today) end = today;
  let start = from && DAY.test(from) ? from : addDays(end, -6);
  if (start > end) [start, end] = [end, start];
  if (end > today) end = today;
  let days = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > 366) { start = addDays(end, -365); days = 366; }
  return { from: start, to: end, days };
}

type Row = Record<string, unknown>;

export async function businessFacts(ds: DataSource, companyId: number, period: { from: string; to: string }, options: { compare?: boolean } = {}) {
  const { from, to, days } = cleanPeriod(period.from, period.to);
  const prevFrom = addDays(from, -days);
  // instants: Sri Lanka midnight of `from`, midnight after `to`, and the start of the period before
  const [range] = await ds.query(
    `SELECT ($1::date)::timestamp AT TIME ZONE '${TZ}' AS start, ($2::date + 1)::timestamp AT TIME ZONE '${TZ}' AS "end",
            ($3::date)::timestamp AT TIME ZONE '${TZ}' AS prev_start`, [from, to, prevFrom]) as Array<{ start: Date; end: Date; prev_start: Date }>;
  const p = [companyId, range.start, range.end];

  const orderTotals = async (start: Date, end: Date) => {
    const [row] = await ds.query(
      `SELECT COUNT(*)::int AS orders,
              COUNT(*) FILTER (WHERE o.status::text <> 'Cancelled')::int AS active_orders,
              COUNT(*) FILTER (WHERE o.status::text = 'Cancelled')::int AS cancelled,
              COALESCE(SUM(o.total_amount) FILTER (WHERE o.status::text <> 'Cancelled'), 0) AS sales,
              COALESCE(SUM(o.delivery_fee) FILTER (WHERE o.status::text <> 'Cancelled'), 0) AS delivery_fees,
              COUNT(*) FILTER (WHERE COALESCE(o.created_by, 'bot') = 'bot')::int AS by_bot,
              COUNT(DISTINCT o.bot_channel_user_id)::int AS customers
         FROM bot_order o WHERE CAST(o.company_id AS BIGINT) = $1 AND o.created_at::timestamptz >= $2 AND o.created_at::timestamptz < $3`,
      [companyId, start, end]) as Row[];
    const active = num(row?.active_orders);
    return {
      orders: num(row?.orders), orders_not_cancelled: active, cancelled: num(row?.cancelled), sales_rs: money(row?.sales),
      average_order_rs: active ? money(num(row?.sales) / active) : 0, delivery_fees_rs: money(row?.delivery_fees),
      made_by_bot: num(row?.by_bot), made_by_team: num(row?.orders) - num(row?.by_bot), customers_who_ordered: num(row?.customers),
    };
  };

  const chatTotals = async (start: Date, end: Date) => {
    const [row] = await ds.query(
      `SELECT COUNT(DISTINCT m.conversation_id) FILTER (WHERE m.direction::text = 'inbound')::int AS chats,
              COUNT(DISTINCT cu.id) FILTER (WHERE m.direction::text = 'inbound')::int AS customers,
              COUNT(*) FILTER (WHERE m.direction::text = 'inbound')::int AS received,
              COUNT(*) FILTER (WHERE m.direction::text = 'outbound' AND m.source = 'sales_bot')::int AS bot_replies,
              COUNT(*) FILTER (WHERE m.direction::text = 'outbound' AND m.source IN ('agent', 'admin'))::int AS team_replies
         FROM bot_message m JOIN bot_conversation c ON c.id = m.conversation_id JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE CAST(cu.company_id AS BIGINT) = $1 AND m.created_at::timestamptz >= $2 AND m.created_at::timestamptz < $3`,
      [companyId, start, end]) as Row[];
    const [fresh] = await ds.query(
      `SELECT COUNT(*)::int AS n FROM bot_channel_user cu
        WHERE CAST(cu.company_id AS BIGINT) = $1 AND cu.system_kind IS NULL AND cu.created_at::timestamptz >= $2 AND cu.created_at::timestamptz < $3`,
      [companyId, start, end]) as Row[];
    const [handoffs] = await ds.query(
      `SELECT COUNT(*)::int AS n FROM bot_notification n WHERE n.company_id = $1 AND n.kind = 'handoff' AND n.created_at::timestamptz >= $2 AND n.created_at::timestamptz < $3`,
      [companyId, start, end]) as Row[];
    return {
      chats: num(row?.chats), customers_who_wrote: num(row?.customers), new_customers: num(fresh?.n), messages_received: num(row?.received),
      bot_replies: num(row?.bot_replies), team_replies: num(row?.team_replies), handed_to_a_person: num(handoffs?.n),
    };
  };

  const [orders, chats] = await Promise.all([orderTotals(range.start, range.end), chatTotals(range.start, range.end)]);
  const conversion = chats.customers_who_wrote ? Math.round((orders.customers_who_ordered / chats.customers_who_wrote) * 1000) / 10 : 0;

  const byStatus = await ds.query(
    `SELECT o.status::text AS status, COUNT(*)::int AS n FROM bot_order o
      WHERE CAST(o.company_id AS BIGINT) = $1 AND o.created_at::timestamptz >= $2 AND o.created_at::timestamptz < $3 GROUP BY 1 ORDER BY 2 DESC`, p) as Row[];

  const products = await ds.query(
    `SELECT i.product_name AS name, SUM(i.quantity)::int AS quantity, COALESCE(SUM(i.total_price), 0) AS sales, COUNT(DISTINCT o.id)::int AS orders
       FROM bot_order_item i JOIN bot_order o ON o.id = i.order_id
      WHERE CAST(o.company_id AS BIGINT) = $1 AND o.created_at::timestamptz >= $2 AND o.created_at::timestamptz < $3 AND o.status::text <> 'Cancelled'
      GROUP BY 1 ORDER BY 3 DESC, 2 DESC LIMIT 12`, p) as Row[];

  const daily = days <= 62 ? await ds.query(
    `SELECT to_char(o.created_at::timestamptz AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS day, COUNT(*)::int AS orders,
            COALESCE(SUM(o.total_amount), 0) AS sales
       FROM bot_order o WHERE CAST(o.company_id AS BIGINT) = $1 AND o.created_at::timestamptz >= $2 AND o.created_at::timestamptz < $3
        AND o.status::text <> 'Cancelled' GROUP BY 1 ORDER BY 1`, p) as Row[] : [];

  const areas = await ds.query(
    `SELECT COALESCE(NULLIF(TRIM(o.delivery_area), ''), 'not given') AS area, COUNT(*)::int AS orders, COALESCE(SUM(o.total_amount), 0) AS sales
       FROM bot_order o WHERE CAST(o.company_id AS BIGINT) = $1 AND o.created_at::timestamptz >= $2 AND o.created_at::timestamptz < $3
        AND o.status::text <> 'Cancelled' GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, p) as Row[];

  const payments = await ds.query(
    `SELECT COALESCE(NULLIF(TRIM(o.payment_method), ''), 'not given') AS method, COUNT(*)::int AS orders
       FROM bot_order o WHERE CAST(o.company_id AS BIGINT) = $1 AND o.created_at::timestamptz >= $2 AND o.created_at::timestamptz < $3
        AND o.status::text <> 'Cancelled' GROUP BY 1 ORDER BY 2 DESC LIMIT 6`, p) as Row[];

  const cancelReasons = await ds.query(
    `SELECT LEFT(COALESCE(NULLIF(TRIM(h.note), ''), NULLIF(TRIM(h.message), ''), 'no reason given'), 90) AS reason, COUNT(DISTINCT h.order_id)::int AS n
       FROM bot_order_status_history h JOIN bot_order o ON o.id = h.order_id
      WHERE CAST(o.company_id AS BIGINT) = $1 AND h.status::text = 'Cancelled' AND h.created_at::timestamptz >= $2 AND h.created_at::timestamptz < $3
      GROUP BY 1 ORDER BY 2 DESC LIMIT 6`, p).catch(() => []) as Row[];

  const handoffReasons = await ds.query(
    `SELECT LEFT(regexp_replace(n.message, '\\s*\\((bot switched off|bot keeps replying)[^)]*\\)\\s*$', ''), 90) AS reason, COUNT(*)::int AS n
       FROM bot_notification n WHERE n.company_id = $1 AND n.kind = 'handoff' AND n.created_at::timestamptz >= $2 AND n.created_at::timestamptz < $3
      GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, p) as Row[];

  const agents = await ds.query(
    `WITH r AS (
       SELECT m.sender_user_id AS user_id, COUNT(*)::int AS replies, COUNT(DISTINCT m.conversation_id)::int AS chats
         FROM bot_message m JOIN bot_conversation c ON c.id = m.conversation_id JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE CAST(cu.company_id AS BIGINT) = $1 AND m.direction::text = 'outbound' AND m.source IN ('agent', 'admin') AND m.sender_user_id IS NOT NULL
          AND m.created_at::timestamptz >= $2 AND m.created_at::timestamptz < $3 GROUP BY 1),
     o AS (
       SELECT COALESCE(o.created_by_user_id, o.agent_id) AS user_id, COUNT(*)::int AS orders, COALESCE(SUM(o.total_amount), 0) AS sales
         FROM bot_order o WHERE CAST(o.company_id AS BIGINT) = $1 AND o.created_at::timestamptz >= $2 AND o.created_at::timestamptz < $3
          AND o.status::text <> 'Cancelled' AND COALESCE(o.created_by_user_id, o.agent_id) IS NOT NULL GROUP BY 1)
     SELECT u.name, COALESCE(r.replies, 0) AS replies, COALESCE(r.chats, 0) AS chats, COALESCE(o.orders, 0) AS orders, COALESCE(o.sales, 0) AS sales
       FROM app_user u LEFT JOIN r ON r.user_id = u.id LEFT JOIN o ON o.user_id = u.id
      WHERE (r.user_id IS NOT NULL OR o.user_id IS NOT NULL) ORDER BY 2 DESC LIMIT 12`, p) as Row[];

  const [repeat] = await ds.query(
    `SELECT COUNT(*)::int AS n FROM (
       SELECT o.bot_channel_user_id FROM bot_order o
        WHERE CAST(o.company_id AS BIGINT) = $1 AND o.status::text <> 'Cancelled' AND o.created_at::timestamptz < $3
        GROUP BY 1 HAVING COUNT(*) FILTER (WHERE o.created_at::timestamptz >= $2) > 0 AND COUNT(*) FILTER (WHERE o.created_at::timestamptz < $2) > 0) x`, p) as Row[];

  const hours = await ds.query(
    `SELECT EXTRACT(HOUR FROM m.created_at::timestamptz AT TIME ZONE '${TZ}')::int AS hour, COUNT(*)::int AS n
       FROM bot_message m JOIN bot_conversation c ON c.id = m.conversation_id JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
      WHERE CAST(cu.company_id AS BIGINT) = $1 AND m.direction::text = 'inbound' AND m.created_at::timestamptz >= $2 AND m.created_at::timestamptz < $3
      GROUP BY 1 ORDER BY 2 DESC LIMIT 3`, p) as Row[];

  const bookings = await ds.query(
    `SELECT b.status::text AS status, COUNT(*)::int AS n, COALESCE(SUM(b.price), 0) AS value FROM bot_booking b
      WHERE CAST(b.company_id AS BIGINT) = $1 AND b.created_at::timestamptz >= $2 AND b.created_at::timestamptz < $3 GROUP BY 1`, p).catch(() => []) as Row[];

  const facts: Record<string, unknown> = {
    period: { from, to, days, time_zone: 'Sri Lanka' },
    orders: { ...orders, by_status: byStatus.map((r) => ({ status: String(r.status), orders: num(r.n) })) },
    chats: { ...chats, customers_who_ordered_percent: conversion },
    top_products: products.map((r) => ({ name: String(r.name), quantity: num(r.quantity), orders: num(r.orders), sales_rs: money(r.sales) })),
    delivery_areas: areas.map((r) => ({ area: String(r.area), orders: num(r.orders), sales_rs: money(r.sales) })),
    payment_methods: payments.map((r) => ({ method: String(r.method), orders: num(r.orders) })),
    cancel_reasons: cancelReasons.map((r) => ({ reason: String(r.reason), orders: num(r.n) })),
    hand_over_reasons: handoffReasons.map((r) => ({ reason: String(r.reason ?? '').trim() || '—', chats: num(r.n) })),
    team: agents.map((r) => ({ name: String(r.name), replies: num(r.replies), chats: num(r.chats), orders: num(r.orders), sales_rs: money(r.sales) })),
    returning_customers_who_ordered: num(repeat?.n),
    busiest_hours: hours.map((r) => ({ hour: `${String(num(r.hour)).padStart(2, '0')}:00`, messages: num(r.n) })),
  };
  if (daily.length) facts.daily = daily.map((r) => ({ day: String(r.day), orders: num(r.orders), sales_rs: money(r.sales) }));
  if (bookings.length) facts.bookings = bookings.map((r) => ({ status: String(r.status), bookings: num(r.n), value_rs: money(r.value) }));
  if (options.compare !== false) {
    const [prevOrders, prevChats] = await Promise.all([orderTotals(range.prev_start, range.start), chatTotals(range.prev_start, range.start)]);
    facts.period_before = { from: prevFrom, to: addDays(from, -1), orders: prevOrders, chats: prevChats };
  }
  return facts;
}

/** Knowledge changes in a period (for the summary): what was added, changed and removed. */
export async function knowledgeChanges(ds: DataSource, companyId: number, start: Date, end: Date) {
  const rows = await ds.query(
    `SELECT id, category, LEFT(question, 120) AS question, is_active, created_at, updated_at, changed_by_helper_at
       FROM bot_training_data WHERE company_id = $1 AND updated_at >= $2 AND updated_at < $3 ORDER BY updated_at DESC LIMIT 200`,
    [companyId, start, end]) as Array<{ id: number; category: string; question: string; is_active: boolean; created_at: Date; updated_at: Date; changed_by_helper_at: Date | null }>;
  const added = rows.filter((r) => r.is_active && new Date(r.created_at) >= start);
  const removed = rows.filter((r) => !r.is_active);
  const changed = rows.filter((r) => r.is_active && new Date(r.created_at) < start);
  const list = (items: typeof rows) => items.slice(0, 8).map((r) => `${r.question}${r.category ? ` (${r.category})` : ''}`);
  return {
    added: added.length, changed: changed.length, removed: removed.length,
    by_ai_helper: rows.filter((r) => r.changed_by_helper_at && new Date(r.changed_by_helper_at) >= start).length,
    added_examples: list(added), changed_examples: list(changed), removed_examples: list(removed),
  };
}
