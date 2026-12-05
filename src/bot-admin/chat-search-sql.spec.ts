import { BotAdminService } from './bot-admin.service';

/** The chat search runs on the server over every chat. Inside its order sub-query the alias must be quoted,
 *  or Postgres fails ("missing FROM-clause entry for table channeluser") and nothing is found. */
it('chat search sub-query uses the quoted alias', async () => {
  const wheres: string[] = [];
  const qb: Record<string, unknown> = {};
  for (const name of ['innerJoinAndSelect', 'where', 'orderBy', 'addOrderBy', 'offset', 'limit']) qb[name] = () => qb;
  qb.andWhere = (sql: string) => { wheres.push(sql); return qb; };
  qb.getMany = async () => [];
  const s = Object.create(BotAdminService.prototype) as BotAdminService & Record<string, unknown>;
  Object.assign(s, { conversationRepository: { createQueryBuilder: () => qb } });
  await (s as unknown as { buildCompanyConversationRows: (...a: unknown[]) => Promise<unknown> }).buildCompanyConversationRows(16, 1, 100, undefined, '0712304509');
  const search = wheres.find((sql) => sql.includes('bot_order'))!;
  expect(search).toContain('o.bot_channel_user_id = "channelUser"."id"');
  expect(search).not.toMatch(/[^"]channelUser\./);
});
