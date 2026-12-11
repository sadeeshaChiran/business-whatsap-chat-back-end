import { withQuote } from '../common/message-reply';
import { paymentKind } from './payment-kind';
import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AgentRoutingService } from '../agent-routing/agent-routing.service';
import { readChatMedia, isChatMediaKey } from '../bot-admin/chat-media.store';
import { BotChannelUser } from '../bot-admin/entities/bot-channel-user.entity';
import { BotConversation } from '../bot-admin/entities/bot-conversation.entity';
import { BotCustomerNote } from '../bot-admin/entities/bot-customer-note.entity';
import { BotMessage } from '../bot-admin/entities/bot-message.entity';
import { BotOrderItem } from '../bot-admin/entities/bot-order-item.entity';
import { BotOrderStatusHistory } from '../bot-admin/entities/bot-order-status-history.entity';
import { BotOrder } from '../bot-admin/entities/bot-order.entity';
import { PusherService } from '../common/pusher.service';
import { SalesBotHook, type SalesBotInboundEvent } from '../common/sales-bot-hook';
import { Company } from '../company/entities/company.entity';
import { MetaSocialSenderService, socialPlatformOf } from '../integrations/meta/meta-social-sender.service';
import type { SocialPlatform } from '../integrations/meta/meta-social-sender.service';

/**
 * The channel name the AI bot gets. TikTok direct messages work like Instagram ones (no phone number, no files,
 * a reply window), so the bot is told "instagram" for TikTok chats and needs no change; every other channel as before.
 */
const botChannel = (social: SocialPlatform | null): string => (social === 'tiktok' ? 'instagram' : social === 'telegram' || social === 'app' ? 'messenger' : social ?? 'whatsapp');
import { WhatsappProviderFactory } from '../integrations/whatsapp/whatsapp-provider.factory';
import { WhatsappService } from '../integrations/whatsapp/whatsapp.service';
import { Product } from '../products/entities/product.entity';
import type { WhatsappChannel } from '../whatsapp/entities/whatsapp-channel.entity';
import { BotAdminService } from '../bot-admin/bot-admin.service';
import { PlanService } from '../platform/plan.service';
import { TokenQuotaService } from '../platform/token-quota.service';
import { BotAiUsage } from './entities/bot-ai-usage.entity';
import { BotNotification, type BotNotificationKind } from './entities/bot-notification.entity';
import { bookingMinutes, formatMinutes, isFree, nearestFreeTimes, normalizeBookingDate, slotTakenMessage } from './booking-slots';
import { BotBooking } from './entities/bot-booking.entity';
import { BotDeliveryZone } from './entities/bot-delivery-zone.entity';
import { BotService } from './entities/bot-service.entity';
import { SalesBotClient, type SalesBotOrder, type SalesBotResult, type SalesBotTurn } from './sales-bot.client';
import { absoluteProductImage, readOwnProductImage, sniffImage } from '../products/product-images';
import { PhotoMatchService, photoMatchNote, type PhotoMatch } from './photo-match';
import { StockService } from '../reports/stock';
import { DemandService } from '../reports/reports';
import { SalesBotContextService, sriLankaNow, optionWeight, photoOption, productImages, productOptions, productSizeCharts, productWeight, variantLabel, variantPrice } from './sales-bot-context.service';
import { asksForSizeChart, botAsksSize, sizeChartPicks } from './size-chart';
import { splitOrderPhones } from './order-phones';
import { cleanOrderDetails, mergeOrderDetails, orderDetailsNote, type OrderDetail } from './order-details';
import { findZone, hasWeightRule, orderDeliveryFee } from './delivery-fee';
import { askedPhotoOptions, choosePhotos, variantPhotoOptions, wantsAllPhotos } from './photo-choice';
import { FOLLOWUP_WINDOW_HOURS, isDaytime, planFollowUp } from './follow-up';
import { fillOrderNo, orderNo } from '../bot-admin/order-number';
import { readTrainingFile, takeFileCodes, type TrainingFile } from '../bot-admin/training-files';

type PricedItem = {
  product_id: number; variant_id: number | null; product_name: string; variant_name: string;
  quantity: number; unit_price: number; total_price: number;
  /** kg per unit (variant weight, else product weight; 0 when not set) */
  weight_kg: number;
};
type PendingOrder = {
  /** special notes said before the order was saved – written into the order note when it is saved */
  notes?: string[];
  /** the customer was asked "order #N again or a new one?" for this placed order – asked once, then their answer counts */
  same_as_asked?: number;
  items: PricedItem[]; subtotal: number; delivery_area: string | null; total_weight_kg: number;
  delivery_fee: number | null; total: number;
  customer_name: string; customer_phone: string; address: string; payment_method: string; summary_shown: boolean;
  /** more numbers the customer gave (many shops ask for two – for the courier) */
  other_phones?: string[];
  /** the shop's own details form, filled (goes into the order note) */
  details?: OrderDetail[];
};
/** memory = short notes the bot keeps about this customer (older parts of the chat). handoff_at = last hand-over (unix s). */
type BotSession = { language?: string; pending_order?: PendingOrder | null; memory?: string; handoff_at?: number };
/** Splits a bot reply into at most 3 WhatsApp messages at empty lines (extra parts join the last one). */
/** The chat before message beforeId, as the bot sees it (also used by the bot-eval test runner). */
export async function chatHistory(messageRepository: Repository<BotMessage>, conversationId: number, beforeId: number): Promise<SalesBotTurn[]> {
  const rows = await messageRepository
    .createQueryBuilder('m')
    .where('m.conversation_id = :conversationId', { conversationId })
    .andWhere('m.id < :beforeId', { beforeId })
    .orderBy('m.id', 'DESC')
    // the last messages, cut to a text budget below (bots often answer in several bubbles, so 20 rows was only a few
    // customer turns and the bot "forgot" what was said a minute ago); older facts live in CHAT MEMORY,
    // ORDER IN PROGRESS and OPEN ORDERS, which are sent with every message
    .limit(HISTORY_ROWS)
    .getMany();
  const turns = mergePhotoTurns(rows.reverse().map((row) => {
    const caption = PLACEHOLDER.test(row.content.trim()) ? '' : row.content;
    // a photo says what it was: the customer's photo → the product it matched; the bot's photo → its label
    const content = row.message_type === 'image'
      ? `[photo${row.media_note && row.direction === 'inbound' ? `: ${row.media_note}` : ''}] ${caption}`.trim()
      : row.message_type === 'voice' ? (row.transcript ? `[voice note: "${String(row.transcript).slice(0, 400)}"]` : '[voice note]')
      : row.media_note && row.direction === 'inbound' ? `${row.content}\n[the customer ${row.media_note}]` : row.content;
    if (row.direction === 'inbound') return { role: 'customer' as const, text: content ? withQuote(row, content.slice(0, 900)) : content };
    const isBot = ['sales_bot', 'bot', 'meta_bot', 'n8n'].includes(String(row.source ?? ''));
    return { role: isBot ? ('bot' as const) : ('agent' as const), text: content.length > 900 ? `${content.slice(0, 900)}…` : content };
  }).filter((turn) => turn.text));
  // newest first: keep turns until the text budget is used (at least 8), then put them back in order
  let budget = HISTORY_CHARS;
  const kept: SalesBotTurn[] = [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const size = Math.min(turns[i].text.length, 900) + 20;
    if (kept.length >= 8 && budget - size < 0) break;
    budget -= size;
    kept.push(turns[i]);
  }
  return kept.reverse();
}

const PHOTO_LABEL = /^(?:\[photo\]\s*)?📷\s*/u;
/**
 * The bot's photo bubbles ("📷 Chérie Bow T-Shirt – Pink – Rs 1,590" × 15) become ONE line in the history:
 * "[photos sent ×15] 📷 Chérie Bow T-Shirt – Pink, Purple … – Rs 1,590" – the AI still knows what was shown, and the text
 * budget keeps real messages instead of photo labels (Moodlift: 59 % of the rows were labels).
 */
export function mergePhotoTurns(turns: SalesBotTurn[]): SalesBotTurn[] {
  if (process.env.SALES_BOT_MERGE_PHOTOS === '0') return turns;   // off: every photo label as its own line (for tests)
  const out: SalesBotTurn[] = [];
  let run: SalesBotTurn[] = [];
  const flush = () => {
    if (run.length < 2) { out.push(...run); run = []; return; }
    const groups = new Map<string, { variants: string[]; prices: string[] }>();
    for (const turn of run) {
      const parts = turn.text.replace(PHOTO_LABEL, '').split(/\s+[–-]\s+/).map((part) => part.trim()).filter(Boolean);
      const price = parts.length > 1 && /^(?:Rs|රු)/i.test(parts[parts.length - 1]) ? parts.pop()! : '';
      const name = parts.shift() ?? '';
      const group = groups.get(name) ?? { variants: [], prices: [] };
      const variant = parts.join(' – ');
      if (variant && !group.variants.includes(variant)) group.variants.push(variant);
      if (price && !group.prices.includes(price)) group.prices.push(price);
      groups.set(name, group);
    }
    // kept as "📷 <name> – <colours> – Rs …": the bot finds the products already shown in the chat by this pattern
    const lines = [...groups].map(([name, g]) => `📷 ${name}${g.variants.length ? ` – ${g.variants.join(', ')}` : ''}${g.prices.length ? ` – ${g.prices.join(' / ')}` : ''}`);
    // starts with "[photo": the bot's repeat check skips photo lines (a 2nd photo set is not "the same answer again")
    out.push({ role: run[0].role, text: `[photos sent ×${run.length}] ${lines.join(' | ')}` });
    run = [];
  };
  for (const turn of turns) {
    if (turn.role !== 'customer' && PHOTO_LABEL.test(turn.text) && (!run.length || run[0].role === turn.role)) { run.push(turn); continue; }
    flush();
    if (turn.role !== 'customer' && PHOTO_LABEL.test(turn.text)) { run.push(turn); continue; }
    out.push(turn);
  }
  flush();
  return out;
}

export function splitReply(text: string, maxParts = 3): string[] {
  const parts = String(text ?? '').split(/\n[ \t]*\n+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length <= maxParts) return parts.length ? parts : [];
  return [...parts.slice(0, maxParts - 1), parts.slice(maxParts - 1).join('\n')];
}

/** intent is stored on the bot message, e.g. "lead,handoff" (one reply can do several things). */
type Outcome = { intent: string | null; replyOverride: string | null; invoiceOrderIds: number[]; invoiceBookingIds?: number[]; unavailableItem?: string | null };
type LeadStage = 'new' | 'contacted' | 'qualified' | 'proposal' | 'won' | 'lost';
const LEAD_RANK: Record<LeadStage, number> = { new: 0, contacted: 1, qualified: 2, proposal: 3, won: 4, lost: 4 };

export const BOT_SOURCE = 'sales_bot';

/**
 * Chat memory grows by the NEW facts the AI sends (it no longer rewrites the whole memory every time = fewer output
 * tokens). Newest facts last; the oldest are dropped past 600 characters. An old-style full memory (it starts with the
 * current memory) simply replaces it.
 */
export function mergeMemory(current: string | undefined, add: string): string {
  const old = String(current ?? '').trim();
  const next = add.trim();
  if (!next) return old;
  if (!old || next.startsWith(old.slice(0, 40)) || next.includes(old)) return next.slice(-600);
  if (old.includes(next)) return old;
  let merged = `${old}${/[.;!?]$/.test(old) ? '' : '.'} ${next}`;
  while (merged.length > 600 && merged.includes('. ')) merged = merged.slice(merged.indexOf('. ') + 2);
  return merged.slice(-600);
}

/** "get_product,delivery_fee" – which lookups made an AI reply need extra calls (for the cost report). */
function usageTools(tools: unknown): string {
  const names = (Array.isArray(tools) ? tools : []).map((t) => String((t as { name?: string })?.name ?? t)).filter((n) => n && n !== 'send_reply');
  return names.join(',').slice(0, 300);
}
const PLACEHOLDER = /^\[[^\]]*\]$/;
/** What the AI reads for a customer message WhatsApp / Meta did not share with us. */
export const UNSEEN_MESSAGE = '[the customer sent a message WhatsApp does not show us – usually their first message after clicking an ad or a post. '
  + 'Do NOT say it was deleted, unavailable or unsupported. We do not know which ad or product it was, so do not guess. '
  + 'Reply as to a new customer who wants details: greet them in the shop\'s first-reply language and ask which product / service they saw '
  + '(when the shop has only a few, name them in ONE short line). Do NOT send photos or full details of several products now – leave '
  + 'photo_product_ids empty; send the photos and details of the one they choose in the next reply]';
/** Chat history sent to the bot with every message: at most this many messages and about this much text. */
// 60 rows: the photo bubbles become one line, so the text budget (not the row count) decides how much is sent
const HISTORY_ROWS = Number(process.env.SALES_BOT_HISTORY_ROWS) || 60;
// 6,000 characters (was 9,000): Sinhala text is ~1 token per character, so this saves ~2–3k tokens on a long chat
const HISTORY_CHARS = Number(process.env.SALES_BOT_HISTORY_CHARS) || 6000;

/** One product whose photos the bot sends; skipIfSentWithinMin = do not repeat a photo sent this recently. */
type PhotoPick = { id: number; variant?: string | null; variantId?: number; skipIfSentWithinMin: number; /** an order line: its own option's photo */ orderLine?: boolean; /** order line: its own option + price on the label */ linePrice?: number;
  /** only found by its name in the reply (the AI did not choose it): one photo */ auto?: boolean };

/** "📷 Cotton Romper Set (3 pcs) – Red – Rs 2,500": the label sent with a product photo. */
/**
 * Which product photos to send, in order: what the customer's photo matched (sure → that product; not sure → the
 * 2-3 closest, one photo each, so the customer can point at the right one), then what the AI chose, then products
 * named in the reply. A photo already sent in the last minutes is not repeated.
 */
export function photoPicks(matches: PhotoMatch[], chosen: number[], auto: number[], chosenVariants: Array<{ product_id: number; variant_id: number }> = []): PhotoPick[] {
  const picks: PhotoPick[] = [];
  for (const match of matches) {
    // the customer sent OUR photo of a product (exact): they already have it – no photo back. A likely / unsure match
    // gets our photo once (to confirm which one), not again every time they send photos (3 hours)
    if (match.status === 'likely' && match.products[0]) {
      picks.push({ id: match.products[0].product_id, variant: match.products[0].variant, skipIfSentWithinMin: 180 });
    } else if (match.status === 'unsure') {
      for (const product of match.products.slice(0, 3)) picks.push({ id: product.product_id, variant: product.variant, skipIfSentWithinMin: 180 });
    }
  }
  const autoSet = new Set(auto);
  // an option the customer asked to see ("the blue one") goes first – only that option's photo is sent
  // no "already sent" rule: a product talked about again gets its photos again (only not twice within 30 seconds –
  // the same burst / a retried reply). Several chosen colours of one product ("brown 2, black 2") → a photo of each.
  for (const v of chosenVariants) if (!picks.some((p) => p.id === v.product_id && (p.variantId === undefined || p.variantId === v.variant_id))) picks.push({ id: v.product_id, variantId: v.variant_id, skipIfSentWithinMin: 0.5 });
  for (const id of chosen) if (!autoSet.has(id) && !picks.some((p) => p.id === id)) picks.push({ id, skipIfSentWithinMin: 0.5 });
  for (const id of auto) if (!picks.some((p) => p.id === id)) picks.push({ id, skipIfSentWithinMin: 0.5, auto: true });
  return picks;
}

/** The customer asks to see photos now ("ewanna", "photo ekak", "pennanna", "send pics"). */
/** A customer message that is probably complete: a question, a photo / voice note, or a full sentence (6+ words). */
export function looksFinished(text: string, type = ''): boolean {
  if (['image', 'voice', 'audio', 'video', 'document'].includes(type)) return true;
  const t = text.trim();
  if (!t) return false;
  return /[?？]\s*$/.test(t) || t.split(/\s+/).length >= 6;
}

export function asksForPhotos(text: string): boolean {
  return /\b(photos?|pics?|pictures?|images?|ewanna|evanna|ewannako|evannako|pennanna|pennannako|balanna|send)\b|(ෆොටෝ|පින්තූර|එවන්න|පෙන්නන්න|படம்|அனுப்பு)/i.test(text);
}

/** Removes "👇" / "me thiyenne 👇" pointers when no photo was sent with the reply. */
const PHOTO_WORD = /photo|pic|image|ෆොටෝ|ඡායාරූප|පින්තූර|படம்|போட்டோ/i;
const SENT_WORD = /එවන්නම්|එව්වා|එවලා|එවුවා|යවන්නම්|ewannam|evannam|ewwa|ewala|sending|sent|send you|here (?:is|are)|මෙන්න|අනுப்பு|அனுப்பி/i;

/** The reply says photos are sent / coming ("photos මෙන්න", "photos ewwa", "here are the photos"). */
export function promisesPhotos(text: string): boolean {
  return String(text ?? '').split(/\n|(?<=[.!?])\s+/).some((part) => PHOTO_WORD.test(part) && SENT_WORD.test(part)) || /[👇⬇️]/u.test(String(text ?? ''));
}

/** "monada thiyenne", "mona mona badu thiyenawada", "what do you have", "price list" – what the shop has in general. */
export function asksWhatYouHave(text: string): boolean {
  const t = String(text ?? '').toLowerCase();
  if (/colou?rs?|paata|pata\b|පාට|size|සයිස්|sizes|chart/.test(t)) return false;   // colours / sizes of a product, not the whole shop
  return /\b(mo?a?n[ao]?d?a?|mona\s*mona|monawa?da?)\s*(badu\s*)?(thiyenne|tiyenne|thiyenawada|thiyenawa|thiyanne)\b|\bwhat\s+(do\s+you|you)\s+(have|sell)|\bprice\s*list|\bitems?\s*(mokakda|monawada)|මොනවද\s*තියෙන්නේ|මොනවා\s*තියෙනවද|என்ன\s*இருக்கு/.test(t);
}

/** The customer asks what there is to see ("colors monada thiyenne", "design monawada", "anith paata"). */
export function asksAboutOptions(text: string): boolean {
  return /\b(colou?rs?|colors|paata|pata|designs?|anith|other|options?)\b|පාට|ඩිසයින්|நிற/i.test(String(text ?? ''));
}

/** No photo went out: no "👇", and no sentence that says photos are sent / coming ("photos දැන් එවන්නම්").
 * sayNone = false when the product HAS photos (they were only not sent again) – then never "no photo in the system". */
export function withoutPhotoPointer(text: string, language = '', sayNone = true): string {
  const plain = text.replace(/[ \t]*[👇⬇️👉]+/gu, '').replace(/[ \t]+\n/g, '\n').trim();
  let removed = false;
  const left = plain.split('\n').map((line) => line.split(/(?<=[.!?])\s+/).filter((part) => {
    const promise = PHOTO_WORD.test(part) && SENT_WORD.test(part);
    removed ||= promise;
    return !promise;
  }).join(' ')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!removed) return plain;
  if (!sayNone) return left;
  const none = language === 'english' ? 'Sorry, there is no photo of it in our system right now.'
    : language === 'tamil' ? 'மன்னிக்கவும், இதன் படம் இப்போது எங்கள் system-ல் இல்லை.'
    : 'අනේ sorry, ඒකේ photo එකක් දැනට system එකේ නෑ.';
  return left ? `${none} ${left}` : none;
}

export function photoLabel(product: Pick<Product, 'name' | 'price'>, variant: string | null, optionPrice?: number | null): string {
  const price = Number(optionPrice ?? product.price);
  return `📷 ${product.name}${variant ? ` – ${variant}` : ''}${Number.isFinite(price) && price > 0 ? ` – Rs ${price.toLocaleString('en-US')}` : ''}`;
}
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;

/** The customer confirmed an order that is already placed: no second order, just say so. */
export function alreadyPlacedMessage(language: string, orderId: number): string {
  if (language === 'sinhala') return `ඔයාගේ order එක (#${orderId}) දැනටමත් ලැබිලා තියෙන්නේ ✅ අපි ඒක එවනවා 😊 වෙනසක් ඕනේ නම් කියන්න. වෙනම තව order එකක් නම් "අලුත් order එකක්" කියන්න.`;
  if (language === 'sinhala_latin') return `Oyage order eka (#${orderId}) dan labila thiyenne ✅ Api eka ewanawa 😊 Wenasak one nam kiyanna. Wenama thawa order ekak nam "aluth order ekak" kiyanna.`;
  if (language === 'tamil') return `உங்கள் order (#${orderId}) ஏற்கனவே பதிவு செய்யப்பட்டுள்ளது ✅ ஏதாவது மாற்ற வேண்டுமா என்று சொல்லுங்கள். தனி புதிய order என்றால் "புதிய order" என்று சொல்லுங்கள்.`;
  return `Your order (#${orderId}) is already placed ✅ We will send it 😊 Tell us if you want to change anything. For a separate new order, just say "new order".`;
}

/** The earlier order is already being packed: the change went to the team as a note. */
export function changeNotedMessage(language: string, no: string): string {
  if (language === 'sinhala') return `ඔයාගේ order #${no} එකට මේ වෙනස්කම් අපේ team එකට දැනුම් දුන්නා ✅ ඔවුන් update කරලා confirm කරයි 😊`;
  if (language === 'sinhala_latin') return `Oyage order #${no} ekata me wenaskam api team ekata kiwwa ✅ Eyala update karala confirm karai 😊`;
  if (language === 'tamil') return `உங்கள் order #${no} க்கான மாற்றங்களை எங்கள் குழுவுக்கு தெரிவித்தோம் ✅ அவர்கள் புதுப்பித்து உறுதிப்படுத்துவார்கள் 😊`;
  return `We passed these changes for your order #${no} to our team ✅ They will update it and confirm 😊`;
}

