import { BotAdminService } from './bot-admin.service';

describe('order status: Waiting, who changed it, cancel reason', () => {
  function service() {
    const history: Array<Record<string, unknown>> = [];
    const order: Record<string, unknown> = { id: 9, order_no: 12, status: 'Pending', admin_note: null, total_amount: 1000, customer_name: 'Nimali', channelUser: null };
    const s = Object.create(BotAdminService.prototype) as BotAdminService & Record<string, unknown>;
    Object.assign(s, {
      findOrderForActor: async () => order,
      orderRepository: { save: async (o: unknown) => o },
      userRepository: { findOne: async () => ({ id: 7, name: 'Dewmini' }) },
      orderStatusTemplateRepository: { findOne: async () => ({ template: 'Order {orderId} confirmed by {agentName}' }) },
      orderStatusHistoryRepository: { create: (row: Record<string, unknown>) => row, save: async (row: Record<string, unknown>) => { history.push(row); return row; } },
      sendCustomerMessage: async () => undefined,
    });
    return { s, history, order };
  }
  const user = { id: 7, company_id: 16 } as never;

  it('a person cancelling must give a reason', async () => {
    const { s } = service();
    await expect(s.updateOrderStatus(user, 9, { status: 'Cancelled' } as never)).rejects.toThrow('why');
  });

  it('cancel with a reason: saved on the order note and in the history with the name', async () => {
    const { s, history, order } = service();
    await s.updateOrderStatus(user, 9, { status: 'Cancelled', note: 'customer not answering', notify_customer: false } as never);
    expect(order.admin_note).toBe('❌ Cancelled by Dewmini: customer not answering');
    expect(history[0]).toMatchObject({ status: 'Cancelled', changed_by_user_id: 7, changed_by_name: 'Dewmini', note: 'customer not answering' });
  });

  it('confirm: the message can say who confirmed ({agentName}); Waiting is a status', async () => {
    const { s, history } = service();
    const result = await s.updateOrderStatus(user, 9, { status: 'Confirmed' } as never);
    expect(result.message).toBe('Order 12 confirmed by Dewmini');
    expect(history[0]).toMatchObject({ changed_by_name: 'Dewmini' });
    await s.updateOrderStatus(user, 9, { status: 'Waiting', notify_customer: false } as never);
    expect(history[1]).toMatchObject({ status: 'Waiting' });
  });
});
