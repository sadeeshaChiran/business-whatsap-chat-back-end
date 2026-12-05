import { MAX_BOT_QUANTITY, SalesBotEngineService } from './sales-bot-engine.service';

/** Chu.lk #409: the customer ordered 1 pack, the order was saved with 4697 (Rs 15,687,980). A bot order never gets a number like that. */
describe('bot order quantity guard', () => {
  const engine = Object.create(SalesBotEngineService.prototype) as SalesBotEngineService & Record<string, unknown>;
  Object.assign(engine, {
    productRepository: { findOne: async () => ({ id: 7, name: 'Pretty Baby Pants (L) 60 Pcs', price: 3340, is_available: true, variants: [] }) },
  });

  it('a normal quantity is priced', async () => {
    const result = await engine.priceItems(16, [{ product_id: 7, product_name: 'Pretty Baby Pants (L) 60 Pcs', quantity: 2 }]);
    expect(result.problem).toBe('');
    expect(result.items[0]).toMatchObject({ quantity: 2, total_price: 6680 });
  });

  it('4697 packs is refused (the bot asks the customer again)', async () => {
    const result = await engine.priceItems(16, [{ product_id: 7, product_name: 'Pretty Baby Pants (L) 60 Pcs', quantity: 4697 }]);
    expect(result.problem).toBe('check_quantity_for_Pretty Baby Pants (L) 60 Pcs ×4697');
    expect(result.items).toEqual([]);
    expect(MAX_BOT_QUANTITY).toBe(50);
  });

  it('the team (manual order / edit) can still enter a big quantity', async () => {
    const result = await engine.priceItems(16, [{ product_id: 7, quantity: 200 }], { anyProduct: true });
    expect(result.problem).toBe('');
    expect(result.items[0].quantity).toBe(200);
  });
});
