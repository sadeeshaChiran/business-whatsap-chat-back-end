import { InvoiceDoc, renderInvoicePdf } from './invoice-pdf';
import { PAYMENT_IS_BANK_SQL } from '../sales-bot/payment-kind';
import { metaSendError } from '../common/meta-error';
import type { WhatsappTextOptions } from '../integrations/whatsapp/interfaces/whatsapp-service.interface';
import { isTestPhone, testSendResult } from '../common/test-phone';
import { BotBooking } from '../sales-bot/entities/bot-booking.entity';
import { PlanService } from '../platform/plan.service';
import { MetaSocialSenderService, socialPlatformOf } from '../integrations/meta/meta-social-sender.service';
import { TiktokHook } from '../common/tiktok-hook';
import { TelegramHook } from '../common/telegram-hook';
import { AppChatHook } from '../common/app-chat-hook';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { existsSync, readFileSync } from 'fs';
import { In, Repository } from 'typeorm';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { Company } from '../company/entities/company.entity';
import { CreateBotTrainingDto } from './dto/create-bot-training.dto';
import { UpdateBotTrainingDto } from './dto/update-bot-training.dto';
import { BotUsersQueryDto } from './dto/bot-users-query.dto';
import { CreateContactDto } from './dto/create-contact.dto';
import { UpdateContactDto } from './dto/update-contact.dto';
import { ToggleBotUserDto } from './dto/toggle-bot-user.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { UpdateStatusTemplateDto } from './dto/update-status-template.dto';
import { CreateBotOrderDto } from './dto/create-bot-order.dto';
import { BotChannelUser } from './entities/bot-channel-user.entity';
import { BotConversation } from './entities/bot-conversation.entity';
import { BotConversationLabel } from './entities/bot-conversation-label.entity';
import { BotCustomerLabel } from './entities/bot-customer-label.entity';
import { BotCustomerNote } from './entities/bot-customer-note.entity';
import { BotMessage } from './entities/bot-message.entity';
import { BotMessageTemplate, type BotTemplateButton } from './entities/bot-message-template.entity';
import { SaveMessageTemplateDto, SendMessageTemplateDto } from './dto/save-message-template.dto';
import { BotOrderStatusHistory } from './entities/bot-order-status-history.entity';
import { BotOrderStatusTemplate } from './entities/bot-order-status-template.entity';
import { BotOrder, type BotOrderStatus } from './entities/bot-order.entity';
import { BotOrderItem } from './entities/bot-order-item.entity';
import { BotTrainingData } from './entities/bot-training-data.entity';
import { SupabaseCustomer } from '../supabase/entities/supabase-customer.entity';
import { WhatsappChannel } from '../whatsapp/entities/whatsapp-channel.entity';
import { MetaPageConnection } from '../meta/entities/meta-page-connection.entity';
import { EvolutionService } from '../integrations/evolution/evolution.service';
import {
  isBrowserDisplayableImageUrl,
  isWhatsAppHostedMediaUrl,
  resolvePhoneFromChatList,
  resolveRelatedChatJids,
  type EvolutionInboxMessage,
} from '../integrations/evolution/evolution-inbox.util';
import { User } from '../users/entities/user.entity';
import { PusherService } from '../common/pusher.service';
import { AgentRoutingService } from '../agent-routing/agent-routing.service';
import { WhatsappService } from '../integrations/whatsapp/whatsapp.service';
import { SendLocationDto } from './dto/send-location.dto';
import { SendContactDto } from './dto/send-contact.dto';
import {
  chatMediaCompanyId,
  isChatMediaKey,
  publicChatMediaUrl,
  readChatMedia,
  saveChatMedia,
} from './chat-media.store';
import { readDocumentText, splitIntoPieces } from './document-knowledge';
import { Inject, Optional } from '@nestjs/common';
import { SendSafetyService } from './send-safety';
import { ActivityLogService } from '../activity-log/activity-log';
import { StockService } from '../reports/stock';
import { fillOrderNo, orderNo } from './order-number';
import { cleanTrainingFiles, saveTrainingFile } from './training-files';

type CompanyContactChannelUser = {
  id: number;
  platform: string;
  external_user_id: string;
  display_name: string;
  language: string;
  bot_enabled: boolean;
  manual_mode: boolean;
  bot_off_forever?: boolean;
  last_seen_at: Date | string | null;
  /** the company's WhatsApp number this customer writes to (several numbers) */
  whatsapp_channel_id?: number | null;
};

type CompanyContactRow = {
  customer: {
    id: number;
    customer_phone: string;
    assigned_instance: string | null;
    first_seen_at: Date | string;
    last_seen_at: Date | string;
  };
  channelUser: CompanyContactChannelUser | null;
  conversation: {
    id: number;
    status: string;
    lead_stage?: string;
    lead_details?: Record<string, unknown> | null;
    assigned_agent_id?: number | null;
    last_message_at: Date | string | null;
  } | null;
  evolution_remote_jid: string | null;
  last_message_preview: string | null;
  unread_count?: number;
  last_message_direction?: 'inbound' | 'outbound' | null;
  last_message_delivery_status?: 'sent' | 'delivered' | 'read' | 'failed' | null;
  labels?: Array<{ id: number; name: string; color_code: string }>;
  /** where the chat came from: an ad / shared post, a short link or QR, a broadcast (null = the customer wrote by themselves) */
  origin?: ChatOrigin | null;
  /** the customer has notes (Customer notes) */
  has_notes?: boolean;
  /** orders of this customer that are not cancelled */
  orders?: number;
  /** the bot sent an order summary and no order came after it (the customer did not confirm) */
  summary_not_ordered?: boolean;
};
export type ChatOrigin = { source: 'ad' | 'post' | 'link' | 'broadcast'; label: string; at: Date | string | null };

/** Evolution chat list cache (per instance, 15 s) – shared by all requests of this process. */
const evolutionChatsCache = new Map<string, { chats: Awaited<ReturnType<EvolutionService['findChats']>>; expiresAt: number }>();

/** "Came from an ad / post / link / broadcast" for the chat list chip. */
export function chatOrigin(row: { campaign_source?: string | null; ad_source_id?: string | null; ad_source_type?: string | null; ad_headline?: string | null;
  ad_referred_at?: Date | string | null; campaign_at?: Date | string | null; link_name?: string | null; campaign_name?: string | null }): ChatOrigin | null {
  if (row.ad_source_id) {
    const post = row.ad_source_type === 'post';
    const card = row.ad_source_type === 'card'; // replied to the ad / post card (Meta sent no ad id)
    return { source: post ? 'post' : 'ad', label: String(row.ad_headline || row.campaign_name || (post ? 'Shared post' : card ? 'Your ad / post' : 'Facebook / Instagram ad')).slice(0, 80), at: row.ad_referred_at ?? null };
  }
  if (row.campaign_source === 'link') return { source: 'link', label: String(row.link_name || row.campaign_name || 'Short link / QR').slice(0, 80), at: row.campaign_at ?? null };
  if (row.campaign_source === 'broadcast') return { source: 'broadcast', label: String(row.campaign_name || 'Broadcast reply').slice(0, 80), at: row.campaign_at ?? null };
  return null;
}

/** Follow-up state of a chat (interested customer who went quiet) for the inbox. */
export function followUpView(conversation: BotConversation) {
  return {
    followup_status: conversation.followup_status ?? null,
    followup_interest: conversation.followup_interest ?? null,
    followup_note: conversation.followup_note ?? null,
    followup_due_at: conversation.followup_due_at ?? null,
    followup_count: Number(conversation.followup_count ?? 0),
    followup_last_at: conversation.followup_last_at ?? null,
  };
}

/**
 * Chat search: the text for ILIKE ("%nim%"), and for numbers the digits without a leading 0 / 94
 * so "077 123 4567", "0771234567" and "94771234567" find the same chat.
 */
/** Orders page query (all optional; `page` switches the answer to { items, total, page, size, counts }). */
export type NoteListQuery = { page?: string; size?: string; q?: string; status?: string; author?: string; agent?: string; from?: string; to?: string };
export type OrderListQuery = { page?: string; size?: string; q?: string; status?: string; agent?: string; from?: string; to?: string; by?: string; made_by?: string; payment?: string };

