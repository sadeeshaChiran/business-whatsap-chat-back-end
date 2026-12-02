import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Product } from '../products/entities/product.entity';
import { absoluteProductImage, readOwnProductImage } from '../products/product-images';
import { photoOption, productImages, productOptions, toNumber, variantLabel, variantPrice } from './sales-bot-context.service';

/**
 * Customer photo → the right product of THIS shop.
 *
 * 1. Fingerprint: the customer re-sent one of our own photos (forwarded, screenshot of our post / ad, re-compressed,
 *    a little cropped) → the product is known for sure, no AI guess.
 * 2. Otherwise the AI describes the photo, we pick the closest products by words (name, category, description,
 *    photo notes, options) and the AI compares the customer photo with those products' REAL photos side by side.
 * 3. Only a clear match ("same item", 85+) counts as found. Close but not sure → the bot shows the 2-3 closest
 *    products with photos and asks which one. Nothing close → it says so and suggests the nearest item.
 */

export type PhotoMatchProduct = {
  product_id: number;
  name: string;
  price: number;
  variant: string | null;
  confidence: number;
  available: boolean;
  differences?: string;
  /** false: this product has no photo in the system (found by the code / name / price written on the customer's photo) */
  has_photo?: boolean;
};

export type PhotoMatch = {
  /** exact = our own photo · likely = AI: same item · unsure = close options · none = not in the shop · not_product = slip, selfie… */
  status: 'exact' | 'likely' | 'unsure' | 'none' | 'not_product';
  method: 'fingerprint' | 'ai' | 'code' | 'name';
  item: string;
  description: string;
  products: PhotoMatchProduct[];
};

export type PhotoMatchUsage = { input_tokens: number; output_tokens: number; calls: number; cost_usd: number; latency_ms: number };

type Hash = { p: string; d: string; c: string };
type Analysis = {
  is_product: boolean; item: string; colours: string[]; pattern: string; material: string; text_on_item: string;
  pieces: number; screenshot: boolean; search_words: string[]; description: string;
  item_code?: string; product_name?: string; price_shown?: number;
};

