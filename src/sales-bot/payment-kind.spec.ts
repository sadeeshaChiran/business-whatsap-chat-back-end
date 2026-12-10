import { paymentKind } from './payment-kind';

describe('paymentKind', () => {
  const codShop = 'Cash on delivery or bank transfer (the team sends the bank details)';
  const bankShop = 'Bank deposit or online transfer only (no cash on delivery)';
  it.each([
    ['COD', codShop, 'COD'],
    ['Cash on Delivery (COD)', codShop, 'COD'],
    ['Bank Transfer', codShop, 'Bank transfer'],
    ['bank transfer', '', 'Bank transfer'],
    ['Bank deposit / online transfer', bankShop, 'Bank transfer'],
    ['Cash on Delivery / Bank Transfer', codShop, 'COD'],
    ['', codShop, 'COD'],
    ['', bankShop, 'Bank transfer'],
    [undefined, '', 'COD'],
    [bankShop, bankShop, 'Bank transfer'],
    ['Card (PayHere)', codShop, 'Card'],
  ])('%s -> %s', (raw, shop, want) => {
    expect(paymentKind(raw, shop)).toBe(want);
  });
});
