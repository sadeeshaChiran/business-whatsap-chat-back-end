import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { unlinkSync } from 'fs';
import { publicChatMediaUrl, saveChatMedia, saveChatMediaFile } from '../bot-admin/chat-media.store';
import { PusherService } from '../common/pusher.service';
import { SocialHook } from '../common/social-hook';
import { FlowHook } from '../common/flow-hook';
import { GraphError, graphRequest, graphVersion, tokenScopes } from '../marketing/graph';
import { TokenQuotaService } from '../platform/token-quota.service';
import { SalesBotContextService } from '../sales-bot/sales-bot-context.service';
import { takeFileCodes } from '../bot-admin/training-files';

export type PostInput = { platforms: string[]; message?: string; link?: string; media_urls?: string[]; scheduled_at?: string | null; draft?: boolean; format?: string };
type Platform = 'facebook' | 'instagram';
type PostAi = { post_id: string; auto_reply: boolean; kind: string | null; summary: string | null; read_at: string | null;
  product_ids?: number[]; summary_edited?: boolean; products?: PostProduct[] };
type PostProduct = { id: number; name: string; sku: string | null; price: number; image_url: string | null };
type Page = { page_id: string; page_name: string | null; page_access_token: string; instagram_business_account_id: string | null };
/** What is published: a feed post (photos, one video or text), a reel (one video) or a story (one photo or video, 24 h). */
export type PostFormat = 'post' | 'reel' | 'story';
/** What a published item is, for the posts list: feed post, video, reel or story. */
type PostKind = 'post' | 'video' | 'reel' | 'story';
type SocialItem = {
  id: string; platform: Platform; kind: PostKind; text: string; image: string | null; video: string | null; video_id?: string | null;
  type: string; link: string; created_time: string; likes: number; comments: number; shares: number | null;
  can_edit: boolean; can_delete: boolean; length?: number; children: Array<{ type: string; image: string | null; video: string | null }>;
};
const num = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0);

