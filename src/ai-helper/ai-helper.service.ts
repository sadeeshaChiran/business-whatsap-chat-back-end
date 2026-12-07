import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomInt } from 'crypto';
import { DataSource } from 'typeorm';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { readDocumentText } from '../bot-admin/document-knowledge';
import { PlanService } from '../platform/plan.service';
import { addDays, businessFacts, cleanPeriod, colomboDay, knowledgeChanges } from './business-facts';
import { addHelperCredits, chargeHelper, ensureWallet, type HelperUsage } from './helper-credits';
import {
  createSummaryTemplate, downloadHelperMedia, forgetHelperNumber, helperNumber, helperNumberReady, parseHelperInbound, rawHelperSetting,
  sendHelperButtons, sendHelperDocument, sendHelperTemplate, sendHelperText, summaryTemplateStatus, webhookPhoneId, type HelperInbound, type HelperNumber,
} from './helper-whatsapp';
import { HelperWebhook } from './helper-webhook';
import { buildReportFile, buildReportPdf, reportColumns, reportFileName, reportText, REPORT_MIME, totalsRow, type ReportColumn, type ReportData, type ReportFormat } from './report-files';
import { REPORT_SCHEMA, reportSandboxReady, runReportSql } from './report-sql';

type Row = Record<string, any>;
export type HelperChange = { op: 'add' | 'update' | 'remove'; id: number | null; category: string; question: string; answer: string; why: string; old_question?: string; old_answer?: string };
export type HelperProposal = { id: number; status: string; summary: string; changes: HelperChange[]; notes: string[]; created_at: Date };
export type HelperReportView = {
  run_id: number; report_id: number; title: string; rows: number; truncated: boolean; format: string; saved: boolean; schedule: string;
  columns: ReportColumn[]; preview: Array<Record<string, unknown>>; totals: Record<string, number> | null; created_at: Date;
};
export type HelperReply = { text: string; proposal?: HelperProposal | null; report?: HelperReportView | null; credits: number; heard?: string };
type Ctx = { companyId: number; userId: number; isOwner: boolean; channel: 'web' | 'whatsapp'; text: string; media?: { buffer: Buffer; mime: string; name: string } | null };
type SummaryMode = 'off' | 'weekly' | 'monthly' | 'manual';

