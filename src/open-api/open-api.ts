/**
 * Shop API – the shop's own system (POS, website, ERP) talks to Agent Metra.
 *
 *  IN  (the shop calls us, header "Authorization: Bearer am_live_…" or "X-API-Key: am_live_…"):
 *    POST   /open/products                       add / update products by SKU (max 500 a call)
 *                                                 count_stock: false = do not count stock, "available" alone decides (the shop keeps the stock)
 *    GET    /open/products?sku=&search=&since=&page=&limit=   products with price, availability and stock
 *    PATCH  /open/products/:sku/availability     { available, variant_value? }  (a variant SKU works too)
 *    PUT    /open/products/:sku/stock            { quantity, mode?: set|add, variant_value?, note? }  stock count
 *    POST   /open/stock                          { items: [{ sku, quantity, mode?, variant_value? }] }  up to 500 a call
 *    DELETE /open/products/:sku                  remove a product
 *    GET    /open/orders?status=&since=&limit=   orders (newest first)      GET /open/orders/:id
 *    GET    /open/orders/number/:no              by the shop's order number (#12)
 *    PATCH  /open/orders/:id/status              { status, notify_customer? }  – same as the dashboard: history + the customer's message
 *    PATCH  /open/orders/number/:no/status       the same, by the shop's order number
 *    GET    /open/bookings?status=&since=        bookings                   PATCH /open/bookings/:id/status { status }
 *
 *  OUT (we call the shop – webhook): order.created, order.status_changed, order.updated (items / address / total edited),
 *    booking.created, booking.status_changed, booking.updated, ping. A shop that takes status_changed also gets updated.
 *    POST <url>  JSON { id, event, created_at, data }  header X-AgentMetra-Signature: t=<unix>,v1=<hex hmac_sha256(secret, "<t>.<body>")>
 *    A worker looks at orders / bookings every 20 s, so every change is sent whatever made it (bot, team, app, API).
 *    A failed call is tried again (1, 2, 4 … 60 min, 12 times). Test customers (999…) are never sent.
 *
 *  Settings (owner): GET /integrations/api, POST /integrations/api/keys, DELETE /integrations/api/keys/:id,
 *    PUT /integrations/api/webhook, POST /integrations/api/webhook/secret, POST /integrations/api/webhook/test
 *
 * The API acts as the company owner, so every rule of the dashboard applies (package limits, stock, booking times).
 */
import {
  BadRequestException, Body, CanActivate, Controller, createParamDecorator, Delete, ExecutionContext, ForbiddenException, Get, Injectable, Logger, Module,
  NotFoundException, OnModuleDestroy, OnModuleInit, Param, ParseIntPipe, Patch, Post, Put, Query, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUrl, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { createHash, createHmac, randomBytes } from 'crypto';
import { DataSource } from 'typeorm';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AdminOnly } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { AuthModule } from '../auth/auth.module';
import { BotAdminModule } from '../bot-admin/bot-admin.module';
import { BotAdminService } from '../bot-admin/bot-admin.service';
import { ProductsModule } from '../products/products.module';
import { ProductsService } from '../products/products.service';
import { SalesBotModule } from '../sales-bot/sales-bot.module';
import { SalesBotAdminService } from '../sales-bot/sales-bot-admin.service';
import { BOT_BOOKING_STATUSES } from '../sales-bot/entities/bot-booking.entity';
import { StockService } from '../reports/stock';

export const ORDER_STATUSES = ['Pending', 'Waiting', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'] as const;
export const WEBHOOK_EVENTS = ['order.created', 'order.status_changed', 'order.updated', 'booking.created', 'booking.status_changed', 'booking.updated'] as const;
const TEST_CUSTOMER = '999%';

/** The request object (the guard puts the API caller on it). */
export const CurrentRequest = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest());
const MAX_ATTEMPTS = 12;

/* ─────────────────────────── DTOs ─────────────────────────── */

class ApiVariantDto {
  @IsString() @MaxLength(60) name!: string;
  @IsString() @MaxLength(120) value!: string;
  @IsOptional() @IsNumber() @Min(0) price?: number;
  @IsOptional() @IsString() @MaxLength(80) sku?: string;
  @IsOptional() @IsBoolean() available?: boolean;
  @IsOptional() @IsNumber() @Min(0) weight?: number;
  @IsOptional() @IsString() @MaxLength(1000) image_url?: string;
  /** stock of this option (counting switches on by itself; 0 = Unavailable) */
  @IsOptional() @IsInt() @Min(0) @Max(1000000) quantity?: number;
}

