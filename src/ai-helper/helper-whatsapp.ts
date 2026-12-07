import type { DataSource } from 'typeorm';

/**
 * The ONE Agent Metra WhatsApp number of the AI Helper (all businesses). Set by the super admin (Super admin → AI Helper),
 * or AI_HELPER_WA_PHONE_ID / AI_HELPER_WA_TOKEN / AI_HELPER_WA_WABA_ID in .env. Its webhooks come to the same
 * WhatsApp webhook as the businesses' numbers (same Meta app) and are taken out by phone_number_id.
 */
export type HelperNumber = {
  enabled: boolean;
  phone_number_id: string;
  waba_id: string;
  access_token: string;
  display_phone: string;
  usd_per_credit: number;
  template_name: string;
  template_language: string;
  template_status: string | null;
};

export const SUMMARY_TEMPLATE = 'agent_metra_helper_summary';
const env = (key: string) => String(process.env[key] ?? '').trim();
const graphVersion = () => env('META_GRAPH_API_VERSION') || env('WHATSAPP_GRAPH_API_VERSION') || 'v22.0';
const graph = (path: string) => `https://graph.facebook.com/${graphVersion()}/${path.replace(/^\/+/, '')}`;

let cache: { at: number; value: HelperNumber } | null = null;

export function forgetHelperNumber() { cache = null; }

export async function rawHelperSetting(ds: DataSource): Promise<Record<string, any>> {
  const [row] = await ds.query(`SELECT value FROM platform_setting WHERE key = 'ai_helper'`).catch(() => []);
  return (row?.value ?? {}) as Record<string, any>;
}

export async function helperNumber(ds: DataSource): Promise<HelperNumber> {
  if (cache && Date.now() - cache.at < 60_000) return cache.value;
  const raw = await rawHelperSetting(ds);
  const value: HelperNumber = {
    enabled: raw.enabled !== false,
    phone_number_id: String(raw.phone_number_id || env('AI_HELPER_WA_PHONE_ID')).trim(),
    waba_id: String(raw.waba_id || env('AI_HELPER_WA_WABA_ID')).trim(),
    access_token: String(raw.access_token || env('AI_HELPER_WA_TOKEN')).trim(),
    display_phone: String(raw.display_phone || env('AI_HELPER_WA_DISPLAY_PHONE')).replace(/[^\d+]/g, ''),
    usd_per_credit: Number(raw.usd_per_credit) > 0 ? Number(raw.usd_per_credit) : 0.0005,
    template_name: String(raw.template_name || SUMMARY_TEMPLATE),
    template_language: String(raw.template_language || 'en'),
    template_status: raw.template_status ? String(raw.template_status) : null,
  };
  cache = { at: Date.now(), value };
  return value;
}

export const helperNumberReady = (n: HelperNumber) => n.enabled && Boolean(n.phone_number_id && n.access_token);

/* ───────────────────────── inbound ───────────────────────── */

export type HelperInbound = {
  from: string; name: string; id: string; timestamp: number;
  type: 'text' | 'audio' | 'image' | 'document' | 'video' | 'button' | 'other';
  text: string; media_id: string | null; mime: string | null; filename: string | null; button_id: string | null;
};

/** The phone_number_id a WhatsApp webhook body is for (first change), or null. */
export function webhookPhoneId(body: unknown): string | null {
  const root = (body as Record<string, any>) ?? {};
  const payload = (root.body as Record<string, any>) ?? root;
  if (payload?.object !== 'whatsapp_business_account') return null;
  for (const entry of Array.isArray(payload.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const id = String(change?.value?.metadata?.phone_number_id ?? '').trim();
      if (id) return id;
    }
  }
  return null;
}

/** Messages to the AI Helper number in a webhook body (statuses are ignored). */
export function parseHelperInbound(body: unknown, phoneId: string): HelperInbound[] {
  const root = (body as Record<string, any>) ?? {};
  const payload = (root.body as Record<string, any>) ?? root;
  const out: HelperInbound[] = [];
  for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = change?.value ?? {};
      if (String(value?.metadata?.phone_number_id ?? '').trim() !== phoneId) continue;
      const contacts: any[] = Array.isArray(value.contacts) ? value.contacts : [];
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        const from = String(message?.from ?? '').replace(/\D/g, '');
        if (!from) continue;
        const contact = contacts.find((c) => String(c?.wa_id ?? '').replace(/\D/g, '') === from);
        const kind = String(message?.type ?? 'text').toLowerCase();
        const base = { from, name: String(contact?.profile?.name ?? '').trim(), id: String(message?.id ?? ''), timestamp: Number(message?.timestamp) || 0,
          media_id: null as string | null, mime: null as string | null, filename: null as string | null, button_id: null as string | null };
        if (kind === 'text') out.push({ ...base, type: 'text', text: String(message.text?.body ?? '').trim() });
        else if (kind === 'audio' || kind === 'image' || kind === 'document' || kind === 'video') {
          const media = message[kind] ?? {};
          out.push({ ...base, type: kind, text: String(media.caption ?? '').trim(), media_id: String(media.id ?? '') || null,
            mime: String(media.mime_type ?? '').split(';')[0].trim() || null, filename: media.filename ? String(media.filename) : null });
        } else if (kind === 'interactive') {
          const reply = message.interactive?.button_reply ?? message.interactive?.list_reply ?? {};
          out.push({ ...base, type: 'button', text: String(reply.title ?? '').trim(), button_id: String(reply.id ?? '') || null });
        } else if (kind === 'button') {
          out.push({ ...base, type: 'button', text: String(message.button?.text ?? '').trim(), button_id: String(message.button?.payload ?? '') || null });
        } else out.push({ ...base, type: 'other', text: '' });
      }
    }
  }
  return out;
}