/** "Diapper" = "diapers" = "diaper": doubled letters and plural endings don't matter for names on ads / posters. */
const nameWord = (w: string) => w.replace(/(.)\1+/g, '$1').replace(/(?<=..)(es|s)$/, '');
const nameWords = (text: string) => [...new Set(words(text).map(nameWord))];
const plainCode = (code: unknown) => String(code ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The customer sent our own ad / poster (or a screenshot of it): the item code, name and price written on it find the
 * product, also when the product has NO photo in the system. Returns null when the text says nothing useful.
 */
export function matchByText(products: Product[], analysis: Pick<Analysis, 'item_code' | 'product_name' | 'price_shown'>):
  { status: 'exact' | 'likely' | 'unsure'; method: 'code' | 'name'; hits: Array<{ product: Product; variant: string | null; confidence: number }> } | null {
  const code = plainCode(analysis.item_code);
  if (code.length >= 3) {
    for (const product of products) {
      if (plainCode(product.sku) === code) return { status: 'exact', method: 'code', hits: [{ product, variant: null, confidence: 100 }] };
      const option = productOptions(product).find((v) => plainCode(v.sku) === code);
      if (option) return { status: 'exact', method: 'code', hits: [{ product, variant: variantLabel(option), confidence: 100 }] };
    }
  }
  const wanted = nameWords(String(analysis.product_name ?? ''));
  if (!wanted.length) return null;
  const price = Number(analysis.price_shown) || 0;
  const prices = (product: Product) => [Number(product.price), ...productOptions(product).map((o) => variantPrice(product, o))].filter((n) => n > 0);
  const scored = products.map((product) => {
    const have = nameWords(product.name);
    const shared = wanted.filter((w) => have.includes(w)).length;
    const samePrice = price > 0 && prices(product).some((n) => Math.abs(n - price) < 1);
    return { product, cover: shared / wanted.length, extra: have.length - shared, samePrice };
  }).filter((row) => row.cover >= 0.99 || (row.cover >= 0.5 && row.samePrice))   // a shortened name on an ad + the same price = that product
    .sort((a, b) => Number(b.samePrice) - Number(a.samePrice) || b.cover - a.cover || a.extra - b.extra);
  if (!scored.length) return null;
  const priced = scored.filter((row) => row.samePrice);
  const pool = priced.length ? priced : price > 0 ? [] : scored;
  if (!pool.length) return null;
  const hits = pool.slice(0, 3).map((row) => ({ product: row.product, variant: null, confidence: row.samePrice ? 90 : 70 }));
  // one product with that name and price, or an exact name with that price
  const sure = pool.length === 1 || (pool[0].extra === 0 && pool[1].extra > 0 && pool[0].samePrice);
  return { status: sure && pool[0].samePrice ? 'likely' : 'unsure', method: 'name', hits: sure && pool[0].samePrice ? hits.slice(0, 1) : hits };
}

/** Thresholds for "this is our photo": shape bits that differ (of 64) and average colour difference (0-255). */
const SHAPE_MAX = 9;
const COLOUR_MAX = 30;
const SURE = 85;
const CLOSE = 60;

/**
 * Fingerprints are compared thousands of times per customer photo (every photo of every product), so this must be
 * cheap: hex → 32-bit words once (cached), then a plain popcount. (The old BigInt bit-by-bit loop used most of the
 * server's CPU for shops with many products.)
 */
const MAX_CACHE = 200_000;
const wordCache = new Map<string, Uint32Array>();
const hexWords = (hex: string): Uint32Array => {
  const hit = wordCache.get(hex);
  if (hit) return hit;
  const key = String(hex || '').toLowerCase().replace(/^0x/, '') || '0';
  const padded = key.padStart(Math.ceil(key.length / 8) * 8, '0');
  const out = new Uint32Array(padded.length / 8);
  // word 0 = the lowest 32 bits, so numbers of different lengths line up like the BigInt version did
  for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.slice(padded.length - 8 * (i + 1), padded.length - 8 * i), 16) >>> 0;
  if (wordCache.size >= MAX_CACHE) wordCache.clear();
  wordCache.set(hex, out);
  return out;
};
const popcount32 = (v: number) => {
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};
export const bitsDiffer = (a: string, b: string) => {
  const x = hexWords(a);
  const y = hexWords(b);
  let n = 0;
  for (let i = 0, len = Math.max(x.length, y.length); i < len; i++) n += popcount32(((x[i] ?? 0) ^ (y[i] ?? 0)) >>> 0);
  return n;
};
const colourCache = new Map<string, Buffer>();
const colourBytes = (hex: string): Buffer => {
  const key = hex || '';
  const hit = colourCache.get(key);
  if (hit) return hit;
  const buffer = Buffer.from(key, 'hex');
  if (colourCache.size >= MAX_CACHE) colourCache.clear();
  colourCache.set(key, buffer);
  return buffer;
};
/** Mean of the 8 most different cells of the 8×8 colour grid (0-255) – same as colour_distance in the sales bot. */
export const colourDiff = (a: string, b: string) => {
  const x = colourBytes(a);
  const y = colourBytes(b);
  if (!x.length || x.length !== y.length || x.length % 3) return 255;
  // the 8 largest cells, kept in a small sorted list (no array of 64 + sort per pair)
  const top = [-1, -1, -1, -1, -1, -1, -1, -1];
  const keep = Math.min(8, x.length / 3);
  for (let i = 0; i < x.length; i += 3) {
    const v = (Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2])) / 3;
    if (v <= top[keep - 1]) continue;
    let j = keep - 1;
    while (j > 0 && top[j - 1] < v) { top[j] = top[j - 1]; j--; }
    top[j] = v;
  }
  let sum = 0;
  for (let i = 0; i < keep; i++) sum += top[i];
  return sum / keep;
};

/**
 * How far apart two photos are: shape (0-64) and colour (0-255).
 * colourUpTo: the colour is only worked out when the shape is this close (the caller ignores it otherwise) – saves time.
 */
export function photoDistance(product: Hash[], customer: Hash[], colourUpTo = 64): { shape: number; colour: number } {
  let best = { shape: 64, colour: 255 };
  for (const a of product) {
    for (const b of customer) {
      const p = bitsDiffer(a.p, b.p);
      if (p > best.shape + 4) continue;   // cannot win – skip the second hash and the colour
      const shape = Math.max(p, bitsDiffer(a.d, b.d));
      if (shape > best.shape + 4) continue;
      if (shape > colourUpTo) { if (shape < best.shape) best = { shape, colour: 255 }; continue; }
      const colour = colourDiff(a.c, b.c);
      if (shape < best.shape || (shape === best.shape && colour < best.colour)) best = { shape, colour };
    }
  }
  return best;
}

