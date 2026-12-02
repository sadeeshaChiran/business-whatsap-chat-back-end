import { absoluteProductImage } from '../products/product-images';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Raw, Repository } from 'typeorm';
import { commentCampaign } from './comment-campaign';
import { type BotCampaign, applyPendingRefs, attributeBroadcastReply, attributeText, campaignForBot } from '../marketing/attribution';
import { BotOrder } from '../bot-admin/entities/bot-order.entity';
import { BotTrainingData } from '../bot-admin/entities/bot-training-data.entity';
import { Company } from '../company/entities/company.entity';
import { Product } from '../products/entities/product.entity';
import type { ProductVariantOption } from '../products/entities/product-variant.entity';
import { BotBooking } from './entities/bot-booking.entity';
import { BotDeliveryZone } from './entities/bot-delivery-zone.entity';
import { blockingStatuses, busyRanges, DEFAULT_BOOKING_MINUTES, formatMinutes, openingWindow, type BusyRange } from './booking-slots';
import { BotService } from './entities/bot-service.entity';
import { SalesBotSettings } from './entities/sales-bot-settings.entity';
import { orderNo } from '../bot-admin/order-number';
import { fileLinesForBot } from '../bot-admin/training-files';

export type ContextVariant = { variant_id: number; name: string; price: number; stock: number | null; available?: boolean; image_url: string | null; weight_kg: number | null };
export type ContextProduct = {
  id: number;
  name: string;
  /** the shop's product code – customers sometimes ask by it */
  sku?: string;
  category: string;
  price: number;
  stock: number | null;
  available?: boolean;
  /** brand, '' when none */
  brand?: string;
  photo_count: number;
  image_urls: string[];
  /** the product has a size chart photo */
  size_chart?: boolean;
  /** what the photos show (colour, pattern, style) – helps match photos customers send */
  image_notes?: string;
  description: string;
  selling_points: string;
  /** kg, null = not set */
  weight_kg: number | null;
  variants: ContextVariant[];
  related_product_ids: number[];
};
export type SalesBotContext = {
  company: {
    id: number; name: string; business_type: 'shop' | 'service' | 'both'; about: string; opening_hours: string;
    payment_methods: string; tone: string; greeting: string; default_language: string; bot_name: string;
    /** free delivery when the order subtotal is at least this (null = never) */
    free_delivery_over?: number | null;
  };
  products: ContextProduct[];
  /** what the customer's photo(s) in this message matched in our catalog (see photo-match.ts) */
  photo_matches?: import('./photo-match').PhotoMatch[];
  services: Array<{ service_id: number; name: string; description: string; price: number; price_note: string; duration_min: number | null; available: boolean }>;
  /** included_kg + per_extra_kg set = weight rule (fee = fee + extra kg × per_extra_kg) */
  /** weight_rounding: up (2.3 kg -> 3), nearest (2.3 -> 2, 2.5 -> 3), exact */
  delivery_zones: Array<{ area: string; fee: number; days: string; included_kg: number | null; per_extra_kg: number | null; weight_rounding?: string }>;
  policies: Array<{ question: string; answer: string }>;
  styles: Array<{ question: string; answer: string }>;
  faqs: Array<{ question: string; answer: string }>;
  /** replies the owner marked as wrong (👎) */
  avoid?: Array<{ question: string; answer: string }>;
  last_order: Record<string, unknown> | null;
  /** The customer's orders that are not delivered or cancelled (newest first) – for changes and cancellations */
  open_orders: Array<Record<string, unknown>>;
  /** whatsapp | messenger | instagram */
  channel: string;
  /** the ad / short link / campaign this customer came from (last 7 days) – the bot answers about it */
  campaign?: BotCampaign | null;
  /** Sri Lanka date and time now, e.g. "2026-10-09 Friday 14:20" (for "tomorrow", "next Monday") */
  today?: string;
  /** the shop's WhatsApp number this customer wrote to, when the shop has several (sales, support, wholesale …) */
  whatsapp_number?: { label: string | null; purpose: string | null; note: string | null } | null;
  /** booked times (next 90 days) - the bot's check_booking_time tool uses this */
  bookings?: { mode: 'requested' | 'confirmed'; capacity: number; open: string; close: string; busy: Array<{ id: number; date: string; start: string; end: string }> };
  /** this customer's bookings that are still open (requested / confirmed) - the bot changes or cancels these */
  open_bookings?: Array<{ booking_id: number; service_id: number | null; service: string; date: string; time: string; status: string; price: number | null; notes: string }>;
};