class ApiProductDto {
  @IsOptional() @IsString() @MaxLength(80) sku?: string;
  @IsOptional() @IsString() @MaxLength(255) name?: string;
  @IsOptional() @IsString() @MaxLength(120) brand?: string;
  @IsOptional() @IsString() @MaxLength(120) category?: string;
  @IsOptional() @IsNumber() @Min(0) price?: number;
  @IsOptional() @IsString() @MaxLength(4000) description?: string;
  @IsOptional() @IsNumber() @Min(0) weight?: number;
  @IsOptional() @IsBoolean() available?: boolean;
  @IsOptional() @IsBoolean() show_to_bot?: boolean;
  @IsOptional() @IsString() @MaxLength(1000) selling_points?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) image_urls?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ApiVariantDto) variants?: ApiVariantDto[];
  /** stock of a product without options (counting switches on by itself; 0 = Unavailable) */
  @IsOptional() @IsInt() @Min(0) @Max(1000000) quantity?: number;
  /** false: stop counting stock for this product; "available" alone decides (orders no longer lower a count or switch it off) */
  @IsOptional() @IsBoolean() count_stock?: boolean;
}

export class ApiProductsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ApiProductDto) products!: ApiProductDto[];
}

export class ApiAvailabilityDto {
  @IsBoolean() available!: boolean;
  @IsOptional() @IsString() @MaxLength(120) variant_value?: string;
}

export class ApiOrderStatusDto {
  @IsIn(ORDER_STATUSES as unknown as string[]) status!: (typeof ORDER_STATUSES)[number];
  /** false = no status message to the customer (default true) */
  @IsOptional() @IsBoolean() notify_customer?: boolean;
}

export class ApiStockDto {
  @Type(() => Number) @IsInt() @Min(-1000000) @Max(1000000) quantity!: number;
  /** set (default) = the stock is now exactly this · add = received (+) or removed (-) */
  @IsOptional() @IsIn(['set', 'add']) mode?: 'set' | 'add';
  @IsOptional() @IsString() @MaxLength(120) variant_value?: string;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}

class ApiStockItemDto extends ApiStockDto {
  @IsString() @MaxLength(80) sku!: string;
}

export class ApiStockBulkDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ApiStockItemDto) items!: ApiStockItemDto[];
}

export class ApiProductsQueryDto {
  @IsOptional() @IsString() @MaxLength(80) sku?: string;
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  /** ISO date-time: only products changed after it */
  @IsOptional() @IsString() @MaxLength(40) since?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) limit?: number;
}

export class ApiBookingStatusDto {
  @IsIn(BOT_BOOKING_STATUSES) status!: (typeof BOT_BOOKING_STATUSES)[number];
}

export class ApiListQueryDto {
  @IsOptional() @IsString() @MaxLength(20) status?: string;
  /** ISO date-time: only rows changed after it */
  @IsOptional() @IsString() @MaxLength(40) since?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) limit?: number;
}

export class CreateApiKeyDto {
  @IsOptional() @IsString() @MaxLength(80) name?: string;
}

export class WebhookSettingsDto {
  @IsOptional() @IsUrl({ require_protocol: true, protocols: ['https', 'http'] }) @MaxLength(1000) url?: string;
  @IsOptional() @IsArray() @IsIn(WEBHOOK_EVENTS as unknown as string[], { each: true }) events?: string[];
  @IsOptional() @IsBoolean() enabled?: boolean;
}

/* ─────────────────────────── keys ─────────────────────────── */

const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

type ApiActor = { companyId: number; user: AuthenticatedUser; keyId: number };

@Injectable()
export class OpenApiKeysService {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  async ownerCompany(user: AuthenticatedUser) {
    const [company] = await this.db.query(`SELECT id, admin_user_id FROM companies WHERE id = $1`, [Number(user.company_id)]);
    if (!company || Number(company.admin_user_id) !== Number(user.id)) throw new ForbiddenException('Only the company owner can manage the API.');
    return Number(company.id);
  }

  async list(companyId: number) {
    return this.db.query(`SELECT id, name, prefix, created_at, last_used_at FROM company_api_key
                           WHERE company_id = $1 AND revoked_at IS NULL ORDER BY id DESC`, [companyId]);
  }

  /** The full key is shown ONCE – only its hash is kept. */
  async create(companyId: number, userId: number, name?: string) {
    const [{ count }] = await this.db.query(`SELECT count(*)::int AS count FROM company_api_key WHERE company_id = $1 AND revoked_at IS NULL`, [companyId]);
    if (count >= 10) throw new BadRequestException('A company can have up to 10 API keys – remove one first.');
    const key = `am_live_${randomBytes(24).toString('base64url')}`;
    const [row] = await this.db.query(
      `INSERT INTO company_api_key (company_id, user_id, name, prefix, key_hash) VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, prefix, created_at`, [companyId, userId, (name || 'API key').trim().slice(0, 80), key.slice(0, 14), hashKey(key)]);
    return { ...row, key };
  }

  async revoke(companyId: number, id: number) {
    const rows = await this.db.query(`UPDATE company_api_key SET revoked_at = NOW() WHERE company_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING id`, [companyId, id]);
    if (!rows.length) throw new NotFoundException('API key not found.');
    return { id };
  }

