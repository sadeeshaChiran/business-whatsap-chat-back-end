import { OpenApiController } from './open-api';

describe('Shop API count_stock: false', () => {
  function controller() {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const stockCalls: unknown[] = [];
    const c = Object.create(OpenApiController.prototype) as OpenApiController & Record<string, unknown>;
    Object.assign(c, {
      db: { query: async (sql: string, params: unknown[]) => { queries.push({ sql, params }); return []; } },
      products: { upsertFromApi: async (items: unknown[]) => ({ results: items.map((_, i) => ({ id: 100 + i, action: 'updated' })) }) },
      stock: { apiStock: async (...args: unknown[]) => { stockCalls.push(args); return { stock: 5 }; } },
    });
    return { c, queries, stockCalls };
  }
  const req = { openApi: { companyId: 16, keyId: 1, user: { id: 1, company_id: 16 } } } as never;

  it('stops counting, keeps the shop’s Available / Unavailable, never sets a stock count', async () => {
    const { c, queries, stockCalls } = controller();
    await c.upsertProducts(req, { products: [{ sku: 'A1', count_stock: false, available: false, quantity: 3 }] } as never);
    expect(stockCalls).toEqual([]);
    expect(queries[0].sql).toContain('track_stock = FALSE');
    expect(queries[0].params).toEqual([100, 16, false]);
  });

  it('without count_stock the quantity is counted as before', async () => {
    const { c, stockCalls } = controller();
    await c.upsertProducts(req, { products: [{ sku: 'A1', quantity: 3 }] } as never);
    expect(stockCalls).toHaveLength(1);
  });
});
