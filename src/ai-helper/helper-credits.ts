import type { DataSource, EntityManager } from 'typeorm';

/**
 * AI Helper credits (separate from the bot credits). Free credits come with the package every month (used first, not
 * carried over); bought credits (AI Helper packs) stay until used. Every AI call is charged by what it really cost:
 * credits = cost in USD / usd_per_credit (super admin setting), at least 1 for a call that ran.
 */
type Db = DataSource | EntityManager;

export const DEFAULT_USD_PER_CREDIT = 0.0005;

/** "2026-12" in Sri Lanka time – the free credits start again every month. */
export const helperMonth = (at = new Date()) => new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 7);

export type HelperUsage = { model?: string; input_tokens?: number; output_tokens?: number; cost_usd?: number };

/** Credits for some AI calls (at least 1 when anything ran). */
export function creditsFor(usages: HelperUsage[], usdPerCredit: number): number {
  const cost = usages.reduce((sum, u) => sum + Math.max(0, Number(u.cost_usd) || 0), 0);
  if (!usages.length) return 0;
  const per = usdPerCredit > 0 ? usdPerCredit : DEFAULT_USD_PER_CREDIT;
  return Math.max(1, Math.ceil(cost / per - 1e-9));
}

export async function ensureWallet(db: Db, companyId: number) {
  const month = helperMonth();
  await db.query(`INSERT INTO ai_helper_wallet (company_id, free_month) VALUES ($1, $2) ON CONFLICT (company_id) DO NOTHING`, [companyId, month]);
  await db.query(`UPDATE ai_helper_wallet SET free_month = $2, free_used = 0 WHERE company_id = $1 AND free_month IS DISTINCT FROM $2`, [companyId, month]);
  const [row] = await db.query(`SELECT * FROM ai_helper_wallet WHERE company_id = $1`, [companyId]);
  return row as { company_id: number; balance: number; free_month: string; free_used: number; summary_mode: string; last_summary_at: Date | null };
}

/** Adds (or with a negative number takes away) bought / given credits. A ref is used once. */
export async function addHelperCredits(db: Db, companyId: number, credits: number, kind: 'buy' | 'adjust', note: string, ref: string | null, userId: number | null) {
  const rows: Array<{ id: number }> = await db.query(`
    INSERT INTO ai_helper_tx (company_id, credits, kind, note, ref, created_by) VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (ref) WHERE ref IS NOT NULL DO NOTHING RETURNING id`, [companyId, Math.trunc(credits), kind, note.slice(0, 300), ref, userId]);
  if (!rows.length) return false;
  await ensureWallet(db, companyId);
  await db.query(`UPDATE ai_helper_wallet SET balance = GREATEST(0, balance + $2), updated_at = NOW() WHERE company_id = $1`, [companyId, Math.trunc(credits)]);
  return true;
}

/**
 * Takes the credits of some AI calls: this month's free credits first, then bought ones (never below 0 – a call that
 * started with credits left always finishes). Keeps one usage row per call.
 */
export async function chargeHelper(db: DataSource, companyId: number, userId: number | null, action: string, usages: HelperUsage[], usdPerCredit: number, freePerMonth: number) {
  const credits = creditsFor(usages, usdPerCredit);
  if (!credits) return { credits: 0, free: 0 };
  await ensureWallet(db, companyId);
  return db.transaction(async (m) => {
    const [w] = await m.query(`SELECT balance, free_used FROM ai_helper_wallet WHERE company_id = $1 FOR UPDATE`, [companyId]);
    const freeLeft = Math.max(0, freePerMonth - Number(w?.free_used ?? 0));
    const fromFree = Math.min(freeLeft, credits);
    const fromBalance = Math.min(Math.max(0, Number(w?.balance ?? 0)), credits - fromFree);
    await m.query(`UPDATE ai_helper_wallet SET free_used = free_used + $2, balance = balance - $3, updated_at = NOW() WHERE company_id = $1`, [companyId, fromFree, fromBalance]);
    let left = credits;
    for (const [index, usage] of usages.entries()) {
      const share = index === usages.length - 1 ? left : Math.min(left, creditsFor([usage], usdPerCredit));
      left -= share;
      await m.query(`
        INSERT INTO ai_helper_usage (company_id, user_id, action, model, input_tokens, output_tokens, cost_usd, credits, credits_free)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [companyId, userId, action.slice(0, 20), String(usage.model ?? '').slice(0, 80), Math.trunc(Number(usage.input_tokens) || 0),
        Math.trunc(Number(usage.output_tokens) || 0), Number(usage.cost_usd) || 0, share, index === 0 ? fromFree : 0]);
    }
    return { credits, free: fromFree };
  });
}