  /** The key → the company and its owner (the API acts as the owner). */
  async verify(key: string): Promise<ApiActor> {
    if (!/^am_live_[A-Za-z0-9_-]{20,}$/.test(key)) throw new UnauthorizedException('Invalid API key.');
    const [row] = await this.db.query(
      `SELECT k.id, k.company_id, c.admin_user_id, u.name, u.email
         FROM company_api_key k JOIN companies c ON c.id = k.company_id LEFT JOIN app_user u ON u.id = c.admin_user_id
        WHERE k.key_hash = $1 AND k.revoked_at IS NULL`, [hashKey(key)]);
    if (!row || !row.admin_user_id) throw new UnauthorizedException('Invalid API key.');
    void this.db.query(`UPDATE company_api_key SET last_used_at = NOW() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < NOW() - interval '1 minute')`, [row.id]).catch(() => undefined);
    return {
      companyId: Number(row.company_id), keyId: Number(row.id),
      user: { id: Number(row.admin_user_id), name: String(row.name ?? 'API'), email: String(row.email ?? ''), company_id: Number(row.company_id), role: 'admin', is_super_admin: false },
    };
  }
}

@Injectable()
export class OpenApiGuard implements CanActivate {
  constructor(private readonly keys: OpenApiKeysService) {}

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined>; openApi?: ApiActor }>();
    const auth = String(req.headers.authorization ?? '');
    const key = (auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : String(req.headers['x-api-key'] ?? '')).trim();
    if (!key) throw new UnauthorizedException('Send the API key: "Authorization: Bearer am_live_…" or "X-API-Key: am_live_…".');
    req.openApi = await this.keys.verify(key);
    return true;
  }
}

const actorOf = (req: { openApi?: ApiActor }) => {
  if (!req.openApi) throw new UnauthorizedException();
  return req.openApi;
};

/* ─────────────────────────── views ─────────────────────────── */

const money = (v: unknown) => (v == null ? null : Number(v));

@Injectable()
export class OpenApiViews {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  async orders(companyId: number, ids: number[]) {
    if (!ids.length) return [];
    const rows = await this.db.query(`
      SELECT o.id, o.order_no, o.status, o.customer_name, o.customer_phone, o.address, o.delivery_area, o.payment_method, o.delivery_fee,
             o.total_amount, o.total_weight_kg, o.admin_note, o.invoice_url, o.created_by, o.created_at, o.updated_at,
             u.platform AS channel, u.external_user_id
        FROM bot_order o JOIN bot_channel_user u ON u.id = o.bot_channel_user_id
       WHERE o.company_id = $1 AND o.id = ANY($2)`, [companyId, ids]);
    const items = await this.db.query(`
      SELECT i.order_id, i.product_id, p.sku, i.product_name, i.variant_text, i.quantity, i.unit_price, i.total_price
        FROM bot_order_item i LEFT JOIN product p ON p.id = i.product_id WHERE i.order_id = ANY($1) ORDER BY i.id`, [ids]);
    // the last status change: who did it (a team member's name or "Bot") and why (a cancel has a reason)
    const changes: Array<{ order_id: number; status: string; changed_by_name: string | null; changed_by_user_id: number | null; changed_by_email: string | null; note: string | null; created_at: string }> = await this.db.query(`
      SELECT DISTINCT ON (h.order_id) h.order_id, h.status::text AS status, h.changed_by_name, h.changed_by_user_id, au.email AS changed_by_email, h.note, h.created_at
        FROM bot_order_status_history h LEFT JOIN app_user au ON au.id = h.changed_by_user_id
       WHERE h.order_id = ANY($1) ORDER BY h.order_id, h.id DESC`, [ids]).catch(() => []);
    const lastChange = new Map(changes.map((c) => [Number(c.order_id), c]));
    const byOrder = new Map<number, unknown[]>();
    for (const i of items) {
      const list = byOrder.get(Number(i.order_id)) ?? [];
      list.push({ product_id: i.product_id, sku: i.sku || null, name: i.product_name, variant: i.variant_text || null,
        quantity: Number(i.quantity), unit_price: money(i.unit_price), total_price: money(i.total_price) });
      byOrder.set(Number(i.order_id), list);
    }
    const view = new Map<number, unknown>(rows.map((o: Record<string, unknown>) => [Number(o.id), {
      id: Number(o.id), order_no: o.order_no == null ? null : Number(o.order_no), status: o.status, channel: o.channel, created_by: o.created_by ?? 'bot',
      customer: { name: o.customer_name || null, phone: o.customer_phone || o.external_user_id || null, address: o.address || null, area: o.delivery_area || null },
      payment_method: o.payment_method || null, delivery_fee: money(o.delivery_fee), total: money(o.total_amount),
      weight_kg: money(o.total_weight_kg), note: o.admin_note || null, invoice_url: o.invoice_url || null,
      items: byOrder.get(Number(o.id)) ?? [], created_at: o.created_at, updated_at: o.updated_at,
      // e.g. { status: "Confirmed", by: "Dewmini", by_user_id: 72, by_email: "…", at: "…" } · a cancel: { status: "Cancelled", by: "Bot", reason: "…" }
      status_changed: (() => {
        const c = lastChange.get(Number(o.id));
        return c ? { status: c.status, by: c.changed_by_name || (c.changed_by_user_id ? `User #${c.changed_by_user_id}` : 'System'), by_user_id: c.changed_by_user_id ?? null,
          by_email: c.changed_by_email || null, reason: c.note || null, at: c.created_at } : null;
      })(),
    }]));
    return ids.map((id) => view.get(id)).filter(Boolean);
  }

