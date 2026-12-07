/**
 * The WhatsApp webhook hands every body here first: a message to the AI Helper number is taken by the AI Helper
 * (and never shown in a business inbox). Registered by AiHelperService (a static hook, no module cycle).
 */
type Taker = (body: unknown) => Promise<boolean>;
let taker: Taker | null = null;

export const HelperWebhook = {
  register(fn: Taker) { taker = fn; },
  async take(body: unknown): Promise<boolean> {
    if (!taker) return false;
    try { return await taker(body); } catch { return false; }
  },
};