/** "aluth order ekak", "thawa ekak", "wenama order", "new order", "another one": the customer wants a second order. */
export const WANTS_NEW_ORDER = /(?:aluth|alut|aluthin|අලුත්|අලුතින්|wenama|venama|වෙනම|thawa|tawa|තව|deweni|දෙවෙනි|2nd|second|another|new|separate|புதிய)\s*(?:order|ඕඩර්|ඇණවුම|ekak|එකක්|one)/i;

/** Items compared by product, option and quantity. */
export function itemsKey(rows: Array<{ product_id?: unknown; variant?: unknown; quantity?: unknown }>): string {
  return rows.map((row) => `${Number(row.product_id ?? 0)}|${String(row.variant ?? '').trim().toLowerCase()}|${Number(row.quantity ?? 0)}`).sort().join(';');
}

/** After a change of a placed order: the AI's short line (without any amounts it worked out itself) + the saved order. */
export function changedOrderMessage(language: string, lead: string,
  order: { id: number; order_no?: number | null; items: Array<{ quantity: number; product_name: string; variant_text: string | null; total_price: number }>; fee: number | null; total: number }): string {
  const money = /(rs\.?|රු\.?|ரூ\.?|lkr)\s*[\d,]+|[\d,]{3,}\s*(\/-|රු)|total|එකතුව|மொத்தம்|delivery\s*free|free\s*delivery/i;
  const kept = lead.split('\n').map((line) => line.trim()).filter((line) => line && !money.test(line)).join('\n').slice(0, 300);
  const title = language === 'sinhala' || language === 'sinhala_latin' ? `Order #${orderNo(order)} – අලුත් විස්තර:` : language === 'tamil' ? `Order #${orderNo(order)} – புதிய விவரம்:` : `Order #${orderNo(order)} – updated:`;
  const lines = order.items.map((item) => `${item.quantity} x ${item.product_name}${item.variant_text ? ` (${item.variant_text})` : ''} – ${rs(item.total_price)}`);
  if (order.fee != null) lines.push(`Delivery: ${order.fee ? rs(order.fee) : 'FREE'}`);
  lines.push(`Total: ${rs(order.total)}`);
  return [kept, [title, ...lines].join('\n')].filter(Boolean).join('\n\n');
}

/** What the customer sees on the invoice: items, prices, total, name, address and phone. */
export function orderFingerprint(order: { total_amount?: unknown; delivery_fee?: unknown; customer_name?: unknown; address?: unknown; customer_phone?: unknown },
  items: Array<{ product_id?: unknown; product_name?: unknown; variant_text?: unknown; quantity?: unknown; unit_price?: unknown }>): string {
  const lines = items.map((item) => [item.product_id, item.product_name, item.variant_text ?? '', Number(item.quantity), Number(item.unit_price)].join('|')).sort();
  return JSON.stringify([lines, Number(order.total_amount ?? 0), Number(order.delivery_fee ?? 0),
    String(order.customer_name ?? '').trim(), String(order.address ?? '').trim(), String(order.customer_phone ?? '').trim()]);
}

/** Sent instead of the AI text when a confirmed order needs a human check. */
function holdMessage(language: string): string {
  if (language === 'sinhala') return 'පොඩ්ඩක් ඉන්න, අපේ team එක ඔයාගේ order එක check කරලා ඉක්මනින්ම confirm කරනවා.';
  if (language === 'tamil') return 'கொஞ்சம் பொறுங்கள், எங்கள் குழு உங்கள் ஆர்டரை சரிபார்த்து விரைவில் உறுதிப்படுத்தும்.';
  if (language === 'sinhala_latin') return 'Poddak inna, ape team eka oyage order eka check karala ikmanatama confirm karanawa.';
  return 'One moment please, our team is checking your order and will confirm it shortly.';
}

/** Sent when the customer tries to order something that is not available right now. */
function unavailableMessage(language: string, item: string): string {
  if (language === 'sinhala') return `සමාවෙන්න, ${item} දැනට ලබා ගත නොහැක. වෙන එකක් බලමුද?`;
  if (language === 'tamil') return `மன்னிக்கவும், ${item} தற்போது கிடைக்கவில்லை. வேறு ஏதாவது பார்க்கலாமா?`;
  if (language === 'sinhala_latin') return `Sorry, ${item} dan available naha. Wena ekak balamuda?`;
  return `Sorry, ${item} is not available right now. Would you like to choose something else?`;
}

/** Sent when an order change could not be applied automatically. */
function changeHoldMessage(language: string): string {
  if (language === 'sinhala') return 'ඔයාගේ වෙනස අපි සටහන් කරගත්තා. අපේ team එක check කරලා ඉක්මනින්ම confirm කරනවා.';
  if (language === 'tamil') return 'உங்கள் மாற்றத்தை குறித்துக்கொண்டோம். எங்கள் குழு சரிபார்த்து விரைவில் உறுதிப்படுத்தும்.';
  if (language === 'sinhala_latin') return 'Oyage wenasa api note kara gaththa. Ape team eka check karala ikmanatama confirm karanawa.';
  return 'We noted your change. Our team will check it and confirm shortly.';
}

const stamp = () => new Date().toISOString().slice(0, 16).replace('T', ' ');
const rs = (value: number) => `Rs ${Number(value || 0).toLocaleString('en-LK', { maximumFractionDigits: 2 })}`;

/** An option name as a sorted word set: "XL / White" = "white xl" (the label part "Colour:" / "Size:" ignored). */
export function optionKey(text: string): string {
  return String(text ?? '').toLowerCase().replace(/\b(colou?r|size|pack|type|style)\s*:/g, ' ')
    .split(/[^a-z0-9\u0D80-\u0DFF\u0B80-\u0BFF.]+/).filter(Boolean).sort().join(' ');
}

const SIZE_ALIAS: Record<string, string> = { xxl: '2xl', xxxl: '3xl', xxxxl: '4xl', xxxxxl: '5xl' };
/** The one option whose words include every word the AI wrote ("2XL" = "XXL"); -1 when none or more than one fit. */
export function looseOptionIndex(labels: string[], wanted: string): number {
  const words = (text: string) => optionKey(text).split(' ').filter(Boolean).map((w) => SIZE_ALIAS[w] ?? w);
  const want = words(wanted);
  if (!want.length) return -1;
  const hits = labels.map((label, i) => ({ i, set: new Set(words(label)) })).filter(({ set }) => want.every((w) => set.has(w)));
  return hits.length === 1 ? hits[0].i : -1;
}

/** Words of a product name ("Brand X Cotton Shirt (L) 2 Pcs" → brand, x, cotton, shirt, l, 2, pcs). */
export function nameWords(name: string): string[] {
  // "Diapper" = "diaper", "pants" = "pant": typos and plurals in shop product names don't matter
  return [...new Set(String(name ?? '').toLowerCase().split(/[^a-z0-9\u0D80-\u0DFF\u0B80-\u0BFF]+/).filter(Boolean)
    .map((w) => w.replace(/([a-z])\1+/g, '$1').replace(/(?<=[a-z]{3})(es|s)$/, '')))];
}
/** Share of the words of `a` that are also in `b` (0-1). */
export function nameMatch(a: string, b: string): number {
  const wa = nameWords(a);
  const wb = new Set(nameWords(b));
  return wa.length ? wa.filter((w) => wb.has(w)).length / wa.length : 0;
}