  async bookings(companyId: number, ids: number[]) {
    if (!ids.length) return [];
    const rows = await this.db.query(`
      SELECT b.id, b.status, b.service_id, b.service_name, b.date, b.time, b.customer_name, b.customer_phone, b.notes, b.price,
             b.duration_min, b.invoice_url, b.created_by, b.created_at, b.updated_at, u.platform AS channel, u.external_user_id
        FROM bot_booking b LEFT JOIN bot_channel_user u ON u.id = b.bot_channel_user_id
       WHERE b.company_id = $1 AND b.id = ANY($2)`, [companyId, ids]);
    const view = new Map<number, unknown>(rows.map((b: Record<string, unknown>) => [Number(b.id), {
      id: Number(b.id), status: b.status, channel: b.channel ?? null, created_by: b.created_by ?? 'bot',
      service: { id: b.service_id ?? null, name: b.service_name }, date: b.date, time: b.time, duration_min: b.duration_min ?? null,
      price: money(b.price), customer: { name: b.customer_name || null, phone: b.customer_phone || b.external_user_id || null },
      notes: b.notes || null, invoice_url: b.invoice_url || null, created_at: b.created_at, updated_at: b.updated_at,
    }]));
    return ids.map((id) => view.get(id)).filter(Boolean);
  }
}

/* ─────────────────────────── webhooks ─────────────────────────── */

export function signWebhook(secret: string, body: string, timestamp: number) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

type Webhook = { company_id: number; url: string; secret: string; events: string[]; enabled: boolean; enabled_since: string | null };

