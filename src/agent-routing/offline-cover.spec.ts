import { AgentRoutingService } from './agent-routing.service';

/** An agent goes offline: his customers who write get an online agent; when he is back, untouched chats return to him. */
describe('offline agent cover', () => {
  function cover(opts: { online: number[]; numberAgents?: number[] | null; conv?: Record<string, unknown>; agentOnline?: boolean }) {
    const assigned: Array<[number, number, string]> = [];
    const queries: string[] = [];
    const s = Object.create(AgentRoutingService.prototype) as AgentRoutingService & Record<string, unknown>;
    Object.assign(s, {
      logger: { log: () => undefined, warn: () => undefined },
      pusherService: { trigger: () => undefined },
      conversationRepository: {
        findOne: async () => opts.conv ?? { id: 5, status: 'active', assigned_agent_id: 4, channelUser: { external_user_id: '9477' } },
        query: async (q: string) => { queries.push(q); return []; },
      },
      isAgentOnline: async () => Boolean(opts.agentOnline),
      numberAgentIds: async () => opts.numberAgents ?? null,
      getActiveAgents: async (_c: number, exclude?: number) => opts.online.filter((id) => id !== exclude).map((id) => ({ id })),
      getLastAssignedAgentId: async () => null,
      pickLeastBusyAgent: async (_c: number, agents: Array<{ id: number }>) => agents[0],
      assignConversationToAgent: async (_c: number, conv: number, agent: number, mode: string) => { assigned.push([conv, agent, mode]); },
    });
    return { s, assigned, queries };
  }

  it('agent offline, another online: the online agent gets the chat and the offline one is remembered', async () => {
    const { s, assigned, queries } = cover({ online: [7] });
    expect(await s.coverIfAgentOffline(1, 5)).toBe(7);
    expect(assigned).toEqual([[5, 7, 'round_robin']]);
    expect(queries.some((q) => q.includes('cover_for_agent_id = COALESCE(cover_for_agent_id'))).toBe(true);
  });

  it('agent online: nothing moves', async () => {
    const { s, assigned } = cover({ online: [7], agentOnline: true });
    expect(await s.coverIfAgentOffline(1, 5)).toBeNull();
    expect(assigned).toEqual([]);
  });

  it('nobody else online: the chat stays with its agent', async () => {
    const { s, assigned } = cover({ online: [] });
    expect(await s.coverIfAgentOffline(1, 5)).toBeNull();
    expect(assigned).toEqual([]);
  });

  it("the number's own online agents cover first", async () => {
    const { s, assigned } = cover({ online: [7, 8], numberAgents: [8] });
    expect(await s.coverIfAgentOffline(1, 5)).toBe(8);
    expect(assigned[0][1]).toBe(8);
  });

  it('waiting (not accepted) or system chats are not touched here', async () => {
    expect(await cover({ online: [7], conv: { id: 5, status: 'pending', assigned_agent_id: 4 } }).s.coverIfAgentOffline(1, 5)).toBeNull();
    expect(await cover({ online: [7], conv: { id: 5, status: 'active', assigned_agent_id: 4, channelUser: { system_kind: 'system' } } }).s.coverIfAgentOffline(1, 5)).toBeNull();
  });

  it('agent back online: untouched covered chats return to him, then the mark is cleared', async () => {
    const moves: Array<[number, number, string]> = [];
    const queries: string[] = [];
    const s = Object.create(AgentRoutingService.prototype) as AgentRoutingService & Record<string, unknown>;
    Object.assign(s, {
      logger: { log: () => undefined, warn: () => undefined },
      pusherService: { trigger: () => undefined },
      conversationRepository: {
        query: async (q: string) => { queries.push(q); return q.trim().startsWith('SELECT') ? [{ id: 5, agent_id: 7, owner: 4 }] : []; },
      },
      getActiveAgents: async () => [{ id: 4 }, { id: 7 }],
      assignConversationToAgent: async (_c: number, conv: number, agent: number, mode: string) => { moves.push([conv, agent, mode]); },
    });
    expect(await s.returnCoveredChats(1)).toBe(1);
    expect(moves).toEqual([[5, 4, 'sticky']]);
    // only untouched chats are selected (not opened, no reply from the covering agent)
    expect(queries[0]).toContain('agent_last_read_at');
    expect(queries[0]).toContain('m.sender_user_id = c.assigned_agent_id');
    expect(queries.some((q) => q.includes('SET cover_for_agent_id = NULL WHERE id'))).toBe(true);
  });
});