/* ───────────────────────── outbound ───────────────────────── */

async function post(n: HelperNumber, path: string, body: unknown): Promise<any> {
  const response = await fetch(graph(path), {
    method: 'POST', headers: { Authorization: `Bearer ${n.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const data = (await response.json().catch(() => ({}))) as any;
  if (!response.ok || data?.error) throw new Error(data?.error?.error_user_msg || data?.error?.message || `Meta answered ${response.status}`);
  return data;
}

/** WhatsApp shows *bold*; very long text is sent in parts (max 4,096 characters a message). */
export function splitForWhatsapp(text: string, size = 3800): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf(' ', size);
    if (cut < size * 0.5) cut = size;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function sendHelperText(n: HelperNumber, to: string, text: string) {
  for (const part of splitForWhatsapp(text)) {
    await post(n, `${n.phone_number_id}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: part, preview_url: false } });
  }
}

/** Text with up to 3 reply buttons (the body may be 1,024 characters: longer text goes first as its own message). */
export async function sendHelperButtons(n: HelperNumber, to: string, text: string, buttons: Array<{ id: string; title: string }>) {
  let body = text.trim();
  if (body.length > 1000) {
    const parts = splitForWhatsapp(body);
    const last = parts.pop() ?? '';
    for (const part of parts) await sendHelperText(n, to, part);
    body = last.length > 1000 ? 'Choose:' : last;
    if (last.length > 1000) await sendHelperText(n, to, last);
  }
  await post(n, `${n.phone_number_id}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'interactive',
    interactive: { type: 'button', body: { text: body || 'Choose:' }, action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) } })) } },
  });
}

/** A file (report) as a WhatsApp document: uploaded to Meta first, then sent. */
export async function sendHelperDocument(n: HelperNumber, to: string, buffer: Buffer, mime: string, fileName: string, caption = '') {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), fileName);
  const response = await fetch(graph(`${n.phone_number_id}/media`), {
    method: 'POST', headers: { Authorization: `Bearer ${n.access_token}` }, body: form, signal: AbortSignal.timeout(60_000),
  });
  const uploaded = (await response.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
  if (!response.ok || !uploaded.id) throw new Error(uploaded.error?.message || `Meta answered ${response.status}`);
  await post(n, `${n.phone_number_id}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'document',
    document: { id: uploaded.id, filename: fileName, caption: caption.slice(0, 900) },
  });
}

/** Outside the 24-hour window only an approved template can be sent. */
export async function sendHelperTemplate(n: HelperNumber, to: string, params: string[]) {
  await post(n, `${n.phone_number_id}/messages`, {
    messaging_product: 'whatsapp', to, type: 'template',
    template: { name: n.template_name, language: { code: n.template_language }, components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: text.slice(0, 60) })) }] },
  });
}

/** A voice note / photo / document someone sent to the AI Helper number. */
export async function downloadHelperMedia(n: HelperNumber, mediaId: string, maxBytes = 20 * 1024 * 1024): Promise<{ buffer: Buffer; mime: string }> {
  const meta = await fetch(graph(mediaId), { headers: { Authorization: `Bearer ${n.access_token}` }, signal: AbortSignal.timeout(20_000) });
  const info = (await meta.json().catch(() => ({}))) as { url?: string; mime_type?: string; file_size?: number };
  if (!meta.ok || !info.url) throw new Error('could not get the file from WhatsApp');
  if (Number(info.file_size) > maxBytes) throw new Error('the file is too big');
  const file = await fetch(info.url, { headers: { Authorization: `Bearer ${n.access_token}` }, signal: AbortSignal.timeout(60_000) });
  if (!file.ok) throw new Error('could not download the file from WhatsApp');
  const buffer = Buffer.from(await file.arrayBuffer());
  if (buffer.length > maxBytes) throw new Error('the file is too big');
  return { buffer, mime: String(info.mime_type ?? file.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim() };
}

/** The summary template (UTILITY, English): asks Meta to approve it on the AI Helper number's WhatsApp account. */
export async function createSummaryTemplate(n: HelperNumber): Promise<{ id: string; status: string }> {
  if (!n.waba_id || !n.access_token) throw new Error('Add the WhatsApp Business Account ID and the access token first.');
  const data = await post(n, `${n.waba_id}/message_templates`, {
    name: n.template_name, language: n.template_language, category: 'UTILITY',
    components: [
      { type: 'BODY', text: 'Hi {{1}}, your {{2}} AI Helper summary is ready. Tap "Show summary" to read it here.', example: { body_text: [['Chu.lk', 'weekly']] } },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Show summary' }] },
    ],
  });
  return { id: String(data?.id ?? ''), status: String(data?.status ?? 'PENDING') };
}

export async function summaryTemplateStatus(n: HelperNumber): Promise<string | null> {
  if (!n.waba_id || !n.access_token) return null;
  const url = new URL(graph(`${n.waba_id}/message_templates`));
  url.searchParams.set('name', n.template_name);
  url.searchParams.set('fields', 'name,status,language');
  const response = await fetch(url, { headers: { Authorization: `Bearer ${n.access_token}` }, signal: AbortSignal.timeout(20_000) });
  const data = (await response.json().catch(() => ({}))) as { data?: Array<{ name: string; status: string; language: string }> };
  const found = (data.data ?? []).find((t) => t.name === n.template_name && t.language === n.template_language) ?? data.data?.[0];
  return found?.status ?? null;
}