@Injectable()
export class OpenApiWebhookService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OpenApiWebhookService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(@InjectDataSource() private readonly db: DataSource, private readonly views: OpenApiViews) {}

  onModuleInit() {
    if (process.env.OPEN_API_WEBHOOKS === 'off' || process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), 20_000);
  }

  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async settings(companyId: number) {
    const [row] = await this.db.query(`SELECT * FROM company_webhook WHERE company_id = $1`, [companyId]);
    return row ? { url: row.url, events: row.events ?? [], enabled: row.enabled, secret: row.secret, last_status: row.last_status,
      last_error: row.last_error, last_at: row.last_at } : { url: null, events: [...WEBHOOK_EVENTS], enabled: false, secret: null, last_status: null, last_error: null, last_at: null };
  }

  async save(companyId: number, dto: WebhookSettingsDto) {
    const current = await this.settings(companyId);
    const url = dto.url !== undefined ? dto.url : current.url;
    const enabled = dto.enabled !== undefined ? dto.enabled : current.enabled;
    if (enabled && !url) throw new BadRequestException('Add the webhook URL first.');
    const events = dto.events ?? current.events ?? [...WEBHOOK_EVENTS];
    await this.db.query(`
      INSERT INTO company_webhook (company_id, url, secret, events, enabled, enabled_since)
      VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 THEN NOW() END)
      ON CONFLICT (company_id) DO UPDATE SET url = EXCLUDED.url, events = EXCLUDED.events, enabled = EXCLUDED.enabled,
        -- switched on now: only orders / bookings from now on are sent (not the whole history)
        enabled_since = CASE WHEN EXCLUDED.enabled AND NOT company_webhook.enabled THEN NOW() ELSE company_webhook.enabled_since END,
        updated_at = NOW()`,
      [companyId, url, current.secret ?? `whsec_${randomBytes(24).toString('base64url')}`, events, enabled]);
    return this.settings(companyId);
  }

  async rotateSecret(companyId: number) {
    await this.db.query(`UPDATE company_webhook SET secret = $2, updated_at = NOW() WHERE company_id = $1`, [companyId, `whsec_${randomBytes(24).toString('base64url')}`]);
    return this.settings(companyId);
  }

  /** One call to the shop: true when it answered 2xx. */
  async deliver(hook: Pick<Webhook, 'company_id' | 'url' | 'secret'>, event: string, data: unknown): Promise<{ ok: boolean; status: number | null; error?: string }> {
    const body = JSON.stringify({ id: `evt_${randomBytes(10).toString('hex')}`, event, created_at: new Date().toISOString(), data });
    const timestamp = Math.floor(Date.now() / 1000);
    try {
      const res = await fetch(hook.url, {
        method: 'POST', body, signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'AgentMetra-Webhook/1.0', 'X-AgentMetra-Event': event,
          'X-AgentMetra-Signature': signWebhook(hook.secret, body, timestamp) },
      });
      const result = { ok: res.ok, status: res.status, ...(res.ok ? {} : { error: `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}` }) };
      await this.db.query(`UPDATE company_webhook SET last_status = $2, last_error = $3, last_at = NOW() WHERE company_id = $1`,
        [hook.company_id, res.status, result.error ?? null]).catch(() => undefined);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.db.query(`UPDATE company_webhook SET last_status = NULL, last_error = $2, last_at = NOW() WHERE company_id = $1`,
        [hook.company_id, message.slice(0, 300)]).catch(() => undefined);
      return { ok: false, status: null, error: message };
    }
  }

  async test(companyId: number) {
    const [hook] = await this.db.query(`SELECT company_id, url, secret FROM company_webhook WHERE company_id = $1`, [companyId]) as Webhook[];
    if (!hook?.url) throw new BadRequestException('Add the webhook URL first.');
    return this.deliver(hook, 'ping', { message: 'Agent Metra webhook test', company_id: companyId });
  }

  /** Every 20 s: new orders / bookings and status changes since the last delivery → the shop. */
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const [{ locked }] = await this.db.query(`SELECT pg_try_advisory_lock(hashtext('open-api-webhooks')) AS locked`);
      if (!locked) return;
      try {
        const hooks: Webhook[] = await this.db.query(`SELECT company_id, url, secret, events, enabled, enabled_since FROM company_webhook
                                                       WHERE enabled AND url IS NOT NULL`);
        for (const hook of hooks) await this.sendFor(hook).catch((e) => this.logger.warn(`webhook ${hook.company_id}: ${e instanceof Error ? e.message : e}`));
      } finally {
        await this.db.query(`SELECT pg_advisory_unlock(hashtext('open-api-webhooks'))`);
      }
    } finally {
      this.running = false;
    }
  }

  private async due(hook: Webhook, kind: 'order' | 'booking') {
    const table = kind === 'order' ? 'bot_order' : 'bot_booking';
    return this.db.query(`
      SELECT x.id, x.status::text AS status, s.sent_status, s.attempts, x.updated_at, s.sent_updated_at
        FROM ${table} x
        LEFT JOIN bot_channel_user u ON u.id = x.bot_channel_user_id
        LEFT JOIN open_api_sent s ON s.company_id = x.company_id AND s.kind = $2 AND s.ref_id = x.id
       WHERE x.company_id = $1 AND x.created_at >= $3 AND x.created_at < NOW() - interval '10 seconds'
         AND COALESCE(u.external_user_id, '') NOT LIKE '${TEST_CUSTOMER}'
         AND (s.ref_id IS NULL OR s.sent_status IS DISTINCT FROM x.status::text
              OR (s.sent_updated_at IS NOT NULL AND x.updated_at::timestamp > s.sent_updated_at + interval '1 second'))
         AND (s.next_at IS NULL OR s.next_at <= NOW())
       ORDER BY x.id LIMIT 50`, [hook.company_id, kind, hook.enabled_since ?? new Date()]) as Promise<Array<{ id: number; status: string; sent_status: string | null; attempts: number | null; updated_at: string | null; sent_updated_at: string | null }>>;
  }

  private async sendFor(hook: Webhook) {
    for (const kind of ['order', 'booking'] as const) {
      const rows = await this.due(hook, kind);
      if (!rows.length) continue;
      const views = kind === 'order' ? await this.views.orders(hook.company_id, rows.map((r) => Number(r.id)))
        : await this.views.bookings(hook.company_id, rows.map((r) => Number(r.id)));
      const byId = new Map(views.map((v) => [Number((v as { id: number }).id), v]));
      for (const row of rows) {
        const event = `${kind}.${row.sent_status == null ? 'created' : row.sent_status !== row.status ? 'status_changed' : 'updated'}`;
        const events = hook.events ?? [];
        // "updated" is new: a shop that already takes status changes gets edits too
        const wanted = events.includes(event) || (event.endsWith('.updated') && events.includes(`${kind}.status_changed`));
        const data = { ...(byId.get(Number(row.id)) as object), ...(row.sent_status != null && row.sent_status !== row.status ? { previous_status: row.sent_status } : {}) };
        const result = wanted ? await this.deliver(hook, event, data) : { ok: true };
        const attempts = Number(row.attempts ?? 0) + 1;
        if (result.ok || attempts >= MAX_ATTEMPTS) {
          await this.db.query(`
            INSERT INTO open_api_sent (company_id, kind, ref_id, sent_status, attempts, next_at, updated_at, sent_updated_at)
            VALUES ($1, $2, $3, $4, 0, NULL, NOW(), (SELECT x.updated_at::timestamp FROM ${kind === 'order' ? 'bot_order' : 'bot_booking'} x WHERE x.id = $3))
            ON CONFLICT (company_id, kind, ref_id) DO UPDATE SET sent_status = EXCLUDED.sent_status, attempts = 0, next_at = NULL, updated_at = NOW(), sent_updated_at = EXCLUDED.sent_updated_at`,
            [hook.company_id, kind, row.id, row.status]);
        } else {
          await this.db.query(`
            INSERT INTO open_api_sent (company_id, kind, ref_id, sent_status, attempts, next_at, updated_at)
            VALUES ($1, $2, $3, NULL, $4, NOW() + make_interval(mins => $5), NOW())
            ON CONFLICT (company_id, kind, ref_id) DO UPDATE SET attempts = EXCLUDED.attempts, next_at = EXCLUDED.next_at, updated_at = NOW()`,
            [hook.company_id, kind, row.id, attempts, Math.min(60, 2 ** (attempts - 1))]);
          break;   // the shop is down: try again later, in order
        }
      }
    }
  }
}

