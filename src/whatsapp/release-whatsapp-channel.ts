/** Anything that runs SQL: DataSource, EntityManager, a transaction manager. */
type Db = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

/**
 * Takes one WhatsApp number off a workspace completely – as if it was never connected. Chats, customers and orders stay.
 * When it was the main number and another number is left, that one becomes the main number.
 */
export async function releaseWhatsappChannel(db: Db, companyId: number, channelId: number): Promise<void> {
  const rows = (await db.query(
    `SELECT id, is_primary FROM whatsapp_channels WHERE company_id = $1 ORDER BY is_primary DESC, id ASC`,
    [companyId])) as Array<{ id: number | string; is_primary: boolean }>;
  const row = rows.find((r) => Number(r.id) === Number(channelId));
  if (!row) return;
  const others = rows.filter((r) => Number(r.id) !== Number(channelId));
  // remember it: the same number connected again gets its chats back (adoptOldChats)
  await db.query(
    `INSERT INTO whatsapp_channel_history (company_id, channel_id, display_phone, meta_phone_number_id, label, purpose, agent_ids)
     SELECT company_id, id, display_phone, meta_phone_number_id, label, purpose, agent_ids FROM whatsapp_channels WHERE id = $1 AND company_id = $2`,
    [channelId, companyId]).catch(() => undefined);
  await db.query(`UPDATE bot_channel_user SET whatsapp_channel_id = NULL WHERE company_id = $1 AND whatsapp_channel_id = $2`, [companyId, channelId]);
  await db.query(`DELETE FROM whatsapp_channels WHERE id = $1 AND company_id = $2`, [channelId, companyId]);
  if (others.length && (row.is_primary || !others.some((r) => r.is_primary))) {
    await db.query(`UPDATE whatsapp_channels SET is_primary = (id = $1) WHERE company_id = $2`, [Number(others[0].id), companyId]);
  }
}

/** Connecting a number that another workspace still has: Meta just confirmed this login owns it, so it moves here. */
export async function releaseWhatsappNumberFromOtherCompanies(db: Db, companyId: number, phoneNumberId: string): Promise<number> {
  const id = String(phoneNumberId ?? '').trim();
  if (!id) return 0;
  const rows = (await db.query(
    `SELECT id, company_id FROM whatsapp_channels WHERE meta_phone_number_id = $1 AND company_id <> $2`,
    [id, companyId])) as Array<{ id: number | string; company_id: number | string }>;
  for (const row of rows) await releaseWhatsappChannel(db, Number(row.company_id), Number(row.id));
  return rows.length;
}

const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '');

/**
 * A number was connected (again): chats of the same number that was removed before (same phone or same Meta number id)
 * come back to it – the customers, their messages and orders point to the new number, and its agents, label and purpose
 * are kept when the new one has none. Also adopts customers left without a number whose first number was the old one.
 * Returns how many customers came back.
 */
export async function adoptOldChats(db: Db, companyId: number, channelId: number): Promise<number> {
  const [channel] = (await db.query(
    `SELECT id, display_phone, meta_phone_number_id, label, purpose, agent_ids FROM whatsapp_channels WHERE id = $1 AND company_id = $2`,
    [channelId, companyId])) as Array<{ id: number; display_phone: string | null; meta_phone_number_id: string | null; label: string | null; purpose: string | null; agent_ids: unknown[] | null }>;
  if (!channel) return 0;
  const phone = digits(channel.display_phone);
  const metaId = String(channel.meta_phone_number_id ?? '').trim();
  if (!phone && !metaId) return 0;
  const history = ((await db.query(
    `SELECT id, channel_id, display_phone, meta_phone_number_id, label, purpose, agent_ids FROM whatsapp_channel_history
      WHERE company_id = $1 AND channel_id <> $2 ORDER BY removed_at DESC`,
    [companyId, channelId]).catch(() => [])) as Array<{ id: number; channel_id: number; display_phone: string | null; meta_phone_number_id: string | null; label: string | null; purpose: string | null; agent_ids: unknown[] | null }>)
    .filter((row) => (phone && digits(row.display_phone) === phone) || (metaId && String(row.meta_phone_number_id ?? '').trim() === metaId));
  if (!history.length) return 0;
  const oldIds = history.map((row) => Number(row.channel_id));
  const [moved] = (await db.query(
    `WITH m AS (UPDATE bot_channel_user SET whatsapp_channel_id = $3
      WHERE company_id = $1 AND platform = 'whatsapp'
        AND (whatsapp_channel_id = ANY($2::int[]) OR (whatsapp_channel_id IS NULL AND first_whatsapp_channel_id = ANY($2::int[])))
      RETURNING id) SELECT COUNT(*)::int AS n FROM m`,
    [companyId, oldIds, channelId])) as Array<{ n: number }>;
  await db.query(`UPDATE bot_channel_user SET first_whatsapp_channel_id = $3 WHERE company_id = $1 AND first_whatsapp_channel_id = ANY($2::int[])`,
    [companyId, oldIds, channelId]);
  await db.query(`UPDATE bot_message m SET whatsapp_channel_id = $3 FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
                   WHERE m.conversation_id = c.id AND cu.company_id = $1 AND m.whatsapp_channel_id = ANY($2::int[])`,
    [companyId, oldIds, channelId]).catch(() => undefined);
  await db.query(`UPDATE bot_order SET whatsapp_channel_id = $3 WHERE company_id = $1 AND whatsapp_channel_id = ANY($2::int[])`,
    [companyId, oldIds, channelId]).catch(() => undefined);
  const last = history[0];
  await db.query(
    `UPDATE whatsapp_channels SET label = COALESCE(label, $3), purpose = COALESCE(purpose, $4),
            agent_ids = CASE WHEN COALESCE(cardinality(agent_ids), 0) = 0 THEN $5::bigint[] ELSE agent_ids END
      WHERE id = $1 AND company_id = $2`,
    [channelId, companyId, last.label, last.purpose, last.agent_ids ?? null]).catch(() => undefined);
  await db.query(`DELETE FROM whatsapp_channel_history WHERE id = ANY($1::int[])`, [history.map((row) => Number(row.id))]);
  return Number(moved?.n ?? 0);
}
