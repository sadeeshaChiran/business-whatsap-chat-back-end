import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { PusherService } from '../common/pusher.service';
import { BotChannelUser } from '../bot-admin/entities/bot-channel-user.entity';
import { BotConversation } from '../bot-admin/entities/bot-conversation.entity';
import { BotMessage } from '../bot-admin/entities/bot-message.entity';
import { Company } from '../company/entities/company.entity';
import { SupabaseCustomer } from '../supabase/entities/supabase-customer.entity';
import { User } from '../users/entities/user.entity';

export type AssignmentMode = 'sticky' | 'round_robin' | 'manual' | 'unassigned';

export type InboundWhatsAppMessage = {
  content: string;
  message_type?: 'text' | 'image' | 'voice' | 'system';
  media_url?: string | null;
  source?: string;
  provider_message_id?: string;
};

@Injectable()
export class AgentRoutingService {
  private readonly logger = new Logger(AgentRoutingService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,
    @InjectRepository(BotConversation)
    private readonly conversationRepository: Repository<BotConversation>,
    @InjectRepository(BotChannelUser)
    private readonly channelUserRepository: Repository<BotChannelUser>,
    @InjectRepository(BotMessage)
    private readonly messageRepository: Repository<BotMessage>,
    @InjectRepository(SupabaseCustomer)
    private readonly customerRepository: Repository<SupabaseCustomer>,
    private readonly pusherService: PusherService,
  ) {}

  private envPendingTimeoutMinutes(): number {
    const hours = Number(process.env.AGENT_PENDING_TIMEOUT_HOURS ?? 24);
    if (Number.isFinite(hours) && hours > 0) {
      return Math.round(hours * 60);
    }
    const raw = Number(process.env.AGENT_PENDING_TIMEOUT_MINUTES ?? 1440);
    return Number.isFinite(raw) && raw > 0 ? raw : 1440;
  }

