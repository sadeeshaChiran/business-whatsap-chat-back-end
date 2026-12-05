import { AgentRoutingService } from './agent-routing.service';

/** Channels → WhatsApp → "Agents for this number": chats of that number go only to those agents. */
describe('agents per WhatsApp number', () => {
  function service(opts: { online: number[]; numberAgents: number[] | null; sticky?: number | null }) {
    const assigned: number[] = [];
    let queued = false;
    const s = Object.create(AgentRoutingService.prototype) as AgentRoutingService & Record<string, unknown>;
    Object.assign(s, {
      logger: { log: () => undefined, warn: () => undefined },
      pusherService: { trigger: () => undefined },
      conversationRepository: {
        findOne: async () => ({ id: 5, status: 'open', assigned_agent_id: null }),
        query: async (sql: string) => (sql.includes('agent_ids') ? [{ agent_ids: opts.numberAgents }] : []),
      },
      resolveStickyAgent: async () => (opts.sticky ? { id: opts.sticky } : null),
      getActiveAgents: async () => opts.online.map((id) => ({ id })),
      getLastAssignedAgentId: async () => null,
      pickLeastBusyAgent: async (_c: number, agents: Array<{ id: number }>) => agents[0],
      assignConversationToAgent: async (_c: number, _conv: number, agent: number) => { assigned.push(agent); },
      returnConversationToQueue: async () => { queued = true; },
    });
    return { s, assigned, queued: () => queued };
  }

  it('no agents set on the number: every online agent can get it (as before)', async () => {
    const { s, assigned } = service({ online: [1, 2], numberAgents: null });
    expect((await s.routeInboundConversation(7, 5, '9477')).agentId).toBe(1);
    expect(assigned).toEqual([1]);
  });

  it('agents set: only they get the chat', async () => {
    const { s, assigned } = service({ online: [1, 2, 3], numberAgents: [3] });
    expect((await s.routeInboundConversation(7, 5, '9477')).agentId).toBe(3);
    expect(assigned).toEqual([3]);
  });

  it('the earlier (sticky) agent is skipped when he is not an agent of this number', async () => {
    const { s, assigned } = service({ online: [1, 2], numberAgents: [2], sticky: 1 });
    expect((await s.routeInboundConversation(7, 5, '9477')).agentId).toBe(2);
    expect(assigned).toEqual([2]);
  });

  it('no agent of the number online: another online agent covers the chat (it does not wait in the queue)', async () => {
    const { s, assigned, queued } = service({ online: [1, 2], numberAgents: [9] });
    expect((await s.routeInboundConversation(7, 5, '9477')).agentId).toBe(1);
    expect(assigned).toEqual([1]);
    expect(queued()).toBe(false);
  });

  it("covering: the customer's earlier agent first when he is online", async () => {
    const { s, assigned } = service({ online: [1, 2], numberAgents: [9], sticky: 2 });
    expect((await s.routeInboundConversation(7, 5, '9477')).agentId).toBe(2);
    expect(assigned).toEqual([2]);
  });

  it('nobody online at all: the chat waits in the queue', async () => {
    const { s, assigned, queued } = service({ online: [], numberAgents: [9] });
    expect((await s.routeInboundConversation(7, 5, '9477')).agentId).toBeNull();
    expect(assigned).toEqual([]);
    expect(queued()).toBe(true);
  });

  describe("the number's agent comes back online", () => {
    function back(opts: { online: number[]; rows: Array<{ id: number; agent_id: number; owners: number[] }> }) {
      const moves: Array<[number, number]> = [];
      let sql = '';
      const s = Object.create(AgentRoutingService.prototype) as AgentRoutingService & Record<string, unknown>;
      Object.assign(s, {
        logger: { log: () => undefined, warn: () => undefined },
        pusherService: { trigger: () => undefined },
        conversationRepository: { query: async (q: string) => { sql = q; return opts.rows; } },
        getActiveAgents: async () => opts.online.map((id) => ({ id })),
        getLastAssignedAgentId: async () => null,
        pickLeastBusyAgent: async (_c: number, agents: Array<{ id: number }>) => agents[0],
        assignConversationToAgent: async (_c: number, conv: number, agent: number) => { moves.push([conv, agent]); },
      });
      return { s, moves, sql: () => sql };
    }

    it('untouched covered chats go back to him', async () => {
      const { s, moves } = back({ online: [1, 9], rows: [{ id: 50, agent_id: 1, owners: [9] }, { id: 51, agent_id: 1, owners: [9] }] });
      expect(await s.returnNumberChatsToOwners(7)).toBe(2);
      expect(moves).toEqual([[50, 9], [51, 9]]);
    });

    it('his agents still offline: the covering agent keeps the chat', async () => {
      const { s, moves } = back({ online: [1], rows: [{ id: 50, agent_id: 1, owners: [9] }] });
      expect(await s.returnNumberChatsToOwners(7)).toBe(0);
      expect(moves).toEqual([]);
    });

    it('only chats nobody opened or answered can move (and never hand-assigned ones)', async () => {
      const { s, sql } = back({ online: [1, 9], rows: [] });
      await s.returnNumberChatsToOwners(7);
      expect(sql()).toContain('agent_last_read_at');
      expect(sql()).toContain('m.sender_user_id = c.assigned_agent_id');
      expect(sql()).toContain("<> 'manual'");
    });
  });
});