export const postFormat = (value: unknown): PostFormat => (value === 'reel' || value === 'story' ? value : 'post');
/** Our upload links end with the file type (…/token.mp4?exp=…); other https links are judged the same way. */
export function isVideoUrl(url: string): boolean {
  try {
    return /\.(mp4|mov|m4v)$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}
/** Videos go through the background queue (Meta needs minutes to process them). */
export const needsBackground = (format: PostFormat, media: string[]) => format === 'reel' || media.some(isVideoUrl);
const videoMaxBytes = () => Math.max(10, Number(process.env.SOCIAL_VIDEO_MAX_MB ?? 200)) * 1024 * 1024;
/** META_RUPLOAD_BASE_URL is only for automated tests (fake Meta) – leave it empty in production. */
const ruploadBase = () => (process.env.META_RUPLOAD_BASE_URL?.trim() || 'https://rupload.facebook.com').replace(/\/+$/, '');
const newestFirst = <T extends { created_time: string }>(items: T[]) =>
  [...items].sort((a, b) => (new Date(b.created_time).getTime() || 0) - (new Date(a.created_time).getTime() || 0));

/** Meta's rules for each format, checked before anything is sent (clear message instead of a Meta error later). */
export function checkMedia(format: PostFormat, platforms: string[], media: string[]) {
  const videos = media.filter(isVideoUrl);
  if (format === 'reel') {
    if (videos.length !== 1 || media.length !== 1) throw new BadRequestException('A reel is one video (MP4 or MOV, vertical 9:16 looks best).');
    return;
  }
  if (format === 'story') {
    if (media.length !== 1) throw new BadRequestException('A story is one photo or one video.');
    return;
  }
  if (videos.length && media.length > 1) throw new BadRequestException('A post can have photos or one video – not both. Post the video on its own or as a reel.');
  if (platforms.includes('instagram') && !media.length) throw new BadRequestException('Instagram posts need at least one photo or a video.');
}

/** The private message could not be sent: post its answer publicly instead – without the greeting line and without
 *  sentences asking for personal details, max ~240 characters (prices and details are fine to show publicly). Can be "". */
export function publicFallback(dm: string): string {
  const lines = dm.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const body = lines.length > 1 && /^(hi|hello|hey|ayubowan|ආයුබෝවන්|வணக்கம்)\b/i.test(lines[0]) && lines[0].length < 30 ? lines.slice(1) : lines;
  const personal = /(address|phone|number|\bnama\b|ලිපිනය|දුරකථන|முகவரி)/i;
  const text = body
    .map((line) => line.split(/(?<=[.!?])\s+/).filter((sentence) => !personal.test(sentence)).join(' '))
    .filter(Boolean).join('\n');
  return text.length > 240 ? `${text.slice(0, 237).trimEnd()}…` : text;
}

/**
 * Social section: Facebook Page + Instagram comments (reply, private reply, hide, delete, like, AI suggestions,
 * AI auto-reply), posts (publish, schedule, edit, delete), Page / Instagram profile and analytics.
 * Uses the Page connection of the Channels screen (page token) – no extra login.
 */
@Injectable()
export class SocialService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SocialService.name);
  private readonly pusher = new PusherService();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncing = false;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly contextService: SalesBotContextService,
    private readonly quota: TokenQuotaService,
  ) {}

  onModuleInit() {
    SocialHook.register((body) => this.captureWebhook(body));
    this.timer = setInterval(() => void this.publishDue(), 60_000);
    this.syncTimer = setInterval(() => void this.autoSync(), 2 * 60_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.syncTimer) clearInterval(this.syncTimer);
  }

  /* ───────────────────────── basics ───────────────────────── */

  private async adminCompany(user: AuthenticatedUser): Promise<number> {
    const [row] = await this.dataSource.query(`SELECT id, admin_user_id FROM companies WHERE id = $1`, [user.company_id]);
    if (!row) throw new ForbiddenException('No company.');
    return Number(row.id);
  }

  private async page(companyId: number): Promise<Page> {
    const [row] = await this.dataSource.query(
      `SELECT page_id, page_name, page_access_token, instagram_business_account_id FROM meta_page_connections
        WHERE company_id = $1 AND status = 'CONNECTED' ORDER BY updated_at DESC LIMIT 1`, [companyId]);
    if (!row?.page_access_token) throw new BadRequestException('Connect your Facebook Page first (Channels → Messenger).');
    return row;
  }

  private graphError(error: unknown, hint = ''): never {
    if (error instanceof GraphError) {
      const permission = /permission|scope|\(#10\)|\(#200\)|\(#190\)/i.test(error.message);
      throw new BadRequestException(`Meta: ${error.message}${permission ? ' – reconnect the Page (Channels → Messenger → Switch Page) to grant the new permissions.' : ''}${hint}`);
    }
    throw error;
  }

  async settings(companyId: number) {
    const [row] = await this.dataSource.query(`SELECT * FROM social_settings WHERE company_id = $1`, [companyId]);
    return row ?? { company_id: companyId, auto_reply: 'off', auto_dm: false, auto_hide_spam: true, last_sync_at: null };
  }

  async saveSettings(user: AuthenticatedUser, dto: { auto_reply?: string; auto_dm?: boolean; auto_hide_spam?: boolean }) {
    const companyId = await this.adminCompany(user);
    const current = await this.settings(companyId);
    const next = {
      auto_reply: ['off', 'suggest', 'reply'].includes(String(dto.auto_reply)) ? dto.auto_reply : current.auto_reply,
      auto_dm: dto.auto_dm ?? current.auto_dm,
      auto_hide_spam: dto.auto_hide_spam ?? current.auto_hide_spam,
    };
    await this.dataSource.query(`
      INSERT INTO social_settings (company_id, auto_reply, auto_dm, auto_hide_spam) VALUES ($1, $2, $3, $4)
      ON CONFLICT (company_id) DO UPDATE SET auto_reply = EXCLUDED.auto_reply, auto_dm = EXCLUDED.auto_dm,
        auto_hide_spam = EXCLUDED.auto_hide_spam, updated_at = NOW()`, [companyId, next.auto_reply, next.auto_dm, next.auto_hide_spam]);
    return this.settings(companyId);
  }

  /* ───────────────────────── Page / Instagram profile ───────────────────────── */

  async overview(user: AuthenticatedUser) {
    const companyId = await this.adminCompany(user);
    const [connection] = await this.dataSource.query(
      `SELECT page_id, page_name, page_access_token, instagram_business_account_id, scopes FROM meta_page_connections
        WHERE company_id = $1 AND status = 'CONNECTED' ORDER BY updated_at DESC LIMIT 1`, [companyId]);
    const settings = await this.settings(companyId);
    if (!connection?.page_access_token) return { connected: false, settings };
    const required = ['pages_manage_engagement', 'pages_read_user_content', 'pages_manage_posts', 'read_insights', 'instagram_manage_comments', 'instagram_content_publish', 'instagram_manage_insights'];
    let granted = String(connection.scopes ?? '').split(/[\s,]+/).filter(Boolean);
    if (required.some((scope) => !granted.includes(scope))) {
      // the saved list can be out of date (older connection, or the server's scope list) – ask Meta what this token really has
      const real = await tokenScopes(connection.page_access_token);
      if (real?.length) {
        granted = real;
        await this.dataSource.query(`UPDATE meta_page_connections SET scopes = $1 WHERE company_id = $2 AND page_id = $3`, [real.join(','), companyId, connection.page_id]);
      }
    }
    const page = await graphRequest<Record<string, unknown>>('GET', `/${connection.page_id}`, connection.page_access_token,
      { fields: 'id,name,about,category,fan_count,followers_count,link,picture.type(large){url}' }).catch(() => null);
    const instagram = connection.instagram_business_account_id
      ? await graphRequest<Record<string, unknown>>('GET', `/${connection.instagram_business_account_id}`, connection.page_access_token,
        { fields: 'id,username,name,biography,followers_count,follows_count,media_count,profile_picture_url,website' }).catch(() => null)
      : null;
    const [counts] = await this.dataSource.query(`
      SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open_comments,
             COUNT(*) FILTER (WHERE created_time > NOW() - INTERVAL '7 days')::int AS comments_7d
        FROM social_comment WHERE company_id = $1`, [companyId]);
    return {
      connected: true, settings, counts,
      missing_permissions: granted.length ? required.filter((scope) => !granted.includes(scope)) : [],
      facebook: {
        id: connection.page_id, name: page?.name ?? connection.page_name, about: page?.about ?? '', category: page?.category ?? '',
        followers: num(page?.followers_count ?? page?.fan_count), likes: num(page?.fan_count), link: page?.link ?? null,
        picture: ((page?.picture as { data?: { url?: string } })?.data?.url) ?? null,
      },
      instagram: instagram ? {
        id: instagram.id, username: instagram.username, name: instagram.name, bio: instagram.biography ?? '',
        followers: num(instagram.followers_count), following: num(instagram.follows_count), posts: num(instagram.media_count),
        picture: instagram.profile_picture_url ?? null, website: instagram.website ?? null,
      } : null,
    };
  }

  /* ───────────────────────── comments ───────────────────────── */

  private async upsertComment(companyId: number, c: {
    platform: Platform; comment_id: string; post_id?: string | null; parent_id?: string | null; author_id?: string | null; author_name?: string;
    message?: string; post_text?: string; post_link?: string | null; created_time?: Date; is_hidden?: boolean;
  }): Promise<{ id: number; isNew: boolean }> {
    const [row] = await this.dataSource.query(`
      INSERT INTO social_comment (company_id, platform, comment_id, post_id, parent_id, author_id, author_name, message, post_text, post_link, created_time, is_hidden, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, CASE WHEN $12 THEN 'hidden' ELSE 'open' END)
      ON CONFLICT (comment_id) DO UPDATE SET message = EXCLUDED.message, is_hidden = EXCLUDED.is_hidden,
        post_text = COALESCE(NULLIF(EXCLUDED.post_text, ''), social_comment.post_text), post_link = COALESCE(EXCLUDED.post_link, social_comment.post_link),
        updated_at = NOW()
      RETURNING id, (xmax = 0) AS inserted`,
      [companyId, c.platform, c.comment_id, c.post_id ?? null, c.parent_id ?? null, c.author_id ?? null, (c.author_name ?? '').slice(0, 250),
        c.message ?? '', (c.post_text ?? '').slice(0, 3000), c.post_link ?? null, c.created_time ?? new Date(), Boolean(c.is_hidden)]);
    return { id: Number(row.id), isNew: row.inserted === true };
  }

  /** Our own reply found on Meta → the parent comment counts as answered. */
  private async markAnswered(parentId: string, text: string, replyId: string, at: Date) {
    await this.dataSource.query(`
      UPDATE social_comment SET status = 'replied', our_reply = COALESCE(our_reply, $2), reply_id = COALESCE(reply_id, $3),
             replied_at = COALESCE(replied_at, $4), updated_at = NOW()
       WHERE comment_id = $1 AND status = 'open'`, [parentId, text, replyId, at]);
  }

  /** Real-time: Page "feed" changes and Instagram "comments" changes from the Meta webhook. */
  async captureWebhook(body: unknown) {
    const payload = body as { object?: string; entry?: Array<{ id?: string; changes?: Array<{ field?: string; value?: Record<string, any> }> }> };
    for (const entry of payload?.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const v = change.value ?? {};
        if (payload.object === 'page' && change.field === 'feed' && v.item === 'comment') {
          const [conn] = await this.dataSource.query(`SELECT company_id FROM meta_page_connections WHERE page_id = $1 AND status = 'CONNECTED' LIMIT 1`, [String(entry.id)]);
          if (!conn) continue;
          const companyId = Number(conn.company_id);
          if (v.verb === 'remove') {
            await this.dataSource.query(`UPDATE social_comment SET status = 'deleted', updated_at = NOW() WHERE comment_id = $1`, [String(v.comment_id)]);
            continue;
          }
          const fromPage = String(v.from?.id ?? '') === String(entry.id);
          const created = v.created_time ? new Date(Number(v.created_time) * 1000) : new Date();
          if (fromPage) {
            if (v.parent_id && v.parent_id !== v.post_id) await this.markAnswered(String(v.parent_id), String(v.message ?? ''), String(v.comment_id), created);
            continue;
          }
          const saved = await this.upsertComment(companyId, {
            platform: 'facebook', comment_id: String(v.comment_id), post_id: v.post_id ? String(v.post_id) : null,
            parent_id: v.parent_id && v.parent_id !== v.post_id ? String(v.parent_id) : null, author_id: v.from?.id ? String(v.from.id) : null,
            author_name: String(v.from?.name ?? ''), message: String(v.message ?? ''), created_time: created,
          });
          if (saved.isNew) {
            const byFlow = await FlowHook.comment({ companyId, platform: 'facebook', commentId: String(v.comment_id), postId: v.post_id ? String(v.post_id) : null,
              text: String(v.message ?? ''), authorId: v.from?.id ? String(v.from.id) : null, authorName: v.from?.name ? String(v.from.name) : null });
            if (!byFlow) await this.autoHandle(companyId, saved.id);
          }
        }
        if (payload.object === 'instagram' && change.field === 'comments') {
          const [conn] = await this.dataSource.query(`SELECT company_id FROM meta_page_connections WHERE instagram_business_account_id = $1 AND status = 'CONNECTED' LIMIT 1`, [String(entry.id)]);
          if (!conn) continue;
          const companyId = Number(conn.company_id);
          if (String(v.from?.id ?? '') === String(entry.id)) {
            if (v.parent_id) await this.markAnswered(String(v.parent_id), String(v.text ?? ''), String(v.id), new Date());
            continue;
          }
          const saved = await this.upsertComment(companyId, {
            platform: 'instagram', comment_id: String(v.id), post_id: v.media?.id ? String(v.media.id) : null, parent_id: v.parent_id ? String(v.parent_id) : null,
            author_id: v.from?.id ? String(v.from.id) : null, author_name: String(v.from?.username ?? ''), message: String(v.text ?? ''), created_time: new Date(),
          });
          if (saved.isNew) {
            const byFlow = await FlowHook.comment({ companyId, platform: 'instagram', commentId: String(v.id), postId: v.media?.id ? String(v.media.id) : null,
              text: String(v.text ?? ''), authorId: v.from?.id ? String(v.from.id) : null, authorName: v.from?.username ? String(v.from.username) : null });
            if (!byFlow) await this.autoHandle(companyId, saved.id);
          }
        }
      }
    }
  }

  /** Pulls comments of the latest posts (works without the webhook; also fills post text / links). */
  async sync(user: AuthenticatedUser) {
    return this.syncCompany(await this.adminCompany(user));
  }

  /** Every 2 minutes: pull new comments for companies with AI on, so auto-reply works even when Meta's webhook does not arrive. */
  async autoSync() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const rows = await this.dataSource.query(`
        SELECT DISTINCT s.company_id FROM social_settings s
          JOIN meta_page_connections m ON m.company_id = s.company_id AND m.status = 'CONNECTED'
         WHERE s.auto_reply <> 'off'`);
      for (const row of rows) {
        await this.syncCompany(Number(row.company_id)).catch((error: unknown) =>
          this.logger.warn(`auto sync ${row.company_id}: ${error instanceof Error ? error.message : String(error)}`));
      }
    } catch (error) {
      this.logger.warn(`auto sync: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.syncing = false;
    }
  }

  private async syncCompany(companyId: number) {
    const page = await this.page(companyId);
    let added = 0;
    const fresh: Array<{ id: number; created: Date }> = [];
    try {
      const posts = await graphRequest<{ data: Array<{ id: string; message?: string; permalink_url?: string }> }>(
        'GET', `/${page.page_id}/posts`, page.page_access_token, { fields: 'id,message,permalink_url,created_time', limit: '15' });
      for (const post of posts.data ?? []) {
        const comments = await graphRequest<{ data: Array<{ id: string; message?: string; from?: { id: string; name: string }; created_time?: string; parent?: { id: string }; is_hidden?: boolean }> }>(
          'GET', `/${post.id}/comments`, page.page_access_token,
          { fields: 'id,message,from,created_time,parent{id},is_hidden', filter: 'stream', order: 'reverse_chronological', limit: '50' }).catch(() => ({ data: [] }));
        for (const c of [...(comments.data ?? [])].reverse()) {
          if (c.from?.id === page.page_id) {
            if (c.parent?.id) await this.markAnswered(c.parent.id, c.message ?? '', c.id, c.created_time ? new Date(c.created_time) : new Date());
            continue;
          }
          const saved = await this.upsertComment(companyId, {
            platform: 'facebook', comment_id: c.id, post_id: post.id, parent_id: c.parent?.id ?? null, author_id: c.from?.id ?? null,
            author_name: c.from?.name ?? '', message: c.message ?? '', post_text: post.message ?? '', post_link: post.permalink_url ?? null,
            created_time: c.created_time ? new Date(c.created_time) : new Date(), is_hidden: c.is_hidden,
          });
          if (saved.isNew) { added += 1; fresh.push({ id: saved.id, created: c.created_time ? new Date(c.created_time) : new Date() }); }
        }
      }
      if (page.instagram_business_account_id) {
        const media = await graphRequest<{ data: Array<{ id: string; caption?: string; permalink?: string }> }>(
          'GET', `/${page.instagram_business_account_id}/media`, page.page_access_token, { fields: 'id,caption,permalink,timestamp', limit: '15' });
        for (const m of media.data ?? []) {
          type IgComment = { id: string; text?: string; username?: string; from?: { id: string; username?: string }; timestamp?: string; hidden?: boolean; replies?: { data?: IgComment[] } };
          const comments = await graphRequest<{ data: IgComment[] }>('GET', `/${m.id}/comments`, page.page_access_token,
            { fields: 'id,text,username,from,timestamp,hidden,replies{id,text,username,from,timestamp}', limit: '50' }).catch(() => ({ data: [] as IgComment[] }));
          for (const c of comments.data ?? []) {
            const own = c.from?.id === page.instagram_business_account_id;
            if (!own) {
              const saved = await this.upsertComment(companyId, {
                platform: 'instagram', comment_id: c.id, post_id: m.id, author_id: c.from?.id ?? null, author_name: c.username ?? c.from?.username ?? '',
                message: c.text ?? '', post_text: m.caption ?? '', post_link: m.permalink ?? null, created_time: c.timestamp ? new Date(c.timestamp) : new Date(), is_hidden: c.hidden,
              });
              if (saved.isNew) { added += 1; fresh.push({ id: saved.id, created: c.timestamp ? new Date(c.timestamp) : new Date() }); }
            }
            for (const r of c.replies?.data ?? []) {
              if (r.from?.id === page.instagram_business_account_id) await this.markAnswered(c.id, r.text ?? '', r.id, r.timestamp ? new Date(r.timestamp) : new Date());
            }
          }
        }
      }
    } catch (error) {
      this.graphError(error);
    }
    // the webhook may not have delivered these: auto-answer only recent ones, never old history
    const cutoff = Date.now() - 2 * 86_400_000;
    for (const c of fresh) if (c.created.getTime() > cutoff) await this.autoHandle(companyId, c.id);
    await this.dataSource.query(`
      INSERT INTO social_settings (company_id, last_sync_at) VALUES ($1, NOW())
      ON CONFLICT (company_id) DO UPDATE SET last_sync_at = NOW()`, [companyId]);
    return { added };
  }

  async comments(user: AuthenticatedUser, query: { status?: string; platform?: string; search?: string }) {
    const companyId = await this.adminCompany(user);
    const rows = await this.dataSource.query(`
      SELECT * FROM social_comment
       WHERE company_id = $1 AND status <> 'deleted'
         AND ($2::text IS NULL OR $2 = 'all' OR status = $2)
         AND ($3::text IS NULL OR platform = $3)
         AND ($4 = '' OR LOWER(message) LIKE '%' || $4 || '%' OR LOWER(author_name) LIKE '%' || $4 || '%')
       ORDER BY (status = 'open') DESC, created_time DESC LIMIT 200`,
      [companyId, query.status || 'open', query.platform || null, String(query.search ?? '').trim().toLowerCase()]);
    const [counts] = await this.dataSource.query(`
      SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE status = 'replied')::int AS replied,
             COUNT(*) FILTER (WHERE status = 'hidden')::int AS hidden, COUNT(*) FILTER (WHERE status = 'done')::int AS done
        FROM social_comment WHERE company_id = $1`, [companyId]);
    return { comments: rows, counts };
  }

  private async comment(companyId: number, id: number) {
    const [row] = await this.dataSource.query(`SELECT * FROM social_comment WHERE id = $1 AND company_id = $2`, [id, companyId]);
    if (!row) throw new NotFoundException('Comment not found.');
    return row;
  }

  async reply(user: AuthenticatedUser, id: number, message: string, byAi = false) {
    const companyId = await this.adminCompany(user);
    return this.replyAs(companyId, id, message, Number(user.id), byAi);
  }

  private async replyAs(companyId: number, id: number, message: string, userId: number | null, byAi: boolean) {
    const text = message.trim();
    if (!text) throw new BadRequestException('Write a reply.');
    const c = await this.comment(companyId, id);
    const page = await this.page(companyId);
    try {
      const result = c.platform === 'instagram'
        ? await graphRequest<{ id: string }>('POST', `/${c.comment_id}/replies`, page.page_access_token, { message: text })
        : await graphRequest<{ id: string }>('POST', `/${c.comment_id}/comments`, page.page_access_token, { message: text });
      await this.dataSource.query(`
        UPDATE social_comment SET status = 'replied', our_reply = $2, reply_id = $3, replied_at = NOW(), replied_by = $4, replied_by_ai = $5, updated_at = NOW()
         WHERE id = $1`, [id, text, result.id ?? null, userId, byAi]);
    } catch (error) {
      this.graphError(error);
    }
    return this.comment(companyId, id);
  }

  /** Private reply: one message to the commenter's Messenger / Instagram inbox (Meta allows one per comment, within 7 days). */
  async privateReply(user: AuthenticatedUser, id: number, message: string) {
    const companyId = await this.adminCompany(user);
    return this.privateReplyAs(companyId, id, message);
  }

  private async privateReplyAs(companyId: number, id: number, message: string) {
    const text = message.trim();
    if (!text) throw new BadRequestException('Write the private message.');
    const c = await this.comment(companyId, id);
    if (c.private_replied_at) throw new BadRequestException('A private reply was already sent for this comment (Meta allows one).');
    const page = await this.page(companyId);
    if (c.platform === 'instagram' && !page.instagram_business_account_id) throw new BadRequestException('Instagram is not linked to this Page.');
    // Instagram (Facebook Login) private replies also go through the Page's Send API
    const sender = page.page_id;
    try {
      const sent = await graphRequest<{ recipient_id?: string; message_id?: string }>('POST', `/${sender}/messages`, page.page_access_token,
        { recipient: { comment_id: c.comment_id }, message: { text } });
      await this.dataSource.query(`UPDATE social_comment SET private_reply = $2, private_replied_at = NOW(), updated_at = NOW() WHERE id = $1`, [id, text]);
      if (sent?.recipient_id) {
        const post = await this.withPost(companyId, c).catch(() => c);
        // Instagram DMs are stored under the Instagram account id – use the same one so the customer stays one chat
        const inboxAccount = c.platform === 'instagram' ? String(page.instagram_business_account_id) : sender;
        await this.saveToInbox(companyId, c.platform === 'instagram' ? 'instagram' : 'messenger', inboxAccount, String(sent.recipient_id),
          c.author_name ?? '', text, sent.message_id ?? null, { comment: String(c.message ?? ''), post_text: String(post.post_text ?? ''), post_link: post.post_link ?? null, comment_id: String(c.comment_id ?? '') }).catch((error: unknown) =>
          this.logger.warn(`private reply ${id} → inbox: ${error instanceof Error ? error.message : String(error)}`));
      }
    } catch (error) {
      this.graphError(error, ' (private replies work within 7 days of the comment)');
    }
    return this.comment(companyId, id);
  }

  async hide(user: AuthenticatedUser, id: number, hidden: boolean) {
    const companyId = await this.adminCompany(user);
    const c = await this.comment(companyId, id);
    const page = await this.page(companyId);
    try {
      if (c.platform === 'instagram') {
        await graphRequest('POST', `/${c.comment_id}?hide=${hidden}`, page.page_access_token, {});
      } else {
        // Facebook: comments written by the Page itself (or already deleted) cannot be hidden – say so instead of failing silently
        const info = await graphRequest<{ can_hide?: boolean; is_hidden?: boolean; from?: { id?: string } }>('GET', `/${c.comment_id}`, page.page_access_token, { fields: 'can_hide,is_hidden,from' }).catch(() => null);
        if (info && info.from?.id === page.page_id) throw new BadRequestException('This comment was written by your Page – Facebook does not allow hiding your own comments. Delete it instead.');
        if (info && info.can_hide === false) throw new BadRequestException('Facebook does not allow hiding this comment (it may be from a Page admin, or already removed).');
        await graphRequest('POST', `/${c.comment_id}?is_hidden=${hidden}`, page.page_access_token, {});
        const after = await graphRequest<{ is_hidden?: boolean }>('GET', `/${c.comment_id}`, page.page_access_token, { fields: 'is_hidden' }).catch(() => null);
        if (after && typeof after.is_hidden === 'boolean' && after.is_hidden !== hidden) throw new BadRequestException('Facebook did not change this comment. Reconnect the Page (Channels → Messenger → Switch Page) and try again.');
      }
      await this.dataSource.query(`UPDATE social_comment SET is_hidden = $2, status = CASE WHEN $2 THEN 'hidden' WHEN our_reply IS NOT NULL THEN 'replied' ELSE 'open' END, updated_at = NOW() WHERE id = $1`, [id, hidden]);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.graphError(error);
    }
    return this.comment(companyId, id);
  }

  async remove(user: AuthenticatedUser, id: number) {
    const companyId = await this.adminCompany(user);
    const c = await this.comment(companyId, id);
    const page = await this.page(companyId);
    try {
      await graphRequest('DELETE', `/${c.comment_id}`, page.page_access_token);
      await this.dataSource.query(`UPDATE social_comment SET status = 'deleted', updated_at = NOW() WHERE id = $1`, [id]);
    } catch (error) {
      this.graphError(error);
    }
    return { id, deleted: true };
  }

  async like(user: AuthenticatedUser, id: number) {
    const companyId = await this.adminCompany(user);
    const c = await this.comment(companyId, id);
    if (c.platform !== 'facebook') throw new BadRequestException('Instagram does not allow liking comments through the API.');
    const page = await this.page(companyId);
    try {
      await graphRequest('POST', `/${c.comment_id}/likes`, page.page_access_token);
      await this.dataSource.query(`UPDATE social_comment SET liked = TRUE, updated_at = NOW() WHERE id = $1`, [id]);
    } catch (error) {
      this.graphError(error);
    }
    return this.comment(companyId, id);
  }

  /** "Done" without replying (e.g. a simple 👍 comment). */
  async markDone(user: AuthenticatedUser, id: number, done: boolean) {
    const companyId = await this.adminCompany(user);
    await this.comment(companyId, id);
    await this.dataSource.query(`UPDATE social_comment SET status = CASE WHEN $2 THEN 'done' WHEN our_reply IS NOT NULL THEN 'replied' ELSE 'open' END, updated_at = NOW() WHERE id = $1`, [id, done]);
    return this.comment(companyId, id);
  }

  /** Shows a private reply in the chat inbox (same contact + conversation the customer's Messenger / Instagram answers will use). */
  private async saveToInbox(companyId: number, platform: 'messenger' | 'instagram', accountId: string, customerId: string, name: string, text: string, mid: string | null,
    origin?: { comment: string; post_text: string; post_link: string | null; comment_id?: string }) {
    let [user] = await this.dataSource.query(
      `SELECT id FROM bot_channel_user WHERE company_id = $1 AND platform = $2 AND external_user_id = $4
        ORDER BY (source_account_id = $3) DESC, id ASC LIMIT 1`,
      [companyId, platform, accountId, customerId]);
    if (!user) {
      [user] = await this.dataSource.query(`
        INSERT INTO bot_channel_user (company_id, platform, external_user_id, source_account_id, display_name, language, language_locked, bot_enabled, manual_mode, last_seen_at)
        VALUES ($1, $2, $3, $4, $5, 'English', FALSE, FALSE, FALSE, NOW()) RETURNING id`,
        [companyId, platform, customerId, accountId, (name || customerId).slice(0, 250)]);
    }
    let [conversation] = await this.dataSource.query(
      `SELECT id, status FROM bot_conversation WHERE bot_channel_user_id = $1 ORDER BY id DESC LIMIT 1`, [user.id]);
    if (!conversation || conversation.status === 'closed') {
      [conversation] = await this.dataSource.query(`
        INSERT INTO bot_conversation (bot_channel_user_id, status, assignment_mode, last_message_at) VALUES ($1, 'open', 'unassigned', NOW()) RETURNING id`, [user.id]);
    } else {
      await this.dataSource.query(`UPDATE bot_conversation SET last_message_at = NOW() WHERE id = $1`, [conversation.id]);
    }
    if (origin?.comment_id) {
      // the sales bot reads the post (summary + products) when the customer answers here
      await this.dataSource.query(`UPDATE bot_conversation SET comment_ref = $2, comment_ref_at = NOW() WHERE id = $1`,
        [conversation.id, origin.comment_id.slice(0, 120)]).catch(() => undefined);
    }
    if (origin) {
      // the same card as when Meta sends it ("💬 Reply to their comment …"): the inbox shows the comment + post, the bot reads it
      const card = [
        origin.comment ? `💬 Reply to their comment: “${origin.comment.slice(0, 300)}”` : '💬 Reply to their comment on your post',
        origin.post_text ? `📝 Post: ${origin.post_text.replace(/\s+/g, ' ').slice(0, 200)}` : '',
        origin.post_link ?? '',
      ].filter(Boolean).join('\n');
      await this.dataSource.query(`
        INSERT INTO bot_message (conversation_id, direction, message_type, platform, delivery_status, content, source)
        VALUES ($1, 'outbound', 'text', $2, 'sent', $3, 'social-comment-card')`, [conversation.id, platform, card]);
    }
    await this.dataSource.query(`
      INSERT INTO bot_message (conversation_id, direction, message_type, platform, provider_message_id, delivery_status, content, source)
      VALUES ($1, 'outbound', 'text', $2, $3, 'sent', $4, 'social-private-reply')`, [conversation.id, platform, mid, text]);
    this.pusher.trigger(`company-${companyId}`, 'conversation_updated', { conversation_id: conversation.id, platform, direction: 'outbound' });
  }

  /* ───── AI ───── */

  private async callBot<T>(path: string, body: Record<string, unknown>, companyId: number): Promise<T> {
    const base = String(process.env.SALES_BOT_URL ?? '').trim().replace(/\/+$/, '');
    if (!base) throw new BadRequestException('The AI is not configured (SALES_BOT_URL).');
    if (!(await this.quota.canBotReply(companyId))) throw new ForbiddenException('Your AI credits are used up – buy a top-up in Billing.');
    const context = await this.contextService.build(companyId, null, 'messenger');
    const response = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Bot-Key': String(process.env.SALES_BOT_API_KEY ?? '') },
      body: JSON.stringify({ ...body, company_id: companyId, context }), signal: AbortSignal.timeout(60_000),
    }).catch((error: unknown) => { throw new BadRequestException(`The AI is not reachable: ${error instanceof Error ? error.message : String(error)}`); });
    if (!response.ok) throw new BadRequestException(`The AI could not answer (${response.status}).`);
    const result = (await response.json()) as T & { usage?: Record<string, number | string> };
    const u = result.usage;
    if (u) {
      await this.dataSource.query(`
        INSERT INTO bot_ai_usage (company_id, model, input_tokens, cached_tokens, output_tokens, calls, cost_usd, latency_ms, is_test)
        VALUES ($1, $2, $3, $4, $5, 1, $6, $7, FALSE)`,
        [companyId, String(u.model ?? ''), num(u.input_tokens), num(u.cached_tokens), num(u.output_tokens), num(u.cost_usd), num(u.latency_ms)]).catch(() => undefined);
      this.quota.forget(companyId);
    }
    return result;
  }

  async suggest(user: AuthenticatedUser, id: number) {
    const companyId = await this.adminCompany(user);
    return this.suggestFor(companyId, id);
  }

  private postCache = new Map<string, { text: string; link: string | null; at: number }>();

  /**
   * A comment that came by webhook has no post text (Meta does not send it): take it from another comment on the same post
   * or read it from Meta once (cached), so the AI knows what the post is about - a quiz post's answers ("52") were read
   * as product names and got private messages with random products.
   */
  private async withPost(companyId: number, c: any) {
    if (String(c.post_text ?? '').trim() || !c.post_id) return c;
    const key = String(c.post_id);
    let found = this.postCache.get(key);
    if (!found || Date.now() - found.at > 30 * 60_000) {
      const [sibling] = await this.dataSource.query(
        `SELECT post_text, post_link FROM social_comment WHERE company_id = $1 AND post_id = $2 AND post_text <> '' ORDER BY id DESC LIMIT 1`,
        [companyId, key]).catch(() => []);
      found = { text: String(sibling?.post_text ?? ''), link: sibling?.post_link ?? null, at: Date.now() };
      if (!found.text) {
        try {
          const page = await this.page(companyId);
          const post = await graphRequest<{ message?: string; caption?: string; permalink_url?: string; permalink?: string }>('GET', `/${key}`,
            page.page_access_token, { fields: c.platform === 'instagram' ? 'caption,permalink' : 'message,permalink_url' });
          found = { text: String(post?.message ?? post?.caption ?? ''), link: post?.permalink_url ?? post?.permalink ?? found.link, at: Date.now() };
        } catch (error) {
          this.logger.warn(`post text ${key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      this.postCache.set(key, found);
      if (found.text || found.link) {
        await this.dataSource.query(
          `UPDATE social_comment SET post_text = CASE WHEN post_text = '' THEN $3 ELSE post_text END, post_link = COALESCE(post_link, $4)
            WHERE company_id = $1 AND post_id = $2`, [companyId, key, found.text.slice(0, 3000), found.link]).catch(() => undefined);
      }
    }
    return { ...c, post_text: found.text, post_link: c.post_link ?? found.link };
  }

  private postReads = new Map<string, Promise<PostAi>>();

  /**
   * What the post is about, read ONCE per post by the AI from its text AND its photo (kind: product / service / offer /
   * engagement / info), plus the per-post switch for AI comment replies (on by default). Every comment on the post is
   * answered by this: a product post's comments get that product, a quiz post's answers get a friendly reply, not a sale.
   */
  private async postAi(companyId: number, c: any, force = false): Promise<PostAi> {
    const postId = String(c?.post_id ?? '');
    if (!postId) return { post_id: '', auto_reply: true, kind: null, summary: null, read_at: null };
    const [row] = await this.dataSource.query(`SELECT * FROM social_post_ai WHERE company_id = $1 AND post_id = $2`, [companyId, postId]).catch(() => []);
    if (row?.read_at && !force) return row;
    const key = `${companyId}:${postId}`;
    if (!force && this.postReads.has(key)) return this.postReads.get(key)!;   // 100 comments at once: the post is read once
    const run = (async (): Promise<PostAi> => {
      const withText = await this.withPost(companyId, c).catch(() => c);
      let text = String(withText.post_text ?? '');
      let picture: string | null = null;
      try {
        const page = await this.page(companyId);
        const post = await graphRequest<Record<string, string | undefined>>('GET', `/${postId}`, page.page_access_token,
          { fields: c.platform === 'instagram' ? 'caption,media_url,thumbnail_url,media_type' : 'message,full_picture' });
        text ||= String(post?.message ?? post?.caption ?? '');
        picture = post?.full_picture ?? (post?.media_type === 'VIDEO' ? post?.thumbnail_url : post?.media_url) ?? post?.thumbnail_url ?? null;
      } catch (error) {
        this.logger.warn(`post ${postId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      let image = '';
      let mime = 'image/jpeg';
      if (picture) {
        const res = await fetch(picture, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
        const buffer = res?.ok ? Buffer.from(await res.arrayBuffer()) : null;
        if (buffer && buffer.length <= 5_000_000) { image = buffer.toString('base64'); mime = res?.headers.get('content-type')?.split(';')[0] || mime; }
      }
      if (!text && !image) return { post_id: postId, auto_reply: row?.auto_reply ?? true, kind: null, summary: null, read_at: null };
      const read = await this.callBot<{ kind: string; summary: string }>('/social/post-read',
        { platform: c.platform ?? 'facebook', post_text: text, image_b64: image, mime_type: mime }, companyId);
      const [saved] = await this.dataSource.query(`
        INSERT INTO social_post_ai (company_id, post_id, platform, kind, summary, read_at) VALUES ($1, $2, $3, $4, $5, NOW())
        ON CONFLICT (company_id, post_id) DO UPDATE SET kind = EXCLUDED.kind, read_at = NOW(), updated_at = NOW(),
          summary = CASE WHEN social_post_ai.summary_edited AND NOT $6 THEN social_post_ai.summary ELSE EXCLUDED.summary END,
          summary_edited = social_post_ai.summary_edited AND NOT $6
        RETURNING *`, [companyId, postId, c.platform ?? 'facebook', String(read.kind ?? '').slice(0, 16), String(read.summary ?? '').slice(0, 1000), force]);
      return saved;
    })();
    this.postReads.set(key, run);
    try {
      return await run;
    } catch (error) {
      this.logger.warn(`post read ${postId}: ${error instanceof Error ? error.message : String(error)}`);
      return { post_id: postId, auto_reply: row?.auto_reply ?? true, kind: null, summary: null, read_at: null };
    } finally {
      this.postReads.delete(key);
    }
  }

  /** The post's AI card for the post viewer: what the AI understood + the switch (reads the post when not read yet). */
  async postAiInfo(user: AuthenticatedUser, postId: string, platform: string, again = false) {
    const companyId = await this.adminCompany(user);
    return this.withProducts(companyId, await this.postAi(companyId, { post_id: postId, platform, post_text: '' }, again));
  }

  /** The products the owner linked to the post (name, SKU, price, photo) for the card. */
  private async withProducts(companyId: number, post: PostAi): Promise<PostAi> {
    return { ...post, products: await this.postProducts(companyId, post.product_ids) };
  }

  private async postProducts(companyId: number, ids: unknown): Promise<PostProduct[]> {
    const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 10);
    if (!list.length) return [];
    const rows = await this.dataSource.query(
      `SELECT id, name, sku, price, image_url FROM product WHERE company_id = $1 AND id = ANY($2::int[]) AND NOT COALESCE(is_deleted, FALSE)`,
      [companyId, list]).catch(() => []);
    const byId = new Map<number, any>(rows.map((r: any) => [Number(r.id), r]));
    return list.filter((id) => byId.has(id)).map((id) => {
      const r = byId.get(id);
      return { id, name: String(r.name ?? ''), sku: r.sku ?? null, price: Number(r.price ?? 0), image_url: r.image_url ?? null };
    });
  }

  /** What the comment AI is told about the post: the linked products first (exact name + price), then the card text. */
  static postSummaryForAi(products: PostProduct[], summary: string | null | undefined): string {
    const lines = products.map((p) => `"${p.name}"${p.sku ? ` (SKU ${p.sku})` : ''} - Rs ${Math.round(p.price).toLocaleString('en-US')}`);
    const head = !lines.length ? '' : lines.length === 1 ? `PRODUCT: ${lines[0]}.`
      : `PRODUCTS (${lines.length} in this post): ${lines.join(', ')}. Price question -> all of them, one per line.`;
    return [head, String(summary ?? '').trim()].filter(Boolean).join(' ').slice(0, 600);
  }

  /** The owner corrects the card: the text the AI read and / or the products of the post. */
  async setPostAi(user: AuthenticatedUser, postId: string, platform: string,
    patch: { auto_reply?: boolean; summary?: string | null; product_ids?: number[] }) {
    const companyId = await this.adminCompany(user);
    const ids = patch.product_ids === undefined ? null
      : (await this.postProducts(companyId, patch.product_ids)).map((p) => p.id);
    const summary = patch.summary === undefined ? null : String(patch.summary ?? '').trim().slice(0, 1000);
    const [row] = await this.dataSource.query(`
      INSERT INTO social_post_ai (company_id, post_id, platform, auto_reply, summary, summary_edited, product_ids, kind, read_at)
      VALUES ($1, $2, $3, COALESCE($4, TRUE), $5::text, $5::text IS NOT NULL, COALESCE($6::jsonb, '[]'::jsonb),
              CASE WHEN $5 IS NOT NULL OR $6::jsonb IS NOT NULL THEN 'product' END, CASE WHEN $5 IS NOT NULL THEN NOW() END)
      ON CONFLICT (company_id, post_id) DO UPDATE SET
        auto_reply = COALESCE($4, social_post_ai.auto_reply),
        summary = COALESCE($5, social_post_ai.summary),
        summary_edited = social_post_ai.summary_edited OR $5 IS NOT NULL,
        product_ids = COALESCE($6::jsonb, social_post_ai.product_ids),
        kind = CASE WHEN COALESCE(jsonb_array_length($6::jsonb), 0) > 0 THEN 'product' ELSE social_post_ai.kind END,
        read_at = CASE WHEN $5 IS NOT NULL THEN COALESCE(social_post_ai.read_at, NOW()) ELSE social_post_ai.read_at END,
        updated_at = NOW()
      RETURNING *`,
      [companyId, postId, platform, patch.auto_reply ?? null, summary, ids === null ? null : JSON.stringify(ids)]);
    return this.withProducts(companyId, row);
  }

  async setPostAutoReply(user: AuthenticatedUser, postId: string, platform: string, on: boolean) {
    const companyId = await this.adminCompany(user);
    const [row] = await this.dataSource.query(`
      INSERT INTO social_post_ai (company_id, post_id, platform, auto_reply) VALUES ($1, $2, $3, $4)
      ON CONFLICT (company_id, post_id) DO UPDATE SET auto_reply = EXCLUDED.auto_reply, updated_at = NOW() RETURNING *`,
      [companyId, postId, platform, on]);
    return row;
  }

  private async suggestFor(companyId: number, id: number) {
    const c = await this.withPost(companyId, await this.comment(companyId, id));
    const post = await this.postAi(companyId, c);
    const settings = await this.settings(companyId);
    const ai = await this.callBot<{ reply: string; dm: string; intent: string; hide: boolean }>('/social/comment-reply', {
      platform: c.platform, post_text: c.post_text, comment: c.message, author: c.author_name,
      // private messages on: price / details go to the customer's inbox as a normal chat message, the public reply stays short
      dm_enabled: settings.auto_dm !== false,
      post_kind: post.kind ?? '',
      post_summary: SocialService.postSummaryForAi(await this.postProducts(companyId, post.product_ids), post.summary),
    }, companyId);
    // knowledge file codes are for chats only – never in a public comment or its private reply
    if (takeFileCodes(ai.reply).codes.length) ai.reply = takeFileCodes(ai.reply).text;
    if (takeFileCodes(ai.dm).codes.length) ai.dm = takeFileCodes(ai.dm).text;
    await this.dataSource.query(`UPDATE social_comment SET ai_reply = $2, ai_dm = $3, ai_intent = $4, updated_at = NOW() WHERE id = $1`,
      [id, ai.reply ?? '', ai.dm ?? '', String(ai.intent ?? '').slice(0, 20)]);
    return { ...ai, comment: await this.comment(companyId, id) };
  }

  /** New comment: AI suggestion or AI reply (+ private message) depending on the settings; spam can be hidden. */
  private async autoHandle(companyId: number, id: number) {
    const settings = await this.settings(companyId);
    if (settings.auto_reply === 'off') return;
    try {
      const fresh = await this.comment(companyId, id);
      if (fresh.status !== 'open') return; // already answered / hidden
      // AI replies switched off for this post (post viewer): the comment waits for the team
      const [post] = fresh.post_id ? await this.dataSource.query(
        `SELECT auto_reply FROM social_post_ai WHERE company_id = $1 AND post_id = $2`, [companyId, String(fresh.post_id)]).catch(() => []) : [];
      if (post && post.auto_reply === false) return;
      const ai = await this.suggestFor(companyId, id);
      if (ai.hide && settings.auto_hide_spam) {
        const c = await this.comment(companyId, id);
        const page = await this.page(companyId);
        await graphRequest('POST', `/${c.comment_id}?${c.platform === 'instagram' ? 'hide' : 'is_hidden'}=true`, page.page_access_token, {});
        await this.dataSource.query(`UPDATE social_comment SET is_hidden = TRUE, status = 'hidden', updated_at = NOW() WHERE id = $1`, [id]);
        return;
      }
      if (settings.auto_reply !== 'reply' || (!ai.reply && !ai.dm)) return;
      // Private message FIRST: the public reply says "sent to your inbox", so it must really be there.
      // If Meta refuses it (older than 7 days, privacy settings), the answer is posted publicly instead.
      let dmSent = false;
      if (settings.auto_dm && ai.dm) {
        dmSent = await this.privateReplyAs(companyId, id, ai.dm).then(() => true).catch((error: unknown) => {
          this.logger.warn(`private reply ${id}: ${error instanceof Error ? error.message : String(error)}`);
          return false;
        });
      }
      const publicText = ai.dm && !dmSent ? publicFallback(ai.dm) : ai.reply;
      if (publicText) await this.replyAs(companyId, id, publicText, null, true);
    } catch (error) {
      this.logger.warn(`auto-reply ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async caption(user: AuthenticatedUser, dto: { topic: string; language?: string; tone?: string; platform?: string }) {
    const companyId = await this.adminCompany(user);
    if (!dto.topic?.trim()) throw new BadRequestException('Write what the post is about.');
    return this.callBot<{ caption: string; hashtags: string[] }>('/social/caption', {
      topic: dto.topic, language: dto.language ?? 'english', tone: dto.tone ?? 'friendly', platform: dto.platform ?? 'facebook',
    }, companyId);
  }

  /* ───────────────────────── posts ───────────────────────── */

  /**
   * Everything published on the Page and Instagram: posts, videos, reels and stories, newest first.
   * kind: all | post | video | reel | story. Each list is asked for on its own – one list Meta refuses (or a field
   * Meta retired) must not empty the page; what could not be read is listed in `warnings`.
   */
  async posts(user: AuthenticatedUser, platform: string, kind = 'all') {
    const companyId = await this.adminCompany(user);
    const page = await this.page(companyId);
    const want = (k: PostKind) => kind === 'all' || kind === k;
    const warnings: string[] = [];
    const attempt = async <T>(label: string, run: () => Promise<T[]>): Promise<T[]> => {
      try {
        return await run();
      } catch (error) {
        warnings.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    };
    /** rich fields first; if Meta refuses them, the basic fields */
    const list = async (path: string, rich: string, basic: string, limit = '30') => {
      try {
        return (await graphRequest<{ data: Array<Record<string, any>> }>('GET', path, page.page_access_token, { fields: rich, limit })).data ?? [];
      } catch (error) {
        if (rich === basic) throw error;
        return (await graphRequest<{ data: Array<Record<string, any>> }>('GET', path, page.page_access_token, { fields: basic, limit })).data ?? [];
      }
    };

    if (platform === 'instagram') {
      if (!page.instagram_business_account_id) return { posts: [], instagram_linked: false, warnings };
      const ig = page.instagram_business_account_id;
      const [media, stories] = await Promise.all([
        want('post') || want('video') || want('reel')
          ? attempt('Instagram posts', () => list(`/${ig}/media`,
            'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count,children{media_type,media_url,thumbnail_url}',
            'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count'))
          : Promise.resolve([]),
        want('story') ? attempt('Instagram stories', () => list(`/${ig}/stories`, 'id,media_type,media_url,thumbnail_url,permalink,timestamp', 'id,media_type,media_url,permalink,timestamp')) : Promise.resolve([]),
      ]);
      const items: SocialItem[] = [
        ...media.map((m): SocialItem => {
          const video = m.media_type === 'VIDEO';
          const k: PostKind = m.media_product_type === 'REELS' ? 'reel' : video ? 'video' : 'post';
          return {
            id: m.id, platform: 'instagram', kind: k, text: m.caption ?? '', image: video ? m.thumbnail_url ?? null : m.media_url ?? null,
            video: video ? m.media_url ?? null : null, type: m.media_type, link: m.permalink, created_time: m.timestamp,
            likes: num(m.like_count), comments: num(m.comments_count), shares: null, can_edit: false, can_delete: true,
            children: (m.children?.data ?? []).map((c: Record<string, any>) => ({ type: c.media_type, image: c.media_type === 'VIDEO' ? c.thumbnail_url ?? null : c.media_url ?? null, video: c.media_type === 'VIDEO' ? c.media_url ?? null : null })),
          };
        }),
        ...stories.map((s): SocialItem => ({
          id: s.id, platform: 'instagram', kind: 'story', text: '', image: s.media_type === 'VIDEO' ? s.thumbnail_url ?? null : s.media_url ?? null,
          video: s.media_type === 'VIDEO' ? s.media_url ?? null : null, type: s.media_type, link: s.permalink ?? '', created_time: s.timestamp,
          likes: 0, comments: 0, shares: null, can_edit: false, can_delete: false, children: [],
        })),
      ].filter((item) => want(item.kind));
      return { instagram_linked: true, posts: newestFirst(items), warnings };
    }

    const [feed, reels, stories] = await Promise.all([
      want('post') || want('video')
        ? attempt('Facebook posts', () => list(`/${page.page_id}/posts`,
          'id,message,created_time,full_picture,permalink_url,status_type,shares,comments.summary(true).limit(0),reactions.summary(true).limit(0),attachments{media_type,type,media,target,subattachments.limit(10){media,type}}',
          'id,message,created_time,full_picture,permalink_url,shares,comments.summary(true).limit(0),reactions.summary(true).limit(0)'))
        : Promise.resolve([]),
      want('reel') || want('video')
        ? attempt('Facebook reels', () => list(`/${page.page_id}/video_reels`,
          'id,description,created_time,updated_time,permalink_url,picture,source,length,likes.summary(true).limit(0),comments.summary(true).limit(0)',
          'id,description,created_time,permalink_url,picture,source'))
        : Promise.resolve([]),
      want('story') ? attempt('Facebook stories', () => list(`/${page.page_id}/stories`, 'post_id,status,creation_time,media_type,media_id,url', 'post_id,status,creation_time,media_type,url')) : Promise.resolve([]),
    ]);
    const reelIds = new Set(reels.map((r) => String(r.id)));
    const items: SocialItem[] = [
      ...feed.map((p): SocialItem | null => {
        const attachment = p.attachments?.data?.[0] ?? null;
        const isVideo = /video/i.test(String(attachment?.media_type ?? attachment?.type ?? p.status_type ?? ''));
        const targetId = String(attachment?.target?.id ?? '');
        if (isVideo && reelIds.has(targetId)) return null; // listed as a reel
        const children = (attachment?.subattachments?.data ?? []).map((c: Record<string, any>) => ({ type: c.type, image: c.media?.image?.src ?? null, video: null }));
        return {
          id: p.id, platform: 'facebook', kind: isVideo ? 'video' : 'post', text: p.message ?? '', image: p.full_picture ?? attachment?.media?.image?.src ?? null,
          video: isVideo ? attachment?.media?.source ?? null : null, video_id: isVideo && targetId ? targetId : null,
          type: isVideo ? 'VIDEO' : p.full_picture ? 'IMAGE' : 'TEXT', link: p.permalink_url, created_time: p.created_time,
          likes: num(p.reactions?.summary?.total_count), comments: num(p.comments?.summary?.total_count), shares: num(p.shares?.count),
          can_edit: true, can_delete: true, children,
        };
      }).filter((item): item is SocialItem => item !== null),
      ...reels.map((r): SocialItem => ({
        id: r.id, platform: 'facebook', kind: 'reel', text: r.description ?? '', image: r.picture ?? null, video: r.source ?? null, video_id: r.id,
        type: 'REELS', link: r.permalink_url ? (String(r.permalink_url).startsWith('http') ? r.permalink_url : `https://www.facebook.com${r.permalink_url}`) : '',
        created_time: r.created_time ?? r.updated_time, likes: num(r.likes?.summary?.total_count), comments: num(r.comments?.summary?.total_count), shares: null,
        can_edit: false, can_delete: true, length: r.length ? num(r.length) : undefined, children: [],
      })),
      ...stories.filter((s) => !s.status || String(s.status).toUpperCase() === 'PUBLISHED').map((s): SocialItem => ({
        id: String(s.post_id ?? s.media_id), platform: 'facebook', kind: 'story', text: '', image: null, video: null,
        type: String(s.media_type ?? 'STORY').toUpperCase(), link: s.url ?? '',
        created_time: /^\d+$/.test(String(s.creation_time)) ? new Date(Number(s.creation_time) * 1000).toISOString() : s.creation_time,
        likes: 0, comments: 0, shares: null, can_edit: false, can_delete: false, children: [],
      })),
    ].filter((item) => want(item.kind));
    if (kind === 'all' && !feed.length && !reels.length && !stories.length && warnings.length) {
      // nothing could be read at all: show Meta's reason like before
      throw new BadRequestException(`Meta: ${warnings[0]}`);
    }
    return { posts: newestFirst(items), warnings };
  }

  /** Photo or video for a post / reel / story: stored by us, Meta downloads it from a public signed link. */
  async uploadMedia(user: AuthenticatedUser, file?: { buffer?: Buffer; path?: string; size?: number; mimetype: string; originalname: string }) {
    const removeTemp = () => { if (file?.path) try { unlinkSync(file.path); } catch { /* gone */ } };
    let companyId: number;
    try {
      companyId = await this.adminCompany(user);
    } catch (error) {
      removeTemp();
      throw error;
    }
    const size = file?.size ?? file?.buffer?.length ?? 0;
    if (!file || !size) { removeTemp(); throw new BadRequestException('Choose a photo or a video.'); }
    const mime = String(file.mimetype ?? '').toLowerCase();
    const isVideo = /^video\/(mp4|quicktime|x-m4v)$/.test(mime);
    if (!isVideo && !/^image\/(jpeg|png)$/.test(mime)) {
      removeTemp();
      throw new BadRequestException('Use a JPG or PNG photo, or an MP4 / MOV video (Meta accepts only these).');
    }
    if (!isVideo && size > 8 * 1024 * 1024) { removeTemp(); throw new BadRequestException('The photo is larger than 8 MB.'); }
    if (isVideo && size > videoMaxBytes()) { removeTemp(); throw new BadRequestException(`The video is larger than ${Math.round(videoMaxBytes() / 1048576)} MB.`); }
    const key = file.path
      ? saveChatMediaFile(companyId, file.path, mime, file.originalname || (isVideo ? 'video.mp4' : 'photo.jpg'))
      : saveChatMedia(companyId, file.buffer as Buffer, mime, file.originalname || 'photo.jpg');
    // scheduled posts are published up to weeks later – the link must still work then
    const url = publicChatMediaUrl(key, 45 * 24 * 3600);
    if (!url) throw new BadRequestException('PUBLIC_API_BASE_URL is not set on the server – Meta cannot download the file.');
    return { url, kind: isVideo ? 'video' : 'image', size };
  }

  async createPost(user: AuthenticatedUser, dto: PostInput) {
    const companyId = await this.adminCompany(user);
    const platforms = [...new Set((dto.platforms ?? []).filter((p) => p === 'facebook' || p === 'instagram'))] as Platform[];
    if (!platforms.length) throw new BadRequestException('Choose Facebook and / or Instagram.');
    const format = postFormat(dto.format);
    const media = (dto.media_urls ?? []).filter((u) => /^https:\/\//.test(u)).slice(0, 10);
    const link = format === 'post' ? dto.link ?? null : null;
    const message = format === 'story' ? '' : dto.message ?? '';
    if (!message.trim() && !media.length && !link) throw new BadRequestException('Write something or add a photo.');
    if (dto.draft) {
      const when = dto.scheduled_at ? new Date(dto.scheduled_at) : null;
      const [row] = await this.dataSource.query(`
        INSERT INTO social_post_schedule (company_id, platforms, message, link, media_urls, scheduled_at, created_by, status, format)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, 'draft', $8) RETURNING *`,
        [companyId, platforms, message, link, JSON.stringify(media), when && !Number.isNaN(when.getTime()) ? when : null, user.id, format]);
      return { draft: row };
    }
    checkMedia(format, platforms, media);
    const page = await this.page(companyId);
    if (platforms.includes('instagram') && !page.instagram_business_account_id) throw new BadRequestException('Instagram is not linked to this Facebook Page.');
    if (dto.scheduled_at) {
      const when = new Date(dto.scheduled_at);
      if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() + 60_000) throw new BadRequestException('Choose a time at least 1 minute from now.');
      const [row] = await this.dataSource.query(`
        INSERT INTO social_post_schedule (company_id, platforms, message, link, media_urls, scheduled_at, created_by, format)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8) RETURNING *`,
        [companyId, platforms, message, link, JSON.stringify(media), when, user.id, format]);
      return { scheduled: row };
    }
    if (needsBackground(format, media)) return { queued: await this.queueNow(companyId, user.id, platforms, message, link, media, format) };
    return { published: await this.publish(companyId, platforms, message, link, media, format) };
  }

  /**
   * Videos take Meta minutes to process – longer than a web request may last. They are published by the
   * server in the background (the same queue as scheduled posts, starting now) and the owner gets a notification.
   */
  private async queueNow(companyId: number, userId: number | null, platforms: Platform[], message: string, link: string | null, media: string[], format: PostFormat, existingId?: number) {
    const [row] = existingId
      ? await this.dataSource.query(`
          UPDATE social_post_schedule SET platforms = $2, message = $3, link = $4, media_urls = $5::jsonb, format = $6, scheduled_at = NOW(), status = 'scheduled', background = TRUE, error = NULL, updated_at = NOW()
           WHERE id = $1 RETURNING *`, [existingId, platforms, message, link, JSON.stringify(media), format]).then((r) => (Array.isArray(r[0]) ? r[0] : r))
      : await this.dataSource.query(`
          INSERT INTO social_post_schedule (company_id, platforms, message, link, media_urls, scheduled_at, created_by, format, background)
          VALUES ($1, $2, $3, $4, $5::jsonb, NOW(), $6, $7, TRUE) RETURNING *`, [companyId, platforms, message, link, JSON.stringify(media), userId, format]);
    setTimeout(() => void this.publishDue(), 50);
    return row;
  }

  private async publish(companyId: number, platforms: Platform[], message: string, link: string | null, media: string[], format: PostFormat = 'post') {
    const page = await this.page(companyId);
    const results: Record<string, { id?: string; error?: string }> = {};
    const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
    const token = page.page_access_token;
    const video = media.find(isVideoUrl) ?? null;
    // Facebook and Instagram run at the same time: one after the other was slow enough to time out,
    // and a problem on one platform must never stop the other.
    const facebook = async () => {
      try {
        if (format === 'reel') return await this.facebookUpload(page, 'video_reels', video as string, { video_state: 'PUBLISHED', description: message });
        if (format === 'story') {
          if (video) return await this.facebookUpload(page, 'video_stories', video, {});
          const photo = await graphRequest<{ id: string }>('POST', `/${page.page_id}/photos`, token, { url: media[0], published: false });
          return await graphRequest<{ post_id?: string; id?: string }>('POST', `/${page.page_id}/photo_stories`, token, { photo_id: photo.id }).then((r) => ({ id: r.post_id ?? r.id ?? photo.id }));
        }
        if (video) return await graphRequest<{ id: string }>('POST', `/${page.page_id}/videos`, token, { file_url: video, description: message });
        if (media.length === 1) {
          return await graphRequest<{ id: string; post_id?: string }>('POST', `/${page.page_id}/photos`, token, { url: media[0], caption: message })
            .then((r) => ({ id: r.post_id ?? r.id }));
        }
        if (media.length > 1) {
          const ids = await Promise.all(media.map((url) => graphRequest<{ id: string }>('POST', `/${page.page_id}/photos`, token, { url, published: false }).then((r) => r.id)));
          return await graphRequest<{ id: string }>('POST', `/${page.page_id}/feed`, token, { message, attached_media: ids.map((id) => ({ media_fbid: id })) });
        }
        return await graphRequest<{ id: string }>('POST', `/${page.page_id}/feed`, token, { message, ...(link ? { link } : {}) });
      } catch (error) {
        return { error: errorText(error) };
      }
    };
    const instagram = async () => {
      const ig = page.instagram_business_account_id as string;
      const caption = link ? `${message}\n${link}` : message;
      try {
        let creation: string;
        if (format === 'story') {
          creation = (await graphRequest<{ id: string }>('POST', `/${ig}/media`, token, video ? { media_type: 'STORIES', video_url: video } : { media_type: 'STORIES', image_url: media[0] })).id;
        } else if (video) {
          // Instagram publishes every single feed video as a reel; share_to_feed keeps it on the profile grid too
          creation = (await graphRequest<{ id: string }>('POST', `/${ig}/media`, token, { media_type: 'REELS', video_url: video, caption, share_to_feed: true })).id;
        } else if (media.length === 1) {
          creation = (await graphRequest<{ id: string }>('POST', `/${ig}/media`, token, { image_url: media[0], caption })).id;
        } else {
          const children = await Promise.all(media.map((url) => graphRequest<{ id: string }>('POST', `/${ig}/media`, token, { image_url: url, is_carousel_item: true }).then((r) => r.id)));
          for (const child of children) await this.waitForInstagramMedia(child, token);
          creation = (await graphRequest<{ id: string }>('POST', `/${ig}/media`, token, { media_type: 'CAROUSEL', children: children.join(','), caption })).id;
        }
        // Instagram downloads and processes the file first; publishing before it is FINISHED fails ("Media ID is not available")
        if (video) await this.waitForInstagramVideo(creation, token);
        else await this.waitForInstagramMedia(creation, token);
        let lastError: unknown;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          try {
            return await graphRequest<{ id: string }>('POST', `/${ig}/media_publish`, token, { creation_id: creation });
          } catch (error) {
            lastError = error;
            if (!/not available|not ready|9007|2207027/i.test(errorText(error))) break;
            await new Promise((r) => setTimeout(r, 3000));
          }
        }
        throw lastError;
      } catch (error) {
        return { error: errorText(error) };
      }
    };
    const [fb, ig] = await Promise.all([
      platforms.includes('facebook') ? facebook() : Promise.resolve(null),
      platforms.includes('instagram') ? instagram() : Promise.resolve(null),
    ]);
    if (fb) results.facebook = fb;
    if (ig) results.instagram = ig;
    const failed = Object.entries(results).filter(([, r]) => r.error);
    if (failed.length === platforms.length) {
      throw new BadRequestException(`Meta: ${failed.map(([p, r]) => `${p}: ${r.error}`).join(' | ')}`);
    }
    return results;
  }

  /**
   * Facebook reels and video stories: start an upload, let Meta fetch the file from our public link
   * (rupload with a file_url header – no bytes go through this server), then finish.
   */
  private async facebookUpload(page: Page, edge: 'video_reels' | 'video_stories', videoUrl: string, finish: Record<string, unknown>) {
    const start = await graphRequest<{ video_id: string; upload_url?: string }>('POST', `/${page.page_id}/${edge}`, page.page_access_token, { upload_phase: 'start' });
    const uploadUrl = start.upload_url || `${ruploadBase()}/video-upload/${graphVersion()}/${start.video_id}`;
    const upload = await fetch(uploadUrl, {
      method: 'POST',
      headers: { Authorization: `OAuth ${page.page_access_token}`, file_url: videoUrl },
      signal: AbortSignal.timeout(120_000),
    });
    const uploaded = (await upload.json().catch(() => ({}))) as { success?: boolean; error?: { message?: string } };
    if (!upload.ok || uploaded.error || uploaded.success === false) throw new GraphError(uploaded.error?.message || `Meta could not fetch the video (${upload.status}).`);
    const done = await graphRequest<{ success?: boolean; post_id?: string; id?: string }>('POST', `/${page.page_id}/${edge}`, page.page_access_token,
      { upload_phase: 'finish', video_id: start.video_id, ...finish });
    if (done.success === false) throw new GraphError('Meta did not accept the video.');
    return { id: done.post_id ?? done.id ?? start.video_id };
  }

  /** Waits until Instagram has processed an uploaded photo (status_code FINISHED), up to ~40 s (Apache and Cloudflare cut requests at 60–100 s). */
  private async waitForInstagramMedia(containerId: string, token: string) {
    const deadline = Date.now() + Number(process.env.IG_MEDIA_WAIT_MS ?? 40_000);
    for (;;) {
      const status = await graphRequest<{ status_code?: string; status?: string }>('GET', `/${containerId}`, token, { fields: 'status_code,status' }).catch(() => null);
      const code = status?.status_code ?? 'FINISHED';
      if (code === 'FINISHED' || code === 'PUBLISHED') return;
      if (code === 'ERROR' || code === 'EXPIRED') throw new Error(`Instagram could not use the photo (${status?.status ?? code}). Use a JPG/PNG photo under 8 MB, 4:5 to 1.91:1.`);
      if (Date.now() > deadline) return;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  /** Videos (reels, stories, feed videos) take minutes: runs in the background queue, up to IG_VIDEO_WAIT_MS (10 min). */
  private async waitForInstagramVideo(containerId: string, token: string) {
    const deadline = Date.now() + Number(process.env.IG_VIDEO_WAIT_MS ?? 600_000);
    const pause = Number(process.env.IG_VIDEO_POLL_MS ?? 5000);
    for (;;) {
      const status = await graphRequest<{ status_code?: string; status?: string }>('GET', `/${containerId}`, token, { fields: 'status_code,status' }).catch(() => null);
      const code = status?.status_code ?? 'IN_PROGRESS';
      if (code === 'FINISHED' || code === 'PUBLISHED') return;
      if (code === 'ERROR' || code === 'EXPIRED') {
        throw new Error(`Instagram could not use the video (${status?.status ?? code}). Use an MP4 or MOV (H.264), 3 s to 15 min, 9:16 for reels and stories.`);
      }
      if (Date.now() > deadline) throw new Error('Instagram is still processing the video – try again in a few minutes.');
      await new Promise((r) => setTimeout(r, pause));
    }
  }

  async editPost(user: AuthenticatedUser, postId: string, message: string) {
    const companyId = await this.adminCompany(user);
    const page = await this.page(companyId);
    if (!postId.startsWith(`${page.page_id}_`)) throw new BadRequestException('Only Facebook posts of your Page can be edited (Instagram does not allow editing through the API).');
    try {
      await graphRequest('POST', `/${postId}`, page.page_access_token, { message });
    } catch (error) {
      this.graphError(error);
    }
    return { id: postId, message };
  }

  async deletePost(user: AuthenticatedUser, postId: string) {
    const companyId = await this.adminCompany(user);
    const page = await this.page(companyId);
    if (postId.startsWith(`${page.page_id}_`)) {
      try {
        await graphRequest('DELETE', `/${postId}`, page.page_access_token);
      } catch (error) {
        this.graphError(error);
      }
      return { id: postId, deleted: true };
    }
    // Instagram: only media of the connected account
    const ig = page.instagram_business_account_id;
    if (!ig || !/^\d+$/.test(postId)) throw new BadRequestException('This post does not belong to your Page or Instagram account.');
    const media = await graphRequest<{ id: string; permalink?: string; owner?: { id: string } }>('GET', `/${postId}`, page.page_access_token, { fields: 'id,permalink,owner' })
      .catch(() => null);
    if (!media || (media.owner?.id && media.owner.id !== ig)) throw new BadRequestException('This post does not belong to your Instagram account.');
    try {
      await graphRequest('DELETE', `/${postId}`, page.page_access_token);
      return { id: postId, deleted: true };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.logger.warn(`instagram delete ${postId}: ${why}`);
      // Meta does not let apps delete Instagram posts for every account – send the owner to the post instead
      throw new BadRequestException(`Instagram did not allow deleting this post from Agent Metra. Open it on Instagram and delete it there${media.permalink ? `: ${media.permalink}` : '.'}`);
    }
  }

  async schedules(user: AuthenticatedUser) {
    const companyId = await this.adminCompany(user);
    return this.dataSource.query(`
      SELECT * FROM social_post_schedule WHERE company_id = $1 AND status <> 'cancelled'
       ORDER BY (status = 'draft') DESC, COALESCE(scheduled_at, created_at) DESC LIMIT 300`, [companyId]);
  }

  /** A scheduled post is cancelled; a draft (or a failed post) is removed. */
  async cancelSchedule(user: AuthenticatedUser, id: number) {
    const companyId = await this.adminCompany(user);
    await this.dataSource.query(`DELETE FROM social_post_schedule WHERE id = $1 AND company_id = $2 AND status IN ('draft', 'failed')`, [id, companyId]);
    await this.dataSource.query(`UPDATE social_post_schedule SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND company_id = $2 AND status = 'scheduled'`, [id, companyId]);
    return this.schedules(user);
  }

  private async editable(companyId: number, id: number) {
    const [row] = await this.dataSource.query(`SELECT * FROM social_post_schedule WHERE id = $1 AND company_id = $2`, [id, companyId]);
    if (!row) throw new NotFoundException('Post not found.');
    if (!['draft', 'scheduled', 'failed'].includes(row.status)) throw new BadRequestException('This post is already published – edit it on the Page instead.');
    return row;
  }

  /** Change a draft or scheduled post. scheduled_at: a time = scheduled, null = back to draft. */
  async updateSchedule(user: AuthenticatedUser, id: number, dto: Partial<PostInput>) {
    const companyId = await this.adminCompany(user);
    const row = await this.editable(companyId, id);
    const platforms = dto.platforms ? [...new Set(dto.platforms.filter((p) => p === 'facebook' || p === 'instagram'))] : row.platforms;
    if (!platforms.length) throw new BadRequestException('Choose Facebook and / or Instagram.');
    const format = postFormat(dto.format ?? row.format);
    const media = dto.media_urls ? dto.media_urls.filter((u) => /^https:\/\//.test(u)).slice(0, 10) : row.media_urls ?? [];
    const message = format === 'story' ? '' : dto.message ?? row.message;
    const link = format !== 'post' ? null : dto.link !== undefined ? dto.link || null : row.link;
    if (!String(message).trim() && !media.length && !link) throw new BadRequestException('Write something or add a photo.');
    let status = row.status === 'failed' ? 'draft' : row.status;
    let when: Date | null = row.scheduled_at ? new Date(row.scheduled_at) : null;
    if (dto.scheduled_at !== undefined) {
      when = dto.scheduled_at ? new Date(dto.scheduled_at) : null;
      if (when && Number.isNaN(when.getTime())) throw new BadRequestException('Choose a valid time.');
      status = when && !dto.draft ? 'scheduled' : 'draft';
    } else if (dto.draft) status = 'draft';
    if (status === 'scheduled') {
      if (!when || when.getTime() < Date.now() + 60_000) throw new BadRequestException('Choose a time at least 1 minute from now.');
      checkMedia(format, platforms, media);
      const page = await this.page(companyId);
      if (platforms.includes('instagram') && !page.instagram_business_account_id) throw new BadRequestException('Instagram is not linked to this Facebook Page.');
    }
    const [updated] = await this.dataSource.query(`
      UPDATE social_post_schedule SET platforms = $2, message = $3, link = $4, media_urls = $5::jsonb, scheduled_at = $6, status = $7, format = $8, error = NULL, updated_at = NOW()
       WHERE id = $1 RETURNING *`, [id, platforms, message, link, JSON.stringify(media), when, status, format]).then((r) => (Array.isArray(r[0]) ? r[0] : r));
    return updated;
  }

  /** Publish a draft / scheduled post right now (videos: in the background, see queueNow). */
  async publishSchedule(user: AuthenticatedUser, id: number) {
    const companyId = await this.adminCompany(user);
    const row = await this.editable(companyId, id);
    const platforms = row.platforms as Platform[];
    const format = postFormat(row.format);
    const media: string[] = row.media_urls ?? [];
    checkMedia(format, platforms, media);
    if (needsBackground(format, media)) return { queued: await this.queueNow(companyId, user.id, platforms, row.message, row.link, media, format, id) };
    const results = await this.publish(companyId, platforms, row.message, row.link, media, format);
    const failed = Object.entries(results).filter(([, r]) => r.error);
    await this.dataSource.query(`UPDATE social_post_schedule SET status = 'published', scheduled_at = NOW(), results = $2::jsonb, error = $3, updated_at = NOW() WHERE id = $1`,
      [id, JSON.stringify(results), failed.length ? failed.map(([p, r]) => `${p}: ${r.error}`).join(' | ') : null]);
    return { published: results };
  }

  /* ───── Saved replies and hashtag sets ───── */

  async savedReplies(user: AuthenticatedUser) {
    const companyId = await this.adminCompany(user);
    return this.dataSource.query(`SELECT id, kind, title, text, created_at FROM social_saved_reply WHERE company_id = $1 ORDER BY kind, title`, [companyId]);
  }

  async saveReply(user: AuthenticatedUser, dto: { kind: string; title: string; text: string }) {
    const companyId = await this.adminCompany(user);
    const [count] = await this.dataSource.query(`SELECT COUNT(*)::int AS n FROM social_saved_reply WHERE company_id = $1`, [companyId]);
    if (Number(count?.n) >= 200) throw new BadRequestException('Up to 200 saved replies – delete some first.');
    const [row] = await this.dataSource.query(`
      INSERT INTO social_saved_reply (company_id, kind, title, text, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, kind, title, text, created_at`,
      [companyId, dto.kind, dto.title.trim(), dto.text.trim(), user.id]);
    return row;
  }

  async deleteReply(user: AuthenticatedUser, id: number) {
    const companyId = await this.adminCompany(user);
    await this.dataSource.query(`DELETE FROM social_saved_reply WHERE id = $1 AND company_id = $2`, [id, companyId]);
    return { id, deleted: true };
  }

  /** Every minute: publish scheduled posts that are due. */
  async publishDue() {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.dataSource.query(`
        UPDATE social_post_schedule SET status = 'publishing'
         WHERE id IN (SELECT id FROM social_post_schedule WHERE status = 'scheduled' AND scheduled_at <= NOW() ORDER BY scheduled_at LIMIT 10)
        RETURNING *`);
      const rows = Array.isArray(due[0]) ? due[0] : due;
      for (const row of rows) {
        try {
          const format = postFormat(row.format);
          const results = await this.publish(Number(row.company_id), row.platforms, row.message, row.link, row.media_urls ?? [], format);
          const partial = Object.values(results).some((r) => r.error);
          const problems = partial ? Object.entries(results).filter(([, r]) => r.error).map(([p, r]) => `${p}: ${r.error}`).join(' | ') : null;
          await this.dataSource.query(`UPDATE social_post_schedule SET status = $2, results = $3::jsonb, error = $4 WHERE id = $1`,
            [row.id, 'published', JSON.stringify(results), problems]);
          if (row.background) {
            // "Post now" with a video: tell the owner it is live (they left the page long ago)
            const what = format === 'reel' ? 'reel' : format === 'story' ? 'story' : 'video post';
            await this.dataSource.query(`INSERT INTO bot_notification (company_id, kind, priority, title, message) VALUES ($1, 'social', $2, $3, $4)`,
              [row.company_id, partial ? 'HIGH' : 'MEDIUM', partial ? `Your ${what} is partly published` : `Your ${what} is live`,
                (partial ? problems ?? '' : `Published on ${(row.platforms as string[]).map((p) => (p === 'facebook' ? 'Facebook' : 'Instagram')).join(' and ')}.`).slice(0, 400)]).catch(() => undefined);
          }
        } catch (error) {
          await this.dataSource.query(`UPDATE social_post_schedule SET status = 'failed', error = $2 WHERE id = $1`, [row.id, error instanceof Error ? error.message : String(error)]);
          await this.dataSource.query(`INSERT INTO bot_notification (company_id, kind, priority, title, message) VALUES ($1, 'social', 'HIGH', $2, $3)`,
            [row.company_id, row.background ? 'Video post failed' : 'Scheduled post failed', (error instanceof Error ? error.message : String(error)).slice(0, 400)]).catch(() => undefined);
        }
      }
    } catch (error) {
      this.logger.warn(`scheduled posts: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  /* ───────────────────────── one post: reach and results ───────────────────────── */

  /**
   * Results of one post, video, reel or story (Facebook: read_insights · Instagram: instagram_manage_insights –
   * both already part of the Page connection). Every metric is asked for on its own: Meta retires and renames
   * metrics, and a metric that does not exist for this kind of post must not hide the others.
   */
  async postInsights(user: AuthenticatedUser, postId: string, platform: string, kindRaw?: string) {
    const companyId = await this.adminCompany(user);
    const page = await this.page(companyId);
    const token = page.page_access_token;
    const kind: PostKind = ['post', 'video', 'reel', 'story'].includes(String(kindRaw)) ? (kindRaw as PostKind) : 'post';
    if (!/^[0-9_]+$/.test(postId)) throw new BadRequestException('Unknown post.');
    const values: Record<string, number> = {};
    let reactions: Record<string, number> | null = null;
    let retention: Array<{ second: number; value: number }> | null = null;

    /** value of one metric (lifetime); null when Meta has no such metric for this item */
    const metric = async (id: string, edge: 'insights' | 'video_insights', name: string, extra: Record<string, string> = {}) => {
      try {
        const r = await graphRequest<{ data: Array<{ name: string; values?: Array<{ value: unknown }>; total_value?: { value?: unknown } }> }>(
          'GET', `/${id}/${edge}`, token, { metric: name, ...(edge === 'insights' && platform === 'facebook' ? { period: 'lifetime' } : {}), ...extra });
        const row = r.data?.[0];
        return row ? row.total_value?.value ?? row.values?.[0]?.value ?? null : null;
      } catch {
        return null;
      }
    };
    const collect = async (id: string, edge: 'insights' | 'video_insights', names: string[]) => {
      const results = await Promise.all(names.map(async (name) => [name, await metric(id, edge, name)] as const));
      for (const [name, value] of results) {
        if (value === null || value === undefined) continue;
        if (typeof value === 'number' || /^-?\d+(\.\d+)?$/.test(String(value))) values[name] = num(value);
        else if (name.includes('reactions') && typeof value === 'object') reactions = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, num(v)]));
        else if (name.includes('retention') && typeof value === 'object') {
          retention = Object.entries(value as Record<string, unknown>).map(([k, v]) => ({ second: num(k), value: Math.round(num(v) * 1000) / 10 })).sort((a, b) => a.second - b.second);
        }
      }
    };

    let likes = 0; let comments = 0; let shares: number | null = null; let saved: number | null = null;
    try {
      if (platform === 'instagram') {
        const ig = page.instagram_business_account_id;
        if (!ig) throw new BadRequestException('Instagram is not linked to this Facebook Page.');
        const media = await graphRequest<{ id: string; owner?: { id: string }; like_count?: number; comments_count?: number; media_product_type?: string }>(
          'GET', `/${postId}`, token, { fields: 'id,owner,like_count,comments_count,media_product_type' }).catch(() => null);
        if (media?.owner?.id && media.owner.id !== ig) throw new BadRequestException('This post does not belong to your Instagram account.');
        likes = num(media?.like_count); comments = num(media?.comments_count);
        const names = kind === 'story'
          ? ['reach', 'views', 'replies', 'shares', 'total_interactions', 'follows', 'profile_visits', 'profile_activity']
          : ['reach', 'views', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'profile_visits', 'follows',
            ...(kind === 'reel' || media?.media_product_type === 'REELS' ? ['ig_reels_avg_watch_time', 'ig_reels_video_view_total_time'] : [])];
        await collect(postId, 'insights', names);
        if (values.likes !== undefined) likes = values.likes;
        if (values.comments !== undefined) comments = values.comments;
        shares = values.shares ?? null; saved = values.saved ?? null;
      } else {
        const isVideoObject = !postId.includes('_');
        if (!isVideoObject && !postId.startsWith(`${page.page_id}_`)) throw new BadRequestException('This post does not belong to your Page.');
        if (isVideoObject) {
          const video = await graphRequest<Record<string, any>>('GET', `/${postId}`, token, { fields: 'id,from,length,likes.summary(true).limit(0),comments.summary(true).limit(0)' })
            .catch(() => graphRequest<Record<string, any>>('GET', `/${postId}`, token, { fields: 'id,from' }).catch(() => null));
          if (video?.from?.id && String(video.from.id) !== String(page.page_id)) throw new BadRequestException('This video does not belong to your Page.');
          likes = num(video?.likes?.summary?.total_count); comments = num(video?.comments?.summary?.total_count);
          await collect(postId, 'video_insights', [
            'total_video_views', 'total_video_views_unique', 'total_video_impressions_unique', 'total_video_impressions',
            'total_video_avg_time_watched', 'total_video_complete_views', 'total_video_complete_views_unique', 'total_video_view_total_time',
            'blue_reels_play_count', 'fb_reels_total_plays', 'fb_reels_replay_count', 'post_impressions_unique', 'post_video_avg_time_watched',
            'post_video_views', 'post_video_followers', 'post_video_likes_by_reaction_type', 'post_video_retention_graph', 'post_video_social_actions',
          ]);
          if (values.post_video_social_actions !== undefined) shares = null;
        } else {
          const post = await graphRequest<Record<string, any>>('GET', `/${postId}`, token, { fields: 'id,shares,comments.summary(true).limit(0),reactions.summary(true).limit(0)' }).catch(() => null);
          likes = num(post?.reactions?.summary?.total_count); comments = num(post?.comments?.summary?.total_count); shares = num(post?.shares?.count);
          await collect(postId, 'insights', [
            'post_impressions_unique', 'post_impressions', 'post_impressions_organic_unique', 'post_impressions_paid_unique', 'post_impressions_viral_unique',
            'post_clicks', 'post_reactions_by_type_total', 'post_media_view', 'post_total_media_view_unique',
            ...(kind === 'video' ? ['post_video_views', 'post_video_views_unique', 'post_video_avg_time_watched', 'post_video_complete_views_organic', 'post_video_retention_graph'] : []),
          ]);
        }
      }
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.graphError(error);
    }

    // one shared shape for every platform and kind (missing = Meta has no such number for this item)
    const pick = (...names: string[]) => { for (const n of names) if (values[n] !== undefined) return values[n]; return null; };
    const reach = pick('reach', 'post_impressions_unique', 'total_video_impressions_unique', 'post_total_media_view_unique');
    const views = pick('views', 'fb_reels_total_plays', 'blue_reels_play_count', 'total_video_views', 'post_video_views', 'post_media_view', 'post_impressions', 'total_video_impressions');
    const avgWatchMs = pick('ig_reels_avg_watch_time', 'total_video_avg_time_watched', 'post_video_avg_time_watched');
    const interactions = values.total_interactions ?? likes + comments + (shares ?? 0) + (saved ?? 0);
    const engagementRate = reach ? Math.round((interactions / reach) * 1000) / 10 : null;
    const metrics = [
      { key: 'reach', label: 'Accounts reached', value: reach, hint: 'Different people who saw it' },
      { key: 'views', label: kind === 'reel' || kind === 'video' ? 'Plays / views' : 'Views', value: views, hint: 'Times it was shown or played' },
      { key: 'likes', label: platform === 'facebook' ? 'Reactions' : 'Likes', value: likes },
      { key: 'comments', label: 'Comments', value: comments },
      { key: 'shares', label: 'Shares', value: shares },
      { key: 'saved', label: 'Saves', value: saved },
      { key: 'clicks', label: 'Clicks', value: pick('post_clicks'), hint: 'Clicks on the post, photos and links' },
      { key: 'replies', label: 'Replies', value: pick('replies') },
      { key: 'profile_visits', label: 'Profile visits', value: pick('profile_visits'), hint: 'Opened your profile from this post' },
      { key: 'follows', label: 'New followers', value: pick('follows', 'post_video_followers') },
      { key: 'avg_watch', label: 'Average watch time', value: avgWatchMs === null ? null : Math.round(avgWatchMs / 100) / 10, unit: 's' },
      { key: 'complete_views', label: 'Watched to the end', value: pick('total_video_complete_views', 'post_video_complete_views_organic') },
      { key: 'replays', label: 'Replays', value: pick('fb_reels_replay_count') },
      { key: 'organic_reach', label: 'Organic reach', value: pick('post_impressions_organic_unique'), hint: 'Reached without ads' },
      { key: 'paid_reach', label: 'Paid reach', value: pick('post_impressions_paid_unique'), hint: 'Reached through ads' },
      { key: 'viral_reach', label: 'Reached through shares', value: pick('post_impressions_viral_unique') },
    ].filter((m) => m.value !== null && m.value !== undefined);

    return {
      id: postId, platform, kind, reach, views, interactions, engagement_rate: engagementRate,
      metrics, reactions, retention,
      available: Object.keys(values).length > 0,
      note: Object.keys(values).length ? null
        : kind === 'story' ? 'Meta shares story results only while the story is live (24 h) and for stories with enough viewers.'
          : 'Meta has no reach numbers for this item yet (they appear a few hours after posting). Likes and comments are shown.',
      fetched_at: new Date().toISOString(),
    };
  }

  /* ───────────────────────── analytics ───────────────────────── */

  /** Asks Meta for each metric on its own: Meta retires metrics now and then, one missing metric must not break the page. */
  private async series(id: string, token: string, metrics: string[], since: Date, until: Date, extra: Record<string, string> = {}) {
    const out: Record<string, Array<{ date: string; value: number }>> = {};
    for (const metric of metrics) {
      try {
        const r = await graphRequest<{ data: Array<{ name: string; values?: Array<{ value: unknown; end_time: string }> }> }>('GET', `/${id}/insights`, token, {
          metric, period: 'day', since: String(Math.floor(since.getTime() / 1000)), until: String(Math.floor(until.getTime() / 1000)), ...extra,
        });
        const values = r.data?.[0]?.values ?? [];
        if (values.length) out[metric] = values.map((v) => ({ date: v.end_time.slice(0, 10), value: typeof v.value === 'number' ? v.value : num(v.value) }));
      } catch {
        // metric not available for this Page / account – skipped
      }
    }
    return out;
  }

  async insights(user: AuthenticatedUser, daysRaw?: number) {
    const companyId = await this.adminCompany(user);
    const page = await this.page(companyId);
    const days = [7, 28, 90].includes(Number(daysRaw)) ? Number(daysRaw) : 28;
    const until = new Date();
    const since = new Date(Date.now() - days * 86_400_000);
    // Meta returns at most ~90 days per request for page insights
    const facebook = await this.series(page.page_id, page.page_access_token,
      ['page_impressions_unique', 'page_impressions', 'page_post_engagements', 'page_views_total', 'page_daily_follows_unique', 'page_fan_adds_unique'], since, until);
    const instagram = page.instagram_business_account_id
      ? await this.series(page.instagram_business_account_id, page.page_access_token, ['reach', 'follower_count'], since > new Date(Date.now() - 29 * 86_400_000) ? since : new Date(Date.now() - 29 * 86_400_000), until)
      : {};
    const totals = async (metrics: string[]) => {
      if (!page.instagram_business_account_id) return {};
      const out: Record<string, number> = {};
      for (const metric of metrics) {
        try {
          const r = await graphRequest<{ data: Array<{ total_value?: { value?: number }; values?: Array<{ value: number }> }> }>(
            'GET', `/${page.instagram_business_account_id}/insights`, page.page_access_token,
            { metric, period: 'day', metric_type: 'total_value', since: String(Math.floor(since.getTime() / 1000)), until: String(Math.floor(until.getTime() / 1000)) });
          out[metric] = num(r.data?.[0]?.total_value?.value ?? r.data?.[0]?.values?.reduce((s, v) => s + num(v.value), 0));
        } catch {
          // not available
        }
      }
      return out;
    };
    const instagramTotals = await totals(['reach', 'profile_views', 'accounts_engaged', 'total_interactions', 'website_clicks']);
    const sum = (rows?: Array<{ value: number }>) => (rows ?? []).reduce((s, r) => s + num(r.value), 0);

    // per post + best time to post (from the last 50 posts of both platforms)
    const fbPosts = await this.posts(user, 'facebook').catch(() => ({ posts: [] as Array<Record<string, any>> }));
    const igPosts = page.instagram_business_account_id ? await this.posts(user, 'instagram').catch(() => ({ posts: [] as Array<Record<string, any>> })) : { posts: [] as Array<Record<string, any>> };
    const allPosts = [...(fbPosts?.posts ?? []), ...(igPosts?.posts ?? [])] as Array<Record<string, any>>;
    const engagement = (p: Record<string, any>) => num(p.likes) + num(p.comments) * 2 + num(p.shares) * 3;
    const slots = new Map<string, { total: number; posts: number }>();
    for (const p of allPosts) {
      const d = new Date(p.created_time);
      if (Number.isNaN(d.getTime())) continue;
      // Sri Lanka time (UTC+5:30)
      const local = new Date(d.getTime() + 330 * 60_000);
      const key = `${local.getUTCDay()}-${local.getUTCHours()}`;
      const slot = slots.get(key) ?? { total: 0, posts: 0 };
      slot.total += engagement(p);
      slot.posts += 1;
      slots.set(key, slot);
    }
    const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const bestTimes = [...slots.entries()]
      .map(([key, s]) => ({ day: weekdays[Number(key.split('-')[0])], hour: Number(key.split('-')[1]), average_engagement: Math.round((s.total / s.posts) * 10) / 10, posts: s.posts }))
      .sort((a, b) => b.average_engagement - a.average_engagement).slice(0, 5);

    const [comments] = await this.dataSource.query(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status = 'replied')::int AS replied,
             COUNT(*) FILTER (WHERE replied_by_ai)::int AS replied_by_ai,
             COUNT(*) FILTER (WHERE private_replied_at IS NOT NULL)::int AS private_replies,
             COUNT(*) FILTER (WHERE status = 'open')::int AS open,
             COALESCE(ROUND(AVG(EXTRACT(EPOCH FROM (replied_at - created_time)) / 60) FILTER (WHERE replied_at IS NOT NULL)), 0)::int AS avg_response_minutes
        FROM social_comment WHERE company_id = $1 AND created_time > NOW() - make_interval(days => $2::int)`, [companyId, days]);
    const [chats] = await this.dataSource.query(`
      SELECT COUNT(DISTINCT cu.id)::int AS chats
        FROM social_comment sc JOIN bot_channel_user cu ON cu.company_id = sc.company_id AND cu.external_user_id = sc.author_id
       WHERE sc.company_id = $1 AND sc.private_replied_at IS NOT NULL AND sc.created_time > NOW() - make_interval(days => $2::int)`, [companyId, days]).catch(() => [{ chats: 0 }]);

    return {
      days,
      facebook: {
        series: facebook,
        totals: {
          reach: sum(facebook.page_impressions_unique), impressions: sum(facebook.page_impressions), engagement: sum(facebook.page_post_engagements),
          page_views: sum(facebook.page_views_total), new_followers: sum(facebook.page_daily_follows_unique ?? facebook.page_fan_adds_unique),
        },
        available: Object.keys(facebook),
      },
      instagram: { series: instagram, totals: instagramTotals, linked: Boolean(page.instagram_business_account_id) },
      top_posts: [...allPosts].sort((a, b) => engagement(b) - engagement(a)).slice(0, 5),
      best_times: bestTimes,
      comments: { ...comments, chats_from_comments: num(chats?.chats) },
    };
  }
}
