/**
 * One clear payment method on every order: 'COD' or 'Bank transfer' (or 'Card').
 * The AI writes it in many ways ("Cash on Delivery (COD)", "bank transfer", "COD / Bank") or copies the shop's
 * whole payment text, so the orders list could not tell bank orders from COD orders.
 * - the customer's choice wins when it is clear (bank / transfer / deposit / slip -> Bank transfer; cod / cash -> COD)
 * - unclear or empty -> the shop's own way: a shop without cash on delivery -> Bank transfer, otherwise COD
 */
const BANK = /\b(bank|transfer|deposit|online|slip|ib|internet banking|ez ?cash|bank ?eka)\b|බැංකු|ඩිපොසිට්/i;
const CASH = /\b(cod|cash|c\.o\.d)\b|ගෙවීම බඩු ලැබුණු|ලැබුණු පසු/i;
const CARD = /\b(card|payhere|visa|master ?card)\b/i;
const NO_CASH = /\b(no|not|without)\s+(cash\s+on\s+delivery|cod)\b|cash on delivery (is )?not|cod (is )?not|cod නැ|cash on delivery නැ/i;

export function paymentKind(raw: unknown, shopMethods?: string | null): string {
  const text = String(raw ?? '').trim();
  const said = text.replace(NO_CASH, ' ');
  const bank = BANK.test(said);
  const cash = CASH.test(said);
  const card = CARD.test(said);
  if (bank && !cash && !card) return 'Bank transfer';
  if (cash && !bank && !card) return 'COD';
  if (card && !bank && !cash) return 'Card';
  // unclear / both / empty -> what the shop takes
  const shop = String(shopMethods ?? '');
  const shopHasCash = CASH.test(shop.replace(NO_CASH, ' '));
  if (!shopHasCash && BANK.test(shop)) return 'Bank transfer';
  return 'COD';
}

/** SQL for the orders list filter: the same two groups for old orders written before paymentKind */
export const PAYMENT_IS_BANK_SQL = `(COALESCE(o.payment_method, '') ~* '(bank|transfer|deposit|online|slip)' AND COALESCE(o.payment_method, '') !~* '(cod|cash)')`;