/** Sri Lanka date/time now: { date: "2026-10-09", label: "2026-10-09 Friday 14:20" } */
export function sriLankaNow(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((part) => [part.type, part.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, label: `${date} ${parts.weekday} ${parts.hour}:${parts.minute}` };
}

/** Products sent to the bot. Up to 300 are listed in the prompt; bigger shops get a category index and the
 * bot finds products by meaning (vector search), so every product is visible. This cap must stay above the
 * biggest shop: with 2,500 a 3,636-product shop lost every product after "S…" (sorted by name) – the bot said
 * "not available" for products the shop has. */
const MAX_PRODUCTS = 20000;
/** above this many products, descriptions are shortened (keeps the request small) */
const LONG_TEXT_LIMIT = 400;

/** products | services | both ("auto" follows the company's business category). */
export function effectiveSellsOf(company: Pick<Company, 'business_category'> | null, settings: Pick<SalesBotSettings, 'sells'>): 'products' | 'services' | 'both' {
  const sells = String(settings.sells ?? 'auto');
  if (sells === 'products' || sells === 'services' || sells === 'both') return sells;
  const category = String(company?.business_category ?? '').toLowerCase();
  return category === 'both' ? 'both' : category === 'service' ? 'services' : 'products';
}
export const toNumber = (value: unknown, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

/** Label shown to customers for one variant option, e.g. "Red / M". */
export function variantLabel(option: ProductVariantOption): string {
  const name = String(option.variant_name ?? '').trim();
  const value = String(option.variant_value ?? '').trim();
  if (!value) return name;
  if (!name || name === value || name.includes('/') || value.toLowerCase().startsWith(name.toLowerCase())) return value;
  return `${name}: ${value}`;
}

/** Real price of a variant: its own price, else the price-match table, else the product price. */
export function variantPrice(product: Product, option: ProductVariantOption): number {
  if (option.price !== undefined && option.price !== null && Number.isFinite(Number(option.price))) {
    return Number(option.price);
  }
  const prices = product.variant_price_match?.prices ?? {};
  const value = String(option.variant_value ?? '').trim();
  const fromMatch = prices[value] ?? prices[variantLabel(option)];
  if (fromMatch !== undefined && Number.isFinite(Number(fromMatch))) return Number(fromMatch);
  return toNumber(product.price);
}

export function productOptions(product: Product): ProductVariantOption[] {
  const row = product.variants?.[0];
  return product.has_variants && Array.isArray(row?.variants) ? row.variants : [];
}

/**
 * Which option a product photo shows, e.g. "Colour: Blue" – from the option photos and the photo-per-option table.
 * When several options share the photo ("Blue / S", "Blue / M") only the part they have in common is named ("Blue"),
 * so a size is never guessed from a colour photo. price = their price when they all cost the same.
 */
export function photoOption(product: Product, url: string): { label: string; price: number | null } | null {
  const target = absoluteProductImage(String(url ?? '').trim());
  const options = productOptions(product).filter((option) => option.image_url && absoluteProductImage(String(option.image_url).trim()) === target);
  if (options.length) {
    const prices = [...new Set(options.map((option) => variantPrice(product, option)))];
    const price = prices.length === 1 && Number.isFinite(prices[0]) ? prices[0] : null;
    if (options.length === 1) return { label: variantLabel(options[0]), price };
    const names = String(options[0].variant_name ?? '').split('/').map((part) => part.trim());
    const values = options.map((option) => String(option.variant_value ?? '').split('/').map((part) => part.trim()));
    const shared = values[0]
      .map((value, i) => (values.every((v) => v[i] === value) ? (names[i] && names.length === values[0].length ? `${names[i]}: ${value}` : value) : null))
      .filter((part): part is string => Boolean(part));
    return shared.length ? { label: shared.join(' / '), price } : null;
  }
  for (const [key, image] of Object.entries(product.variant_image_match?.images ?? {})) {
    if (image && absoluteProductImage(String(image).trim()) === target) return { label: key, price: null };
  }
  return null;
}

/** Every photo of a product as a full link: cover, gallery, then variant photos (our own stored photos made absolute). */
export function productImages(product: Product): string[] {
  const variantPhotos = productOptions(product).map((option) => option.image_url ?? '');
  const charts = new Set(productSizeCharts(product));
  const urls = [product.image_url ?? '', ...(Array.isArray(product.gallery) ? product.gallery : []), ...variantPhotos]
    .map((url) => absoluteProductImage(String(url ?? '').trim()))
    .filter((url) => /^https?:\/\//i.test(url) || /\/public\/product-images\//.test(url))
    .filter((url) => !charts.has(url));   // a size chart is never sent as a product photo
  return [...new Set(urls)];
}

/** The product's size chart photos as full links (gallery photos the owner marked "Size chart"). */
export function productSizeCharts(product: Pick<Product, 'size_charts'>): string[] {
  const urls = (Array.isArray(product.size_charts) ? product.size_charts : [])
    .map((url) => absoluteProductImage(String(url ?? '').trim()))
    .filter((url) => /^https?:\/\//i.test(url) || /\/public\/product-images\//.test(url));
  return [...new Set(urls)];
}

/** Product weight in kg (null when not set). */
export function productWeight(product: Pick<Product, 'weight'>): number | null {
  const kg = Number(product.weight);
  return product.weight != null && Number.isFinite(kg) && kg > 0 ? kg : null;
}

/** Variant weight in kg from the variant JSON (null when not set). */
export function optionWeight(option: ProductVariantOption): number | null {
  const kg = Number(option.weight);
  return option.weight != null && Number.isFinite(kg) && kg > 0 ? kg : null;
}

/** Availability → what the Python bot reads as stock: 0 = not available now, null = available (no counts). */
function productStock(product: Product): number | null {
  return product.is_available === false ? 0 : null;
}

/**
 * Builds everything the Python sales bot needs for one reply.
 * The bot keeps the fixed part cached with Gemini, so sending it every time is cheap.
 */
@Injectable()
export class SalesBotContextService {
  constructor(
    @InjectRepository(Company) private readonly companyRepository: Repository<Company>,
    @InjectRepository(SalesBotSettings) private readonly settingsRepository: Repository<SalesBotSettings>,
    @InjectRepository(Product) private readonly productRepository: Repository<Product>,
    @InjectRepository(BotService) private readonly serviceRepository: Repository<BotService>,
    @InjectRepository(BotDeliveryZone) private readonly zoneRepository: Repository<BotDeliveryZone>,
    @InjectRepository(BotTrainingData) private readonly trainingRepository: Repository<BotTrainingData>,
    @InjectRepository(BotOrder) private readonly orderRepository: Repository<BotOrder>,
    @Optional() @InjectRepository(BotBooking) private readonly bookingRepository?: Repository<BotBooking>,
    @Optional() @InjectDataSource() private readonly dataSource?: DataSource,
  ) {}

  private readonly logger = new Logger(SalesBotContextService.name);

  /**
   * Links the chat to its campaign right before the AI answers (the webhook scan may not have run yet)
   * and returns what the bot should know about it.
   */
  private async campaignFor(conversationId: number | undefined, message: string | undefined, readOnly = false, at: Date | null = null): Promise<BotCampaign | null> {
    if (!conversationId || !this.dataSource) return null;
    try {
      const [row] = await this.dataSource.query(
        `SELECT cu.company_id, c.campaign_at FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id WHERE c.id = $1`, [conversationId]);
      if (!row) return null;
      // the test runner (bot-eval) only reads: it must not link old chats to campaigns again
      if (readOnly) {
        return (await campaignForBot(this.dataSource, conversationId, at))
          ?? await commentCampaign(this.dataSource, conversationId, Number(row.company_id), at);
      }
      let linked = await applyPendingRefs(this.dataSource, conversationId);
      if (!linked && message) linked = await attributeText(this.dataSource, conversationId, Number(row.company_id), message);
      if (!linked) await attributeBroadcastReply(this.dataSource, conversationId);
      // an ad / link / broadcast first; otherwise the post the customer commented on
      return (await campaignForBot(this.dataSource, conversationId))
        ?? await commentCampaign(this.dataSource, conversationId, Number(row.company_id));
    } catch (error) {
      this.logger.warn(`campaign for conversation ${conversationId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async getSettings(companyId: number): Promise<SalesBotSettings> {
    const existing = await this.settingsRepository.findOne({ where: { company_id: companyId } });
    return existing ?? this.settingsRepository.create({
      company_id: companyId, bot_name: '', tone: 'friendly, short, helpful', default_language: 'auto',
      greeting: '', about: '', opening_hours: '', payment_methods: '', auto_enable_new_customers: true,
      sells: 'auto', auto_send_invoice: true, bot_off_on_handoff: false,
      followup_enabled: true, followup_first_hours: 3, followup_second_hours: 22,
      booking_block_status: 'requested', booking_capacity: 1,
    });
  }

  /** Service id -> minutes (services without a duration count as 60 minutes). */
  private async durations(companyId: number): Promise<(serviceId: number | null) => number> {
    const rows = await this.serviceRepository.find({ where: { company_id: companyId }, select: ['id', 'duration_min'] });
    const map = new Map(rows.map((row) => [Number(row.id), Number(row.duration_min) > 0 ? Number(row.duration_min) : DEFAULT_BOOKING_MINUTES]));
    return (serviceId) => (serviceId == null ? DEFAULT_BOOKING_MINUTES : map.get(Number(serviceId)) ?? DEFAULT_BOOKING_MINUTES);
  }

  /** Everything needed to check one day: busy ranges of the bookings that hold their time, capacity, opening hours. */
  async bookingDay(companyId: number, date: string, options: { excludeId?: number; statuses?: string[] } = {}) {
    const settings = await this.getSettings(companyId);
    const durationOf = await this.durations(companyId);
    const statuses = options.statuses ?? blockingStatuses(settings.booking_block_status);
    const rows = this.bookingRepository
      ? await this.bookingRepository.createQueryBuilder('b')
          .where('b.company_id = :companyId AND b.date = :date AND b.status IN (:...statuses)', { companyId, date, statuses })
          .andWhere(options.excludeId ? 'b.id <> :excludeId' : '1=1', { excludeId: options.excludeId })
          .getMany()
      : [];
    return {
      busy: busyRanges(rows, durationOf) as BusyRange[],
      capacity: Math.max(1, Number(settings.booking_capacity ?? 1)),
      window: openingWindow(settings.opening_hours),
      durationOf,
    };
  }

  /** The customer's requested / confirmed bookings that are today or later (or have an unclear date). */
  async openBookings(companyId: number, channelUserId: number, today: string): Promise<SalesBotContext['open_bookings']> {
    if (!this.bookingRepository) return [];
    const rows = await this.bookingRepository.createQueryBuilder('b')
      .where('b.company_id = :companyId AND b.bot_channel_user_id = :channelUserId', { companyId, channelUserId })
      .andWhere("b.status IN ('requested', 'confirmed')")
      .andWhere("(b.date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR b.date >= :today)", { today })
      .orderBy('b.date', 'ASC').addOrderBy('b.time', 'ASC')
      .take(10)
      .getMany();
    return rows.map((row) => ({
      booking_id: row.id, service_id: row.service_id, service: row.service_name, date: row.date, time: row.time,
      status: row.status, price: row.price == null ? null : Number(row.price), notes: String(row.notes ?? '').slice(-300),
    }));
  }

  /** Booked times for the next 90 days (only for shops that take bookings). */
  private async upcomingBookings(companyId: number, settings: SalesBotSettings, today: string): Promise<SalesBotContext['bookings']> {
    if (!this.bookingRepository) return undefined;
    const durationOf = await this.durations(companyId);
    const until = new Date(Date.parse(`${today}T00:00:00Z`) + 90 * 86_400_000).toISOString().slice(0, 10);
    const rows = await this.bookingRepository.createQueryBuilder('b')
      .where('b.company_id = :companyId AND b.status IN (:...statuses)', { companyId, statuses: blockingStatuses(settings.booking_block_status) })
      .andWhere("b.date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND b.date >= :today AND b.date <= :until", { today, until })
      .orderBy('b.date', 'ASC').addOrderBy('b.time', 'ASC')
      .take(1500)
      .getMany();
    const window = openingWindow(settings.opening_hours);
    return {
      mode: settings.booking_block_status === 'confirmed' ? 'confirmed' : 'requested',
      capacity: Math.max(1, Number(settings.booking_capacity ?? 1)),
      open: formatMinutes(window.open), close: formatMinutes(window.close),
      busy: rows.flatMap((row) => busyRanges([row], durationOf).map((range) => ({ id: row.id, date: row.date, start: formatMinutes(range.start), end: formatMinutes(range.end) }))),
    };
  }

  async loadProducts(companyId: number): Promise<Product[]> {
    return this.productRepository.find({
      where: { company_id: companyId, is_deleted: false, show_to_bot: true },
      relations: ['category', 'variants'],
      order: { name: 'ASC' },
      take: MAX_PRODUCTS,
    }).then((rows) => {
      if (rows.length >= MAX_PRODUCTS) console.warn(`[sales bot] company ${companyId} has more than ${MAX_PRODUCTS} products – the bot does not see the rest`);
      return rows;
    });
  }

  /** The number the customer wrote to – only when the shop has more than one number or gave it a note. */
  private async whatsappNumberFor(companyId: number, channelUserId: number) {
    try {
      const [row] = (await this.companyRepository.query(
        `SELECT w.label, w.purpose, w.bot_note, (SELECT COUNT(*) FROM whatsapp_channels x WHERE x.company_id = $1)::int AS numbers
           FROM bot_channel_user cu JOIN whatsapp_channels w ON w.id = cu.whatsapp_channel_id AND w.company_id = cu.company_id
          WHERE cu.id = $2 AND cu.company_id = $1`, [companyId, channelUserId])) as Array<{ label: string | null; purpose: string | null; bot_note: string | null; numbers: number }>;
      if (!row || (Number(row.numbers) < 2 && !row.bot_note?.trim())) return null;
      return { label: row.label?.trim() || null, purpose: row.purpose || null, note: row.bot_note?.trim() || null };
    } catch {
      return null;
    }
  }

  async build(companyId: number, channelUserId: number | null, channel = 'whatsapp', chat: { conversationId?: number; message?: string; readOnly?: boolean; asOf?: Date } = {}): Promise<SalesBotContext> {
    // asOf (test runner only): the orders the customer had at that time, not the ones placed later
    const before = chat.asOf instanceof Date && !Number.isNaN(chat.asOf.getTime()) ? chat.asOf : null;
    const [company, settings, products, services, zones, knowledge, lastOrder, openOrders, campaign, whatsappNumber] = await Promise.all([
      this.companyRepository.findOne({ where: { id: companyId } }),
      this.getSettings(companyId),
      this.loadProducts(companyId),
      this.serviceRepository.find({ where: { company_id: companyId, is_active: true }, order: { name: 'ASC' }, take: 500 }),
      this.zoneRepository.find({ where: { company_id: companyId }, order: { area: 'ASC' } }),
      this.trainingRepository.find({ where: { company_id: companyId, is_active: true }, order: { id: 'DESC' }, take: 800 }),
      channelUserId
        ? this.orderRepository.findOne({ where: { company_id: companyId, bot_channel_user_id: channelUserId, ...(before ? { created_at: Raw((col) => `${col} < CAST(:before AS timestamptz)`, { before: before.toISOString() }) } : {}) }, relations: ['items'], order: { id: 'DESC' } })
        : Promise.resolve(null),
      channelUserId
        ? this.orderRepository
            .createQueryBuilder('o')
            .leftJoinAndSelect('o.items', 'items')
            .where('o.company_id = :companyId AND o.bot_channel_user_id = :channelUserId', { companyId, channelUserId })
            .andWhere(before ? "o.status::text NOT IN ('Cancelled') AND o.created_at < CAST(:before AS timestamptz)" : "o.status::text NOT IN ('Delivered', 'Cancelled')", before ? { before: before.toISOString() } : {})
            .orderBy('o.id', 'DESC')
            .take(3)
            .getMany()
        : Promise.resolve([] as BotOrder[]),
      this.campaignFor(chat.conversationId, chat.message, chat.readOnly === true, before),
      channel === 'whatsapp' && channelUserId ? this.whatsappNumberFor(companyId, channelUserId) : Promise.resolve(null),
    ]);

    const now = sriLankaNow();
    const policies: SalesBotContext['policies'] = [];
    const styles: SalesBotContext['styles'] = [];
    const faqs: SalesBotContext['faqs'] = [];
    const avoid: SalesBotContext['faqs'] = [];
    for (const row of knowledge) {
      // files on the entry (a colour chart, a PDF, a video): the bot sees what they are and the code that sends them
      const entry = { question: String(row.question ?? '').trim(), answer: String(row.answer ?? '').trim().slice(0, 1500) + fileLinesForBot(row.id, row.files) };
      if (!entry.answer) continue;
      const category = String(row.category ?? '').trim().toLowerCase();
      if (category === 'policy' || category === 'policies') policies.push(entry);
      else if (category === 'style') styles.push(entry);
      else if (category === 'avoid') avoid.push(entry);
      else faqs.push(entry);
    }

    const visibleIds = new Set(products.map((p) => p.id));
    return {
      company: {
        id: companyId,
        name: company?.name ?? '',
        business_type: ({ products: 'shop', services: 'service', both: 'both' } as const)[effectiveSellsOf(company, settings)],
        about: settings.about,
        opening_hours: settings.opening_hours,
        payment_methods: settings.payment_methods,
        /** free delivery when the order subtotal is at least this (null = never) */
        free_delivery_over: settings.free_delivery_over == null || Number(settings.free_delivery_over) <= 0 ? null : Number(settings.free_delivery_over),
        tone: settings.tone,
        greeting: settings.greeting,
        default_language: settings.default_language || 'auto',
        bot_name: settings.bot_name,
      },
      products: products.map((product) => {
        // one Set for all products (was rebuilt per product: thousands of products → millions of steps per message)
        const row = this.toContextProduct(product, visibleIds);
        if (products.length <= LONG_TEXT_LIMIT) return row;
        return { ...row, description: row.description.slice(0, 250), selling_points: row.selling_points.slice(0, 200) };
      }),
      services: services.map((service) => ({
        service_id: service.id, name: service.name, description: service.description,
        price: toNumber(service.price), price_note: service.price_note, duration_min: service.duration_min,
        available: service.is_available !== false,
      })),
      delivery_zones: zones.map((zone) => ({
        area: zone.area, fee: toNumber(zone.fee), days: zone.days,
        included_kg: zone.included_kg == null ? null : toNumber(zone.included_kg),
        per_extra_kg: zone.per_extra_kg == null ? null : toNumber(zone.per_extra_kg),
        weight_rounding: zone.weight_rounding || 'up',
      })),
      policies: policies.slice(0, 40),
      styles: styles.slice(0, 300),
      faqs: faqs.slice(0, 300),
      // replies the owner marked 👎 (the bot avoids answering like this)
      avoid: avoid.slice(0, 100),
      last_order: lastOrder
        ? {
            // the shop's own number (#12): what the customer sees and says; the engine maps it back to the order
            order_id: orderNo(lastOrder),
            status: lastOrder.status,
            total: toNumber(lastOrder.total_amount),
            delivery_fee: lastOrder.delivery_fee == null ? null : toNumber(lastOrder.delivery_fee),
            address: lastOrder.address,
            date: lastOrder.created_at ? new Date(lastOrder.created_at).toISOString().slice(0, 10) : null,
            items: (lastOrder.items ?? []).map((item) => ({
              name: item.product_name, variant: item.variant_text, qty: item.quantity, price: toNumber(item.total_price),
            })),
          }
        : null,
      open_orders: openOrders.map((order) => ({
        order_id: orderNo(order),
        status: order.status,
        date: order.created_at ? new Date(order.created_at).toISOString().slice(0, 10) : null,
        total: toNumber(order.total_amount),
        delivery_fee: order.delivery_fee == null ? null : toNumber(order.delivery_fee),
        delivery_area: order.delivery_area,
        address: order.address,
        customer_name: order.customer_name,
        customer_phone: order.customer_phone,
        // pending = the bot may change or cancel it; other statuses = only a request for the team
        can_change: order.status === 'Pending',
        items: (order.items ?? []).map((item) => ({
          product_id: item.product_id, name: item.product_name, variant: item.variant_text,
          qty: item.quantity, price: toNumber(item.total_price),
        })),
      })),
      channel,
      campaign,
      whatsapp_number: whatsappNumber,
      today: now.label,
      bookings: effectiveSellsOf(company, settings) === 'products' ? undefined : await this.upcomingBookings(companyId, settings, now.date),
      open_bookings: effectiveSellsOf(company, settings) === 'products' || !channelUserId ? undefined : await this.openBookings(companyId, channelUserId, now.date),
    };
  }

  toContextProduct(product: Product, visibleIds?: Set<number>): ContextProduct {
    const images = productImages(product);
    const options = productOptions(product);
    return {
      id: product.id,
      name: product.name,
      ...(String(product.sku ?? '').trim() ? { sku: String(product.sku).trim().slice(0, 60) } : {}),
      category: product.category?.name ?? '',
      price: toNumber(product.price),
      stock: productStock(product),
      available: product.is_available !== false,
      brand: String(product.brand ?? '').trim(),
      photo_count: images.length,
      image_urls: images,
      // the bot sends it (size_chart_product_ids) when the customer asks about sizes
      ...(productSizeCharts(product).length ? { size_chart: true } : {}),
      image_notes: String(product.image_notes ?? '').slice(0, 300),
      description: String(product.description ?? '').slice(0, 600),
      selling_points: String(product.selling_points ?? '').slice(0, 1000),
      weight_kg: productWeight(product),
      variants: options.map((option, index) => ({
        variant_id: index + 1,
        name: variantLabel(option),
        price: variantPrice(product, option),
        stock: product.is_available === false || option.available === false ? 0 : null,
        available: product.is_available !== false && option.available !== false,
        image_url: option.image_url?.trim() ? absoluteProductImage(option.image_url.trim()) : null,
        weight_kg: optionWeight(option) ?? productWeight(product),
      })),
      // only add-ons the bot can actually sell
      related_product_ids: (product.related_product_ids ?? []).map(Number).filter((id) => !visibleIds || visibleIds.has(id)),
    };
  }
}
