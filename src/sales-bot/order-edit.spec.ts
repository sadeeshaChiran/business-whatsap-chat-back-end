import { ManualOrdersService } from './manual-orders.service';

describe('team edits an order', () => {
  function setup(status = 'Pending') {
    const saved: Record<string, unknown[]> = { items: [], history: [], orders: [] };
    const order = { id: 409, order_no: 409, company_id: 16, bot_channel_user_id: 5, agent_id: 72, status, total_amount: 15687980, delivery_fee: 425,
      delivery_area: 'Polonnaruwa', address: 'Weheragala', customer_name: 'K. Chamalka', customer_phone: '94717809585', admin_note: '',
      items: [{ product_id: 7, product_name: 'Pretty Baby Pants (L) 60 Pcs', variant_text: null, quantity: 4697, unit_price: 3340 }] };
    const s = Object.create(ManualOrdersService.prototype) as ManualOrdersService & Record<string, unknown>;
    Object.assign(s, {
      orderRepository: { findOne: async () => order, save: async (row: unknown) => { saved.orders.push(row); return row; } },
      companyRepository: { findOne: async () => ({ id: 16, admin_user_id: 1 }) },
      conversationRepository: { query: async () => [{ assigned_agent_id: 72 }] },
      orderItemRepository: { delete: async () => undefined, create: (row: unknown) => row, save: async (row: unknown) => { saved.items.push(row); return row; } },
      historyRepository: { create: (row: unknown) => row, save: async (row: unknown) => { saved.history.push(row); return row; } },
      quote: async (_u: unknown, items: Array<{ quantity: number }>) => ({
        items: items.map((item) => ({ product_id: 7, product_name: 'Pretty Baby Pants (L) 60 Pcs', variant_name: '', quantity: item.quantity, unit_price: 3340, total_price: 3340 * item.quantity })),
        subtotal: 3340 * items[0].quantity, total: 3340 * items[0].quantity + 425, delivery_fee: 425, area: 'Polonnaruwa', weight_kg: 1,
      }),
      stock: { syncOrderSafe: async () => undefined },
    });
    return { s, saved, order };
  }

  it('the quantity is fixed to 1: new total, history says who and what', async () => {
    const { s, saved } = setup();
    const result = await s.editOrder({ id: 72, company_id: 16, name: 'Dewmini', role: 'agent' } as never, 409, { items: [{ product_id: 7, quantity: 1 }] });
    expect(result.changed).toBe(true);
    expect(saved.items).toEqual([expect.objectContaining({ quantity: 1, total_price: 3340 })]);
    expect((saved.orders[0] as { total_amount: number }).total_amount).toBe(3765);
    expect(saved.history[0]).toEqual(expect.objectContaining({ changed_by_name: 'Dewmini', changed_by_user_id: 72 }));
    expect(String((saved.history[0] as { message: string }).message)).toContain('4697 x Pretty Baby Pants (L) 60 Pcs → 1 x Pretty Baby Pants (L) 60 Pcs');
  });

  it('a new address is saved', async () => {
    const { s, saved } = setup();
    await s.editOrder({ id: 1, company_id: 16, name: 'Owner' } as never, 409, { address: 'No 5, Polonnaruwa' });
    expect((saved.orders[0] as { address: string }).address).toBe('No 5, Polonnaruwa');
  });

  it('a shipped order is not edited', async () => {
    const { s } = setup('Shipped');
    await expect(s.editOrder({ id: 1, company_id: 16 } as never, 409, { items: [{ product_id: 7, quantity: 1 }] })).rejects.toThrow('Shipped');
  });

  it("an agent cannot edit another agent's customer", async () => {
    const { s } = setup();
    await expect(s.editOrder({ id: 99, company_id: 16, role: 'agent' } as never, 409, { address: 'x' })).rejects.toThrow('your own customers');
  });
});