  private async getCompanyRoutingSettings(companyId: number): Promise<{
    assignmentTimeoutMinutes: number;
    offlineShiftMinutes: number;
  }> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    const assignmentTimeoutMinutes = Number(company?.agent_assignment_timeout_minutes);
    const offlineShiftMinutes = Number(company?.agent_offline_shift_minutes);
    return {
      assignmentTimeoutMinutes:
        Number.isFinite(assignmentTimeoutMinutes) && assignmentTimeoutMinutes > 0
          ? Math.round(assignmentTimeoutMinutes)
          : this.envPendingTimeoutMinutes(),
      offlineShiftMinutes:
        Number.isFinite(offlineShiftMinutes) && offlineShiftMinutes >= 0
          ? Math.round(offlineShiftMinutes)
          : 0,
    };
  }

  private async pendingTimeoutAt(companyId: number): Promise<Date> {
    const settings = await this.getCompanyRoutingSettings(companyId);
    return new Date(Date.now() + settings.assignmentTimeoutMinutes * 60_000);
  }

  private acceptStickyHours(): number {
    const raw = Number(process.env.AGENT_ACCEPT_STICKY_HOURS ?? 24);
    if (Number.isFinite(raw) && raw > 0) {
      return raw;
    }
    const hours = Number(process.env.AGENT_PENDING_TIMEOUT_HOURS ?? 24);
    return Number.isFinite(hours) && hours > 0 ? hours : 24;
  }

  private async shouldRestoreActiveAssignment(
    companyId: number,
    phone: string,
    agentId: number,
  ): Promise<boolean> {
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return false;
    }

    const customer = await this.customerRepository
      .createQueryBuilder('c')
      .where('c.company_id = :companyId', { companyId })
      .andWhere(
        "regexp_replace(c.customer_phone, '[^0-9]', '', 'g') = :phone",
        { phone: normalizedPhone },
      )
      .getOne();

    if (!customer?.last_agent_accepted_at || !customer.last_agent_id) {
      return false;
    }
    if (Number(customer.last_agent_id) !== Number(agentId)) {
      return false;
    }

    const acceptedMs = new Date(customer.last_agent_accepted_at).getTime();
    if (!Number.isFinite(acceptedMs)) {
      return false;
    }

    return (
      Date.now() - acceptedMs < this.acceptStickyHours() * 60 * 60 * 1000
    );
  }

  normalizePhone(value: string | null | undefined): string {
    return String(value ?? '').replace(/\D/g, '');
  }

  async getActiveAgents(
    companyId: number,
    excludeAgentId?: number,
  ): Promise<User[]> {
    const company = await this.companyRepository.findOne({
      where: { id: companyId },
    });
    const adminUserId = company?.admin_user_id
      ? Number(company.admin_user_id)
      : null;

    const agents = await this.userRepository
      .createQueryBuilder('u')
      .where('u.company_id = :companyId', { companyId })
      .andWhere('COALESCE(u.is_active, TRUE) = TRUE')
      .andWhere('COALESCE(u.is_agent_active, FALSE) = TRUE')
      .orderBy('u.id', 'ASC')
      .getMany();

    // the owner and supervisors watch every chat – new chats are shared only between agents
    let filtered = agents.filter(
      (agent) => (adminUserId === null || Number(agent.id) !== adminUserId) && agent.team_role !== 'supervisor',
    );

    if (excludeAgentId !== undefined) {
      filtered = filtered.filter(
        (agent) => Number(agent.id) !== Number(excludeAgentId),
      );
    }

    return filtered;
  }

  private async getCompanyAdminUserId(companyId: number): Promise<number | null> {
    const company = await this.companyRepository.findOne({
      where: { id: companyId },
    });
    return company?.admin_user_id ? Number(company.admin_user_id) : null;
  }

  /** True when assignee is a support agent (not company admin) and currently online. */
  private async isHeldByOnlineSupportAgent(
    companyId: number,
    assignedAgentId: number | string | null | undefined,
  ): Promise<boolean> {
    if (assignedAgentId == null) {
      return false;
    }
    const assigneeId = Number(assignedAgentId);
    if (!Number.isFinite(assigneeId) || assigneeId <= 0) {
      return false;
    }

    const adminUserId = await this.getCompanyAdminUserId(companyId);
    if (adminUserId != null && assigneeId === adminUserId) {
      return false;
    }

    const onlineSupportIds = new Set(
      (await this.getActiveAgents(companyId)).map((agent) => Number(agent.id)),
    );
    return onlineSupportIds.has(assigneeId);
  }

  private shouldRouteInboundConversation(
    conversation: Pick<BotConversation, 'status' | 'assigned_agent_id'>,
  ): boolean {
    if (conversation.status === 'active' || conversation.status === 'closed') {
      return false;
    }
    if (
      (conversation.status === 'pending' || conversation.status === 'manual') &&
      conversation.assigned_agent_id != null
    ) {
      return false;
    }
    return (
      conversation.status === 'open' ||
      conversation.status === 'pending' ||
      conversation.status === 'manual'
    );
  }

  async getLastAssignedAgentId(companyId: number): Promise<number | null> {
    const row = await this.conversationRepository
      .createQueryBuilder('c')
      .innerJoin('c.channelUser', 'u')
      .select('c.assigned_agent_id', 'assigned_agent_id')
      .where('u.company_id = :companyId', { companyId })
      .andWhere('c.assigned_agent_id IS NOT NULL')
      .orderBy('c.assigned_at', 'DESC')
      .addOrderBy('c.id', 'DESC')
      .limit(1)
      .getRawOne<{ assigned_agent_id: string | number | null }>();

    if (!row?.assigned_agent_id) {
      return null;
    }
    return Number(row.assigned_agent_id);
  }

  /**
   * Channels → WhatsApp → "Agents for this number": when the number the customer wrote to has agents set, only those
   * agents get the chat. null = no limit (every agent, as before).
   */
  async numberAgentIds(conversationId: number): Promise<number[] | null> {
    const rows: Array<{ agent_ids: Array<string | number> | null }> = await this.conversationRepository
      .query(
        `SELECT wc.agent_ids FROM bot_conversation c
           JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
           JOIN whatsapp_channels wc ON wc.id = COALESCE(cu.whatsapp_channel_id, cu.first_whatsapp_channel_id)
          WHERE c.id = $1 AND cu.platform = 'whatsapp'`,
        [conversationId],
      )
      .catch(() => []);
    const ids = (rows[0]?.agent_ids ?? []).map((id) => Number(id)).filter((id) => id > 0);
    return ids.length ? ids : null;
  }

  private async resolveStickyAgent(
    companyId: number,
    phone: string,
    excludeAgentId?: number,
  ): Promise<User | null> {
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return null;
    }

    const customer = await this.customerRepository
      .createQueryBuilder('c')
      .where('c.company_id = :companyId', { companyId })
      .andWhere(
        "regexp_replace(c.customer_phone, '[^0-9]', '', 'g') = :phone",
        { phone: normalizedPhone },
      )
      .getOne();

    if (!customer?.last_agent_id) {
      return null;
    }

    const stickyAgentId = Number(customer.last_agent_id);
    if (
      excludeAgentId !== undefined &&
      stickyAgentId === Number(excludeAgentId)
    ) {
      return null;
    }

    const stickyAgent = await this.userRepository.findOne({
      where: {
        id: stickyAgentId,
        company_id: companyId,
        is_active: true,
      },
    });
    if (!stickyAgent) {
      return null;
    }

    const agents = await this.getActiveAgents(companyId, excludeAgentId);
    return (
      agents.find((agent) => Number(agent.id) === stickyAgentId) ?? null
    );
  }

  /**
   * The online agent with the fewest open chats (waiting to accept + accepted, with a message in the last 24 hours).
   * Equal load → the next one in round-robin order, so work is shared fairly and nobody is flooded.
   */
  private async pickLeastBusyAgent(companyId: number, agents: User[], lastAgentId: number | null): Promise<User> {
    if (agents.length <= 1) return this.pickRoundRobinAgent(agents, lastAgentId);
    const rows: Array<{ agent_id: number; n: number }> = await this.conversationRepository.query(
      `SELECT c.assigned_agent_id AS agent_id, COUNT(*)::int AS n
         FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE CAST(cu.company_id AS BIGINT) = $1 AND c.assigned_agent_id = ANY($2::int[]) AND c.status IN ('pending', 'active')
          AND c.last_message_at::timestamptz >= NOW() - INTERVAL '24 hours'
        GROUP BY 1`,
      [companyId, agents.map((agent) => Number(agent.id))],
    );
    const load = new Map(rows.map((row) => [Number(row.agent_id), Number(row.n)]));
    const least = Math.min(...agents.map((agent) => load.get(Number(agent.id)) ?? 0));
    const candidates = agents.filter((agent) => (load.get(Number(agent.id)) ?? 0) === least);
    // round robin among the least busy: the first one after the last assigned agent (in id order)
    const start = lastAgentId == null ? -1 : agents.findIndex((agent) => Number(agent.id) === lastAgentId);
    for (let step = 1; step <= agents.length; step++) {
      const next = agents[(start + step + agents.length) % agents.length];
      if (candidates.includes(next)) return next;
    }
    return candidates[0];
  }

  private pickRoundRobinAgent(
    agents: User[],
    lastAgentId: number | null,
  ): User {
    if (agents.length === 0) {
      throw new Error('No agents available for round-robin');
    }

    if (lastAgentId === null) {
      return agents[0];
    }

    const currentIndex = agents.findIndex(
      (agent) => Number(agent.id) === lastAgentId,
    );
    if (currentIndex >= 0) {
      return agents[(currentIndex + 1) % agents.length];
    }

    return agents[0];
  }

  async assignConversationToAgent(
    companyId: number,
    conversationId: number,
    agentId: number,
    assignmentMode: AssignmentMode,
    customerPhone?: string,
    options?: { forcePending?: boolean },
  ): Promise<void> {
    const existing = await this.conversationRepository.findOne({
      where: { id: conversationId },
      relations: ['channelUser'],
    });

    if (
      existing?.status === 'active' &&
      Number(existing.assigned_agent_id) === Number(agentId)
    ) {
      return;
    }

    const phone =
      customerPhone ??
      existing?.channelUser?.external_user_id ??
      (await this.resolvePhoneForConversation(conversationId));

    // Settings → Chat routing → "Accept new chats automatically" (on by default): the chat goes straight to the agent
    const autoAccept = await this.autoAcceptOn(companyId);
    const now = new Date();
    await this.conversationRepository.update(conversationId, {
      status: autoAccept ? 'active' : 'pending',
      assigned_agent_id: agentId,
      assigned_at: now,
      timeout_at: autoAccept ? null : await this.pendingTimeoutAt(companyId),
      assignment_mode: assignmentMode,
      ...(autoAccept ? { accepted_at: now } : {}),
    });

    if (autoAccept) {
      if (phone) await this.recordStickyAgent(companyId, phone, agentId).catch(() => undefined);
      const channelUserId = existing?.channelUser?.id ?? existing?.bot_channel_user_id;
      if (channelUserId) {
        // orders / bookings the bot took shortly before count for this agent (same as a manual accept)
        const from = new Date(Math.min(existing?.created_at ? new Date(existing.created_at).getTime() : Date.now(), Date.now() - 3 * 86_400_000));
        await this.conversationRepository.query(
          `UPDATE bot_order SET agent_id = $3 WHERE CAST(company_id AS BIGINT) = $1 AND bot_channel_user_id = $2 AND agent_id IS NULL AND created_at::timestamptz >= $4`,
          [companyId, channelUserId, agentId, from]).catch(() => undefined);
        await this.conversationRepository.query(
          `UPDATE bot_booking SET agent_id = $3 WHERE company_id = $1 AND bot_channel_user_id = $2 AND agent_id IS NULL AND created_at >= $4`,
          [companyId, channelUserId, agentId, from]).catch(() => undefined);
      }
    }

    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', {
      conversation_id: conversationId,
      status: autoAccept ? 'active' : 'pending',
      agent_id: agentId,
      assignment_mode: assignmentMode,
      auto_accepted: autoAccept,
    });
  }

  private async autoAcceptOn(companyId: number): Promise<boolean> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    return company?.agent_auto_accept !== false;
  }

  async returnConversationToQueue(
    companyId: number,
    conversationId: number,
  ): Promise<void> {
    await this.conversationRepository.update(conversationId, {
      status: 'open',
      assigned_agent_id: null,
      assigned_at: null,
      timeout_at: null,
      assignment_mode: 'unassigned',
    });

    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', {
      conversation_id: conversationId,
      status: 'open',
      agent_id: null,
      assignment_mode: 'unassigned',
    });
  }

  /**
   * Unified inbound routing: sticky agent first, then round-robin.
   * Never reassign pending/active chats unless excludeAgentId is the current assignee.
   */
  async routeInboundConversation(
    companyId: number,
    conversationId: number,
    phone: string,
    excludeAgentId?: number,
    options?: { forcePending?: boolean },
  ): Promise<{ agentId: number | null; assignmentMode: AssignmentMode }> {
    const existing = await this.conversationRepository.findOne({
      where: { id: conversationId },
    });
    if (
      existing &&
      (existing.status === 'pending' || existing.status === 'active') &&
      existing.assigned_agent_id != null
    ) {
      const assignedId = Number(existing.assigned_agent_id);
      const isExplicitReroute =
        excludeAgentId !== undefined &&
        Number(excludeAgentId) === assignedId;
      if (!isExplicitReroute || existing.status === 'active') {
        return {
          agentId: assignedId,
          assignmentMode:
            (existing.assignment_mode as AssignmentMode) ?? 'round_robin',
        };
      }
    }

    const allowed = await this.numberAgentIds(conversationId);
    const resolvedSticky = await this.resolveStickyAgent(
      companyId,
      phone,
      excludeAgentId,
    );
    // a number with its own agents: the customer's earlier agent only when he is one of them
    const stickyAgent = resolvedSticky && (!allowed || allowed.includes(Number(resolvedSticky.id))) ? resolvedSticky : null;
    if (stickyAgent) {
      await this.assignConversationToAgent(
        companyId,
        conversationId,
        stickyAgent.id,
        'sticky',
        phone,
        { forcePending: options?.forcePending },
      );
      return { agentId: stickyAgent.id, assignmentMode: 'sticky' };
    }

    const online = await this.getActiveAgents(companyId, excludeAgentId);
    let agents = online.filter((agent) => !allowed || allowed.includes(Number(agent.id)));
    if (agents.length === 0 && allowed && online.length > 0) {
      // the number's own agents are all offline: another online agent takes the chat so the customer is not left
      // waiting (the earlier agent of this customer first). It goes back to the number's agent when he comes online
      // and nobody has opened / answered it yet (returnNumberChatsToOwners).
      const fallback = resolvedSticky && online.some((agent) => Number(agent.id) === Number(resolvedSticky.id)) ? resolvedSticky : null;
      if (fallback) {
        await this.assignConversationToAgent(companyId, conversationId, fallback.id, 'round_robin', phone, { forcePending: options?.forcePending });
        return { agentId: fallback.id, assignmentMode: 'round_robin' };
      }
      agents = online;
    }
    if (agents.length === 0) {
      this.logger.warn(
        `No online agents for company ${companyId}${allowed ? ' (agents of this number)' : ''}; conversation ${conversationId} left unassigned`,
      );
      await this.returnConversationToQueue(companyId, conversationId);
      return { agentId: null, assignmentMode: 'unassigned' };
    }

    const lastAgentId = await this.getLastAssignedAgentId(companyId);
    const targetAgent = await this.pickLeastBusyAgent(companyId, agents, lastAgentId);
    await this.assignConversationToAgent(
      companyId,
      conversationId,
      targetAgent.id,
      'round_robin',
      phone,
      { forcePending: options?.forcePending },
    );
    return { agentId: targetAgent.id, assignmentMode: 'round_robin' };
  }

  async assignConversationRoundRobin(
    companyId: number,
    conversationId: number,
    excludeAgentId?: number,
  ): Promise<number | null> {
    const conv = await this.conversationRepository.findOne({
      where: { id: conversationId },
      relations: ['channelUser'],
    });
    const phone =
      conv?.channelUser?.external_user_id ??
      (await this.resolvePhoneForConversation(conversationId));

    const result = await this.routeInboundConversation(
      companyId,
      conversationId,
      phone,
      excludeAgentId,
    );
    return result.agentId;
  }

  async manualAssignConversation(
    companyId: number,
    conversationId: number,
    agentId: number,
  ): Promise<void> {
    const conv = await this.conversationRepository.findOne({
      where: { id: conversationId },
      relations: ['channelUser'],
    });
    if (!conv) {
      throw new NotFoundException('Conversation not found.');
    }
    if (
      conv.channelUser &&
      Number(conv.channelUser.company_id) !== Number(companyId)
    ) {
      throw new NotFoundException('Conversation not found.');
    }
    // The admin can move any chat (also an accepted one) to another agent - e.g. when someone is on leave.
    if (conv.status === 'closed') {
      throw new NotFoundException('Closed conversations cannot be reassigned.');
    }

    const adminUserId = await this.getCompanyAdminUserId(companyId);
    if (adminUserId != null && Number(agentId) === adminUserId) {
      throw new NotFoundException('Company admin cannot receive agent chats.');
    }

    const agent = await this.userRepository.findOne({
      where: {
        id: agentId,
        company_id: companyId,
        is_active: true,
      },
    });
    if (!agent) {
      throw new NotFoundException('Agent not found.');
    }

    await this.assignConversationToAgent(
      companyId,
      conversationId,
      agent.id,
      'manual',
      conv.channelUser?.external_user_id ?? undefined,
      { forcePending: true },
    );
  }

  async recordStickyAgent(
    companyId: number,
    phone: string,
    agentId: number,
  ): Promise<void> {
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return;
    }

    const customer = await this.customerRepository
      .createQueryBuilder('c')
      .where('c.company_id = :companyId', { companyId })
      .andWhere(
        "regexp_replace(c.customer_phone, '[^0-9]', '', 'g') = :phone",
        { phone: normalizedPhone },
      )
      .getOne();

    if (customer) {
      await this.customerRepository.update(customer.id, {
        last_agent_id: agentId,
        last_agent_accepted_at: new Date(),
      });
      return;
    }

    await this.customerRepository.save(
      this.customerRepository.create({
        company_id: companyId,
        customer_phone: phone,
        last_agent_id: agentId,
        last_agent_accepted_at: new Date(),
        last_seen_at: new Date(),
      }),
    );
  }

  private async resolvePhoneForConversation(
    conversationId: number,
  ): Promise<string> {
    const conv = await this.conversationRepository.findOne({
      where: { id: conversationId },
      relations: ['channelUser'],
    });
    return conv?.channelUser?.external_user_id ?? '';
  }

  async reroutePendingConversationsForAgent(
    companyId: number,
    agentId: number,
  ): Promise<number[]> {
    const pending = await this.conversationRepository.find({
      where: {
        assigned_agent_id: agentId,
        status: 'pending' as BotConversation['status'],
      },
      relations: ['channelUser'],
    });

    const reroutedIds: number[] = [];

    for (const conv of pending) {
      const phone = conv.channelUser?.external_user_id ?? '';
      const result = await this.routeInboundConversation(
        companyId,
        conv.id,
        phone,
        agentId,
      );
      reroutedIds.push(conv.id);
      this.pusherService.trigger(
        `company-${companyId}`,
        'conversation_updated',
        {
          conversation_id: conv.id,
          status: result.agentId ? 'pending' : 'open',
          agent_id: result.agentId,
          previous_agent_id: agentId,
        },
      );
    }

    return reroutedIds;
  }

  async processPendingTimeouts(): Promise<number> {
    const now = new Date();
    const due = await this.conversationRepository
      .createQueryBuilder('c')
      .leftJoinAndSelect('c.channelUser', 'channelUser')
      .where('c.status = :status', { status: 'pending' })
      .andWhere('c.timeout_at IS NOT NULL AND c.timeout_at <= :now', { now })
      .getMany();

    let rerouted = 0;

    for (const conv of due) {
      const companyId = conv.channelUser?.company_id;
      if (!companyId) {
        continue;
      }

      const previousAgentId = conv.assigned_agent_id;
      const phone = conv.channelUser?.external_user_id ?? '';
      const result = await this.routeInboundConversation(
        companyId,
        conv.id,
        phone,
        previousAgentId ?? undefined,
      );

      rerouted += 1;
      this.pusherService.trigger(
        `company-${companyId}`,
        'conversation_updated',
        {
          conversation_id: conv.id,
          status: result.agentId ? 'pending' : 'open',
          agent_id: result.agentId,
          previous_agent_id: previousAgentId,
          assignment_mode: result.assignmentMode,
        },
      );
      this.logger.log(
        `Timeout reroute conversation ${conv.id}: ${previousAgentId} -> ${result.agentId ?? 'open'}`,
      );
    }

    return rerouted;
  }

  async getUnassignedConversations(companyId: number) {
    const companyIdNum = Number(companyId);
    await this.releasePendingChatsWhenNoOnlineAgents(companyIdNum);
    const queueRows = await this.findQueueConversationsForCompany(companyIdNum);

    const assignedIds = [
      ...new Set(
        queueRows
          .map((conv) => Number(conv.assigned_agent_id))
          .filter((id) => Number.isFinite(id) && id > 0),
      ),
    ];
    const assignedAgents =
      assignedIds.length > 0
        ? await this.userRepository.findBy({ id: In(assignedIds) })
        : [];
    const agentNameById = new Map(
      assignedAgents.map((agent) => [Number(agent.id), agent.name]),
    );
    const agentOnlineById = new Map(
      assignedAgents.map((agent) => [
        Number(agent.id),
        Boolean(agent.is_agent_active),
      ]),
    );

    return queueRows.map((conv) => {
      const assignedId = conv.assigned_agent_id
        ? Number(conv.assigned_agent_id)
        : null;
      const botReason = ['bot_handoff', 'order_check', 'bot_error'].includes(String(conv.queue_reason ?? ''))
        ? (conv.queue_reason as 'bot_handoff' | 'order_check' | 'bot_error')
        : null;
      const queueReason =
        botReason ??
        (assignedId != null && agentOnlineById.get(assignedId) === false
          ? ('agent_offline' as const)
          : ('no_agent' as const));

      return {
        id: conv.id,
        status: conv.status,
        assignment_mode: conv.assignment_mode,
        last_message_at: conv.last_message_at,
        queue_reason: queueReason,
        queue_note: botReason ? conv.queue_note ?? null : null,
        assigned_agent_id: assignedId,
        assigned_agent_name:
          assignedId != null ? agentNameById.get(assignedId) ?? null : null,
        channelUser: conv.channelUser
          ? {
              id: conv.channelUser.id,
              display_name: conv.channelUser.display_name,
              external_user_id: conv.channelUser.external_user_id,
              platform: conv.channelUser.platform,
            }
          : null,
      };
    });
  }

  /**
   * Chats waiting for an online agent: not closed and not held by an online assignee.
   * An ACTIVE chat counts too when its agent went offline / away and the customer's message is the last one
   * (nobody answered) – otherwise those customers would wait until someone moves each chat by hand.
   */
  private async findQueueConversationsForCompany(
    companyId: number,
  ): Promise<BotConversation[]> {
    return this.conversationRepository
      .createQueryBuilder('c')
      .innerJoinAndSelect('c.channelUser', 'channelUser')
      .where('CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId: Number(companyId),
      })
      .andWhere("COALESCE(channelUser.system_kind, '') <> 'system'")
      .andWhere('LOWER(c.status) <> :closed', { closed: 'closed' })
      .andWhere(`(LOWER(c.status) <> 'active' OR (
        c.assigned_agent_id IS NOT NULL
        AND (SELECT m.direction::text FROM bot_message m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) = 'inbound'))`)
      .andWhere(this.waitingForOnlineAgentSql(), {
        companyId: Number(companyId),
      })
      .orderBy('c.last_message_at', 'DESC', 'NULLS LAST')
      .addOrderBy('c.id', 'DESC')
      .getMany();
  }

  /** SQL: unassigned OR assignee missing/offline (not held by an online agent). */
  private waitingForOnlineAgentSql(): string {
    return `(
      c.assigned_agent_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM app_user a
        INNER JOIN companies co ON CAST(co.id AS BIGINT) = CAST(:companyId AS BIGINT)
        WHERE CAST(a.id AS BIGINT) = CAST(c.assigned_agent_id AS BIGINT)
          AND CAST(a.company_id AS BIGINT) = CAST(:companyId AS BIGINT)
          AND COALESCE(a.is_agent_active, FALSE) = TRUE
          AND (co.admin_user_id IS NULL OR CAST(a.id AS BIGINT) <> CAST(co.admin_user_id AS BIGINT))
      )
    )`;
  }

  /**
   * When no agents are online, move unaccepted pending chats back to the open queue
   * so the admin unassigned list stays accurate. Does not touch active chats or sticky data.
   */
  async releasePendingChatsWhenNoOnlineAgents(companyId: number): Promise<number> {
    const onlineSupportAgents = await this.getActiveAgents(companyId);
    if (onlineSupportAgents.length > 0) {
      return 0;
    }

    const pending = await this.conversationRepository
      .createQueryBuilder('c')
      .innerJoin('c.channelUser', 'channelUser')
      .where('CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId: Number(companyId),
      })
      .andWhere('LOWER(c.status) = :status', { status: 'pending' })
      .getMany();

    let released = 0;
    for (const conv of pending) {
      await this.returnConversationToQueue(companyId, conv.id);
      released += 1;
    }

    if (released > 0) {
      this.logger.log(
        `Released ${released} pending chat(s) to open queue — no online support agents for company ${companyId}`,
      );
    }

    return released;
  }

  private async findOpenUnassignedForCompany(
    companyId: number,
  ): Promise<BotConversation[]> {
    const settings = await this.getCompanyRoutingSettings(companyId);
    const rows = await this.findQueueConversationsForCompany(companyId);
    if (settings.offlineShiftMinutes <= 0) {
      return rows;
    }
    const cutoffMs = Date.now() - settings.offlineShiftMinutes * 60_000;
    return rows.filter((conv) => {
      if (conv.assigned_agent_id == null) {
        return true;
      }
      if (!conv.assigned_at) {
        return true;
      }
      return new Date(conv.assigned_at).getTime() <= cutoffMs;
    });
  }

  private async findPendingOfflineForCompany(
    companyId: number,
  ): Promise<BotConversation[]> {
    return this.conversationRepository
      .createQueryBuilder('c')
      .innerJoinAndSelect('c.channelUser', 'channelUser')
      .innerJoin(
        User,
        'agent',
        'CAST(agent.id AS BIGINT) = CAST(c.assigned_agent_id AS BIGINT)',
      )
      .where('CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId: Number(companyId),
      })
      .andWhere('LOWER(c.status) = :status', { status: 'pending' })
      .andWhere('c.assigned_agent_id IS NOT NULL')
      .andWhere('COALESCE(agent.is_agent_active, FALSE) = FALSE')
      .orderBy('c.last_message_at', 'DESC', 'NULLS LAST')
      .addOrderBy('c.id', 'DESC')
      .getMany();
  }

  /**
   * Assign queue chats and reroute pending chats stuck on offline agents
   * when at least one agent is online. Called when an agent goes online and by the scheduler.
   */
  async assignOpenQueueForCompany(companyId: number): Promise<number> {
    const agents = await this.getActiveAgents(companyId);
    if (agents.length === 0) {
      return 0;
    }

    const waiting = await this.findQueueConversationsForCompany(companyId);
    let assigned = 0;

    for (const conv of waiting) {
      const phone = conv.channelUser?.external_user_id ?? '';
      if (!phone) {
        continue;
      }

      const previousAgentId = conv.assigned_agent_id
        ? Number(conv.assigned_agent_id)
        : undefined;
      const excludeAgentId =
        previousAgentId &&
        conv.status === 'pending' &&
        !(await this.isHeldByOnlineSupportAgent(companyId, previousAgentId))
          ? previousAgentId
          : undefined;

      const result = await this.routeInboundConversation(
        companyId,
        conv.id,
        phone,
        excludeAgentId,
        { forcePending: true },
      );

      if (result.agentId) {
        assigned += 1;
        this.logger.log(
          `Auto-assigned queue conversation ${conv.id} to agent ${result.agentId}`,
        );
        this.pusherService.trigger(
          `company-${companyId}`,
          'conversation_updated',
          {
            conversation_id: conv.id,
            status: 'pending',
            agent_id: result.agentId,
            previous_agent_id: previousAgentId ?? null,
            assignment_mode: result.assignmentMode,
          },
        );
      }
    }

    // an agent is back: the chats another agent covered while he was offline (and has not opened yet) go back to him
    assigned += await this.returnCoveredChats(companyId).catch((error) => {
      this.logger.warn(`Return covered chats failed for company ${companyId}: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    });
    // a number's own agent is back: the chats another agent covered for him (and has not opened yet) go back to him
    assigned += await this.returnNumberChatsToOwners(companyId).catch((error) => {
      this.logger.warn(`Return to number agents failed for company ${companyId}: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    });
    // more agents online now: untouched chats are shared fairly (see rebalanceUntouchedChats)
    assigned += await this.rebalanceUntouchedChats(companyId).catch((error) => {
      this.logger.warn(`Rebalance failed for company ${companyId}: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    });
    return assigned;
  }

  /**
   * Share the work fairly when more agents are online: chats an agent has NOT started yet (no message from them since
   * the chat was given, not opened) move from the busiest online agent to the least busy one until everyone has about
   * the same number (difference at most 1). Chats an agent already works on, sticky customers (they talked to that
   * agent before) and chats given by hand never move. Example: 10 chats went to the first agent who came online;
   * a second agent comes online -> 5 / 5; a third -> 4 / 3 / 3 (only the untouched ones move).
   */
  async rebalanceUntouchedChats(companyId: number): Promise<number> {
    const agents = await this.getActiveAgents(companyId);
    if (agents.length < 2) return 0;
    const ids = agents.map((agent) => Number(agent.id));
    const loadRows: Array<{ agent_id: number; n: number }> = await this.conversationRepository.query(
      `SELECT c.assigned_agent_id AS agent_id, COUNT(*)::int AS n
         FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE CAST(cu.company_id AS BIGINT) = $1 AND c.assigned_agent_id = ANY($2::int[]) AND c.status IN ('pending', 'active')
          AND c.last_message_at::timestamptz >= NOW() - INTERVAL '24 hours'
        GROUP BY 1`,
      [companyId, ids],
    );
    const load = new Map<number, number>(ids.map((id) => [id, 0]));
    for (const row of loadRows) load.set(Number(row.agent_id), Number(row.n));
    const movableRows: Array<{ id: number; agent_id: number }> = await this.conversationRepository.query(
      `SELECT c.id, c.assigned_agent_id AS agent_id
         FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE CAST(cu.company_id AS BIGINT) = $1 AND c.assigned_agent_id = ANY($2::int[]) AND c.status IN ('pending', 'active')
          AND COALESCE(c.assignment_mode, 'round_robin') NOT IN ('sticky', 'manual')
          -- chats of a number with its own agents stay with them
          AND NOT EXISTS (SELECT 1 FROM whatsapp_channels wc
                           WHERE cu.platform = 'whatsapp' AND wc.id = COALESCE(cu.whatsapp_channel_id, cu.first_whatsapp_channel_id)
                             AND COALESCE(cardinality(wc.agent_ids), 0) > 0)
          AND c.last_message_at::timestamptz >= NOW() - INTERVAL '24 hours'
          AND (c.agent_last_read_at IS NULL OR c.assigned_at IS NULL OR c.agent_last_read_at::timestamptz < c.assigned_at::timestamptz)
          AND NOT EXISTS (SELECT 1 FROM bot_message m
                           WHERE m.conversation_id = c.id AND m.sender_user_id = c.assigned_agent_id
                             AND (c.assigned_at IS NULL OR m.created_at::timestamptz >= c.assigned_at::timestamptz))
        ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC`,
      [companyId, ids],
    );
    const movable = new Map<number, number[]>(ids.map((id) => [id, []]));
    for (const row of movableRows) movable.get(Number(row.agent_id))?.push(Number(row.id));
    let moved = 0;
    for (let guard = 0; guard < 500; guard++) {
      const least = ids.reduce((a, b) => ((load.get(b) ?? 0) < (load.get(a) ?? 0) ? b : a));
      const busiest = ids
        .filter((id) => (movable.get(id)?.length ?? 0) > 0)
        .reduce<number | null>((a, b) => (a === null || (load.get(b) ?? 0) > (load.get(a) ?? 0) ? b : a), null);
      if (busiest === null || (load.get(busiest) ?? 0) - (load.get(least) ?? 0) <= 1) break;
      const conversationId = movable.get(busiest)!.shift()!;
      await this.assignConversationToAgent(companyId, conversationId, least, 'round_robin');
      this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', {
        conversation_id: conversationId, agent_id: least, previous_agent_id: busiest, assignment_mode: 'round_robin', rebalanced: true,
      });
      load.set(busiest, (load.get(busiest) ?? 0) - 1);
      load.set(least, (load.get(least) ?? 0) + 1);
      moved += 1;
    }
    if (moved > 0) this.logger.log(`Shared ${moved} untouched chat(s) between ${ids.length} online agents (company ${companyId})`);
    return moved;
  }

  /**
   * Channels → WhatsApp → "Agents for this number": while the number's agents were offline another agent covered its
   * chats. When one of them is online again, the chats the other agent has NOT opened or answered since he got them go
   * back to the number's agent (the least busy one). Chats somebody already works on never move.
   */
  async returnNumberChatsToOwners(companyId: number): Promise<number> {
    const onlineIds = new Set((await this.getActiveAgents(companyId)).map((agent) => Number(agent.id)));
    if (onlineIds.size === 0) return 0;
    const rows: Array<{ id: number; agent_id: number; owners: Array<string | number> }> = await this.conversationRepository.query(
      `SELECT c.id, c.assigned_agent_id AS agent_id, wc.agent_ids AS owners
         FROM bot_conversation c
         JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
         JOIN whatsapp_channels wc ON wc.id = COALESCE(cu.whatsapp_channel_id, cu.first_whatsapp_channel_id)
        WHERE CAST(cu.company_id AS BIGINT) = $1 AND cu.platform = 'whatsapp'
          AND COALESCE(cardinality(wc.agent_ids), 0) > 0
          AND c.status IN ('pending', 'active')
          AND c.assigned_agent_id IS NOT NULL
          AND NOT (CAST(c.assigned_agent_id AS BIGINT) = ANY(wc.agent_ids))
          AND COALESCE(c.assignment_mode, 'round_robin') <> 'manual'
          AND c.last_message_at::timestamptz >= NOW() - INTERVAL '24 hours'
          -- untouched: the covering agent has not opened it nor written in it since he got it
          AND (c.agent_last_read_at IS NULL OR c.assigned_at IS NULL OR c.agent_last_read_at::timestamptz < c.assigned_at::timestamptz)
          AND NOT EXISTS (SELECT 1 FROM bot_message m
                           WHERE m.conversation_id = c.id AND m.sender_user_id = c.assigned_agent_id
                             AND (c.assigned_at IS NULL OR m.created_at::timestamptz >= c.assigned_at::timestamptz))
        ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC`,
      [companyId],
    );
    if (!rows.length) return 0;
    const agents = await this.getActiveAgents(companyId);
    const lastAgentId = await this.getLastAssignedAgentId(companyId);
    let moved = 0;
    for (const row of rows) {
      const owners = (row.owners ?? []).map((id) => Number(id)).filter((id) => onlineIds.has(id));
      if (!owners.length) continue; // his agents are still offline: the covering agent keeps it
      const target = await this.pickLeastBusyAgent(companyId, agents.filter((agent) => owners.includes(Number(agent.id))), lastAgentId);
      await this.assignConversationToAgent(companyId, Number(row.id), target.id, 'round_robin');
      this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', {
        conversation_id: Number(row.id), agent_id: target.id, previous_agent_id: Number(row.agent_id), assignment_mode: 'round_robin', returned_to_number_agent: true,
      });
      moved += 1;
    }
    if (moved > 0) this.logger.log(`Returned ${moved} chat(s) to their number's agent (company ${companyId})`);
    return moved;
  }

  /**
   * A customer writes in a chat whose agent is offline: an online agent takes it (the number's own agents first, then
   * anyone online). The offline agent is remembered (cover_for_agent_id) so the chat can go back to him later.
   * Returns the new agent, or null when nobody else is online (the chat then stays with its agent).
   */
  async coverForOfflineAgent(companyId: number, conversationId: number, offlineAgentId: number, phone: string): Promise<number | null> {
    const online = await this.getActiveAgents(companyId, offlineAgentId);
    if (!online.length) return null;
    const allowed = await this.numberAgentIds(conversationId);
    const owners = allowed ? online.filter((agent) => allowed.includes(Number(agent.id))) : [];
    const pool = owners.length ? owners : online;
    const target = await this.pickLeastBusyAgent(companyId, pool, await this.getLastAssignedAgentId(companyId));
    // remember the first agent (a chat covered twice still goes back to its own agent)
    await this.conversationRepository.query(
      `UPDATE bot_conversation SET cover_for_agent_id = COALESCE(cover_for_agent_id, $2) WHERE id = $1`, [conversationId, offlineAgentId]);
    await this.assignConversationToAgent(companyId, conversationId, target.id, 'round_robin', phone);
    this.logger.log(`Conversation ${conversationId}: agent ${offlineAgentId} is offline, agent ${target.id} covers`);
    return Number(target.id);
  }

  /**
   * Every minute: accepted chats (any channel) whose agent is offline and whose customer wrote in the last hour with no
   * reply since – an online agent covers them. Also returns covered chats to agents who are back online.
   */
  async coverWaitingChatsOfOfflineAgents(): Promise<number> {
    const rows: Array<{ id: number; company_id: number }> = await this.conversationRepository.query(
      `SELECT c.id, cu.company_id
         FROM bot_conversation c
         JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
         JOIN app_user a ON CAST(a.id AS BIGINT) = CAST(c.assigned_agent_id AS BIGINT)
        WHERE c.status = 'active' AND COALESCE(a.is_agent_active, FALSE) = FALSE
          AND COALESCE(cu.system_kind, '') <> 'system'
          AND c.last_message_at::timestamptz >= NOW() - INTERVAL '1 hour'
          AND (SELECT m.direction::text FROM bot_message m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) = 'inbound'
          AND EXISTS (SELECT 1 FROM app_user o WHERE CAST(o.company_id AS BIGINT) = CAST(cu.company_id AS BIGINT)
                        AND COALESCE(o.is_agent_active, FALSE) = TRUE AND COALESCE(o.is_active, TRUE) = TRUE AND o.id <> a.id)
        LIMIT 200`,
    ).catch(() => []);
    let moved = 0;
    for (const row of rows) {
      if (await this.coverIfAgentOffline(Number(row.company_id), Number(row.id)).catch(() => null)) moved += 1;
    }
    if (moved > 0) this.logger.log(`Covered ${moved} waiting chat(s) of offline agents`);
    const companies: Array<{ company_id: number }> = await this.conversationRepository.query(
      `SELECT DISTINCT cu.company_id FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE c.cover_for_agent_id IS NOT NULL AND c.status IN ('pending', 'active')`).catch(() => []);
    for (const company of companies) await this.returnCoveredChats(Number(company.company_id)).catch(() => 0);
    return moved;
  }

  /** Messenger / Instagram / handoff: same rule as WhatsApp – an accepted chat of an offline agent goes to an online one. */
  async coverIfAgentOffline(companyId: number, conversationId: number): Promise<number | null> {
    const conv = await this.conversationRepository.findOne({ where: { id: conversationId }, relations: ['channelUser'] });
    if (!conv || conv.status !== 'active' || !conv.assigned_agent_id) return null;
    if (conv.channelUser?.system_kind === 'system') return null;
    if (await this.isAgentOnline(Number(conv.assigned_agent_id))) return null;
    return this.coverForOfflineAgent(companyId, conversationId, Number(conv.assigned_agent_id), conv.channelUser?.external_user_id ?? '');
  }

  /**
   * An agent is online again: the chats another agent covered for him and has NOT opened or answered since go back to
   * him. Chats the covering agent already works on stay with that agent (they are no longer marked as covered).
   */
  async returnCoveredChats(companyId: number): Promise<number> {
    const onlineIds = (await this.getActiveAgents(companyId)).map((agent) => Number(agent.id));
    if (!onlineIds.length) return 0;
    const untouched = `(c.agent_last_read_at IS NULL OR c.assigned_at IS NULL OR c.agent_last_read_at::timestamptz < c.assigned_at::timestamptz)
          AND NOT EXISTS (SELECT 1 FROM bot_message m
                           WHERE m.conversation_id = c.id AND m.sender_user_id = c.assigned_agent_id
                             AND (c.assigned_at IS NULL OR m.created_at::timestamptz >= c.assigned_at::timestamptz))`;
    const rows: Array<{ id: number; agent_id: number; owner: number }> = await this.conversationRepository.query(
      `SELECT c.id, c.assigned_agent_id AS agent_id, c.cover_for_agent_id AS owner
         FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE CAST(cu.company_id AS BIGINT) = $1 AND c.cover_for_agent_id = ANY($2::bigint[])
          AND c.status IN ('pending', 'active') AND c.assigned_agent_id IS NOT NULL
          AND CAST(c.assigned_agent_id AS BIGINT) <> c.cover_for_agent_id
          AND ${untouched}`,
      [companyId, onlineIds],
    );
    let moved = 0;
    for (const row of rows) {
      await this.assignConversationToAgent(companyId, Number(row.id), Number(row.owner), 'sticky');
      await this.conversationRepository.query(`UPDATE bot_conversation SET cover_for_agent_id = NULL WHERE id = $1`, [row.id]);
      this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', {
        conversation_id: Number(row.id), agent_id: Number(row.owner), previous_agent_id: Number(row.agent_id), assignment_mode: 'sticky', returned_to_agent: true,
      });
      moved += 1;
    }
    // the covering agent already works on these (or they went back by hand): not covered any more
    await this.conversationRepository.query(
      `UPDATE bot_conversation c SET cover_for_agent_id = NULL FROM bot_channel_user cu
        WHERE cu.id = c.bot_channel_user_id AND CAST(cu.company_id AS BIGINT) = $1 AND c.cover_for_agent_id = ANY($2::bigint[])
          AND (c.status NOT IN ('pending', 'active') OR CAST(c.assigned_agent_id AS BIGINT) = c.cover_for_agent_id OR NOT (${untouched}))`,
      [companyId, onlineIds]);
    if (moved > 0) this.logger.log(`Returned ${moved} covered chat(s) to their agent (company ${companyId})`);
    return moved;
  }

  private async isAgentOnline(agentId: number): Promise<boolean> {
    const agent = await this.userRepository.findOne({
      where: { id: agentId },
      select: ['id', 'is_agent_active'],
    });
    return Boolean(agent?.is_agent_active);
  }

  async processOpenUnassignedQueues(): Promise<number> {
    const companyRows = await this.conversationRepository
      .createQueryBuilder('c')
      .innerJoin('c.channelUser', 'channelUser')
      .select('DISTINCT channelUser.company_id', 'companyId')
      .where('LOWER(c.status) NOT IN (:...closedStatuses)', {
        closedStatuses: ['active', 'closed'],
      })
      .andWhere(
        `(
          c.assigned_agent_id IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM app_user a
            INNER JOIN companies co ON CAST(co.id AS BIGINT) = CAST(channelUser.company_id AS BIGINT)
            WHERE CAST(a.id AS BIGINT) = CAST(c.assigned_agent_id AS BIGINT)
              AND CAST(a.company_id AS BIGINT) = CAST(channelUser.company_id AS BIGINT)
              AND COALESCE(a.is_agent_active, FALSE) = TRUE
              AND (co.admin_user_id IS NULL OR CAST(a.id AS BIGINT) <> CAST(co.admin_user_id AS BIGINT))
          )
        )`,
      )
      .getRawMany<{ companyId: string | number }>();

    let total = 0;

    for (const row of companyRows) {
      const companyId = Number(row.companyId);
      if (!Number.isFinite(companyId) || companyId <= 0) {
        continue;
      }
      total += await this.assignOpenQueueForCompany(companyId);
    }

    if (total > 0) {
      this.logger.log(`Open queue auto-assigned ${total} conversation(s)`);
    }

    return total;
  }

  /**
   * Ensure WhatsApp inbound creates/updates bot_conversation and assigns an online agent.
   */
  async handleWhatsAppInboundForRouting(
    companyId: number,
    phone: string,
    displayName?: string,
    inbound?: InboundWhatsAppMessage,
    opts: { serviceMessage?: boolean; officialSender?: boolean } = {},
  ): Promise<{
    conversationId: number | null;
    assignedAgentId: number | null;
    status: string;
    duplicate?: boolean;
    /** OTP / service sender: saved for admins only – no agent, no notification, no AI */
    system?: boolean;
  }> {
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return {
        conversationId: null,
        assignedAgentId: null,
        status: 'open',
      };
    }

    const providerMessageId = inbound?.provider_message_id?.trim();
    if (providerMessageId) {
      const duplicate = await this.messageRepository
        .createQueryBuilder('message')
        .innerJoin('message.conversation', 'conversation')
        .innerJoin('conversation.channelUser', 'channelUser')
        .select('conversation.id', 'conversation_id')
        .addSelect('conversation.assigned_agent_id', 'assigned_agent_id')
        .addSelect('conversation.status', 'status')
        .where('message.platform = :platform', { platform: 'whatsapp' })
        .andWhere('message.provider_message_id = :providerMessageId', { providerMessageId })
        .andWhere('channelUser.company_id = :companyId', { companyId })
        .getRawOne<{ conversation_id: string; assigned_agent_id: string | null; status: string }>();
      if (duplicate) {
        return {
          conversationId: Number(duplicate.conversation_id),
          assignedAgentId: duplicate.assigned_agent_id ? Number(duplicate.assigned_agent_id) : null,
          status: duplicate.status,
        duplicate: true,
        };
      }
    }

    let channelUser = await this.channelUserRepository.findOne({
      where: {
        company_id: companyId,
        platform: 'whatsapp',
        external_user_id: normalizedPhone,
      },
    });

    if (!channelUser) {
      channelUser = await this.channelUserRepository.save(
        this.channelUserRepository.create({
          company_id: companyId,
          platform: 'whatsapp',
          external_user_id: normalizedPhone,
          display_name: displayName?.trim() || normalizedPhone,
          bot_enabled: false,
          manual_mode: false,
          last_seen_at: new Date(),
          // a first message that is an OTP / verification code = a service sender, not a customer
          system_kind: opts.serviceMessage ? 'system' : null,
        }),
      );
    } else {
      channelUser.last_seen_at = new Date();
      // WhatsApp / Meta's own account that is already in the inbox from before: move it to System messages
      if (opts.officialSender && channelUser.system_kind !== 'system' && channelUser.system_kind !== 'normal') channelUser.system_kind = 'system';
      if (displayName?.trim() && (!channelUser.display_name?.trim() || channelUser.display_name === normalizedPhone)) {
        channelUser.display_name = displayName.trim();
      }
      await this.channelUserRepository.save(channelUser);
    }

    let conversation = await this.conversationRepository
      .createQueryBuilder('c')
      .where('c.bot_channel_user_id = :channelUserId', {
        channelUserId: channelUser.id,
      })
      .andWhere('c.status IN (:...statuses)', {
        statuses: ['open', 'manual', 'pending', 'active'],
      })
      .orderBy('c.id', 'DESC')
      .getOne();

    if (!conversation) {
      conversation = await this.conversationRepository.save(
        this.conversationRepository.create({
          bot_channel_user_id: channelUser.id,
          status: 'open',
          last_message_at: new Date(),
        }),
      );
    } else {
      conversation.last_message_at = new Date();
      await this.conversationRepository.save(conversation);
    }

    await this.persistInboundMessage(companyId, conversation.id, inbound);
    if (channelUser.system_kind === 'system') {
      // kept for admins (Inbox → System messages): never queued for, assigned to or shown to agents
      if (conversation.assigned_agent_id) await this.conversationRepository.update(conversation.id, { assigned_agent_id: null, status: 'open' });
      return { conversationId: conversation.id, assignedAgentId: null, status: 'open', system: true };
    }
    const clientMessagePreview = inbound?.content?.trim() || 'New client message';

    if (!this.shouldRouteInboundConversation(conversation)) {
      const assignedId = conversation.assigned_agent_id
        ? Number(conversation.assigned_agent_id)
        : null;
      if (
        conversation.status === 'pending' &&
        assignedId &&
        !(await this.isAgentOnline(assignedId))
      ) {
        const result = await this.routeInboundConversation(
          companyId,
          conversation.id,
          normalizedPhone,
          assignedId,
        );
        const refreshed = await this.conversationRepository.findOne({
          where: { id: conversation.id },
        });
        const nextStatus = refreshed?.status ?? (result.agentId ? 'pending' : 'open');
        this.triggerClientMessageNotification({
          companyId,
          conversationId: conversation.id,
          assignedAgentId: result.agentId,
          status: nextStatus,
          preview: clientMessagePreview,
        });
        return {
          conversationId: conversation.id,
          assignedAgentId: result.agentId,
          status: nextStatus,
        };
      }

      // the customer wrote again but his agent is offline now: an online agent answers (it goes back later if untouched)
      if (conversation.status === 'active' && assignedId && !(await this.isAgentOnline(assignedId))) {
        const coverId = await this.coverForOfflineAgent(companyId, conversation.id, assignedId, normalizedPhone).catch((error) => {
          this.logger.warn(`Cover for offline agent failed (conversation ${conversation!.id}): ${error instanceof Error ? error.message : String(error)}`);
          return null;
        });
        if (coverId) {
          const refreshed = await this.conversationRepository.findOne({ where: { id: conversation.id } });
          const nextStatus = refreshed?.status ?? 'pending';
          this.triggerClientMessageNotification({ companyId, conversationId: conversation.id, assignedAgentId: coverId, status: nextStatus, preview: clientMessagePreview });
          return { conversationId: conversation.id, assignedAgentId: coverId, status: nextStatus };
        }
      }

      this.triggerClientMessageNotification({
        companyId,
        conversationId: conversation.id,
        assignedAgentId: conversation.assigned_agent_id,
        status: conversation.status,
        preview: clientMessagePreview,
      });
      return {
        conversationId: conversation.id,
        assignedAgentId: conversation.assigned_agent_id,
        status: conversation.status,
      };
    }

    const result = await this.routeInboundConversation(
      companyId,
      conversation.id,
      normalizedPhone,
    );

    const refreshed = await this.conversationRepository.findOne({
      where: { id: conversation.id },
    });

    const routedStatus = refreshed?.status ?? (result.agentId ? 'pending' : 'open');
    this.triggerClientMessageNotification({
      companyId,
      conversationId: conversation.id,
      assignedAgentId: result.agentId,
      status: routedStatus,
      preview: clientMessagePreview,
    });

    return {
      conversationId: conversation.id,
      assignedAgentId: result.agentId,
      status: routedStatus,
    };
  }

  private triggerClientMessageNotification(params: {
    companyId: number;
    conversationId: number;
    assignedAgentId: number | null | undefined;
    status: string;
    preview: string;
  }) {
    this.pusherService.trigger(`company-${params.companyId}`, 'conversation_updated', {
      conversation_id: params.conversationId,
      status: params.status,
      agent_id: params.assignedAgentId ?? null,
      inbound: true,
      client_message: true,
      preview: params.preview,
    });
  }

  private async persistInboundMessage(
    companyId: number,
    conversationId: number,
    inbound?: InboundWhatsAppMessage,
  ) {
    const content = inbound?.content?.trim();
    if (!content) {
      return;
    }

    const messageType =
      inbound?.message_type === 'voice'
        ? 'voice'
        : inbound?.message_type === 'image'
          ? 'image'
          : inbound?.message_type === 'system'
            ? 'system'
            : 'text';

    await this.messageRepository.save(
      this.messageRepository.create({
        conversation_id: conversationId,
        direction: 'inbound',
        message_type: messageType,
        platform: 'whatsapp',
        provider_message_id: inbound?.provider_message_id?.trim() || null,
        content,
        media_url: inbound?.media_url?.trim() || null,
        source: inbound?.source?.trim() || 'customer',
      }),
    );

    // A customer reply proves preceding outbound messages in this conversation were read.
    await this.messageRepository
      .createQueryBuilder()
      .update(BotMessage)
      .set({ delivery_status: 'read' })
      .where('conversation_id = :conversationId', { conversationId })
      .andWhere("direction::text = 'outbound'")
      .andWhere("delivery_status IS DISTINCT FROM 'read'")
      .execute();
    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', {
      conversation_id: conversationId,
      inbound: true,
      message_saved: true,
    });
  }

  async persistOutboundBotReply(
    companyId: number,
    conversationId: number,
    reply: string,
    options?: { source?: string },
  ): Promise<void> {
    const content = reply.trim();
    if (!content || conversationId <= 0) {
      return;
    }

    const recent = await this.messageRepository.findOne({
      where: {
        conversation_id: conversationId,
        direction: 'outbound',
        content,
      },
      order: { id: 'DESC' },
    });
    if (recent?.created_at) {
      const ageMs = Date.now() - new Date(recent.created_at).getTime();
      if (ageMs >= 0 && ageMs < 120_000) {
        return;
      }
    }

    await this.messageRepository.save(
      this.messageRepository.create({
        conversation_id: conversationId,
        direction: 'outbound',
        message_type: 'text',
        platform: 'whatsapp',
        content,
        source: options?.source?.trim() || 'bot',
      }),
    );

    await this.conversationRepository.update(conversationId, {
      last_message_at: new Date(),
    });

    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', {
      conversation_id: conversationId,
      inbound: false,
    });
  }

  async persistOutboundProductImages(
    companyId: number,
    conversationId: number,
    urls: string[],
  ): Promise<void> {
    if (conversationId <= 0 || !urls.length) {
      return;
    }

    for (const rawUrl of urls) {
      const mediaUrl = rawUrl.trim();
      if (!mediaUrl) {
        continue;
      }

      const recent = await this.messageRepository.findOne({
        where: {
          conversation_id: conversationId,
          direction: 'outbound',
          media_url: mediaUrl,
        },
        order: { id: 'DESC' },
      });
      if (recent?.created_at) {
        const ageMs = Date.now() - new Date(recent.created_at).getTime();
        if (ageMs >= 0 && ageMs < 120_000) {
          continue;
        }
      }

      await this.messageRepository.save(
        this.messageRepository.create({
          conversation_id: conversationId,
          direction: 'outbound',
          message_type: 'image',
          platform: 'whatsapp',
          content: '[image]',
          media_url: mediaUrl,
          source: 'meta_bot',
        }),
      );
    }

    await this.conversationRepository.update(conversationId, {
      last_message_at: new Date(),
    });

    this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', {
      conversation_id: conversationId,
      inbound: false,
    });
  }
}