export function chatSearch(search?: string | null): { text: string; digits: string | null } | null {
  const term = String(search ?? '').trim().slice(0, 60);
  if (term.length < 2) return null;
  const like = (value: string) => `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const raw = term.replace(/\D/g, '');
  const digits = raw.length >= 6 && raw.length >= term.replace(/[\s+()-]/g, '').length ? raw.replace(/^(94|0)/, '') : '';
  return { text: like(term), digits: digits.length >= 6 ? `%${digits}%` : null };
}

@Injectable()
export class BotAdminService {

  /** Who changed / deleted orders (owner + supervisors read it in Team → Activity log). */
  @Optional() @Inject(ActivityLogService) private readonly activity?: ActivityLogService;
  /** Stock counting: status changes (cancel / un-cancel) and deleted orders put stock back (optional). */
  @Optional() @Inject(StockService) private readonly stock?: StockService;

  constructor(
    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,
    @InjectRepository(SupabaseCustomer)
    private readonly customerRepository: Repository<SupabaseCustomer>,
    @InjectRepository(BotChannelUser)
    private readonly channelUserRepository: Repository<BotChannelUser>,
    @InjectRepository(BotConversation)
    private readonly conversationRepository: Repository<BotConversation>,
    @InjectRepository(BotConversationLabel)
    private readonly conversationLabelRepository: Repository<BotConversationLabel>,
    @InjectRepository(BotCustomerLabel)
    private readonly customerLabelRepository: Repository<BotCustomerLabel>,
    @InjectRepository(BotCustomerNote)
    private readonly customerNoteRepository: Repository<BotCustomerNote>,
    @InjectRepository(BotMessage)
    private readonly messageRepository: Repository<BotMessage>,
    @InjectRepository(BotMessageTemplate)
    private readonly messageTemplateRepository: Repository<BotMessageTemplate>,
    @InjectRepository(BotTrainingData)
    private readonly trainingRepository: Repository<BotTrainingData>,
    @InjectRepository(BotOrder)
    private readonly orderRepository: Repository<BotOrder>,
    @InjectRepository(BotOrderItem)
    private readonly orderItemRepository: Repository<BotOrderItem>,
    @InjectRepository(BotOrderStatusHistory)
    private readonly orderStatusHistoryRepository: Repository<BotOrderStatusHistory>,
    @InjectRepository(BotOrderStatusTemplate)
    private readonly orderStatusTemplateRepository: Repository<BotOrderStatusTemplate>,
    @InjectRepository(WhatsappChannel)
    private readonly whatsappChannelRepository: Repository<WhatsappChannel>,
    @InjectRepository(MetaPageConnection)
    private readonly metaPageConnectionRepository: Repository<MetaPageConnection>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly evolutionService: EvolutionService,
    private readonly pusherService: PusherService,
    private readonly agentRoutingService: AgentRoutingService,
    private readonly whatsappService: WhatsappService,
    private readonly socialSender: MetaSocialSenderService,
    private readonly planService: PlanService,
    @Optional() private readonly sendSafety?: SendSafetyService,
  ) {}

  /**
   * Ban safety before the team sends from the inbox (see send-safety.ts): 24-hour window on Meta WhatsApp numbers,
   * the same text pasted to many chats, risky words (asks to confirm). Not for the bot, broadcasts or templates.
   */
  private async assertSafeToSend(companyId: number, conversationId: number, platform: string | null | undefined, phone: string | null,
    text: string | null, confirmRisk = false) {
    if (!this.sendSafety || process.env.SEND_SAFETY === 'off') return;
    if (phone && isTestPhone(phone)) return;
    const isWhatsapp = !platform || String(platform).toLowerCase() === 'whatsapp';
    const channel = isWhatsapp ? await this.resolveCompanyWhatsappChannel(companyId, phone ?? undefined) : null;
    await this.sendSafety.assertSafe({ companyId, conversationId, text, whatsappCloud: isWhatsapp && this.isMetaWhatsappChannel(channel), confirmRisk });
  }

  private getEvolutionConfig() {
    // User may paste Evolution Manager URL (ends with /manager). API base is root.
    const rawBase =
      (process.env.EVOLUTION_API_BASE ?? process.env.EVOLUTION_BASE_URL ?? '').trim();
    // Some deployments proxy Evolution API under `/manager` (same origin as Manager UI).
    const base = rawBase.replace(/\/+$/, '');
    const secureKey =
      (process.env.EVOLUTION_API_KEY ?? process.env.EVOLUTION_SECURE_KEY ?? '').trim();
    return { base, secureKey, enabled: Boolean(base && secureKey) };
  }

  /**
   * The WhatsApp number to use. With a customer phone: the number that customer wrote to (several numbers per
   * company); otherwise / as fallback the main number. One number per company works exactly as before.
   */
  private async resolveCompanyWhatsappChannel(companyId: number, customerPhone?: string | null) {
    const channels = await this.whatsappChannelRepository.find({
      where: { company_id: companyId },
      order: { id: 'DESC' },
    });
    if (!channels.length) {
      return null;
    }
    const digits = String(customerPhone ?? '').replace(/\D/g, '');
    if (digits && channels.length > 1) {
      const [row] = (await this.whatsappChannelRepository.query(
        `SELECT whatsapp_channel_id AS id FROM bot_channel_user WHERE company_id = $1 AND platform = 'whatsapp' AND external_user_id = $2 LIMIT 1`,
        [companyId, digits]).catch(() => [])) as Array<{ id: number | null }>;
      const used = row?.id ? channels.find((channel) => Number(channel.id) === Number(row.id)) : undefined;
      if (used) return used;
    }
    const primary = channels.length > 1 ? channels.find((channel) => channel.is_primary) : undefined;
    if (primary) return primary;
    return (
      channels.find(
        (channel) =>
          channel.provider_type === 'meta' &&
          channel.meta_access_token?.trim() &&
          channel.meta_phone_number_id?.trim(),
      ) ??
      channels.find((channel) => channel.evaluation_whatsapp_key?.trim()) ??
      channels[0]
    );
  }

  /** The number an inbound message arrived on (null for older messages / one-number companies). */
  private async whatsappChannelOfMessage(companyId: number, messageId: number): Promise<WhatsappChannel | null> {
    const [row] = (await this.whatsappChannelRepository.query(
      `SELECT whatsapp_channel_id AS id FROM bot_message WHERE id = $1 AND whatsapp_channel_id IS NOT NULL`, [messageId]).catch(() => [])) as Array<{ id: number }>;
    if (!row?.id) return null;
    return this.whatsappChannelRepository.findOne({ where: { id: Number(row.id), company_id: companyId } });
  }

  private isMetaWhatsappChannel(channel: WhatsappChannel | null | undefined): boolean {
    return (channel?.provider_type ?? 'evolution') === 'meta';
  }

  private looksLikeMetaPhoneNumberId(value: string | null | undefined): boolean {
    const trimmed = String(value ?? '').trim();
    return trimmed.length >= 10 && /^\d+$/.test(trimmed);
  }

  private resolveEvolutionInstanceName(
    channel: WhatsappChannel | null | undefined,
  ): string {
    if (!channel || this.isMetaWhatsappChannel(channel)) {
      return '';
    }
    const alias = channel.evolution_instance_name?.trim();
    if (alias) {
      return alias;
    }
    const instance = channel.instance_name?.trim() ?? '';
    if (instance && !this.looksLikeMetaPhoneNumberId(instance)) {
      return instance;
    }
    return '';
  }

  private throwWhatsappSendError(error: unknown): never {
    console.error('WhatsApp service error details:', error);
    if (error instanceof BadRequestException) {
      throw error;
    }
    const message =
      error instanceof Error ? error.message : 'Failed to send WhatsApp message.';
    throw new BadRequestException(message);
  }

  private async assertWhatsappSendReady(channel: WhatsappChannel | null) {
    if (!channel) {
      throw new BadRequestException('WhatsApp is not configured for this company.');
    }

    if (this.isMetaWhatsappChannel(channel)) {
      if (
        !channel.meta_phone_number_id?.trim() ||
        !channel.meta_access_token?.trim()
      ) {
        throw new BadRequestException(
          'Meta WhatsApp credentials are not configured for this company.',
        );
      }
      return;
    }

    const evolution = this.getEvolutionConfig();
    const instance = channel.instance_name?.trim();
    const apikey = (channel.evaluation_whatsapp_key ?? evolution.secureKey)?.trim();
    if (!instance || !apikey) {
      throw new BadRequestException(
        'WhatsApp instance is not configured for this company.',
      );
    }
    if (!evolution.enabled && !channel.evolution_api_base?.trim()) {
      throw new BadRequestException(
        'Evolution API is not configured for sending WhatsApp messages.',
      );
    }
  }

  private async sendCompanyWhatsappText(
    companyId: number,
    phone: string,
    text: string,
    options: WhatsappTextOptions = {},
  ): Promise<string | null> {
    if (isTestPhone(phone)) return testSendResult().messageId; // Customer simulator chat: never sent to WhatsApp
    const channel = await this.resolveCompanyWhatsappChannel(companyId, phone);
    await this.assertWhatsappSendReady(channel);
    try {
      const result = await this.whatsappService.sendText(companyId, phone, text, options);
      return result.messageId;
    } catch (error) {
      this.throwWhatsappSendError(error);
    }
  }

  private async sendCompanyWhatsappMedia(
    companyId: number,
    phone: string,
    media: {
      buffer: Buffer;
      mimetype: string;
      fileName: string;
      caption?: string;
      mediaType: 'image' | 'document' | 'audio' | 'video';
    },
  ): Promise<string | null> {
    const channel = await this.resolveCompanyWhatsappChannel(companyId, phone);
    await this.assertWhatsappSendReady(channel);
    try {
      const result = await this.whatsappService.sendMedia(companyId, phone, media);
      return result.messageId;
    } catch (error) {
      this.throwWhatsappSendError(error);
    }
  }

  private resolveOutboundMediaType(
    mimetype: string,
  ): 'image' | 'document' | 'audio' | 'video' {
    const mime = (mimetype || '').toLowerCase();
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'audio';
    return 'document';
  }

  private readonly defaultStatusTemplates: Record<BotOrderStatus, string> = {
    Pending: 'Your order  is pending.',
    Waiting: 'Your order  is waiting – we will update you soon.',
    Confirmed: 'Your order  has been confirmed by {agentName}.',
    Processing: 'Your order  is being processed.',
    Shipped: 'Your order  has been shipped.',
    Delivered: 'Your order  has been delivered.',
    Cancelled: 'Your order  has been cancelled.',
  };

  async getStats(user: AuthenticatedUser) {
    await this.assertManagerAccess(user);
    const company_id = user.company_id;

    const [totalUsers, activeBots, totalConversations, totalOrders, pendingOrders] =
      await Promise.all([
      this.channelUserRepository.count({ where: { company_id } }),
      this.channelUserRepository.count({ where: { company_id, bot_enabled: true } }),
      this.conversationRepository
        .createQueryBuilder('conversation')
        .leftJoin('conversation.channelUser', 'channelUser')
        .where('channelUser.company_id = :company_id', { company_id })
        .getCount(),
      this.orderRepository.count({ where: { company_id } }),
      this.orderRepository.count({ where: { company_id, status: 'Pending' } }),
    ]);

    return {
      totalUsers,
      activeBots,
      totalConversations,
      totalOrders,
      pendingOrders,
    };
  }

  private async getCompanyForUser(user: AuthenticatedUser): Promise<Company | null> {
    return this.companyRepository.findOne({ where: { id: user.company_id } });
  }

  private async assertCompanyAccess(user: AuthenticatedUser) {
    // JwtAuthGuard already loaded the account and its workspace
    if (user.role && Number(user.company_id) > 0) return;
    const company = await this.getCompanyForUser(user);

    if (!company) {
      throw new ForbiddenException('Company not found for the current user.');
    }
  }

  /** Labels and related data are always scoped to the logged-in user's company. */
  private requireUserCompanyId(user: AuthenticatedUser): number {
    const companyId = Number(user.company_id);
    if (!Number.isFinite(companyId) || companyId <= 0) {
      throw new ForbiddenException('Company not found.');
    }
    return companyId;
  }

  private async assertAdminAccess(user: AuthenticatedUser) {
    if (user.role) {
      // a supervisor works like the admin
      if (user.role !== 'admin' && user.role !== 'supervisor') throw new ForbiddenException('Only the company admin can do this.');
      return;
    }
    const company = await this.getCompanyForUser(user);
    if (!company || Number(company.admin_user_id) !== Number(user.id)) {
      throw new ForbiddenException('Only the company admin can manage bot settings.');
    }
  }

  /** Owner or supervisor (team lead) – works with the whole team's chats, orders and customers. */
  private managesAll(user: AuthenticatedUser, company: { admin_user_id?: number | string | null } | null) {
    return user.role === 'supervisor' || user.role === 'admin' || (company != null && Number(company.admin_user_id) === Number(user.id));
  }

  private async assertManagerAccess(user: AuthenticatedUser) {
    if (user.role === 'supervisor') return;
    return this.assertAdminAccess(user);
  }

  /**
   * The order, if this person may change it: the owner and supervisors every order of the company,
   * agents only their own (taken by them, or of a customer they hold now).
   */
  private async findOrderForActor(user: AuthenticatedUser, orderId: number, relations: string[] = []) {
    const companyId = this.requireUserCompanyId(user);
    const order = await this.orderRepository.findOne({ where: { id: orderId, company_id: companyId }, relations });
    if (!order) throw new NotFoundException('Order not found.');
    const company = await this.getCompanyForUser(user);
    if (this.managesAll(user, company)) return order;
    const mine = Number((order as { agent_id?: number | null }).agent_id) === Number(user.id)
      || (await this.agentClientIds(companyId, Number(user.id))).includes(Number(order.bot_channel_user_id));
    if (!mine) throw new ForbiddenException('You can only change your own orders.');
    return order;
  }

  /** Admin OR agent assigned to a conversation in their company can access it */
  private async assertConversationAccess(
    user: AuthenticatedUser,
    conversationId: number,
  ) {
    let isAdmin = user.role === 'admin' || user.role === 'supervisor';
    if (!user.role) {
      const company = await this.getCompanyForUser(user);
      if (!company) throw new ForbiddenException('Company not found.');
      isAdmin = this.managesAll(user, company);
    }
    const conv = isAdmin
      ? await this.findConversationForCompany(conversationId, user.company_id)
      : await this.findConversationForCompany(
          conversationId,
          user.company_id,
          { assignedAgentId: user.id },
        );

    if (!conv) {
      if (isAdmin) {
        throw new NotFoundException('Conversation not found.');
      }
      throw new ForbiddenException('You do not have access to this conversation.');
    }
  }

  private findConversationForCompany(
    conversationId: number,
    companyId: number,
    options?: { assignedAgentId?: number },
  ) {
    const qb = this.conversationRepository
      .createQueryBuilder('c')
      .innerJoinAndSelect('c.channelUser', 'channelUser')
      .where('c.id = :conversationId', { conversationId })
      .andWhere('CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId: Number(companyId),
      });

    if (options?.assignedAgentId != null) {
      qb.andWhere('CAST(c.assigned_agent_id AS BIGINT) = CAST(:agentId AS BIGINT)', {
        agentId: Number(options.assignedAgentId),
      });
    }

    return qb.getOne();
  }

  private findAssignedConversationForAgent(
    conversationId: number,
    agentId: number,
    companyId: number,
  ) {
    return this.findConversationForCompany(conversationId, companyId, {
      assignedAgentId: agentId,
    });
  }

  /** Toggle the logged-in user's own is_agent_active status (online/offline for agents) */
  async toggleOwnStatus(user: AuthenticatedUser) {
    const u = await this.userRepository.findOne({ where: { id: user.id } });
    if (!u) throw new NotFoundException('User not found.');
    u.is_agent_active = !u.is_agent_active;
    const saved = await this.userRepository.save(u);

    let autoAssigned = 0;
    if (saved.is_agent_active) {
      autoAssigned = await this.agentRoutingService.assignOpenQueueForCompany(
        Number(user.company_id),
      );
      if (autoAssigned > 0) {
        this.pusherService.trigger(
          `company-${user.company_id}`,
          'conversation_updated',
          { auto_assigned: autoAssigned },
        );
      }
    } else {
      await this.agentRoutingService.releasePendingChatsWhenNoOnlineAgents(
        Number(user.company_id),
      );
    }

    this.pusherService.trigger(
      `company-${user.company_id}`,
      'agent_status_changed',
      { agent_id: saved.id, is_agent_active: saved.is_agent_active },
    );
    return {
      id: saved.id,
      is_agent_active: saved.is_agent_active,
      auto_assigned: autoAssigned,
    };
  }

  /** Agent accepts a pending conversation (status: pending → active) */
  async acceptConversation(user: AuthenticatedUser, conversationId: number) {
    const conv = await this.findAssignedConversationForAgent(
      conversationId,
      user.id,
      user.company_id,
    );
    if (!conv) throw new NotFoundException('Conversation not found or not assigned to you.');
    if (conv.status !== 'pending') {
      throw new BadRequestException('Conversation is not in pending state.');
    }
    conv.status = 'active';
    conv.timeout_at = null;
    conv.agent_last_read_at = new Date();
    conv.accepted_at = new Date();
    const saved = await this.conversationRepository.save(conv);

    const channelUser = conv.channelUser;
    const phone = channelUser?.external_user_id ?? '';
    if (phone) {
      await this.agentRoutingService.recordStickyAgent(
        user.company_id,
        phone,
        user.id,
      );
    }

    if (channelUser) {
      channelUser.manual_mode = false;
      channelUser.last_seen_at = new Date();
      await this.channelUserRepository.save(channelUser);
    }

    // No message is sent to the customer and the sales bot keeps helping (the agent can switch it off for this chat).
    // Orders / bookings the bot took before anyone accepted (e.g. at night) now count for this agent.
    if (channelUser) await this.attributeToAgent(user.company_id, channelUser.id, user.id, conv.created_at);

    this.pusherService.trigger(
      `company-${user.company_id}`,
      'conversation_updated',
      { conversation_id: saved.id, status: saved.status, agent_id: user.id },
    );
    return { id: saved.id, status: saved.status };
  }

  /**
   * Orders and bookings of this customer that no agent got yet (made by the bot while the chat waited, from the
   * start of this chat or the last 3 days) count for the agent who accepted the chat.
   */
  async attributeToAgent(companyId: number, channelUserId: number, agentId: number, since: Date | null | undefined) {
    const from = new Date(Math.min(since ? new Date(since).getTime() : Date.now(), Date.now() - 3 * 86_400_000));
    await this.orderRepository.query(
      `UPDATE bot_order SET agent_id = $3 WHERE CAST(company_id AS BIGINT) = $1 AND bot_channel_user_id = $2 AND agent_id IS NULL
         AND created_at::timestamptz >= $4`, [companyId, channelUserId, agentId, from]);
    await this.orderRepository.query(
      `UPDATE bot_booking SET agent_id = $3 WHERE company_id = $1 AND bot_channel_user_id = $2 AND agent_id IS NULL
         AND created_at >= $4`, [companyId, channelUserId, agentId, from]);
  }

  /** Agent rejects a pending conversation and routes it to the next available agent */
  async rejectConversation(user: AuthenticatedUser, conversationId: number) {
    const conv = await this.findAssignedConversationForAgent(
      conversationId,
      user.id,
      user.company_id,
    );
    if (!conv) {
      throw new NotFoundException('Conversation not found or not assigned to you.');
    }
    if (conv.status !== 'pending' && conv.status !== 'active') {
      throw new BadRequestException('Only your waiting or accepted chats can be handed back.');
    }
    if (conv.status === 'active') {
      // hand an accepted chat back: it goes to another online agent (or the queue)
      await this.conversationRepository.update(conv.id, { status: 'pending' });
    }

    const phone = conv.channelUser?.external_user_id ?? '';
    const result = await this.agentRoutingService.routeInboundConversation(
      user.company_id,
      conversationId,
      phone,
      user.id,
    );

    return {
      id: conversationId,
      status: result.agentId ? 'pending' : 'open',
      assigned_agent_id: result.agentId,
      assignment_mode: result.assignmentMode,
      message: result.agentId
        ? 'Conversation reassigned to the next available agent.'
        : 'No other agents are online. Conversation returned to the open queue.',
    };
  }

  async updateLeadStage(
    user: AuthenticatedUser,
    conversationId: number,
    leadStage: 'new' | 'contacted' | 'qualified' | 'proposal' | 'won' | 'lost',
  ) {
    // the owner, a supervisor, or the agent who has this customer
    const conversation = await this.findConversationForCompany(conversationId, user.company_id);
    if (!conversation) throw new NotFoundException('Conversation not found.');
    const company = await this.getCompanyForUser(user);
    if (!this.managesAll(user, company) && Number(conversation.assigned_agent_id) !== Number(user.id)) {
      throw new ForbiddenException('Only the owner, a supervisor or the agent of this customer can change the stage.');
    }
    const before = conversation.lead_stage;
    conversation.lead_stage = leadStage;
    conversation.lead_stage_manual = true;
    const saved = await this.conversationRepository.save(conversation);
    if (before !== saved.lead_stage) {
      await this.activity?.log(user, { action: 'lead_stage', entity: 'conversation', entity_id: saved.id,
        summary: `Pipeline stage ${before || 'new'} → ${saved.lead_stage}`, details: { from: before, to: saved.lead_stage } });
    }
    return { id: saved.id, lead_stage: saved.lead_stage, lead_stage_manual: true };
  }
  /* ── System messages: OTP / verification codes and other service senders (admins only, never agents, no AI) ── */

  async listSystemMessages(user: AuthenticatedUser) {
    await this.assertManagerAccess(user);
    const rows: Array<Record<string, any>> = await this.messageRepository.query(`
      SELECT cu.id AS channel_user_id, cu.external_user_id AS phone, cu.display_name,
             c.id AS conversation_id, last.content AS last_text, last.created_at AS last_at,
             (SELECT COUNT(*)::int FROM bot_message m2 JOIN bot_conversation c2 ON c2.id = m2.conversation_id WHERE c2.bot_channel_user_id = cu.id) AS messages
        FROM bot_channel_user cu
        JOIN LATERAL (SELECT id FROM bot_conversation WHERE bot_channel_user_id = cu.id ORDER BY id DESC LIMIT 1) c ON TRUE
        LEFT JOIN LATERAL (SELECT content, created_at FROM bot_message WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) last ON TRUE
       WHERE cu.company_id = $1 AND cu.system_kind = 'system'
       ORDER BY last.created_at DESC NULLS LAST LIMIT 200`, [Number(user.company_id)]);
    return rows.map((r) => ({ ...r, channel_user_id: Number(r.channel_user_id), conversation_id: Number(r.conversation_id), messages: Number(r.messages) }));
  }

  async systemMessages(user: AuthenticatedUser, channelUserId: number) {
    await this.assertManagerAccess(user);
    const owner = await this.channelUserRepository.findOne({ where: { id: channelUserId, company_id: Number(user.company_id) } });
    if (!owner || owner.system_kind !== 'system') throw new NotFoundException('Not found.');
    const rows: Array<Record<string, any>> = await this.messageRepository.query(`
      SELECT m.id, m.direction, m.content, m.message_type, m.media_url, m.created_at
        FROM bot_message m JOIN bot_conversation c ON c.id = m.conversation_id
       WHERE c.bot_channel_user_id = $1 ORDER BY m.id DESC LIMIT 200`, [channelUserId]);
    return { phone: owner.external_user_id, display_name: owner.display_name, messages: rows.reverse() };
  }

  /** Inbox ⋯ "Move to system messages" (true) / System messages "Not a system message" (false). */
  async setConversationSystem(user: AuthenticatedUser, conversationId: number, system: boolean) {
    await this.assertManagerAccess(user);
    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId }, relations: ['channelUser'] });
    if (!conversation?.channelUser || Number(conversation.channelUser.company_id) !== Number(user.company_id)) throw new NotFoundException('Conversation not found.');
    await this.channelUserRepository.update(conversation.channelUser.id, { system_kind: system ? 'system' : 'normal' });
    if (system) {
      // off every agent's list, and the AI stays quiet
      await this.conversationRepository.query(
        `UPDATE bot_conversation SET assigned_agent_id = NULL, status = CASE WHEN LOWER(status) = 'closed' THEN status ELSE 'open' END WHERE bot_channel_user_id = $1`,
        [conversation.channelUser.id]);
    }
    return { conversation_id: conversationId, system };
  }

  async getUnassignedConversations(user: AuthenticatedUser) {
    await this.assertManagerAccess(user);
    return this.agentRoutingService.getUnassignedConversations(user.company_id);
  }

  async manualAssignConversation(
    user: AuthenticatedUser,
    conversationId: number,
    agentId: number,
  ) {
    await this.assertManagerAccess(user);
    await this.agentRoutingService.manualAssignConversation(
      user.company_id,
      conversationId,
      agentId,
    );
    return {
      id: conversationId,
      status: 'pending',
      assigned_agent_id: agentId,
      assignment_mode: 'manual',
    };
  }

  private normalizePhoneKey(phone: string): string {
    return phone.replace(/\D/g, '');
  }

  private phoneKeysEquivalent(left: string, right: string): boolean {
    const a = this.normalizePhoneKey(left);
    const b = this.normalizePhoneKey(right);
    if (!a || !b) {
      return false;
    }
    if (a === b) {
      return true;
    }
    const stripLeadingZeros = (value: string) => value.replace(/^0+/, '') || value;
    const sa = stripLeadingZeros(a);
    const sb = stripLeadingZeros(b);
    if (sa === sb) {
      return true;
    }
    return false;
  }

  private hashEvolutionMessageId(id: string): number {
    let hash = 0;
    for (let index = 0; index < id.length; index += 1) {
      hash = (hash * 31 + id.charCodeAt(index)) % 900_000_000;
    }
    return Math.abs(hash);
  }

  private mapEvolutionMessagesToBotMessages(
    messages: Array<{
      id?: string;
      direction: 'inbound' | 'outbound';
      message_type: 'text' | 'image' | 'voice' | 'system';
      content: string;
      media_url?: string | null;
      created_at: string;
    }>,
  ) {
    return messages.map((message, index) =>
      this.hydrateThreadMessage({
        id: message.id
          ? 1_000_000_000 + this.hashEvolutionMessageId(message.id)
          : 1_000_000_000 + index,
        direction: message.direction,
        message_type: message.message_type,
        platform: 'whatsapp',
        content: message.content,
        media_url: message.media_url ?? null,
        transcript: null,
        created_at: message.created_at,
      }),
    );
  }

  private contactPhoneFromRow(row: CompanyContactRow): string {
    return (
      this.normalizePhoneKey(row.customer.customer_phone) ||
      this.normalizePhoneKey(String(row.channelUser?.external_user_id ?? '')) ||
      this.normalizePhoneKey(String(row.evolution_remote_jid ?? '').split('@')[0] ?? '')
    );
  }

  private rowMatchesPhone(row: CompanyContactRow, phone: string): boolean {
    if (!phone) {
      return false;
    }
    if (this.phoneKeysEquivalent(row.customer.customer_phone, phone)) {
      return true;
    }
    if (
      row.channelUser &&
      this.phoneKeysEquivalent(row.channelUser.external_user_id, phone)
    ) {
      return true;
    }
    if (row.evolution_remote_jid) {
      const jidPhone = this.normalizePhoneKey(row.evolution_remote_jid.split('@')[0] ?? '');
      if (jidPhone && this.phoneKeysEquivalent(jidPhone, phone)) {
        return true;
      }
    }
    return false;
  }

  private static readonly THREAD_IMAGE_URL_RE = /https?:\/\/[^\s<>"']+/gi;
  private static readonly PICTURE_LINK_RE = /\.(?:jpe?g|png|webp|gif|bmp|heic|avif)(?:[?#]|$)|\/public\/product-images\/|placehold\.co|\/(?:chat-)?media\//i;

  private isDisplayableImageUrl(value: string | null | undefined): boolean {
    return isBrowserDisplayableImageUrl(String(value ?? '').trim());
  }

  /** Images AND voice notes from Evolution get their media inlined (the inbox can't fetch Evolution ids). */
  private needsEvolutionImageEnrichment(message: EvolutionInboxMessage): boolean {
    if (message.message_type !== 'image' && message.message_type !== 'voice') {
      return false;
    }
    const mediaUrl = String(message.media_url ?? '').trim();
    if (!mediaUrl) {
      return true;
    }
    if (mediaUrl.startsWith('data:')) {
      return false;
    }
    return isWhatsAppHostedMediaUrl(mediaUrl) || !/^https?:\/\//.test(mediaUrl) || message.message_type === 'voice';
  }

  private hydrateThreadMessage<
    T extends {
      id?: number;
      direction: string;
      message_type: string;
      content: string;
      media_url?: string | null;
    },
  >(message: T): T {
    let mediaUrl = String(message.media_url ?? '').trim();
    if (!this.isDisplayableImageUrl(mediaUrl)) {
      const matches = String(message.content ?? '').match(
        BotAdminService.THREAD_IMAGE_URL_RE,
      );
      // only a link to a picture file becomes a photo – a web page link ("Catalog: https://shop.lk") stays text
      const fromContent = matches?.find((url) => this.isDisplayableImageUrl(url) && BotAdminService.PICTURE_LINK_RE.test(url))?.trim();
      if (fromContent) {
        mediaUrl = fromContent;
      }
    }
    if (!mediaUrl) {
      return message;
    }
    if (message.message_type !== 'image' && this.isDisplayableImageUrl(mediaUrl)) {
      return { ...message, media_url: mediaUrl, message_type: 'image' };
    }
    if (!message.media_url) {
      return { ...message, media_url: mediaUrl };
    }
    return message;
  }

  private messageMergeKey(message: {
    id?: number;
    direction: string;
    message_type?: string;
    content: string;
    media_url?: string | null;
    created_at: string | Date;
  }): string {
    const mediaUrl = String(message.media_url ?? '').trim();
    const messageType = String(message.message_type ?? 'text');
    if (messageType === 'image' || mediaUrl) {
      const id = Number(message.id);
      if (Number.isFinite(id) && id > 0) {
        return `img:${id}`;
      }
      const timestamp = new Date(message.created_at).getTime();
      const bucket = Number.isFinite(timestamp) ? Math.floor(timestamp / 30000) : 0;
      return `img:${message.direction}|${mediaUrl || message.content.trim().toLowerCase()}|${bucket}`;
    }

    const timestamp = new Date(message.created_at).getTime();
    const bucket = Number.isFinite(timestamp) ? Math.floor(timestamp / 30000) : 0;
    return `${message.direction}|${message.content.trim().toLowerCase()}|${bucket}`;
  }

  private serializeBotMessage(message: BotMessage) {
    return this.hydrateThreadMessage({
      id: message.id,
      direction: message.direction,
      message_type: message.message_type,
      platform: message.platform,
      content: message.content,
      media_url: message.media_url,
      transcript: message.transcript,
      created_at: message.created_at,
      // ticks (sent / delivered / read) and the quoted message
      delivery_status: message.delivery_status ?? null,
      reply_to_message_id: message.reply_to_message_id ?? null,
      reply_to_text: message.reply_to_text ?? null,
      // photo: which product it is (customer photo → the match, bot photo → the product it shows)
      media_note: message.media_note ?? null,
      feedback: message.feedback ?? null,
      // sales_bot / bot = an AI reply (the inbox shows "AI reply" and the 👍 / 👎 buttons)
      source: message.source ?? null,
    });
  }

  private toDataImageUrl(base64: string, mimetype: string): string {
    const trimmed = base64.trim();
    if (!trimmed) {
      return '';
    }
    if (trimmed.startsWith('data:')) {
      return trimmed;
    }
    const cleaned = trimmed.includes(',') ? trimmed.split(',').pop() ?? trimmed : trimmed;
    // "audio/ogg; codecs=opus" → "audio/ogg" (parameters break data URLs and our parser)
    const mime = (mimetype || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
    return `data:${mime};base64,${cleaned}`;
  }

  private static readonly META_MEDIA_PREFIX = 'meta-media:';

  private metaGraphVersion(): string {
    return (
      process.env.META_GRAPH_API_VERSION ??
      process.env.WHATSAPP_GRAPH_API_VERSION ??
      'v22.0'
    ).trim();
  }

  private extractMetaMediaId(message: {
    media_url?: string | null;
    content?: string | null;
  }): string {
    const mediaUrl = String(message.media_url ?? '').trim();
    if (mediaUrl.startsWith(BotAdminService.META_MEDIA_PREFIX)) {
      return mediaUrl.slice(BotAdminService.META_MEDIA_PREFIX.length).trim();
    }
    if (/^\d{10,}$/.test(mediaUrl)) {
      return mediaUrl;
    }
    const content = String(message.content ?? '').trim();
    const customerImageMatch = content.match(/\[customer image:\s*([^\]]+)\]/i);
    if (customerImageMatch?.[1]?.trim()) {
      return customerImageMatch[1].trim();
    }
    return '';
  }

  /** Only real images. Voice notes / documents / videos must keep their type and are loaded by the inbox on demand. */
  private needsMetaImageEnrichment(message: {
    message_type?: string;
    content?: string;
    media_url?: string | null;
  }): boolean {
    if (this.isDisplayableImageUrl(message.media_url) || isChatMediaKey(message.media_url)) {
      return false;
    }
    const messageType = String(message.message_type ?? '').toLowerCase();
    const content = String(message.content ?? '').trim();
    const looksLikeImage = messageType === 'image' || content === '[image]' || /\[customer image:/i.test(content);
    if (!looksLikeImage) {
      return false;
    }
    return Boolean(this.extractMetaMediaId(message)) || isWhatsAppHostedMediaUrl(String(message.media_url ?? '')) || messageType === 'image';
  }

  private async fetchMetaMediaAsDataUrl(
    mediaId: string,
    accessToken: string,
  ): Promise<string> {
    const id = mediaId.trim();
    const token = accessToken.trim();
    if (!id || !token) {
      return '';
    }

    try {
      const metaRes = await fetch(
        `https://graph.facebook.com/${this.metaGraphVersion()}/${id}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(12000),
        },
      );
      if (!metaRes.ok) {
        return '';
      }
      const metaJson = (await metaRes.json()) as { url?: string; mime_type?: string };
      const mediaUrl = String(metaJson.url ?? '').trim();
      if (!mediaUrl) {
        return '';
      }
      const binRes = await fetch(mediaUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!binRes.ok) {
        return '';
      }
      const mime =
        binRes.headers.get('content-type')?.trim() ||
        String(metaJson.mime_type ?? '').trim() ||
        'image/jpeg';
      const buffer = Buffer.from(await binRes.arrayBuffer());
      if (!buffer.length) {
        return '';
      }
      return this.toDataImageUrl(buffer.toString('base64'), mime);
    } catch {
      return '';
    }
  }

  private async fetchWhatsAppHostedMediaAsDataUrl(
    mediaUrl: string,
    accessToken: string,
  ): Promise<string> {
    const url = mediaUrl.trim();
    const token = accessToken.trim();
    if (!url || !token || !isWhatsAppHostedMediaUrl(url)) {
      return '';
    }
    try {
      const binRes = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!binRes.ok) {
        return '';
      }
      const mime = binRes.headers.get('content-type')?.trim() || 'image/jpeg';
      const buffer = Buffer.from(await binRes.arrayBuffer());
      if (!buffer.length) {
        return '';
      }
      return this.toDataImageUrl(buffer.toString('base64'), mime);
    } catch {
      return '';
    }
  }

  private async enrichMetaDbImageMessages<
    T extends {
      id?: number;
      message_type?: string;
      content?: string;
      media_url?: string | null;
    },
  >(messages: T[], channel: WhatsappChannel | null): Promise<T[]> {
    const token = channel?.meta_access_token?.trim() ?? '';
    if (!token) {
      return messages;
    }

    const enrichedByKey = new Map<string, string>();
    const targets = messages
      .filter((message) => this.needsMetaImageEnrichment(message))
      .slice(-24);

    for (const message of targets) {
      const mediaId = this.extractMetaMediaId(message);
      let dataUrl = '';
      if (mediaId) {
        dataUrl = await this.fetchMetaMediaAsDataUrl(mediaId, token);
      }
      if (!dataUrl) {
        dataUrl = await this.fetchWhatsAppHostedMediaAsDataUrl(
          String(message.media_url ?? ''),
          token,
        );
      }
      // only real images are inlined – never turn audio/documents into image rows
      if (!dataUrl || !dataUrl.startsWith('data:image/')) {
        continue;
      }
      const key =
        Number(message.id) > 0
          ? `id:${message.id}`
          : `${String(message.message_type ?? '')}|${String(message.media_url ?? '')}|${String(message.content ?? '').slice(0, 80)}`;
      enrichedByKey.set(key, dataUrl);
    }

    if (!enrichedByKey.size) {
      return messages;
    }

    return messages.map((message) => {
      const key =
        Number(message.id) > 0
          ? `id:${message.id}`
          : `${String(message.message_type ?? '')}|${String(message.media_url ?? '')}|${String(message.content ?? '').slice(0, 80)}`;
      const mediaUrl = enrichedByKey.get(key);
      if (!mediaUrl) {
        return message;
      }
      return {
        ...message,
        message_type: 'image',
        media_url: mediaUrl,
      };
    });
  }

  private async enrichEvolutionImageMessages(
    instance: string,
    apikey: string,
    messages: EvolutionInboxMessage[],
    phone = '',
  ): Promise<EvolutionInboxMessage[]> {
    const targets = messages.filter((message) => this.needsEvolutionImageEnrichment(message)).slice(-24);

    if (!targets.length) {
      return messages;
    }

    const enrichedById = new Map<string, string>();
    for (const message of targets) {
      const remoteJids = [message.remote_jid];
      const normalizedPhone = this.normalizePhoneKey(phone);
      if (message.remote_jid.endsWith('@lid') && normalizedPhone) {
        remoteJids.push(`${normalizedPhone}@s.whatsapp.net`);
      }

      let dataUrl = '';
      for (const remoteJid of remoteJids) {
        const media = await this.evolutionService.getBase64FromMediaMessage(
          instance,
          {
            messageId: message.id,
            remoteJid,
            fromMe: message.direction === 'outbound',
          },
          apikey,
        );
        if (!media?.base64) {
          continue;
        }
        dataUrl = this.toDataImageUrl(media.base64, media.mimetype);
        if (dataUrl) {
          break;
        }
      }
      if (dataUrl) {
        enrichedById.set(message.id, dataUrl);
      }
    }

    if (!enrichedById.size) {
      return messages;
    }

    return messages.map((message) => {
      const mediaUrl = enrichedById.get(message.id);
      if (!mediaUrl) {
        return message;
      }
      return { ...message, media_url: mediaUrl };
    });
  }

  private mergeConversationThreadMessages(
    dbMessages: BotMessage[],
    evolutionMessages: Array<{
      direction: 'inbound' | 'outbound';
      message_type: 'text' | 'image' | 'voice' | 'system';
      content: string;
      media_url?: string | null;
      created_at: string;
    }>,
  ) {
    const seen = new Set<string>();
    const merged = [
      ...dbMessages.map((message) => this.serializeBotMessage(message)),
      ...this.mapEvolutionMessagesToBotMessages(evolutionMessages),
    ].filter((message) => {
      const key = this.messageMergeKey(message);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });

    return merged
      .map((message) => this.hydrateThreadMessage(message))
      .sort(
        (left, right) =>
          new Date(left.created_at).getTime() - new Date(right.created_at).getTime(),
      );
  }

  private async findDbMessagesForPhone(companyId: number, phone: string) {
    const normalized = this.normalizePhoneKey(phone);
    if (!normalized) {
      return [];
    }

    const channelUsers = await this.channelUserRepository.find({
      where: { company_id: companyId },
      relations: ['conversations'],
    });
    const channelUser = channelUsers.find((item) =>
      this.phoneKeysEquivalent(item.external_user_id, normalized),
    );
    if (!channelUser?.conversations?.length) {
      return [];
    }

    const conversation = [...channelUser.conversations].sort((left, right) => {
      const leftTime = left.last_message_at
        ? new Date(left.last_message_at).getTime()
        : 0;
      const rightTime = right.last_message_at
        ? new Date(right.last_message_at).getTime()
        : 0;
      return rightTime - leftTime;
    })[0];

    if (!conversation) {
      return [];
    }

    return this.messageRepository.find({
      where: { conversation_id: conversation.id },
      order: { id: 'ASC' },
    });
  }

  private preferredEvolutionJid(
    requestedJid: string,
    relatedJids: string[],
    phone: string,
  ): string {
    const phoneJid = relatedJids.find(
      (item) => item.endsWith('@s.whatsapp.net') || item.endsWith('@c.us'),
    );
    if (phoneJid) {
      return phoneJid;
    }
    if (phone) {
      return `${phone}@s.whatsapp.net`;
    }
    return relatedJids[0] ?? requestedJid;
  }

  private async fetchEvolutionMessagesForJid(
    companyId: number,
    remoteJid: string,
    instance: string,
    apikey: string,
    page = 1,
    limit = 150,
  ) {
    const jid = remoteJid.trim();
    let chats: Awaited<ReturnType<EvolutionService['findChats']>> = [];

    try {
      chats = await this.evolutionService.findChats(instance, apikey);
    } catch (error) {
      console.error('Evolution findChats failed:', error);
    }

    const relatedJids = resolveRelatedChatJids(jid, chats);
    if (!relatedJids.length) {
      relatedJids.push(jid);
    }

    const allowedJids = new Set(relatedJids.map((value) => value.trim().toLowerCase()));
    const byId = new Map<string, EvolutionInboxMessage>();
    let hasMore = false;
    for (const relatedJid of relatedJids) {
      try {
        const batch = await this.evolutionService.findMessages(
          instance,
          relatedJid,
          apikey,
          limit,
          page,
        );
        const batchIds = new Set(batch.map((message) => message.id));
        for (const message of batch) {
          if (!allowedJids.has(message.remote_jid.trim().toLowerCase())) {
            continue;
          }
          if (!byId.has(message.id)) {
            byId.set(message.id, message);
          }
        }

        if (!hasMore && batch.length >= limit) {
          const nextBatch = await this.evolutionService.findMessages(
            instance,
            relatedJid,
            apikey,
            limit,
            page + 1,
          );
          hasMore = nextBatch.some(
            (message) =>
              allowedJids.has(message.remote_jid.trim().toLowerCase()) &&
              !batchIds.has(message.id),
          );
        }
      } catch (error) {
        console.error(`Evolution findMessages failed for ${relatedJid}:`, error);
      }
    }

    let messages = Array.from(byId.values()).sort(
      (left, right) =>
        new Date(left.created_at).getTime() - new Date(right.created_at).getTime(),
    );
    const phone = resolvePhoneFromChatList(jid, chats);
    messages = await this.enrichEvolutionImageMessages(instance, apikey, messages, phone);

    return {
      remoteJid: this.preferredEvolutionJid(jid, relatedJids, phone),
      phone,
      messages,
      hasMore,
      page,
      limit,
    };
  }

  private async loadEvolutionMessagesForPhone(companyId: number, phone: string) {
    const normalized = this.normalizePhoneKey(phone);
    if (!normalized) {
      return [];
    }

    const channel = await this.resolveCompanyWhatsappChannel(companyId);
    const instance = this.resolveEvolutionInstanceName(channel);
    const apikey = (channel?.evaluation_whatsapp_key ?? this.getEvolutionConfig().secureKey)?.trim();
    if (!instance || !apikey) {
      return [];
    }

    const { messages } = await this.fetchEvolutionMessagesForJid(
      companyId,
      `${normalized}@s.whatsapp.net`,
      instance,
      apikey,
    );
    return this.mapEvolutionMessagesToBotMessages(messages);
  }

  private dedupeConversationRows(rows: CompanyContactRow[]): CompanyContactRow[] {
    const merged: CompanyContactRow[] = [];

    for (const row of rows) {
      const phone = this.contactPhoneFromRow(row);
      if (!phone) {
        merged.push(row);
        continue;
      }

      const existingIndex = merged.findIndex((item) =>
        item.channelUser?.platform === row.channelUser?.platform && this.rowMatchesPhone(item, phone),
      );

      if (existingIndex < 0) {
        merged.push(row);
        continue;
      }

      const existing = merged[existingIndex];
      const existingTime = existing.conversation?.last_message_at
        ? new Date(existing.conversation.last_message_at).getTime()
        : 0;
      const rowTime = row.conversation?.last_message_at
        ? new Date(row.conversation.last_message_at).getTime()
        : 0;
      const latest = rowTime >= existingTime ? row : existing;
      const other = latest === row ? existing : row;
      const conversationId =
        (existing.conversation?.id ?? 0) > 0
          ? existing.conversation!.id
          : (row.conversation?.id ?? 0) > 0
            ? row.conversation!.id
            : 0;

      merged[existingIndex] = {
        ...latest,
        customer:
          latest.customer.id > 0
            ? latest.customer
            : other.customer.id > 0
              ? other.customer
              : latest.customer,
        channelUser: latest.channelUser?.id
          ? latest.channelUser
          : other.channelUser ?? latest.channelUser,
        conversation:
          conversationId > 0
            ? {
                id: conversationId,
                status: latest.conversation?.status ?? other.conversation?.status ?? 'open',
                last_message_at:
                  latest.conversation?.last_message_at ??
                  other.conversation?.last_message_at ??
                  null,
              }
            : latest.conversation ?? other.conversation,
        evolution_remote_jid:
          latest.evolution_remote_jid ?? other.evolution_remote_jid ?? null,
        last_message_preview:
          latest.last_message_preview || other.last_message_preview || null,
      };
    }

    return merged.sort((left, right) => {
      const leftTime = left.conversation?.last_message_at
        ? new Date(left.conversation.last_message_at).getTime()
        : 0;
      const rightTime = right.conversation?.last_message_at
        ? new Date(right.conversation.last_message_at).getTime()
        : 0;
      return rightTime - leftTime;
    });
  }

  async getUsers(user: AuthenticatedUser, query: BotUsersQueryDto) {
    await this.assertManagerAccess(user);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const offset = (page - 1) * limit;

    const rows = await this.buildCompanyContactRows(user.company_id);
    const mapped = rows
      .map((row) => this.mapContactRowToBotUser(row))
      .sort((left, right) => {
        const leftTime = left.last_seen_at ? new Date(left.last_seen_at).getTime() : 0;
        const rightTime = right.last_seen_at ? new Date(right.last_seen_at).getTime() : 0;
        return rightTime - leftTime;
      });

    return {
      items: mapped.slice(offset, offset + limit),
      pagination: {
        page,
        limit,
        total: mapped.length,
      },
    };
  }

  async createContact(user: AuthenticatedUser, payload: CreateContactDto) {
    await this.assertManagerAccess(user);
    const phone = this.normalizePhoneKey(payload.phone);
    const displayName = payload.display_name.trim();
    if (!phone || !displayName) throw new BadRequestException('Name and phone are required.');
    const existing = await this.channelUserRepository.find({
      where: { company_id: user.company_id, platform: 'whatsapp' },
    });
    if (this.findChannelUserForPhone(existing, phone)) {
      throw new BadRequestException('This WhatsApp contact already exists.');
    }
    const contact = await this.channelUserRepository.save(this.channelUserRepository.create({
      company_id: user.company_id,
      platform: 'whatsapp',
      external_user_id: phone,
      display_name: displayName,
      bot_enabled: false,
      manual_mode: false,
    }));
    return { id: contact.id, display_name: contact.display_name, external_user_id: contact.external_user_id };
  }

  async updateContact(user: AuthenticatedUser, id: number, payload: UpdateContactDto) {
    // the admin, or the agent whose customer this is (agents may fix their customer's name)
    const company = await this.getCompanyForUser(user);
    if (!company) throw new ForbiddenException('Company not found.');
    if (!this.managesAll(user, company) && !(await this.agentClientIds(Number(company.id), Number(user.id))).includes(Number(id))) {
      throw new ForbiddenException('You can only edit your own customers.');
    }
    const contact = await this.channelUserRepository.findOne({ where: { id, company_id: user.company_id } });
    if (!contact) throw new NotFoundException('Contact not found.');
    const displayName = payload.display_name.trim();
    if (!displayName) throw new BadRequestException('Name is required.');
    contact.display_name = displayName;
    await this.channelUserRepository.save(contact);
    return { id: contact.id, display_name: contact.display_name };
  }

  async deleteContact(user: AuthenticatedUser, id: number) {
    await this.assertManagerAccess(user);
    const contact = await this.channelUserRepository.findOne({ where: { id, company_id: user.company_id } });
    if (!contact) throw new NotFoundException('Contact not found.');
    const hasConversation = await this.conversationRepository.exist({ where: { bot_channel_user_id: id } });
    if (hasConversation) throw new BadRequestException('This contact has chat history and cannot be deleted.');
    const [hasOrder, hasNote] = await Promise.all([
      this.orderRepository.exist({ where: { bot_channel_user_id: id, company_id: user.company_id } }),
      this.customerNoteRepository.exist({ where: { bot_channel_user_id: id, company_id: user.company_id } }),
    ]);
    if (hasOrder || hasNote) throw new BadRequestException('This contact has orders or notes and cannot be deleted.');
    const hasCustomer = contact.platform === 'whatsapp' && await this.customerRepository.exist({
      where: { company_id: user.company_id, customer_phone: contact.external_user_id },
    });
    if (hasCustomer) throw new BadRequestException('This contact is linked to a customer record and cannot be deleted.');
    await this.channelUserRepository.remove(contact);
    return { id, removed: true };
  }
  private findChannelUserForPhone(
    channelUsers: BotChannelUser[],
    phone: string,
  ): BotChannelUser | undefined {
    return channelUsers.find((item) =>
      this.phoneKeysEquivalent(item.external_user_id, phone),
    );
  }

  private mapContactRowToBotUser(row: CompanyContactRow) {
    const channelUser = row.channelUser;
    const conversationId = row.conversation?.id ?? 0;
    return {
      id: channelUser?.id ?? 0,
      customer_id: row.customer.id,
      platform: channelUser?.platform ?? 'whatsapp',
      external_user_id: channelUser?.external_user_id ?? row.customer.customer_phone,
      display_name:
        channelUser?.display_name?.trim() ||
        row.customer.customer_phone,
      language: channelUser?.language ?? 'English',
      bot_enabled: channelUser?.bot_enabled ?? true,
      manual_mode: channelUser?.manual_mode ?? false,
      bot_off_forever: channelUser?.bot_off_forever === true,
      last_seen_at:
        channelUser?.last_seen_at ??
        row.customer.last_seen_at ??
        null,
      latest_conversation_id: conversationId > 0 ? conversationId : null,
      evolution_remote_jid: row.evolution_remote_jid ?? null,
    };
  }

  private async ensureChannelUserForContact(
    companyId: number,
    phone: string,
    displayName?: string,
  ): Promise<BotChannelUser> {
    const normalizedPhone = this.normalizePhoneKey(phone);
    if (!normalizedPhone) {
      throw new BadRequestException('A valid phone number is required.');
    }

    const companyScoped = await this.channelUserRepository.findOne({
      where: {
        company_id: companyId,
        platform: 'whatsapp',
        external_user_id: normalizedPhone,
      },
    });
    if (companyScoped) {
      if (displayName?.trim() && !companyScoped.display_name?.trim()) {
        companyScoped.display_name = displayName.trim();
      }
      companyScoped.last_seen_at = companyScoped.last_seen_at ?? new Date();
      return this.channelUserRepository.save(companyScoped);
    }

    const companyUsers = await this.channelUserRepository.find({
      where: { company_id: companyId, platform: 'whatsapp' },
    });
    const matched = this.findChannelUserForPhone(companyUsers, normalizedPhone);
    if (matched) {
      return matched;
    }

    return this.channelUserRepository.save(
      this.channelUserRepository.create({
        company_id: companyId,
        platform: 'whatsapp',
        external_user_id: normalizedPhone,
        display_name: displayName?.trim() || normalizedPhone,
        bot_enabled: false,
        manual_mode: false,
        last_seen_at: new Date(),
      }),
    );
  }

  async toggleUser(
    user: AuthenticatedUser,
    id: number,
    payload: ToggleBotUserDto,
  ) {
    const company = await this.getCompanyForUser(user);
    if (!company) {
      throw new ForbiddenException('Company not found.');
    }

    const isAdmin = this.managesAll(user, company);
    let channelUser: BotChannelUser | null = null;

    if (id > 0) {
      channelUser = await this.channelUserRepository.findOne({
        where: { id, company_id: user.company_id },
      });
    }

    // Only admins may create/ensure a channel user from an external id.
    if (!channelUser && isAdmin && payload.external_user_id?.trim()) {
      channelUser = await this.ensureChannelUserForContact(
        user.company_id,
        payload.external_user_id,
      );
    }

    if (!channelUser) {
      throw new NotFoundException('Bot user not found.');
    }

    // Agents may only toggle bot for clients already assigned to them.
    if (!isAdmin) {
      const assigned = await this.conversationRepository
        .createQueryBuilder('c')
        .innerJoin('c.channelUser', 'channelUser')
        .where('c.bot_channel_user_id = :channelUserId', {
          channelUserId: channelUser.id,
        })
        .andWhere(
          'CAST(c.assigned_agent_id AS BIGINT) = CAST(:agentId AS BIGINT)',
          { agentId: Number(user.id) },
        )
        .andWhere(
          'CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)',
          { companyId: Number(user.company_id) },
        )
        .andWhere('LOWER(c.status) IN (:...statuses)', {
          statuses: ['pending', 'active'],
        })
        .getOne();

      if (!assigned) {
        throw new ForbiddenException(
          'You can only turn the client bot on/off for conversations assigned to you.',
        );
      }
    }

    // Off for good: works without a package / with the bot off for the company (it only stops the bot).
    if (payload.forever === true) {
      channelUser.bot_enabled = false;
      channelUser.manual_mode = true;
      channelUser.bot_off_forever = true;
      channelUser.bot_off_forever_at = new Date();
      channelUser.bot_off_forever_by = Number(user.id) || null;
      const off = await this.channelUserRepository.save(channelUser);
      await this.conversationRepository.query(
        `UPDATE bot_conversation SET followup_status = 'off', followup_due_at = NULL WHERE bot_channel_user_id = $1 AND COALESCE(followup_status, '') <> 'off'`, [off.id]);
      this.pusherService.trigger(`company-${user.company_id}`, 'conversation_updated', { channel_user_id: off.id, bot_enabled: false, bot_off_forever: true });
      return { id: off.id, bot_enabled: false, manual_mode: true, bot_off_forever: true };
    }
    if (payload.forever === false && payload.manual_mode === undefined) {
      // only lift "for good": the bot stays off (normal off) until someone switches it on
      channelUser.bot_off_forever = false;
      channelUser.bot_off_forever_at = null;
      channelUser.bot_off_forever_by = null;
      const lifted = await this.channelUserRepository.save(channelUser);
      this.pusherService.trigger(`company-${user.company_id}`, 'conversation_updated', { channel_user_id: lifted.id, bot_enabled: lifted.bot_enabled, bot_off_forever: false });
      return { id: lifted.id, bot_enabled: lifted.bot_enabled, manual_mode: lifted.manual_mode, bot_off_forever: false };
    }

    if (!(await this.planService.planAllowsBot(company.plan))) {
      throw new ForbiddenException('AI replies need an active package.');
    }
    if (!company.bot_enabled) {
      throw new ForbiddenException('Enable AI Bot Globally in Settings before enabling it for this chat.');
    }
    const nextBotEnabled = payload.manual_mode === undefined
      ? !channelUser.bot_enabled
      : !payload.manual_mode;
    channelUser.bot_enabled = nextBotEnabled;
    channelUser.manual_mode = !nextBotEnabled;
    // a person switching the bot ON again also ends "off for good"
    if (nextBotEnabled) {
      channelUser.bot_off_forever = false;
      channelUser.bot_off_forever_at = null;
      channelUser.bot_off_forever_by = null;
    }

    const saved = await this.channelUserRepository.save(channelUser);
    if (saved.bot_enabled) {
      // bot is back on: the sales bot's "needs a person" reason no longer applies
      await this.conversationRepository
        .createQueryBuilder()
        .update(BotConversation)
        .set({ queue_reason: null, queue_note: null })
        .where('bot_channel_user_id = :id', { id: saved.id })
        .andWhere('queue_reason IS NOT NULL')
        .execute();
    }
    return {
      id: saved.id,
      bot_enabled: saved.bot_enabled,
      manual_mode: saved.manual_mode,
      bot_off_forever: saved.bot_off_forever === true,
    };
  }

  async getConversations(user: AuthenticatedUser, requestedPage?: number, requestedLimit?: number, search?: string) {
    await this.assertManagerAccess(user);
    if (requestedPage != null || requestedLimit != null || search) {
      return this.buildCompanyConversationRows(user.company_id, requestedPage, requestedLimit, undefined, search);
    }
    return this.buildCompanyContactRows(user.company_id);
  }

  /** Returns conversations assigned to this agent only (pending + active), regardless of online status. */
  async getAgentConversations(user: AuthenticatedUser) {
    const agentId = Number(user.id);
    const companyId = Number(user.company_id);
    if (!Number.isFinite(companyId) || companyId <= 0) {
      throw new ForbiddenException('Company not found.');
    }

    const dbUser = await this.userRepository.findOne({ where: { id: agentId } });
    if (!dbUser || Number(dbUser.company_id) !== companyId) {
      throw new ForbiddenException('Agent company mismatch.');
    }

    const all = await this.conversationRepository
      .createQueryBuilder('c')
      .innerJoinAndSelect('c.channelUser', 'channelUser')
      .where('CAST(c.assigned_agent_id AS BIGINT) = CAST(:agentId AS BIGINT)', { agentId })
      .andWhere('CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .andWhere('LOWER(c.status) IN (:...statuses)', {
        statuses: ['pending', 'active'],
      })
      .orderBy(
        `CASE WHEN LOWER(c.status) = 'active' THEN 0 WHEN LOWER(c.status) = 'pending' THEN 1 ELSE 2 END`,
        'ASC',
      )
      .addOrderBy('c.last_message_at', 'DESC', 'NULLS LAST')
      .addOrderBy('c.id', 'DESC')
      .getMany();

    const conversationIds = all.map((conv) => conv.id);
    const previewByConversation = new Map<number, { content: string; direction: string; created_at: Date }>();
    const unreadByConversation = new Map<number, number>();

    if (conversationIds.length > 0) {
      // one row per conversation (latest message) + unread inbound counts – two queries for the whole list
      const [latestMessages, unreadRows] = await Promise.all([
        this.messageRepository.query(
          `SELECT DISTINCT ON (m.conversation_id) m.conversation_id, m.content, m.direction::text AS direction, m.created_at
             FROM bot_message m
            WHERE m.conversation_id = ANY($1::int[])
            ORDER BY m.conversation_id, m.id DESC`,
          [conversationIds],
        ) as Promise<Array<{ conversation_id: number; content: string; direction: string; created_at: Date }>>,
        this.messageRepository.query(
          `SELECT m.conversation_id, COUNT(*)::int AS unread
             FROM bot_message m
             JOIN bot_conversation c ON c.id = m.conversation_id
            WHERE m.conversation_id = ANY($1::int[])
              AND m.direction::text = 'inbound'
              AND m.created_at > COALESCE(c.agent_last_read_at, c.assigned_at - INTERVAL '1 millisecond', 'epoch'::timestamptz)
            GROUP BY m.conversation_id`,
          [conversationIds],
        ) as Promise<Array<{ conversation_id: number; unread: number }>>,
      ]);
      for (const message of latestMessages) {
        previewByConversation.set(Number(message.conversation_id), {
          content: message.content,
          direction: message.direction,
          created_at: message.created_at,
        });
      }
      for (const row of unreadRows) unreadByConversation.set(Number(row.conversation_id), Number(row.unread) || 0);
    }

    const rows = all.map((conv) => {
      const preview = previewByConversation.get(conv.id);
      return {
        id: conv.id,
        status: conv.status,
        assigned_agent_id: conv.assigned_agent_id,
        assigned_at: conv.assigned_at,
        last_message_at: conv.last_message_at,
        unread_count: unreadByConversation.get(conv.id) ?? 0,
        last_message_preview: preview?.content?.trim() || null,
        last_message_direction: preview?.direction ?? null,
        channelUser: conv.channelUser
          ? {
              id: conv.channelUser.id,
              display_name: conv.channelUser.display_name,
              external_user_id: conv.channelUser.external_user_id,
              platform: conv.channelUser.platform,
              bot_enabled: conv.channelUser.bot_enabled,
              manual_mode: conv.channelUser.manual_mode,
              bot_off_forever: conv.channelUser.bot_off_forever === true,
            }
          : null,
        conversation: {
          id: conv.id,
          status: conv.status,
          last_message_at: conv.last_message_at,
        },
      };
    });

    return rows.sort((left, right) => {
      const leftActive = String(left.status).toLowerCase() === 'active' ? 0 : 1;
      const rightActive = String(right.status).toLowerCase() === 'active' ? 0 : 1;
      if (leftActive !== rightActive) {
        return leftActive - rightActive;
      }
      const unreadDiff = (right.unread_count ?? 0) - (left.unread_count ?? 0);
      if (unreadDiff !== 0) {
        return unreadDiff;
      }
      const leftTime = new Date(left.last_message_at ?? 0).getTime();
      const rightTime = new Date(right.last_message_at ?? 0).getTime();
      return rightTime - leftTime;
    });
  }

  private async countUnreadInboundMessages(
    conversation: BotConversation,
  ): Promise<number> {
    const qb = this.messageRepository
      .createQueryBuilder('m')
      .where('m.conversation_id = :conversationId', {
        conversationId: conversation.id,
      })
      .andWhere("m.direction::text = 'inbound'");

    if (conversation.agent_last_read_at) {
      qb.andWhere('m.created_at > :since', {
        since: conversation.agent_last_read_at,
      });
    } else if (conversation.assigned_at) {
      qb.andWhere('m.created_at >= :since', {
        since: conversation.assigned_at,
      });
    }

    return qb.getCount();
  }

  /**
   * The agent's inbox: the same rows as the admin inbox, only the agent's own chats (waiting to accept, accepted and
   * finished). Unread = customer messages the AGENT has not read (the admin reading the chat does not change it).
   */
  async getAgentInbox(user: AuthenticatedUser, requestedPage?: number, requestedLimit?: number, search?: string) {
    const companyId = this.requireUserCompanyId(user);
    const company = await this.getCompanyForUser(user);
    if (!company || Number(company.id) !== companyId) throw new ForbiddenException('Company not found.');
    if (this.managesAll(user, company)) return this.buildCompanyConversationRows(companyId, requestedPage, requestedLimit, undefined, search);
    return this.buildCompanyConversationRows(companyId, requestedPage, requestedLimit, Number(user.id), search);
  }

  private async buildCompanyConversationRows(
    companyId: number,
    requestedPage?: number,
    requestedLimit?: number,
    agentId?: number,
    search?: string,
  ): Promise<CompanyContactRow[]> {
    const find = chatSearch(search);
    const page = Number.isInteger(requestedPage) && Number(requestedPage) > 0 ? Number(requestedPage) : 1;
    const limit = Number.isInteger(requestedLimit) && Number(requestedLimit) > 0 ? Math.min(Number(requestedLimit), 100) : 60;
    const offset = (page - 1) * limit;

    const conversations = await this.conversationRepository
      .createQueryBuilder('conversation')
      .innerJoinAndSelect('conversation.channelUser', 'channelUser')
      .where('CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', { companyId })
      .andWhere("COALESCE(channelUser.system_kind, '') <> 'system'") // OTP / service senders: Inbox → System messages
      .andWhere(agentId ? 'CAST(conversation.assigned_agent_id AS BIGINT) = CAST(:agentId AS BIGINT)' : '1=1', { agentId })
      // search every chat of the shop (not only the loaded page): name, number, or the name / number on its orders
      // the alias is quoted: inside the sub-query TypeORM does not rewrite it (unquoted = "missing FROM-clause entry")
      .andWhere(find ? `("channelUser"."display_name" ILIKE :findText OR "channelUser"."external_user_id" ILIKE :findText
          ${find.digits ? 'OR "channelUser"."external_user_id" LIKE :findDigits' : ''}
          OR EXISTS (SELECT 1 FROM bot_order o WHERE o.bot_channel_user_id = "channelUser"."id"
                      AND (o.customer_name ILIKE :findText ${find.digits ? "OR regexp_replace(COALESCE(o.customer_phone, ''), '[^0-9]', '', 'g') LIKE :findDigits" : ''})))` : '1=1',
        find ? { findText: find.text, findDigits: find.digits } : {})
      .orderBy('conversation.last_message_at', 'DESC', 'NULLS LAST')
      .addOrderBy('conversation.id', 'DESC')
      // many-to-one join: plain OFFSET/LIMIT is safe and avoids TypeORM's extra DISTINCT query
      .offset(offset)
      .limit(limit)
      .getMany();

    const conversationIds = conversations.map((conversation) => Number(conversation.id));
    const previewByConversation = new Map<number, { content: string; direction: 'inbound' | 'outbound'; delivery_status: 'sent' | 'delivered' | 'read' | 'failed' | null }>();
    const unreadByConversation = new Map<number, number>();
    const labelsByConversation = new Map<number, Array<{ id: number; name: string; color_code: string }>>();
    const originByConversation = new Map<number, ChatOrigin | null>();
    const fromComment = new Set<number>();
    const extraByConversation = new Map<number, { has_notes: boolean; orders: number; summary_not_ordered: boolean }>();

    if (conversationIds.length > 0) {
      // Only the newest message per conversation (was: every message of every conversation).
      const latest: Array<{ conversation_id: number; content: string | null; direction: 'inbound' | 'outbound'; delivery_status: 'sent' | 'delivered' | 'read' | 'failed' | null }> =
        await this.messageRepository.query(
          `SELECT DISTINCT ON (conversation_id) conversation_id, content, direction::text AS direction, delivery_status
             FROM bot_message
            WHERE conversation_id = ANY($1)
            ORDER BY conversation_id, id DESC`,
          [conversationIds],
        );
      for (const row of latest) {
        previewByConversation.set(Number(row.conversation_id), {
          content: String(row.content ?? '').trim(),
          direction: row.direction,
          delivery_status: row.delivery_status ?? null,
        });
      }

      // Unread = customer messages after the later of: last time the team opened the chat,
      // or the last reply sent to the customer (by an agent, admin or the bot).
      const unread: Array<{ conversation_id: number; unread: number }> = agentId
        // agent: every customer message since the agent last opened the chat (bot replies do not count as read)
        ? await this.messageRepository.query(
          `SELECT m.conversation_id, COUNT(*)::int AS unread
             FROM bot_message m JOIN bot_conversation c ON c.id = m.conversation_id
            WHERE m.conversation_id = ANY($1) AND m.direction::text = 'inbound'
              AND m.created_at::timestamptz > COALESCE(c.agent_last_read_at, c.assigned_at::timestamptz - INTERVAL '1 millisecond', 'epoch'::timestamptz)
            GROUP BY m.conversation_id`,
          [conversationIds])
        : await this.messageRepository.query(
        // last reply per chat computed once (was a sub-query per message: ~5x faster)
        `WITH last_out AS (
           SELECT o.conversation_id, MAX(o.created_at) AS at
             FROM bot_message o
            WHERE o.conversation_id = ANY($1) AND o.direction::text = 'outbound'
            GROUP BY o.conversation_id
         )
         SELECT m.conversation_id, COUNT(*)::int AS unread
           FROM bot_message m
           JOIN bot_conversation c ON c.id = m.conversation_id
           LEFT JOIN last_out lo ON lo.conversation_id = m.conversation_id
          WHERE m.conversation_id = ANY($1)
            AND m.direction::text = 'inbound'
            AND m.created_at > GREATEST(
                  COALESCE(c.agent_last_read_at::timestamp, 'epoch'::timestamp),
                  COALESCE(c.admin_last_read_at::timestamp, 'epoch'::timestamp),
                  COALESCE(lo.at, 'epoch'::timestamp))
          GROUP BY m.conversation_id`,
        [conversationIds],
      );
      for (const row of unread) {
        unreadByConversation.set(Number(row.conversation_id), Number(row.unread) || 0);
      }

      const originRows: Array<{ id: number; campaign_source: string | null; ad_source_id: string | null; ad_source_type: string | null; ad_headline: string | null;
        ad_referred_at: Date | null; campaign_at: Date | null; link_name: string | null; campaign_name: string | null }> = await this.messageRepository.query(`
        SELECT c.id, c.campaign_source, c.ad_source_id, c.ad_source_type, c.ad_headline, c.ad_referred_at, c.campaign_at,
               (SELECT l.name FROM marketing_link l WHERE l.id = c.link_id) AS link_name,
               (SELECT mc.name FROM marketing_campaign mc WHERE mc.id = c.campaign_id) AS campaign_name
          FROM bot_conversation c WHERE c.id = ANY($1) AND (c.ad_source_id IS NOT NULL OR c.campaign_source IS NOT NULL)`, [conversationIds]).catch(() => []);
      for (const row of originRows) originByConversation.set(Number(row.id), chatOrigin(row));

      // chats that started from a comment on a post (our private reply card / Meta's "responding to a user comment" line)
      const commentRows: Array<{ conversation_id: number }> = await this.messageRepository.query(`
        SELECT DISTINCT m.conversation_id FROM bot_message m
         WHERE m.conversation_id = ANY($1)
           AND (m.content LIKE '%💬 Reply to their comment%' OR m.content ILIKE '%responding to a user comment%'
                OR m.source IN ('social-private-reply', 'social-comment-card'))`, [conversationIds]).catch(() => []);
      for (const row of commentRows) fromComment.add(Number(row.conversation_id));

      // inbox filters: customers with notes, customers who ordered, order summary sent but no order after it
      const extraRows: Array<{ id: number; has_notes: boolean; orders: number; summary_not_ordered: boolean }> = await this.messageRepository.query(`
        SELECT c.id,
               EXISTS (SELECT 1 FROM bot_customer_note n
                        WHERE n.bot_channel_user_id = c.bot_channel_user_id AND CAST(n.company_id AS BIGINT) = $2::bigint) AS has_notes,
               (SELECT COUNT(*)::int FROM bot_order o
                 WHERE o.bot_channel_user_id = c.bot_channel_user_id AND CAST(o.company_id AS BIGINT) = $2::bigint
                   AND o.status::text <> 'Cancelled') AS orders,
               COALESCE((SELECT NOT EXISTS (SELECT 1 FROM bot_order o
                                             WHERE o.bot_channel_user_id = c.bot_channel_user_id AND CAST(o.company_id AS BIGINT) = $2::bigint
                                               AND o.status::text <> 'Cancelled'
                                               -- order time is a plain timestamp: one day of slack so a time-zone gap never hides a real order
                                               AND o.created_at >= (MAX(e.created_at) AT TIME ZONE 'UTC') - interval '1 day')
                           FROM product_demand_event e
                          WHERE e.conversation_id = c.id AND e.event = 'cart' AND NOT e.is_test
                         HAVING COUNT(*) > 0), FALSE) AS summary_not_ordered
          FROM bot_conversation c WHERE c.id = ANY($1)`, [conversationIds, companyId]).catch(() => []);
      for (const row of extraRows) {
        extraByConversation.set(Number(row.id), { has_notes: row.has_notes === true, orders: Number(row.orders) || 0, summary_not_ordered: row.summary_not_ordered === true });
      }

      // Tags on each chat – used by the tag filter and the chips in the chat list.
      const labelRows = await this.conversationLabelRepository
        .createQueryBuilder('cl')
        .innerJoin(BotCustomerLabel, 'l', 'l.id = cl.label_id')
        .where('cl.conversation_id IN (:...conversationIds)', { conversationIds })
        .andWhere('CAST(l.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', { companyId })
        .select([
          'cl.conversation_id AS conversation_id',
          'l.id AS id',
          'l.name AS name',
          'l.color_code AS color_code',
        ])
        .orderBy('l.name', 'ASC')
        .getRawMany<{ conversation_id: string | number; id: string | number; name: string; color_code: string }>();
      for (const row of labelRows) {
        const key = Number(row.conversation_id);
        const list = labelsByConversation.get(key) ?? [];
        list.push({ id: Number(row.id), name: row.name, color_code: row.color_code });
        labelsByConversation.set(key, list);
      }
    }

    return conversations.map((conversation) => {
      const channelUser = conversation.channelUser;
      const seenAt = channelUser.last_seen_at ?? conversation.last_message_at ?? channelUser.created_at;
      const preview = previewByConversation.get(Number(conversation.id));
      return {
        customer: {
          id: 0,
          customer_phone: channelUser.external_user_id,
          assigned_instance: null,
          first_seen_at: channelUser.created_at,
          last_seen_at: seenAt,
        },
        channelUser: {
          id: channelUser.id,
          platform: channelUser.platform,
          external_user_id: channelUser.external_user_id,
          display_name: channelUser.display_name,
          language: channelUser.language,
          bot_enabled: channelUser.bot_enabled,
          manual_mode: channelUser.manual_mode,
          bot_off_forever: channelUser.bot_off_forever === true,
          last_seen_at: channelUser.last_seen_at,
          whatsapp_channel_id: channelUser.whatsapp_channel_id ?? null,
        },
        conversation: {
          id: conversation.id,
          status: conversation.status,
          lead_stage: conversation.lead_stage || 'new',
          lead_details: conversation.lead_details ?? null,
          ...followUpView(conversation),
          assigned_agent_id: conversation.assigned_agent_id,
          assigned_at: conversation.assigned_at,
          last_message_at: conversation.last_message_at,
        },
        evolution_remote_jid: null,
        last_message_preview: preview?.content || null,
        last_message_direction: preview?.direction ?? null,
        last_message_delivery_status: preview?.delivery_status ?? null,
        unread_count: unreadByConversation.get(Number(conversation.id)) ?? 0,
        labels: labelsByConversation.get(Number(conversation.id)) ?? [],
        origin: originByConversation.get(Number(conversation.id)) ?? null,
        from_comment: fromComment.has(Number(conversation.id)),
        has_notes: extraByConversation.get(Number(conversation.id))?.has_notes ?? false,
        orders: extraByConversation.get(Number(conversation.id))?.orders ?? 0,
        summary_not_ordered: extraByConversation.get(Number(conversation.id))?.summary_not_ordered ?? false,
      };
    });
  }

  /**
   * Where this chat came from, for the banner in the open chat: the ad / shared post the customer clicked (text, picture, link,
   * Meta ad + campaign name), every earlier ad click, or the short link / broadcast campaign.
   */
  async conversationOrigin(user: AuthenticatedUser, conversationId: number) {
    await this.assertConversationAccess(user, conversationId);
    const [row] = await this.messageRepository.query(`
      SELECT c.id, c.campaign_source, c.campaign_at, c.ad_source_id, c.ad_source_type, c.ad_headline, c.ad_body, c.ad_source_url, c.ad_media_url, c.ad_media_type,
             c.ad_platform, c.ad_referred_at, c.lead_stage,
             (SELECT l.name FROM marketing_link l WHERE l.id = c.link_id) AS link_name,
             mc.name AS campaign_name, mc.offer_text,
             ac.ad_name, ac.campaign_name AS meta_campaign_name, ac.campaign_id AS meta_campaign_id
        FROM bot_conversation c
        LEFT JOIN marketing_campaign mc ON mc.id = c.campaign_id
        LEFT JOIN marketing_ad_cache ac ON ac.ad_id = c.ad_source_id
       WHERE c.id = $1`, [conversationId]);
    if (!row) throw new NotFoundException('Conversation not found.');
    // every ad click of this customer (all their chats), newest first – each one is shown on the message it came with
    const clicks = await this.messageRepository.query(`
      SELECT k.id, k.ad_id, k.source_type, k.headline, k.body, k.url, k.media_url, k.media_type, k.platform, k.clicked_at, k.conversation_id,
             ac.ad_name, ac.campaign_name,
             COALESCE(
               (SELECT m.id FROM bot_message m WHERE m.conversation_id = k.conversation_id AND k.provider_message_id IS NOT NULL
                  AND (m.provider_message_id = k.provider_message_id OR m.provider_message_id LIKE k.provider_message_id || ':%') ORDER BY m.id LIMIT 1),
               (SELECT m.id FROM bot_message m WHERE m.conversation_id = k.conversation_id AND m.direction::text = 'inbound'
                  AND m.created_at >= k.clicked_at - INTERVAL '2 minutes' ORDER BY m.created_at, m.id LIMIT 1)
             ) AS message_id
        FROM marketing_ad_click k LEFT JOIN marketing_ad_cache ac ON ac.ad_id = k.ad_id
       WHERE k.bot_channel_user_id = (SELECT bot_channel_user_id FROM bot_conversation WHERE id = $1)
          OR k.conversation_id = $1
       ORDER BY k.clicked_at DESC LIMIT 50`, [conversationId]).catch(() => []);
    const origin = chatOrigin(row);
    // pictures we keep ourselves (Meta links expire) → a signed link the browser can open
    const media = (value: string | null) => (value && isChatMediaKey(value) ? publicChatMediaUrl(value, 24 * 3600) : value) || null;
    for (const click of clicks as Array<{ media_url: string | null }>) click.media_url = media(click.media_url);
    return {
      origin,
      ad: row.ad_source_id ? {
        id: row.ad_source_id, type: row.ad_source_type === 'post' ? 'post' : row.ad_source_type === 'card' ? 'card' : 'ad', headline: row.ad_headline || null, body: row.ad_body || null,
        url: row.ad_source_url || null, media_url: media(row.ad_media_url), media_type: row.ad_media_type || null, platform: row.ad_platform || null,
        clicked_at: row.ad_referred_at, ad_name: row.ad_name || null, meta_campaign_name: row.meta_campaign_name || null, meta_campaign_id: row.meta_campaign_id || null,
      } : null,
      campaign: row.campaign_name ? { name: row.campaign_name, offer: row.offer_text || null } : null,
      link_name: row.link_name || null,
      clicks,
      comment: await this.commentOrigin(conversationId, media),
    };
  }

  /**
   * The chat started from a comment (a private reply to it): the comment, its post and links to open both,
   * read from the "💬 Reply to their comment" card saved at the top of the chat.
   */
  private async commentOrigin(conversationId: number, media: (value: string | null) => string | null) {
    const [card] = await this.messageRepository.query(`
      SELECT m.id, m.content, m.media_url, m.created_at, u.company_id
        FROM bot_message m JOIN bot_conversation c ON c.id = m.conversation_id JOIN bot_channel_user u ON u.id = c.bot_channel_user_id
       WHERE m.conversation_id = $1 AND m.content LIKE '%💬 Reply to their comment%'
       ORDER BY m.id DESC LIMIT 1`, [conversationId]).catch(() => []) as Array<{ id: number; content: string; media_url: string | null; created_at: string; company_id: number }>;
    if (!card) {
      // no card of ours (the customer wrote first / an older chat): Meta's own line "You are responding to a user comment …
      // (https://facebook.com/…?comment_id=…)" still tells it started from a comment, with the link
      const [meta] = await this.messageRepository.query(`
        SELECT m.id, m.content, m.created_at, u.company_id
          FROM bot_message m JOIN bot_conversation c ON c.id = m.conversation_id JOIN bot_channel_user u ON u.id = c.bot_channel_user_id
         WHERE m.conversation_id = $1 AND m.content ILIKE '%responding to a user comment%' AND m.content ~* 'https?://'
         ORDER BY m.id DESC LIMIT 1`, [conversationId]).catch(() => []) as Array<{ id: number; content: string; created_at: string; company_id: number }>;
      const metaLink = String(meta?.content ?? '').match(/https?:\/\/[^\s)]+/)?.[0] ?? null;
      if (!meta || !metaLink) {
        // our own auto private reply to a comment (no card, no Meta line): the comment it answered tells the rest
        const [dm] = await this.messageRepository.query(`
          SELECT m.id, m.created_at, sc.message, sc.post_text, sc.post_link, sc.comment_id, sc.platform
            FROM bot_message m JOIN bot_conversation c ON c.id = m.conversation_id JOIN bot_channel_user u ON u.id = c.bot_channel_user_id
            JOIN social_comment sc ON sc.company_id = u.company_id AND sc.private_reply = m.content
           WHERE m.conversation_id = $1 AND m.source = 'social-private-reply'
           ORDER BY m.id DESC LIMIT 1`, [conversationId]).catch(() => []) as Array<{ id: number; created_at: string; message: string; post_text: string;
            post_link: string | null; comment_id: string | null; platform: string | null }>;
        if (!dm) return null;
        const commentId = String(dm.comment_id ?? '').split('_').pop();
        const link = dm.post_link || null;
        return { message_id: Number(dm.id), comment: String(dm.message ?? '').slice(0, 300) || null,
          post: String(dm.post_text ?? '').replace(/\s+/g, ' ').slice(0, 200) || null, post_link: link,
          comment_link: link && commentId && /facebook\.com|fb\.com/i.test(link) && !/[?&]comment_id=/.test(link)
            ? `${link}${link.includes('?') ? '&' : '?'}comment_id=${encodeURIComponent(commentId)}` : null,
          media_url: null, at: dm.created_at };
      }
      const id = metaLink.match(/[?&]comment_id=(\d+)/)?.[1];
      const [found] = id ? await this.messageRepository.query(
        `SELECT message, post_text, post_link FROM social_comment WHERE company_id = $1 AND (comment_id = $2 OR comment_id LIKE '%\\_' || $2) ORDER BY id DESC LIMIT 1`,
        [meta.company_id, id]).catch(() => []) as Array<{ message: string; post_text: string; post_link: string | null }> : [];
      const postLink = metaLink.replace(/([?&])comment_id=[^&]*&?/, '$1').replace(/[?&]$/, '');
      return { message_id: Number(meta.id), comment: found?.message ? String(found.message).slice(0, 300) : null,
        post: found?.post_text ? String(found.post_text).replace(/\s+/g, ' ').slice(0, 200) : null,
        post_link: found?.post_link || postLink, comment_link: metaLink, media_url: null, at: meta.created_at };
    }
    const lines = String(card.content ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
    const text = (lines.find((line) => line.startsWith('💬')) ?? '').match(/[“"](.+)[”"]\s*$/)?.[1] ?? null;
    const post = (lines.find((line) => line.startsWith('📝')) ?? '').replace(/^📝\s*Post:\s*/, '') || null;
    let postLink = lines.find((line) => /^https?:\/\//i.test(line)) ?? null;
    // the comment itself: Facebook opens it with ?comment_id=<id> on the post link
    let commentLink: string | null = null;
    if (text) {
      const [found] = await this.messageRepository.query(
        `SELECT comment_id, post_link, platform FROM social_comment WHERE company_id = $1 AND left(message, 300) = $2 ORDER BY id DESC LIMIT 1`,
        [card.company_id, text]).catch(() => []) as Array<{ comment_id: string | null; post_link: string | null; platform: string | null }>;
      postLink ||= found?.post_link || null;
      const id = String(found?.comment_id ?? '').split('_').pop();
      if (id && postLink && /facebook\.com|fb\.com/i.test(postLink) && !/[?&]comment_id=/.test(postLink)) {
        commentLink = `${postLink}${postLink.includes('?') ? '&' : '?'}comment_id=${encodeURIComponent(id)}`;
      }
    }
    let postText = post;
    if (!postLink && !commentLink) {
      // the card has no link, but Meta's own line in the chat has it: "You are responding to a user comment to a post on
      // your Page. View comment. (https://facebook.com/…/posts/…?comment_id=…)" - the banner takes the link from there
      const [line] = await this.messageRepository.query(
        `SELECT content FROM bot_message WHERE conversation_id = $1 AND content ILIKE '%responding to a user comment%' AND content ~* 'https?://'
          ORDER BY abs(id - $2) LIMIT 1`, [conversationId, card.id]).catch(() => []) as Array<{ content: string }>;
      const url = String(line?.content ?? '').match(/https?:\/\/[^\s)]+/i)?.[0] ?? null;
      if (url) {
        postLink = url;
        const id = url.match(/[?&]comment_id=(\d+)/)?.[1];
        if (id && !postText) {
          const [found] = await this.messageRepository.query(
            `SELECT post_text FROM social_comment WHERE company_id = $1 AND (comment_id = $2 OR comment_id LIKE '%\\_' || $2) LIMIT 1`,
            [card.company_id, id]).catch(() => []) as Array<{ post_text: string | null }>;
          postText = String(found?.post_text ?? '').replace(/\s+/g, ' ').slice(0, 200) || null;
        }
      }
    }
    if (postLink && /[?&]comment_id=/.test(postLink)) { commentLink ||= postLink; postLink = postLink.replace(/([?&])comment_id=[^&]*&?/, '$1').replace(/[?&]$/, ''); }
    return { message_id: Number(card.id), comment: text, post: postText, post_link: postLink, comment_link: commentLink, media_url: media(card.media_url), at: card.created_at };
  }

  private async buildCompanyContactRows(companyId: number): Promise<CompanyContactRow[]> {
    const [customers, channelUsers] = await Promise.all([
      this.customerRepository.find({
        where: { company_id: companyId },
        order: { last_seen_at: 'DESC', id: 'DESC' },
      }),
      this.channelUserRepository.find({
        where: { company_id: companyId },
        relations: ['conversations'],
      }).then((list) => list.filter((cu) => cu.system_kind !== 'system')), // OTP / service senders are not contacts
    ]);

    const mapChannelUser = (channelUser: BotChannelUser): CompanyContactChannelUser => ({
      id: channelUser.id,
      platform: channelUser.platform,
      external_user_id: channelUser.external_user_id,
      display_name: channelUser.display_name,
      language: channelUser.language,
      bot_enabled: channelUser.bot_enabled,
      manual_mode: channelUser.manual_mode,
      bot_off_forever: channelUser.bot_off_forever === true,
      last_seen_at: channelUser.last_seen_at,
      whatsapp_channel_id: channelUser.whatsapp_channel_id ?? null,
    });

    const latestConversation = (channelUser: BotChannelUser | undefined) => {
      if (!channelUser) {
        return undefined;
      }
      return [...(channelUser.conversations ?? [])].sort((left, right) => {
        const leftTime = left.last_message_at
          ? new Date(left.last_message_at).getTime()
          : 0;
        const rightTime = right.last_message_at
          ? new Date(right.last_message_at).getTime()
          : 0;
        return rightTime - leftTime;
      })[0];
    };

    // Phone matching through lookup maps (was a nested loop: slow with thousands of customers).
    // Two numbers are the same when their digits match after leading zeros are removed.
    const phoneKey = (value: string) => {
      const digits = this.normalizePhoneKey(value ?? '');
      return digits ? digits.replace(/^0+/, '') || digits : '';
    };
    const whatsappByPhone = new Map<string, BotChannelUser>();
    for (const channelUser of channelUsers) {
      if (channelUser.platform !== 'whatsapp') continue;
      const key = phoneKey(channelUser.external_user_id);
      if (key && !whatsappByPhone.has(key)) whatsappByPhone.set(key, channelUser);
    }
    const conversationView = (conversation: BotConversation | undefined) =>
      conversation
        ? {
            id: conversation.id,
            status: conversation.status,
            lead_stage: conversation.lead_stage || 'new',
            lead_details: conversation.lead_details ?? null,
            ...followUpView(conversation),
            assigned_agent_id: conversation.assigned_agent_id,
            last_message_at: conversation.last_message_at,
          }
        : null;

    const listedChannelUserIds = new Set<number>();
    const listedWhatsappPhones = new Set<string>();
    const remember = (row: CompanyContactRow) => {
      if (row.channelUser) listedChannelUserIds.add(row.channelUser.id);
      if (row.channelUser?.platform === 'whatsapp') {
        const key = phoneKey(row.customer.customer_phone);
        if (key) listedWhatsappPhones.add(key);
      }
    };

    const rows: CompanyContactRow[] = customers.map((customer) => {
      const channelUser = whatsappByPhone.get(phoneKey(customer.customer_phone));
      const row: CompanyContactRow = {
        customer: {
          id: customer.id,
          customer_phone: customer.customer_phone,
          assigned_instance: customer.assigned_instance,
          first_seen_at: customer.first_seen_at,
          last_seen_at: customer.last_seen_at,
        },
        channelUser: channelUser ? mapChannelUser(channelUser) : null,
        conversation: conversationView(latestConversation(channelUser)),
        evolution_remote_jid: null as string | null,
        last_message_preview: null as string | null,
      };
      remember(row);
      return row;
    });

    for (const channelUser of channelUsers) {
      const alreadyListed =
        listedChannelUserIds.has(channelUser.id) ||
        (channelUser.platform === 'whatsapp' && listedWhatsappPhones.has(phoneKey(channelUser.external_user_id)));
      if (alreadyListed) {
        continue;
      }
      const row: CompanyContactRow = {
        customer: {
          id: 0,
          customer_phone: channelUser.external_user_id,
          assigned_instance: null,
          first_seen_at: channelUser.created_at,
          last_seen_at: channelUser.last_seen_at ?? channelUser.created_at,
        },
        channelUser: mapChannelUser(channelUser),
        conversation: conversationView(latestConversation(channelUser)),
        evolution_remote_jid: null,
        last_message_preview: null,
      };
      rows.push(row);
      remember(row);
    }

    return this.mergeEvolutionInboxChats(companyId, rows, channelUsers);
  }

  /** Load chats from Evolution API (same source as Manager → Chat). */
  private async mergeEvolutionInboxChats(
    companyId: number,
    rows: CompanyContactRow[],
    channelUsers: BotChannelUser[],
  ): Promise<CompanyContactRow[]> {
    const channel = await this.resolveCompanyWhatsappChannel(companyId);
    if (this.isMetaWhatsappChannel(channel)) {
      return rows.filter((row) => Number(row.conversation?.id ?? 0) > 0);
    }
    const instance = this.resolveEvolutionInstanceName(channel);
    if (!instance) {
      return rows.filter((row) => Number(row.conversation?.id ?? 0) > 0);
    }

    const apikey = (channel?.evaluation_whatsapp_key ?? this.getEvolutionConfig().secureKey)?.trim();
    if (!apikey) {
      return rows.filter((row) => Number(row.conversation?.id ?? 0) > 0);
    }

    try {
      // the chat list is asked from Evolution at most every 15 s per instance (it is slow and called on every inbox refresh)
      const cacheKey = `${instance}:${apikey.slice(-6)}`;
      const cached = evolutionChatsCache.get(cacheKey);
      const chats = cached && cached.expiresAt > Date.now() ? cached.chats : await this.evolutionService.findChats(instance, apikey);
      if (!cached || cached.expiresAt <= Date.now()) {
        if (evolutionChatsCache.size > 500) evolutionChatsCache.clear();
        evolutionChatsCache.set(cacheKey, { chats, expiresAt: Date.now() + 15_000 });
      }
      const instanceRows: CompanyContactRow[] = [];

      for (const chat of chats) {
        const phone = chat.phone;
        if (!phone) {
          continue;
        }
        const preferredJid =
          chat.alternate_jid?.endsWith('@s.whatsapp.net') ||
          chat.alternate_jid?.endsWith('@c.us')
            ? chat.alternate_jid
            : chat.remote_jid.endsWith('@s.whatsapp.net') ||
                chat.remote_jid.endsWith('@c.us')
              ? chat.remote_jid
              : chat.alternate_jid ?? chat.remote_jid;
        const existingIndex = rows.findIndex(
          (item) =>
            this.rowMatchesPhone(item, phone) ||
            item.evolution_remote_jid === chat.remote_jid ||
            (chat.alternate_jid && item.evolution_remote_jid === chat.alternate_jid),
        );
        if (existingIndex >= 0) {
          const row = rows[existingIndex];
          row.evolution_remote_jid = preferredJid;
          row.last_message_preview = chat.last_message_preview || row.last_message_preview;
          if (!row.conversation && chat.last_message_at) {
            row.conversation = {
              id: 0,
              status: 'open',
              last_message_at: chat.last_message_at,
            };
          }
          if (row.channelUser && chat.display_name) {
            row.channelUser.display_name = chat.display_name;
          }
          if (!instanceRows.includes(row)) {
            instanceRows.push(row);
          }
          continue;
        }

        const matchedChannelUser = this.findChannelUserForPhone(channelUsers, phone);
        instanceRows.push({
          customer: {
            id: 0,
            customer_phone: phone,
            assigned_instance: instance,
            first_seen_at: chat.last_message_at ?? new Date().toISOString(),
            last_seen_at: chat.last_message_at ?? new Date().toISOString(),
          },
          channelUser: matchedChannelUser
            ? {
                id: matchedChannelUser.id,
                platform: matchedChannelUser.platform,
                external_user_id: matchedChannelUser.external_user_id,
                display_name:
                  chat.display_name?.trim() ||
                  matchedChannelUser.display_name ||
                  phone,
                language: matchedChannelUser.language,
                bot_enabled: matchedChannelUser.bot_enabled,
                manual_mode: matchedChannelUser.manual_mode,
                bot_off_forever: matchedChannelUser.bot_off_forever === true,
                last_seen_at:
                  matchedChannelUser.last_seen_at ?? chat.last_message_at,
              }
            : null,
          conversation: {
            id: 0,
            status: 'open',
            last_message_at: chat.last_message_at,
          },
          evolution_remote_jid: preferredJid,
          last_message_preview: chat.last_message_preview,
        });
      }

      const otherChannels = rows.filter((row) => row.channelUser?.platform !== 'whatsapp' && Number(row.conversation?.id ?? 0) > 0);
      return this.dedupeConversationRows([...instanceRows, ...otherChannels]);
    } catch (error) {
      console.error('Evolution findChats failed:', error);
      return rows.filter((row) => Number(row.conversation?.id ?? 0) > 0);
    }
  }

  async getEvolutionInboxMessages(
    user: AuthenticatedUser,
    remoteJid: string,
    requestedPage = 1,
    requestedLimit = 30,
  ) {
    const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const limit =
      Number.isInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 50)
        : 30;
    await this.assertManagerAccess(user);
    const jid = remoteJid.trim();
    if (!jid) {
      throw new BadRequestException('remoteJid is required.');
    }

    const channel = await this.resolveCompanyWhatsappChannel(user.company_id);
    if (this.isMetaWhatsappChannel(channel)) {
      const phone =
        this.normalizePhoneKey(jid.split('@')[0] ?? jid) ||
        this.normalizePhoneKey(jid);
      if (!phone) {
        throw new BadRequestException('Invalid WhatsApp JID.');
      }
      const dbMessages = await this.findDbMessagesForPhone(user.company_id, phone);
      let mergedMessages = this.mergeConversationThreadMessages(dbMessages, []);
      if (this.isMetaWhatsappChannel(channel)) {
        mergedMessages = await this.enrichMetaDbImageMessages(mergedMessages, channel);
      }
      const end = Math.max(0, mergedMessages.length - (page - 1) * limit);
      const start = Math.max(0, end - limit);
      return {
        remote_jid: jid.endsWith('@s.whatsapp.net') ? jid : `${phone}@s.whatsapp.net`,
        messages: mergedMessages.slice(start, end),
        pagination: { page, limit, has_more: start > 0 },
      };
    }

    const instance = this.resolveEvolutionInstanceName(channel);
    if (!instance) {
      throw new BadRequestException('WhatsApp instance is not configured.');
    }

    const apikey = (channel?.evaluation_whatsapp_key ?? this.getEvolutionConfig().secureKey)?.trim();
    if (!apikey) {
      throw new BadRequestException('WhatsApp instance API key is missing.');
    }

    const { remoteJid: resolvedJid, messages, hasMore } =
      await this.fetchEvolutionMessagesForJid(
        user.company_id,
        jid,
        instance,
        apikey,
        page,
        limit,
      );

    return {
      remote_jid: resolvedJid,
      messages: this.mergeConversationThreadMessages([], messages),
      pagination: { page, limit, has_more: hasMore },
    };
  }

  async sendEvolutionInboxMessage(
    user: AuthenticatedUser,
    remoteJid: string,
    text: string,
  ) {
    await this.assertManagerAccess(user);
    const trimmed = text.trim();
    const jid = remoteJid.trim();
    if (!trimmed) {
      throw new BadRequestException('Message text is required.');
    }
    if (!jid) {
      throw new BadRequestException('remoteJid is required.');
    }
    if (isTestPhone(jid.split('@')[0])) throw new BadRequestException('This is a simulator test customer - reply from the chat in the inbox.');

    const channel = await this.resolveCompanyWhatsappChannel(user.company_id);
    if (this.isMetaWhatsappChannel(channel)) {
      let phone = '';
      if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@c.us')) {
        phone = this.normalizePhoneKey(jid.split('@')[0] ?? jid);
      }
      if (!phone) {
        phone = this.normalizePhoneKey(jid);
      }
      if (!phone) {
        throw new BadRequestException('Invalid WhatsApp JID.');
      }
      await this.sendCompanyWhatsappText(user.company_id, phone, trimmed);
      return { remote_jid: jid, sent: true, text: trimmed };
    }

    const evolution = this.getEvolutionConfig();
    if (!evolution.enabled) {
      throw new BadRequestException(
        'Evolution API is not configured for sending WhatsApp messages.',
      );
    }

    const instance = this.resolveEvolutionInstanceName(channel);
    const apikey = (channel?.evaluation_whatsapp_key ?? evolution.secureKey)?.trim();

    if (!instance || !apikey) {
      throw new BadRequestException(
        'WhatsApp instance is not configured for this company.',
      );
    }

    let phone = '';
    if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@c.us')) {
      phone = this.normalizePhoneKey(jid.split('@')[0] ?? jid);
    }
    if (!phone || jid.endsWith('@lid')) {
      try {
        const chats = await this.evolutionService.findChats(instance, apikey);
        phone = resolvePhoneFromChatList(jid, chats);
      } catch (error) {
        console.error('Evolution findChats failed while sending:', error);
      }
    }
    if (!phone) {
      throw new BadRequestException('Invalid WhatsApp JID.');
    }

    try {
      const response = await fetch(
        `${evolution.base}/message/sendText/${encodeURIComponent(instance)}`,
        {
          method: 'POST',
          headers: {
            apikey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            number: phone,
            text: trimmed,
            delay: 1200,
          }),
        },
      );

      if (!response.ok) {
        const body = await response.text();
        throw new BadRequestException(
          body || 'Failed to send WhatsApp message via Evolution.',
        );
      }
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new BadRequestException('Failed to send WhatsApp message via Evolution.');
    }

    return { remote_jid: jid, sent: true, text: trimmed };
  }

  /**
   * Opens a chat fast:
   *  - first call:  newest `limit` messages
   *  - scroll up:   before_id = oldest loaded id  → the page before it
   *  - polling:     after_id  = newest loaded id + light=true → only new messages, no labels/orders/notes
   * Media is never sent inline – the inbox loads each file from /messages/:id/media when it is shown.
   */
  async getConversation(
    user: AuthenticatedUser,
    id: number,
    requestedPage?: number,
    requestedLimit?: number,
    options: { beforeId?: number; afterId?: number; light?: boolean; peek?: boolean } = {},
  ) {
    const paged = requestedPage != null || options.beforeId != null || options.afterId != null;
    const page =
      Number.isInteger(requestedPage) && Number(requestedPage) > 0
        ? Number(requestedPage)
        : 1;
    const limit =
      Number.isInteger(requestedLimit) && Number(requestedLimit) > 0
        ? Math.min(Number(requestedLimit), 100)
        : 40;
    const company = await this.getCompanyForUser(user);
    if (!company) {
      throw new ForbiddenException('Company not found.');
    }

    const isAdmin = this.managesAll(user, company);

    const conversation = isAdmin
      ? await this.findConversationForCompany(id, user.company_id)
      : await this.findConversationForCompany(id, user.company_id, {
          assignedAgentId: user.id,
        });

    if (!conversation) {
      if (isAdmin) {
        throw new NotFoundException('Conversation not found.');
      }
      throw new ForbiddenException('You do not have access to this conversation.');
    }

    const phone = this.normalizePhoneKey(conversation.channelUser?.external_user_id ?? '');
    const channel = await this.resolveCompanyWhatsappChannel(user.company_id, phone);
    const platform = String(conversation.channelUser?.platform ?? 'whatsapp').toLowerCase();
    const instance = this.resolveEvolutionInstanceName(channel);
    const apikey = (channel?.evaluation_whatsapp_key ?? this.getEvolutionConfig().secureKey)?.trim();
    // Messenger / Instagram always live in our DB, even when WhatsApp uses Evolution.
    // Customer simulator chats (and shops without a WhatsApp connection) only exist in our DB too.
    const readFromDb =
      this.isMetaWhatsappChannel(channel) ||
      platform !== 'whatsapp' ||
      !(phone && instance && apikey) ||
      (await this.isSimulatorConversation(id));

    const dbMessages = readFromDb
      ? await this.loadConversationDbMessagesPage(id, {
          page: paged ? page : undefined,
          limit: paged ? limit : 150,
          beforeId: options.beforeId,
          afterId: options.afterId,
        })
      : { messages: [] as BotMessage[], hasMore: false };

    const fetchedEvolution =
      !readFromDb && phone && instance && apikey
        ? await this.fetchEvolutionMessagesForJid(
            user.company_id,
            `${phone}@s.whatsapp.net`,
            instance,
            apikey,
            page,
            paged ? limit : 150,
          )
        : null;

    const mergedMessages = readFromDb
      ? this.mergeConversationThreadMessages(dbMessages.messages, [])
      : this.mergeConversationThreadMessages([], fetchedEvolution?.messages ?? []);
    const hasMore = readFromDb ? dbMessages.hasMore : fetchedEvolution?.hasMore ?? false;

    // Opening the newest page (or receiving new customer messages while open) = read.
    const isNewestView = options.beforeId == null && page === 1;
    const gotNewInbound = dbMessages.messages.some((message) => message.direction === 'inbound');
    if (isNewestView && !options.peek && (!options.light || gotNewInbound)) {
      void this.markConversationRead(conversation, user.company_id, Number(user.id)).catch((error) =>
        console.warn(`Mark read failed for conversation ${conversation.id}:`, error instanceof Error ? error.message : error),
      );
    }

    const channelUserId = Number(conversation.bot_channel_user_id || 0);
    // Light polls skip the side data (labels / orders / notes) – the inbox keeps what it already has.
    const [labels, customerOrders, customerNotes] = options.light
      ? [undefined, undefined, undefined]
      : await Promise.all([
          this.listConversationLabels(id, user.company_id),
          this.getOrdersForChannelUser(user.company_id, channelUserId),
          this.listNotesForChannelUser(user.company_id, channelUserId),
        ]);

    return {
      conversation,
      messages: mergedMessages,
      ...(paged ? { pagination: { page, limit, has_more: hasMore } } : {}),
      ...(options.light ? {} : { labels, customer_orders: customerOrders, customer_notes: customerNotes }),
    };
  }

  /** A chat made with the Customer simulator (test mode): its messages are only in our DB, never on WhatsApp. */
  private async isSimulatorConversation(conversationId: number): Promise<boolean> {
    if (!['1', 'true', 'yes'].includes(String(process.env.SALES_BOT_TEST_MODE ?? '').trim().toLowerCase())) return false;
    const rows: unknown[] = await this.messageRepository.query(
      `SELECT 1 FROM bot_message WHERE conversation_id = $1 AND provider_message_id LIKE 'sim-%' LIMIT 1`,
      [conversationId],
    );
    return rows.length > 0;
  }

  /**
   * Loads a page of messages WITHOUT the heavy inline media.
   * Old rows store images/voice as "data:…;base64,…" (MBs each). Those are replaced by
   * "inline:<mime>" here, so the list stays tiny; the file itself is served by /media.
   */
  private async loadConversationDbMessagesPage(
    conversationId: number,
    options: { page?: number; limit?: number; beforeId?: number; afterId?: number },
  ): Promise<{ messages: BotMessage[]; hasMore: boolean }> {
    const limit = options.limit ?? 150;
    const qb = this.messageRepository
      .createQueryBuilder('m')
      .select([
        'm.id',
        'm.conversation_id',
        'm.direction',
        'm.message_type',
        'm.platform',
        'm.provider_message_id',
        'm.content',
        'm.transcript',
        'm.source',
        'm.delivery_status',
        'm.reply_to_message_id',
        'm.reply_to_text',
        'm.media_note',
        'm.feedback',
        'm.created_at',
      ])
      .addSelect(
        `CASE WHEN m.media_url LIKE 'data:%'
              THEN 'inline:' || split_part(split_part(substr(m.media_url, 6), ',', 1), ';', 1)
              ELSE m.media_url END`,
        'media_light',
      )
      .where('m.conversation_id = :conversationId', { conversationId });

    const run = async () => {
      const { entities, raw } = await qb.getRawAndEntities<{ media_light: string | null }>();
      return entities.map((entity, index) => {
        entity.media_url = raw[index]?.media_light ?? null;
        return entity;
      });
    };

    // polling: only messages newer than what the inbox already has
    if (options.afterId != null) {
      qb.andWhere('m.id > :afterId', { afterId: options.afterId }).orderBy('m.id', 'ASC').take(200);
      return { messages: await run(), hasMore: false };
    }

    // scrolling up: the page just before the oldest loaded message (stable even when new messages arrive)
    if (options.beforeId != null) {
      qb.andWhere('m.id < :beforeId', { beforeId: options.beforeId }).orderBy('m.id', 'DESC').take(limit + 1);
      const newestFirst = await run();
      return { messages: newestFirst.slice(0, limit).reverse(), hasMore: newestFirst.length > limit };
    }

    if (options.page == null) {
      qb.orderBy('m.id', 'ASC').take(limit);
      return { messages: await run(), hasMore: false };
    }

    const offset = Math.max(0, (options.page - 1) * limit);
    qb.orderBy('m.id', 'DESC').skip(offset).take(limit + 1);
    const newestFirst = await run();
    return {
      messages: newestFirst.slice(0, limit).reverse(),
      hasMore: newestFirst.length > limit,
    };
  }

  /** Search the WHOLE chat history on the server (not only the loaded messages). */
  async searchConversationMessages(
    user: AuthenticatedUser,
    conversationId: number,
    query: string,
    requestedLimit = 50,
  ) {
    await this.assertConversationAccess(user, conversationId);
    const text = String(query ?? '').trim();
    if (text.length < 2) {
      return { results: [] };
    }
    const limit = Math.min(Math.max(Number(requestedLimit) || 50, 1), 100);
    const pattern = `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    const rows = await this.messageRepository
      .createQueryBuilder('m')
      .select(['m.id', 'm.direction', 'm.message_type', 'm.content', 'm.created_at'])
      .where('m.conversation_id = :conversationId', { conversationId })
      .andWhere('(m.content ILIKE :pattern OR m.transcript ILIKE :pattern)', { pattern })
      .orderBy('m.id', 'DESC')
      .take(limit)
      .getMany();
    return {
      results: rows.map((row) => ({
        id: row.id,
        direction: row.direction,
        message_type: row.message_type,
        content: String(row.content ?? '').slice(0, 300),
        created_at: row.created_at,
      })),
    };
  }

  async getConversationMessageMedia(
    user: AuthenticatedUser,
    conversationId: number,
    messageId: number,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    await this.assertConversationAccess(user, conversationId);

    const message = await this.messageRepository.findOne({
      where: { id: messageId, conversation_id: conversationId },
    });
    if (!message) {
      throw new NotFoundException('Message not found.');
    }

    const stored = String(message.media_url ?? '').trim();

    // 1. Files we stored ourselves (agent uploads, Messenger/Instagram downloads)
    if (isChatMediaKey(stored)) {
      if (chatMediaCompanyId(stored) !== Number(user.company_id)) {
        throw new ForbiddenException('You do not have access to this file.');
      }
      const file = readChatMedia(stored);
      if (file) {
        return { buffer: file.buffer, contentType: file.contentType };
      }
      throw new NotFoundException('This file is no longer stored on the server.');
    }

    // 2. Inline data URLs (older rows)
    if (stored.startsWith('data:')) {
      const parsed = this.parseDataImageUrl(stored);
      if (parsed) {
        return parsed;
      }
    }

    // 3. WhatsApp Cloud API media id ("meta-media:<id>") – images, voice, video, documents
    //    (read with the token of the number the message came in on – several numbers per company)
    const channel = (await this.whatsappChannelOfMessage(user.company_id, messageId)) ?? (await this.resolveCompanyWhatsappChannel(user.company_id));
    const metaToken = channel?.meta_access_token?.trim() ?? '';
    const metaMediaId = this.extractMetaMediaId(message);
    if (metaMediaId && metaToken) {
      const file = await this.fetchMetaMediaBuffer(metaMediaId, metaToken);
      if (file) {
        return file;
      }
    }

    // 4. WhatsApp-hosted URL (needs the token)
    if (isWhatsAppHostedMediaUrl(stored) && metaToken) {
      const dataUrl = await this.fetchWhatsAppHostedMediaAsDataUrl(stored, metaToken);
      const parsed = dataUrl ? this.parseDataImageUrl(dataUrl) : null;
      if (parsed) {
        return parsed;
      }
    }

    // 5. Any public link (Messenger/Instagram CDN, images inside text…)
    const remoteUrl = /^https?:\/\//i.test(stored)
      ? stored
      : String(message.content ?? '').match(BotAdminService.THREAD_IMAGE_URL_RE)?.[0] ?? '';
    if (remoteUrl) {
      const proxied = await this.fetchRemoteMediaBuffer(remoteUrl);
      if (proxied) {
        return proxied;
      }
    }

    throw new NotFoundException('Message media is not available.');
  }

  /** Download a WhatsApp Cloud API media id as raw bytes (any type). */
  private async fetchMetaMediaBuffer(
    mediaId: string,
    accessToken: string,
  ): Promise<{ buffer: Buffer; contentType: string } | null> {
    try {
      const metaRes = await fetch(
        `https://graph.facebook.com/${this.metaGraphVersion()}/${encodeURIComponent(mediaId.trim())}`,
        { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(12000) },
      );
      if (!metaRes.ok) {
        console.warn(`Meta media lookup failed for ${mediaId}: ${metaRes.status}`);
        return null;
      }
      const meta = (await metaRes.json()) as { url?: string; mime_type?: string };
      if (!meta.url) {
        return null;
      }
      const binRes = await fetch(meta.url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(20000),
      });
      if (!binRes.ok) {
        console.warn(`Meta media download failed for ${mediaId}: ${binRes.status}`);
        return null;
      }
      const buffer = Buffer.from(await binRes.arrayBuffer());
      if (!buffer.length) {
        return null;
      }
      const contentType = (meta.mime_type || binRes.headers.get('content-type') || 'application/octet-stream')
        .split(';')[0]
        .trim();
      return { buffer, contentType };
    } catch (error) {
      console.warn('Meta media fetch error:', error instanceof Error ? error.message : error);
      return null;
    }
  }

  /** Download any public media URL (no type restriction – voice, video and files too). */
  private async fetchRemoteMediaBuffer(
    url: string,
  ): Promise<{ buffer: Buffer; contentType: string } | null> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) {
        return null;
      }
      const contentType = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
      if (/text\/html|application\/json/i.test(contentType)) {
        return null; // an error page, not a file
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      return buffer.length ? { buffer, contentType } : null;
    } catch {
      return null;
    }
  }

  /** Works for any data URL, including "data:audio/ogg; codecs=opus;base64,…". */
  private parseDataImageUrl(
    dataUrl: string,
  ): { buffer: Buffer; contentType: string } | null {
    if (!dataUrl.startsWith('data:')) {
      return null;
    }
    const comma = dataUrl.indexOf(',');
    if (comma < 0) {
      return null;
    }
    const header = dataUrl.slice(5, comma);
    const body = dataUrl.slice(comma + 1);
    const isBase64 = /;\s*base64/i.test(header);
    const contentType = header.split(';')[0].trim() || 'application/octet-stream';
    try {
      const buffer = isBase64 ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body));
      return buffer.length ? { buffer, contentType } : null;
    } catch {
      return null;
    }
  }

  private async sendSocialConversationText(companyId: number, platform: string, accountId: string | null, recipientId: string, text: string): Promise<string | null> {
    if (platform === 'tiktok') return this.sendTiktok(() => TiktokHook.sendText({ companyId, businessId: accountId, conversationId: recipientId }, text));
    if (platform === 'telegram') return this.sendTiktok(() => TelegramHook.sendText({ companyId, botId: accountId, chatId: recipientId }, text));
    // customer app: the saved message is what the customer's app shows – nothing leaves the server
    if (platform === 'app') return AppChatHook.send(companyId, recipientId);
    if (!accountId) throw new BadRequestException('This legacy conversation is not linked to a Meta account. Wait for a new incoming message before replying.');
    const connection = await this.metaPageConnectionRepository.findOne({
      where: platform === 'instagram'
        ? { company_id: companyId, instagram_business_account_id: accountId, status: 'CONNECTED' }
        : { company_id: companyId, page_id: accountId, status: 'CONNECTED' },
      order: { updated_at: 'DESC' },
    });
    if (!connection?.page_access_token) throw new BadRequestException('Connect a Meta Page before replying to this conversation.');
    if (platform === 'instagram' && !connection.instagram_business_account_id) throw new BadRequestException('Link an Instagram Business account before replying.');
    // Instagram (Facebook Login) replies go through the linked Page's Send API
    const sendAccountId = connection.page_id;
    const version = process.env.META_GRAPH_API_VERSION?.trim() || 'v19.0';
    const response = await fetch(`https://graph.facebook.com/${version}/${sendAccountId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connection.page_access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: recipientId }, message: { text }, messaging_type: 'RESPONSE' }),
    });
    const result = await response.json() as { message_id?: string; error?: { message?: string } };
    if (!response.ok) throw new BadRequestException(metaSendError(result, response.status, 'Meta rejected the message. Check messaging permissions and the reply window.', { via: 'agent', page: sendAccountId }));
    return result.message_id ?? null;
  }

  /** TikTok / Telegram replies (agents): the channel's own reason comes back as a clear message for the team. */
  private async sendTiktok(send: () => Promise<string | null>): Promise<string | null> {
    try {
      return await send();
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'TikTok did not accept the message.');
    }
  }

  private async getSocialReplyTarget(companyId: number, platform: string, accountId: string | null) {
    if (!accountId) throw new BadRequestException('This conversation is not linked to a Meta account.');
    const normalized = platform === 'facebook' ? 'messenger' : platform;
    const connection = await this.metaPageConnectionRepository.findOne({
      where: normalized === 'instagram'
        ? { company_id: companyId, instagram_business_account_id: accountId, status: 'CONNECTED' }
        : { company_id: companyId, page_id: accountId, status: 'CONNECTED' },
      order: { updated_at: 'DESC' },
    });
    if (!connection?.page_access_token) {
      const old = await this.metaPageConnectionRepository.findOne({
        where: normalized === 'instagram' ? { company_id: companyId, instagram_business_account_id: accountId } : { company_id: companyId, page_id: accountId },
        order: { updated_at: 'DESC' },
      });
      throw new BadRequestException(old
        ? `This customer wrote to your previous ${normalized === 'instagram' ? 'Instagram account' : 'Facebook Page'}${old.page_name ? ` (${old.page_name})` : ''}, which is no longer connected. Reconnect it to reply here.`
        : 'Connect a Meta Page before replying.');
    }
    if (normalized === 'instagram' && !connection.instagram_business_account_id) throw new BadRequestException('The selected Meta channel is not connected.');
    // Instagram (Facebook Login) replies go through the linked Page's Send API
    const sendAccountId = connection.page_id;
    return { connection, sendAccountId, platform: normalized };
  }

  private async postSocialMessage(companyId: number, platform: string, accountId: string | null, recipientId: string, message: Record<string, unknown>) {
    const target = await this.getSocialReplyTarget(companyId, platform, accountId);
    const version = process.env.META_GRAPH_API_VERSION?.trim() || 'v19.0';
    const response = await fetch(`https://graph.facebook.com/${version}/${target.sendAccountId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${target.connection.page_access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: recipientId }, message, messaging_type: 'RESPONSE' }),
    });
    const result = await response.json() as { message_id?: string; error?: { message?: string } };
    if (!response.ok) throw new BadRequestException(metaSendError(result, response.status, 'Meta rejected this message. Check channel permissions and the reply window.', { via: 'agent', page: target.sendAccountId }));
    return result.message_id ?? null;
  }

  private async sendMessengerMedia(companyId: number, accountId: string | null, recipientId: string, file: { buffer: Buffer; mimetype: string; originalname: string }, caption?: string) {
    const target = await this.getSocialReplyTarget(companyId, 'messenger', accountId);
    const version = process.env.META_GRAPH_API_VERSION?.trim() || 'v19.0';
    const attachmentType = file.mimetype.startsWith('image/') ? 'image' : file.mimetype.startsWith('video/') ? 'video' : file.mimetype.startsWith('audio/') ? 'audio' : 'file';
    const form = new FormData();
    form.append('recipient', JSON.stringify({ id: recipientId }));
    form.append('messaging_type', 'RESPONSE');
    form.append('message', JSON.stringify({ attachment: { type: attachmentType, payload: { is_reusable: true } } }));
    form.append('filedata', new Blob([new Uint8Array(file.buffer)], { type: file.mimetype }), file.originalname);
    const response = await fetch(`https://graph.facebook.com/${version}/${target.sendAccountId}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${target.connection.page_access_token}` }, body: form,
    });
    const result = await response.json() as { message_id?: string; error?: { message?: string } };
    if (!response.ok) throw new BadRequestException(metaSendError(result, response.status, 'Messenger rejected this attachment.', { via: 'agent', page: target.sendAccountId }));
    if (caption?.trim()) await this.postSocialMessage(companyId, 'messenger', accountId, recipientId, { text: caption.trim() });
    return result.message_id ?? null;
  }
  async listMessageTemplates(user: AuthenticatedUser) {
    await this.assertCompanyAccess(user);
    return this.messageTemplateRepository.find({ where: { company_id: user.company_id }, order: { updated_at: 'DESC' } });
  }

  async createMessageTemplate(user: AuthenticatedUser, payload: SaveMessageTemplateDto) {
    await this.assertManagerAccess(user);
    const name = payload.name.trim();
    if (!name || !payload.body.trim()) throw new BadRequestException('Template name and body are required.');
    const existing = await this.messageTemplateRepository.findOne({ where: { company_id: user.company_id, name } });
    const row = existing ?? this.messageTemplateRepository.create({ company_id: user.company_id });
    row.name = name;
    row.title = payload.title?.trim() || '';
    row.body = payload.body.trim();
    row.image_url = payload.image_url?.trim() || null;
    row.buttons = (payload.buttons ?? []).map(button => ({ label: button.label.trim(), url: button.url?.trim(), payload: button.payload?.trim() })).filter(button => button.label) as BotTemplateButton[];
    row.platforms = payload.platforms?.length ? payload.platforms : ['messenger', 'instagram'];
    return this.messageTemplateRepository.save(row);
  }

  async deleteMessageTemplate(user: AuthenticatedUser, id: number) {
    await this.assertManagerAccess(user);
    const row = await this.messageTemplateRepository.findOne({ where: { id, company_id: user.company_id } });
    if (!row) throw new NotFoundException('Message template not found.');
    await this.messageTemplateRepository.remove(row);
    return { id, removed: true };
  }

  private async resolveConversationTemplateLanguage(conversation: BotConversation): Promise<string> {
    const savedLanguage = conversation.channelUser?.language?.trim();
    if (savedLanguage && savedLanguage.toLowerCase() !== 'english') {
      return savedLanguage;
    }

    const recentInbound = await this.messageRepository.find({
      where: { conversation_id: conversation.id, direction: 'inbound' },
      order: { id: 'DESC' },
      take: 8,
    });
    const sample = recentInbound.map((message) => message.content || '').join('\n');
    return this.detectConversationLanguage(sample) || savedLanguage || 'English';
  }

  private detectConversationLanguage(text: string): string | null {
    if (!text.trim()) {
      return null;
    }
    if (/[\u0D80-\u0DFF]/.test(text)) {
      return 'Sinhala';
    }
    if (/[\u0B80-\u0BFF]/.test(text)) {
      return 'Tamil';
    }
    const normalized = text.toLowerCase();
    const sinhalaSignals = ['kohomada', 'oyage', 'mage', 'hari', 'puluwan', 'karanna', 'denna', 'epa', 'ow', 'ne'];
    const tamilSignals = ['vanakkam', 'nandri', 'enna', 'epdi', 'ungal', 'venum', 'illai', 'seri'];
    if (sinhalaSignals.some((word) => normalized.includes(word))) {
      return 'Sinhala';
    }
    if (tamilSignals.some((word) => normalized.includes(word))) {
      return 'Tamil';
    }
    return 'English';
  }

  private convertTemplateTextForLanguage(text: string, language: string): string {
    const target = language.trim().toLowerCase();
    if (!text.trim() || target === 'english' || target === 'en') {
      return text;
    }

    const protectedValues: string[] = [];
    const protect = (value: string) => {
      const token = `__BT_SAFE_${protectedValues.length}__`;
      protectedValues.push(value);
      return token;
    };
    let converted = text
      .replace(/{{\s*[^{}]+\s*}}/g, protect)
      .replace(/https?:\/\/\S+/gi, protect);

    converted = target.includes('sinhala') || target.includes('si')
      ? this.convertCommonTemplatePhrases(converted, [
          ['Your BizTalk demo', 'ඔබගේ BizTalk demo'],
          ['Thanks for your interest in BizTalk!', 'BizTalk ගැන ඔබගේ උනන්දුවට ස්තුතියි!'],
          ['Thanks for your interest', 'ඔබගේ උනන්දුවට ස්තුතියි'],
          ['Your demo is booked for', 'ඔබගේ demo එක වෙන් කර ඇත'],
          ['Please reply if you need to change the time.', 'වේලාව වෙනස් කිරීමට අවශ්‍ය නම් කරුණාකර reply කරන්න.'],
          ['Shared inbox for your business', 'ඔබේ ව්‍යාපාරය සඳහා shared inbox'],
          ['Confirm', 'තහවුරු කරන්න'],
          ['Reschedule', 'නැවත වේලාවක් තෝරන්න'],
          ['Visit website', 'වෙබ් අඩවිය බලන්න'],
          ['Hi', 'ආයුබෝවන්'],
          ['Hello', 'ආයුබෝවන්'],
          ['Thank you', 'ස්තුතියි'],
          ['Thank you.', 'ස්තුතියි.'],
        ])
      : target.includes('tamil') || target.includes('ta')
        ? this.convertCommonTemplatePhrases(converted, [
            ['Your BizTalk demo', 'உங்கள் BizTalk demo'],
            ['Thanks for your interest in BizTalk!', 'BizTalk பற்றிய உங்கள் ஆர்வத்திற்கு நன்றி!'],
            ['Thanks for your interest', 'உங்கள் ஆர்வத்திற்கு நன்றி'],
            ['Your demo is booked for', 'உங்கள் demo பதிவு செய்யப்பட்டுள்ளது'],
            ['Please reply if you need to change the time.', 'நேரத்தை மாற்ற வேண்டுமெனில் reply செய்யவும்.'],
            ['Shared inbox for your business', 'உங்கள் வணிகத்திற்கான shared inbox'],
            ['Confirm', 'உறுதிப்படுத்து'],
            ['Reschedule', 'மீண்டும் திட்டமிடு'],
            ['Visit website', 'வலைத்தளத்தைப் பாருங்கள்'],
            ['Hi', 'வணக்கம்'],
            ['Hello', 'வணக்கம்'],
            ['Thank you', 'நன்றி'],
            ['Thank you.', 'நன்றி.'],
          ])
        : converted;

    protectedValues.forEach((value, index) => {
      converted = converted.replace(new RegExp(`__BT_SAFE_${index}__`, 'g'), value);
    });
    return converted;
  }

  private convertCommonTemplatePhrases(text: string, dictionary: Array<[string, string]>): string {
    return dictionary.reduce((current, [source, replacement]) => {
      return current.replace(new RegExp(this.escapeRegExp(source), 'gi'), replacement);
    }, text);
  }

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  async sendConversationTemplate(user: AuthenticatedUser, conversationId: number, templateId: number, custom: SendMessageTemplateDto) {
    await this.assertConversationAccess(user, conversationId);
    const conversation = await this.findConversationForCompany(conversationId, user.company_id);
    if (!conversation?.channelUser) throw new NotFoundException('Conversation not found.');
    const channelUser = conversation.channelUser;
    const platform = channelUser.platform?.toLowerCase() === 'facebook' ? 'messenger' : channelUser.platform?.toLowerCase();
    if (platform !== 'messenger' && platform !== 'instagram') throw new BadRequestException('Social templates are only available for Messenger and Instagram.');
    const template = await this.messageTemplateRepository.findOne({ where: { id: templateId, company_id: user.company_id } });
    if (!template || !template.platforms.includes(platform)) throw new BadRequestException('This template is not available for the selected channel.');
    const rawBody = custom.body?.trim() || template.body;
    const rawTitle = custom.title?.trim() || template.title || template.name;
    const imageUrl = custom.image_url?.trim() || template.image_url || undefined;
    const targetLanguage = await this.resolveConversationTemplateLanguage(conversation);
    const title = this.convertTemplateTextForLanguage(rawTitle, targetLanguage);
    const body = this.convertTemplateTextForLanguage(rawBody, targetLanguage);
    const buttons = (custom.buttons?.length ? custom.buttons : template.buttons).slice(0, 3).map((button) => ({
      ...button,
      label: this.convertTemplateTextForLanguage(button.label, targetLanguage),
    }));
    const element: Record<string, unknown> = { title, subtitle: body };
    if (imageUrl) element.image_url = imageUrl;
    if (buttons.length) element.buttons = buttons.map(button => button.url
      ? { type: 'web_url', title: button.label, url: button.url }
      : { type: 'postback', title: button.label, payload: button.payload || button.label });
    const providerMessageId = await this.postSocialMessage(user.company_id, platform, channelUser.source_account_id, channelUser.external_user_id, {
      attachment: { type: 'template', payload: { template_type: 'generic', elements: [element] } },
    });
    const saved = await this.messageRepository.save(this.messageRepository.create({
      conversation_id: conversationId, direction: 'outbound', message_type: imageUrl ? 'image' : 'text', platform,
      provider_message_id: providerMessageId, content: `${title}\n${body}`, media_url: imageUrl || null, source: 'template',
    }));
    conversation.last_message_at = new Date(); await this.conversationRepository.save(conversation);
    return { message: saved };
  }
  async sendConversationMessage(
    user: AuthenticatedUser,
    conversationId: number,
    text: string,
    replyToMessageId?: number,
    confirmRisk = false,
  ) {
    await this.assertConversationAccess(user, conversationId);
    const trimmed = text.trim();
    if (!trimmed) {
      throw new BadRequestException('Message text is required.');
    }

    const conversation = await this.findConversationForCompany(
      conversationId,
      user.company_id,
    );

    if (!conversation) {
      throw new NotFoundException('Conversation not found.');
    }

    const company = await this.getCompanyForUser(user);
    // any company admin (not only the owner) may answer every chat; agents only their own
    const isAdmin =
      (company != null && this.managesAll(user, company)) || String(user.role ?? '').toLowerCase() === 'admin';
    if (
      !isAdmin &&
      Number(conversation.assigned_agent_id) !== Number(user.id)
    ) {
      throw new ForbiddenException('You do not have access to this conversation.');
    }

    const channelUser = conversation.channelUser;
    if (!channelUser) {
      throw new BadRequestException('Conversation has no linked channel user.');
    }

    // reply to (quote) an earlier message of THIS chat
    const quoted = replyToMessageId
      ? await this.messageRepository.findOne({ where: { id: replyToMessageId, conversation_id: conversationId } })
      : null;
    if (replyToMessageId && !quoted) throw new BadRequestException('The message you are replying to was not found in this chat.');
    const quotedProviderId = quoted?.provider_message_id ? quoted.provider_message_id.split(':')[0] : null;

    const socialPlatform = channelUser.platform?.toLowerCase();
    await this.assertSafeToSend(user.company_id, conversationId, socialPlatform, channelUser.external_user_id, trimmed, confirmRisk);
    let providerMessageId: string | null = null;
    if (socialPlatform === 'tiktok') {
      providerMessageId = await this.sendTiktok(() => TiktokHook.sendText(
        { companyId: user.company_id, businessId: channelUser.source_account_id, conversationId: channelUser.external_user_id }, trimmed));
    } else if (socialPlatform === 'app') {
      providerMessageId = AppChatHook.send(user.company_id, channelUser.external_user_id);
    } else if (socialPlatform === 'telegram') {
      providerMessageId = await this.sendTiktok(() => TelegramHook.sendText(
        { companyId: user.company_id, botId: channelUser.source_account_id, chatId: channelUser.external_user_id }, trimmed));
    } else if (socialPlatform === 'messenger' || socialPlatform === 'facebook' || socialPlatform === 'instagram') {
      providerMessageId = await this.sendSocialConversationText(user.company_id, socialPlatform === 'facebook' ? 'messenger' : socialPlatform, channelUser.source_account_id, channelUser.external_user_id, trimmed);
    } else {
      const phone = this.normalizePhoneKey(channelUser.external_user_id);
      if (!phone) throw new BadRequestException('Invalid customer phone on this conversation.');
      providerMessageId = await this.sendCompanyWhatsappText(user.company_id, phone, trimmed,
        quotedProviderId ? { replyTo: { providerId: quotedProviderId, text: quoted?.content ?? null } } : {});
    }

    channelUser.manual_mode = true;
    channelUser.last_seen_at = new Date();
    await this.channelUserRepository.save(channelUser);

    const message = this.messageRepository.create({
      conversation_id: conversationId,
      direction: 'outbound',
      message_type: 'text',
      platform: channelUser.platform || 'whatsapp',
      content: trimmed,
      source: isAdmin ? 'admin' : 'agent', sender_user_id: Number(user.id),
      provider_message_id: providerMessageId,
      delivery_status: providerMessageId ? 'sent' : null,
      reply_to_message_id: quoted?.id ?? null,
      reply_to_provider_id: quotedProviderId,
      reply_to_text: quoted ? String(quoted.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 500) || null : null,
    });
    const saved = await this.messageRepository.save(message);

    conversation.last_message_at = new Date();
    await this.conversationRepository.save(conversation);

    return { message: saved };
  }

  private normalizeUploadedMediaFile(file: {
    buffer?: Buffer | Uint8Array;
    mimetype?: string;
    originalname?: string;
    size?: number;
    path?: string;
  } | null | undefined): {
    buffer: Buffer;
    mimetype: string;
    originalname: string;
    size: number;
  } {
    if (!file) {
      throw new BadRequestException(
        'Media file is required. Attach an image or file and try again.',
      );
    }

    let buffer: Buffer | null = null;
    if (Buffer.isBuffer(file.buffer)) {
      buffer = file.buffer;
    } else if (file.buffer instanceof Uint8Array) {
      buffer = Buffer.from(file.buffer);
    } else if (file.path && existsSync(file.path)) {
      buffer = readFileSync(file.path);
    }

    if (!buffer?.length) {
      throw new BadRequestException(
        'Media file is required. Attach an image or file and try again.',
      );
    }

    const maxBytes = 16 * 1024 * 1024;
    const size = file.size ?? buffer.length;
    if (size > maxBytes || buffer.length > maxBytes) {
      throw new BadRequestException('Media file is too large (max 16MB).');
    }

    return {
      buffer,
      mimetype: (file.mimetype || 'application/octet-stream').trim(),
      originalname: (file.originalname || 'file').trim() || 'file',
      size,
    };
  }

  async sendConversationMedia(
    user: AuthenticatedUser,
    conversationId: number,
    file: {
      buffer?: Buffer | Uint8Array;
      mimetype?: string;
      originalname?: string;
      size?: number;
      path?: string;
    } | null | undefined,
    caption?: string,
  ) {
    const { conversation, channelUser, isAdmin } = await this.loadWritableConversation(user, conversationId);
    await this.assertSafeToSend(user.company_id, conversationId, channelUser.platform, channelUser.external_user_id, caption?.trim() || null, true);
    const uploaded = this.normalizeUploadedMediaFile(file);
    const mimetype = uploaded.mimetype.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const fileName = uploaded.originalname;
    const mediaType = this.resolveOutboundMediaType(mimetype);
    const trimmedCaption = caption?.trim() || '';
    const platform = this.normalizeChannelPlatform(channelUser.platform);

    if (platform === 'tiktok') {
      // TikTok: one JPG / PNG photo (max 3 MB) per message – checked before anything is stored
      if (mediaType !== 'image' || !/^image\/(jpe?g|png)$/.test(mimetype)) throw new BadRequestException('TikTok can only receive JPG or PNG photos.');
      if (uploaded.buffer.length > 3 * 1024 * 1024) throw new BadRequestException('TikTok photos must be smaller than 3 MB.');
    }
    if (platform === 'telegram') {
      // Telegram: photos up to 10 MB, every other file up to 50 MB
      const photo = mediaType === 'image' && /^image\/(jpe?g|png|webp)$/.test(mimetype);
      if (uploaded.buffer.length > (photo ? 10 : 50) * 1024 * 1024) throw new BadRequestException(photo ? 'Telegram photos must be smaller than 10 MB.' : 'Telegram files must be smaller than 50 MB.');
    }

    // Keep our own copy: the inbox can always show/download it, and Instagram needs a public URL.
    const storedKey = saveChatMedia(user.company_id, uploaded.buffer, mimetype, fileName);

    let providerMessageId: string | null = null;
    let tiktokCaptionId: string | null = null; // TikTok only: the caption is a message of its own
    if (platform === 'tiktok') {
      // the caption goes as its own message
      const target = { companyId: user.company_id, businessId: channelUser.source_account_id, conversationId: channelUser.external_user_id };
      providerMessageId = await this.sendTiktok(() => TiktokHook.sendImage(target, { buffer: uploaded.buffer, mimetype, fileName }));
      if (trimmedCaption) tiktokCaptionId = await this.sendTiktok(() => TiktokHook.sendText(target, trimmedCaption));
    } else if (platform === 'app') {
      providerMessageId = AppChatHook.send(user.company_id, channelUser.external_user_id);
    } else if (platform === 'telegram') {
      providerMessageId = await this.sendTiktok(() => TelegramHook.sendFile(
        { companyId: user.company_id, botId: channelUser.source_account_id, chatId: channelUser.external_user_id },
        { buffer: uploaded.buffer, mimetype, fileName, caption: trimmedCaption }));
    } else if (platform === 'instagram') {
      providerMessageId = await this.sendInstagramMedia(
        user.company_id, channelUser.source_account_id, channelUser.external_user_id, storedKey, mediaType, trimmedCaption,
      );
    } else if (platform === 'messenger') {
      providerMessageId = await this.sendMessengerMedia(
        user.company_id, channelUser.source_account_id, channelUser.external_user_id,
        { buffer: uploaded.buffer, mimetype, originalname: fileName }, trimmedCaption,
      );
    } else {
      const phone = this.normalizePhoneKey(channelUser.external_user_id);
      if (!phone) {
        throw new BadRequestException('Invalid customer phone on this conversation.');
      }
      providerMessageId = await this.sendCompanyWhatsappMedia(user.company_id, phone, {
        buffer: uploaded.buffer,
        mimetype,
        fileName,
        caption: trimmedCaption || undefined,
        mediaType,
      });
    }

    channelUser.manual_mode = true;
    channelUser.last_seen_at = new Date();
    await this.channelUserRepository.save(channelUser);

    // Row format the inbox understands:
    //   image → image,  audio → voice,  video/document → text row with the file
    //   documents keep their file name as content so a document card is shown.
    const saved = await this.messageRepository.save(
      this.messageRepository.create({
        conversation_id: conversationId,
        direction: 'outbound',
        message_type: mediaType === 'image' ? 'image' : mediaType === 'audio' ? 'voice' : 'text',
        platform: channelUser.platform || 'whatsapp',
        provider_message_id: providerMessageId,
        delivery_status: providerMessageId ? 'sent' : null,
        content: mediaType === 'document' ? fileName : (platform === 'tiktok' ? '' : trimmedCaption) || `[${mediaType}]`,
        media_url: storedKey,
        source: isAdmin ? 'admin' : 'agent', sender_user_id: Number(user.id),
      }),
    );
    if (platform === 'tiktok' && trimmedCaption) {
      await this.messageRepository.save(this.messageRepository.create({
        conversation_id: conversationId, direction: 'outbound', message_type: 'text', platform: 'tiktok',
        provider_message_id: tiktokCaptionId, delivery_status: tiktokCaptionId ? 'sent' : null, content: trimmedCaption,
        source: isAdmin ? 'admin' : 'agent', sender_user_id: Number(user.id),
      }));
    }

    conversation.last_message_at = new Date();
    await this.conversationRepository.save(conversation);
    return { message: saved };
  }

  /* ════════════════ New helpers (add inside BotAdminService) ════════════════ */

  private normalizeChannelPlatform(value: string | null | undefined): 'whatsapp' | 'messenger' | 'instagram' | 'tiktok' | 'telegram' | 'app' {
    const platform = String(value ?? '').toLowerCase();
    if (platform === 'app') return 'app';
    if (platform === 'tiktok') return 'tiktok';
    if (platform === 'telegram') return 'telegram';
    if (platform.includes('instagram')) return 'instagram';
    if (platform.includes('messenger') || platform.includes('facebook')) return 'messenger';
    return 'whatsapp';
  }

  /** Same access rules as sending a text message. */
  private async loadWritableConversation(user: AuthenticatedUser, conversationId: number) {
    await this.assertConversationAccess(user, conversationId);
    const conversation = await this.findConversationForCompany(conversationId, user.company_id);
    if (!conversation) {
      throw new NotFoundException('Conversation not found.');
    }
    const company = await this.getCompanyForUser(user);
    const isAdmin = company != null && this.managesAll(user, company);
    if (!isAdmin && Number(conversation.assigned_agent_id) !== Number(user.id)) {
      throw new ForbiddenException('You do not have access to this conversation.');
    }
    const channelUser = conversation.channelUser;
    if (!channelUser) {
      throw new BadRequestException('Conversation has no linked channel user.');
    }
    return { conversation, channelUser, isAdmin };
  }

  /** Instagram only accepts media by public URL → send a signed link to our stored copy. */
  private async sendInstagramMedia(
    companyId: number,
    accountId: string | null,
    recipientId: string,
    storedKey: string,
    mediaType: 'image' | 'document' | 'audio' | 'video',
    caption: string,
  ): Promise<string | null> {
    if (mediaType === 'document') {
      throw new BadRequestException('Instagram can only receive photos, videos and audio.');
    }
    const url = publicChatMediaUrl(storedKey, 60 * 60);
    if (!url) {
      throw new BadRequestException(
        'Set PUBLIC_API_BASE_URL on the server (your public https API address) so Instagram can download the file.',
      );
    }
    const messageId = await this.postSocialMessage(companyId, 'instagram', accountId, recipientId, {
      attachment: { type: mediaType, payload: { url } },
    });
    if (caption) {
      await this.postSocialMessage(companyId, 'instagram', accountId, recipientId, { text: caption });
    }
    return messageId;
  }

  /** Marks the chat read for the team and sends a read receipt (blue ticks) when something was unread. */
  /**
   * The assigned agent reading the chat clears THEIR unread count. Anyone else (the admin checking the chat) only
   * sets admin_last_read_at, so the agent still sees the messages as unread.
   */
  private async markConversationRead(conversation: BotConversation, companyId: number, readerId?: number): Promise<void> {
    const isAgent = readerId != null && conversation.assigned_agent_id != null && Number(conversation.assigned_agent_id) === Number(readerId);
    if (!isAgent) {
      await this.conversationRepository.update({ id: conversation.id }, { admin_last_read_at: new Date() });
      // nobody holds the chat: the admin is the one answering, so the customer may see it as read
      if (conversation.assigned_agent_id == null && (await this.countUnreadInboundMessages(conversation)) > 0) {
        await this.conversationRepository.update({ id: conversation.id }, { agent_last_read_at: new Date() });
        await this.sendReadReceipt(conversation, companyId);
      }
      return;
    }
    const unreadBefore = await this.countUnreadInboundMessages(conversation);
    await this.conversationRepository.update({ id: conversation.id }, { agent_last_read_at: new Date() });
    if (unreadBefore > 0) {
      await this.sendReadReceipt(conversation, companyId);
    }
  }

  private async sendReadReceipt(conversation: BotConversation, companyId: number): Promise<void> {
    const channelUser = conversation.channelUser;
    if (!channelUser) return;
    if (isTestPhone(channelUser.external_user_id)) return; // simulator chat
    const platform = this.normalizeChannelPlatform(channelUser.platform);
    try {
      if (platform === 'whatsapp') {
        const channel = await this.resolveCompanyWhatsappChannel(companyId, channelUser.external_user_id);
        const token = channel?.meta_access_token?.trim();
        const phoneNumberId = channel?.meta_phone_number_id?.trim();
        if (!this.isMetaWhatsappChannel(channel) || !token || !phoneNumberId) return;
        const lastInbound = await this.messageRepository
          .createQueryBuilder('m')
          .where('m.conversation_id = :id', { id: conversation.id })
          .andWhere("m.direction::text = 'inbound'")
          .andWhere("m.provider_message_id LIKE 'wamid.%'")
          .orderBy('m.id', 'DESC')
          .getOne();
        if (!lastInbound?.provider_message_id) return;
        await fetch(`https://graph.facebook.com/${this.metaGraphVersion()}/${phoneNumberId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: lastInbound.provider_message_id }),
          signal: AbortSignal.timeout(8000),
        });
        return;
      }
      if (platform === 'tiktok' || platform === 'telegram' || platform === 'app') return; // no "seen" to send (the app shows read itself)
      // Messenger / Instagram: "seen"
      const target = await this.getSocialReplyTarget(companyId, platform, channelUser.source_account_id);
      const version = process.env.META_GRAPH_API_VERSION?.trim() || 'v19.0';
      await fetch(`https://graph.facebook.com/${version}/${target.sendAccountId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${target.connection.page_access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: { id: channelUser.external_user_id }, sender_action: 'mark_seen' }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (error) {
      console.warn('Read receipt failed:', error instanceof Error ? error.message : error);
    }
  }

  /* ───── Location & contact: native WhatsApp cards, text fallback everywhere else ───── */

  async sendConversationLocation(user: AuthenticatedUser, conversationId: number, dto: SendLocationDto) {
    const name = dto.name?.trim() || 'Location';
    const address = dto.address?.trim() || '';
    // Stored in the format the inbox renders as a map card.
    const text = [`📍 ${name}`, address, `https://maps.google.com/?q=${dto.latitude},${dto.longitude}`]
      .filter(Boolean)
      .join('\n');
    return this.sendStructuredMessage(user, conversationId, text, {
      type: 'location',
      meta: { latitude: dto.latitude, longitude: dto.longitude, name, address: address || undefined },
      evolutionPath: 'sendLocation',
      evolutionBody: { name, address, latitude: dto.latitude, longitude: dto.longitude },
    });
  }

  async sendConversationContact(user: AuthenticatedUser, conversationId: number, dto: SendContactDto) {
    const digits = dto.phone.replace(/\D/g, '');
    const name = dto.name.trim();
    const text = `Contact: ${name}\nPhone: +${digits}${dto.company?.trim() ? `\nCompany: ${dto.company.trim()}` : ''}`;
    return this.sendStructuredMessage(user, conversationId, text, {
      type: 'contacts',
      meta: [{
        name: { formatted_name: name, first_name: name.split(' ')[0] || name },
        phones: [{ phone: `+${digits}`, type: 'CELL', wa_id: digits }],
        ...(dto.company?.trim() ? { org: { company: dto.company.trim() } } : {}),
      }],
      evolutionPath: 'sendContact',
      evolutionBody: { contact: [{ fullName: name, wuid: digits, phoneNumber: `+${digits}`, organization: dto.company?.trim() || undefined }] },
    });
  }

  private async sendStructuredMessage(
    user: AuthenticatedUser,
    conversationId: number,
    text: string,
    native: { type: 'location' | 'contacts'; meta: unknown; evolutionPath: string; evolutionBody: Record<string, unknown> },
  ) {
    const { conversation, channelUser, isAdmin } = await this.loadWritableConversation(user, conversationId);
    await this.assertSafeToSend(user.company_id, conversationId, channelUser.platform, channelUser.external_user_id, null);
    const platform = this.normalizeChannelPlatform(channelUser.platform);
    let providerMessageId: string | null = null;
    let sentNative = false;

    if (platform === 'whatsapp') {
      const phone = this.normalizePhoneKey(channelUser.external_user_id);
      if (!phone) {
        throw new BadRequestException('Invalid customer phone on this conversation.');
      }
      const result = await this.trySendWhatsappNative(user.company_id, phone, native);
      sentNative = result.ok;
      providerMessageId = result.messageId;
      if (!sentNative) {
        await this.sendCompanyWhatsappText(user.company_id, phone, text); // fallback: customer gets the text version
      }
    } else {
      providerMessageId = await this.sendSocialConversationText(
        user.company_id, platform, channelUser.source_account_id, channelUser.external_user_id, text,
      );
    }

    channelUser.manual_mode = true;
    channelUser.last_seen_at = new Date();
    await this.channelUserRepository.save(channelUser);

    const saved = await this.messageRepository.save(
      this.messageRepository.create({
        conversation_id: conversationId,
        direction: 'outbound',
        message_type: 'text',
        platform: channelUser.platform || 'whatsapp',
        provider_message_id: providerMessageId,
        delivery_status: providerMessageId ? 'sent' : null,
        content: text,
        source: isAdmin ? 'admin' : 'agent', sender_user_id: Number(user.id),
      }),
    );
    conversation.last_message_at = new Date();
    await this.conversationRepository.save(conversation);
    return { message: saved, native: sentNative };
  }

  /** Sends a real WhatsApp location/contact card (Meta Cloud API or Evolution). Never throws. */
  private async trySendWhatsappNative(
    companyId: number,
    phone: string,
    native: { type: 'location' | 'contacts'; meta: unknown; evolutionPath: string; evolutionBody: Record<string, unknown> },
  ): Promise<{ ok: boolean; messageId: string | null }> {
    if (isTestPhone(phone)) return { ok: true, messageId: testSendResult().messageId }; // simulator chat
    try {
      const channel = await this.resolveCompanyWhatsappChannel(companyId, phone);
      if (!channel) return { ok: false, messageId: null };

      if (this.isMetaWhatsappChannel(channel)) {
        const token = channel.meta_access_token?.trim();
        const phoneNumberId = channel.meta_phone_number_id?.trim();
        if (!token || !phoneNumberId) return { ok: false, messageId: null };
        const res = await fetch(`https://graph.facebook.com/${this.metaGraphVersion()}/${phoneNumberId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, type: native.type, [native.type]: native.meta }),
          signal: AbortSignal.timeout(15000),
        });
        const json = (await res.json().catch(() => ({}))) as { messages?: Array<{ id?: string }>; error?: { message?: string } };
        if (!res.ok) {
          console.warn(`WhatsApp native ${native.type} failed:`, json.error?.message ?? res.status);
          return { ok: false, messageId: null };
        }
        return { ok: true, messageId: json.messages?.[0]?.id ?? null };
      }

      const evolution = this.getEvolutionConfig();
      const base = (channel.evolution_api_base?.trim() || evolution.base || '').replace(/\/+$/, '');
      const instance = this.resolveEvolutionInstanceName(channel) || channel.instance_name?.trim() || '';
      const apikey = (channel.evaluation_whatsapp_key ?? evolution.secureKey)?.trim();
      if (!base || !instance || !apikey) return { ok: false, messageId: null };
      const res = await fetch(`${base}/message/${native.evolutionPath}/${encodeURIComponent(instance)}`, {
        method: 'POST',
        headers: { apikey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ number: phone, ...native.evolutionBody }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        console.warn(`Evolution ${native.evolutionPath} failed:`, res.status, await res.text().catch(() => ''));
        return { ok: false, messageId: null };
      }
      return { ok: true, messageId: null };
    } catch (error) {
      console.warn('Native WhatsApp send error:', error instanceof Error ? error.message : error);
      return { ok: false, messageId: null };
    }
  }

  /**
   * Owner feedback on a sales bot reply.
   * 👍 → the customer's question + this reply become a style example (the bot copies it for similar questions).
   * 👎 with a better reply → the better reply becomes the style example. 👎 alone → kept as a wrong reply the bot avoids.
   * Changing or removing the feedback removes the training row it made.
   */
  async setMessageFeedback(user: AuthenticatedUser, conversationId: number, messageId: number,
    rating: 'up' | 'down' | 'none', betterReply?: string) {
    await this.assertConversationAccess(user, conversationId);
    const conversation = await this.findConversationForCompany(conversationId, user.company_id);
    if (!conversation) throw new NotFoundException('Conversation not found.');
    const message = await this.messageRepository.findOne({ where: { id: messageId, conversation_id: conversationId } });
    const botSources = ['sales_bot', 'bot'];
    if (!message || message.direction !== 'outbound' || !botSources.includes(String(message.source ?? ''))) {
      throw new BadRequestException('Only replies sent by the bot can be rated.');
    }
    if (message.feedback_training_id) {
      await this.trainingRepository.delete({ id: message.feedback_training_id, company_id: user.company_id });
    }
    let trainingId: number | null = null;
    if (rating !== 'none') {
      // the bot's whole reply (it may be split into parts) and the customer messages it answered
      const before = await this.messageRepository.createQueryBuilder('m')
        .where('m.conversation_id = :conversationId AND m.id <= :id', { conversationId, id: message.id })
        .orderBy('m.id', 'DESC').limit(20).getMany();
      const after = await this.messageRepository.createQueryBuilder('m')
        .where('m.conversation_id = :conversationId AND m.id > :id', { conversationId, id: message.id })
        .orderBy('m.id', 'ASC').limit(5).getMany();
      const rows = [...before.reverse(), ...after];
      const at = rows.findIndex((row) => row.id === message.id);
      const isBot = (row: BotMessage) => row.direction === 'outbound' && botSources.includes(String(row.source ?? ''));
      let start = at;
      while (start > 0 && isBot(rows[start - 1])) start--;
      let end = at;
      while (end + 1 < rows.length && isBot(rows[end + 1])) end++;
      const reply = rows.slice(start, end + 1).map((row) => String(row.content ?? '').trim()).filter(Boolean).join('\n\n');
      const asked: string[] = [];
      for (let i = start - 1; i >= 0 && rows[i].direction === 'inbound'; i--) asked.unshift(String(rows[i].content ?? '').trim());
      const question = asked.filter(Boolean).join('\n').slice(0, 1000);
      const better = String(betterReply ?? '').trim();
      if (question && (rating === 'up' || reply || better)) {
        const saved = await this.trainingRepository.save(this.trainingRepository.create({
          company_id: user.company_id,
          category: rating === 'up' || better ? 'style' : 'avoid',
          question,
          answer: (rating === 'up' ? reply : better || reply).slice(0, 1500),
          language: 'auto',
          is_active: true,
        }));
        trainingId = saved.id;
      }
    }
    await this.messageRepository.update(message.id, {
      feedback: rating === 'none' ? null : rating,
      feedback_at: rating === 'none' ? null : new Date(),
      feedback_by: rating === 'none' ? null : Number(user.id) || null,
      feedback_training_id: trainingId,
    });
    return { id: message.id, feedback: rating === 'none' ? null : rating, training_id: trainingId };
  }

  async createTraining(user: AuthenticatedUser, payload: CreateBotTrainingDto) {
    await this.assertCompanyAccess(user);
    const item = this.trainingRepository.create({
      company_id: user.company_id,
      question: payload.question.trim(),
      answer: payload.answer.trim(),
      category: payload.category?.trim() ?? '',
      language: payload.language?.trim() ?? 'English',
      is_active: true,
      files: cleanTrainingFiles(Number(user.company_id), payload.files),
    });
    return this.trainingRepository.save(item);
  }

  /** A photo / MP4 video / PDF for an AI knowledge entry → { url, kind, name, mime, size } (saved with the entry). */
  uploadTrainingAttachment(user: AuthenticatedUser, file: { buffer: Buffer; originalname?: string } | undefined) {
    if (!file?.buffer) throw new BadRequestException('Choose a file.');
    return saveTrainingFile(Number(user.company_id), file);
  }

  /**
   * Business document (PDF / Word / text) → knowledge pieces the sales bot reads directly.
   * No AI call, so importing costs nothing; size is capped so the bot prompt stays small.
   */
  async uploadTrainingFile(user: AuthenticatedUser, file: any, category?: string, _content?: string) {
    await this.assertCompanyAccess(user);
    const text = await readDocumentText(file);
    const { pieces, truncated } = splitIntoPieces(text);
    const title = String(file.originalname ?? 'Document').replace(/\.[^/.]+$/, '').replace(/[-_]+/g, ' ').trim().slice(0, 120) || 'Document';
    const rows = pieces.map((answer, index) => this.trainingRepository.create({
      company_id: user.company_id,
      question: pieces.length > 1 ? `Document: ${title} (part ${index + 1} of ${pieces.length})` : `Document: ${title}`,
      answer,
      category: category?.trim() || 'Document',
      language: 'English',
      is_active: true,
    }));
    const saved = await this.trainingRepository.save(rows);
    return {
      document: title,
      entries: saved.length,
      characters: pieces.reduce((n, piece) => n + piece.length, 0),
      truncated,
      message: truncated
        ? `Added the first ${saved.length} parts of "${title}". The rest was skipped to keep AI replies fast and low-cost – split long documents or add the key points as Q&A.`
        : `Added "${title}" as ${saved.length} knowledge ${saved.length === 1 ? 'entry' : 'entries'}.`,
    };
  }

  async getTrainingHistory(user: AuthenticatedUser) {
    await this.assertCompanyAccess(user);
    const builder = this.trainingRepository
      .createQueryBuilder('training')
      .orderBy('training.created_at', 'DESC')
      .take(100);

    builder
      .where('training.company_id = :companyId', { companyId: user.company_id })
      .andWhere('training.is_active = true');

    return builder.getMany();
  }

  async updateTraining(user: AuthenticatedUser, id: number, payload: UpdateBotTrainingDto) {
    await this.assertCompanyAccess(user);
    const item = await this.trainingRepository.findOne({
      where: { id, company_id: user.company_id, is_active: true },
    });
    if (!item) throw new NotFoundException('Training item not found.');
    item.question = payload.question.trim();
    item.answer = payload.answer.trim();
    item.category = payload.category?.trim() ?? item.category;
    item.language = payload.language?.trim() ?? item.language;
    if (payload.files !== undefined) item.files = cleanTrainingFiles(Number(user.company_id), payload.files);
    return this.trainingRepository.save(item);
  }
  async deleteTraining(user: AuthenticatedUser, id: number) {
    await this.assertCompanyAccess(user);
    const item = await this.trainingRepository.findOne({
      where: { id, company_id: user.company_id },
    });
    if (!item) {
      throw new NotFoundException('Training item not found.');
    }

    item.is_active = false;
    await this.trainingRepository.save(item);
    return { id, removed: true };
  }

  /**
   * Orders page with pages + filters (search name / number / order no, status, agent, date range).
   * Each order also gets `repeat_orders`: the same customer's other orders within 24 hours (double-order check).
   * `scope` limits the rows (an agent: only his customers' orders).
   */
  private async orderPage(companyId: number, query: OrderListQuery,
    scope?: { sql: string; params: Record<string, unknown> }) {
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const size = Math.min(100, Math.max(10, Math.floor(Number(query.size) || 25)));
    const statuses = ['Pending', 'Waiting', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'];
    const base = () => {
      const qb = this.orderRepository.createQueryBuilder('o')
        .leftJoin('o.channelUser', 'channelUser')
        .where('CAST(o.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', { companyId });
      if (scope) qb.andWhere(scope.sql, scope.params);
      const term = String(query.q ?? '').trim().replace(/^#/, '');
      const find = chatSearch(term);
      if (/^\d{1,5}$/.test(term)) {
        // a short number: the order number, or a part of the phone
        qb.andWhere(`(COALESCE(o.order_no, o.id) = :orderNo OR o.customer_phone LIKE :part OR channelUser.external_user_id LIKE :part)`,
          { orderNo: Number(term), part: `%${term}%` });
      } else if (find) {
        qb.andWhere(`(o.customer_name ILIKE :findText OR o.customer_phone ILIKE :findText OR channelUser.display_name ILIKE :findText
            OR channelUser.external_user_id ILIKE :findText
            ${find.digits ? `OR regexp_replace(COALESCE(o.customer_phone, ''), '[^0-9]', '', 'g') LIKE :findDigits OR channelUser.external_user_id LIKE :findDigits` : ''})`,
        { findText: find.text, findDigits: find.digits });
      }
      // who changed the status: by=bot | <user id> (with a status: who confirmed / cancelled it)
      const by = String(query.by ?? '').trim();
      const byStatus = statuses.includes(String(query.status)) ? String(query.status) : null;
      if (by === 'bot' || /^\d+$/.test(by)) {
        qb.andWhere(`EXISTS (SELECT 1 FROM bot_order_status_history h WHERE h.order_id = "o"."id"
            ${byStatus ? 'AND CAST(h.status AS TEXT) = :byStatus' : ''}
            AND ${by === 'bot' ? "h.changed_by_user_id IS NULL AND h.changed_by_name = 'Bot'" : 'h.changed_by_user_id = :byUser'})`,
          { byStatus, byUser: by === 'bot' ? null : Number(by) });
      }
      // who made the order: bot / agent / admin
      if (['bot', 'agent', 'admin'].includes(String(query.made_by))) qb.andWhere('o.created_by = :madeBy', { madeBy: String(query.made_by) });
      // how the customer pays: bank = bank transfer / deposit, cod = everything else (cash on delivery)
      if (query.payment === 'bank') qb.andWhere(PAYMENT_IS_BANK_SQL);
      else if (query.payment === 'cod') qb.andWhere(`NOT ${PAYMENT_IS_BANK_SQL}`);
      const agent = String(query.agent ?? '').trim();
      if (agent === 'none') qb.andWhere('o.agent_id IS NULL');
      else if (/^\d+$/.test(agent)) qb.andWhere('o.agent_id = :filterAgent', { filterAgent: Number(agent) });
      const day = (value?: string) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? '')) ? String(value) : null);
      const localDay = `((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Colombo')::date`;
      if (day(query.from)) qb.andWhere(`${localDay} >= CAST(:fromDay AS date)`, { fromDay: day(query.from) });
      if (day(query.to)) qb.andWhere(`${localDay} <= CAST(:toDay AS date)`, { toDay: day(query.to) });
      return qb;
    };

    // counts per status (with the other filters) for the status tabs
    const countRows: Array<{ status: string; n: string }> = await base()
      .select('o.status', 'status').addSelect('COUNT(*)', 'n').groupBy('o.status').getRawMany();
    const counts: Record<string, number> = { All: 0 };
    for (const row of countRows) { counts[row.status] = Number(row.n); counts.All += Number(row.n); }

    const listQb = base();
    if (statuses.includes(String(query.status))) listQb.andWhere('o.status = :status', { status: query.status });
    const total = statuses.includes(String(query.status)) ? counts[String(query.status)] ?? 0 : counts.All;
    const idRows: Array<{ id: string }> = await listQb.select('o.id', 'id')
      .orderBy('o.id', 'DESC').offset((page - 1) * size).limit(size).getRawMany();
    const ids = idRows.map((row) => Number(row.id));
    const rows = ids.length
      ? await this.orderRepository.find({ where: { id: In(ids) }, relations: ['channelUser', 'items', 'statusHistory'], order: { id: 'DESC' } })
      : [];

    // the same customer's other orders within 24 hours of each order (not cancelled)
    const repeats = new Map<number, Array<{ id: number; order_no: number | null; created_at: Date; status: string }>>();
    if (ids.length) {
      const pairs: Array<{ order_id: string; id: string; order_no: number | null; created_at: Date; status: string }> = await this.orderRepository.query(
        `SELECT a.id AS order_id, b.id, b.order_no, b.created_at, b.status
           FROM bot_order a JOIN bot_order b ON b.bot_channel_user_id = a.bot_channel_user_id AND b.company_id = a.company_id AND b.id <> a.id
          WHERE a.id = ANY($1::int[]) AND b.status <> 'Cancelled' AND a.status <> 'Cancelled'
            AND b.created_at BETWEEN a.created_at - INTERVAL '24 hours' AND a.created_at + INTERVAL '24 hours'
          ORDER BY b.id DESC`, [ids]).catch(() => []);
      for (const pair of pairs) {
        const list = repeats.get(Number(pair.order_id)) ?? [];
        list.push({ id: Number(pair.id), order_no: pair.order_no, created_at: pair.created_at, status: pair.status });
        repeats.set(Number(pair.order_id), list);
      }
    }
    const items = (await this.withConversationIds(companyId, rows)).map((order) => ({ ...order, repeat_orders: repeats.get(Number(order.id)) ?? [] }));
    return { items, total, page, size, counts };
  }

  async getOrders(user: AuthenticatedUser, query?: OrderListQuery) {
    await this.assertManagerAccess(user);
    if (query?.page) return this.orderPage(Number(user.company_id), query);
    const orders = await this.orderRepository.find({
      where: { company_id: user.company_id },
      relations: ['channelUser', 'items', 'statusHistory'],
      order: { id: 'DESC' },
      take: 100,
    });
    return this.withConversationIds(Number(user.company_id), orders);
  }

  /** Each order gets the customer's chat (their latest conversation), so the Orders page can open it. */
  private async withConversationIds<T extends { bot_channel_user_id?: number | null }>(companyId: number, orders: T[]) {
    const ids = Array.from(new Set(orders.map((o) => Number(o.bot_channel_user_id)).filter((id) => id > 0)));
    if (!ids.length) return orders.map((o) => ({ ...o, conversation_id: null as number | null }));
    const rows: Array<{ user_id: string; id: string }> = await this.orderRepository.manager.query(
      `SELECT DISTINCT ON (c.bot_channel_user_id) c.bot_channel_user_id AS user_id, c.id FROM bot_conversation c
         JOIN bot_channel_user u ON u.id = c.bot_channel_user_id
        WHERE u.company_id = $1 AND c.bot_channel_user_id = ANY($2::int[]) ORDER BY c.bot_channel_user_id, c.id DESC`,
      [companyId, ids]).catch(() => []);
    const chat = new Map(rows.map((r) => [Number(r.user_id), Number(r.id)]));
    return orders.map((o) => ({ ...o, conversation_id: chat.get(Number(o.bot_channel_user_id)) ?? null }));
  }

  /**
   * Orders for clients currently assigned to this agent (pending/active chats only).
   * Does not change admin order listing or mutations.
   */
  async getAgentOrders(user: AuthenticatedUser, query?: OrderListQuery) {
    const agentId = Number(user.id);
    const companyId = Number(user.company_id);
    if (!Number.isFinite(companyId) || companyId <= 0) {
      throw new ForbiddenException('Company not found.');
    }

    const dbUser = await this.userRepository.findOne({ where: { id: agentId } });
    if (!dbUser || Number(dbUser.company_id) !== companyId) {
      throw new ForbiddenException('Agent company mismatch.');
    }

    const channelUserIds = await this.agentClientIds(companyId, agentId);

    // orders of my current clients + orders I took whose customer is not another agent's now
    // (one order is shown to ONE agent: when the customer moved to another agent, the order moves with him)
    const notOtherAgents = `NOT EXISTS (SELECT 1 FROM bot_conversation oc
        WHERE oc.bot_channel_user_id = o.bot_channel_user_id
          AND oc.id = (SELECT MAX(oc2.id) FROM bot_conversation oc2 WHERE oc2.bot_channel_user_id = o.bot_channel_user_id)
          AND oc.assigned_agent_id IS NOT NULL AND CAST(oc.assigned_agent_id AS BIGINT) <> CAST(:agentId AS BIGINT))`;
    if (query?.page) {
      return this.orderPage(companyId, query, {
        sql: channelUserIds.length
          ? `(o.bot_channel_user_id IN (:...channelUserIds) OR (o.agent_id = :agentId AND ${notOtherAgents}))`
          : `(o.agent_id = :agentId AND ${notOtherAgents})`,
        params: { channelUserIds, agentId },
      });
    }
    return this.orderRepository
      .createQueryBuilder('o')
      .leftJoinAndSelect('o.channelUser', 'channelUser')
      .leftJoinAndSelect('o.items', 'items')
      .leftJoinAndSelect('o.statusHistory', 'statusHistory')
      .where('CAST(o.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .andWhere(channelUserIds.length
        ? `(o.bot_channel_user_id IN (:...channelUserIds) OR (o.agent_id = :agentId AND ${notOtherAgents}))`
        : `(o.agent_id = :agentId AND ${notOtherAgents})`, {
        channelUserIds, agentId,
      })
      .orderBy('o.id', 'DESC')
      .take(100)
      .getMany()
      .then((orders) => this.withConversationIds(companyId, orders));
  }

  async createOrder(user: AuthenticatedUser, payload: CreateBotOrderDto) {
    const companyId = this.requireUserCompanyId(user);
    const company = await this.getCompanyForUser(user);
    if (!company || Number(company.id) !== companyId) {
      throw new ForbiddenException('Company not found.');
    }
    const isAdmin = this.managesAll(user, company);

    // Verify channel user exists and belongs to this company
    const channelUser = await this.channelUserRepository
      .createQueryBuilder('channelUser')
      .where('channelUser.id = :channelUserId', {
        channelUserId: payload.bot_channel_user_id,
      })
      .andWhere(
        'CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)',
        { companyId },
      )
      .getOne();

    if (!channelUser) {
      throw new NotFoundException('Channel user not found.');
    }

    // Agents may only create orders for clients currently assigned to them.
    if (!isAdmin) {
      const assigned = await this.conversationRepository
        .createQueryBuilder('c')
        .where('c.bot_channel_user_id = :channelUserId', {
          channelUserId: channelUser.id,
        })
        .andWhere(
          'CAST(c.assigned_agent_id AS BIGINT) = CAST(:agentId AS BIGINT)',
          { agentId: Number(user.id) },
        )
        .andWhere('LOWER(c.status) IN (:...statuses)', {
          statuses: ['pending', 'active'],
        })
        .getOne();
      if (!assigned) {
        throw new ForbiddenException(
          'You can only create orders for clients currently assigned to you.',
        );
      }
    }

    if (!payload.items?.length) {
      throw new BadRequestException('Add at least one order item.');
    }

    // Create order
    const order = this.orderRepository.create({
      company_id: companyId,
      bot_channel_user_id: payload.bot_channel_user_id,
      customer_name: payload.customer_name ?? '',
      customer_phone: payload.customer_phone ?? '',
      address: payload.address || null,
      status: 'Pending',
      total_amount: 0,
    });

    const savedOrder = await this.orderRepository.save(order);
    await fillOrderNo(this.orderRepository, savedOrder);

    // Create order items and calculate total
    let totalAmount = 0;
    const items: BotOrderItem[] = [];

    for (const itemPayload of payload.items) {
      const unitPrice = itemPayload.unit_price ?? 0;
      const totalPrice = itemPayload.quantity * unitPrice;
      totalAmount += totalPrice;

      const item = this.orderItemRepository.create({
        order_id: savedOrder.id,
        product_name: itemPayload.product_name,
        variant_text: itemPayload.variant_text || null,
        quantity: itemPayload.quantity,
        unit_price: unitPrice,
        total_price: totalPrice,
      });

      items.push(await this.orderItemRepository.save(item));
    }

    // Update order with total amount
    savedOrder.total_amount = totalAmount;
    await this.orderRepository.save(savedOrder);

    // Create initial status history
    await this.orderStatusHistoryRepository.save(
      this.orderStatusHistoryRepository.create({
        order_id: savedOrder.id,
        status: 'Pending',
        message: 'Order created and pending confirmation.',
      }),
    );

    return {
      order: { ...savedOrder, items },
      message: 'Order created successfully.',
    };
  }

  async updateOrderStatus(
    user: AuthenticatedUser,
    id: number,
    payload: UpdateOrderStatusDto,
  ) {
    const note = String(payload.note ?? '').trim();
    // a person cancelling must say why (the team and the owner see it on the order)
    if (payload.status === 'Cancelled' && !note) throw new BadRequestException('Write why the order is cancelled.');
    const order = await this.findOrderForActor(user, id, ['channelUser', 'items']);
    const before = order.status;
    order.status = payload.status;
    const actor = await this.userRepository.findOne({ where: { id: Number(user.id) } });
    const actorName = (actor?.name || '').trim() || `User #${user.id}`;
    if (payload.status === 'Cancelled') {
      order.admin_note = [order.admin_note?.trim(), `❌ Cancelled by ${actorName}: ${note}`].filter(Boolean).join('\n').slice(0, 2000);
    }
    const saved = await this.orderRepository.save(order);
    if (before !== saved.status) await this.stock?.syncOrderSafe(saved.id);
    await this.activity?.log(user, { action: 'order_status', entity: 'order', entity_id: saved.id,
      summary: `Order #${orderNo(saved)}: status ${before} → ${saved.status}`, details: { from: before, to: saved.status } });
    const message = await this.renderOrderStatusMessage(user.company_id, saved, actorName);
    await this.orderStatusHistoryRepository.save(
      this.orderStatusHistoryRepository.create({
        order_id: saved.id,
        status: saved.status,
        message,
        changed_by_user_id: Number(user.id) || null,
        changed_by_name: actorName.slice(0, 120),
        note: note || null,
      }),
    );
    if (payload.notify_customer !== false) await this.sendCustomerMessage(user.company_id, saved.channelUser, message);
    return { order: saved, message: payload.notify_customer === false ? null : message };
  }

  async getStatusTemplates(user: AuthenticatedUser) {
    await this.assertManagerAccess(user);
    const existing = await this.orderStatusTemplateRepository.find({
      where: { company_id: user.company_id },
      order: { status: 'ASC' },
    });
    const map = new Map(existing.map((item) => [item.status, item]));
    return Object.entries(this.defaultStatusTemplates).map(([status, template]) => ({
      status,
      template: map.get(status as BotOrderStatus)?.template ?? template,
    }));
  }

  async updateStatusTemplate(
    user: AuthenticatedUser,
    payload: UpdateStatusTemplateDto,
  ) {
    await this.assertManagerAccess(user);
    let template = await this.orderStatusTemplateRepository.findOne({
      where: { company_id: user.company_id, status: payload.status },
    });
    if (!template) {
      template = this.orderStatusTemplateRepository.create({
        company_id: user.company_id,
        status: payload.status,
      });
    }
    template.template = payload.template.trim();
    return this.orderStatusTemplateRepository.save(template);
  }

  private async renderOrderStatusMessage(companyId: number, order: BotOrder, agentName?: string) {
    const template = await this.orderStatusTemplateRepository.findOne({
      where: { company_id: companyId, status: order.status },
    });
    const raw = template?.template ?? this.defaultStatusTemplates[order.status];
    return raw
      .replace(/\{orderId\}/g, String(orderNo(order)))
      .replace(/\{status\}/g, order.status)
      .replace(/\{total\}/g, String(order.total_amount))
      .replace(/\{customerName\}/g, order.customer_name || 'customer')
      .replace(/\{invoiceUrl\}/g, order.invoice_url || '')
      // the team member who changed the status (e.g. "Confirmed by {agentName}")
      .replace(/\{agentName\}/g, agentName || 'our team');
  }

  private async sendWhatsappStatusMessage(
    companyId: number,
    phone: string | undefined,
    message: string,
  ) {
    const cleanedPhone = String(phone ?? '').replace(/\D/g, '');
    if (!cleanedPhone) {
      return false;
    }
    if (isTestPhone(cleanedPhone)) return true; // simulator chat: never sent to WhatsApp

    const channel = await this.resolveCompanyWhatsappChannel(companyId, cleanedPhone);
    if (!channel) {
      return false;
    }

    if (channel.provider_type === 'meta') {
      const phoneNumberId = channel.meta_phone_number_id?.trim();
      const accessToken = channel.meta_access_token?.trim();
      if (!phoneNumberId || !accessToken) {
        return false;
      }

      const pdfMatch = message.match(/https?:\/\/[^\s<>"]+\.pdf/i);
      const hasPdf = !!pdfMatch;
      const pdfUrl = hasPdf ? pdfMatch[0] : null;
      const graphVersion =
        process.env.META_GRAPH_API_VERSION?.trim() || 'v22.0';

      try {
        let payload: Record<string, unknown>;
        if (hasPdf && pdfUrl) {
          const cleanMessage = message.replace(pdfUrl, '').trim();
          payload = {
            messaging_product: 'whatsapp',
            to: cleanedPhone,
            type: 'document',
            document: {
              link: pdfUrl,
              filename: `invoice_${pdfUrl.split('/').pop() || 'order'}.pdf`,
              caption: cleanMessage || undefined,
            },
          };
        } else {
          payload = {
            messaging_product: 'whatsapp',
            to: cleanedPhone,
            type: 'text',
            text: { body: message },
          };
        }

        const response = await fetch(
          `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          },
        );
        return response.ok;
      } catch (error) {
        console.error('Failed to send order status WhatsApp message via Meta:', error);
        return false;
      }
    }

    const evolution = this.getEvolutionConfig();
    const base = (
      channel.evolution_api_base?.trim() ||
      evolution.base ||
      ''
    ).replace(/\/+$/, '');
    const instance = channel.instance_name?.trim();
    const apikey = (channel.evaluation_whatsapp_key ?? evolution.secureKey)?.trim();

    if (!base || !instance || !apikey) {
      return false;
    }

    try {
      const response = await fetch(
        `${base}/message/sendText/${encodeURIComponent(instance)}`,
        {
          method: 'POST',
          headers: {
            apikey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            number: cleanedPhone,
            text: message,
            delay: 1200,
          }),
        },
      );
      return response.ok;
    } catch (error) {
      console.error('Failed to send WhatsApp message via Evolution:', error);
      return false;
    }
  }

  async sendOrderInvoice(user: AuthenticatedUser, id: number) {
    await this.findOrderForActor(user, id);
    return this.sendInvoiceForCompany(user.company_id, id);
  }

  /**
   * Creates the invoice PDF and sends it to the customer as a real file on their channel
   * (WhatsApp document, Messenger file, Instagram link). Also used by the sales bot.
   */
  async sendInvoiceForCompany(companyId: number, id: number) {
    const order = await this.orderRepository.findOne({
      where: { id, company_id: companyId },
      relations: ['channelUser', 'items'],
    });

    if (!order) {
      throw new NotFoundException('Order not found.');
    }

    const company = await this.companyRepository.findOne({ where: { id: companyId } });

    const invoice = await this.writeInvoicePdf(order, company);
    order.invoice_url = invoice.url;
    const saved = await this.orderRepository.save(order);

    const caption = `Invoice for order #${orderNo(saved)}\nTotal: ${this.formatMoney(saved.total_amount)}`;
    const sent = await this.sendCustomerFile(companyId, saved.channelUser, {
      buffer: invoice.buffer, mimetype: 'application/pdf', fileName: invoice.fileName, url: invoice.url, caption,
    });

    await this.orderStatusHistoryRepository.save(
      this.orderStatusHistoryRepository.create({
        order_id: saved.id,
        status: saved.status,
        message: sent ? 'Invoice PDF sent to customer.' : 'Invoice generated, but sending it failed.',
      }),
    );
    if (sent && saved.channelUser) await this.logInvoiceMessage(saved.channelUser.id, saved.channelUser.platform, `📄 Invoice for order #${orderNo(saved)} (PDF)`);

    return {
      order: saved,
      invoice_url: invoice.url,
      sent,
      message: sent
        ? 'Invoice sent to customer.'
        : 'Invoice generated, but sending it failed. Check the channel connection.',
    };
  }

  /**
   * Booking invoice / confirmation PDF (like the order invoice): service, date and time, price, customer.
   * Sent as a file on the customer's channel. Used by the sales bot and the Bookings page.
   */
  async sendBookingInvoiceForCompany(companyId: number, bookingId: number) {
    const bookings = this.orderRepository.manager.getRepository(BotBooking);
    const booking = await bookings.findOne({ where: { id: bookingId, company_id: companyId } });
    if (!booking) throw new NotFoundException('Booking not found.');
    // the chat customer of this booking (bookings added by hand: found by the phone number)
    const channelUser = booking.bot_channel_user_id
      ? await this.channelUserRepository.findOne({ where: { id: booking.bot_channel_user_id } })
      : booking.customer_phone
        ? await this.channelUserRepository.findOne({ where: { company_id: companyId, platform: 'whatsapp', external_user_id: booking.customer_phone.replace(/\D/g, '') } })
        : null;
    if (booking.price == null && booking.service_id) {
      const [service] = await this.orderRepository.query('SELECT price, duration_min FROM bot_service WHERE id = $1 AND company_id = $2', [booking.service_id, companyId]) as Array<{ price: string; duration_min: number | null }>;
      if (service) {
        booking.price = Number(service.price) || null;
        booking.duration_min = booking.duration_min ?? service.duration_min ?? null;
      }
    }
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    const fileName = `booking-${booking.id}.pdf`;
    const buffer = await renderInvoicePdf(this.bookingInvoiceDoc(booking, company, channelUser))
      .catch(() => Buffer.from(this.buildSimplePdf(this.buildBookingInvoiceLines(booking, company, channelUser))));
    const key = saveChatMedia(companyId, buffer, 'application/pdf', fileName);
    const url = publicChatMediaUrl(key, 90 * 24 * 3600) ?? '';
    booking.invoice_url = url || null;
    await bookings.save(booking);

    const caption = `Booking #${booking.id}: ${booking.service_name}, ${booking.date} ${booking.time}`.trim()
      + (booking.price ? `\nPrice: ${this.formatMoney(booking.price)}` : '');
    const sent = channelUser ? await this.sendCustomerFile(companyId, channelUser, { buffer, mimetype: 'application/pdf', fileName, url: url || null, caption }) : false;
    if (sent && channelUser) await this.logInvoiceMessage(channelUser.id, channelUser.platform, `📄 Booking #${booking.id} (PDF)`);
    return { booking_id: booking.id, invoice_url: url, sent, message: sent ? 'Booking invoice sent to customer.' : 'Booking invoice created, but sending it failed. Check the channel connection.' };
  }

  private buildBookingInvoiceLines(booking: BotBooking, company: Company | null, channelUser: BotChannelUser | null) {
    const companyDetails = [
      company?.address?.trim(),
      company?.phone?.trim() ? `Phone: ${company.phone.trim()}` : '',
      company?.email?.trim() ? `Email: ${company.email.trim()}` : '',
    ].filter((detail): detail is string => Boolean(detail));
    const status = { requested: 'Requested (the team will confirm the time)', confirmed: 'Confirmed', done: 'Done', cancelled: 'Cancelled' }[booking.status] ?? booking.status;
    return [
      company?.name?.trim() || 'Booking',
      ...companyDetails,
      '============================================================',
      `BOOKING #${booking.id}`,
      `Issued : ${this.formatDate(new Date())}`,
      `Status : ${status}`,
      '',
      'CUSTOMER',
      `Name    : ${booking.customer_name || channelUser?.display_name || '-'}`,
      `Phone   : ${booking.customer_phone || '-'}`,
      '',
      'APPOINTMENT',
      '------------------------------------------------------------',
      `Service : ${booking.service_name}`,
      `Date    : ${booking.date || '-'}`,
      `Time    : ${booking.time || '-'}${booking.duration_min ? ` (${booking.duration_min} min)` : ''}`,
      '------------------------------------------------------------',
      `${'TOTAL'.padEnd(49)}${(booking.price != null ? this.formatMoney(booking.price) : 'to be confirmed').padStart(10)}`,
      '============================================================',
      '',
      'Thank you for your booking.',
    ];
  }

  /** Shows the invoice in the chat history of the customer's latest conversation. */
  private async logInvoiceMessage(channelUserId: number, platform: string | null | undefined, content: string) {
    if (platform === 'app') return; // customer app: the PDF itself is already a message in the chat
    const conversation = await this.conversationRepository.findOne({
      where: { bot_channel_user_id: channelUserId },
      order: { id: 'DESC' },
    });
    if (!conversation) return;
    await this.messageRepository.save(this.messageRepository.create({
      conversation_id: conversation.id, direction: 'outbound', message_type: 'text',
      platform: platform || 'whatsapp', content, source: 'agent',
    })).catch(() => undefined);
  }

  /** Customer app: order messages / invoices are saved into the customer's app chat (that is the delivery). */
  private async saveAppChatMessage(companyId: number, externalUserId: string, text: string, file: { buffer: Buffer; mimetype: string; fileName: string } | null): Promise<boolean> {
    const channelUser = await this.channelUserRepository.findOne({ where: { company_id: companyId, platform: 'app', external_user_id: externalUserId } });
    if (!channelUser) return false;
    const conversation = await this.conversationRepository.findOne({ where: { bot_channel_user_id: channelUser.id }, order: { id: 'DESC' } });
    if (!conversation) return false;
    const mediaKey = file ? saveChatMedia(companyId, file.buffer, file.mimetype, file.fileName) : null;
    await this.messageRepository.save(this.messageRepository.create({
      conversation_id: conversation.id, direction: 'outbound', message_type: file && file.mimetype.startsWith('image/') ? 'image' : 'text', platform: 'app',
      provider_message_id: AppChatHook.send(companyId, externalUserId), delivery_status: 'sent',
      content: file ? [file.fileName, text].filter(Boolean).join('\n') : text, media_url: mediaKey, source: 'agent',
    }));
    conversation.last_message_at = new Date();
    await this.conversationRepository.save(conversation);
    return true;
  }

  /** Sends a file (e.g. invoice PDF) on the customer's channel; falls back to the link as text. */
  private async sendCustomerFile(
    companyId: number,
    channelUser: Pick<BotChannelUser, 'platform' | 'external_user_id' | 'source_account_id'> | null | undefined,
    file: { buffer: Buffer; mimetype: string; fileName: string; url: string | null; caption: string },
  ): Promise<boolean> {
    if (!channelUser?.external_user_id) return false;
    if (channelUser.platform === 'app') return this.saveAppChatMessage(companyId, channelUser.external_user_id, file.caption, { buffer: file.buffer, mimetype: file.mimetype, fileName: file.fileName });
    const social = socialPlatformOf(channelUser.platform);
    try {
      if (social) {
        return Boolean(await this.socialSender.sendFile(companyId, social, channelUser.source_account_id, channelUser.external_user_id, file));
      }
      const result = await this.whatsappService.sendMedia(companyId, channelUser.external_user_id, {
        buffer: file.buffer, mimetype: file.mimetype, fileName: file.fileName, caption: file.caption, mediaType: 'document',
      });
      return Boolean(result?.messageId ?? true);
    } catch (error) {
      console.warn(`[bot-admin] sending the invoice file failed, sending the link instead: ${error instanceof Error ? error.message : String(error)}`);
      return file.url ? this.sendCustomerMessage(companyId, channelUser, `${file.caption}\n${file.url}`) : false;
    }
  }

  /**
   * Sends an order message to the customer on the channel they wrote from:
   * Messenger / Instagram through the connected Page, otherwise WhatsApp (as before).
   */
  async sendCustomerMessage(
    companyId: number,
    channelUser: Pick<BotChannelUser, 'platform' | 'external_user_id' | 'source_account_id'> | null | undefined,
    message: string,
  ): Promise<boolean> {
    if (channelUser?.platform === 'app') return this.saveAppChatMessage(companyId, channelUser.external_user_id, message, null);
    const social = socialPlatformOf(channelUser?.platform);
    if (social && channelUser) {
      try {
        const id = await this.socialSender.sendText(companyId, social, channelUser.source_account_id, channelUser.external_user_id, message);
        return Boolean(id);
      } catch (error) {
        console.warn(`[bot-admin] order message on ${social} failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }
    return this.sendWhatsappStatusMessage(companyId, channelUser?.external_user_id, message);
  }

  /**
   * Builds the invoice PDF and stores it with the chat media (served by this API at
   * /public/chat-media/… with a signed link, valid 90 days – needs PUBLIC_API_BASE_URL).
   */
  private async writeInvoicePdf(order: BotOrder, company: Company | null): Promise<{ url: string; buffer: Buffer; fileName: string }> {
    const fileName = `invoice-order-${order.id}.pdf`;
    const buffer = await renderInvoicePdf(this.orderInvoiceDoc(order, company))
      .catch(() => Buffer.from(this.buildSimplePdf(this.buildInvoiceLines(order, company))));
    const key = saveChatMedia(Number(order.company_id), buffer, 'application/pdf', fileName);
    const publicUrl = publicChatMediaUrl(key, 90 * 24 * 3600);
    if (!publicUrl) console.warn('[invoice] PUBLIC_API_BASE_URL is not set – the invoice is sent as a file without a download link.');
    return { url: publicUrl ?? '', buffer, fileName };
  }



  private shopLines(company: Company | null): string[] {
    return [
      company?.address?.trim(),
      company?.phone?.trim() ? `Phone: ${company.phone.trim()}` : '',
      company?.email?.trim() ? company.email.trim() : '',
    ].filter((line): line is string => Boolean(line));
  }

  private shortDate(value: Date | string | undefined) {
    const date = value ? new Date(value) : new Date();
    return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Colombo' });
  }

  /** The order invoice as a clean A4 page (see invoice-pdf.ts). */
  orderInvoiceDoc(order: BotOrder, company: Company | null): InvoiceDoc {
    const items = order.items ?? [];
    const subtotal = items.reduce((sum, item) => sum + Number(item.total_price || 0), 0);
    const fee = order.delivery_fee == null ? null : Number(order.delivery_fee);
    return {
      title: 'INVOICE',
      number: `#${orderNo(order)}`,
      date: this.shortDate(order.created_at),
      status: String(order.status || '').trim() || undefined,
      shop: { name: company?.name?.trim() || 'Invoice', lines: this.shopLines(company) },
      billTo: { label: 'Bill to', lines: [order.customer_name || '-', order.customer_phone || order.channelUser?.external_user_id || '', order.address || ''].filter(Boolean) },
      side: { label: 'Payment & delivery', lines: [order.payment_method || 'Cash on delivery', order.delivery_area && order.delivery_area !== '*' ? `Delivery: ${order.delivery_area}` : ''].filter(Boolean) },
      columns: ['ITEM', 'QTY', 'UNIT PRICE', 'AMOUNT'],
      rows: items.map((item) => ({
        name: item.product_name, detail: item.variant_text || undefined, qty: String(item.quantity),
        unit: this.formatMoney(item.unit_price), amount: this.formatMoney(item.total_price),
      })),
      totals: [
        { label: 'Subtotal', value: this.formatMoney(subtotal) },
        ...(fee != null ? [{ label: 'Delivery', value: fee === 0 ? 'Free' : this.formatMoney(fee) }] : [{ label: 'Delivery', value: 'To be confirmed' }]),
      ],
      total: { label: 'Total', value: this.formatMoney(order.total_amount) },
      footer: 'Thank you for your order!',
    };
  }

  private bookingInvoiceDoc(booking: BotBooking, company: Company | null, channelUser: BotChannelUser | null): InvoiceDoc {
    const status = { requested: 'Requested', confirmed: 'Confirmed', done: 'Done', cancelled: 'Cancelled' }[booking.status] ?? booking.status;
    const price = booking.price != null ? this.formatMoney(booking.price) : 'To be confirmed';
    return {
      title: 'BOOKING',
      number: `#${booking.id}`,
      date: this.shortDate(new Date()),
      status,
      shop: { name: company?.name?.trim() || 'Booking', lines: this.shopLines(company) },
      billTo: { label: 'Customer', lines: [booking.customer_name || channelUser?.display_name || '-', booking.customer_phone || ''].filter(Boolean) },
      side: { label: 'Appointment', lines: [`${booking.date || '-'}  ·  ${booking.time || '-'}`, booking.duration_min ? `${booking.duration_min} minutes` : ''].filter(Boolean) },
      columns: ['SERVICE', '', '', 'PRICE'],
      rows: [{ name: booking.service_name, detail: `${booking.date || ''} ${booking.time || ''}`.trim() || undefined, qty: '', unit: '', amount: price }],
      totals: [],
      total: { label: 'Total', value: price },
      note: booking.status === 'requested' ? 'The team will confirm the time with you.' : undefined,
      footer: 'Thank you for your booking!',
    };
  }

  private buildInvoiceLines(order: BotOrder, company: Company | null) {
    const companyName = company?.name?.trim() || 'Invoice';
    const companyDetails = [
      company?.address?.trim(),
      company?.phone?.trim() ? `Phone: ${company.phone.trim()}` : '',
      company?.email?.trim() ? `Email: ${company.email.trim()}` : '',
    ].filter((detail): detail is string => Boolean(detail));

    const lines = [
      companyName,
      ...companyDetails,
      '============================================================',
      `INVOICE #${orderNo(order)}`,
      `Date: ${this.formatDate(order.created_at)}`,
      `Status: ${order.status}`,
      '',
      'BILL TO',
      `Name    : ${order.customer_name || '-'}`,
      `Phone   : ${order.customer_phone || order.channelUser?.external_user_id || '-'}`,
      `Address : ${order.address || '-'}`,
      '',
      'ITEMS',
      '------------------------------------------------------------',
      'Description                         Qty    Unit       Amount',
      '------------------------------------------------------------',
    ];

    for (const item of order.items ?? []) {
      const description = item.product_name;
      lines.push(
        `${description.padEnd(34).slice(0, 34)} ${String(item.quantity).padStart(3)}  ${this.formatMoney(item.unit_price).padStart(9)}  ${this.formatMoney(item.total_price).padStart(10)}`,
      );
      if (item.variant_text) {
        lines.push(`  ${item.variant_text}`);
      }
    }

    const fee = order.delivery_fee == null ? null : Number(order.delivery_fee);
    if (fee != null) {
      const subtotal = (order.items ?? []).reduce((sum, item) => sum + Number(item.total_price || 0), 0);
      lines.push(
        '------------------------------------------------------------',
        `${'Subtotal'.padEnd(49)}${this.formatMoney(subtotal).padStart(10)}`,
        `${`Delivery${order.delivery_area ? ` (${order.delivery_area})` : ''}`.padEnd(49).slice(0, 49)}${(fee === 0 ? 'Free' : this.formatMoney(fee)).padStart(10)}`,
      );
    }
    if (order.payment_method) lines.push(`Payment : ${order.payment_method}`);
    lines.push(
      '------------------------------------------------------------',
      `${'TOTAL'.padEnd(49)}${this.formatMoney(order.total_amount).padStart(10)}`,
      '============================================================',
      '',
      'Thank you for your order.',
    );
    return lines;
  }

  private formatMoney(value: unknown) {
    const amount = Number(value || 0);
    const symbol = (process.env.BOT_ORDER_CURRENCY_SYMBOL?.trim() || undefined) ?? 'Rs';
    const separator = symbol.length === 1 ? '' : ' ';
    return `${symbol}${separator}${amount.toLocaleString(undefined, {
      minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  }

  private formatDate(value: Date | string | undefined) {
    return value ? new Date(value).toLocaleString() : new Date().toLocaleString();
  }

  private buildSimplePdf(lines: string[]) {
    const sanitizedLines = lines.flatMap((line) => {
      const chunks = line.match(/.{1,86}/g) ?? [''];
      return chunks.map((chunk) =>
        chunk
          .replace(/\\/g, '\\\\')
          .replace(/\(/g, '\\(')
          .replace(/\)/g, '\\)'),
      );
    });

    const contentStream = [
      'BT',
      '/F1 12 Tf',
      '50 780 Td',
      ...sanitizedLines.flatMap((line, index) =>
        index === 0 ? [`(${line}) Tj`] : ['0 -16 Td', `(${line}) Tj`],
      ),
      'ET',
    ].join('\n');

    const objects = [
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
      '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
      `5 0 obj << /Length ${Buffer.byteLength(contentStream, 'utf8')} >> stream\n${contentStream}\nendstream endobj`,
    ];

    let pdf = '%PDF-1.4\n';
    const offsets: number[] = [0];
    objects.forEach((object) => {
      offsets.push(Buffer.byteLength(pdf, 'utf8'));
      pdf += `${object}\n`;
    });

    const xrefPosition = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n`;
    pdf += '0000000000 65535 f \n';
    offsets.slice(1).forEach((offset) => {
      pdf += `${offset.toString().padStart(10, '0')} 00000 n \n`;
    });
    pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPosition}\n%%EOF`;

    return Buffer.from(pdf, 'utf8');
  }

  async updateOrderNote(
    user: AuthenticatedUser,
    orderId: number,
    adminNote: string,
  ) {
    const order = await this.findOrderForActor(user, orderId);
    order.admin_note = adminNote.trim() || null;
    await this.orderRepository.save(order);
    await this.activity?.log(user, { action: 'order_note', entity: 'order', entity_id: order.id, summary: `Order #${orderNo(order)}: note changed` });
    return { order };
  }

  async updateOrder(
    user: AuthenticatedUser,
    orderId: number,
    payload: {
      customer_name?: string;
      customer_phone?: string;
      address?: string;
      status?: BotOrderStatus;
      admin_note?: string;
      payment_method?: string;
    },
  ) {
    const order = await this.findOrderForActor(user, orderId, ['channelUser', 'items']);
    const before = { customer_name: order.customer_name, customer_phone: order.customer_phone, address: order.address, status: order.status, admin_note: order.admin_note, payment_method: order.payment_method };

    if (payload.customer_name !== undefined) {
      order.customer_name = payload.customer_name.trim();
    }
    if (payload.customer_phone !== undefined) {
      order.customer_phone = payload.customer_phone.trim();
    }
    if (payload.address !== undefined) {
      order.address = payload.address.trim() || null;
    }
    if (payload.status !== undefined) {
      order.status = payload.status;
    }
    if (payload.admin_note !== undefined) {
      order.admin_note = payload.admin_note.trim() || null;
    }
    if (payload.payment_method !== undefined && payload.payment_method.trim()) {
      order.payment_method = payload.payment_method.trim().slice(0, 60);
    }

    const saved = await this.orderRepository.save(order);
    if (before.status !== saved.status) await this.stock?.syncOrderSafe(saved.id);
    const changes = Object.fromEntries(Object.entries(before)
      .filter(([key, value]) => (saved as unknown as Record<string, unknown>)[key] !== value)
      .map(([key, value]) => [key, { from: value, to: (saved as unknown as Record<string, unknown>)[key] }]));
    if (Object.keys(changes).length) {
      await this.activity?.log(user, { action: 'order_edit', entity: 'order', entity_id: saved.id,
        summary: `Order #${orderNo(saved)} edited: ${Object.keys(changes).join(', ').replace(/_/g, ' ')}`, details: changes });
    }
    return { order: saved };
  }

  async deleteOrder(user: AuthenticatedUser, orderId: number) {
    const order = await this.findOrderForActor(user, orderId, ['items']);
    const snapshot = {
      customer_name: order.customer_name, customer_phone: order.customer_phone, address: order.address, status: order.status,
      total: order.total_amount ?? null,
      items: (order.items ?? []).map((item) => ({ name: item.product_name, quantity: item.quantity, price: item.unit_price })),
      created_at: order.created_at, order_no: orderNo(order),
    };
    await this.orderItemRepository.delete({ order_id: orderId });
    await this.orderStatusHistoryRepository.delete({ order_id: orderId });
    await this.orderRepository.remove(order);
    await this.stock?.syncOrderSafe(orderId);
    await this.activity?.log(user, { action: 'order_delete', entity: 'order', entity_id: orderId,
      summary: `Order #${snapshot.order_no} deleted (${snapshot.customer_name || 'customer'}${snapshot.total != null ? `, Rs ${snapshot.total}` : ''})`, details: snapshot });
    return { id: orderId, removed: true };
  }

  async getOrdersForChannelUser(companyId: number, channelUserId: number) {
    if (channelUserId <= 0) {
      return [];
    }
    return this.orderRepository.find({
      where: { company_id: companyId, bot_channel_user_id: channelUserId },
      relations: ['items', 'statusHistory'],
      order: { created_at: 'DESC' },
      take: 20,
    });
  }

  formatOrdersAsNotes(orders: BotOrder[]): string {
    if (!orders.length) {
      return '';
    }
    return orders
      .map((order) => {
        const lines = (order.items ?? []).map((item) => {
          const variant = item.variant_text?.trim();
          const label = variant
            ? `${item.product_name} (${variant})`
            : item.product_name;
          return `- ${label} x ${item.quantity} = ${this.formatMoney(Number(item.total_price || 0))}`;
        });
        const note = order.admin_note?.trim();
        const noteLine = note ? `\nNote: ${note}` : '';
        return [
          `Order #${orderNo(order)} (${order.status}) — ${this.formatDate(order.created_at)}`,
          lines.join('\n') || '- (no items)',
          `Total: ${this.formatMoney(Number(order.total_amount || 0))}${noteLine}`,
        ].join('\n');
      })
      .join('\n\n');
  }

  async listCustomerLabels(user: AuthenticatedUser) {
    const companyId = this.requireUserCompanyId(user);
    const rows = await this.customerLabelRepository
      .createQueryBuilder('label')
      .where('CAST(label.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .orderBy('label.name', 'ASC')
      .getMany();
    return rows.map((label) => ({
      id: Number(label.id),
      name: label.name,
      color_code: label.color_code,
    }));
  }

  async listLabelAssignments(user: AuthenticatedUser) {
    const companyId = this.requireUserCompanyId(user);

    const company = await this.getCompanyForUser(user);
    if (!company || Number(company.id) !== companyId) {
      throw new ForbiddenException('Company not found.');
    }
    const isAdmin = this.managesAll(user, company);

    const labels = await this.listCustomerLabels(user);
    const conversationsByLabel = new Map<number, Set<number>>(
      labels.map((label) => [label.id, new Set<number>()]),
    );

    const qb = this.conversationLabelRepository
      .createQueryBuilder('cl')
      .innerJoinAndSelect('cl.label', 'label')
      .innerJoinAndSelect('cl.conversation', 'conversation')
      .innerJoinAndSelect('conversation.channelUser', 'channelUser')
      .where('CAST(label.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .andWhere(
        'CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)',
        { companyId },
      );

    // Agents only see labels on their own chats (waiting, accepted or finished).
    if (!isAdmin) {
      qb.andWhere(
        'CAST(conversation.assigned_agent_id AS BIGINT) = CAST(:agentId AS BIGINT)',
        { agentId: Number(user.id) },
      );
    }

    const rows = await qb
      .orderBy('conversation.last_message_at', 'DESC', 'NULLS LAST')
      .addOrderBy('conversation.id', 'DESC')
      .addOrderBy('label.name', 'ASC')
      .getMany();

    type AssignmentConversation = {
      conversation_id: number;
      status: string;
      last_message_at: string | null;
      display_name: string;
      external_user_id: string;
      platform: string;
      labels: Array<{ id: number; name: string; color_code: string }>;
    };

    const conversationMap = new Map<number, AssignmentConversation>();

    for (const row of rows) {
      const conversationId = Number(row.conversation_id);
      const labelId = Number(row.label_id);
      const label = row.label;
      const conversation = row.conversation;
      if (
        !label ||
        !conversation ||
        !Number.isInteger(conversationId) ||
        conversationId <= 0 ||
        !Number.isInteger(labelId) ||
        labelId <= 0
      ) {
        continue;
      }

      const labelConversationSet =
        conversationsByLabel.get(labelId) ?? new Set<number>();
      labelConversationSet.add(conversationId);
      conversationsByLabel.set(labelId, labelConversationSet);

      if (!conversationMap.has(conversationId)) {
        const channelUser = conversation.channelUser;
        conversationMap.set(conversationId, {
          conversation_id: conversationId,
          status: String(conversation.status || 'open'),
          last_message_at: conversation.last_message_at
            ? new Date(conversation.last_message_at).toISOString()
            : null,
          display_name: String(channelUser?.display_name || '').trim(),
          external_user_id: String(channelUser?.external_user_id || '').trim(),
          platform: String(channelUser?.platform || '').trim(),
          labels: [],
        });
      }

      const assignment = conversationMap.get(conversationId);
      if (!assignment) {
        continue;
      }
      if (!assignment.labels.some((item) => item.id === labelId)) {
        assignment.labels.push({
          id: labelId,
          name: label.name,
          color_code: label.color_code,
        });
      }
    }

    return {
      summary: labels.map((label) => ({
        ...label,
        conversation_count: conversationsByLabel.get(label.id)?.size ?? 0,
      })),
      conversations: [...conversationMap.values()],
    };
  }

  async createCustomerLabel(
    user: AuthenticatedUser,
    name: string,
    colorCode?: string,
  ) {
    await this.assertManagerAccess(user);
    const companyId = this.requireUserCompanyId(user);
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new BadRequestException('Label name is required.');
    }
    const existing = await this.customerLabelRepository
      .createQueryBuilder('label')
      .where('CAST(label.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .andWhere('label.name = :name', { name: trimmedName })
      .getOne();
    if (existing) {
      throw new BadRequestException('A label with this name already exists.');
    }
    const label = await this.customerLabelRepository.save(
      this.customerLabelRepository.create({
        company_id: companyId,
        name: trimmedName,
        color_code: colorCode?.trim() || '#64748b',
      }),
    );
    return {
      id: Number(label.id),
      name: label.name,
      color_code: label.color_code,
    };
  }

  async deleteCustomerLabel(user: AuthenticatedUser, labelId: number) {
    await this.assertManagerAccess(user);
    const companyId = this.requireUserCompanyId(user);
    const label = await this.customerLabelRepository
      .createQueryBuilder('label')
      .where('label.id = :labelId', { labelId })
      .andWhere('CAST(label.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .getOne();
    if (!label) {
      throw new NotFoundException('Label not found.');
    }
    await this.conversationLabelRepository.delete({ label_id: labelId });
    await this.customerLabelRepository.remove(label);
    return { id: labelId, removed: true };
  }

  async listConversationLabels(conversationId: number, companyId: number) {
    const scopedCompanyId = Number(companyId);
    if (!Number.isFinite(scopedCompanyId) || scopedCompanyId <= 0) {
      return [];
    }
    const rows = await this.conversationLabelRepository
      .createQueryBuilder('cl')
      .innerJoin(BotCustomerLabel, 'l', 'l.id = cl.label_id')
      .innerJoin(BotConversation, 'c', 'c.id = cl.conversation_id')
      .innerJoin(BotChannelUser, 'cu', 'cu.id = c.bot_channel_user_id')
      .where('cl.conversation_id = :conversationId', { conversationId })
      .andWhere('CAST(l.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId: scopedCompanyId,
      })
      .andWhere('CAST(cu.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId: scopedCompanyId,
      })
      .select([
        'l.id AS id',
        'l.name AS name',
        'l.color_code AS color_code',
      ])
      .getRawMany<{ id: string | number; name: string; color_code: string }>();
    return rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      color_code: row.color_code,
    }));
  }

  async assignConversationLabels(
    user: AuthenticatedUser,
    conversationId: number,
    labelIds: number[],
  ) {
    const companyId = this.requireUserCompanyId(user);
    await this.assertConversationAccess(user, conversationId);

    // Conversation must belong to this company (defense in depth).
    const conversation = await this.findConversationForCompany(
      conversationId,
      companyId,
    );
    if (!conversation) {
      throw new NotFoundException('Conversation not found.');
    }

    const uniqueIds = [
      ...new Set(labelIds.map((id) => Number(id)).filter((id) => id > 0)),
    ];
    const labels = uniqueIds.length
      ? await this.customerLabelRepository
          .createQueryBuilder('label')
          .where('label.id IN (:...uniqueIds)', { uniqueIds })
          .andWhere(
            'CAST(label.company_id AS BIGINT) = CAST(:companyId AS BIGINT)',
            { companyId },
          )
          .getMany()
      : [];
    if (uniqueIds.length && labels.length !== uniqueIds.length) {
      throw new BadRequestException(
        'One or more labels are invalid for this company.',
      );
    }

    // Only clear this company's label assignments on the conversation.
    const companyLabelIds = await this.customerLabelRepository
      .createQueryBuilder('label')
      .select('label.id', 'id')
      .where('CAST(label.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .getRawMany<{ id: string | number }>();
    const scopedLabelIds = companyLabelIds
      .map((row) => Number(row.id))
      .filter((id) => Number.isFinite(id) && id > 0);
    if (scopedLabelIds.length > 0) {
      await this.conversationLabelRepository
        .createQueryBuilder()
        .delete()
        .from(BotConversationLabel)
        .where('conversation_id = :conversationId', { conversationId })
        .andWhere('label_id IN (:...scopedLabelIds)', { scopedLabelIds })
        .execute();
    }

    if (labels.length) {
      await this.conversationLabelRepository.save(
        labels.map((label) =>
          this.conversationLabelRepository.create({
            conversation_id: Number(conversationId),
            label_id: Number(label.id),
          }),
        ),
      );
    }
    return {
      conversation_id: conversationId,
      labels: labels.map((label) => ({
        id: Number(label.id),
        name: label.name,
        color_code: label.color_code,
      })),
    };
  }

  /**
   * The agent's customers: their latest chat is assigned to the agent (waiting, accepted or finished).
   * An agent only ever sees these customers' notes, orders, labels and CRM details.
   */
  async agentClientIds(companyId: number, agentId: number): Promise<number[]> {
    const rows: Array<{ id: number }> = await this.conversationRepository.query(
      `SELECT DISTINCT ON (c.bot_channel_user_id) c.bot_channel_user_id AS id, c.assigned_agent_id
         FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE CAST(cu.company_id AS BIGINT) = $1
          AND c.bot_channel_user_id IN (SELECT bot_channel_user_id FROM bot_conversation WHERE assigned_agent_id = $2)
        ORDER BY c.bot_channel_user_id, c.id DESC`,
      [companyId, agentId],
    ).then((list: Array<{ id: number; assigned_agent_id: number | null }>) => list.filter((row) => Number(row.assigned_agent_id) === agentId));
    return rows.map((row) => Number(row.id));
  }

  /** Who wrote each note (admin / agent / bot) and which agent the customer belongs to now. */
  private async enrichNotes<T extends { id: number; bot_channel_user_id: number; created_by_user_id: number | null; created_by_name: string | null; created_at?: string | null }>(
    companyId: number, notes: T[],
  ): Promise<Array<T & { author_role: 'admin' | 'agent' | 'bot'; assigned_agent: { id: number; name: string } | null; conversation_id: number | null }>> {
    if (!notes.length) return [];
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    const adminId = Number(company?.admin_user_id ?? 0);
    const ids = [...new Set(notes.map((note) => Number(note.bot_channel_user_id)))];
    const owners: Array<{ channel_user_id: number; agent_id: number | null; agent_name: string | null; conversation_id: number }> = await this.conversationRepository.query(
      `SELECT DISTINCT ON (c.bot_channel_user_id) c.bot_channel_user_id AS channel_user_id, c.assigned_agent_id AS agent_id, u.name AS agent_name, c.id AS conversation_id
         FROM bot_conversation c LEFT JOIN app_user u ON u.id = c.assigned_agent_id
        WHERE c.bot_channel_user_id = ANY($1::int[]) ORDER BY c.bot_channel_user_id, c.id DESC`, [ids]);
    const ownerOf = new Map(owners.map((row) => [Number(row.channel_user_id), row]));
    // the chat the note was written in: the customer's conversation that had started by the time of the note
    const atNote: Array<{ note_id: number; conversation_id: number }> = await this.conversationRepository.query(
      `SELECT n.note_id, (SELECT c.id FROM bot_conversation c WHERE c.bot_channel_user_id = n.cu AND c.created_at <= n.at + INTERVAL '1 minute'
                            ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS conversation_id
         FROM unnest($1::int[], $2::int[], $3::timestamptz[]) AS n(note_id, cu, at)`,
      [notes.map((note) => Number(note.id)), notes.map((note) => Number(note.bot_channel_user_id)), notes.map((note) => note.created_at ?? new Date().toISOString())]).catch(() => []);
    const chatOfNote = new Map(atNote.filter((row) => row.conversation_id).map((row) => [Number(row.note_id), Number(row.conversation_id)]));
    return notes.map((note) => {
      const owner = ownerOf.get(Number(note.bot_channel_user_id));
      const role = note.created_by_user_id == null ? 'bot' : Number(note.created_by_user_id) === adminId ? 'admin' : 'agent';
      return {
        ...note, author_role: role,
        assigned_agent: owner?.agent_id ? { id: Number(owner.agent_id), name: owner.agent_name || `Agent #${owner.agent_id}` } : null,
        // "Open chat" goes to the chat the note was written in (else the customer's latest chat)
        conversation_id: chatOfNote.get(Number(note.id)) ?? (owner?.conversation_id ? Number(owner.conversation_id) : null),
      };
    });
  }

  private mapCustomerNote(note: BotCustomerNote) {
    const channelUser = note.channelUser;
    return {
      id: Number(note.id),
      company_id: Number(note.company_id),
      bot_channel_user_id: Number(note.bot_channel_user_id),
      content: note.content,
      created_by_user_id:
        note.created_by_user_id == null ? null : Number(note.created_by_user_id),
      created_by_name: note.created_by_name,
      sent_at: note.sent_at ? new Date(note.sent_at).toISOString() : null,
      checked_by_admin: Boolean(note.checked_by_admin),
      checked_at: note.checked_at ? new Date(note.checked_at).toISOString() : null,
      checked_by_user_id:
        note.checked_by_user_id == null ? null : Number(note.checked_by_user_id),
      created_at: note.created_at
        ? new Date(note.created_at).toISOString()
        : null,
      channelUser: channelUser
        ? {
            id: Number(channelUser.id),
            display_name: channelUser.display_name,
            external_user_id: channelUser.external_user_id,
            platform: channelUser.platform,
          }
        : null,
    };
  }

  /** Admin: any company client. Agent: only currently assigned clients. */
  private async assertChannelUserNoteAccess(
    user: AuthenticatedUser,
    channelUserId: number,
  ) {
    const companyId = this.requireUserCompanyId(user);
    const company = await this.getCompanyForUser(user);
    if (!company || Number(company.id) !== companyId) {
      throw new ForbiddenException('Company not found.');
    }
    const isAdmin = this.managesAll(user, company);

    const channelUser = await this.channelUserRepository
      .createQueryBuilder('channelUser')
      .where('channelUser.id = :channelUserId', { channelUserId })
      .andWhere(
        'CAST(channelUser.company_id AS BIGINT) = CAST(:companyId AS BIGINT)',
        { companyId },
      )
      .getOne();

    if (!channelUser) {
      throw new NotFoundException('Client not found.');
    }

    if (!isAdmin) {
      const mine = await this.agentClientIds(companyId, Number(user.id));
      if (!mine.includes(Number(channelUserId))) {
        throw new ForbiddenException(
          'You can only manage notes for clients currently assigned to you.',
        );
      }
    }

    return { companyId, isAdmin, channelUser };
  }

  private async listNotesForChannelUser(
    companyId: number,
    channelUserId: number,
  ) {
    if (!channelUserId) return [];
    const rows = await this.customerNoteRepository
      .createQueryBuilder('note')
      .leftJoinAndSelect('note.channelUser', 'channelUser')
      .where('CAST(note.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .andWhere('note.bot_channel_user_id = :channelUserId', { channelUserId })
      .orderBy('note.created_at', 'DESC')
      .addOrderBy('note.id', 'DESC')
      .getMany();
    return this.enrichNotes(companyId, rows.map((row) => this.mapCustomerNote(row)));
  }

  async listCustomerNotes(user: AuthenticatedUser, query?: NoteListQuery) {
    if (query?.page) return this.notePage(user, query);
    const companyId = this.requireUserCompanyId(user);
    const company = await this.getCompanyForUser(user);
    if (!company || Number(company.id) !== companyId) {
      throw new ForbiddenException('Company not found.');
    }
    const isAdmin = this.managesAll(user, company);

    const qb = this.customerNoteRepository
      .createQueryBuilder('note')
      .leftJoinAndSelect('note.channelUser', 'channelUser')
      .where('CAST(note.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      });

    if (!isAdmin) {
      const channelUserIds = await this.agentClientIds(companyId, Number(user.id));
      if (channelUserIds.length === 0) {
        return [];
      }
      qb.andWhere('note.bot_channel_user_id IN (:...channelUserIds)', {
        channelUserIds,
      });
    }

    const rows = await qb
      .orderBy('note.created_at', 'DESC')
      .addOrderBy('note.id', 'DESC')
      .take(500)
      .getMany();

    return this.enrichNotes(companyId, rows.map((row) => this.mapCustomerNote(row)));
  }

  /**
   * Customer notes page: one page at a time (opens fast) with filters – search (customer name / number / note text),
   * status (to check / checked / all), who wrote it (bot / team), the customer's agent, from–to date.
   * counts = how many to check / checked / all with the other filters (for the tabs).
   */
  private async notePage(user: AuthenticatedUser, query: NoteListQuery) {
    const companyId = this.requireUserCompanyId(user);
    const company = await this.getCompanyForUser(user);
    if (!company || Number(company.id) !== companyId) throw new ForbiddenException('Company not found.');
    const isAdmin = this.managesAll(user, company);
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const size = Math.min(100, Math.max(10, Math.floor(Number(query.size) || 30)));
    const empty = { items: [], total: 0, page, size, counts: { open: 0, checked: 0, all: 0 } };
    const mine = isAdmin ? null : await this.agentClientIds(companyId, Number(user.id));
    if (mine && !mine.length) return empty;

    // the latest chat of the note's customer (its agent)
    const latestChat = `(SELECT MAX(c2.id) FROM bot_conversation c2 WHERE c2.bot_channel_user_id = "note"."bot_channel_user_id")`;
    const base = () => {
      const qb = this.customerNoteRepository.createQueryBuilder('note')
        .leftJoin('note.channelUser', 'channelUser')
        .where('CAST(note.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', { companyId });
      if (mine) qb.andWhere('note.bot_channel_user_id IN (:...mine)', { mine });
      const term = String(query.q ?? '').trim();
      const find = chatSearch(term);
      if (find) {
        qb.andWhere(`("note"."content" ILIKE :findText OR "channelUser"."display_name" ILIKE :findText OR "channelUser"."external_user_id" ILIKE :findText
          ${find.digits ? 'OR "channelUser"."external_user_id" LIKE :findDigits' : ''})`, { findText: find.text, findDigits: find.digits });
      }
      if (query.author === 'bot') qb.andWhere('note.created_by_user_id IS NULL');
      else if (query.author === 'team') qb.andWhere('note.created_by_user_id IS NOT NULL');
      const agent = String(query.agent ?? '').trim();
      if (isAdmin && agent === 'none') {
        qb.andWhere(`NOT EXISTS (SELECT 1 FROM bot_conversation c WHERE c.id = ${latestChat} AND c.assigned_agent_id IS NOT NULL)`);
      } else if (isAdmin && /^\d+$/.test(agent)) {
        qb.andWhere(`EXISTS (SELECT 1 FROM bot_conversation c WHERE c.id = ${latestChat} AND CAST(c.assigned_agent_id AS BIGINT) = :noteAgent)`, { noteAgent: Number(agent) });
      }
      const day = (value?: string) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? '')) ? String(value) : null);
      // note.created_at is timestamptz → its Sri Lanka date directly
      const localDay = `("note"."created_at"::timestamptz AT TIME ZONE 'Asia/Colombo')::date`;
      if (day(query.from)) qb.andWhere(`${localDay} >= CAST(:noteFrom AS date)`, { noteFrom: day(query.from) });
      if (day(query.to)) qb.andWhere(`${localDay} <= CAST(:noteTo AS date)`, { noteTo: day(query.to) });
      return qb;
    };

    const countRows: Array<{ checked: boolean; n: string }> = await base()
      .select('COALESCE(note.checked_by_admin, FALSE)', 'checked').addSelect('COUNT(*)', 'n')
      .groupBy('COALESCE(note.checked_by_admin, FALSE)').getRawMany();
    const counts = { open: 0, checked: 0, all: 0 };
    for (const row of countRows) {
      const n = Number(row.n);
      if (row.checked === true || String(row.checked) === 'true') counts.checked += n; else counts.open += n;
      counts.all += n;
    }
    const status = query.status === 'checked' ? 'checked' : query.status === 'all' ? 'all' : 'open';
    const listQb = base();
    if (status === 'open') listQb.andWhere('COALESCE(note.checked_by_admin, FALSE) = FALSE');
    if (status === 'checked') listQb.andWhere('COALESCE(note.checked_by_admin, FALSE) = TRUE');
    const total = counts[status];
    const idRows: Array<{ id: string }> = await listQb.select('note.id', 'id')
      .orderBy('note.created_at', 'DESC').addOrderBy('note.id', 'DESC')
      .offset((page - 1) * size).limit(size).getRawMany();
    const ids = idRows.map((row) => Number(row.id));
    if (!ids.length) return { ...empty, counts, total };
    const rows = await this.customerNoteRepository.find({ where: { id: In(ids) }, relations: ['channelUser'] });
    const order = new Map(ids.map((id, index) => [id, index]));
    rows.sort((a, b) => (order.get(Number(a.id)) ?? 0) - (order.get(Number(b.id)) ?? 0));
    const items = await this.enrichNotes(companyId, rows.map((row) => this.mapCustomerNote(row)));
    return { items, total, page, size, counts };
  }

  async listChannelUserNotes(user: AuthenticatedUser, channelUserId: number) {
    await this.assertChannelUserNoteAccess(user, channelUserId);
    return this.listNotesForChannelUser(
      this.requireUserCompanyId(user),
      channelUserId,
    );
  }

  async createCustomerNote(
    user: AuthenticatedUser,
    channelUserId: number,
    content: string,
  ) {
    const { companyId, channelUser } = await this.assertChannelUserNoteAccess(
      user,
      channelUserId,
    );
    const trimmed = content.trim();
    if (!trimmed) {
      throw new BadRequestException('Note content is required.');
    }

    const author = await this.userRepository.findOne({ where: { id: user.id } });
    const note = await this.customerNoteRepository.save(
      this.customerNoteRepository.create({
        company_id: companyId,
        bot_channel_user_id: channelUser.id,
        content: trimmed,
        created_by_user_id: Number(user.id),
        created_by_name: author?.name?.trim() || author?.email || 'User',
        sent_at: null,
        checked_by_admin: false,
        checked_at: null,
        checked_by_user_id: null,
      }),
    );
    note.channelUser = channelUser;
    return this.mapCustomerNote(note);
  }

  async deleteCustomerNote(user: AuthenticatedUser, noteId: number) {
    const companyId = this.requireUserCompanyId(user);
    const note = await this.customerNoteRepository
      .createQueryBuilder('note')
      .leftJoinAndSelect('note.channelUser', 'channelUser')
      .where('note.id = :noteId', { noteId })
      .andWhere('CAST(note.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .getOne();
    if (!note) {
      throw new NotFoundException('Note not found.');
    }
    const { isAdmin } = await this.assertChannelUserNoteAccess(user, Number(note.bot_channel_user_id));
    if (!isAdmin) {
      throw new ForbiddenException('Only the admin or a supervisor can delete notes.');
    }
    await this.customerNoteRepository.remove(note);
    return { id: noteId, removed: true };
  }


  async setCustomerNoteChecked(
    user: AuthenticatedUser,
    noteId: number,
    checked: boolean,
  ) {
    // agents tick the notes of their own customers too (access is checked below)
    const companyId = this.requireUserCompanyId(user);
    const note = await this.customerNoteRepository
      .createQueryBuilder('note')
      .leftJoinAndSelect('note.channelUser', 'channelUser')
      .where('note.id = :noteId', { noteId })
      .andWhere('note.company_id = :companyId', { companyId })
      .getOne();

    if (!note) {
      throw new NotFoundException('Note not found.');
    }
    await this.assertChannelUserNoteAccess(user, Number(note.bot_channel_user_id));

    note.checked_by_admin = checked;
    note.checked_at = checked ? new Date() : null;
    note.checked_by_user_id = checked ? Number(user.id) : null;
    const saved = await this.customerNoteRepository.save(note);
    if (checked) await this.botBackOnAfterNotes(companyId, [saved]);
    return this.mapCustomerNote(saved);
  }

  /** "Mark all as checked": several notes at once (a customer's popup, or ticked rows on the Notes page). */
  async setCustomerNotesChecked(user: AuthenticatedUser, noteIds: number[], checked: boolean) {
    const companyId = this.requireUserCompanyId(user);
    const ids = Array.from(new Set((noteIds ?? []).map(Number).filter((id) => Number.isInteger(id) && id > 0))).slice(0, 200);
    if (!ids.length) return { updated: 0, notes: [] };
    const notes = await this.customerNoteRepository.find({ where: { id: In(ids), company_id: companyId } });
    const allowed = new Set<number>();
    for (const channelUserId of new Set(notes.map((note) => Number(note.bot_channel_user_id)))) {
      try {
        await this.assertChannelUserNoteAccess(user, channelUserId);
        allowed.add(channelUserId);
      } catch { /* not this agent's customer: skipped */ }
    }
    const saved: BotCustomerNote[] = [];
    for (const note of notes.filter((row) => allowed.has(Number(row.bot_channel_user_id)))) {
      if (Boolean(note.checked_by_admin) === checked) continue;
      note.checked_by_admin = checked;
      note.checked_at = checked ? new Date() : null;
      note.checked_by_user_id = checked ? Number(user.id) : null;
      saved.push(await this.customerNoteRepository.save(note));
    }
    if (checked) await this.botBackOnAfterNotes(companyId, saved);
    return { updated: saved.length, notes: saved.map((note) => this.mapCustomerNote(note)) };
  }

  /**
   * The bot handed a customer to a person. When the team has checked that handoff note and no note of the customer is
   * left unchecked, the bot is on again for that customer (whether the handoff or an agent switched it off).
   */
  private async botBackOnAfterNotes(companyId: number, checkedNotes: BotCustomerNote[]) {
    try {
      const handoff = checkedNotes.filter((note) => note.created_by_user_id == null && String(note.content ?? '').startsWith('🙋'));
      if (!handoff.length) return;
      // the team checked the bot's "a person is needed" note → the bot answers this customer again (also when it was switched off for him)
      for (const channelUserId of new Set(handoff.map((note) => Number(note.bot_channel_user_id)))) {
        const [open] = await this.customerNoteRepository.query(
          `SELECT 1 FROM bot_customer_note WHERE company_id = $1 AND bot_channel_user_id = $2 AND COALESCE(checked_by_admin, FALSE) = FALSE LIMIT 1`,
          [companyId, channelUserId]);
        if (open) continue;
        const result = await this.channelUserRepository.update({ id: channelUserId, company_id: companyId, bot_enabled: false, bot_off_forever: false },
          { bot_enabled: true, manual_mode: false });
        if (result.affected) {
          this.pusherService.trigger(`company-${companyId}`, 'conversation_updated', { channel_user_id: channelUserId, bot_enabled: true, reason: 'notes_checked' });
        }
      }
    } catch (error) {
      console.warn(`bot back on after notes skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /* ───── Quick replies (chat box) ───── */

  async getQuickReplies(user: AuthenticatedUser) {
    const companyId = this.requireUserCompanyId(user);
    return this.customerNoteRepository.query(
      `SELECT id, shortcut, text, created_by FROM chat_quick_reply WHERE company_id = $1 ORDER BY lower(shortcut)`, [companyId]);
  }

  async saveQuickReply(user: AuthenticatedUser, payload: { id?: number; shortcut?: string; text?: string }) {
    const companyId = this.requireUserCompanyId(user);
    const shortcut = String(payload.shortcut ?? '').trim().replace(/^\/+/, '').trim().replace(/\s+/g, '-').slice(0, 40);
    const text = String(payload.text ?? '').trim().slice(0, 4000);
    if (!shortcut) throw new BadRequestException('Give the quick reply a short name (e.g. price, delivery).');
    if (!text) throw new BadRequestException('Write the message.');
    const [clash] = await this.customerNoteRepository.query(
      `SELECT id FROM chat_quick_reply WHERE company_id = $1 AND lower(shortcut) = lower($2) AND id <> COALESCE($3::int, 0)`, [companyId, shortcut, payload.id ?? null]);
    if (clash) throw new BadRequestException(`"/${shortcut}" is already used – choose another name.`);
    if (payload.id) {
      const row = await this.quickReplyForChange(user, companyId, Number(payload.id));
      const [saved] = await this.customerNoteRepository.query(
        `UPDATE chat_quick_reply SET shortcut = $2, text = $3, updated_at = NOW() WHERE id = $1 RETURNING id, shortcut, text, created_by`, [row.id, shortcut, text]);
      return saved;
    }
    const [count] = await this.customerNoteRepository.query(`SELECT COUNT(*)::int AS n FROM chat_quick_reply WHERE company_id = $1`, [companyId]);
    if (Number(count?.n) >= 300) throw new BadRequestException('Up to 300 quick replies – delete some first.');
    const [saved] = await this.customerNoteRepository.query(
      `INSERT INTO chat_quick_reply (company_id, shortcut, text, created_by) VALUES ($1, $2, $3, $4) RETURNING id, shortcut, text, created_by`,
      [companyId, shortcut, text, Number(user.id) || null]);
    return saved;
  }

  async deleteQuickReply(user: AuthenticatedUser, id: number) {
    const companyId = this.requireUserCompanyId(user);
    const row = await this.quickReplyForChange(user, companyId, id);
    await this.customerNoteRepository.query(`DELETE FROM chat_quick_reply WHERE id = $1`, [row.id]);
    return { id: row.id, deleted: true };
  }

  /** the owner / a supervisor changes any quick reply; an agent only the ones he wrote */
  private async quickReplyForChange(user: AuthenticatedUser, companyId: number, id: number) {
    const [row] = await this.customerNoteRepository.query(`SELECT id, created_by FROM chat_quick_reply WHERE id = $1 AND company_id = $2`, [id, companyId]);
    if (!row) throw new NotFoundException('Quick reply not found.');
    const company = await this.getCompanyForUser(user);
    if (!this.managesAll(user, company) && Number(row.created_by) !== Number(user.id)) {
      throw new ForbiddenException('Only the owner or the person who added it can change this quick reply.');
    }
    return { id: Number(row.id) };
  }

  /**
   * Menu badges: chats with unread customer messages, unchecked notes, pending orders.
   * Agents: only their own customers. Cheap counts – the menu asks again on live events.
   */
  async getBadges(user: AuthenticatedUser) {
    const companyId = this.requireUserCompanyId(user);
    const company = await this.getCompanyForUser(user);
    if (!company || Number(company.id) !== companyId) throw new ForbiddenException('Company not found.');
    const admin = this.managesAll(user, company);
    const agentId = Number(user.id);
    const q = (sql: string, params: unknown[]) => this.customerNoteRepository.query(sql, params).then((rows: Array<{ n: number }>) => Number(rows?.[0]?.n ?? 0)).catch(() => 0);
    if (admin) {
      const [chats, notes, orders] = await Promise.all([
        q(`SELECT COUNT(*)::int AS n FROM bot_conversation c JOIN bot_channel_user u ON u.id = c.bot_channel_user_id
            WHERE u.company_id = $1 AND COALESCE(u.system_kind, '') <> 'system' AND c.status <> 'closed'
              AND c.last_message_at > NOW() - INTERVAL '7 days'
              AND EXISTS (SELECT 1 FROM bot_message m WHERE m.conversation_id = c.id AND m.direction::text = 'inbound'
                AND m.created_at > GREATEST(COALESCE(c.admin_last_read_at::timestamp, 'epoch'), COALESCE(c.agent_last_read_at::timestamp, 'epoch'))
                AND NOT EXISTS (SELECT 1 FROM bot_message o WHERE o.conversation_id = c.id AND o.direction::text = 'outbound' AND o.id > m.id))`, [companyId]),
        q(`SELECT COUNT(*)::int AS n FROM bot_customer_note WHERE company_id = $1 AND COALESCE(checked_by_admin, FALSE) = FALSE
            AND created_at > NOW() - INTERVAL '30 days'`, [companyId]),
        q(`SELECT COUNT(*)::int AS n FROM bot_order WHERE company_id = $1 AND status = 'Pending'`, [companyId]),
      ]);
      return { chats, notes, orders };
    }
    const mine = await this.agentClientIds(companyId, agentId);
    const [chats, notes, orders] = await Promise.all([
      q(`SELECT COUNT(*)::int AS n FROM bot_conversation c
          WHERE c.assigned_agent_id = $1 AND c.status IN ('pending', 'active')
            AND (c.status = 'pending' OR EXISTS (SELECT 1 FROM bot_message m WHERE m.conversation_id = c.id AND m.direction::text = 'inbound'
              AND m.created_at::timestamptz > COALESCE(c.agent_last_read_at, c.assigned_at::timestamptz, 'epoch'::timestamptz)))`, [agentId]),
      mine.length ? q(`SELECT COUNT(*)::int AS n FROM bot_customer_note WHERE company_id = $1 AND bot_channel_user_id = ANY($2::int[])
          AND COALESCE(checked_by_admin, FALSE) = FALSE`, [companyId, mine]) : Promise.resolve(0),
      mine.length ? q(`SELECT COUNT(*)::int AS n FROM bot_order WHERE company_id = $1 AND bot_channel_user_id = ANY($2::int[]) AND status = 'Pending'`, [companyId, mine]) : Promise.resolve(0),
    ]);
    return { chats, notes, orders };
  }

  async sendCustomerNote(user: AuthenticatedUser, noteId: number) {
    const companyId = this.requireUserCompanyId(user);
    const note = await this.customerNoteRepository
      .createQueryBuilder('note')
      .leftJoinAndSelect('note.channelUser', 'channelUser')
      .where('note.id = :noteId', { noteId })
      .andWhere('CAST(note.company_id AS BIGINT) = CAST(:companyId AS BIGINT)', {
        companyId,
      })
      .getOne();
    if (!note) {
      throw new NotFoundException('Note not found.');
    }

    const { channelUser, isAdmin } = await this.assertChannelUserNoteAccess(
      user,
      Number(note.bot_channel_user_id),
    );
    // an agent sends only their own notes (not the owner's or the bot's internal notes)
    if (!isAdmin && Number(note.created_by_user_id ?? 0) !== Number(user.id)) {
      throw new ForbiddenException('You can send only your own notes to the customer.');
    }

    const text = note.content.trim();
    if (!text) {
      throw new BadRequestException('Note content is empty.');
    }

    if (socialPlatformOf(channelUser.platform)) {
      // Messenger / Instagram customers get it on their own channel
      const delivered = await this.sendCustomerMessage(companyId, channelUser, text);
      if (!delivered) throw new BadRequestException(socialPlatformOf(channelUser.platform) === 'tiktok'
        ? 'Could not send the note on TikTok (TikTok allows replies for 48 hours and 10 messages in a row). Reply from the chat instead.'
        : 'Could not send the note on Messenger / Instagram. Reply from the chat instead.');
    } else {
      const phone = this.normalizePhoneKey(channelUser.external_user_id);
      if (!phone) {
        throw new BadRequestException('Invalid customer phone for this client.');
      }
      await this.sendCompanyWhatsappText(companyId, phone, text);
    }

    note.sent_at = new Date();
    const saved = await this.customerNoteRepository.save(note);
    saved.channelUser = channelUser;

    // Also store as outbound chat message when a conversation exists.
    const conversation = await this.conversationRepository
      .createQueryBuilder('c')
      .where('c.bot_channel_user_id = :channelUserId', {
        channelUserId: channelUser.id,
      })
      .orderBy('c.id', 'DESC')
      .getOne();

    if (conversation && channelUser.platform !== 'app') { // customer app: the note is already a message in the chat
      await this.messageRepository.save(
        this.messageRepository.create({
          conversation_id: conversation.id,
          direction: 'outbound',
          message_type: 'text',
          platform: channelUser.platform || 'whatsapp',
          content: text,
          source: isAdmin ? 'admin' : 'agent', sender_user_id: Number(user.id),
        }),
      );
      conversation.last_message_at = new Date();
      await this.conversationRepository.save(conversation);
    }

    return {
      note: this.mapCustomerNote(saved),
      message: 'Note sent to client on WhatsApp.',
    };
  }
}