const STOP = new Set(['the', 'and', 'with', 'for', 'a', 'an', 'of', 'in', 'on', 'item', 'product', 'photo', 'image', 'colour', 'color', 'style', 'set']);
const words = (text: string) => String(text ?? '').toLowerCase().replace(/[^a-z0-9඀-෿஀-௿ ]+/g, ' ').split(/\s+/)
  .filter((w) => w.length > 1 && !STOP.has(w));

/** Word overlap between the customer photo description and a product (type words count more). */
export function wordScore(analysis: Pick<Analysis, 'item' | 'search_words' | 'colours' | 'pattern' | 'text_on_item'>, productText: string): number {
  const have = new Set(words(productText));
  const hit = (w: string) => have.has(w) || [...have].some((h) => (h.length > 3 && w.length > 3) && (h.startsWith(w) || w.startsWith(h)));
  let score = 0;
  for (const w of words(analysis.item)) if (hit(w)) score += 3;
  for (const w of new Set(analysis.search_words.flatMap(words))) if (hit(w)) score += 1;
  for (const w of words(`${analysis.colours.join(' ')} ${analysis.pattern}`)) if (hit(w)) score += 0.5;
  for (const w of words(analysis.text_on_item)) if (hit(w)) score += 2;
  return score;
}

@Injectable()
export class PhotoMatchService {
  private readonly logger = new Logger(PhotoMatchService.name);

  constructor(@InjectRepository(Product) private readonly productRepository: Repository<Product>) {}

  private base() {
    return String(process.env.SALES_BOT_URL ?? '').trim().replace(/\/+$/, '');
  }

