import { BotAdminService } from '../bot-admin/bot-admin.service';
import { SalesBotEngineService } from './sales-bot-engine.service';

/** Bot off for good for one customer: nothing switches it back on by itself. */
function engine() {
  const args: any[] = Array.from({ length: 25 }, () => ({}));
  const e = new (SalesBotEngineService as any)(...args) as any;
  e.planService = { planAllowsBot: async () => true, hasFeature: async () => true };
  e.tokenQuota = { canBotReply: async () => true };
  e.contextService = { getSettings: async () => ({ auto_enable_new_customers: true }) };
  e.channelUserRepository = { update: jest.fn() };
  e.ownerRepliedRecently = async () => false;
  return e;
}
const company = { id: 16, plan: 'pro', bot_enabled: true };
const conversation = { id: 5, status: 'active' };

describe('bot off for good', () => {
  it('the bot never answers (also not when bot_enabled is somehow on, or auto-on for new customers)', async () => {
    const e = engine();
    expect(await e.botMayReply(company, conversation, { id: 1, platform: 'whatsapp', bot_enabled: true, manual_mode: false, bot_off_forever: true }, false)).toBe(false);
    expect(await e.botMayReply(company, conversation, { id: 1, platform: 'whatsapp', bot_enabled: false, manual_mode: false, bot_off_forever: true }, false)).toBe(false);
    expect(e.channelUserRepository.update).not.toHaveBeenCalled();
    // normal customers as before
    expect(await e.botMayReply(company, conversation, { id: 2, platform: 'whatsapp', bot_enabled: true, manual_mode: false, bot_off_forever: false }, false)).toBe(true);
  });

  it('"back on after no reply" skips customers that are off for good', async () => {
    const e = engine();
    const query = jest.fn().mockResolvedValue([]);
    e.conversationRepository = { query };
    await e.runBotBackOn(new Date());
    expect(query.mock.calls[0][0]).toMatch(/COALESCE\(cu\.bot_off_forever, FALSE\) = FALSE/);
  });

  function admin(channelUser: any) {
    const s = Object.create(BotAdminService.prototype) as any;
    s.getCompanyForUser = async () => ({ ...company });
    s.managesAll = () => true;
    s.channelUserRepository = { findOne: async () => channelUser, save: jest.fn(async (u: any) => u) };
    s.conversationRepository = { query: jest.fn(), createQueryBuilder: () => ({ update: () => ({ set: () => ({ where: () => ({ andWhere: () => ({ execute: async () => undefined }) }) }) }) }) };
    s.planService = { planAllowsBot: async () => true };
    s.pusherService = { trigger: jest.fn() };
    return s;
  }
  const user = { id: 9, company_id: 16, role: 'admin' } as any;

  it('switch off for good, then a person switching the bot on ends it', async () => {
    const cu: any = { id: 1, company_id: 16, bot_enabled: true, manual_mode: false, bot_off_forever: false };
    const s = admin(cu);
    expect(await s.toggleUser(user, 1, { forever: true })).toEqual({ id: 1, bot_enabled: false, manual_mode: true, bot_off_forever: true });
    expect(cu).toMatchObject({ bot_enabled: false, manual_mode: true, bot_off_forever: true, bot_off_forever_by: 9 });
    expect(s.conversationRepository.query.mock.calls[0][0]).toMatch(/followup_status = 'off'/);   // no follow-ups either

    const on = await s.toggleUser(user, 1, { manual_mode: false });
    expect(on).toEqual({ id: 1, bot_enabled: true, manual_mode: false, bot_off_forever: false });
  });

  it('lifting only "for good" keeps the bot off', async () => {
    const cu: any = { id: 1, company_id: 16, bot_enabled: false, manual_mode: true, bot_off_forever: true };
    const s = admin(cu);
    expect(await s.toggleUser(user, 1, { forever: false })).toEqual({ id: 1, bot_enabled: false, manual_mode: true, bot_off_forever: false });
  });
});
