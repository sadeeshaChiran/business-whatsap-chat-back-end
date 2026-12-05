import { BotAdminService } from './bot-admin.service';

describe('chat quick replies', () => {
  function service(rows: Record<string, unknown[]> = {}, admin = true) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const s = Object.create(BotAdminService.prototype) as BotAdminService & Record<string, unknown>;
    Object.assign(s, {
      requireUserCompanyId: () => 16,
      getCompanyForUser: async () => ({ id: 16, admin_user_id: admin ? 1 : 99 }),
      managesAll: () => admin,
      customerNoteRepository: {
        query: async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          const key = Object.keys(rows).find((k) => sql.includes(k));
          return key ? rows[key] : [{ id: 5, shortcut: params[1], text: params[2] }];
        },
      },
    });
    return { s, calls };
  }
  const user = { id: 7, company_id: 16 } as never;

  it('cleans the shortcut (no slash, no spaces) and saves', async () => {
    const { s, calls } = service({ 'lower(shortcut) = lower': [], 'COUNT(*)': [{ n: 0 }] });
    await s.saveQuickReply(user, { shortcut: '/ price list ', text: ' Rs 2,390 ' });
    const insert = calls.find((c) => c.sql.includes('INSERT INTO chat_quick_reply'))!;
    expect(insert.params).toEqual([16, 'price-list', 'Rs 2,390', 7]);
  });

  it('a shortcut used already is refused', async () => {
    const { s } = service({ 'lower(shortcut) = lower': [{ id: 3 }] });
    await expect(s.saveQuickReply(user, { shortcut: 'price', text: 'x' })).rejects.toThrow('already used');
  });

  it('an agent cannot delete a quick reply someone else wrote', async () => {
    const { s } = service({ 'SELECT id, created_by': [{ id: 4, created_by: 1 }] }, false);
    await expect(s.deleteQuickReply(user, 4)).rejects.toThrow('Only the owner');
  });
});