  private async post<T>(path: string, body: unknown, timeoutMs = 60000): Promise<T> {
    const response = await fetch(`${this.base()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bot-Key': String(process.env.SALES_BOT_API_KEY ?? '') },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return (await response.json()) as T;
  }

  private async photoB64(url: string): Promise<string | null> {
    const own = readOwnProductImage(url);
    if (own) return own.buffer.toString('base64');
    const link = absoluteProductImage(url);
    if (!/^https?:\/\//i.test(link)) return null;
    const response = await fetch(link, { signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!response?.ok) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.length && buffer.length <= 8 * 1024 * 1024 ? buffer.toString('base64') : null;
  }

  /** Which option a photo belongs to ("Red / M"), from the option photos and the photo-per-option table. */
  private variantOf(product: Product, url: string): string | null {
    return photoOption(product, url)?.label ?? null;
  }

  private entry(product: Product, confidence: number, variant: string | null, differences?: string): PhotoMatchProduct {
    return {
      product_id: Number(product.id), name: product.name, price: toNumber(product.price), variant, confidence,
      available: product.is_available !== false, ...(differences ? { differences } : {}),
      ...(productImages(product).length ? {} : { has_photo: false }),
    };
  }

  async match(companyId: number, media: { mime_type: string; data_b64: string }): Promise<{ match: PhotoMatch; usage: PhotoMatchUsage[] } | null> {
    if (!this.base() || !media.mime_type.startsWith('image/')) return null;
    const usage: PhotoMatchUsage[] = [];
    const products = await this.productRepository.createQueryBuilder('p')
      .leftJoinAndSelect('p.category', 'category')
      .leftJoinAndSelect('p.variants', 'variants')
      .addSelect('p.image_hashes')
      .where('p.company_id = :companyId', { companyId })
      .andWhere('p.is_deleted = false')
      .andWhere('COALESCE(p.show_to_bot, true) = true')
      .getMany();
    const withPhotos = products.filter((product) => productImages(product).length > 0);

    // 1. our own photo (sure) – fingerprints only, no AI cost
    let customerHashes: Hash[] = [];
    if (withPhotos.some((product) => product.image_hashes?.length)) {
      const printed = await this.post<{ hashes: Hash[][] }>('/photos/fingerprint',
        { images: [{ image_b64: media.data_b64, mime_type: media.mime_type }], customer: true }).catch(() => null);
      customerHashes = printed?.hashes?.[0] ?? [];
    }
    // every product photo is compared with the customer photo ONCE; the steps below reuse the result
    const nearestShape = new Map<number, number>();
    const nearOf = (product: Product) => {
      const id = Number(product.id);
      let near = nearestShape.get(id);
      if (near === undefined) {
        near = customerHashes.length
          ? Math.min(64, ...(product.image_hashes ?? []).map((photo) => photoDistance(photo.hashes ?? [], customerHashes, -1).shape))
          : 64;
        nearestShape.set(id, near);
      }
      return near;
    };
    const exact: Array<{ product: Product; url: string; shape: number; colour: number }> = [];
    if (customerHashes.length) {
      for (const product of withPhotos) {
        let near = 64;
        for (const photo of product.image_hashes ?? []) {
          const distance = photoDistance(photo.hashes ?? [], customerHashes, SHAPE_MAX);
          near = Math.min(near, distance.shape);
          if (distance.shape <= SHAPE_MAX && distance.colour <= COLOUR_MAX) exact.push({ product, url: photo.url, ...distance });
        }
        nearestShape.set(Number(product.id), near);
      }
    }
    if (exact.length) {
      exact.sort((a, b) => a.shape - b.shape || a.colour - b.colour);
      const top = exact[0];
      const sameScore = exact.filter((e) => e.shape <= top.shape + 1 && Number(e.product.id) !== Number(top.product.id));
      const toEntry = (e: (typeof exact)[number]) => this.entry(e.product, 100 - e.shape, this.variantOf(e.product, absoluteProductImage(e.url)));
      const found = { item: '', description: '' };
      if (!sameScore.length) {
        return { match: { status: 'exact', method: 'fingerprint', ...found, products: [toEntry(top)] }, usage };
      }
      // the same photo is used for two products (e.g. two sizes) – the customer has to say which
      const unique = [top, ...sameScore].filter((e, i, list) => list.findIndex((x) => x.product.id === e.product.id) === i).slice(0, 3);
      return { match: { status: 'unsure', method: 'fingerprint', ...found, products: unique.map(toEntry) }, usage };
    }

    // 2. not our photo: the AI looks at it
    const analyzed = await this.post<{ analysis: Analysis; hashes: Hash[]; usage: PhotoMatchUsage }>(
      '/photos/analyze', { image_b64: media.data_b64, mime_type: media.mime_type });
    if (analyzed.usage) usage.push(analyzed.usage);
    const analysis = analyzed.analysis;
    if (!customerHashes.length) { customerHashes = analyzed.hashes ?? []; nearestShape.clear(); }
    const base = { item: analysis.item, description: analysis.description };
    if (!analysis.is_product) return { match: { status: 'not_product', method: 'ai', ...base, products: [] }, usage };
    // our own ad / poster: the item code, name and price written on it (works for products without a photo too)
    const byText = matchByText(products, analysis);
    if (byText && byText.status !== 'unsure') {
      return { match: { status: byText.status, method: byText.method, ...base, products: byText.hits.map((h) => this.entry(h.product, h.confidence, h.variant)) }, usage };
    }
    const textUnsure = byText?.hits ?? [];
    const withText = (match: PhotoMatch): PhotoMatch => {
      // the photo comparison found nothing sure: the products named on the photo are the best guess
      if (!textUnsure.length || match.status === 'exact' || match.status === 'likely') return match;
      const seen = new Set(match.products.map((p) => p.product_id));
      const extra = textUnsure.filter((h) => !seen.has(Number(h.product.id))).map((h) => this.entry(h.product, h.confidence, h.variant));
      return { ...match, status: 'unsure', products: [...extra, ...match.products].slice(0, 4) };
    };
    if (!withPhotos.length) return { match: withText({ status: 'none', method: 'ai', ...base, products: [] }), usage };

    // 2. closest products by words (+ products whose photos look a bit alike), then the AI compares real photos
    const ranked = withPhotos.map((product) => {
      const text = [product.name, product.brand, product.brand, product.category?.name, String(product.description ?? '').slice(0, 300), product.image_notes,
        productOptions(product).map(variantLabel).join(' ')].join(' ');
      const near = nearOf(product);
      return { product, score: wordScore(analysis, text) + (near <= 16 ? 4 : 0) };
    }).sort((a, b) => b.score - a.score);
    let candidates = ranked.filter((r) => r.score > 0).slice(0, 6);
    // products whose photos LOOK closest (fingerprint shape), even without a shared word: a cropped / compressed /
    // re-photographed shop photo, or a product with a short name ("Tolo Car (888)") the words cannot find
    const lookAlike = withPhotos
      .map((product) => ({ product, near: nearOf(product) }))
      .filter((r) => r.near <= 22)
      .sort((a, b) => a.near - b.near)
      .slice(0, 3);
    for (const near of lookAlike) {
      if (!candidates.some((c) => c.product.id === near.product.id)) candidates.push({ product: near.product, score: 0 });
    }
    candidates = candidates.slice(0, 8);
    if (!candidates.length && withPhotos.length <= 8) candidates = ranked.slice(0, 8);
    if (!candidates.length) return { match: withText({ status: 'none', method: 'ai', ...base, products: [] }), usage };

    const images: Array<{ key: string; image_b64: string; name: string; variant: string; notes: string }> = [];
    const byKey = new Map<string, { product: Product; variant: string | null }>();
    for (const { product } of candidates) {
      const urls = productImages(product);
      const optionUrls = urls.filter((url) => this.variantOf(product, url));
      const plain = urls.filter((url) => !this.variantOf(product, url));
      const pick = [...plain.slice(0, optionUrls.length ? 1 : 2), ...optionUrls.slice(0, 3)].slice(0, 3);
      for (const [index, url] of pick.entries()) {
        if (images.length >= 15) break;
        const b64 = await this.photoB64(url).catch(() => null);
        if (!b64) continue;
        const key = `${product.id}:${index}`;
        const variant = this.variantOf(product, url);
        byKey.set(key, { product, variant });
        images.push({ key, image_b64: b64, name: product.name, variant: variant ?? '', notes: String(product.image_notes ?? '').slice(0, 160) });
      }
    }
    if (!images.length) return { match: withText({ status: 'none', method: 'ai', ...base, products: [] }), usage };
    const compared = await this.post<{ results: Array<{ key: string; same_item: boolean; similarity: number; differences: string }>; usage: PhotoMatchUsage | null }>(
      '/photos/compare', { image_b64: media.data_b64, mime_type: media.mime_type, candidates: images }, 90000);
    if (compared.usage) usage.push(compared.usage);

    // best photo per product
    const perProduct = new Map<number, { product: Product; variant: string | null; same: boolean; similarity: number; differences: string }>();
    for (const row of compared.results ?? []) {
      const hit = byKey.get(row.key);
      if (!hit) continue;
      const id = Number(hit.product.id);
      const current = perProduct.get(id);
      const better = !current || (row.same_item && !current.same) || (row.same_item === current.same && row.similarity > current.similarity);
      if (better) perProduct.set(id, { product: hit.product, variant: hit.variant, same: Boolean(row.same_item), similarity: Number(row.similarity) || 0, differences: row.differences });
    }
    const list = [...perProduct.values()].sort((a, b) => Number(b.same) - Number(a.same) || b.similarity - a.similarity);
    const first = list[0];
    const second = list[1];
    const clearWinner = first && first.same && first.similarity >= SURE
      && (!second || !second.same || second.similarity <= first.similarity - 10);
    if (clearWinner) {
      return { match: { status: 'likely', method: 'ai', ...base, products: [this.entry(first.product, first.similarity, first.variant)] }, usage };
    }
    const close = list.filter((row) => row.same || row.similarity >= CLOSE).slice(0, 3);
    if (close.length) {
      return { match: withText({ status: 'unsure', method: 'ai', ...base, products: close.map((row) => this.entry(row.product, row.similarity, row.variant, row.differences)) }), usage };
    }
    const nearest = list.filter((row) => row.similarity >= 35).slice(0, 2);
    return { match: withText({ status: 'none', method: 'ai', ...base, products: nearest.map((row) => this.entry(row.product, row.similarity, row.variant, row.differences)) }), usage };
  }
}

/** One line for the chat history / a reply to that photo: what the customer's photo was. */
export function photoMatchNote(match: PhotoMatch): string {
  const name = (p: PhotoMatchProduct) => `${p.name}${p.variant ? ` (${p.variant})` : ''} #${p.product_id}`;
  const looks = match.description || match.item;
  switch (match.status) {
    case 'exact': return `customer photo = our product ${name(match.products[0])} (${match.method === 'code' ? 'item code on the photo' : 'our own photo'})`;
    case 'likely': return `customer photo = our product ${name(match.products[0])} (${match.products[0].confidence}% sure)`;
    case 'unsure': return `customer photo (${looks}) – could be: ${match.products.map(name).join(' / ')} – not sure which`;
    case 'not_product': return `customer photo, not a product: ${looks}`;
    default: return `customer photo (${looks}) – no matching product photo (may still be sold – ask the name)${match.products.length ? `; closest: ${match.products.map(name).join(' / ')}` : ''}`;
  }
}