/** The AI's text says "here is the order summary" (any language): the real summary must come with it. */
// also "order එකේ විස්තර මෙන්න", "ඇණවුමේ විස්තර මෙන්න", "here is your order:" (Moodlift 27 Nov: that line went out with no summary)
export const SUMMARY_WORDS = /summary|සාරාංශ|order (?:එක|eka) (?:මෙන්න|mehemai|methana|මෙහෙමයි|මෙතන)|(?:ඕඩර්|ඇණවුම) එක (?:මෙන්න|මෙහෙමයි)|(?:මෙන්න|meka thamai|mehemai) (?:order|ඕඩර්)|order details|ஆர்டர் விவர|சுருக்கம்|(?:order|ඕඩර්) (?:එකේ|eke|ekē) (?:සම්පූර්ණ |sampurna )?(?:විස්තර|wisthara|vistara|details)|ඇණවුම(?:ේ)? (?:සම්පූර්ණ )?(?:විස්තර )?මෙන්න|ඔබේ ඇණවුම මෙන්න|සම්පූර්ණ විස්තර (?:ටික )?මෙන්න|here(?:'s| is) (?:your |the )?(?:full |updated )?order\b/i;

/** The customer already has this order (placed today): the same again, or a new one? */
export function sameOrderMessage(language: string, no: string, items: string): string {
  if (language === 'sinhala') return `ඔයාගේ order #${no} එක (${items}) දැනටමත් දාලා තියෙන්නේ 😊 මේ ඒ order එකමද, නැත්නම් වෙනම අලුත් order එකක්ද?`;
  if (language === 'tamil') return `உங்கள் ஆர்டர் #${no} (${items}) ஏற்கனவே பதிவு செய்யப்பட்டுள்ளது 😊 இது அதே ஆர்டரா, அல்லது தனி புதிய ஆர்டரா?`;
  if (language === 'sinhala_latin') return `Oyage order #${no} eka (${items}) dan dala thiyenne 😊 Me e order ekama da, nathnam wenama aluth order ekak da?`;
  return `Your order #${no} (${items}) is already placed 😊 Is this the same order, or a new separate one?`;
}

/** Asks for the details an order still needs (instead of switching the bot off). */
function askMissingMessage(language: string, missing: string[]): string {
  const want = missing.join(', ');
  if (language === 'sinhala') return `Order එක confirm කරන්න කරුණාකර ${want} එවන්නකෝ.`;
  if (language === 'tamil') return `ஆர்டரை உறுதிப்படுத்த தயவுசெய்து ${want} அனுப்புங்கள்.`;
  if (language === 'sinhala_latin') return `Order eka confirm karanna karunakara ${want} evanna.`;
  return `To confirm your order, please send your ${want}.`;
}

/** The order so far (before the customer's details are in): items, prices, total, and what is still needed. */
function cartMessage(language: string, order: { items: Array<{ quantity: number; product_name: string; variant_name: string; total_price: number }>;
  delivery_area: string | null; delivery_fee: number | null; subtotal: number; total: number }, missing: string[]): string {
  const lines = order.items.map((item) => `${item.quantity} x ${item.product_name}${item.variant_name ? ` (${item.variant_name})` : ''} – ${rs(item.total_price)}`);
  if (order.delivery_fee != null) lines.push(`Delivery${order.delivery_area && order.delivery_area !== '*' ? ` (${order.delivery_area})` : ''}: ${rs(order.delivery_fee)}`);
  lines.push(`Total: ${rs(order.delivery_fee != null ? order.total : order.subtotal)}${order.delivery_fee == null ? ' + delivery' : ''}`);
  const want = missing.join(', ');
  const ask = language === 'sinhala' ? `Order එක එවන්න ඔයාගේ ${want} එවන්නකෝ.`
    : language === 'tamil' ? `ஆர்டரை அனுப்ப உங்கள் ${want} அனுப்புங்கள்.`
    : language === 'sinhala_latin' ? `Order eka ewanna oyage ${want} ewannako.` : `To send the order, please share your ${want}.`;
  return `${lines.join('\n')}\n\n${ask}`;
}

/** The order summary written by the backend (real prices): on every summary turn, and when the bot skipped it. */
function summaryMessage(language: string, order: { items: Array<{ quantity: number; product_name: string; variant_name: string; total_price: number }>;
  delivery_area: string | null; delivery_fee: number | null; total: number; customer_name: string; address: string; customer_phone: string; payment_method: string; other_phones?: string[] }): string {
  const lines = order.items.map((item) => `${item.quantity} x ${item.product_name}${item.variant_name ? ` (${item.variant_name})` : ''} – ${rs(item.total_price)}`);
  lines.push(order.delivery_fee == null ? 'Delivery: to be confirmed' : `Delivery${order.delivery_area && order.delivery_area !== '*' ? ` (${order.delivery_area})` : ''}: ${rs(order.delivery_fee)}`);
  lines.push(`Total: ${rs(order.total)}`);
  lines.push([order.customer_name, order.address, [order.customer_phone, ...(order.other_phones ?? [])].filter(Boolean).join(' / ')].filter(Boolean).join(', '));
  lines.push(`Payment: ${order.payment_method}`);
  const ask = language === 'sinhala' ? 'Order එක confirm කරන්නද?' : language === 'tamil' ? 'ஆர்டரை உறுதிப்படுத்தவா?'
    : language === 'sinhala_latin' ? 'Order eka confirm karannada?' : 'Shall I confirm the order?';
  return `${lines.join('\n')}\n\n${ask}`;
}

/** Sent when the bot itself failed, so the customer is never left without an answer. */
function sorryMessage(language: string): string {
  if (language === 'sinhala') return 'සමාවෙන්න, අපේ team එකේ කෙනෙක් ඉක්මනින්ම ඔයාට reply කරනවා.';
  if (language === 'tamil') return 'மன்னிக்கவும், எங்கள் குழுவில் ஒருவர் விரைவில் பதிலளிப்பார்.';
  if (language === 'sinhala_latin') return 'Samawenna, ape team eke kenek ikmanatama reply karanawa.';
  return 'Sorry, one of our team will reply to you shortly.';
}

export function planAllowsBot(company: Pick<Company, 'plan'> | null | undefined): boolean {
  const plan = String(company?.plan ?? '').trim().toLowerCase();
  return plan === 'free' || plan.startsWith('free ');
}

/**
 * The sales bot for WhatsApp:
 *  inbound message → wait a few seconds (combine quick messages) → Python bot → send reply
 *  → save orders (re-priced from the products table), bookings, leads, or hand the chat to a person.
 */
/** Which order this answer is about. "ow confirm" to the summary: the AI (or the bot's own guard) may send confirm_order
 * without the items – the customer agreed to the order in progress, so it is confirmed with those items (before, this
 * was dropped: nothing was saved while the bot said "order eka satahan kara gaththa"). Summary not shown yet ->
 * handleOrder shows the real summary first. The AI talks about the summary but sent no order -> the order in progress. */
export function orderToHandle(result: { reply?: string; order?: SalesBotOrder | null }, pendingNow?: PendingOrder | null): SalesBotOrder | null {
  const pendingItems = () => (pendingNow?.items ?? []).map((item) => ({ product_id: item.product_id, variant_id: item.variant_id, variant_name: item.variant_name, quantity: item.quantity }));
  if (result.order?.items?.length) return result.order;
  if (result.order?.confirm_order && pendingNow?.items?.length) return { ...result.order, items: pendingItems() } as SalesBotOrder;
  if (SUMMARY_WORDS.test(String(result.reply ?? '')) && pendingNow?.items?.length && !result.order?.confirm_order) {
    return { items: pendingItems(),
      customer_name: pendingNow.customer_name, customer_phone: pendingNow.customer_phone, address: pendingNow.address,
      delivery_area: pendingNow.delivery_area, payment_method: pendingNow.payment_method, summary_shown: true } as SalesBotOrder;
  }
  return null;
}

/** more than this of one item in one bot order = surely a misread number → the bot asks again */
export const MAX_BOT_QUANTITY = 50;

@Injectable()
export class SalesBotEngineService implements OnModuleInit {
  private readonly logger = new Logger(SalesBotEngineService.name);
  private readonly timers = new Map<number, NodeJS.Timeout>();
  private readonly running = new Set<number>();
  /** Conversations from the Customer simulator: never send to WhatsApp. */
  private readonly simulated = new Set<number>();

  /** Customer photo → product (optional so unit tests can build the engine without it). */
  @Optional() @Inject(PhotoMatchService) private readonly photoMatcher?: PhotoMatchService;
  /** Stock counting (orders take stock out) and the product demand report – optional, they never change a reply. */
  @Optional() @Inject(StockService) private readonly stock?: StockService;
  @Optional() @Inject(DemandService) private readonly demand?: DemandService;

  constructor(
    @InjectRepository(Company) private readonly companyRepository: Repository<Company>,
    @InjectRepository(BotConversation) private readonly conversationRepository: Repository<BotConversation>,
    @InjectRepository(BotChannelUser) private readonly channelUserRepository: Repository<BotChannelUser>,
    @InjectRepository(BotMessage) private readonly messageRepository: Repository<BotMessage>,
    @InjectRepository(BotOrder) private readonly orderRepository: Repository<BotOrder>,
    @InjectRepository(BotOrderItem) private readonly orderItemRepository: Repository<BotOrderItem>,
    @InjectRepository(BotOrderStatusHistory) private readonly orderHistoryRepository: Repository<BotOrderStatusHistory>,
    @InjectRepository(BotCustomerNote) private readonly noteRepository: Repository<BotCustomerNote>,
    @InjectRepository(Product) private readonly productRepository: Repository<Product>,
    @InjectRepository(BotService) private readonly serviceRepository: Repository<BotService>,
    @InjectRepository(BotDeliveryZone) private readonly zoneRepository: Repository<BotDeliveryZone>,
    @InjectRepository(BotBooking) private readonly bookingRepository: Repository<BotBooking>,
    @InjectRepository(BotAiUsage) private readonly usageRepository: Repository<BotAiUsage>,
    @InjectRepository(BotNotification) private readonly notificationRepository: Repository<BotNotification>,
    private readonly contextService: SalesBotContextService,
    private readonly client: SalesBotClient,
    private readonly agentRoutingService: AgentRoutingService,
    private readonly whatsappService: WhatsappService,
    private readonly providerFactory: WhatsappProviderFactory,
    private readonly pusherService: PusherService,
    private readonly botAdminService: BotAdminService,
    private readonly planService: PlanService,
    private readonly tokenQuota: TokenQuotaService,
    private readonly socialSender: MetaSocialSenderService,
  ) {}

  onModuleInit() {
    if (!SalesBotClient.isConfigured()) {
      this.logger.log('SALES_BOT_URL not set: the Python sales bot is off (n8n keeps handling bot replies).');
      return;
    }
    SalesBotHook.register((event) => this.onInbound(event));
    this.logger.log(`Python sales bot active at ${SalesBotClient.baseUrl()}`);
    const tick = Number(process.env.SALES_BOT_FOLLOWUP_TICK_MS ?? 60_000) || 60_000;
    setInterval(() => void this.runDueFollowUps(), tick).unref();
    setInterval(() => void this.runBotBackOn(), Math.max(tick, 5 * 60_000)).unref();
  }

  private botBackOnBusy = false;

  /**
   * Setting "switch the bot back on by itself" (bot_auto_on_hours): the bot was switched off in a chat and the
   * customer's last message has waited that many hours with no reply from anyone -> the bot is on again for that
   * customer. Under 24 hours it answers the waiting message now; from 24 hours WhatsApp / Messenger allow no
   * normal reply, so it answers the customer's next message. Only chats that started waiting in the last day
   * (no mass switch-on of very old chats when the setting is first turned on).
   */
  async runBotBackOn(now = new Date()) {
    if (this.botBackOnBusy) return [];
    this.botBackOnBusy = true;
    try {
      const rows: Array<{ conversation_id: number; channel_user_id: number; company_id: number; hours: number; last_in: Date }> =
        await this.conversationRepository.query(`
          SELECT c.id AS conversation_id, cu.id AS channel_user_id, cu.company_id, s.bot_auto_on_hours AS hours, li.last_in
            FROM bot_sales_settings s
            JOIN bot_channel_user cu ON cu.company_id = s.company_id AND cu.bot_enabled = FALSE AND COALESCE(cu.system_kind, '') <> 'system'
                                    AND COALESCE(cu.bot_off_forever, FALSE) = FALSE
            JOIN bot_conversation c ON c.bot_channel_user_id = cu.id AND c.status <> 'closed'
            JOIN LATERAL (SELECT MAX(m.created_at) AS last_in FROM bot_message m
                           WHERE m.conversation_id = c.id AND m.direction::text = 'inbound') li ON li.last_in IS NOT NULL
           WHERE COALESCE(s.bot_auto_on_hours, 0) > 0
             AND li.last_in <= $1::timestamptz - make_interval(hours => s.bot_auto_on_hours)
             AND li.last_in >  $1::timestamptz - make_interval(hours => s.bot_auto_on_hours + 24)
             AND NOT EXISTS (SELECT 1 FROM bot_message o WHERE o.conversation_id = c.id AND o.direction::text = 'outbound' AND o.created_at > li.last_in)
           ORDER BY li.last_in
           LIMIT 50`, [now.toISOString()]);
      for (const row of rows) {
        await this.channelUserRepository.update(Number(row.channel_user_id), { bot_enabled: true, manual_mode: false });
        const waitedMs = now.getTime() - new Date(row.last_in).getTime();
        // the 24-hour reply window is still open (with a few minutes to spare): answer the waiting message
        const answerNow = waitedMs < 24 * 3600_000 - 10 * 60_000;
        this.logger.log(`bot back on in conversation ${row.conversation_id}: no reply for ${row.hours} h${answerNow ? ', answering now' : ''}`);
        if (answerNow && !this.running.has(Number(row.conversation_id))) this.schedule(Number(row.company_id), Number(row.conversation_id), 500, true);
      }
      return rows.map((row) => Number(row.conversation_id));
    } catch (error) {
      this.logger.warn(`bot back on: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    } finally {
      this.botBackOnBusy = false;
    }
  }

  static testMode(): boolean {
    return ['1', 'true', 'yes'].includes(String(process.env.SALES_BOT_TEST_MODE ?? '').trim().toLowerCase());
  }

  /** Called for every saved customer message. Returns true = the sales bot owns the reply. */
  async onInbound(event: SalesBotInboundEvent): Promise<boolean> {
    if (event.provider === 'simulator') this.simulated.add(event.conversationId);
    // a new customer message cancels the planned follow-up (the reply to it plans a new one)
    await this.cancelPlannedFollowUp(event.conversationId).catch(() => undefined);
    // a message that looks finished ("<product> M size kiyada?", a photo, a long sentence) is answered sooner;
    // a short piece ("hi", "price", "M") waits a little longer for the rest of what they are typing
    const [last] = await this.messageRepository.query(
      `SELECT content, message_type FROM bot_message WHERE conversation_id = $1 AND direction::text = 'inbound' ORDER BY id DESC LIMIT 1`,
      [event.conversationId]).catch(() => []);
    // "[unsupported]" (often the first message after an ad): Meta usually sends the real text + the ad a few seconds
    // later with the same message id – wait for it, so the reply is about the ad, not a guess
    if (String(last?.content ?? '').startsWith('[unsupported]')) {
      this.schedule(event.companyId, event.conversationId, Number(process.env.SALES_BOT_UNSEEN_WAIT_MS ?? 15000) || 15000);
      return true;
    }
    this.schedule(event.companyId, event.conversationId, undefined, looksFinished(String(last?.content ?? ''), String(last?.message_type ?? '')));
    return true;
  }

  /** when the first unanswered message of a burst arrived (per conversation) */
  private readonly burstStart = new Map<number, number>();

  /**
   * Waits until the customer stops typing, so "hi" + "price?" + "blue one" + "Colombo ta" get ONE reply:
   * every new message restarts the wait (SALES_BOT_DEBOUNCE_MS, default 6 s), but never longer than
   * SALES_BOT_DEBOUNCE_MAX_MS (default 20 s) after the first message.
   */
  private schedule(companyId: number, conversationId: number, delayMs?: number, finished = false) {
    const slow = Number(process.env.SALES_BOT_DEBOUNCE_MS ?? 6000) || 6000;
    const fast = Math.min(slow, Number(process.env.SALES_BOT_DEBOUNCE_FAST_MS ?? 2500) || 2500);
    const base = finished ? fast : slow;
    const max = Math.max(base, Number(process.env.SALES_BOT_DEBOUNCE_MAX_MS ?? 20000) || 20000);
    const now = Date.now();
    if (!this.burstStart.has(conversationId)) this.burstStart.set(conversationId, now);
    const waited = now - (this.burstStart.get(conversationId) ?? now);
    const wait = delayMs ?? Math.max(300, Math.min(base, max - waited));
    clearTimeout(this.timers.get(conversationId));
    this.timers.set(conversationId, setTimeout(() => {
      this.timers.delete(conversationId);
      this.burstStart.delete(conversationId);
      void this.run(companyId, conversationId);
    }, wait));
  }

  private async run(companyId: number, conversationId: number) {
    if (this.running.has(conversationId)) {
      this.schedule(companyId, conversationId, 1500);
      return;
    }
    this.running.add(conversationId);
    try {
      await this.turn(companyId, conversationId);
    } catch (error) {
      this.logger.error(`sales bot turn failed for conversation ${conversationId}: ${error instanceof Error ? error.stack : String(error)}`);
    } finally {
      this.running.delete(conversationId);
    }
  }

  /**
   * A person replied from the phone app (WhatsApp coexistence) or from Meta Business Suite in the last
   * SALES_BOT_OWNER_PAUSE_MIN minutes (default 60; 0 = off). Instant auto-replies of the phone app (greeting / away
   * message, sent within a few seconds of the customer's message) do not count.
   */
  private async ownerRepliedRecently(conversationId: number): Promise<boolean> {
    const minutes = Number(process.env.SALES_BOT_OWNER_PAUSE_MIN ?? 60);
    if (!(minutes > 0)) return false;
    const [row] = (await Promise.resolve().then(() => this.messageRepository.query(
      `SELECT 1 FROM bot_message o
        WHERE o.conversation_id = $1 AND o.direction::text = 'outbound' AND o.source IN ('phone-app', 'meta-echo')
          AND o.created_at > NOW() - make_interval(mins => $2::int)
          AND NOT EXISTS (SELECT 1 FROM bot_message c WHERE c.conversation_id = o.conversation_id AND c.direction::text = 'inbound'
                           AND c.created_at <= o.created_at AND c.created_at > o.created_at - INTERVAL '15 seconds')
        LIMIT 1`, [conversationId, Math.round(minutes)])).catch(() => [])) as unknown[];
    return Boolean(row);
  }

  /** Should the bot answer this chat right now? */
  private async botMayReply(company: Company | null, conversation: BotConversation, channelUser: BotChannelUser, simulated: boolean) {
    if (!company || !(await this.planService.planAllowsBot(company.plan)) || !company.bot_enabled) return false;
    // package limits: Messenger / Instagram must be included in the package
    const social = socialPlatformOf(channelUser.platform);
    if (social && !(await this.planService.hasFeature(Number(company.id), social))) return false;
    // tokens used up / package expired / suspended → the bot stops, the chat stays with the agents
    if (!(await this.tokenQuota.canBotReply(Number(company.id)))) return false;
    // An agent who accepted the chat works WITH the bot: the bot keeps helping until someone switches it off for this
    // customer (bot_enabled = false). Only a closed chat stops it.
    if (conversation.status === 'closed') return false;
    // The owner answered from the WhatsApp Business phone app / Meta Business Suite (outside our inbox, so they cannot
    // see or switch off the bot): the bot steps back in this chat for a while, so two people never answer at once.
    if (!simulated && (await this.ownerRepliedRecently(conversation.id))) return false;
    // switched off for good for this customer: nothing turns it on again by itself (also no follow-ups)
    if (channelUser.bot_off_forever) return false;
    if (channelUser.bot_enabled) return true;
    // Never toggled by an agent (manual_mode false) → new customer: switch the bot on if the company wants that.
    if (!channelUser.manual_mode) {
      const settings = await this.contextService.getSettings(Number(company.id));
      if (settings.auto_enable_new_customers || simulated) {
        channelUser.bot_enabled = true;
        await this.channelUserRepository.update(channelUser.id, { bot_enabled: true });
        return true;
      }
    }
    return false;
  }

  private async turn(companyId: number, conversationId: number) {
    const simulated = this.simulated.has(conversationId) && SalesBotEngineService.testMode();
    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId }, relations: ['channelUser'] });
    if (!conversation?.channelUser) return;
    const channelUser = conversation.channelUser;
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!(await this.botMayReply(company, conversation, channelUser, simulated))) return;

    // Customer messages the bot has not answered yet (several quick messages are answered together). A message that
    // arrives WHILE the bot is writing its reply has a smaller id than that reply – so we remember the last customer
    // message each reply answered (bot_answered_inbound_id) instead of looking at the bot's last message. A reply by a
    // person / a flow / a form still counts as "answered".
    const [marks] = await this.messageRepository.query(`
      SELECT c.bot_answered_inbound_id AS answered,
             (SELECT MAX(m.id) FROM bot_message m WHERE m.conversation_id = c.id AND m.direction::text = 'outbound'
                 AND COALESCE(m.source, '') NOT IN ($2, 'meta-context', 'sms')) AS handled,
             (SELECT MAX(m.id) FROM bot_message m WHERE m.conversation_id = c.id AND m.direction::text = 'outbound' AND COALESCE(m.source, '') <> 'sms') AS last_out
        FROM bot_conversation c WHERE c.id = $1`, [conversationId, BOT_SOURCE]);
    const after = marks?.answered != null
      ? Math.max(Number(marks.answered), Number(marks.handled ?? 0))
      : Number(marks?.last_out ?? 0); // chats from before this change
    const pending = await this.messageRepository
      .createQueryBuilder('m')
      .where('m.conversation_id = :conversationId', { conversationId })
      .andWhere("m.direction::text = 'inbound'")
      .andWhere('m.id > :after', { after })
      .orderBy('m.id', 'ASC')
      .getMany();
    if (!pending.length) return;
    const answeredUpTo = pending[pending.length - 1].id;
    const markAnswered = () => this.messageRepository.query(
      `UPDATE bot_conversation SET bot_answered_inbound_id = GREATEST(COALESCE(bot_answered_inbound_id, 0), $2) WHERE id = $1`, [conversationId, answeredUpTo]).catch(() => undefined);

    const isShared = (row: { media_note?: string | null }) => String(row.media_note ?? '').startsWith('shared our');
    const message = pending
      .map((row) => {
        // WhatsApp / Meta did not share what she sent (often the first message after an ad or a post, a poll, a
        // view-once photo): never let the AI say "your message was deleted / unavailable" – greet and ask what she needs
        if (String(row.content ?? '').startsWith('[unsupported]')) return UNSEEN_MESSAGE;
        let text = String(row.content ?? '').split('\n').filter((line) => !PLACEHOLDER.test(line.trim())).join('\n').trim();
        // a pasted link to one of our posts / reels → what that post says
        if (row.media_note && (row.message_type !== 'image' || isShared(row))) text = `${text}\n[the customer ${row.media_note}]`.trim();
        // "Mata me pack eka danna" quoting an earlier message → the AI sees which message "me pack eka" is
        return text ? withQuote(row, text) : '';
      })
      .filter(Boolean)
      .join('\n');
    const social = socialPlatformOf(channelUser.platform);
    // Messenger / Instagram chats are answered through the connected Page, not a WhatsApp channel
    const channel = simulated || social ? null : await this.whatsappService.getChannelForCompany(companyId, channelUser.external_user_id).catch(() => null);
    // the customer's photos of this turn – or the earlier photo they replied to ("mekata kiyada?")
    // a shared post / reel of the shop already says what it is (media_note) – do not guess a product from its picture
    const photoRows = pending.filter((row) => row.media_url && row.message_type === 'image' && !isShared(row)).slice(-3);
    if (!photoRows.length) {
      const quoting = [...pending].reverse().find((row) => row.reply_to_message_id);
      const target = quoting ? await this.messageRepository.findOne({ where: { id: Number(quoting.reply_to_message_id), conversation_id: conversationId } }) : null;
      if (target?.message_type === 'image' && target.media_url && String(target.direction) === 'inbound') photoRows.push(target);
    }
    const mediaRow = [...pending].reverse().find((row) => row.media_url && (row.message_type === 'image' || row.message_type === 'voice'))
      ?? photoRows[photoRows.length - 1];
    const media = mediaRow ? await this.loadMedia(mediaRow.media_url as string, channel) : null;
    if (!message && !media) { await markAnswered(); return; }
    const photoMatches = await this.matchPhotos(companyId, conversationId, photoRows, mediaRow, media, channel);

    const history = await this.history(conversationId, pending[0].id);
    const sessionState = this.readSessionState(channelUser.session_state);
    const session: BotSession = (sessionState.sales_bot as BotSession) ?? {};

    let result: SalesBotResult;
    let fromCampaign = false;   // the customer came from an ad / boosted post that names products
    try {
      const context = await this.contextService.build(companyId, channelUser.id, botChannel(social), { conversationId: conversation.id, message });
      if (context.campaign) await this.productsFromAdPicture(companyId, conversation.id, context.campaign, channel);
      fromCampaign = Boolean(context.campaign && ((context.campaign.product_ids ?? []).length || context.campaign.ad_headline || context.campaign.ad_body));
      if (photoMatches.length) context.photo_matches = photoMatches;
      result = await this.client.reply({
        company_id: companyId, customer_id: channelUser.id, message, history,
        session: {
          language: session.language, pending_order: session.pending_order ?? null, channel: botChannel(social),
          memory: session.memory ?? '', handoff_at: session.handoff_at ?? 0, profile_name: channelUser.display_name ?? '',
        },
        media, context,
      });
    } catch (error) {
      this.logger.error(`sales bot request failed (conversation ${conversationId}): ${error instanceof Error ? error.message : String(error)}`);
      const language = session.language ?? 'english';
      await this.sendText(companyId, conversation, channelUser, channel, sorryMessage(language), 'handoff', simulated);
      await this.handoff(companyId, conversation, channelUser, 'bot_error', 'Bot එකට උත්තරයක් දෙන්න බැරි වුණා – කරුණාකර customer ට reply කරන්න.');
      await this.conversationRepository.query(
        `UPDATE bot_conversation SET followup_status = 'stopped', followup_due_at = NULL WHERE id = $1 AND followup_status = 'waiting'`, [conversationId]);
      await markAnswered();
      return;
    }

    // file codes from the shop's knowledge ([[file:12-1]]): taken out at once, so no code ever reaches the customer
    // (order summaries, follow-ups, hand-offs all use the clean reply); the files are sent after the photos
    const files = takeFileCodes(result.reply);
    const fileCodes = files.codes;
    if (fileCodes.length) result.reply = files.text;

    // a voice note: keep what the customer said (the AI heard it) – the history, the inbox and later turns read it
    // instead of "[voice note]" (before this the bot forgot every earlier voice note)
    const heard = String(result.voice_text ?? '').trim();
    if (heard && mediaRow?.message_type === 'voice' && !mediaRow.transcript) {
      mediaRow.transcript = heard.slice(0, 400);
      await Promise.resolve().then(() => this.messageRepository.query(
        `UPDATE bot_message SET transcript = $2 WHERE id = $1 AND COALESCE(transcript, '') = ''`, [mediaRow.id, mediaRow.transcript])).catch(() => undefined);
    }

    // An agent may have taken over while the AI was thinking
    const fresh = await this.conversationRepository.findOne({ where: { id: conversationId } });
    const freshUser = await this.channelUserRepository.findOne({ where: { id: channelUser.id } });
    if (!fresh || fresh.status === 'closed' || !freshUser?.bot_enabled) return;

    // The customer sent more messages while the AI was thinking ("Kandy ta" right after "price?"): this answer would
    // miss them. Throw it away and answer ALL messages together (at most twice in a row, so a chatty customer still
    // gets a reply). The thrown-away call is still counted in the AI cost.
    const [arrived] = await this.messageRepository.query(
      `SELECT MAX(id) AS id FROM bot_message WHERE conversation_id = $1 AND direction::text = 'inbound' AND id > $2`, [conversationId, answeredUpTo]);
    const redone = this.redone.get(conversationId) ?? 0;
    if (arrived?.id && redone < 2 && !simulated) {
      this.redone.set(conversationId, redone + 1);
      await this.saveUsage(companyId, conversationId, result);
      this.logger.log(`conv ${conversationId}: new customer message while answering - answering all together`);
      this.schedule(companyId, conversationId, 800);
      return;
    }
    this.redone.delete(conversationId);

    // Save first, so a blocked order never gets a "confirmed!" message
    // the order in progress BEFORE this answer: while an order is being taken the chat is not flooded with product photos
    const orderBefore = session.pending_order?.items?.length ? session.pending_order : null;
    const outcome = await this.applyActions(companyId, conversation, channelUser, result, session, message);
    // the order summary ("Order එක confirm කරන්නද?") is shown now – new, or with other items than the summary before →
    // the photos of what she is ordering (one per order line, its colour) go WITH it, so she confirms what she sees.
    // Not again on the "ok" that confirms it.
    const lineKey = (order?: PendingOrder | null) => (order?.items ?? []).map((item) => `${item.product_id}:${item.variant_id ?? ''}`).sort().join('|');
    const summaryNow = session.pending_order?.summary_shown && session.pending_order.items?.length
      && !(orderBefore?.summary_shown && lineKey(orderBefore) === lineKey(session.pending_order));
    const placedItems = summaryNow ? session.pending_order!.items : [];
    session.language = result.language;
    if (result.memory) session.memory = mergeMemory(session.memory, String(result.memory));
    if (outcome.intent && String(outcome.intent).includes('handoff')) session.handoff_at = Math.floor(Date.now() / 1000);
    await this.channelUserRepository.update(channelUser.id, {
      session_state: JSON.stringify({ ...sessionState, sales_bot: session }),
    });

    // photo links the AI wrote into the text become real photos; products it talks about get their photos too
    let text = outcome.replyOverride ?? result.reply;
    let photoIds = result.photo_product_ids;
    let autoIds: number[] = [];
    if (text && !outcome.replyOverride) {
      const found = await this.photosFromReply(companyId, text, photoIds).catch((error: unknown) => {
        this.logger.warn(`photo links in the reply not checked: ${error instanceof Error ? error.message : String(error)}`);
        return { text: text as string, productIds: photoIds, autoIds: [] as number[] };
      });
      text = found.text;
      photoIds = found.productIds;
      autoIds = found.autoIds;
    }
    // the customer's own words (without quoted earlier messages): "white abc eka" → the white photo; "all photos" → every photo
    const customerText = pending.map((row) => String(row.content ?? '')).join('\n');
    // a product put in the order gets its photo once – not again at every order change / summary (3 hours)
    const orderPicks: PhotoPick[] = placedItems.map((item) => ({ id: Number(item.product_id), variantId: item.variant_id ?? undefined, variant: item.variant_name || null, skipIfSentWithinMin: 180, orderLine: true, linePrice: Number(item.unit_price) || undefined }));
    // while the order is being taken (items chosen, details, summary): no product photos – only when she asks to see one
    // (she asks for photos / what colours or designs there are, or the reply says photos are coming → they are sent)
    const promised = Boolean(text) && promisesPhotos(String(text));
    const quietOrder = Boolean(orderBefore || session.pending_order?.items?.length) && !asksForPhotos(customerText)
      && !asksAboutOptions(customerText) && !promised;
    // "monada thiyenne" (what do you have?) in a small shop → one photo of EVERY product, never all photos of one
    let chatPicks = quietOrder ? photoPicks(photoMatches, [], [], []) : photoPicks(photoMatches, photoIds, autoIds, result.photo_variants ?? []);
    // The first answer of a chat when she did not say which product (no ad, no photo, no product name: "Hi", "price",
    // "details") is treated like "what do you have?" – one photo of each product, no size charts; the full set of a
    // product only once she picks one.
    const firstAnswer = !history.some((turn) => turn.role === 'bot' || turn.role === 'agent');
    const shopProducts = !quietOrder && (asksWhatYouHave(customerText) || (firstAnswer && !photoRows.length && !fromCampaign))
      // (photos are an extra: a failing lookup never stops the reply)
      ? (await Promise.resolve().then(() => this.productRepository.find({ where: { company_id: companyId, is_deleted: false, show_to_bot: true } as never, relations: ['variants'] }))
        .catch(() => [] as Product[])).filter((product) => product.is_available !== false && productImages(product).length > 0)
      : [];
    const productNamed = shopProducts.some((product) => nameMatch(product.name, customerText) >= 0.6
      || (product.name.replace(/\s*\([^)]*\)\s*/g, ' ').trim().split(/\s+/).length >= 2
        && customerText.toLowerCase().includes(product.name.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[\s\-–]*(t[\s-]?shirts?|shirts?|tees?|tops?|dress(es)?|frocks?|pants?)\s*$/i, '').trim().toLowerCase())));
    const wholeShop = shopProducts.length >= 2 && shopProducts.length <= 12 && (asksWhatYouHave(customerText) || !productNamed);
    if (wholeShop) chatPicks = shopProducts.map((product) => ({ id: Number(product.id), skipIfSentWithinMin: 0.5, auto: true }));
    const picks = [...orderPicks, ...chatPicks.filter((pick) => !orderPicks.some((o) => o.id === pick.id))];
    const photoResult = await this.sendPhotos(companyId, conversation, channelUser, channel, picks, simulated,
      { customerText, all: !wholeShop && (Boolean(result.photo_all) || wantsAllPhotos(customerText)), promised, oneEach: wholeShop });
    const photosSent = photoResult.sent;
    // the customer asked about sizes → the size chart photo(s) the owner marked (never a "here it is" with nothing)
    const chartsSent = await this.sendSizeCharts(companyId, conversation, channelUser, channel, simulated, {
      aiIds: placedItems.length || wholeShop ? [] : result.size_chart_product_ids ?? [], customerText,
      // the bot asks her size → the chart goes with the question
      botAsks: !placedItems.length && botAsksSize(String(text ?? '')),
      reply: String(text ?? ''),
      inChat: [...picks.map((pick) => pick.id), ...photoIds, ...(session.pending_order?.items ?? []).map((item) => Number(item.product_id))],
    }).catch((error: unknown) => {
      this.logger.warn(`size chart not sent: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    });
    const filesSent = fileCodes.length
      ? await this.sendKnowledgeFiles(companyId, conversation, channelUser, channel, simulated, fileCodes).catch((error: unknown) => {
        this.logger.warn(`knowledge files not sent: ${error instanceof Error ? error.message : String(error)}`);
        return 0;
      })
      : 0;
    // never point at photos that did not come ("ewa me thiyenne 👇" with nothing above it)
    if (text && !outcome.replyOverride && !photosSent && !chartsSent && !filesSent) text = withoutPhotoPointer(text, result.language, !photoResult.hadPhotos);
    if (text) {
      // short WhatsApp-style replies: the bot separates parts with an empty line → one message each
      const parts = outcome.replyOverride ? [text] : splitReply(text);
      const pause = Number(process.env.SALES_BOT_PART_DELAY_MS ?? 900) || 0;
      for (let index = 0; index < parts.length; index++) {
        if (index && pause && !simulated) await new Promise((resolve) => setTimeout(resolve, pause));
        await this.sendText(companyId, conversation, channelUser, channel, parts[index], index === 0 ? outcome.intent : null, simulated);
      }
    }
    await markAnswered();
    // product demand report: what the bot showed / put in a summary / could not sell (never changes the reply)
    void this.demand?.recordTurnSafe({
      companyId, conversationId: conversation.id, channelUserId: channelUser.id,
      shownProductIds: photosSent ? [...picks.map((pick) => pick.id), ...photoIds] : photoIds,
      cartProductIds: session.pending_order?.summary_shown ? session.pending_order.items.map((item) => item.product_id) : [],
      unavailableItem: outcome.unavailableItem ?? null, customerText, reply: text ?? '', isTest: simulated,
    });
    // the customer wrote again while the bot was writing → answer that too (after the usual short wait)
    const [newer] = await this.messageRepository.query(
      `SELECT 1 FROM bot_message WHERE conversation_id = $1 AND direction::text = 'inbound' AND id > $2 LIMIT 1`, [conversationId, answeredUpTo]);
    if (newer) this.schedule(companyId, conversationId);
    await this.advanceLead(conversation.id, 'contacted');
    await this.planFollowUpAfterReply(companyId, conversation, result, outcome, session)
      .catch((error: unknown) => this.logger.warn(`follow-up plan failed: ${error instanceof Error ? error.message : String(error)}`));

    // Invoice PDF after a new or changed order (existing invoice feature, on the customer's channel)
    if (outcome.invoiceOrderIds.length) {
      const settings = await this.contextService.getSettings(companyId);
      const askedFor = String(outcome.intent ?? '').includes('invoice');
      for (const orderId of outcome.invoiceOrderIds) {
        if (!settings.auto_send_invoice && !askedFor) break;
        if (simulated) {
          await this.messageRepository.save(this.messageRepository.create({
            conversation_id: conversation.id, direction: 'outbound', message_type: 'text', platform: channelUser.platform || 'whatsapp',
            content: `[invoice for order #${orderId} – not sent in the simulator]`, source: BOT_SOURCE,
          }));
          continue;
        }
        await this.botAdminService.sendInvoiceForCompany(companyId, orderId).catch((error: unknown) =>
          this.logger.warn(`auto invoice for order ${orderId} failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    }

    // Booking confirmation PDF after a new or changed booking, or when the customer asks for it
    if (outcome.invoiceBookingIds?.length) {
      const settings = await this.contextService.getSettings(companyId);
      const askedFor = String(outcome.intent ?? '').includes('invoice');
      for (const bookingId of outcome.invoiceBookingIds) {
        if (!settings.auto_send_invoice && !askedFor) break;
        if (simulated) {
          await this.messageRepository.save(this.messageRepository.create({
            conversation_id: conversation.id, direction: 'outbound', message_type: 'text', platform: channelUser.platform || 'whatsapp',
            content: `[booking invoice #${bookingId} – not sent in the simulator]`, source: BOT_SOURCE,
          }));
          continue;
        }
        await this.botAdminService.sendBookingInvoiceForCompany(companyId, bookingId).catch((error: unknown) =>
          this.logger.warn(`auto invoice for booking ${bookingId} failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    }

    await this.saveUsage(companyId, conversationId, result);
    this.logger.log(`conv ${conversationId}: ${result.usage.calls ?? 1} AI calls, ${result.usage.latency_ms} ms, $${result.usage.cost_usd.toFixed(5)}, intent ${outcome.intent ?? '-'}`);
  }

  /** how many times in a row a reply was thrown away because the customer kept writing (per conversation) */
  private readonly redone = new Map<number, number>();
  /** the update of an earlier Pending order made in handleOrder (the customer sent the order again with changes) */
  private readonly lastMerge = new Map<number, { invoice?: number; totals?: Parameters<typeof changedOrderMessage>[2] }>();

  private async saveUsage(companyId: number, conversationId: number, result: SalesBotResult) {
    await this.usageRepository.save(this.usageRepository.create({
      company_id: companyId, conversation_id: conversationId, model: result.usage.model,
      input_tokens: result.usage.input_tokens, cached_tokens: result.usage.cached_tokens,
      output_tokens: result.usage.output_tokens, calls: result.usage.calls ?? 1,
      cost_usd: result.usage.cost_usd, latency_ms: result.usage.latency_ms, is_test: false,
      thinking_tokens: result.usage.thinking_tokens ?? 0, tools_used: usageTools(result.tools_used),
    }));
  }

  private readSessionState(raw: string | null): Record<string, unknown> {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  private history(conversationId: number, beforeId: number): Promise<SalesBotTurn[]> {
    return chatHistory(this.messageRepository, conversationId, beforeId);
  }

  /** Photo or voice note for Gemini: our stored files, WhatsApp Cloud media ids, data URLs, public links. */
  private async loadMedia(mediaUrl: string, channel: WhatsappChannel | null): Promise<{ mime_type: string; data_b64: string } | null> {
    const stored = mediaUrl.trim();
    try {
      if (isChatMediaKey(stored)) {
        const file = readChatMedia(stored);
        return file && file.buffer.length <= MAX_MEDIA_BYTES ? { mime_type: file.contentType, data_b64: file.buffer.toString('base64') } : null;
      }
      if (stored.startsWith('data:')) {
        const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(stored);
        return match && match[2] ? { mime_type: match[1], data_b64: match[3] } : null;
      }
      const token = channel?.meta_access_token?.trim();
      let url = stored;
      let headers: Record<string, string> = {};
      if (stored.startsWith('meta-media:')) {
        if (!token) return null;
        const version = process.env.META_GRAPH_API_VERSION || 'v22.0';
        const meta = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(stored.slice(11))}`, {
          headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(12000),
        });
        if (!meta.ok) return null;
        url = String(((await meta.json()) as { url?: string }).url ?? '');
        headers = { Authorization: `Bearer ${token}` };
      }
      if (!/^https?:\/\//i.test(url)) return null;
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (!response.ok) return null;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > MAX_MEDIA_BYTES) return null;
      const mime = (response.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
      return { mime_type: mime, data_b64: buffer.toString('base64') };
    } catch (error) {
      this.logger.warn(`could not load customer media: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /* ───────────────────────── Sending ───────────────────────── */

  private async sendText(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    channel: WhatsappChannel | null, text: string, intent: string | null, simulated: boolean) {
    let messageId: string | null = null;
    let failed = false;
    const social = socialPlatformOf(channelUser.platform);
    if (!simulated && social) {
      try {
        messageId = await this.socialSender.sendText(companyId, social, channelUser.source_account_id, channelUser.external_user_id, text);
      } catch (error) {
        failed = true;
        this.logger.warn(`sending the bot reply on ${social} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (!simulated && channel) {
      try {
        messageId = (await this.providerFactory.getAdapterForChannel(channel).sendText(channel, channelUser.external_user_id, text)).messageId;
      } catch (error) {
        failed = true;
        this.logger.warn(`sending the bot reply failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (!simulated) {
      failed = true;
    }
    await this.messageRepository.save(this.messageRepository.create({
      conversation_id: conversation.id, direction: 'outbound', message_type: 'text', platform: social ?? (channelUser.platform || 'whatsapp'),
      provider_message_id: messageId, delivery_status: failed ? 'failed' : messageId ? 'sent' : null,
      content: text, source: BOT_SOURCE, intent, llm_provider: 'gemini',
    }));
    await this.touch(companyId, conversation.id);
    return !failed;
  }

  /**
   * The AI sometimes writes a photo link ("https://placehold.co/…png", our own product photo link) into the text
   * instead of asking for the photo. Those links are removed from the text and the photo is sent as a real image.
   * When the bot picked no photos, products named in the reply (max 2) get their photos.
   */
  /**
   * Finds which of our products the customer's photo(s) show (see photo-match.ts). The result is kept on the message
   * (media_note / media_match): the chat history, the inbox and a later reply to that photo all know what it was.
   */
  /** ad id → products its picture shows (one match per ad, not per chat) */
  private readonly adPictureProducts = new Map<string, { at: number; ids: number[]; names: string[] }>();

  /**
   * The ad text often does not name the product ("Dear customer… 190 GSM T-shirt…"), but the ad picture shows it.
   * When the ad has no products linked, its picture is matched against the shop's product photos (same matcher as
   * a customer's photo) and the bot is told which product the ad shows. Works for every shop; nothing to train.
   */
  private async productsFromAdPicture(companyId: number, conversationId: number,
    campaign: { source: string; product_ids: number[]; instructions: string }, channel: WhatsappChannel | null) {
    if (!this.photoMatcher || campaign.source !== 'ad' || campaign.product_ids.length) return;
    const [row] = (await this.messageRepository.query(
      `SELECT ad_source_id, ad_media_url, ad_media_type FROM bot_conversation WHERE id = $1`, [conversationId]).catch(() => [])) as
      Array<{ ad_source_id: string | null; ad_media_url: string | null; ad_media_type: string | null }>;
    const adId = String(row?.ad_source_id ?? '').trim();
    const mediaUrl = String(row?.ad_media_url ?? '').trim();
    if (!adId || !mediaUrl || (row?.ad_media_type && !/image|photo|video/i.test(row.ad_media_type))) return;
    const key = `${companyId}:${adId}`;
    let found = this.adPictureProducts.get(key);
    if (!found || Date.now() - found.at > 24 * 3600_000) {
      const file = await this.loadMedia(mediaUrl, channel);
      if (!file?.mime_type.startsWith('image/')) return;
      const result = await this.photoMatcher.match(companyId, file).catch((error: unknown) => {
        this.logger.warn(`ad picture match failed (conversation ${conversationId}): ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
      if (!result) return;
      for (const usage of result.usage) {
        await this.usageRepository.save(this.usageRepository.create({
          company_id: companyId, conversation_id: conversationId, model: String((usage as { model?: string }).model ?? 'photo-match'),
          input_tokens: usage.input_tokens, cached_tokens: 0, output_tokens: usage.output_tokens, calls: usage.calls ?? 1,
          cost_usd: usage.cost_usd, latency_ms: usage.latency_ms, is_test: false,
        })).catch(() => undefined);
      }
      // exact / likely → trust from 60%; unsure (close options) → only a clear 75%+
      const min = result.match.status === 'exact' || result.match.status === 'likely' ? 60 : result.match.status === 'unsure' ? 75 : 101;
      const picks = result.match.products.filter((p) => p.confidence >= min);
      // the best product, plus others that are almost as close (an ad can show two products)
      const best = picks.length ? Math.max(...picks.map((p) => p.confidence)) : 0;
      const chosen = [...new Map(picks.filter((p) => p.confidence >= best - 10).map((p) => [p.product_id, p])).values()].slice(0, 3);
      found = { at: Date.now(), ids: chosen.map((p) => p.product_id), names: chosen.map((p) => p.name) };
      this.adPictureProducts.set(key, found);
      if (this.adPictureProducts.size > 500) this.adPictureProducts.delete(this.adPictureProducts.keys().next().value as string);
      this.logger.log(`conv ${conversationId}: ad ${adId} picture → ${result.match.status} ${chosen.map((p) => `#${p.product_id} ${p.confidence}%`).join(', ') || '-'}`);
    }
    if (!found.ids.length) return;
    campaign.product_ids = found.ids;
    const note = `The ad picture shows ${found.names.join(' / ')} - when the customer asks about the ad ("more info on this?", "price?", "details"), answer about ${found.ids.length > 1 ? 'these products' : 'this product'}, not other products that only share words with the ad text.`;
    campaign.instructions = campaign.instructions ? `${campaign.instructions}\n${note}` : note;
  }

  private async matchPhotos(companyId: number, conversationId: number, rows: BotMessage[], mediaRow: BotMessage | undefined,
    media: { mime_type: string; data_b64: string } | null, channel: WhatsappChannel | null): Promise<PhotoMatch[]> {
    if (!this.photoMatcher || !rows.length) return [];
    const out: PhotoMatch[] = [];
    for (const row of rows) {
      let match = (row.media_match as PhotoMatch | null) ?? null;
      if (!match) {
        const file = row === mediaRow && media ? media : await this.loadMedia(row.media_url as string, channel);
        if (!file?.mime_type.startsWith('image/')) continue;
        const found = await this.photoMatcher.match(companyId, file).catch((error: unknown) => {
          this.logger.warn(`photo match failed (conversation ${conversationId}): ${error instanceof Error ? error.message : String(error)}`);
          return null;
        });
        if (!found) continue;
        match = found.match;
        for (const usage of found.usage) {
          await this.usageRepository.save(this.usageRepository.create({
            company_id: companyId, conversation_id: conversationId, model: String((usage as { model?: string }).model ?? 'photo-match'),
            input_tokens: usage.input_tokens, cached_tokens: 0, output_tokens: usage.output_tokens, calls: usage.calls ?? 1,
            cost_usd: usage.cost_usd, latency_ms: usage.latency_ms, is_test: false,
          })).catch(() => undefined);
        }
        await this.messageRepository.query(`UPDATE bot_message SET media_note = $2, media_match = $3::jsonb WHERE id = $1`, [row.id, photoMatchNote(match), JSON.stringify(match)]);
        this.logger.log(`conv ${conversationId}: customer photo → ${match.status} (${match.method}) ${match.products.map((p) => `#${p.product_id} ${p.confidence}%`).join(', ')}`
          + (match.item ? ` | AI saw: ${String(match.item).slice(0, 80)}` : ''));
      }
      out.push(match);
    }
    return out;
  }

  async photosFromReply(companyId: number, reply: string, chosen: number[]): Promise<{ text: string; productIds: number[]; autoIds: number[] }> {
    const ids = new Set(chosen.map(Number).filter((id) => id > 0));
    const autoIds = new Set<number>();
    const urlPattern = /(https?:\/\/[^\s<>"']+)/gi;
    const trimLink = (raw: string) => {
      let link = raw.replace(/[.,!?;:]+$/, '');
      // "(see https://x/a.jpg)" – drop a closing bracket that is not part of the link
      while (link.endsWith(')') && (link.match(/\(/g)?.length ?? 0) < (link.match(/\)/g)?.length ?? 0)) link = link.slice(0, -1).replace(/[.,!?;:]+$/, '');
      return link;
    };
    const links = [...reply.matchAll(urlPattern)].map((match) => trimLink(match[1]));
    const isPhotoLink = (url: string) =>
      /placehold\.co|\/public\/product-images\/|\.(jpe?g|png|webp|gif)(\?|#|$)/i.test(url);
    const photoLinks = links.filter(isPhotoLink);
    // photo links in the text: only then load the products (every product – big shops have thousands)
    const withPhotos = photoLinks.length
      ? (await this.productRepository.find({ where: { company_id: companyId, is_deleted: false }, relations: ['variants'] }))
        .filter((product) => productImages(product).length > 0)
      : [];
    for (const link of photoLinks) {
      const owner = withPhotos.find((product) => productImages(product).some((url) => url === link || absoluteProductImage(link) === url
        || decodeURIComponent(url).toLowerCase() === decodeURIComponent(link).toLowerCase()));
      if (owner) ids.add(Number(owner.id));
    }
    if (!ids.size) {
      // products the reply names (searched in the database over ALL products, not only the first 500), longest name first
      const rows: Array<{ id: number }> = await this.productRepository.query(
        `SELECT id FROM product WHERE company_id = $1 AND is_deleted = false AND is_available IS NOT FALSE AND length(trim(name)) >= 4
           AND strpos(lower($2), lower(trim(name))) > 0 ORDER BY length(name) DESC LIMIT 10`, [companyId, reply]);
      const named = rows.length
        ? (await this.productRepository.find({ where: { id: In(rows.map((row) => Number(row.id))), company_id: companyId }, relations: ['variants'] }))
          .filter((product) => productImages(product).length > 0)
          .sort((a, b) => String(b.name).length - String(a.name).length)
        : [];
      for (const product of named) { ids.add(Number(product.id)); autoIds.add(Number(product.id)); }
    }
    // a line that only held a photo link disappears completely (empty lines split the reply into messages)
    let text = reply.split('\n').flatMap((line) => {
      if (!photoLinks.some((link) => line.includes(link))) return [line];
      let rest = line;
      for (const link of photoLinks) rest = rest.split(link).join('');
      rest = rest.replace(/\(\s*\)|\[\s*\]/g, '').replace(/^[\s:：\-–]+|[\s:：\-–]+$/g, '');
      return rest ? [rest] : [];
    }).join('\n');
    text = text
      .replace(/\[(?:image|photo|picture)[^\]]*\]\(\s*\)/gi, '')
      .replace(/!\[[^\]]*\]\(\s*\)/g, '')
      .replace(/^[ \t]*(?:image|photo|picture|පින්තූරය|படம்)\s*[:：-]?\s*$/gim, '')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    // every product the reply talks about gets its photos (no limit)
    return { text, productIds: [...ids], autoIds: [...autoIds] };
  }

  /**
   * Sends product photos as real pictures, each labelled with the product name and price (WhatsApp: caption;
   * Messenger / Instagram: a short line first) so the customer always knows which item a photo is.
   * A photo is not sent again if it went out recently in this chat (window per pick).
   */
  private async sendPhotos(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    channel: WhatsappChannel | null, picks: PhotoPick[], simulated: boolean, ask: { customerText?: string; all?: boolean; promised?: boolean; oneEach?: boolean } = {}): Promise<{ sent: number; hadPhotos: boolean }> {
    // ONE product talked about → every photo of it; several products (a list) → one photo of each, no limit on how many
    // products; the customer asked for all photos / colours → all. A colour the customer named → that colour's photos.
    // SALES_BOT_MAX_PHOTOS (default 60) only stops a runaway reply.
    // one pick per product – or per option when the order has several colours of one product (Peach, Black, White)
    const key = (pick: PhotoPick) => `${pick.id}:${pick.variantId ?? pick.variant ?? ''}`;
    const unique = picks.filter((pick, index) => pick.id > 0 && picks.findIndex((p) => key(p) === key(pick)) === index);
    if (!unique.length) return { sent: 0, hadPhotos: false };
    let hadPhotos = false;
    // every photo of a product ONLY when the customer asks for them ("okkoma photos", "anith colours", "more photos");
    // talking about a product sends ONE photo of it (the colour she named / the AI chose), the order summary one per line
    const all = !ask.oneEach && Boolean(ask.all);
    const maxPhotos = Number(process.env.SALES_BOT_MAX_PHOTOS ?? 60) || 60;
    const products = await this.productRepository.find({ where: unique.map((pick) => ({ id: pick.id, company_id: companyId, is_deleted: false })), relations: ['variants'] });
    const sentNow = new Set<string>();   // never the same photo twice in one reply
    // age worked out by the database (created_at has no time zone – comparing in Node was off by the server's offset)
    const recent: Array<{ media_url: string; age_min: number }> = await this.messageRepository.query(
      `SELECT media_url, EXTRACT(EPOCH FROM (LOCALTIMESTAMP - created_at)) / 60 AS age_min FROM bot_message
        WHERE conversation_id = $1 AND direction::text = 'outbound' AND message_type::text = 'image' AND media_url IS NOT NULL`, [conversation.id]).catch(() => []);
    const sentWithin = (url: string, minutes: number) => recent.some((row) => row.media_url === url && Number(row.age_min) < minutes);
    const social = socialPlatformOf(channelUser.platform);
    let sent = 0;
    for (const pick of unique) {
      const product = products.find((p) => Number(p.id) === pick.id);
      if (!product) continue;
      // sold out (not available): never a photo of it – the reply may still name it to say it is over
      if (product.is_available === false) continue;
      const pickedOption = pick.variantId ? productOptions(product)[pick.variantId - 1] as { available?: boolean } | undefined : undefined;
      if (pickedOption?.available === false) continue;
      // the colour the customer named wins ("white abc eka"); else the option the AI / the photo check chose
      // (an order line always shows ITS option – "Peach 2, Black 2, White 3" gives one photo per line)
      const named = pick.orderLine ? [] : askedPhotoOptions(product, ask.customerText ?? '');
      const wanted = named.length ? named : variantPhotoOptions(product, pick.variantId, pick.variant);
      // asked again for all photos → send them even if some went out a few minutes ago
      // the customer ASKED for photos ("ewanna", "photo", "pennanna") → send again even if it went out a few minutes ago
      // she asked (photos, colours, designs) or the reply says "photos මෙන්න" → always sent, as often as she asks
      const askedNow = asksForPhotos(ask.customerText ?? '') || asksAboutOptions(ask.customerText ?? '') || Boolean(ask.promised);
      const candidates = choosePhotos(product, wanted, all && !pick.orderLine).map((photo) => photo.url).filter((url) => !sentNow.has(url));
      if (candidates.length) hadPhotos = true;
      // she asked for photos / the summary shows the order → sent (again); otherwise a photo that is already in the chat
      // (last 3 hours) is not sent again just because the product is talked about again
      const repeatAfter = Math.max(pick.skipIfSentWithinMin, Number(process.env.SALES_BOT_PHOTO_REPEAT_MIN ?? 180) || 0);
      const urls = askedNow || pick.orderLine ? candidates
        : all ? (candidates.every((url) => sentWithin(url, 0.5)) ? [] : candidates)
        : candidates.filter((url) => !sentWithin(url, repeatAfter));
      let lastLabel = '';
      for (const url of urls) {
        // every photo says which option (colour) it shows – a reply to the blue photo must mean blue, not the first colour
        const shown = photoOption(product, url);
        const variant = shown?.label ?? null;
        // an ordered item: the label says what she ordered ("Maroon / 3XL – Rs 1,690"), not the photo option's price
        const label = pick.orderLine && pick.variant ? photoLabel(product, pick.variant, pick.linePrice ?? shown?.price) : photoLabel(product, variant, shown?.price);
        if (sent >= maxPhotos) break;
        const file = simulated ? null : await this.photoFile(url);
        if (!simulated && !file && (!social || social === 'messenger')) {
          this.logger.warn(`product ${product.id} photo could not be loaded: ${url}`);
          continue;
        }
        const caption = label === lastLabel ? undefined : label;
        const { messageId, failed } = await this.deliverImage(companyId, conversation, channelUser, channel, social, simulated,
          { url, file, caption, fileName: product.name, what: `product ${product.id} photo` });
        if (failed) continue;
        lastLabel = label;
        await this.messageRepository.save(this.messageRepository.create({
          conversation_id: conversation.id, direction: 'outbound', message_type: 'image', platform: social ?? (channelUser.platform || 'whatsapp'),
          provider_message_id: messageId, delivery_status: messageId ? 'sent' : null, content: label, media_url: url, source: BOT_SOURCE,
          media_note: `bot sent a photo of our product ${product.name}${variant ? ` (${variant})` : ''} #${product.id}`,
        }));
        sent += 1;
        sentNow.add(url);
      }
    }
    if (sent) await this.touch(companyId, conversation.id);
    return { sent, hadPhotos };
  }

  /**
   * Files from the shop's AI knowledge (a colour chart, a size guide, a price list PDF, a video) that the bot asked to
   * send with [[file:ENTRY-N]]. Only files of THIS shop's active entries; the same file is not sent to the same chat
   * again within 3 hours. Photos go like product photos; videos and PDFs as files (Instagram / TikTok get the link).
   */
  async sendKnowledgeFiles(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    channel: WhatsappChannel | null, simulated: boolean, codes: Array<{ trainingId: number; n: number }>): Promise<number> {
    const ids = [...new Set(codes.map((c) => c.trainingId))].filter((id) => Number.isInteger(id) && id > 0).slice(0, 5);
    if (!ids.length) return 0;
    const rows: Array<{ id: number; question: string; files: TrainingFile[] | null }> = await this.messageRepository.query(
      `SELECT id, question, files FROM bot_training_data WHERE company_id = $1 AND is_active = TRUE AND id = ANY($2::int[])`, [companyId, ids]);
    const social = socialPlatformOf(channelUser.platform);
    let sent = 0;
    for (const code of codes.slice(0, 5)) {
      const file = rows.find((r) => Number(r.id) === code.trainingId)?.files?.[code.n - 1];
      if (!file?.url) continue;
      const [recent] = await this.messageRepository.query(
        `SELECT 1 FROM bot_message WHERE conversation_id = $1 AND direction::text = 'outbound' AND media_url = $2
           AND created_at > NOW() - INTERVAL '3 hours' LIMIT 1`, [conversation.id, file.url]).catch(() => []);
      if (recent) continue;
      const stored = simulated ? null : readTrainingFile(file.url);
      if (!simulated && !stored) { this.logger.warn(`knowledge file missing on disk: ${file.url}`); continue; }
      const label = file.kind === 'image' ? file.name : `${file.kind === 'video' ? '🎬' : '📄'} ${file.name}`;
      let messageId: string | null = null;
      if (file.kind === 'image') {
        const done = await this.deliverImage(companyId, conversation, channelUser, channel, social, simulated,
          { url: file.url, file: stored, fileName: file.name, what: `knowledge file ${code.trainingId}-${code.n}` });
        if (done.failed) continue;
        messageId = done.messageId;
      } else if (!simulated) {
        const fileName = `${file.name}.${file.kind === 'video' ? 'mp4' : 'pdf'}`;
        try {
          if (social) {
            messageId = await this.socialSender.sendFile(companyId, social, channelUser.source_account_id, channelUser.external_user_id,
              { buffer: stored!.buffer, mimetype: stored!.mimetype, fileName, url: file.url });
          } else if (channel) {
            messageId = (await this.providerFactory.getAdapterForChannel(channel).sendMedia(channel, channelUser.external_user_id, {
              buffer: stored!.buffer, mimetype: stored!.mimetype, fileName, mediaType: file.kind,
            })).messageId;
          }
        } catch (error) {
          this.logger.warn(`sending knowledge file ${code.trainingId}-${code.n} failed: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
      }
      await this.messageRepository.save(this.messageRepository.create({
        conversation_id: conversation.id, direction: 'outbound', message_type: file.kind === 'image' ? 'image' : 'text',
        platform: social ?? (channelUser.platform || 'whatsapp'), provider_message_id: messageId, delivery_status: messageId ? 'sent' : null,
        content: file.kind === 'image' ? label : `${label}\n${file.url}`, media_url: file.url, source: BOT_SOURCE,
        media_note: `bot sent the shop's file "${file.name}" (${file.kind})`,
      }));
      sent += 1;
    }
    if (sent) await this.touch(companyId, conversation.id);
    return sent;
  }

  /** One image to the customer on their channel (WhatsApp / Messenger / Instagram); the simulator sends nothing. */
  private async deliverImage(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    channel: WhatsappChannel | null, social: SocialPlatform | null, simulated: boolean,
    image: { url: string; file: { buffer: Buffer; mimetype: string } | null; caption?: string; fileName: string; what: string }): Promise<{ messageId: string | null; failed: boolean }> {
    const { url, file, caption, fileName, what } = image;
    let messageId: string | null = null;
    if (!simulated && social) {
      try {
        if (caption) await this.sendText(companyId, conversation, channelUser, channel, caption, null, false);
        messageId = await this.socialSender.sendImage(companyId, social, channelUser.source_account_id, channelUser.external_user_id, {
          url: absoluteProductImage(url), buffer: file?.buffer, mimetype: file?.mimetype, fileName: `${fileName}.${(file?.mimetype || 'image/jpeg').split('/')[1] || 'jpg'}`,
        });
      } catch (error) {
        this.logger.warn(`sending ${what} on ${social} failed: ${error instanceof Error ? error.message : String(error)}`);
        return { messageId: null, failed: true };
      }
    } else if (!simulated && channel && file) {
      try {
        messageId = (await this.providerFactory.getAdapterForChannel(channel).sendMedia(channel, channelUser.external_user_id, {
          buffer: file.buffer, mimetype: file.mimetype, fileName: `${fileName}.${file.mimetype.split('/')[1] || 'jpg'}`, mediaType: 'image',
          ...(caption ? { caption } : {}),
        })).messageId;
      } catch (error) {
        this.logger.warn(`sending ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
        return { messageId: null, failed: true };
      }
    }
    return { messageId, failed: false };
  }

  /** The size chart photos of the products the customer asks about (not again within 10 minutes). Returns how many went out. */
  private async sendSizeCharts(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    channel: WhatsappChannel | null, simulated: boolean, ask: { aiIds: number[]; customerText: string; inChat: number[]; botAsks?: boolean; reply?: string }): Promise<number> {
    const withCharts = (await this.productRepository.find({ where: { company_id: companyId, is_deleted: false } as never }))
      .filter((product) => productSizeCharts(product).length > 0);
    if (!withCharts.length) return 0;
    const recent: Array<{ media_url: string | null; media_note: string | null; age_min: number }> = await this.messageRepository.query(
      `SELECT media_url, media_note, EXTRACT(EPOCH FROM (LOCALTIMESTAMP - created_at)) / 60 AS age_min FROM bot_message
        WHERE conversation_id = $1 AND direction::text = 'outbound' AND message_type::text = 'image' ORDER BY id DESC LIMIT 200`, [conversation.id]).catch(() => []);
    // products whose photos went out earlier in this chat (newest first) also count as "in the chat"
    const shownBefore = recent.map((row) => Number(/#(\d+)\s*$/.exec(String(row.media_note ?? ''))?.[1] ?? 0)).filter((id) => id > 0);
    // the product the reply / the customer is talking about wins over the AI's id ("Red Full Kit eke size?" → the Full
    // Kit's T-shirt AND pant charts, not another T-shirt's chart the AI picked by mistake)
    const talk = `${ask.reply ?? ''}\n${ask.customerText}`;
    const shortName = (name: string) => String(name ?? '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[\s\-–]*(t[\s-]?shirts?|shirts?|tees?|tops?|dress(es)?|frocks?|pants?)\s*$/i, '').trim().toLowerCase();
    const said = (name: string) => { const short = shortName(name); return short.split(/\s+/).length >= 2 && talk.toLowerCase().includes(short) ? 1 : 0; };
    const named = withCharts.map((product) => ({ id: Number(product.id), score: Math.max(nameMatch(product.name, talk), said(product.name)) }))
      .filter((row) => row.score >= 0.6).sort((a, b) => b.score - a.score).map((row) => row.id);
    // only when there is a reason to send a chart (the AI chose one, she asked, or the bot asks her size)
    const reason = ask.aiIds.length > 0 || asksForSizeChart(ask.customerText) || Boolean(ask.botAsks);
    if (!reason) return 0;
    const aiIds = named.length ? [...named, ...ask.aiIds.filter((id) => named.includes(id))] : ask.aiIds;
    const ids = sizeChartPicks({
      aiIds, customerText: ask.customerText, botAsks: ask.botAsks, inChat: [...named, ...ask.inChat, ...shownBefore],
      withChart: new Set(withCharts.map((product) => Number(product.id))),
    });
    const social = socialPlatformOf(channelUser.platform);
    // the customer asks for the chart → it comes again (not twice within a minute); the AI / the bot asking her size
    // → a chart that is already in the chat is not sent again for 2 hours (one chat got the same chart 14 times)
    const repeatAfterMin = asksForSizeChart(ask.customerText) ? 1 : 120;
    let sent = 0;
    // products that share ONE chart picture (every T-shirt of a shop) → that picture goes once, not once per product
    const sentNow = new Set<string>();
    for (const id of ids) {
      const product = withCharts.find((p) => Number(p.id) === id);
      if (!product) continue;
      for (const url of productSizeCharts(product).slice(0, 2)) {
        if (sentNow.has(url)) continue;
        sentNow.add(url);
        if (recent.some((row) => row.media_url === url && Number(row.age_min) < repeatAfterMin)) continue;
        const file = simulated ? null : await this.photoFile(url);
        if (!simulated && !file && (!social || social === 'messenger')) {
          this.logger.warn(`product ${product.id} size chart could not be loaded: ${url}`);
          continue;
        }
        const label = `📏 Size chart – ${product.name}`;
        const { messageId, failed } = await this.deliverImage(companyId, conversation, channelUser, channel, social, simulated,
          { url, file, caption: label, fileName: `${product.name} size chart`, what: `product ${product.id} size chart` });
        if (failed) continue;
        await this.messageRepository.save(this.messageRepository.create({
          conversation_id: conversation.id, direction: 'outbound', message_type: 'image', platform: social ?? (channelUser.platform || 'whatsapp'),
          provider_message_id: messageId, delivery_status: messageId ? 'sent' : null, content: label, media_url: url, source: BOT_SOURCE,
          media_note: `bot sent the size chart of our product ${product.name} #${product.id}`,
        }));
        sent += 1;
      }
    }
    if (sent) await this.touch(companyId, conversation.id);
    return sent;
  }

  /**
   * A product photo ready for WhatsApp / Messenger: our own file from disk or downloaded, checked to really be a
   * picture. WEBP / GIF / other formats are turned into JPEG (WhatsApp only takes JPEG and PNG photos).
   */
  private async photoFile(url: string): Promise<{ buffer: Buffer; mimetype: string } | null> {
    let file: { buffer: Buffer; mimetype: string } | null = readOwnProductImage(url);
    if (!file) {
      if (!/^https?:\/\//i.test(url)) return null;
      const response = await fetch(url, { signal: AbortSignal.timeout(20000) }).catch(() => null);
      if (!response?.ok) return null;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > 16 * 1024 * 1024) return null;
      file = { buffer, mimetype: sniffImage(buffer) ?? (response.headers.get('content-type') || '').split(';')[0] };
    }
    const type = sniffImage(file.buffer);
    if (type === 'image/jpeg' || type === 'image/png') return { buffer: file.buffer, mimetype: type };
    const base = SalesBotClient.baseUrl();
    if (!base) return null;
    const converted = await fetch(`${base}/photos/jpeg`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bot-Key': String(process.env.SALES_BOT_API_KEY ?? '') },
      body: JSON.stringify({ image_b64: file.buffer.toString('base64') }),
      signal: AbortSignal.timeout(30000),
    }).then((r) => (r.ok ? r.json() as Promise<{ image_b64?: string }> : null)).catch(() => null);
    return converted?.image_b64 ? { buffer: Buffer.from(converted.image_b64, 'base64'), mimetype: 'image/jpeg' } : null;
  }

  private async touch(companyId: number, conversationId: number) {
    await this.conversationRepository.update(conversationId, { last_message_at: new Date() });
    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', { conversation_id: conversationId, inbound: false });
  }

  /* ───────────────────────── Actions ───────────────────────── */

  private async applyActions(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    result: SalesBotResult, session: BotSession, customerText = ''): Promise<Outcome> {
    const intents = new Set<string>();
    let replyOverride: string | null = null;
    const invoiceOrderIds: number[] = [];
    const invoiceBookingIds: number[] = [];
    let savedOrderId: number | null = null;
    let unavailableItem: string | null = null;
    const who = channelUser.display_name || channelUser.external_user_id;

    const booking = result.booking;
    if (booking?.confirm && booking.service_name && booking.date) {
      const service = booking.service_id
        ? await this.serviceRepository.findOne({ where: { id: Number(booking.service_id), company_id: companyId } })
        : null;
      // a clear date + time is saved in one format ("2026-10-12", "14:30") so the time check can read it
      const date = normalizeBookingDate(booking.date) ?? String(booking.date).slice(0, 40);
      const start = bookingMinutes(booking.time);
      const time = start == null ? String(booking.time ?? '').slice(0, 40) : formatMinutes(start);
      const row = this.bookingRepository.create({
        company_id: companyId, bot_channel_user_id: channelUser.id, conversation_id: conversation.id,
        service_id: service?.id ?? null, service_name: service?.name ?? booking.service_name,
        date, time,
        customer_name: booking.customer_name || channelUser.display_name || '',
        customer_phone: socialPlatformOf(channelUser.platform) ? null : channelUser.external_user_id, // Messenger/Instagram ids are not phone numbers
        notes: booking.notes ?? '', status: 'requested',
        price: service ? Number(service.price) || null : null,
        duration_min: service?.duration_min ?? null,
        created_by: 'bot', agent_id: await this.customerAgent(conversation),
      });
      // the same booking again (the AI sent confirm once more on the customer's "ok" / "thanks"): it is already saved –
      // never answer "that time is taken" because of the customer's own booking
      const same = await this.bookingRepository.findOne({ where: {
        company_id: companyId, bot_channel_user_id: channelUser.id, date, time, service_name: row.service_name,
        status: In(['requested', 'confirmed']) } });
      const taken = same ? null : await this.bookingRepository.manager.transaction(async (manager) => {
        if (start != null && normalizeBookingDate(date)) {
          await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [companyId, date]);
          const day = await this.contextService.bookingDay(companyId, date);
          const duration = day.durationOf(service?.id ?? null);
          if (!isFree(day.busy, start, start + duration, day.capacity)) {
            return nearestFreeTimes(day.busy, start, duration, day.capacity, 3, day.window);
          }
        }
        await manager.save(row);
        return null;
      });
      if (same) {
        // already booked: the AI's own answer goes out, nothing new is saved or sent
      } else if (taken) {
        replyOverride = slotTakenMessage(result.language, date, start as number, taken);
        await this.advanceLead(conversation.id, 'proposal', { booking: `${booking.service_name} ${date} ${time} (time taken)`.trim() });
      } else {
        intents.add('booking');
        if (row.id) invoiceBookingIds.push(row.id);
        await this.advanceLead(conversation.id, 'won', { booking: `${booking.service_name} ${date} ${time}`.trim() });
      }
    } else if (booking?.service_name) {
      await this.advanceLead(conversation.id, 'proposal', { booking: `${booking.service_name} ${booking.date ?? ''} ${booking.time ?? ''}`.trim() });
    }

    const lead = result.lead;
    if (lead && (lead.need || lead.notes)) {
      const lines = [
        '🎯 Sales bot එක එකතු කරපු lead එකක්',
        lead.need ? `අවශ්‍ය දේ: ${lead.need}` : '', lead.budget ? `Budget එක: ${lead.budget}` : '',
        lead.location ? `ප්‍රදේශය: ${lead.location}` : '', lead.contact_time ? `කතා කරන්න හොඳ වෙලාව: ${lead.contact_time}` : '',
        lead.customer_name ? `නම: ${lead.customer_name}` : '', lead.notes ? `සටහන: ${lead.notes}` : '',
      ].filter(Boolean);
      await this.saveBotNote(companyId, channelUser.id, lines.join('\n'));
      await this.advanceLead(conversation.id, 'qualified', {
        need: lead.need, budget: lead.budget, location: lead.location, contact_time: lead.contact_time, name: lead.customer_name,
      });
      intents.add('lead');
    }

    // the AI talks about the summary but sent no order: show the summary of the order in progress
    const pendingNow = session.pending_order;
    const order = orderToHandle(result, pendingNow);
    if (order) {
      const wantSummary = SUMMARY_WORDS.test(String(result.reply ?? '')) || (!String(pendingNow?.address ?? '').trim() && Boolean(String(order.address ?? '').trim()));
      const orderOutcome = await this.handleOrder(companyId, conversation, channelUser, order, session, wantSummary, customerText, who);
      if (orderOutcome.startsWith('saved:')) {
        savedOrderId = Number(orderOutcome.slice(6));
        invoiceOrderIds.push(savedOrderId);
        intents.add('order');
      }
      if (orderOutcome.startsWith('duplicate:')) {
        replyOverride = alreadyPlacedMessage(result.language, Number(orderOutcome.slice(10)));
        intents.add('order_exists');
      }
      if (orderOutcome.startsWith('merged:')) {
        // the customer sent the order again with changes: the Pending order was updated instead of a second order
        const merged = this.lastMerge.get(conversation.id);
        this.lastMerge.delete(conversation.id);
        if (merged?.invoice) invoiceOrderIds.push(merged.invoice);
        if (merged?.totals) replyOverride = changedOrderMessage(result.language, '', merged.totals);
        intents.add('order_changed');
      }
      if (orderOutcome.startsWith('change_noted:')) {
        // the earlier order is already being packed: the change goes to the team as a note – no second order
        replyOverride = changeNotedMessage(result.language, orderOutcome.slice(13));
        intents.add('change_request');
      }
      if (orderOutcome.startsWith('cart:') && session.pending_order) {
        // "order eke mokada thiyenne?" / "total eka?" before the address is in: the items so far + the total,
        // then one line asking for what is still missing – never a "here is your order" line with nothing below it
        const lead = String(result.reply ?? '').trim();
        const keep = lead && lead.length <= 260 && !/total|එකතුව|மொத்தம்/i.test(lead) && !/^\d+ x /m.test(lead);
        replyOverride = `${keep ? `${lead}\n\n` : ''}${cartMessage(result.language, session.pending_order, orderOutcome.slice(5).split(','))}`;
      }
      if (orderOutcome.startsWith('ask:')) {
        // a detail is missing (address, name …). The customer's question comes first: the AI's own answer goes out
        // (it asks for the details itself when it is time). Only a "yes" to confirm, an empty answer or a "here is your
        // summary" line (with no summary to show) is replaced by the short "please send your …" message.
        const said = String(result.reply ?? '').trim();
        if (order.confirm_order || !said || SUMMARY_WORDS.test(said)) {
          const ask = askMissingMessage(result.language, orderOutcome.slice(4).split(','));
          const lastBot = await this.messageRepository.findOne({ where: { conversation_id: conversation.id, direction: 'outbound' }, order: { id: 'DESC' } }).catch(() => null);
          if (String(lastBot?.content ?? '').trim() !== ask) replyOverride = ask;
          else if (said && !SUMMARY_WORDS.test(said)) {
            // already asked with this same message: the AI's own answer goes out (Moodlift 28 Nov: the same line 7 times,
            // while the customer had sent her sizes and asked other things)
          } else {
            // the same ask again and the AI has nothing else: a person finishes this order instead of a loop
            replyOverride = holdMessage(result.language);
            await this.handoff(companyId, conversation, channelUser, 'order_check',
              `Customer ට size / colour හරියට තෝරලා order එක හදන්න bot එකට බැරි වුණා (${orderOutcome.slice(4)}) – කරුණාකර chat එක බලලා order එක දාන්න.`);
            intents.add('handoff');
          }
        }
      }
      if (orderOutcome === 'summary' && session.pending_order) {
        replyOverride = summaryMessage(result.language, session.pending_order);
      }
      if (orderOutcome === 'summary_shown' && session.pending_order) {
        // the AI's short lead line ("Hari, meka thamai order eka:") + the exact summary; a long AI summary is replaced
        const lead = String(result.reply ?? '').trim();
        replyOverride = `${lead && lead.length <= 260 && !/total|එකතුව|மொத்தம்/i.test(lead) ? `${lead}\n\n` : ''}${summaryMessage(result.language, session.pending_order)}`;
      }
      if (orderOutcome === 'unchanged' && session.pending_order) {
        // nothing changed: only when the customer asked to see the summary again ("summary eka ewanna") it comes again
        const lead = String(result.reply ?? '').trim();
        if (!lead || (lead.length <= 90 && SUMMARY_WORDS.test(lead))) replyOverride = summaryMessage(result.language, session.pending_order);
      }
      if (orderOutcome.startsWith('duplicate:')) {
        const [no, list] = orderOutcome.slice(10).split('|');
        replyOverride = list ? sameOrderMessage(result.language, no, list) : alreadyPlacedMessage(result.language, Number(no));
      }
      if (orderOutcome.startsWith('unavailable:')) {
        replyOverride = unavailableMessage(result.language, orderOutcome.slice(12));
        unavailableItem = orderOutcome.slice(12);
      }
      if (orderOutcome.startsWith('blocked:')) {
        replyOverride = holdMessage(result.language);
        await this.handoff(companyId, conversation, channelUser, 'order_check', `Order එක check කරන්න ඕනේ: ${orderOutcome.slice(8)}`);
        intents.add('handoff');
      }
    }

    if (result.order_change) {
      const change = await this.handleOrderChange(companyId, conversation, channelUser, result.order_change, who);
      if (change.intent) intents.add(change.intent);
      if (change.invoice) invoiceOrderIds.push(change.invoice);
      // the real new total from the system – the AI's own sums were wrong ("Rs 2,980, delivery free" while the order
      // said Rs 3,995); amounts the AI wrote are left out and the saved order's total is added
      if (change.totals && !replyOverride) replyOverride = changedOrderMessage(result.language, String(result.reply ?? ''), change.totals);
      if (change.hold) replyOverride = changeHoldMessage(result.language);
      if (change.unavailable) { replyOverride = unavailableMessage(result.language, change.unavailable); unavailableItem = change.unavailable; }
      if (change.handoff) {
        await this.handoff(companyId, conversation, channelUser, 'bot_handoff', change.handoff);
        intents.add('handoff');
      }
    }

    if (result.cancel_request) {
      const cancel = await this.handleCancel(companyId, conversation, channelUser, result.cancel_request, who);
      if (cancel.intent) intents.add(cancel.intent);
      if (cancel.handoff) {
        await this.handoff(companyId, conversation, channelUser, 'bot_handoff', cancel.handoff);
        intents.add('handoff');
      }
    }

    if (result.booking_change) {
      const change = await this.handleBookingChange(companyId, conversation, channelUser, result.booking_change, result.language, who);
      if (change.intent) intents.add(change.intent);
      if (change.replyOverride) replyOverride = change.replyOverride;
      if (change.invoice && !invoiceBookingIds.includes(change.invoice)) invoiceBookingIds.push(change.invoice);
    }

    if (result.booking_cancel) {
      const cancelled = await this.handleBookingCancel(companyId, conversation, channelUser, result.booking_cancel, who);
      if (cancelled) intents.add('booking_cancelled');
    }

    if (result.send_invoice) {
      if (result.send_invoice.booking_id) {
        const bookingRow = await this.findOpenBooking(companyId, channelUser.id, result.send_invoice.booking_id, true);
        if (bookingRow && !invoiceBookingIds.includes(bookingRow.id)) invoiceBookingIds.push(bookingRow.id);
        if (bookingRow) intents.add('invoice');
      } else {
        const order = await this.findInvoiceOrder(companyId, channelUser.id, result.send_invoice.order_id);
        if (order && !invoiceOrderIds.includes(order.id)) invoiceOrderIds.push(order.id);
        if (order) intents.add('invoice');
      }
    }

    for (const note of result.notes ?? []) {
      await this.handleSpecialNote(companyId, conversation, channelUser, note, savedOrderId, session, who);
      intents.add('note');
    }

    if (result.handoff?.needed && !intents.has('handoff')) {
      await this.handoff(companyId, conversation, channelUser, 'bot_handoff', result.handoff.reason || 'Bot එක team එකේ කෙනෙක්ව ඉල්ලුවා.');
      intents.add('handoff');
    }
    return { intent: intents.size ? [...intents].join(',') : null, replyOverride, invoiceOrderIds, invoiceBookingIds, unavailableItem };
  }

  /** The agent a bot order / booking counts for: the agent who accepted this chat. Nobody yet → set when an agent accepts. */
  private async customerAgent(conversation: BotConversation): Promise<number | null> {
    const fresh = await this.conversationRepository.findOne({ where: { id: conversation.id } });
    return fresh?.assigned_agent_id && fresh.status === 'active' ? Number(fresh.assigned_agent_id) : null;
  }

  /** A booking of this customer (requested / confirmed; any status when `any`), or their latest open one. */
  private async findOpenBooking(companyId: number, channelUserId: number, bookingId?: number, any = false): Promise<BotBooking | null> {
    const qb = this.bookingRepository.createQueryBuilder('b')
      .where('b.company_id = :companyId AND b.bot_channel_user_id = :channelUserId', { companyId, channelUserId });
    if (!any) qb.andWhere("b.status IN ('requested', 'confirmed')");
    if (bookingId) qb.andWhere('b.id = :bookingId', { bookingId: Number(bookingId) });
    return qb.orderBy('b.id', 'DESC').getOne();
  }

  private appendBookingNote(row: BotBooking, text: string) {
    const now = sriLankaNow();
    const stamp = `${now.date} ${now.label.split(' ').pop()}`; // 2026-10-10 14:20
    row.notes = [String(row.notes ?? '').trim(), `[${stamp}] ${text}`].filter(Boolean).join('\n').slice(-4000);
  }

  /**
   * Customer changes an open booking (like a Pending order): new date / time / service, checked against the
   * booked times (its own old time does not count). A confirmed booking goes back to "requested" – the team
   * confirms the new time. A note records what changed.
   */
  private async handleBookingChange(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    change: NonNullable<SalesBotResult['booking_change']>, language: string, who: string): Promise<{ intent: string | null; replyOverride?: string; invoice?: number }> {
    const row = await this.findOpenBooking(companyId, channelUser.id, change.booking_id);
    if (!row) return { intent: null };
    const request = String(change.request ?? '').trim() || 'wants to change the booking';
    const service = change.service_id && Number(change.service_id) !== Number(row.service_id)
      ? await this.serviceRepository.findOne({ where: { id: Number(change.service_id), company_id: companyId } })
      : null;
    const date = normalizeBookingDate(change.date) ?? row.date;
    const start = bookingMinutes(change.time) ?? bookingMinutes(row.time);
    const time = start == null ? row.time : formatMinutes(start);
    const before = `${row.service_name} ${row.date} ${row.time}`.trim();
    const serviceId = service?.id ?? row.service_id;

    const taken = await this.bookingRepository.manager.transaction(async (manager) => {
      if (start != null && normalizeBookingDate(date)) {
        await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [companyId, date]);
        const day = await this.contextService.bookingDay(companyId, date, { excludeId: row.id });
        const duration = day.durationOf(serviceId);
        if (!isFree(day.busy, start, start + duration, day.capacity)) return nearestFreeTimes(day.busy, start, duration, day.capacity, 3, day.window);
      }
      if (service) {
        row.service_id = service.id;
        row.service_name = service.name;
        row.price = Number(service.price) || null;
        row.duration_min = service.duration_min ?? null;
      }
      const wasConfirmed = row.status === 'confirmed';
      row.date = date;
      row.time = time;
      if (change.notes?.trim()) this.appendBookingNote(row, `Customer note: ${change.notes.trim()}`);
      this.appendBookingNote(row, `✏️ Changed by the customer: ${before} → ${row.service_name} ${date} ${time} (${request})${wasConfirmed ? ' – was confirmed, please confirm the new time' : ''}`);
      if (wasConfirmed) row.status = 'requested';
      await manager.save(row);
      return null;
    });
    if (taken) return { intent: null, replyOverride: slotTakenMessage(language, date, start as number, taken) };
    await this.notifyTeam(companyId, 'booking_changed', 'MEDIUM', `Booking #${row.id} changed by the customer`,
      `${who}: ${before} → ${row.service_name} ${row.date} ${row.time}`, conversation.id);
    await this.advanceLead(conversation.id, 'won', { booking: `${row.service_name} ${row.date} ${row.time}`.trim() });
    return { intent: 'booking_changed', invoice: row.id };
  }

  /** Customer cancels an open booking: cancelled right away (the time is free again), with a note and a team alert. */
  private async handleBookingCancel(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    cancel: NonNullable<SalesBotResult['booking_cancel']>, who: string): Promise<boolean> {
    const row = await this.findOpenBooking(companyId, channelUser.id, cancel.booking_id);
    if (!row) return false;
    const reason = String(cancel.reason ?? '').trim() || 'no reason given';
    this.appendBookingNote(row, `❌ Customer order එක cancel කළා: ${reason}`);
    row.status = 'cancelled';
    await this.bookingRepository.save(row);
    await this.notifyTeam(companyId, 'booking_cancelled', 'MEDIUM', `Booking #${row.id} cancelled by the customer`,
      `${who}: ${row.service_name} ${row.date} ${row.time} – ${reason}`, conversation.id);
    return true;
  }

  /* ───────────────── Follow-ups (interested customers who went quiet) ───────────────── */

  /**
   * The customer's last message: id + time as a real instant. bot_message.created_at has no time zone, so it is
   * converted in SQL with the same session time zone that wrote it (safe whatever TZ the server or database uses).
   */
  private async lastInbound(conversationId: number): Promise<{ id: number; at: Date } | null> {
    const [row] = (await this.conversationRepository.query(
      `SELECT id, created_at::timestamptz AS at FROM bot_message WHERE conversation_id = $1 AND direction::text = 'inbound' ORDER BY id DESC LIMIT 1`,
      [conversationId])) as Array<{ id: number; at: Date }>;
    if (!row) return null;
    const at = new Date(row.at);
    return { id: Number(row.id), at: at.getTime() > Date.now() ? new Date() : at };
  }

  private static hoursOf(settings: { followup_first_hours?: number | string | null; followup_second_hours?: number | string | null }) {
    return { firstHours: Number(settings.followup_first_hours ?? 3), secondHours: Math.min(22, Number(settings.followup_second_hours ?? 22)) };
  }

  /** After every bot reply: plan follow-up 1, or mark the chat converted / stopped. */
  private async planFollowUpAfterReply(companyId: number, conversation: BotConversation, result: SalesBotResult,
    outcome: Outcome, session: BotSession) {
    if (!result.interest && (result.usage.calls ?? 1) === 0) return; // no AI call ("thanks", welcome): nothing new
    const current = await this.conversationRepository.findOne({ where: { id: conversation.id }, relations: ['channelUser'] });
    if (!current) return;
    const intents = String(outcome.intent ?? '').split(',');
    const off = current.followup_status === 'off'; // the team switched follow-ups off for this chat: never change that
    const patch: Partial<Pick<BotConversation, 'followup_status' | 'followup_interest' | 'followup_note' | 'followup_due_at' | 'followup_count' | 'followup_quiet_since'>> = {
      followup_interest: result.interest ?? current.followup_interest ?? null,
    };
    if (result.followup_note) patch.followup_note = result.followup_note;
    // a person was asked for in the last 24 h, or an agent took the chat: no automatic follow-ups
    const handoffOpen = Boolean(current.channelUser?.manual_mode) || Number(session.handoff_at ?? 0) > Date.now() / 1000 - 24 * 3600;
    if (intents.includes('order') || intents.includes('booking')) {
      Object.assign(patch, { followup_status: off ? 'off' : current.followup_status ? 'converted' : null, followup_due_at: null });
    } else if (intents.includes('handoff') || handoffOpen) {
      Object.assign(patch, { followup_status: off ? 'off' : current.followup_status ? 'stopped' : null, followup_due_at: null });
    } else if (off) {
      patch.followup_due_at = null;
    } else if (result.interest === 'none') {
      // said no / not buying now: no follow-up (and an old order draft does not count any more)
      Object.assign(patch, { followup_status: current.followup_status === 'waiting' ? 'stopped' : current.followup_status, followup_due_at: null });
    } else if (result.interest === 'interested' || result.interest === 'ready' || (result.order?.items?.length && result.interest !== 'browsing')) {
      const settings = await this.contextService.getSettings(companyId);
      const last = await this.lastInbound(conversation.id);
      const quietSince = last?.at ?? new Date();
      const hours = SalesBotEngineService.hoursOf(settings);
      const due = settings.followup_enabled && !(await this.followUpCapReached(conversation.id))
        ? planFollowUp({ quietSince, number: 1, ...hours, now: new Date() }) ?? planFollowUp({ quietSince, number: 2, ...hours, now: new Date() })
        : null;
      Object.assign(patch, { followup_status: due ? 'waiting' : null, followup_due_at: due, followup_count: 0, followup_quiet_since: quietSince });
      await this.advanceLead(conversation.id, 'qualified', { interest: result.interest, wants: result.followup_note });
    } else {
      // browsing: no follow-up
      Object.assign(patch, { followup_status: current.followup_status === 'waiting' ? null : current.followup_status, followup_due_at: null });
    }
    await this.conversationRepository.update(conversation.id, patch);
  }

  /** Never more than 2 follow-ups in 24 hours or 4 in 7 days for one chat (whatever happens in between). */
  private async followUpCapReached(conversationId: number): Promise<boolean> {
    const [row] = (await this.conversationRepository.query(
      `SELECT COUNT(*) FILTER (WHERE created_at::timestamptz > NOW() - INTERVAL '24 hours')::int AS day,
              COUNT(*)::int AS week
         FROM bot_message WHERE conversation_id = $1 AND intent LIKE 'followup_%' AND created_at::timestamptz > NOW() - INTERVAL '7 days'`,
      [conversationId])) as Array<{ day: number; week: number }>;
    return Number(row?.day ?? 0) >= 2 || Number(row?.week ?? 0) >= 4;
  }

  /** A new customer message cancels the planned follow-up (the reply to it plans a new one). */
  private async cancelPlannedFollowUp(conversationId: number) {
    await this.conversationRepository.query(
      `UPDATE bot_conversation SET followup_due_at = NULL, followup_status = NULL WHERE id = $1 AND followup_status = 'waiting'`, [conversationId]);
  }

  private followUpBusy = false;

  /** Sends the follow-ups that are due (runs every minute). */
  async runDueFollowUps() {
    if (this.followUpBusy) return;
    this.followUpBusy = true;
    try {
      const raw: unknown = await this.conversationRepository.query(
        `UPDATE bot_conversation SET followup_due_at = NULL
          WHERE id IN (SELECT id FROM bot_conversation WHERE followup_status = 'waiting' AND followup_due_at <= NOW()
                        ORDER BY followup_due_at LIMIT 20 FOR UPDATE SKIP LOCKED)
          RETURNING id`);
      // postgres UPDATE … RETURNING comes back as [rows, count]
      const rows = (Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw) as Array<{ id: number }>;
      for (const row of rows) {
        const id = Number(row.id);
        if (this.running.has(id) || this.timers.has(id)) {
          // the customer is writing right now: their reply plans again
          await this.conversationRepository.query(`UPDATE bot_conversation SET followup_status = NULL WHERE id = $1 AND followup_status = 'waiting'`, [id]);
          continue;
        }
        this.running.add(id);
        try {
          await this.sendFollowUp(id);
        } catch (error) {
          this.logger.warn(`follow-up for conversation ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
          await this.retryFollowUp(id);
        } finally {
          this.running.delete(id);
        }
      }
    } finally {
      this.followUpBusy = false;
    }
  }

  /** A temporary problem (AI / network): try again in 10 minutes while the 24-hour window allows it. */
  private async retryFollowUp(conversationId: number) {
    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId } });
    if (!conversation || conversation.followup_status !== 'waiting') return;
    const quiet = conversation.followup_quiet_since ? new Date(conversation.followup_quiet_since).getTime() : 0;
    const retryAt = new Date(Date.now() + 10 * 60_000);
    const ok = quiet && retryAt.getTime() < quiet + FOLLOWUP_WINDOW_HOURS * 3_600_000 - 15 * 60_000;
    await this.conversationRepository.query(
      `UPDATE bot_conversation SET followup_due_at = $2, followup_status = $3 WHERE id = $1 AND followup_status = 'waiting'`,
      [conversationId, ok ? retryAt : null, ok ? 'waiting' : null]);
  }

  private async sendFollowUp(conversationId: number) {
    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId }, relations: ['channelUser'] });
    const channelUser = conversation?.channelUser;
    if (!conversation || !channelUser || conversation.followup_status !== 'waiting') return;
    const end = (status: string | null) =>
      this.conversationRepository.query(`UPDATE bot_conversation SET followup_status = $2, followup_due_at = NULL WHERE id = $1 AND followup_status = 'waiting'`, [conversationId, status]);
    const companyId = Number(channelUser.company_id);
    const settings = await this.contextService.getSettings(companyId);
    if (!settings.followup_enabled) return end('stopped');

    const lastIn = await this.lastInbound(conversationId);
    const last = await this.messageRepository.findOne({ where: { conversation_id: conversationId }, order: { id: 'DESC' } });
    if (!lastIn || !last || last.direction === 'inbound') return end(null); // the customer answered: their reply plans again
    const quietSince = lastIn.at;
    const planned = conversation.followup_quiet_since ? new Date(conversation.followup_quiet_since).getTime() : 0;
    if (Math.abs(planned - quietSince.getTime()) > 5_000) return end(null); // planned for an older message
    if (Date.now() - quietSince.getTime() > FOLLOWUP_WINDOW_HOURS * 3_600_000) return end(Number(conversation.followup_count) > 0 ? 'sent' : 'expired');
    // a person wrote after the customer (agent reply, template, broadcast) or the chat is with the team → stop
    const others = await this.messageRepository.createQueryBuilder('m')
      .where('m.conversation_id = :conversationId AND m.id > :after', { conversationId, after: lastIn.id })
      .andWhere("m.direction::text = 'outbound'")
      .andWhere("COALESCE(m.source, '') <> :bot", { bot: BOT_SOURCE })
      .andWhere("COALESCE(m.source, '') <> 'sms'") // an SMS (campaign / one-off) is not an answer in this chat
      .getCount();
    const handedOver = Number((this.readSessionState(channelUser.session_state).sales_bot as BotSession | undefined)?.handoff_at ?? 0) > Date.now() / 1000 - 24 * 3600;
    if (others || handedOver || channelUser.manual_mode) return end('stopped');
    const simulated = String((await this.messageRepository.findOne({ where: { id: lastIn.id } }))?.provider_message_id ?? '').startsWith('sim-');
    if (simulated && !SalesBotEngineService.testMode()) return end('stopped');
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!(await this.botMayReply(company, conversation, channelUser, simulated))) return end('stopped');
    const ordered = await this.orderRepository.createQueryBuilder('o')
      .where('o.company_id = :companyId AND o.bot_channel_user_id = :userId AND o.created_at::timestamptz >= :since',
        { companyId, userId: channelUser.id, since: quietSince })
      .getCount();
    if (ordered) return end('converted');
    const optedOut = (await this.conversationRepository.query(
      'SELECT 1 FROM marketing_optout WHERE company_id = $1 AND bot_channel_user_id = $2 LIMIT 1', [companyId, channelUser.id]).catch(() => [])) as unknown[];
    if (optedOut.length) return end('stopped');
    if (await this.followUpCapReached(conversationId)) return end('sent');

    const hours = SalesBotEngineService.hoursOf(settings);
    const max = hours.secondHours > 0 ? 2 : 1;
    const number = Number(conversation.followup_count ?? 0) + 1;
    if (number > max) return end('sent');
    const anyTime = SalesBotEngineService.testMode() && process.env.SALES_BOT_FOLLOWUP_ANY_TIME === 'true'; // tests only
    if (!anyTime && !isDaytime(new Date())) {
      const due = planFollowUp({ quietSince, number: number as 1 | 2, ...hours, now: new Date(), lastSentAt: conversation.followup_last_at });
      if (due) await this.conversationRepository.query(`UPDATE bot_conversation SET followup_due_at = $2 WHERE id = $1 AND followup_status = 'waiting'`, [conversationId, due]);
      else await end(number > 1 ? 'sent' : 'expired');
      return;
    }

    const social = socialPlatformOf(channelUser.platform);
    const channel = simulated || social ? null : await this.whatsappService.getChannelForCompany(companyId, channelUser.external_user_id).catch(() => null);
    const sessionState = this.readSessionState(channelUser.session_state);
    const session: BotSession = (sessionState.sales_bot as BotSession) ?? {};
    const context = await this.contextService.build(companyId, channelUser.id, botChannel(social), { conversationId });
    const result = await this.client.reply({
      company_id: companyId, customer_id: channelUser.id, message: '', history: await this.history(conversationId, last.id + 1),
      session: {
        language: session.language, pending_order: session.pending_order ?? null, channel: botChannel(social), memory: session.memory ?? '', profile_name: channelUser.display_name ?? '',
        followup: { number, max, note: conversation.followup_note ?? '', hours_quiet: Math.round((Date.now() - quietSince.getTime()) / 3_600_000) },
      },
      media: null, context,
    });
    await this.usageRepository.save(this.usageRepository.create({
      company_id: companyId, conversation_id: conversationId, model: result.usage.model,
      input_tokens: result.usage.input_tokens, cached_tokens: result.usage.cached_tokens, output_tokens: result.usage.output_tokens,
      calls: result.usage.calls ?? 1, cost_usd: result.usage.cost_usd, latency_ms: result.usage.latency_ms, is_test: false,
      thinking_tokens: result.usage.thinking_tokens ?? 0, tools_used: usageTools(result.tools_used),
    }));
    if (result.reply && takeFileCodes(result.reply).codes.length) result.reply = takeFileCodes(result.reply).text;
    if (!result.reply) return end(null);
    // last check right before sending: the customer wrote, or the team stopped it, while the AI was thinking
    const newest = await this.messageRepository.findOne({ where: { conversation_id: conversationId }, order: { id: 'DESC' } });
    const fresh = await this.conversationRepository.findOne({ where: { id: conversationId } });
    if ((newest && newest.id !== last.id) || fresh?.followup_status !== 'waiting' || this.timers.has(conversationId)) return;
    const delivered = await this.sendText(companyId, conversation, channelUser, channel, result.reply, `followup_${number}`, simulated);
    if (!delivered) {
      await this.retryFollowUp(conversationId);
      return;
    }
    const sentAt = new Date();
    const next = number < max ? planFollowUp({ quietSince, number: 2, ...hours, now: sentAt, lastSentAt: sentAt }) : null;
    await this.conversationRepository.query(
      `UPDATE bot_conversation SET followup_count = $2, followup_total = followup_total + 1, followup_last_at = $3,
              followup_due_at = $4, followup_status = $5
        WHERE id = $1 AND followup_status = 'waiting' AND followup_count = $6`,
      [conversationId, number, sentAt, next, next ? 'waiting' : 'sent', number - 1]);
    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', { conversation_id: conversationId, followup: number });
    this.logger.log(`conv ${conversationId}: follow-up ${number} sent, $${result.usage.cost_usd.toFixed(5)}`);
  }

  /* ───────────────── Special notes, order changes, cancellations, lead stages ───────────────── */

  /** Alert for the team: stored for the Notifications feed + live event for open dashboards. */
  private async notifyTeam(companyId: number, kind: BotNotificationKind, priority: 'LOW' | 'MEDIUM' | 'HIGH',
    title: string, message: string, conversationId: number | null, orderId: number | null = null) {
    await this.notificationRepository.save(this.notificationRepository.create({
      company_id: companyId, kind, priority, title: title.slice(0, 255), message, conversation_id: conversationId, order_id: orderId,
    }));
    this.pusherService.trigger(`company-${companyId}`, 'bot_notification', { kind, priority, title, message, conversation_id: conversationId, order_id: orderId });
  }

  /**
   * The AI did not fill the shop's details form: the customer's own details message(s) of the last 3 hours (the ones
   * with a phone number or several lines – "Name / Address / 0771234567 / Advance 1000 / 8XL") go into the order note
   * as she wrote them, so nothing she said (delivery date, advance paid, sizes) is lost.
   */
  private async customerDetailsMessage(conversationId: number): Promise<string> {
    const rows = (await Promise.resolve().then(() => this.messageRepository.query(
      `SELECT content FROM bot_message WHERE conversation_id = $1 AND direction::text = 'inbound' AND message_type::text = 'text'
          AND created_at > NOW() - INTERVAL '3 hours' AND COALESCE(content, '') <> '' ORDER BY id DESC LIMIT 12`, [conversationId])).catch(() => [])) as Array<{ content: string }>;
    const picked = rows.map((row) => String(row.content).trim())
      .filter((text) => /(?:\+?94|0)(?:[\s.-]?\d){9}/.test(text) || (text.split('\n').filter((line) => line.trim()).length >= 3 && text.length >= 25))
      .slice(0, 2).reverse();
    if (!picked.length) return '';
    return ['📋 Customer details (as the customer sent them):', ...picked.map((text) => text.slice(0, 600))].join('\n');
  }

  /** Adds a dated line to the order's note (admin_note), keeping what is already there. */
  private async appendOrderNote(orderId: number, line: string) {
    const order = await this.orderRepository.findOne({ where: { id: orderId } });
    if (!order) return;
    const next = [order.admin_note?.trim(), `${line} (${stamp()})`].filter(Boolean).join('\n');
    await this.orderRepository.update(orderId, { admin_note: next.slice(-5000) });
  }

  /** The order the customer wants an invoice for: the one they named, else their newest non-cancelled order. */
  private async findInvoiceOrder(companyId: number, channelUserId: number, orderId?: number | null): Promise<BotOrder | null> {
    if (orderId) {
      // the bot names orders by the shop's number (#12); an older chat may still name the internal id
      const named = await this.orderRepository.findOne({ where: { order_no: Number(orderId), company_id: companyId, bot_channel_user_id: channelUserId } })
        ?? await this.orderRepository.findOne({ where: { id: Number(orderId), company_id: companyId, bot_channel_user_id: channelUserId } });
      if (named) return named;
    }
    return this.orderRepository
      .createQueryBuilder('o')
      .where('o.company_id = :companyId AND o.bot_channel_user_id = :channelUserId', { companyId, channelUserId })
      .andWhere("o.status::text <> 'Cancelled'")
      .orderBy('o.id', 'DESC')
      .getOne();
  }

  /** The order the customer named, else their newest order that is not delivered or cancelled. */
  private async findOpenOrder(companyId: number, channelUserId: number, orderId?: number | null): Promise<BotOrder | null> {
    if (orderId) {
      // the bot names orders by the shop's number (#12); an older chat may still name the internal id
      const named = await this.orderRepository.findOne({ where: { order_no: Number(orderId), company_id: companyId, bot_channel_user_id: channelUserId }, relations: ['items'] })
        ?? await this.orderRepository.findOne({ where: { id: Number(orderId), company_id: companyId, bot_channel_user_id: channelUserId }, relations: ['items'] });
      if (named) return named;
    }
    return this.orderRepository
      .createQueryBuilder('o')
      .leftJoinAndSelect('o.items', 'items')
      .where('o.company_id = :companyId AND o.bot_channel_user_id = :channelUserId', { companyId, channelUserId })
      .andWhere("o.status::text NOT IN ('Delivered', 'Cancelled')")
      .orderBy('o.id', 'DESC')
      .getOne();
  }

  /**
   * Moves the chat forward in Lead Management (never backwards, so manual moves are kept).
   * won / lost always apply (order saved / order cancelled).
   */
  private async advanceLead(conversationId: number, stage: LeadStage, details?: Record<string, unknown>) {
    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId } });
    if (!conversation) return;
    const current = (conversation.lead_stage ?? 'new') as LeadStage;
    let next = current;
    // a Won / Lost picked by a person is final for the bot
    const handSetFinal = conversation.lead_stage_manual && (current === 'won' || current === 'lost');
    if (handSetFinal) next = current;
    else if (stage === 'won' || stage === 'lost') next = stage;
    else if (current !== 'won' && current !== 'lost' && LEAD_RANK[stage] > LEAD_RANK[current]) next = stage;
    const cleaned = Object.fromEntries(Object.entries(details ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== ''));
    const hasDetails = Object.keys(cleaned).length > 0;
    if (next === current && !hasDetails) return;
    await this.conversationRepository.update(conversationId, {
      lead_stage: next,
      ...(hasDetails ? { lead_details: { ...(conversation.lead_details ?? {}), ...cleaned, updated_at: new Date().toISOString() } } : {}),
    });
  }

  /**
   * A Sales bot note for the customer – but not the same note again: the bot often hands the same chat over (or gets
   * the same special note) several times in a few minutes, and the team then saw the note twice / three times.
   * The same text for the same customer within 24 hours is skipped.
   */
  async saveBotNote(companyId: number, channelUserId: number, content: string): Promise<boolean> {
    const text = content.trim();
    if (!text) return false;
    let same: unknown = null;
    try {
      [same] = await this.noteRepository.query(
        `SELECT 1 FROM bot_customer_note
          WHERE company_id = $1 AND bot_channel_user_id = $2 AND created_by_user_id IS NULL AND content = $3
            AND created_at >= NOW() - INTERVAL '24 hours' LIMIT 1`,
        [companyId, channelUserId, text],
      );
    } catch {
      same = null; // could not check: save it (a note too many is better than a lost one)
    }
    if (same) return false;
    await this.noteRepository.save(this.noteRepository.create({
      company_id: companyId, bot_channel_user_id: channelUserId, content: text,
      created_by_user_id: null, created_by_name: 'Sales bot',
    }));
    return true;
  }

  private async handleSpecialNote(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    note: { text: string; about?: 'order' | 'customer' }, savedOrderId: number | null, session: BotSession, who: string) {
    if (note.about === 'order') {
      const order = savedOrderId ? { id: savedOrderId } : await this.findOpenOrder(companyId, channelUser.id);
      if (order) {
        await this.appendOrderNote(order.id, `📝 විශේෂ සටහන: ${note.text}`);
        await this.notifyTeam(companyId, 'special_note', 'MEDIUM', `Special note on order #${orderNo(order)}`, `${who}: ${note.text}`, conversation.id, order.id);
        return;
      }
      if (session.pending_order) {
        // order not saved yet – the note goes into the order note when it is saved
        session.pending_order.notes = [...(session.pending_order.notes ?? []), note.text].slice(-10);
        await this.notifyTeam(companyId, 'special_note', 'LOW', `Special note from ${who}`, `${note.text} (for the order being placed)`, conversation.id);
        return;
      }
    }
    await this.saveBotNote(companyId, channelUser.id, `📝 Customer ගේ විශේෂ සටහන: ${note.text}`);
    await this.notifyTeam(companyId, 'special_note', 'MEDIUM', `Special note from ${who}`, note.text, conversation.id);
  }

  /** Pending → the bot edits the order. Confirmed / Processing → request only. Shipped → request + a person. */
  private async handleOrderChange(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    change: NonNullable<SalesBotResult['order_change']>, who: string): Promise<{ intent: string | null; invoice?: number; hold?: boolean; handoff?: string; unavailable?: string;
      totals?: { id: number; order_no?: number | null; items: Array<{ quantity: number; product_name: string; variant_text: string | null; total_price: number }>; fee: number | null; total: number } }> {
    const order = await this.findOpenOrder(companyId, channelUser.id, change.order_id);
    const request = String(change.request ?? '').trim() || 'wants to change the order';
    if (!order) return { intent: null };

    if (order.status !== 'Pending') {
      await this.appendOrderNote(order.id, `🔔 Customer order එක වෙනස් කරන්න ඉල්ලුවා: ${request}`);
      await this.notifyTeam(companyId, 'change_request', 'HIGH', `Change request for order #${orderNo(order)} (${order.status})`, `${who}: ${request}`, conversation.id, order.id);
      return order.status === 'Shipped'
        ? { intent: 'change_request', handoff: `Order #${orderNo(order)} already shipped – customer wants a change: ${request}` }
        : { intent: 'change_request' };
    }

    // Pending: apply the change – prices and delivery fee are recalculated here, never taken from the AI
    const before = orderFingerprint(order, order.items ?? []);
    let items = order.items ?? [];
    let weight = Number(order.total_weight_kg ?? 0);
    if (change.items?.length) {
      // the customer did not write a number like that → do not change the quantity (the AI misread something)
      const oldQty = new Map((order.items ?? []).map((item) => [Number(item.product_id), Number(item.quantity)]));
      const said = `${request} ${String(change.request ?? '')}`;
      const jump = change.items.find((item) => {
        const qty = Math.round(Number(item.quantity) || 1);
        const before = oldQty.get(Number(item.product_id)) ?? 0;
        return qty > Math.max(5, before * 3) && !new RegExp(`(^|\\D)${qty}(\\D|$)`).test(said);
      });
      if (jump) {
        await this.appendOrderNote(order.id, `🔔 Order quantity එක ${jump.quantity} ට වෙනස් කරන්න AI එක හැදුවා – customer එහෙම කිව්වේ නැති නිසා වෙනස් කළේ නැහැ. Check කරන්න: ${request}`);
        await this.notifyTeam(companyId, 'change_request', 'HIGH', `Check order #${orderNo(order)} quantity`, `${who}: ${request} (AI wanted quantity ${jump.quantity})`, conversation.id, order.id);
        return { intent: 'change_request', hold: true };
      }
      const priced = await this.priceItems(companyId, change.items);
      // an item that is not available now → tell the customer, the order stays as it is
      if (priced.problem.startsWith('unavailable:')) return { intent: null, unavailable: priced.problem.slice(12) };
      if (priced.problem || !priced.items.length) {
        await this.appendOrderNote(order.id, `🔔 Customer order එක වෙනස් කරන්න ඉල්ලුවා (bot එකට වෙනස් කරන්න බැරි වුණා: ${priced.problem || 'items නැහැ'}): ${request}`);
        await this.notifyTeam(companyId, 'change_request', 'HIGH', `Change request for order #${orderNo(order)}`, `${who}: ${request}`, conversation.id, order.id);
        return { intent: 'change_request', hold: true };
      }
      await this.orderItemRepository.delete({ order_id: order.id });
      for (const item of priced.items) {
        await this.orderItemRepository.save(this.orderItemRepository.create({
          order_id: order.id, product_id: item.product_id, product_name: item.product_name,
          variant_text: item.variant_name || null, quantity: item.quantity, unit_price: item.unit_price, total_price: item.total_price,
        }));
      }
      items = await this.orderItemRepository.find({ where: { order_id: order.id } });
      weight = Math.round(priced.items.reduce((sum, item) => sum + item.weight_kg * item.quantity, 0) * 1000) / 1000;
    }
    const subtotal = items.reduce((sum, item) => sum + Number(item.total_price || 0), 0);
    const zones = await this.zoneRepository.find({ where: { company_id: companyId } });
    const area = String(change.delivery_area ?? order.delivery_area ?? '').trim();
    const zone = area ? findZone(zones, area) : null;
    const shop = await this.contextService.getSettings(companyId);
    const fee = zone ? orderDeliveryFee(zone, weight, subtotal, shop.free_delivery_over, shop.delivery_rules,
      items.map((item) => ({ product_id: item.product_id, product_name: item.product_name, option: item.variant_text, quantity: Number(item.quantity) })))
      : order.delivery_fee == null ? null : Number(order.delivery_fee);
    // "0764264699 / 0769906256": the first number is the order phone, the others go into the note (never glued together)
    const { phone: firstPhone, others: otherPhones } = splitOrderPhones(String(change.customer_phone ?? ''));
    const phone = String(firstPhone ?? '').replace(/[^\d+]/g, '');
    if (otherPhones.length) await this.appendOrderNote(order.id, `📞 තවත් දුරකථන අංකයක්: ${otherPhones.join(' / ')}`);
    await this.orderRepository.update(order.id, {
      total_amount: subtotal + (fee ?? 0), delivery_fee: fee, total_weight_kg: weight || null,
      delivery_area: zone?.area ?? order.delivery_area,
      ...(change.address?.trim() ? { address: change.address.trim() } : {}),
      ...(change.customer_name?.trim() ? { customer_name: change.customer_name.trim().slice(0, 255) } : {}),
      ...(phone.replace(/\D/g, '').length >= 9 ? { customer_phone: phone } : {}),
    });
    await this.orderHistoryRepository.save(this.orderHistoryRepository.create({
      order_id: order.id, status: 'Pending', message: `Order changed by the customer in chat (sales bot): ${request}`, changed_by_user_id: null, changed_by_name: 'Bot',
    }));
    await this.stock?.syncOrderSafe(order.id);
    await this.appendOrderNote(order.id, `✏️ Customer order එක වෙනස් කළා: ${request}`);
    await this.notifyTeam(companyId, 'order_changed', 'MEDIUM', `Order #${orderNo(order)} changed by the customer`, `${who}: ${request}`, conversation.id, order.id);
    await this.advanceLead(conversation.id, 'won', { order_value: subtotal + (fee ?? 0), order_id: order.id });
    // a new invoice only when the order really changed (items, prices, total, name, address, phone) – the AI often
    // sends the same order again, and the customer got the same invoice 5 times
    const after = await this.orderRepository.findOne({ where: { id: order.id } });
    const changed = !after || orderFingerprint(after, items) !== before;
    const totals = { id: order.id, order_no: order.order_no, fee, total: subtotal + (fee ?? 0),
      items: items.map((item) => ({ quantity: Number(item.quantity), product_name: String(item.product_name), variant_text: item.variant_text ?? null, total_price: Number(item.total_price) })) };
    return changed ? { intent: 'order_changed', invoice: order.id, totals } : { intent: 'order_changed', totals };
  }

  /** Pending → cancelled. Confirmed / Processing → request only (the team decides). Shipped → request + a person. */
  private async handleCancel(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    cancel: NonNullable<SalesBotResult['cancel_request']>, who: string): Promise<{ intent: string | null; handoff?: string }> {
    const order = await this.findOpenOrder(companyId, channelUser.id, cancel.order_id);
    if (!order) return { intent: null };
    const reason = String(cancel.reason ?? '').trim() || 'no reason given';
    if (order.status === 'Pending') {
      await this.orderRepository.update(order.id, { status: 'Cancelled' });
      await this.orderHistoryRepository.save(this.orderHistoryRepository.create({
        order_id: order.id, status: 'Cancelled', message: `Cancelled by the customer in chat (sales bot): ${reason}`,
        changed_by_user_id: null, changed_by_name: 'Bot', note: `Customer cancelled in chat: ${reason}`.slice(0, 1000),
      }));
      // the team sees it in Customer notes too
      await this.saveBotNote(companyId, channelUser.id, `❌ Order #${orderNo(order)} cancel කළා (customer chat එකේ ඉල්ලුවා – bot cancel කළා): ${reason}`);
      await this.stock?.syncOrderSafe(order.id);
      await this.appendOrderNote(order.id, `❌ Customer order එක cancel කළා: ${reason}`);
      await this.notifyTeam(companyId, 'order_cancelled', 'MEDIUM', `Order #${orderNo(order)} cancelled by the customer`, `${who}: ${reason}`, conversation.id, order.id);
      await this.advanceLead(conversation.id, 'lost', { lost_reason: reason });
      return { intent: 'cancelled' };
    }
    await this.appendOrderNote(order.id, `🔔 Customer order එක cancel කරන්න ඉල්ලුවා: ${reason}`);
    await this.saveBotNote(companyId, channelUser.id, `🔔 Order #${orderNo(order)} (${order.status}) cancel කරන්න customer ඉල්ලුවා: ${reason} – check කරලා cancel / keep කරන්න.`);
    await this.notifyTeam(companyId, 'cancel_request', 'HIGH', `Cancellation request for order #${orderNo(order)} (${order.status})`, `${who}: ${reason}`, conversation.id, order.id);
    return order.status === 'Shipped'
      ? { intent: 'cancel_request', handoff: `Order #${orderNo(order)} already shipped – customer wants to cancel: ${reason}` }
      : { intent: 'cancel_request' };
  }


  /** Prices always come from the products table – never from the AI. */
  /** The company's product with this name (the best unique match of its words), or null. */
  private async productByName(companyId: number, name: string, anyProduct: boolean): Promise<Product | null> {
    const words = nameWords(name).sort((a, b) => b.length - a.length);
    if (!words.length) return null;
    const rows = await this.productRepository.createQueryBuilder('p')
      .leftJoinAndSelect('p.variants', 'v')
      .where('p.company_id = :companyId AND p.is_deleted = false', { companyId })
      .andWhere(anyProduct ? '1=1' : 'p.show_to_bot = true')
      .andWhere('p.name ILIKE :w', { w: `%${words[0].slice(0, Math.max(4, words[0].length - 2))}%` })   // "diap" finds Diaper and Diapper
      .take(200).getMany();
    const scored = rows.map((row) => ({ row, score: Math.min(nameMatch(name, row.name), nameMatch(row.name, name)) }))
      .sort((a, b) => b.score - a.score);
    if (!scored.length || scored[0].score < 0.75) return null;
    if (scored[1] && scored[1].score === scored[0].score) return null;   // two products fit the name equally: keep the id
    return scored[0].row;
  }

  async priceItems(companyId: number, items: NonNullable<SalesBotOrder['items']>, pricing: { anyProduct?: boolean } = {}): Promise<{ items: PricedItem[]; problem: string }> {
    const priced: PricedItem[] = [];
    for (const item of items) {
      const byId = await this.productRepository.findOne({
        // the team may sell products hidden from the bot; the bot only sells products shown to it
        where: { id: Number(item.product_id), company_id: companyId, is_deleted: false, ...(pricing.anyProduct ? {} : { show_to_bot: true }) },
        relations: ['variants'],
      });
      let found = byId;
      // the AI also writes the product name it means: when the id points to another product (a look-alike from the
      // search), the product with that name is used – the customer gets what was talked about
      const named = String(item.product_name ?? '').trim();
      if (named && (!found || Math.min(nameMatch(named, found.name), nameMatch(found.name, named)) < 0.85)) {
        const byName = await this.productByName(companyId, named, pricing.anyProduct === true);
        if (byName) found = byName;
      }
      if (!found) return { items: priced, problem: `unknown_product_${item.product_id}` };
      const product = found;
      if (product.is_available === false) return { items: priced, problem: `unavailable:${product.name}` };
      const options = productOptions(product);
      let unit = Number(product.price) || 0;
      let variantName = '';
      let variantId: number | null = null;
      let weightKg = productWeight(product) ?? 0;
      if (options.length) {
        const byId = item.variant_id ? options[Number(item.variant_id) - 1] : undefined;
        const wanted = String(item.variant_name ?? '').trim().toLowerCase();
        // "White XL", "XL / White", "xl white" are the same option (word order and separators don't matter)
        const sameOption = (option: (typeof options)[number]) => {
          const label = variantLabel(option).toLowerCase();
          return label === wanted || String(option.variant_value ?? '').trim().toLowerCase() === wanted || optionKey(label) === optionKey(wanted)
            || optionKey(String(option.variant_value ?? '')) === optionKey(wanted);
        };
        const byName = wanted ? options.findIndex(sameOption) : -1;
        let index = byId && (!wanted || sameOption(byId)) ? Number(item.variant_id) - 1 : byName;
        // "Navy Blue / 2XL" for the option "T-Shirt / Navy Blue / XXL": all the words fit exactly one option → that one
        if (index < 0 && wanted) index = looseOptionIndex(options.map((option) => variantLabel(option)), wanted);
        if (index < 0) return { items: priced, problem: `choose_variant_for_${product.name}` };
        if (options[index].available === false) return { items: priced, problem: `unavailable:${product.name} (${variantLabel(options[index])})` };
        unit = variantPrice(product, options[index]);
        variantName = variantLabel(options[index]);
        variantId = index + 1;
        weightKg = optionWeight(options[index]) ?? weightKg;
      }
      const quantity = Math.max(1, Math.round(Number(item.quantity) || 1));
      // a wrong number from the AI (a phone digit, a price, a stock count – e.g. 4697 packs instead of 1) must never
      // become the order: the bot asks the customer again, a person checks it
      if (!pricing.anyProduct && quantity > MAX_BOT_QUANTITY) return { items: priced, problem: `check_quantity_for_${product.name} ×${quantity}` };
      priced.push({ product_id: product.id, variant_id: variantId, product_name: product.name, variant_name: variantName, quantity, unit_price: unit, total_price: unit * quantity, weight_kg: weightKg });
    }
    return { items: priced, problem: '' };
  }

  /** The newest order of this customer from the last 24 hours that is still open (Pending / Confirmed / Processing). */
  private async recentOpenOrder(companyId: number, channelUserId: number): Promise<{ id: number; no: number; status: string;
    items: Array<{ product_id: number; variant: string | null; quantity: number }> } | null> {
    try {   // a failing check never stops an order
      const rows: Array<{ id: number; order_no: number | null; status: string; items: unknown }> = await this.orderRepository.query(
        `SELECT o.id, o.order_no, o.status::text AS status,
                COALESCE(json_agg(json_build_object('product_id', i.product_id, 'variant', i.variant_text, 'quantity', i.quantity))
                  FILTER (WHERE i.id IS NOT NULL), '[]') AS items
           FROM bot_order o LEFT JOIN bot_order_item i ON i.order_id = o.id
          WHERE o.company_id = $1 AND o.bot_channel_user_id = $2 AND o.created_at > NOW() - INTERVAL '24 hours'
            AND o.status::text IN ('Pending', 'Confirmed', 'Processing')
          GROUP BY o.id ORDER BY o.id DESC LIMIT 1`, [companyId, channelUserId]);
      const row = rows?.[0];
      if (!row) return null;
      const items = (typeof row.items === 'string' ? JSON.parse(row.items) : row.items) as Array<{ product_id: number; variant: string | null; quantity: number }>;
      return Array.isArray(items) && items.length ? { id: Number(row.id), no: orderNo(row), status: row.status, items } : null;
    } catch {
      return null;
    }
  }

  /** the shop's payment text (Settings -> payment methods): decides COD or bank when the customer did not say */
  private async shopPaymentMethods(companyId: number): Promise<string> {
    try {
      const rows: Array<{ payment_methods: string | null }> = await this.orderRepository.query(
        'SELECT payment_methods FROM bot_sales_settings WHERE company_id = $1 LIMIT 1', [companyId]);
      return String(rows?.[0]?.payment_methods ?? '');
    } catch {
      return '';
    }
  }

  private async handleOrder(companyId: number, conversation: BotConversation, channelUser: BotChannelUser,
    order: SalesBotOrder, session: BotSession, wantSummary = false, customerText = '', who = ''): Promise<string> {
    // "ok" after the summary: the AI (often the small model) may send the order without the items / name / address it
    // already gave - the customer agreed to the summary they saw, so the missing parts come from that summary
    // name / phone / address / area the customer already gave stay in the order when the AI leaves them out
    // (it often sends only the items when one more product is added)
    const before = session.pending_order;
    if (before) {
      order = {
        ...order,
        customer_name: String(order.customer_name ?? '').trim() || before.customer_name,
        customer_phone: String(order.customer_phone ?? '').trim() || before.customer_phone,
        address: String(order.address ?? '').trim() || before.address,
        delivery_area: String(order.delivery_area ?? '').trim() || before.delivery_area || undefined,
        payment_method: order.payment_method || before.payment_method,
      };
    }
    const shown = session.pending_order?.summary_shown ? session.pending_order : null;
    if (order.confirm_order && shown) {
      order = {
        ...order,
        items: order.items?.length ? order.items : shown.items.map((item) => ({ product_id: item.product_id, variant_id: item.variant_id, variant_name: item.variant_name, quantity: item.quantity })),
        customer_name: String(order.customer_name ?? '').trim() || shown.customer_name,
        customer_phone: String(order.customer_phone ?? '').trim() || shown.customer_phone,
        address: String(order.address ?? '').trim() || shown.address,
        delivery_area: String(order.delivery_area ?? '').trim() || shown.delivery_area || undefined,
        payment_method: order.payment_method || shown.payment_method,
      };
    }
    const { items, problem } = await this.priceItems(companyId, order.items ?? []);
    const subtotal = items.reduce((sum, item) => sum + item.total_price, 0);
    const totalWeight = Math.round(items.reduce((sum, item) => sum + item.weight_kg * item.quantity, 0) * 1000) / 1000;
    // The fee is always calculated here (zone + order weight) – never taken from the AI.
    const zones = await this.zoneRepository.find({ where: { company_id: companyId } });
    const area = String(order.delivery_area ?? '').trim();
    let zone = findZone(zones, area);   // no area from the AI: the "everywhere" (*) zone still gives the fee
    if (!zone && order.delivery_fee != null) {
      // older bot replies without delivery_area: accept only a flat zone with exactly that fee
      zone = zones.find((row) => !hasWeightRule(row) && Number(row.fee) === Number(order.delivery_fee)) ?? null;
    }
    const shop = await this.contextService.getSettings(companyId);
    const fee = zone ? orderDeliveryFee(zone, totalWeight, subtotal, shop.free_delivery_over, shop.delivery_rules,
      items.map((item) => ({ product_id: item.product_id, product_name: item.product_name, option: item.variant_name, quantity: item.quantity }))) : null;
    const total = subtotal + (fee ?? 0);
    const address = String(order.address ?? '').trim();
    const name = String(order.customer_name ?? '').trim();
    const isSocial = socialPlatformOf(channelUser.platform) !== null;
    // WhatsApp: the chat number is the customer's phone. Messenger / Instagram: the chat id is not a phone, the customer must give one.
    // "0717273834, 0723472123" = two numbers (not one 20-digit number): the first is the order phone, the rest are kept
    const { phone, others: otherPhones } = splitOrderPhones(order.customer_phone || (isSocial ? '' : channelUser.external_user_id) || '');
    const previous = session.pending_order;
    const signature = (value: { items?: Array<{ product_id: number; variant_id?: number | null; quantity: number }>; address?: string } | null | undefined) =>
      JSON.stringify({ i: (value?.items ?? []).map((item) => [item.product_id, item.variant_id ?? null, item.quantity]), a: String(value?.address ?? '').trim() });
    const previousShown = previous?.summary_shown === true;
    const summaryShown = order.summary_shown === true || (previousShown && signature(previous) === signature({ items, address }));

    const pending: PendingOrder = {
      items, subtotal, delivery_area: zone?.area ?? (area || null), total_weight_kg: totalWeight,
      delivery_fee: fee, total, customer_name: name, customer_phone: phone, address,
      payment_method: paymentKind(order.payment_method || previous?.payment_method, await this.shopPaymentMethods(companyId)), summary_shown: summaryShown,
      ...(otherPhones.length ? { other_phones: otherPhones } : {}),
    };
    pending.notes = previous?.notes ?? [];
    const details = mergeOrderDetails(previous?.details, cleanOrderDetails(order.details));
    if (details.length) pending.details = details;
    // every number in the shop's form ("Two phone numbers: 0717628364 / 0717687343") is shown in the summary too –
    // also when the AI put only one of them in customer_phone
    const formPhones = details.flatMap((detail) => { const found = splitOrderPhones(detail.value); return found.phone && found.phone.replace(/\D/g, '').length >= 9 ? [found.phone, ...found.others] : []; });
    const morePhones = [...new Set([...(pending.other_phones ?? []), ...formPhones])].filter((number) => number !== pending.customer_phone).slice(0, 2);
    if (morePhones.length) pending.other_phones = morePhones;
    // the shop's own form already holds every number; without a form the second number is kept as a note
    if (!details.length) {
      for (const other of otherPhones) {
        const line = `📞 තවත් දුරකථන අංකයක්: ${other}`;
        if (!pending.notes.includes(line)) pending.notes = [...pending.notes, line].slice(-10);
      }
    }
    // the same products as an order this customer placed in the last 24 hours (Pending): never a second order by
    // mistake ("ok thanks, order eka danna" after it was placed, or the photos sent again) – ask once which they mean
    // A recent open order of this customer (24 h, not shipped / delivered / cancelled) – the customer sending the
    // order or the details again must never make a second order (Chu.lk #125/#128, #166/#167):
    //   same items            → no new order, they are told it is already placed (a new one only when they say "aluth order")
    //   changed (some same)   → Pending: the earlier order is updated (+ a note);  Confirmed / Processing: a note for the team
    //   other products only   → a new order (+ a note on it that this customer has another order today)
    const wantsNew = WANTS_NEW_ORDER.test(customerText);
    const recent = !problem && items.length && !wantsNew ? await this.recentOpenOrder(companyId, channelUser.id) : null;
    if (recent && (order.confirm_order || order.summary_shown === true || wantSummary)) {
      const sameItems = itemsKey(recent.items) === itemsKey(items.map((item) => ({ product_id: item.product_id, variant: item.variant_name, quantity: item.quantity })));
      if (sameItems) {
        session.pending_order = null;
        await this.appendOrderNote(recent.id, `🤖 Customer order එකම ආයෙත් එව්වා – අලුත් order එකක් හැදුවේ නැහැ`);
        return `duplicate:${recent.no}`;
      }
      const overlap = items.some((item) => recent.items.some((row) => Number(row.product_id) === Number(item.product_id)));
      if (overlap && order.confirm_order && previousShown) {
        const list = items.map((item) => `${item.quantity} x ${item.product_name}${item.variant_name ? ` (${item.variant_name})` : ''}`).join(', ');
        if (recent.status === 'Pending') {
          const change = await this.handleOrderChange(companyId, conversation, channelUser, {
            order_id: recent.id, request: `Customer order එක වෙනස් කරලා ආයෙත් එව්වා (bot): ${list}`.slice(0, 400),
            items: items.map((item) => ({ product_id: item.product_id, variant_id: item.variant_id ?? undefined, quantity: item.quantity })),
            address: pending.address, customer_name: pending.customer_name, customer_phone: pending.customer_phone,
            delivery_area: pending.delivery_area ?? undefined,
          } as NonNullable<SalesBotResult['order_change']>, who);
          if (change.intent === 'order_changed') {
            session.pending_order = null;
            this.lastMerge.set(conversation.id, { invoice: change.invoice, totals: change.totals });
            return `merged:${recent.no}`;
          }
        } else {
          await this.appendOrderNote(recent.id, `✏️ Customer order එක වෙනස් කරන්න ඉල්ලුවා (${recent.status} නිසා bot එක වෙනස් කළේ නැහැ): ${list}` +
            `${pending.address ? ` | ලිපිනය: ${pending.address}` : ''}${pending.customer_phone ? ` | දුරකථන: ${pending.customer_phone}` : ''}`);
          await this.notifyTeam(companyId, 'change_request', 'HIGH', `Change request for order #${recent.no} (${recent.status})`,
            `${who}: ${list}`, conversation.id, recent.id);
          session.pending_order = null;
          return `change_noted:${recent.no}`;
        }
      }
    }
    if (!order.confirm_order) {
      session.pending_order = pending;
      if (summaryShown) await this.advanceLead(conversation.id, 'proposal', { order_value: total });
      // the summary turn: the customer sees the EXACT summary from the server (real prices, delivery fee, total) –
      // the AI only writes a short line before it (saves its output tokens and never shows a wrong total)
      const complete = !problem && subtotal > 0 && name && address && (!isSocial || phone.replace(/\D/g, '').length >= 9);
      // the same order the customer already saw: no second summary – the AI's answer to their message goes out instead
      // (a question like "Bc shampoo kiyanne mokakda" got the whole summary again and no answer)
      if (previousShown && signature(previous) === signature({ items, address }) && complete) return 'unchanged';
      if ((order.summary_shown === true || wantSummary) && complete) {
        // the AI said "here is your order" without the flag, or the customer just sent the last missing details:
        // the summary comes right now, in this same reply (not one message later)
        session.pending_order = { ...pending, summary_shown: true };
        return 'summary_shown';
      }
      if (order.summary_shown === true || wantSummary) {
        // The AI wanted to show the summary ("meka thamai order eka 👇") but something is missing: the customer would get
        // that line WITHOUT a summary, and a later "?" was taken as "summary seen". Ask for what is missing instead.
        session.pending_order = { ...pending, summary_shown: false };
        if (problem.startsWith('unavailable:')) return problem;
        if (problem.startsWith('choose_variant_for_')) return `ask:size / colour (${problem.slice('choose_variant_for_'.length)})`;
        if (problem.startsWith('check_quantity_for_')) return `ask:quantity (${problem.slice('check_quantity_for_'.length).replace(/ ×\d+$/, '')})`;
        if (problem || subtotal <= 0) return `blocked:${problem || 'total is zero'}`;
        const missingNow = [!name ? 'name' : '', !address ? 'address' : '',
          isSocial && phone.replace(/\D/g, '').length < 9 ? 'phone number' : ''].filter(Boolean);
        // the customer still sees what is in the order so far (items + total), and what is needed to send it
        if (missingNow.length) return `cart:${missingNow.join(',')}`;
      }
      return 'pending';
    }

    // Not available right now → the bot tells the customer and keeps helping (no hand-over)
    if (problem.startsWith('unavailable:')) {
      return problem;
    }
    // a quantity that cannot be right → ask the customer how many (nothing is saved)
    if (problem.startsWith('check_quantity_for_')) {
      session.pending_order = { ...pending, summary_shown: false };
      return `ask:quantity (${problem.slice('check_quantity_for_'.length).replace(/ ×\d+$/, '')})`;
    }
    // Something a person must look at (unknown product / variant, zero total)
    if (problem || subtotal <= 0) {
      session.pending_order = pending;
      return `blocked:${problem || 'total is zero'}`;
    }
    // Details missing → ask the customer (the bot keeps going)
    const missing = [
      !name ? 'name' : '', !address ? 'address' : '',
      isSocial && phone.replace(/\D/g, '').length < 9 ? 'phone number' : '',
    ].filter(Boolean);
    if (missing.length) {
      session.pending_order = { ...pending, summary_shown: false };
      return `ask:${missing.join(',')}`;
    }
    // The customer said yes but never saw the summary → show the real summary and ask again
    if (!previousShown) {
      session.pending_order = { ...pending, summary_shown: true };
      return 'summary';
    }

    // the same customer already has this exact order (same items) from the last 24 hours that is not cancelled: a second
    // "ok" / the details sent again must not place it twice (#439 / #445, #433 / #434) – the customer is told it is placed
    const same = wantsNew ? null : await this.sameRecentOrder(companyId, channelUser.id, items);
    if (same) {
      session.pending_order = null;
      return `duplicate:${same}`;
    }

    const otherToday = await this.recentOpenOrder(companyId, channelUser.id);
    const saved = await this.orderRepository.save(this.orderRepository.create({
      company_id: companyId, bot_channel_user_id: channelUser.id, customer_name: name, customer_phone: phone,
      address, status: 'Pending', total_amount: total, delivery_fee: fee, payment_method: pending.payment_method,
      total_weight_kg: totalWeight || null, delivery_area: pending.delivery_area,
      admin_note: ['🤖 Sales bot එකෙන් හැදුව order එකක්.', orderDetailsNote(pending.details) || await this.customerDetailsMessage(conversation.id),
        ...(pending.notes ?? []).map((text) => `📝 විශේෂ සටහන: ${text} (${stamp()})`),
        ...(otherToday ? [`⚠️ මේ customer ට අද order #${otherToday.no} (${otherToday.status}) එකකුත් තියෙනවා – එකට එවන්න පුළුවන්ද බලන්න (${stamp()})`] : [])].filter(Boolean).join('\n'),
      created_by: 'bot', agent_id: await this.customerAgent(conversation),
    }));
    await fillOrderNo(this.orderRepository, saved);
    for (const item of items) {
      await this.orderItemRepository.save(this.orderItemRepository.create({
        order_id: saved.id, product_id: item.product_id, product_name: item.product_name,
        variant_text: item.variant_name || null, quantity: item.quantity, unit_price: item.unit_price, total_price: item.total_price,
      }));
    }
    await this.orderHistoryRepository.save(this.orderHistoryRepository.create({
      order_id: saved.id, status: 'Pending', message: 'Order confirmed by the customer in chat (sales bot).', changed_by_user_id: null, changed_by_name: 'Bot',
    }));
    await this.stock?.syncOrderSafe(saved.id);
    if (name && (!channelUser.display_name || channelUser.display_name === channelUser.external_user_id)) {
      await this.channelUserRepository.update(channelUser.id, { display_name: name.slice(0, 255) });
    }
    session.pending_order = null;
    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', { conversation_id: conversation.id, order_created: saved.id });
    await this.notifyTeam(companyId, 'new_order', 'LOW', `New order #${orderNo(saved)} from the sales bot`,
      `${name} – ${items.length} item(s), total Rs ${total.toLocaleString('en-LK')}${(pending.notes ?? []).length ? ' – has special notes' : ''}`, conversation.id, saved.id);
    await this.advanceLead(conversation.id, 'won', { order_value: total, order_id: saved.id, name });
    return `saved:${saved.id}`;
  }

  /** A not-cancelled order of this customer from the last 24 hours with exactly these items (product, option, quantity). */
  private async sameRecentOrder(companyId: number, channelUserId: number,
    items: Array<{ product_id?: unknown; variant_name?: unknown; quantity?: unknown }>): Promise<number | null> {
    const key = (rows: Array<{ product_id?: unknown; variant?: unknown; quantity?: unknown }>) =>
      rows.map((row) => `${Number(row.product_id ?? 0)}|${String(row.variant ?? '').trim().toLowerCase()}|${Number(row.quantity ?? 0)}`).sort().join(';');
    const wanted = key(items.map((item) => ({ product_id: item.product_id, variant: item.variant_name, quantity: item.quantity })));
    const recent = (await Promise.resolve().then(() => this.orderRepository.query(
      `SELECT o.id, o.order_no, COALESCE(json_agg(json_build_object('product_id', i.product_id, 'variant', i.variant_text, 'quantity', i.quantity))
              FILTER (WHERE i.id IS NOT NULL), '[]') AS items
         FROM bot_order o LEFT JOIN bot_order_item i ON i.order_id = o.id
        WHERE o.company_id = $1 AND o.bot_channel_user_id = $2 AND o.created_at > NOW() - INTERVAL '24 hours'
          AND COALESCE(o.status::text, '') NOT IN ('Cancelled', 'Canceled', 'Rejected', 'Returned')
        GROUP BY o.id ORDER BY o.id DESC LIMIT 5`, [companyId, channelUserId])).catch(() => [])) as Array<{ id: number; order_no: number | null; items: unknown }>;
    for (const order of recent) {
      const rows = (typeof order.items === 'string' ? JSON.parse(order.items) : order.items) as Array<{ product_id?: unknown; variant?: unknown; quantity?: unknown }>;
      // the number the customer sees (#12 of this shop)
      if (Array.isArray(rows) && rows.length && key(rows) === wanted) return orderNo(order);
    }
    return null;
  }

  /** Bot stops for this customer and a person takes over (online agent, or the unassigned queue). */
  /**
   * A person is needed. Default: the bot KEEPS replying, the team gets a Client note + a notification and the
   * chat is routed to an agent. Setting "bot_off_on_handoff" = true switches the bot off for this customer (old behaviour).
   */
  async handoff(companyId: number, conversation: BotConversation, channelUser: BotChannelUser, reason: string, note: string) {
    const settings = await this.contextService.getSettings(companyId);
    if (settings.bot_off_on_handoff) {
      await this.channelUserRepository.update(channelUser.id, { bot_enabled: false, manual_mode: true });
    }
    // the Client note is in Sinhala (the shop team reads it); the notification title keeps the English label
    const label = reason === 'order_check' ? 'Order needs a check' : reason === 'bot_error' ? 'Bot could not reply' : 'Customer needs a person';
    const noteLabel = reason === 'order_check' ? 'Order එක check කරන්න ඕනේ' : reason === 'bot_error' ? 'Bot එකට reply කරන්න බැරි වුණා' : 'Customer ට කෙනෙක් කතා කරන්න ඕනේ';
    await this.saveBotNote(companyId, channelUser.id, `🙋 ${noteLabel}: ${note}`);
    await this.notifyTeam(companyId, 'handoff', 'HIGH', `${label} – ${channelUser.display_name || channelUser.external_user_id}`,
      `${note}${settings.bot_off_on_handoff ? ' (bot switched off for this customer)' : ' (bot keeps replying)'}`, conversation.id);
    await this.conversationRepository.update(conversation.id, { queue_reason: reason, queue_note: note.slice(0, 500) });
    const fresh = await this.conversationRepository.findOne({ where: { id: conversation.id } });
    if (fresh && (fresh.status === 'open' || fresh.assigned_agent_id == null)) {
      await this.agentRoutingService.assignConversationRoundRobin(companyId, conversation.id).catch((error: unknown) =>
        this.logger.warn(`handoff routing failed: ${error instanceof Error ? error.message : String(error)}`));
    } else if (fresh) {
      // the chat's agent is offline: an online agent gets it (back to him later if untouched)
      await this.agentRoutingService.coverIfAgentOffline(companyId, conversation.id).catch((error: unknown) =>
        this.logger.warn(`handoff cover failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', { conversation_id: conversation.id, handoff: reason });
  }
}