/* ─────────────────────────── controllers ─────────────────────────── */

type ApiRequest = { openApi?: ApiActor };

@Controller('open')
@ApiTags('Shop API')
@UseGuards(OpenApiGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class OpenApiController {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly products: ProductsService,
    private readonly botAdmin: BotAdminService,
    private readonly salesBotAdmin: SalesBotAdminService,
    private readonly views: OpenApiViews,
    private readonly stock: StockService,
  ) {}

  @Get('me')
  async me(@CurrentRequest() req: ApiRequest) {
    const actor = actorOf(req);
    const [company] = await this.db.query(`SELECT id, name FROM companies WHERE id = $1`, [actor.companyId]);
    return { company: { id: Number(company.id), name: company.name } };
  }

  @Post('products')
  async upsertProducts(@CurrentRequest() req: ApiRequest, @Body() dto: ApiProductsDto) {
    const actor = actorOf(req);
    const saved = await this.products.upsertFromApi(dto.products, actor.user);
    // stock sent with the products: after they are saved (a new product needs its id first)
    for (const [index, item] of dto.products.entries()) {
      const row = saved.results[index];
      if (!row?.id || row.action === 'error') continue;
      if (item.count_stock === false) {
        // the shop decides Available / Unavailable itself: no counting, no automatic switch-off at 0
        await this.db.query(
          `UPDATE product SET track_stock = FALSE, stock_auto_off = FALSE, is_available = COALESCE($3, is_available), updated_at = NOW()
            WHERE id = $1 AND company_id = $2`, [row.id, actor.companyId, item.available ?? null]);
        continue;
      }
      const counts: Array<{ option?: string; quantity: number }> = [];
      if (item.quantity != null && !(item.variants ?? []).length) counts.push({ quantity: item.quantity });
      for (const v of item.variants ?? []) if (v.quantity != null) counts.push({ option: v.value, quantity: v.quantity });
      for (const c of counts) {
        try {
          const done = await this.stock.apiStock(actor.user, row.id, c.option, 'set', c.quantity);
          (row as Record<string, unknown>).stock = c.option ? { ...((row as Record<string, unknown>).stock as object ?? {}), [c.option]: done.stock } : done.stock;
        } catch (error) {
          (row as Record<string, unknown>).stock_error = error instanceof Error ? error.message : String(error);
        }
      }
    }
    return saved;
  }

  /** The shop's products with price, availability and stock (to check what Agent Metra has). */
  @Get('products')
  async listProducts(@CurrentRequest() req: ApiRequest, @Query() query: ApiProductsQueryDto) {
    const companyId = actorOf(req).companyId;
    const limit = Math.min(Number(query.limit ?? 100), 500);
    const page = Math.max(1, Number(query.page ?? 1));
    const params: unknown[] = [companyId];
    let where = 'p.company_id = $1 AND p.is_deleted = FALSE';
    if (query.sku) { params.push(query.sku.trim()); where += ` AND (p.sku = $${params.length} OR EXISTS (SELECT 1 FROM product_variant pv, jsonb_array_elements(COALESCE(pv.variants::jsonb, '[]'::jsonb)) v
        WHERE pv.product_id = p.id AND LOWER(v->>'sku') = LOWER($${params.length})))`; }
    if (query.search?.trim()) { params.push(`%${query.search.trim()}%`); where += ` AND (p.name ILIKE $${params.length} OR p.sku ILIKE $${params.length})`; }
    if (query.since) {
      const since = new Date(query.since);
      if (Number.isNaN(since.getTime())) throw new BadRequestException('since must be a date-time, e.g. 2026-11-06T10:00:00Z');
      params.push(since); where += ` AND p.updated_at > $${params.length}`;
    }
    const [{ total }] = await this.db.query(`SELECT COUNT(*)::int AS total FROM product p WHERE ${where}`, params);
    params.push(limit, (page - 1) * limit);
    const rows: Array<Record<string, any>> = await this.db.query(`
      SELECT p.id, p.sku, p.name, p.price, p.is_available, p.track_stock, p.quantity, p.weight, p.image_url, p.updated_at,
             (SELECT pv.variants FROM product_variant pv WHERE pv.product_id = p.id ORDER BY pv.id LIMIT 1) AS options
        FROM product p WHERE ${where} ORDER BY p.id LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return {
      total, page, limit,
      products: rows.map((r) => ({
        id: Number(r.id), sku: r.sku || null, name: r.name, price: money(r.price), available: Boolean(r.is_available),
        stock: r.track_stock ? Number(r.quantity ?? 0) : null, weight: money(r.weight), image_url: r.image_url || null, updated_at: r.updated_at,
        variants: (Array.isArray(r.options) ? r.options : []).map((v: Record<string, unknown>) => ({
          name: v.variant_name ?? null, value: v.variant_value ?? null, sku: v.sku || null, price: money(v.price),
          available: v.available !== false, stock: r.track_stock ? Number(v.quantity ?? 0) : null,
        })),
      })),
    };
  }

  /** Stock of one product / option. A variant SKU changes only that option. */
  @Put('products/:sku/stock')
  async setStock(@CurrentRequest() req: ApiRequest, @Param('sku') sku: string, @Body() dto: ApiStockDto) {
    const actor = actorOf(req);
    const found = await this.products.findBySkuForApi(actor.companyId, sku);
    if (!found) throw new NotFoundException(`No product with SKU ${sku}.`);
    return { sku, ...(await this.stock.apiStock(actor.user, found.product.id, dto.variant_value ?? found.variantValue, dto.mode ?? 'set', dto.quantity, dto.note)) };
  }

  /** Many stock counts at once (a POS / ERP sync). One bad line never stops the others. */
  @Post('stock')
  async setStockBulk(@CurrentRequest() req: ApiRequest, @Body() dto: ApiStockBulkDto) {
    const actor = actorOf(req);
    const results: Array<Record<string, unknown>> = [];
    for (const item of dto.items) {
      try {
        const found = await this.products.findBySkuForApi(actor.companyId, item.sku);
        if (!found) throw new NotFoundException(`No product with SKU ${item.sku}.`);
        results.push({ sku: item.sku, ok: true, ...(await this.stock.apiStock(actor.user, found.product.id, item.variant_value ?? found.variantValue, item.mode ?? 'set', item.quantity, item.note)) });
      } catch (error) {
        results.push({ sku: item.sku, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { updated: results.filter((r) => r.ok).length, errors: results.filter((r) => !r.ok).length, results };
  }

  @Patch('products/:sku/availability')
  async availability(@CurrentRequest() req: ApiRequest, @Param('sku') sku: string, @Body() dto: ApiAvailabilityDto) {
    const actor = actorOf(req);
    const found = await this.products.findBySkuForApi(actor.companyId, sku);
    if (!found) throw new NotFoundException(`No product with SKU ${sku}.`);
    return this.products.setAvailability(found.product.id, dto.available, dto.variant_value ?? found.variantValue, actor.user);
  }

  @Delete('products/:sku')
  async removeProduct(@CurrentRequest() req: ApiRequest, @Param('sku') sku: string) {
    const actor = actorOf(req);
    const found = await this.products.findBySkuForApi(actor.companyId, sku);
    if (!found || found.variantValue) throw new NotFoundException(`No product with SKU ${sku}.`);
    return this.products.remove(found.product.id, actor.user);
  }

  private async list(kind: 'order' | 'booking', companyId: number, query: ApiListQueryDto) {
    const table = kind === 'order' ? 'bot_order' : 'bot_booking';
    const params: unknown[] = [companyId];
    let where = `x.company_id = $1 AND COALESCE(u.external_user_id, '') NOT LIKE '${TEST_CUSTOMER}'`;
    if (query.status) { params.push(query.status); where += ` AND x.status::text = $${params.length}`; }
    if (query.since) {
      const since = new Date(query.since);
      if (Number.isNaN(since.getTime())) throw new BadRequestException('since must be a date-time, e.g. 2026-11-06T10:00:00Z');
      params.push(since); where += ` AND x.updated_at > $${params.length}`;
    }
    params.push(Math.min(Number(query.limit ?? 50), 200));
    const ids = await this.db.query(`SELECT x.id FROM ${table} x LEFT JOIN bot_channel_user u ON u.id = x.bot_channel_user_id
                                       WHERE ${where} ORDER BY x.id DESC LIMIT $${params.length}`, params);
    const list = ids.map((r: { id: number }) => Number(r.id));
    return kind === 'order' ? this.views.orders(companyId, list) : this.views.bookings(companyId, list);
  }

  @Get('orders')
  orders(@CurrentRequest() req: ApiRequest, @Query() query: ApiListQueryDto) {
    return this.list('order', actorOf(req).companyId, query);
  }

  @Get('orders/number/:no')
  async orderByNumber(@CurrentRequest() req: ApiRequest, @Param('no', ParseIntPipe) no: number) {
    const companyId = actorOf(req).companyId;
    const [order] = await this.views.orders(companyId, [await this.idOfNumber(companyId, no)]);
    if (!order) throw new NotFoundException('Order not found.');
    return order;
  }

  @Get('orders/:id')
  async order(@CurrentRequest() req: ApiRequest, @Param('id', ParseIntPipe) id: number) {
    const [order] = await this.views.orders(actorOf(req).companyId, [id]);
    if (!order) throw new NotFoundException('Order not found.');
    return order;
  }

  @Patch('orders/number/:no/status')
  async orderStatusByNumber(@CurrentRequest() req: ApiRequest, @Param('no', ParseIntPipe) no: number, @Body() dto: ApiOrderStatusDto) {
    return this.changeOrderStatus(actorOf(req), await this.idOfNumber(actorOf(req).companyId, no), dto);
  }

  @Patch('orders/:id/status')
  async orderStatus(@CurrentRequest() req: ApiRequest, @Param('id', ParseIntPipe) id: number, @Body() dto: ApiOrderStatusDto) {
    return this.changeOrderStatus(actorOf(req), id, dto);
  }

  private async idOfNumber(companyId: number, no: number): Promise<number> {
    const [row] = await this.db.query(`SELECT id FROM bot_order WHERE company_id = $1 AND order_no = $2`, [companyId, no]);
    if (!row) throw new NotFoundException(`No order #${no}.`);
    return Number(row.id);
  }

  private async changeOrderStatus(actor: ApiActor, id: number, dto: ApiOrderStatusDto) {
    const [current] = await this.views.orders(actor.companyId, [id]) as Array<{ status: string }>;
    if (!current) throw new NotFoundException('Order not found.');
    // the same status again (a sync that runs twice): nothing changes, no second message to the customer
    if (current.status === dto.status) return { order: current, changed: false, customer_message: null };
    const result = await this.botAdmin.updateOrderStatus(actor.user, id, { status: dto.status, notify_customer: dto.notify_customer });
    // the shop made this change – it does not need a webhook about it
    await this.markSent(actor.companyId, 'order', id, dto.status);
    const [order] = await this.views.orders(actor.companyId, [id]);
    return { order, changed: true, customer_message: (result as { message?: string | null }).message ?? null };
  }

  @Get('bookings')
  bookings(@CurrentRequest() req: ApiRequest, @Query() query: ApiListQueryDto) {
    return this.list('booking', actorOf(req).companyId, query);
  }

  @Patch('bookings/:id/status')
  async bookingStatus(@CurrentRequest() req: ApiRequest, @Param('id', ParseIntPipe) id: number, @Body() dto: ApiBookingStatusDto) {
    const actor = actorOf(req);
    await this.salesBotAdmin.updateBookingStatus(actor.user, id, { status: dto.status });
    await this.markSent(actor.companyId, 'booking', id, dto.status);
    const [booking] = await this.views.bookings(actor.companyId, [id]);
    return { booking };
  }

  private async markSent(companyId: number, kind: 'order' | 'booking', id: number, status: string) {
    await this.db.query(`
      INSERT INTO open_api_sent (company_id, kind, ref_id, sent_status, attempts, updated_at) VALUES ($1, $2, $3, $4, 0, NOW())
      ON CONFLICT (company_id, kind, ref_id) DO UPDATE SET sent_status = EXCLUDED.sent_status, attempts = 0, next_at = NULL, updated_at = NOW()`,
      [companyId, kind, id, status]).catch(() => undefined);
  }
}

@Controller('integrations/api')
@ApiTags('Shop API settings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@AdminOnly()
export class OpenApiSettingsController {
  constructor(private readonly keys: OpenApiKeysService, private readonly webhooks: OpenApiWebhookService) {}

  @Get()
  async overview(@CurrentUser() user: AuthenticatedUser) {
    const companyId = await this.keys.ownerCompany(user);
    const base = (process.env.PUBLIC_API_BASE_URL ?? '').replace(/\/+$/, '');
    return { base_url: base ? `${base}/open` : null, keys: await this.keys.list(companyId), webhook: await this.webhooks.settings(companyId),
      events: WEBHOOK_EVENTS };
  }

  @Post('keys')
  async createKey(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateApiKeyDto) {
    return this.keys.create(await this.keys.ownerCompany(user), Number(user.id), dto.name);
  }

  @Delete('keys/:id')
  async revokeKey(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.keys.revoke(await this.keys.ownerCompany(user), id);
  }

  @Put('webhook')
  async saveWebhook(@CurrentUser() user: AuthenticatedUser, @Body() dto: WebhookSettingsDto) {
    return this.webhooks.save(await this.keys.ownerCompany(user), dto);
  }

  @Post('webhook/secret')
  async rotate(@CurrentUser() user: AuthenticatedUser) {
    return this.webhooks.rotateSecret(await this.keys.ownerCompany(user));
  }

  @Post('webhook/test')
  async test(@CurrentUser() user: AuthenticatedUser) {
    return this.webhooks.test(await this.keys.ownerCompany(user));
  }
}

@Module({
  imports: [AuthModule, ProductsModule, BotAdminModule, SalesBotModule],
  controllers: [OpenApiController, OpenApiSettingsController],
  providers: [OpenApiKeysService, OpenApiGuard, OpenApiViews, OpenApiWebhookService],
})
export class OpenApiModule {}