const CONFIRM = /^\s*(ok(ay)?|yes|y|ow|ov|owu|hari|harii|confirm(ed)?|save|apply|done|👍|✅|ඔව්|හරි|ஆம்|சரி)\s*[.!]*\s*$/i;
const CANCEL = /^\s*(no|n|epa|eppa|cancel|stop|nathi|naa|na|don'?t|❌|එපා|නෑ|வேண்டாம்)\s*[.!]*\s*$/i;
const MODES: SummaryMode[] = ['off', 'weekly', 'monthly', 'manual'];
const MAX_FILE = 20 * 1024 * 1024;
const opLabel = { add: '➕ *Add*', update: '✏️ *Change*', remove: '🗑️ *Remove*' } as const;
/** UPDATE / DELETE … RETURNING gives [rows, count] in TypeORM, INSERT … RETURNING gives rows */
const returned = (result: unknown): Row[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : Array.isArray(result) ? result : []) as Row[];
const short = (text: string, size: number) => (text.length > size ? `${text.slice(0, size - 1).trim()}…` : text);

/**
 * AI Helper: the owner's assistant. Teach the bot (voice note, document, photo, text → knowledge changes shown first,
 * saved only after Confirm), ask about the business (numbers from SQL, words from the AI), weekly / monthly summary.
 * Works in the system (AI Helper page) and on the one Agent Metra WhatsApp number. Paid with AI Helper credits.
 */
@Injectable()
export class AiHelperService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiHelperService.name);
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /** messages of one phone are handled one after another (a voice note, then "add this" …) */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly plan: PlanService) {}

  onModuleInit() {
    HelperWebhook.register((body) => this.takeWebhook(body));
    if (process.env.NODE_ENV !== 'test') this.timer = setInterval(() => void this.tick(), 20 * 60_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /* ───────────────────────── access & credits ───────────────────────── */

  async access(companyId: number) {
    const limits = await this.plan.limitsForCompany(companyId);
    return { on: limits.features.ai_helper === true, freePerMonth: Math.max(0, Number(limits.numbers.ai_helper_credits_per_month ?? 0) || 0) };
  }

  async credits(companyId: number) {
    const [{ freePerMonth }, wallet] = await Promise.all([this.access(companyId), ensureWallet(this.ds, companyId)]);
    const freeLeft = Math.max(0, freePerMonth - Number(wallet.free_used));
    const [used] = await this.ds.query(
      `SELECT COALESCE(SUM(credits), 0)::int AS month FROM ai_helper_usage
        WHERE company_id = $1 AND created_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Colombo') AT TIME ZONE 'Asia/Colombo'`, [companyId]);
    return { free_per_month: freePerMonth, free_left: freeLeft, balance: Number(wallet.balance), available: freeLeft + Number(wallet.balance), used_this_month: Number(used?.month ?? 0) };
  }

  private async assertOn(companyId: number) {
    if (!(await this.access(companyId)).on) {
      throw new ForbiddenException({ statusCode: 403, code: 'FEATURE_LOCKED', feature: 'ai_helper', message: 'The AI Helper comes with the Business and Pro packages. Choose one in Billing to use it.' });
    }
  }

  private async charge(ctx: { companyId: number; userId: number | null }, action: string, usages: HelperUsage[]) {
    if (!usages.length) return 0;
    const [{ freePerMonth }, n] = await Promise.all([this.access(ctx.companyId), helperNumber(this.ds)]);
    const result = await chargeHelper(this.ds, ctx.companyId, ctx.userId, action, usages, n.usd_per_credit, freePerMonth);
    return result.credits;
  }

  private async bot<T>(path: string, body: unknown): Promise<T & { usage?: HelperUsage[] }> {
    const base = String(process.env.SALES_BOT_URL ?? '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('SALES_BOT_URL is not set');
    const response = await fetch(`${base}/helper/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Bot-Key': String(process.env.SALES_BOT_API_KEY ?? '') },
      body: JSON.stringify(body), signal: AbortSignal.timeout(Number(process.env.AI_HELPER_TIMEOUT_MS ?? 120_000) || 120_000),
    });
    const data = (await response.json().catch(() => ({}))) as any;
    if (!response.ok) throw new Error(String(data?.detail ?? `AI answered ${response.status}`));
    return data;
  }

  private async company(companyId: number) {
    const [row] = await this.ds.query(`SELECT id, company_name, admin_user_id FROM companies WHERE id = $1`, [companyId]);
    return row as { id: number; company_name: string; admin_user_id: number | null } | undefined;
  }

  /** owner = may change the bot knowledge; supervisor = questions and summaries only; null = no access */
  private async roleIn(companyId: number, userId: number): Promise<'owner' | 'supervisor' | null> {
    const [row] = await this.ds.query(
      `SELECT u.id, u.team_role, u.is_active, u.access_disabled, c.admin_user_id FROM app_user u JOIN companies c ON c.id = $1
        WHERE u.id = $2 AND CAST(u.company_id AS BIGINT) = $1`, [companyId, userId]);
    if (!row || row.is_active === false || row.access_disabled === true) return null;
    if (Number(row.admin_user_id) === Number(userId)) return 'owner';
    return row.team_role === 'supervisor' ? 'supervisor' : null;
  }

  /* ───────────────────────── the page ───────────────────────── */

  async status(user: AuthenticatedUser) {
    const companyId = Number(user.company_id);
    const [access, n] = await Promise.all([this.access(companyId), helperNumber(this.ds)]);
    if (!access.on) return { enabled: false, upgrade: true };
    const [credits, wallet, phones, pending] = await Promise.all([
      this.credits(companyId), ensureWallet(this.ds, companyId),
      this.ds.query(`SELECT p.id, p.phone, p.get_summary, p.user_id, u.name AS user_name, p.created_at FROM ai_helper_phone p
                      LEFT JOIN app_user u ON u.id = p.user_id WHERE p.company_id = $1 ORDER BY p.id`, [companyId]),
      this.pending(companyId),
    ]);
    const packs = await this.ds.query(`SELECT id, name, credits, price FROM ai_helper_pack WHERE is_active ORDER BY sort_order, id`);
    return {
      enabled: true, can_teach: user.role === 'admin',
      credits, summary_mode: wallet.summary_mode, last_summary_at: wallet.last_summary_at,
      whatsapp: { ready: helperNumberReady(n), display_phone: n.display_phone || null, link: n.display_phone ? `https://wa.me/${n.display_phone.replace(/\D/g, '')}` : null },
      phones: phones.map((p: Row) => ({ id: Number(p.id), phone: p.phone, get_summary: p.get_summary, user_name: p.user_name ?? null, mine: Number(p.user_id) === Number(user.id), created_at: p.created_at })),
      pending,
      packs: packs.map((p: Row) => ({ id: Number(p.id), name: p.name, credits: Number(p.credits), price: Number(p.price) })),
    };
  }

  async messages(user: AuthenticatedUser, beforeId?: number) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    const rows: Row[] = await this.ds.query(
      `SELECT m.id, m.channel, m.role, m.text, m.media, m.proposal_id, m.report_run_id, m.credits, m.created_at, m.user_id, u.name AS user_name
         FROM ai_helper_message m LEFT JOIN app_user u ON u.id = m.user_id
        WHERE m.company_id = $1 AND ($2::bigint IS NULL OR m.id < $2) ORDER BY m.id DESC LIMIT 40`, [companyId, beforeId ?? null]);
    const ids = [...new Set(rows.map((r) => Number(r.proposal_id)).filter(Boolean))];
    const proposals = ids.length ? await this.ds.query(`SELECT * FROM ai_helper_proposal WHERE company_id = $1 AND id = ANY($2::bigint[])`, [companyId, ids]) : [];
    const byId = new Map(proposals.map((p: Row) => [Number(p.id), this.proposalView(p)]));
    const runIds = [...new Set(rows.map((r) => Number(r.report_run_id)).filter(Boolean))];
    const reports = new Map<number, HelperReportView>();
    for (const id of runIds) { const view = await this.reportView(companyId, id); if (view) reports.set(id, view); }
    return rows.reverse().map((r) => ({
      id: Number(r.id), channel: r.channel, role: r.role, text: r.text, media: r.media ?? null, credits: Number(r.credits),
      created_at: r.created_at, user_name: r.user_name ?? null, proposal: r.proposal_id ? byId.get(Number(r.proposal_id)) ?? null : null,
      report: r.report_run_id ? reports.get(Number(r.report_run_id)) ?? null : null,
    }));
  }

  /** The AI Helper page: a message (and maybe a file) from the system. */
  async sendFromWeb(user: AuthenticatedUser, text: string, file?: { buffer: Buffer; originalname?: string; mimetype?: string } | null) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    const clean = String(text ?? '').trim().slice(0, 6000);
    if (!clean && !file?.buffer?.length) throw new BadRequestException('Write a message, record a voice note or add a file.');
    const lastId = await this.lastMessageId(companyId);
    await this.handle({
      companyId, userId: Number(user.id), isOwner: user.role === 'admin', channel: 'web', text: clean,
      media: file?.buffer?.length ? { buffer: file.buffer, mime: String(file.mimetype ?? 'application/octet-stream').split(';')[0].trim(), name: String(file.originalname ?? 'file') } : null,
    });
    return (await this.messages(user)).filter((m) => m.id > lastId);
  }

  /** Confirm / Cancel buttons on the page. */
  async decideFromWeb(user: AuthenticatedUser, proposalId: number, decision: 'confirm' | 'cancel') {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    if (decision === 'confirm' && user.role !== 'admin') throw new ForbiddenException('Only the business owner can change the bot knowledge.');
    const [row] = await this.ds.query(`SELECT * FROM ai_helper_proposal WHERE id = $1 AND company_id = $2`, [proposalId, companyId]);
    if (!row) throw new NotFoundException('Not found.');
    const lastId = await this.lastMessageId(companyId);
    await this.saveMessage(companyId, Number(user.id), 'web', 'user', decision === 'confirm' ? '✅ Confirm' : '❌ Cancel');
    const reply = row.status !== 'pending'
      ? { text: `This change was already ${row.status === 'applied' ? 'saved' : 'closed'}.`, credits: 0 }
      : decision === 'confirm' ? await this.apply(row, Number(user.id)) : await this.cancel(row, Number(user.id));
    await this.saveMessage(companyId, null, 'web', 'ai', reply.text, null, Number(row.id), 0);
    return (await this.messages(user)).filter((m) => m.id > lastId);
  }

  private async lastMessageId(companyId: number) {
    const [row] = await this.ds.query(`SELECT COALESCE(MAX(id), 0)::bigint AS id FROM ai_helper_message WHERE company_id = $1`, [companyId]);
    return Number(row?.id ?? 0);
  }

  private async saveMessage(companyId: number, userId: number | null, channel: string, role: 'user' | 'ai', text: string, media: Row | null = null, proposalId: number | null = null, credits = 0, reportRunId: number | null = null): Promise<number> {
    const [row] = await this.ds.query(
      `INSERT INTO ai_helper_message (company_id, user_id, channel, role, text, media, proposal_id, credits, report_run_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [companyId, userId, channel, role, text.slice(0, 20000), media ? JSON.stringify(media) : null, proposalId, credits, reportRunId]);
    return Number(row?.id ?? 0);
  }

  /* ───────────────────────── one message ───────────────────────── */

  async handle(ctx: Ctx): Promise<HelperReply> {
    const media = ctx.media ? { kind: this.mediaKind(ctx.media.mime, ctx.media.name), name: short(ctx.media.name, 80), size: ctx.media.buffer.length } : null;
    const userMessageId = await this.saveMessage(ctx.companyId, ctx.userId, ctx.channel, 'user', ctx.text, media);
    let reply: HelperReply;
    try {
      reply = await this.think(ctx, userMessageId);
    } catch (error) {
      this.logger.warn(`AI Helper ${ctx.companyId}: ${error instanceof Error ? error.message : String(error)}`);
      reply = { text: 'Sorry, I could not do that right now. Please try again in a minute. (No credits were used.)', credits: 0 };
    }
    await this.saveMessage(ctx.companyId, null, ctx.channel, 'ai', reply.text, null, reply.proposal?.id ?? null, reply.credits, reply.report?.run_id ?? null);
    return reply;
  }

  private mediaKind(mime: string, name: string): 'voice' | 'image' | 'pdf' | 'document' | 'video' | 'other' {
    if (mime.startsWith('audio/')) return 'voice';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
    if (/\.(docx|txt|md|csv)$/i.test(name) || mime.startsWith('text/') || mime.includes('wordprocessingml')) return 'document';
    return 'other';
  }

  private async think(ctx: Ctx, userMessageId: number): Promise<HelperReply> {
    const access = await this.access(ctx.companyId);
    if (!access.on) return { text: 'The AI Helper comes with the Business and Pro packages. Choose one in Agent Metra → Billing to use it.', credits: 0 };
    const pending = await this.pendingRow(ctx.companyId);
    const text = ctx.text.trim();

    // no AI (no credits) for the simple ones
    if (!ctx.media) {
      if (pending && CONFIRM.test(text)) return ctx.isOwner ? this.apply(pending, ctx.userId) : { text: 'Only the business owner can change the bot knowledge.', credits: 0 };
      if (pending && CANCEL.test(text)) return this.cancel(pending, ctx.userId);
      if (/^\s*(help|menu|\?|udaw|udau|උදව්)\s*$/i.test(text)) return { text: this.helpText(), credits: 0 };
      if (/^\s*(credits?|balance)\s*$/i.test(text)) {
        const c = await this.credits(ctx.companyId);
        return { text: `💳 AI Helper credits: *${c.available.toLocaleString('en-US')}* left (${c.free_left} free this month + ${c.balance} bought). More in Agent Metra → Billing.`, credits: 0 };
      }
      if (/^\s*(show\s+)?summary\s*$/i.test(text)) return this.latestSummaryReply(ctx);
    }

    const credits = await this.credits(ctx.companyId);
    if (credits.available < 1) return { text: '💳 Your AI Helper credits are used up for this month. Buy an AI Helper pack in Agent Metra → Billing (or wait for next month\'s free credits).', credits: 0 };

    // the file: voice notes, photos and scanned PDFs go to the AI as they are; documents with text go as text (cheaper)
    const parts: Array<{ mime_type: string; data_b64: string }> = [];
    let documentText = '';
    if (ctx.media) {
      const kind = this.mediaKind(ctx.media.mime, ctx.media.name);
      if (ctx.media.buffer.length > MAX_FILE) return { text: 'That file is too big (20 MB at most).', credits: 0 };
      if (kind === 'voice' || kind === 'image') parts.push({ mime_type: ctx.media.mime, data_b64: ctx.media.buffer.toString('base64') });
      else if (kind === 'pdf' || kind === 'document') {
        const read = await readDocumentText({ buffer: ctx.media.buffer, originalname: ctx.media.name, mimetype: ctx.media.mime } as any).catch(() => '');
        if (read.trim().length >= 200 || kind === 'document') documentText = read.trim().slice(0, 30000);
        else parts.push({ mime_type: 'application/pdf', data_b64: ctx.media.buffer.toString('base64') });
        if (!documentText && !parts.length) return { text: 'I could not read that document. Send a PDF, Word (.docx) or text file, or a photo of it.', credits: 0 };
      } else return { text: 'I can read voice notes, photos, PDF, Word (.docx) and text files. Please send one of those.', credits: 0 };
    }

    const company = await this.company(ctx.companyId);
    const history: Row[] = await this.ds.query(
      `SELECT role, text FROM ai_helper_message WHERE company_id = $1 AND id < $2 AND text <> '' ORDER BY id DESC LIMIT 6`, [ctx.companyId, userMessageId]);
    const understood = await this.bot<Row>('understand', {
      business: company?.company_name ?? '', today: colomboDay(), text, media: parts,
      document_text: documentText, document_name: ctx.media?.name ?? '',
      history: history.reverse(),
      pending: pending ? { summary: pending.summary, facts: pending.facts } : null,
    });
    const usages: HelperUsage[] = [...(understood.usage ?? [])];
    const language = String(understood.language ?? 'english');
    await this.ds.query(`UPDATE ai_helper_wallet SET language = $2 WHERE company_id = $1`, [ctx.companyId, language]).catch(() => undefined);
    const heard = String(understood.heard ?? '').trim();
    const heardLine = heard && ctx.media ? `🎧 _${short(heard, 300)}_\n\n` : '';
    let reply: HelperReply;

    switch (understood.intent) {
      case 'confirm':
        reply = pending ? (ctx.isOwner ? await this.apply(pending, ctx.userId) : { text: 'Only the business owner can change the bot knowledge.', credits: 0 }) : { text: 'Nothing is waiting for a confirm.', credits: 0 };
        break;
      case 'cancel':
        reply = pending ? await this.cancel(pending, ctx.userId) : { text: 'Nothing is waiting for a confirm.', credits: 0 };
        break;
      case 'teach': {
        if (!ctx.isOwner) { reply = { text: 'Only the business owner can change the bot knowledge. You can ask me about sales, orders and chats.', credits: 0 }; break; }
        const facts = String(understood.facts ?? '');
        const entries = await this.relatedEntries(ctx.companyId, understood.search ?? [], facts);
        const zones: Row[] = await this.ds.query(
          `SELECT area, fee, included_kg, per_extra_kg FROM bot_delivery_zone WHERE company_id = $1 ORDER BY id LIMIT 15`, [ctx.companyId]).catch(() => []);
        const proposed = await this.bot<Row>('propose', {
          business: company?.company_name ?? '', language, facts, entries,
          delivery_zones: zones.map((z) => `${z.area}: Rs ${Number(z.fee ?? 0).toLocaleString('en-US')}${z.per_extra_kg != null ? ` for the first ${Number(z.included_kg ?? 1)} kg + Rs ${Number(z.per_extra_kg).toLocaleString('en-US')} each extra kg` : ''}`),
        });
        usages.push(...(proposed.usage ?? []));
        const changes: HelperChange[] = (proposed.changes ?? []).map((c: Row) => {
          const old = c.id ? entries.find((e) => e.id === Number(c.id)) : null;
          return { op: c.op, id: c.id ? Number(c.id) : null, category: String(c.category ?? ''), question: String(c.question ?? ''), answer: String(c.answer ?? ''),
            why: String(c.why ?? ''), ...(old ? { old_question: old.question, old_answer: old.answer } : {}) };
        });
        const notes: string[] = (proposed.notes ?? []).map(String);
        if (!changes.length) {
          reply = { text: `${heardLine}${proposed.ask || (notes.length ? notes.join('\n') : 'The bot already knows this – nothing to change. 👍')}`, credits: 0 };
          break;
        }
        if (pending) await this.ds.query(`UPDATE ai_helper_proposal SET status = 'replaced', decided_at = NOW() WHERE id = $1`, [pending.id]);
        const [saved] = await this.ds.query(
          `INSERT INTO ai_helper_proposal (company_id, user_id, summary, changes, facts) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
          [ctx.companyId, ctx.userId, String(proposed.summary ?? ''), JSON.stringify({ changes, notes }), facts.slice(0, 8000)]);
        const proposal = this.proposalView(saved);
        reply = { text: heardLine + this.proposalText(proposal), proposal, credits: 0 };
        break;
      }
      case 'report':
        reply = await this.makeReport(ctx, String(understood.report || understood.question || text || heard), String(understood.format ?? 'chat'), language, usages);
        if (heardLine) reply.text = heardLine + reply.text;
        break;
      case 'ask': {
        const period = cleanPeriod(understood.from, understood.to);
        const data = await businessFacts(this.ds, ctx.companyId, period, { compare: true });
        const answered = await this.bot<Row>('answer', { business: company?.company_name ?? '', language, question: understood.question || text || heard, data });
        usages.push(...(answered.usage ?? []));
        reply = { text: `${heardLine}${String(answered.answer ?? '').trim() || 'I could not find that in your numbers.'}\n\n_${period.from === period.to ? period.from : `${period.from} – ${period.to}`}_`, credits: 0 };
        break;
      }
      default:
        reply = { text: heardLine + (String(understood.reply ?? '').trim() || this.helpText()), credits: 0 };
    }
    reply.credits = await this.charge({ companyId: ctx.companyId, userId: ctx.userId }, String(understood.intent ?? 'chat'), usages);
    reply.heard = heard;
    return reply;
  }

  /** The knowledge entries about the same topics (keywords from the AI + words of the facts), best first, at most 15. */
  async relatedEntries(companyId: number, search: string[], facts: string) {
    const rows: Array<{ id: number; category: string; question: string; answer: string }> = await this.ds.query(
      `SELECT id, category, question, answer FROM bot_training_data WHERE company_id = $1 AND is_active = TRUE ORDER BY id DESC LIMIT 1500`, [companyId]);
    const stop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'from', 'will', 'your', 'you', 'our', 'has', 'have', 'not', 'all', 'can', 'any', 'per', 'each', 'first', 'only', 'must', 'should', 'remove', 'when', 'then', 'they', 'customer', 'customers', 'bot']);
    const words = new Set<string>();
    for (const word of [...search, ...facts.split(/[^\p{L}\p{N}]+/u)]) {
      const w = String(word).toLowerCase().trim();
      if (w.length >= 3 && !stop.has(w)) words.add(w);
    }
    const scored = rows.map((row) => {
      const q = `${row.question}`.toLowerCase();
      const a = `${row.answer} ${row.category}`.toLowerCase();
      let score = 0;
      for (const w of words) {
        if (q.includes(w)) score += 3;
        if (a.includes(w)) score += 1;
      }
      for (const s of search) if (s && `${q} ${a}`.includes(String(s).toLowerCase())) score += 4; // whole phrases count more
      return { row, score };
    }).filter((x) => x.score >= 3).sort((x, y) => y.score - x.score || y.row.id - x.row.id);
    return scored.slice(0, 15).map(({ row }) => ({ id: Number(row.id), category: row.category, question: row.question, answer: String(row.answer).slice(0, 2500) }));
  }

  /* ───────────────────────── custom reports (the AI writes the SQL, it runs in the sandbox) ───────────────────────── */

  /** Ask → SQL (up to 3 tries: a failed query goes back to the AI with the error) → rows kept → file on download / send. */
  private async makeReport(ctx: Ctx, request: string, format: string, language: string, usages: HelperUsage[]): Promise<HelperReply> {
    if (!(await reportSandboxReady(this.ds))) {
      return { text: 'Custom reports need one setup step on the server first (Agent Metra team: see the update HOW-TO, "report sandbox").', credits: 0 };
    }
    const company = await this.company(ctx.companyId);
    let previous: { sql: string; error: string } | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const written = await this.bot<Row>('report', { business: company?.company_name ?? '', language, today: colomboDay(), request, schema: REPORT_SCHEMA, previous });
      usages.push(...(written.usage ?? []));
      if (!written.sql) return { text: String(written.cannot || 'I cannot make that report from your data.'), credits: 0 };
      try {
        const result = await runReportSql(this.ds, ctx.companyId, String(written.sql));
        const fileFormat: ReportFormat | 'chat' = format === 'pdf' || format === 'csv' || format === 'excel' ? format : 'chat';
        const [report] = await this.ds.query(
          `INSERT INTO ai_helper_report (company_id, user_id, title, request, sql, format, columns) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [ctx.companyId, ctx.userId, short(String(written.title || 'Report'), 200), request.slice(0, 4000), String(written.sql), fileFormat === 'chat' ? 'excel' : fileFormat,
            JSON.stringify({ columns: written.columns ?? [], totals: written.totals ?? [] })]);
        const runId = await this.saveRun(ctx.companyId, Number(report.id), String(written.title || 'Report'), result, written.columns ?? [], written.totals ?? []);
        const view = (await this.reportView(ctx.companyId, runId))!;
        let text = `📊 *${view.title}* – ${view.rows.toLocaleString('en-US')} row${view.rows === 1 ? '' : 's'}${view.truncated ? ' (first 5,000)' : ''}`;
        if (view.rows && view.rows <= 200) {
          try {
            const note = await this.bot<Row>('report-note', { language, request, title: view.title, row_count: view.rows, totals: view.totals ?? {}, rows: result.rows.slice(0, 40) });
            usages.push(...(note.usage ?? []));
            if (note.text) text += `\n\n${String(note.text).trim()}`;
          } catch { /* the table is enough */ }
        } else if (!view.rows) text += '\n\nNo rows for this report – try another period or filter.';
        return { text, report: { ...view, format: fileFormat }, credits: 0 };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === 'REPORT_SANDBOX_MISSING') return { text: 'Custom reports need one setup step on the server first.', credits: 0 };
        previous = { sql: String(written.sql), error: message.slice(0, 500) };
        this.logger.warn(`AI Helper report ${ctx.companyId} try ${attempt + 1}: ${message}`);
      }
    }
    return { text: 'I could not make that report – please say it a bit differently (which rows, which columns, which period).', credits: 0 };
  }

  private async saveRun(companyId: number, reportId: number, title: string, result: { columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean }, described: Row[], totals: string[]) {
    const columns = reportColumns(result.columns, described as Array<Partial<ReportColumn>>);
    const data = { title, columns, rows: result.rows, totals: totals.filter((t) => columns.some((c) => c.key === t)) };
    const [run] = await this.ds.query(
      `INSERT INTO ai_helper_report_run (company_id, report_id, rows, truncated, data) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [companyId, reportId, result.rows.length, result.truncated, JSON.stringify(data)]);
    await this.ds.query(`UPDATE ai_helper_report SET last_run_at = NOW() WHERE id = $1`, [reportId]);
    return Number(run.id);
  }

  private async runRow(companyId: number, runId: number): Promise<Row | null> {
    const [row] = await this.ds.query(
      `SELECT r.id, r.report_id, r.rows, r.truncated, r.data, r.created_at, p.title, p.format, p.saved, p.schedule
         FROM ai_helper_report_run r JOIN ai_helper_report p ON p.id = r.report_id WHERE r.id = $1 AND r.company_id = $2`, [runId, companyId]);
    return row ?? null;
  }

  private reportData(row: Row): ReportData {
    const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data ?? {};
    const at = new Date(new Date(row.created_at).getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
    return { title: String(row.title ?? data.title ?? 'Report'), subtitle: `${Number(row.rows).toLocaleString('en-US')} rows · made ${at} (Sri Lanka)`,
      columns: data.columns ?? [], rows: data.rows ?? [], totals: data.totals ?? [], truncated: row.truncated === true };
  }

  async reportView(companyId: number, runId: number): Promise<HelperReportView | null> {
    const row = await this.runRow(companyId, runId);
    if (!row) return null;
    const data = this.reportData(row);
    return { run_id: Number(row.id), report_id: Number(row.report_id), title: data.title, rows: Number(row.rows), truncated: data.truncated, format: row.format,
      saved: row.saved === true, schedule: row.schedule, columns: data.columns, preview: data.rows.slice(0, 20), totals: totalsRow(data), created_at: row.created_at };
  }

  async reportFile(companyId: number, runId: number, format: ReportFormat) {
    const row = await this.runRow(companyId, runId);
    if (!row) throw new NotFoundException('This report is no longer kept (reports are kept 30 days). Make it again.');
    const data = this.reportData(row);
    const buffer = format === 'pdf' ? await buildReportPdf(data) : buildReportFile(data, format);
    return { buffer, mime: REPORT_MIME[format], fileName: reportFileName(data.title, format, new Date(row.created_at)) };
  }

  /** WhatsApp: a small answer as text, else the file (Excel unless they asked PDF / CSV). */
  private async sendReportToPhone(n: HelperNumber, phone: string, companyId: number, runId: number, text: string, format: string) {
    const row = await this.runRow(companyId, runId);
    if (!row) return sendHelperText(n, phone, text);
    const data = this.reportData(row);
    if (format === 'chat' && data.rows.length <= 15) return sendHelperText(n, phone, `${text}\n\n${reportText(data)}`);
    const file = await this.reportFile(companyId, runId, format === 'pdf' || format === 'csv' ? format : 'excel');
    await sendHelperText(n, phone, text);
    await sendHelperDocument(n, phone, file.buffer, file.mime, file.fileName, data.title);
    await this.ds.query(`UPDATE ai_helper_report_run SET delivered_to = delivered_to || $2::jsonb WHERE id = $1`, [runId, JSON.stringify([phone])]);
  }

  async reports(user: AuthenticatedUser) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    const rows: Row[] = await this.ds.query(
      `SELECT p.id, p.title, p.request, p.format, p.saved, p.schedule, p.last_run_at, p.created_at,
              (SELECT r.id FROM ai_helper_report_run r WHERE r.report_id = p.id ORDER BY r.id DESC LIMIT 1) AS last_run_id,
              (SELECT r.rows FROM ai_helper_report_run r WHERE r.report_id = p.id ORDER BY r.id DESC LIMIT 1) AS last_rows
         FROM ai_helper_report p WHERE p.company_id = $1 AND (p.saved OR p.created_at > NOW() - INTERVAL '30 days')
        ORDER BY p.saved DESC, p.id DESC LIMIT 100`, [companyId]);
    return rows.map((r) => ({ id: Number(r.id), title: r.title, request: r.request, format: r.format, saved: r.saved, schedule: r.schedule,
      last_run_at: r.last_run_at, created_at: r.created_at, last_run_id: r.last_run_id ? Number(r.last_run_id) : null, last_rows: r.last_rows == null ? null : Number(r.last_rows) }));
  }

  async updateReport(user: AuthenticatedUser, id: number, input: { saved?: boolean; schedule?: string; title?: string; format?: string }) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    const [row] = await this.ds.query(`SELECT * FROM ai_helper_report WHERE id = $1 AND company_id = $2`, [id, companyId]);
    if (!row) throw new NotFoundException('Report not found.');
    const schedule = input.schedule !== undefined ? String(input.schedule) : row.schedule;
    if (!['off', 'daily', 'weekly', 'monthly'].includes(schedule)) throw new BadRequestException('Schedule: off, daily, weekly or monthly.');
    const format = input.format !== undefined ? String(input.format) : row.format;
    if (!['excel', 'pdf', 'csv'].includes(format)) throw new BadRequestException('Format: excel, pdf or csv.');
    const saved = input.saved !== undefined ? input.saved === true : row.saved || schedule !== 'off';
    const title = input.title !== undefined ? short(String(input.title).trim() || row.title, 200) : row.title;
    await this.ds.query(`UPDATE ai_helper_report SET saved = $3, schedule = $4, title = $5, format = $6 WHERE id = $1 AND company_id = $2`,
      [id, companyId, saved, saved ? schedule : 'off', title, format]);
    return this.reports(user);
  }

  async deleteReport(user: AuthenticatedUser, id: number) {
    const companyId = Number(user.company_id);
    await this.ds.query(`DELETE FROM ai_helper_report_run WHERE report_id = $1 AND company_id = $2`, [id, companyId]);
    await this.ds.query(`DELETE FROM ai_helper_report WHERE id = $1 AND company_id = $2`, [id, companyId]);
    return this.reports(user);
  }

  /** Run a saved report again: the same SQL, no AI, no credits. */
  async rerunReport(user: AuthenticatedUser, id: number) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    const run = await this.rerun(companyId, id);
    return this.reportView(companyId, run);
  }

  private async rerun(companyId: number, reportId: number): Promise<number> {
    const [row] = await this.ds.query(`SELECT * FROM ai_helper_report WHERE id = $1 AND company_id = $2`, [reportId, companyId]);
    if (!row) throw new NotFoundException('Report not found.');
    const meta = typeof row.columns === 'string' ? JSON.parse(row.columns) : row.columns ?? {};
    let result;
    try {
      result = await runReportSql(this.ds, companyId, row.sql);
    } catch (error) {
      throw new BadRequestException(`This report could not run: ${error instanceof Error ? error.message : String(error)}. Ask for it again in the chat.`);
    }
    return this.saveRun(companyId, reportId, row.title, result, meta.columns ?? [], meta.totals ?? []);
  }

  /** Scheduled reports (after 8 am): daily every day, weekly on Monday, monthly on the 1st. Free (no AI). */
  private async runScheduledReports(local: Date) {
    const today = local.toISOString().slice(0, 10);
    const weekday = local.getUTCDay();
    const due: Row[] = await this.ds.query(
      `SELECT p.id, p.company_id, p.title, p.format FROM ai_helper_report p
        WHERE p.saved AND p.schedule <> 'off'
          AND (p.schedule = 'daily' OR (p.schedule = 'weekly' AND $2 = 1) OR (p.schedule = 'monthly' AND $3 = 1))
          AND (p.last_run_at IS NULL OR (p.last_run_at AT TIME ZONE 'Asia/Colombo')::date < $1::date)`,
      [today, weekday, Number(today.slice(8, 10))]);
    for (const report of due) {
      const companyId = Number(report.company_id);
      try {
        if (!(await this.access(companyId)).on) continue;
        const runId = await this.rerun(companyId, Number(report.id));
        await this.deliverScheduledReport(companyId, runId, String(report.title), String(report.format));
      } catch (error) {
        await this.ds.query(`UPDATE ai_helper_report SET last_run_at = NOW() WHERE id = $1`, [report.id]).catch(() => undefined);
        this.logger.warn(`AI Helper scheduled report ${report.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async deliverScheduledReport(companyId: number, runId: number, title: string, format: string) {
    const n = await helperNumber(this.ds);
    if (!helperNumberReady(n)) return;
    const company = await this.company(companyId);
    const phones: Row[] = await this.ds.query(
      `SELECT p.phone, s.last_in_at FROM ai_helper_phone p LEFT JOIN ai_helper_phone_state s ON s.phone = p.phone WHERE p.company_id = $1 AND p.get_summary = TRUE`, [companyId]);
    for (const p of phones) {
      try {
        const open = p.last_in_at && Date.now() - new Date(p.last_in_at).getTime() < 23.5 * 3600_000;
        if (open) await this.sendReportToPhone(n, p.phone, companyId, runId, `📊 *${title}*`, format);
        else await sendHelperTemplate(n, p.phone, [company?.company_name || 'your business', `report "${short(title, 40)}"`]);
      } catch (error) {
        this.logger.warn(`AI Helper report to ${p.phone}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** "Show summary" (the template button): the scheduled reports of the last day this phone did not get yet. */
  private async sendWaitingReports(n: HelperNumber, phone: string, companyId: number) {
    const runs: Row[] = await this.ds.query(
      `SELECT r.id, p.title, p.format FROM ai_helper_report_run r JOIN ai_helper_report p ON p.id = r.report_id
        WHERE r.company_id = $1 AND p.schedule <> 'off' AND r.created_at > NOW() - INTERVAL '26 hours' AND NOT (r.delivered_to ? $2)
        ORDER BY r.id LIMIT 5`, [companyId, phone]);
    for (const run of runs) await this.sendReportToPhone(n, phone, companyId, Number(run.id), `📊 *${run.title}*`, String(run.format));
    return runs.length;
  }

  /* ───────────────────────── proposals ───────────────────────── */

  private async pendingRow(companyId: number): Promise<Row | null> {
    const [row] = await this.ds.query(
      `SELECT * FROM ai_helper_proposal WHERE company_id = $1 AND status = 'pending' AND created_at > NOW() - INTERVAL '7 days' ORDER BY id DESC LIMIT 1`, [companyId]);
    return row ?? null;
  }

  async pending(companyId: number) {
    const row = await this.pendingRow(companyId);
    return row ? this.proposalView(row) : null;
  }

  private proposalView(row: Row): HelperProposal {
    const body = typeof row.changes === 'string' ? JSON.parse(row.changes) : row.changes;
    const changes: HelperChange[] = Array.isArray(body) ? body : Array.isArray(body?.changes) ? body.changes : [];
    return { id: Number(row.id), status: String(row.status), summary: String(row.summary ?? ''), changes, notes: Array.isArray(body?.notes) ? body.notes : [], created_at: row.created_at };
  }

  proposalText(p: HelperProposal): string {
    const lines = ['📝 *Bot knowledge – check before I save it*'];
    if (p.summary) lines.push(p.summary);
    lines.push('');
    p.changes.forEach((c, i) => {
      lines.push(`${i + 1}. ${opLabel[c.op]} – ${short(c.question || c.old_question || '', 120)}`);
      if (c.op !== 'remove') lines.push(`   ${short(c.answer.replace(/\s+/g, ' '), 350)}`);
    });
    if (p.notes.length) lines.push('', ...p.notes.map((n) => `⚠️ ${n}`));
    lines.push('', 'Reply *Confirm* to save, *Cancel* to drop it, or tell me what to change.');
    return lines.join('\n');
  }

  async apply(row: Row, userId: number | null): Promise<HelperReply> {
    const proposal = this.proposalView(row);
    const result = { added: [] as number[], updated: [] as number[], removed: [] as number[], skipped: 0 };
    await this.ds.transaction(async (m) => {
      const [locked] = await m.query(`SELECT status FROM ai_helper_proposal WHERE id = $1 FOR UPDATE`, [proposal.id]);
      if (locked?.status !== 'pending') { result.skipped = -1; return; }
      for (const c of proposal.changes) {
        const category = short(c.category || 'General', 100);
        if (c.op === 'add') {
          const [made] = await m.query(
            `INSERT INTO bot_training_data (company_id, category, question, answer, language, is_active, files, changed_by_helper_at)
             VALUES ($1, $2, $3, $4, 'English', TRUE, '[]'::jsonb, NOW()) RETURNING id`, [row.company_id, category, c.question, c.answer]);
          result.added.push(Number(made.id));
        } else if (c.op === 'update' && c.id) {
          const done = returned(await m.query(
            `UPDATE bot_training_data SET question = $3, answer = $4, category = $5, updated_at = NOW(), changed_by_helper_at = NOW()
              WHERE id = $1 AND company_id = $2 AND is_active = TRUE RETURNING id`, [c.id, row.company_id, c.question, c.answer, category]));
          if (done.length) result.updated.push(c.id); else result.skipped += 1;
        } else if (c.op === 'remove' && c.id) {
          const done = returned(await m.query(
            `UPDATE bot_training_data SET is_active = FALSE, updated_at = NOW(), changed_by_helper_at = NOW() WHERE id = $1 AND company_id = $2 AND is_active = TRUE RETURNING id`,
            [c.id, row.company_id]));
          if (done.length) result.removed.push(c.id); else result.skipped += 1;
        }
      }
      await m.query(`UPDATE ai_helper_proposal SET status = 'applied', decided_at = NOW(), decided_by = $2, result = $3 WHERE id = $1`,
        [proposal.id, userId, JSON.stringify(result)]);
    });
    if (result.skipped === -1) return { text: 'This change was already handled.', credits: 0 };
    const parts = [
      result.added.length ? `${result.added.length} added` : '', result.updated.length ? `${result.updated.length} changed` : '',
      result.removed.length ? `${result.removed.length} removed` : '',
    ].filter(Boolean).join(', ');
    return { text: `✅ Saved: ${parts || 'nothing to change'}. The bot uses it from the next customer message.${result.skipped ? ` (${result.skipped} entry was already changed or removed in the system, so I left it.)` : ''}`, credits: 0 };
  }

  async cancel(row: Row, userId: number | null): Promise<HelperReply> {
    await this.ds.query(`UPDATE ai_helper_proposal SET status = 'cancelled', decided_at = NOW(), decided_by = $2 WHERE id = $1 AND status = 'pending'`, [row.id, userId]);
    return { text: '❌ Dropped – nothing was changed.', credits: 0 };
  }

  private helpText() {
    return [
      '👋 I am your *AI Helper*.',
      '• *Teach the bot*: send a voice note, a document (PDF / Word), a photo of a notice or price list, or just write it. I show the changes first – they are saved only when you say *Confirm*.',
      '• *Ask*: "how were sales this week?", "best product last month?", "why did chats go to a person?"',
      '• *summary*: your latest summary · *credits*: credits left',
    ].join('\n');
  }

  /* ───────────────────────── WhatsApp (the one Agent Metra number) ───────────────────────── */

  /** true = this webhook was for the AI Helper number (handled here, not by the business inbox). */
  async takeWebhook(body: unknown): Promise<boolean> {
    const phoneId = webhookPhoneId(body);
    if (!phoneId) return false;
    const n = await helperNumber(this.ds);
    if (!n.phone_number_id || phoneId !== n.phone_number_id) return false;
    for (const message of parseHelperInbound(body, phoneId)) {
      const previous = this.queues.get(message.from) ?? Promise.resolve();
      const next = previous.then(() => this.onWhatsApp(message, n)).catch((error) => this.logger.warn(`AI Helper WhatsApp ${message.from}: ${error instanceof Error ? error.stack : String(error)}`));
      this.queues.set(message.from, next);
      void next.finally(() => { if (this.queues.get(message.from) === next) this.queues.delete(message.from); });
    }
    return true;
  }

  async onWhatsApp(message: HelperInbound, n: HelperNumber) {
    if (!helperNumberReady(n)) return;
    if (message.id) {
      const fresh = await this.ds.query(`INSERT INTO ai_helper_seen (message_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING message_id`, [message.id]);
      if (!fresh.length) return;
    }
    const phone = message.from;
    await this.ds.query(
      `INSERT INTO ai_helper_phone_state (phone, last_in_at) VALUES ($1, NOW()) ON CONFLICT (phone) DO UPDATE SET last_in_at = NOW(), updated_at = NOW()`, [phone]);
    await this.markRead(n, message.id);
    const say = (text: string) => sendHelperText(n, phone, text);
    const text = message.text.trim();

    const code = /\b(?:link\s*)?(\d{6})\b/i.exec(text)?.[1];
    if (code && /^\s*(link\s*)?\d{6}\s*$/i.test(text)) return say(await this.linkPhone(phone, code));

    const links: Row[] = await this.ds.query(
      `SELECT p.company_id, p.user_id, c.company_name FROM ai_helper_phone p JOIN companies c ON c.id = p.company_id WHERE p.phone = $1 ORDER BY p.id`, [phone]);
    if (!links.length) {
      return say('👋 This is the *Agent Metra AI Helper*. Your number is not linked yet.\nOpen Agent Metra → *AI Helper* → *WhatsApp* and tap *Link my WhatsApp* (it sends a code here).');
    }
    const [state] = await this.ds.query(`SELECT company_id FROM ai_helper_phone_state WHERE phone = $1`, [phone]);
    let link = links.find((l) => Number(l.company_id) === Number(state?.company_id)) ?? links[0];
    const use = /^\s*use\s+(\d{1,2})\s*$/i.exec(text);
    if (/^\s*(switch|business|company|businesses)\s*$/i.test(text) || (use && links.length > 1)) {
      if (use && links[Number(use[1]) - 1]) {
        link = links[Number(use[1]) - 1];
        await this.ds.query(`UPDATE ai_helper_phone_state SET company_id = $2 WHERE phone = $1`, [phone, link.company_id]);
        return say(`✅ Now working with *${link.company_name}*.`);
      }
      return say(links.length > 1
        ? `Your businesses:\n${links.map((l, i) => `${i + 1}. ${l.company_name}${l === link ? ' ✅' : ''}`).join('\n')}\nReply *use 2* to switch.`
        : `You are working with *${link.company_name}*.`);
    }
    if (Number(state?.company_id) !== Number(link.company_id)) {
      await this.ds.query(`UPDATE ai_helper_phone_state SET company_id = $2 WHERE phone = $1`, [phone, link.company_id]);
    }
    const companyId = Number(link.company_id);
    const userId = Number(link.user_id);
    const role = await this.roleIn(companyId, userId);
    if (!role) return say('Your access to this business was removed, so I cannot help with it any more.');

    // Confirm / Cancel buttons, "Show summary" on the summary template
    if (message.type === 'button') {
      const decision = /^aih_(ok|no)_(\d+)$/.exec(message.button_id ?? '');
      if (decision) {
        const [row] = await this.ds.query(`SELECT * FROM ai_helper_proposal WHERE id = $1 AND company_id = $2`, [decision[2], companyId]);
        await this.saveMessage(companyId, userId, 'whatsapp', 'user', decision[1] === 'ok' ? '✅ Confirm' : '❌ Cancel');
        let reply: HelperReply;
        if (!row || row.status !== 'pending') reply = { text: 'This change was already handled.', credits: 0 };
        else if (decision[1] === 'ok') reply = role === 'owner' ? await this.apply(row, userId) : { text: 'Only the business owner can change the bot knowledge.', credits: 0 };
        else reply = await this.cancel(row, userId);
        await this.saveMessage(companyId, null, 'whatsapp', 'ai', reply.text, null, row ? Number(row.id) : null);
        return say(reply.text);
      }
    }

    let media: Ctx['media'] = null;
    if (message.media_id && (message.type === 'audio' || message.type === 'image' || message.type === 'document')) {
      try {
        const file = await downloadHelperMedia(n, message.media_id, MAX_FILE);
        media = { buffer: file.buffer, mime: message.mime || file.mime, name: message.filename || (message.type === 'audio' ? 'voice-note.ogg' : message.type === 'image' ? 'photo.jpg' : 'document') };
      } catch (error) {
        return say(`I could not open that file (${error instanceof Error ? error.message : 'error'}). Please send it again.`);
      }
    } else if (message.type === 'video' || message.type === 'other') {
      return say('I can read voice notes, photos, PDF, Word and text files, and text messages.');
    }
    const reply = await this.handle({ companyId, userId, isOwner: role === 'owner', channel: 'whatsapp', text: message.type === 'button' ? (message.text || '') : text, media });
    if (reply.proposal) {
      await sendHelperButtons(n, phone, reply.text, [{ id: `aih_ok_${reply.proposal.id}`, title: '✅ Confirm' }, { id: `aih_no_${reply.proposal.id}`, title: '❌ Cancel' }]);
    } else if (reply.report) {
      await this.sendReportToPhone(n, phone, companyId, reply.report.run_id, reply.text, reply.report.format);
    } else {
      await say(reply.text);
      if (/^\s*(show\s+)?summary\s*$/i.test(message.text)) await this.sendWaitingReports(n, phone, companyId);
    }
  }

  private async markRead(n: HelperNumber, messageId: string) {
    if (!messageId) return;
    await fetch(`https://graph.facebook.com/${process.env.META_GRAPH_API_VERSION || 'v22.0'}/${n.phone_number_id}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${n.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => undefined);
  }

  /** The page: a code to send from WhatsApp (proves the number is yours). */
  async linkCode(user: AuthenticatedUser) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    const n = await helperNumber(this.ds);
    if (!helperNumberReady(n) || !n.display_phone) throw new BadRequestException('The AI Helper WhatsApp number is not set up yet. Please ask Agent Metra.');
    await this.ds.query(`DELETE FROM ai_helper_link_code WHERE expires_at < NOW() OR (company_id = $1 AND user_id = $2)`, [companyId, Number(user.id)]);
    let code = '';
    for (let i = 0; i < 5 && !code; i += 1) {
      const candidate = String(randomInt(100000, 1000000));
      const made = await this.ds.query(
        `INSERT INTO ai_helper_link_code (code, company_id, user_id, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '15 minutes') ON CONFLICT DO NOTHING RETURNING code`,
        [candidate, companyId, Number(user.id)]);
      if (made.length) code = candidate;
    }
    if (!code) throw new BadRequestException('Please try again.');
    const digits = n.display_phone.replace(/\D/g, '');
    return { code, expires_in_minutes: 15, display_phone: n.display_phone, wa_link: `https://wa.me/${digits}?text=${encodeURIComponent(`LINK ${code}`)}` };
  }

  private async linkPhone(phone: string, code: string): Promise<string> {
    const [row] = returned(await this.ds.query(`DELETE FROM ai_helper_link_code WHERE code = $1 AND expires_at > NOW() RETURNING company_id, user_id`, [code]));
    if (!row) return 'That code is wrong or too old. Open Agent Metra → AI Helper → WhatsApp and tap *Link my WhatsApp* again.';
    const companyId = Number(row.company_id);
    if (!(await this.roleIn(companyId, Number(row.user_id)))) return 'Only the business owner or a supervisor can use the AI Helper.';
    await this.ds.query(
      `INSERT INTO ai_helper_phone (company_id, user_id, phone) VALUES ($1, $2, $3) ON CONFLICT (company_id, phone) DO UPDATE SET user_id = EXCLUDED.user_id`,
      [companyId, Number(row.user_id), phone]);
    await this.ds.query(`UPDATE ai_helper_phone_state SET company_id = $2, updated_at = NOW() WHERE phone = $1`, [phone, companyId]);
    await ensureWallet(this.ds, companyId);
    const company = await this.company(companyId);
    return `✅ Linked to *${company?.company_name ?? 'your business'}*.\n\n${this.helpText()}`;
  }

  async setPhone(user: AuthenticatedUser, id: number, input: { get_summary?: boolean }) {
    const done = returned(await this.ds.query(`UPDATE ai_helper_phone SET get_summary = $3 WHERE id = $1 AND company_id = $2 RETURNING id`, [id, Number(user.company_id), input.get_summary !== false]));
    if (!done.length) throw new NotFoundException('Not found.');
    return this.status(user);
  }

  async removePhone(user: AuthenticatedUser, id: number) {
    const done = returned(await this.ds.query(`DELETE FROM ai_helper_phone WHERE id = $1 AND company_id = $2 RETURNING id`, [id, Number(user.company_id)]));
    if (!done.length) throw new NotFoundException('Not found.');
    return this.status(user);
  }

  /* ───────────────────────── summaries ───────────────────────── */

  async setSummaryMode(user: AuthenticatedUser, mode: string) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    if (!MODES.includes(mode as SummaryMode)) throw new BadRequestException('Choose off, weekly, monthly or manual.');
    await ensureWallet(this.ds, companyId);
    await this.ds.query(`UPDATE ai_helper_wallet SET summary_mode = $2, updated_at = NOW() WHERE company_id = $1`, [companyId, mode]);
    return this.status(user);
  }

  async summaries(user: AuthenticatedUser) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    const rows: Row[] = await this.ds.query(
      `SELECT id, kind, period_from, period_to, text, credits, sent_to, created_at FROM ai_helper_summary WHERE company_id = $1 AND text <> '' ORDER BY id DESC LIMIT 30`, [companyId]);
    return rows.map((r) => ({ ...r, id: Number(r.id), credits: Number(r.credits), sent_to: Number(r.sent_to) }));
  }

  /** "Make a summary now" (the page) – the last 7 days, or the dates chosen. */
  async summaryNow(user: AuthenticatedUser, input: { from?: string; to?: string; send?: boolean }) {
    const companyId = Number(user.company_id);
    await this.assertOn(companyId);
    const period = cleanPeriod(input.from, input.to);
    const made = await this.makeSummary(companyId, 'manual', period, Number(user.id), input.send === true);
    if (!made) throw new BadRequestException('Could not make the summary. Please try again.');
    return made;
  }

  private async latestSummaryReply(ctx: Ctx): Promise<HelperReply> {
    const [row] = await this.ds.query(`SELECT text FROM ai_helper_summary WHERE company_id = $1 AND text <> '' ORDER BY id DESC LIMIT 1`, [ctx.companyId]);
    if (row) return { text: row.text, credits: 0 };
    const made = await this.makeSummary(ctx.companyId, 'manual', cleanPeriod(null, null), ctx.userId, false);
    return { text: made?.text ?? 'No summary yet.', credits: made?.credits ?? 0 };
  }

  /**
   * Makes (and for weekly / monthly sends) a summary. Numbers come from SQL; with credits left the AI writes it nicely
   * and adds what to teach next, without credits a plain summary from the numbers is made (free).
   */
  async makeSummary(companyId: number, kind: 'weekly' | 'monthly' | 'manual', period: { from: string; to: string }, userId: number | null, send: boolean) {
    const [range] = await this.ds.query(
      `SELECT ($1::date)::timestamp AT TIME ZONE 'Asia/Colombo' AS start, ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo' AS "end"`, [period.from, period.to]);
    const [claimed] = await this.ds.query(
      `INSERT INTO ai_helper_summary (company_id, kind, period_from, period_to, text, created_by) VALUES ($1, $2, $3, $4, '', $5)
       ON CONFLICT (company_id, kind, period_from) WHERE kind IN ('weekly', 'monthly') DO NOTHING RETURNING id`,
      [companyId, kind, range.start, range.end, userId]);
    if (!claimed) return null; // made already (or by another server)
    try {
      const facts = await businessFacts(this.ds, companyId, period, { compare: true });
      const knowledge = await knowledgeChanges(this.ds, companyId, range.start, range.end);
      const data = {
        period: facts.period, orders: facts.orders, chats: facts.chats, top_products: (facts.top_products as unknown[]).slice(0, 5),
        hand_over_reasons: facts.hand_over_reasons, cancel_reasons: facts.cancel_reasons, period_before: facts.period_before, knowledge_changes: knowledge,
      };
      const company = await this.company(companyId);
      const wallet = await ensureWallet(this.ds, companyId);
      const label = kind === 'weekly' ? 'weekly' : kind === 'monthly' ? 'monthly' : '';
      const periodText = period.from === period.to ? period.from : `${period.from} – ${period.to}`;
      let text = '';
      let credits = 0;
      if ((await this.credits(companyId)).available >= 1) {
        try {
          const written = await this.bot<Row>('summary', { business: company?.company_name ?? '', language: (wallet as Row).language ?? 'english', period: periodText, data });
          text = String(written.text ?? '').trim();
          credits = await this.charge({ companyId, userId }, 'summary', written.usage ?? []);
        } catch (error) {
          this.logger.warn(`AI Helper summary ${companyId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!text) text = plainSummary(data as any);
      text = `📊 *${company?.company_name ?? ''} – ${label ? `${label} ` : ''}summary* (${periodText})\n\n${text}`;
      await this.ds.query(`UPDATE ai_helper_summary SET text = $2, data = $3, credits = $4 WHERE id = $1`, [claimed.id, text, JSON.stringify(data), credits]);
      await this.ds.query(`UPDATE ai_helper_wallet SET last_summary_at = NOW() WHERE company_id = $1`, [companyId]);
      const sentTo = send ? await this.deliverSummary(companyId, company?.company_name ?? '', label || 'new', text) : 0;
      if (sentTo) await this.ds.query(`UPDATE ai_helper_summary SET sent_to = $2 WHERE id = $1`, [claimed.id, sentTo]);
      if (kind !== 'manual') {
        await this.ds.query(`INSERT INTO bot_notification (company_id, kind, priority, title, message) VALUES ($1, 'ai_helper', 'LOW', $2, $3)`,
          [companyId, `📊 Your ${label} AI summary is ready`, `See it in AI Helper → Summaries (${periodText}).`]).catch(() => undefined);
      }
      return { id: Number(claimed.id), kind, text, credits, sent_to: sentTo, period_from: range.start, period_to: range.end };
    } catch (error) {
      await this.ds.query(`DELETE FROM ai_helper_summary WHERE id = $1`, [claimed.id]).catch(() => undefined);
      throw error;
    }
  }

  /** To each linked WhatsApp number that wants it: the text inside 24 hours of their last message, else the template. */
  private async deliverSummary(companyId: number, companyName: string, label: string, text: string): Promise<number> {
    const n = await helperNumber(this.ds);
    if (!helperNumberReady(n)) return 0;
    const phones: Row[] = await this.ds.query(
      `SELECT p.phone, s.last_in_at FROM ai_helper_phone p LEFT JOIN ai_helper_phone_state s ON s.phone = p.phone
        WHERE p.company_id = $1 AND p.get_summary = TRUE`, [companyId]);
    let sent = 0;
    for (const p of phones) {
      try {
        const open = p.last_in_at && Date.now() - new Date(p.last_in_at).getTime() < 23.5 * 3600_000;
        if (open) await sendHelperText(n, p.phone, text);
        else await sendHelperTemplate(n, p.phone, [companyName || 'your business', label]);
        sent += 1;
      } catch (error) {
        this.logger.warn(`AI Helper summary to ${p.phone}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return sent;
  }

  /** Every 20 minutes: weekly summaries on Monday (last Monday–Sunday), monthly on the 1st (last month), after 8 am. */
  async tick(now = new Date()) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const local = new Date(now.getTime() + 330 * 60_000);
      if (local.getUTCHours() < 8) return;
      const today = local.toISOString().slice(0, 10);
      const weekday = local.getUTCDay(); // 0 Sunday
      const lastSunday = addDays(today, -(weekday === 0 ? 7 : weekday));
      const week = { from: addDays(lastSunday, -6), to: lastSunday };
      const monthStart = `${today.slice(0, 7)}-01`;
      const lastMonth = { from: `${addDays(monthStart, -1).slice(0, 7)}-01`, to: addDays(monthStart, -1) };
      await this.runScheduledReports(local).catch((error) => this.logger.warn(`AI Helper scheduled reports: ${error instanceof Error ? error.message : String(error)}`));
      await this.ds.query(`DELETE FROM ai_helper_report_run WHERE created_at < NOW() - INTERVAL '30 days'`).catch(() => undefined);
      await this.ds.query(`DELETE FROM ai_helper_seen WHERE created_at < NOW() - INTERVAL '7 days'`).catch(() => undefined);
      const wallets: Row[] = await this.ds.query(`SELECT company_id, summary_mode FROM ai_helper_wallet WHERE summary_mode IN ('weekly', 'monthly')`);
      for (const w of wallets) {
        const companyId = Number(w.company_id);
        const kind = w.summary_mode as 'weekly' | 'monthly';
        const period = kind === 'weekly' ? week : lastMonth;
        const [done] = await this.ds.query(
          `SELECT 1 FROM ai_helper_summary WHERE company_id = $1 AND kind = $2 AND period_from = ($3::date)::timestamp AT TIME ZONE 'Asia/Colombo'`, [companyId, kind, period.from]);
        if (done) continue;
        if (!(await this.access(companyId)).on) continue;
        await this.makeSummary(companyId, kind, period, null, true).catch((error) => this.logger.warn(`AI Helper ${kind} summary ${companyId}: ${error instanceof Error ? error.message : String(error)}`));
      }
    } finally {
      this.ticking = false;
    }
  }

  /* ───────────────────────── super admin ───────────────────────── */

  async adminOverview() {
    const n = await helperNumber(this.ds);
    const raw = await rawHelperSetting(this.ds);
    const [totals] = await this.ds.query(`
      SELECT COALESCE(SUM(credits) FILTER (WHERE created_at > NOW() - INTERVAL '30 days'), 0)::int AS credits_30d,
             COALESCE(SUM(cost_usd) FILTER (WHERE created_at > NOW() - INTERVAL '30 days'), 0) AS cost_30d,
             COUNT(DISTINCT company_id) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS companies_30d
        FROM ai_helper_usage`);
    const [phones] = await this.ds.query(`SELECT COUNT(*)::int AS n FROM ai_helper_phone`);
    return {
      settings: {
        enabled: n.enabled, phone_number_id: n.phone_number_id, waba_id: n.waba_id, display_phone: n.display_phone,
        has_token: Boolean(n.access_token), token_from_env: !raw.access_token && Boolean(process.env.AI_HELPER_WA_TOKEN),
        usd_per_credit: n.usd_per_credit, template_name: n.template_name, template_language: n.template_language, template_status: n.template_status,
      },
      ready: helperNumberReady(n),
      webhook_note: 'Subscribe this number’s WhatsApp Business Account to the same Meta app as the businesses (webhook field: messages). Its messages are taken out by phone number ID.',
      credits_30d: Number(totals?.credits_30d ?? 0), cost_usd_30d: Number(totals?.cost_30d ?? 0), companies_30d: Number(totals?.companies_30d ?? 0),
      linked_phones: Number(phones?.n ?? 0),
    };
  }

  async saveAdmin(input: Record<string, unknown>) {
    const raw = await rawHelperSetting(this.ds);
    const text = (key: string, size = 200) => (input[key] !== undefined ? String(input[key] ?? '').trim().slice(0, size) : raw[key] ?? '');
    const usd = input.usd_per_credit !== undefined ? Number(input.usd_per_credit) : Number(raw.usd_per_credit ?? 0.0005);
    if (!(usd > 0 && usd < 1)) throw new BadRequestException('USD per credit must be more than 0 (e.g. 0.0005).');
    const value = {
      ...raw,
      enabled: input.enabled !== undefined ? input.enabled === true : raw.enabled !== false,
      phone_number_id: String(text('phone_number_id', 40)).replace(/\D/g, ''),
      waba_id: String(text('waba_id', 40)).replace(/\D/g, ''),
      display_phone: String(text('display_phone', 20)).replace(/[^\d]/g, ''),
      access_token: String(input.access_token ?? '').trim() || raw.access_token || '',
      usd_per_credit: usd,
      template_name: String(text('template_name', 60) || 'agent_metra_helper_summary').toLowerCase().replace(/[^a-z0-9_]/g, '_'),
      template_language: String(text('template_language', 10) || 'en'),
    };
    await this.ds.query(`INSERT INTO platform_setting (key, value, updated_at) VALUES ('ai_helper', $1::jsonb, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify(value)]);
    forgetHelperNumber();
    return this.adminOverview();
  }

  async adminTemplate(action: 'create' | 'check') {
    const n = await helperNumber(this.ds);
    let status: string | null;
    try {
      status = action === 'create' ? (await createSummaryTemplate(n)).status : await summaryTemplateStatus(n);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : String(error));
    }
    const raw = await rawHelperSetting(this.ds);
    await this.ds.query(`INSERT INTO platform_setting (key, value, updated_at) VALUES ('ai_helper', $1::jsonb, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify({ ...raw, template_status: status })]);
    forgetHelperNumber();
    return this.adminOverview();
  }

  async adminPacks() {
    const rows: Row[] = await this.ds.query(`SELECT * FROM ai_helper_pack ORDER BY sort_order, id`);
    return rows.map((k) => ({ id: Number(k.id), name: k.name, credits: Number(k.credits), price: Number(k.price), is_active: k.is_active, sort_order: Number(k.sort_order) }));
  }

  async savePack(input: { name?: string; credits?: number; price?: number; is_active?: boolean; sort_order?: number }, id?: number) {
    const name = String(input.name ?? '').trim().slice(0, 120);
    const credits = Math.trunc(Number(input.credits));
    const price = Number(input.price);
    if (!name || !(credits > 0) || !(price > 0)) throw new BadRequestException('A pack needs a name, credits and a price (more than 0).');
    if (id) {
      const done = returned(await this.ds.query(`UPDATE ai_helper_pack SET name = $2, credits = $3, price = $4, is_active = $5, sort_order = $6 WHERE id = $1 RETURNING id`,
        [id, name, credits, price, input.is_active !== false, Math.trunc(Number(input.sort_order ?? 0))]));
      if (!done.length) throw new NotFoundException('Pack not found.');
    } else {
      await this.ds.query(`INSERT INTO ai_helper_pack (name, credits, price, is_active, sort_order) VALUES ($1, $2, $3, $4, $5)`,
        [name, credits, price, input.is_active !== false, Math.trunc(Number(input.sort_order ?? 0))]);
    }
    return this.adminPacks();
  }

  async adminCompanies() {
    const rows: Row[] = await this.ds.query(`
      SELECT w.company_id, c.company_name, c.plan, w.balance, w.free_used, w.free_month, w.summary_mode,
             (SELECT COALESCE(SUM(u.credits), 0) FROM ai_helper_usage u WHERE u.company_id = w.company_id AND u.created_at > NOW() - INTERVAL '30 days')::int AS used_30d,
             (SELECT COALESCE(SUM(u.cost_usd), 0) FROM ai_helper_usage u WHERE u.company_id = w.company_id AND u.created_at > NOW() - INTERVAL '30 days') AS cost_30d,
             (SELECT COUNT(*) FROM ai_helper_phone p WHERE p.company_id = w.company_id)::int AS phones
        FROM ai_helper_wallet w JOIN companies c ON c.id = w.company_id ORDER BY w.updated_at DESC LIMIT 300`);
    return rows.map((r) => ({ company_id: Number(r.company_id), company_name: r.company_name, plan: r.plan, balance: Number(r.balance), free_used: Number(r.free_used),
      summary_mode: r.summary_mode, used_30d: Number(r.used_30d), cost_usd_30d: Number(r.cost_30d), phones: Number(r.phones) }));
  }

  async adminAdjust(user: AuthenticatedUser, companyId: number, input: { credits?: number; note?: string }) {
    const credits = Math.trunc(Number(input.credits));
    if (!credits || Math.abs(credits) > 1_000_000) throw new BadRequestException('Credits: a whole number (minus to take away).');
    const [company] = await this.ds.query(`SELECT id FROM companies WHERE id = $1`, [companyId]);
    if (!company) throw new NotFoundException('Company not found.');
    await addHelperCredits(this.ds, companyId, credits, 'adjust', String(input.note ?? '').trim() || (credits > 0 ? 'Given by Agent Metra' : 'Taken back by Agent Metra'), null, Number(user.id) || null);
    return this.adminCompanies();
  }

  async history(user: AuthenticatedUser) {
    const companyId = Number(user.company_id);
    const tx: Row[] = await this.ds.query(`SELECT credits, kind, note, created_at FROM ai_helper_tx WHERE company_id = $1 ORDER BY id DESC LIMIT 30`, [companyId]);
    const used: Row[] = await this.ds.query(
      `SELECT action, SUM(credits)::int AS credits, COUNT(*)::int AS calls, to_char(created_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD') AS day
         FROM ai_helper_usage WHERE company_id = $1 AND created_at > NOW() - INTERVAL '60 days' GROUP BY action, day ORDER BY day DESC LIMIT 60`, [companyId]);
    return {
      bought: tx.map((t) => ({ credits: Number(t.credits), kind: t.kind, note: t.note, created_at: t.created_at })),
      used: used.map((u) => ({ action: u.action, credits: Number(u.credits), calls: Number(u.calls), day: u.day })),
    };
  }
}

/** A summary without AI (no credits left): the main numbers. */
export function plainSummary(data: { orders: Row; chats: Row; top_products: Row[]; hand_over_reasons: Row[]; period_before?: Row; knowledge_changes: Row }) {
  const rs = (n: number) => `Rs ${Math.round(n).toLocaleString('en-US')}`;
  const o = data.orders ?? {};
  const c = data.chats ?? {};
  const before = data.period_before?.orders;
  const lines = [
    `🛒 Orders: *${o.orders_not_cancelled ?? 0}* (${rs(o.sales_rs ?? 0)})${before ? ` · before: ${before.orders_not_cancelled} (${rs(before.sales_rs)})` : ''}`,
    `❌ Cancelled: ${o.cancelled ?? 0}`,
    `💬 Chats: ${c.chats ?? 0} · new customers: ${c.new_customers ?? 0} · bot replies: ${c.bot_replies ?? 0}`,
    `🙋 Handed to a person: ${c.handed_to_a_person ?? 0}`,
  ];
  if (data.top_products?.length) lines.push(`🏆 Top: ${data.top_products.slice(0, 3).map((p) => `${p.name} (${p.quantity})`).join(', ')}`);
  if (data.hand_over_reasons?.length) lines.push(`📌 Hand-over reasons: ${data.hand_over_reasons.slice(0, 3).map((r) => `${r.reason} (${r.chats})`).join('; ')}`);
  const k = data.knowledge_changes ?? {};
  lines.push(`🧠 Knowledge: ${k.added ?? 0} added, ${k.changed ?? 0} changed, ${k.removed ?? 0} removed`);
  return lines.join('\n');
}
