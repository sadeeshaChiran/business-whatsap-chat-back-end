import { SalesBotEngineService } from './sales-bot-engine.service';

describe('Sales bot notes are not written twice', () => {
  function engine(existing: boolean) {
    const saved: string[] = [];
    const queries: unknown[][] = [];
    const s = Object.create(SalesBotEngineService.prototype) as SalesBotEngineService & Record<string, unknown>;
    Object.assign(s, {
      noteRepository: {
        query: async (_sql: string, params: unknown[]) => { queries.push(params); return existing ? [{ '?column?': 1 }] : []; },
        create: (row: { content: string }) => row,
        save: async (row: { content: string }) => { saved.push(row.content); return row; },
      },
    });
    return { s, saved, queries };
  }

  it('a new note is saved', async () => {
    const { s, saved } = engine(false);
    expect(await s.saveBotNote(16, 7, '🙋 Order එක check කරන්න ඕනේ: x')).toBe(true);
    expect(saved).toEqual(['🙋 Order එක check කරන්න ඕනේ: x']);
  });

  it('the same note for the same customer within 24 hours is skipped', async () => {
    const { s, saved, queries } = engine(true);
    expect(await s.saveBotNote(16, 7, '  🙋 Order එක check කරන්න ඕනේ: x ')).toBe(false);
    expect(saved).toEqual([]);
    expect(queries[0]).toEqual([16, 7, '🙋 Order එක check කරන්න ඕනේ: x']);
  });

  it('when the check fails the note is still saved', async () => {
    const { s, saved } = engine(false);
    (s as unknown as { noteRepository: { query: () => Promise<never> } }).noteRepository.query = async () => { throw new Error('db'); };
    expect(await s.saveBotNote(16, 7, 'a')).toBe(true);
    expect(saved).toEqual(['a']);
  });
});
