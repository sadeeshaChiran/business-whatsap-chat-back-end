import { isOfficialSender, looksLikeServiceMessage } from '../../agent-routing/system-message';
import { MarketingHook } from '../../common/marketing-hook';
import { isTestPhone, testSendResult } from '../../common/test-phone';
import { FlowHook } from '../../common/flow-hook';

/** Click-to-WhatsApp ad id of a raw Meta message (referral.source_id when source_type is ad). */
function adIdOf(raw: unknown): string | null {
  const referral = (raw as { referral?: { source_id?: string; source_type?: string } } | null | undefined)?.referral;
  return referral?.source_id && (!referral.source_type || referral.source_type === 'ad') ? String(referral.source_id) : null;
}
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { CoexistenceService } from './coexistence';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AgentRoutingService } from '../../agent-routing/agent-routing.service';
import { WhatsappChannel } from '../../whatsapp/entities/whatsapp-channel.entity';
import { BotMessage } from '../../bot-admin/entities/bot-message.entity';
import { WhatsappChannelService } from '../../whatsapp/whatsapp-channel.service';
import { SalesBotHook } from '../../common/sales-bot-hook';
import type { NormalizedWhatsAppInbound, WhatsappTextOptions } from './interfaces/whatsapp-service.interface';
import { MetaAdapter } from './adapters/meta.adapter';
import { WhatsappProviderFactory } from './whatsapp-provider.factory';
import { contentFromMetaMessage, findMetaRawMessage, type InboundRow } from './meta-inbound-content.util';
import { linkQuotedReply, quotedFromEvolutionBody, quotedFromMetaMessage } from '../../common/message-reply';
import { HelperWebhook } from '../../ai-helper/helper-webhook';

@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);

  constructor(
    @InjectRepository(WhatsappChannel)
    private readonly whatsappChannelRepository: Repository<WhatsappChannel>,
    @InjectRepository(BotMessage)
    private readonly messageRepository: Repository<BotMessage>,
    private readonly whatsappChannelService: WhatsappChannelService,
    private readonly providerFactory: WhatsappProviderFactory,
    private readonly metaAdapter: MetaAdapter,
    private readonly agentRoutingService: AgentRoutingService,
    @Optional() private readonly coexistence?: CoexistenceService,
  ) {}

  async resolveMetaDisplayPhoneNumber(
    channel: WhatsappChannel | null,
  ): Promise<string | null> {
    if (!channel || channel.provider_type !== 'meta') {
      return null;
    }
    return this.metaAdapter.resolveDisplayPhoneNumber(channel);
  }

  /** With a phone: the number that customer uses (several numbers per company); without: the main number. */
  async getChannelForCompany(companyId: number, phone?: string | null) {
    return phone ? this.whatsappChannelService.getForCustomer(companyId, phone) : this.whatsappChannelService.getForCompany(companyId);
  }

  /** Remembers which of the company's numbers a customer wrote to (replies go from it; reports per number). */
  private async rememberCustomerNumber(channel: WhatsappChannel, phone: string, messageId: string | undefined) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    const channelId = Number(channel.id);
    if (!digits || !channelId) return;
    await this.messageRepository.manager.query(
      `UPDATE bot_channel_user SET whatsapp_channel_id = $3, first_whatsapp_channel_id = COALESCE(first_whatsapp_channel_id, $3)
        WHERE company_id = $1 AND platform = 'whatsapp' AND external_user_id = $2
          AND (whatsapp_channel_id IS DISTINCT FROM $3 OR first_whatsapp_channel_id IS NULL)`,
      [Number(channel.company_id), digits, channelId]);
    if (messageId?.trim()) {
      await this.messageRepository.manager.query(
        `UPDATE bot_message SET whatsapp_channel_id = $2 WHERE provider_message_id = $1 AND platform = 'whatsapp' AND whatsapp_channel_id IS NULL`,
        [messageId.trim(), channelId]);
    }
  }

  async resolveChannelForInbound(
    normalized: NormalizedWhatsAppInbound,
  ): Promise<WhatsappChannel | null> {
    if (normalized.provider === 'meta') {
      return this.whatsappChannelRepository
        .createQueryBuilder('wc')
        .where('wc.provider_type = :provider', { provider: 'meta' })
        .andWhere('wc.meta_phone_number_id = :phoneNumberId', {
          phoneNumberId: normalized.routing_key,
        })
        .orderBy('wc.id', 'ASC')
        .getOne();
    }

    return this.whatsappChannelRepository
      .createQueryBuilder('wc')
      .where(
        `(LOWER(TRIM(wc.instance_name)) = LOWER(TRIM(:instance))
          OR LOWER(TRIM(COALESCE(wc.evolution_instance_name, ''))) = LOWER(TRIM(:instance)))`,
        { instance: normalized.routing_key },
      )
      .orderBy('wc.id', 'ASC')
      .getOne();
  }

  normalizeInboundWebhook(body: unknown): NormalizedWhatsAppInbound | null {
    return this.providerFactory.normalizeInboundWebhook(body);
  }

  async processInboundWebhook(body: unknown) {
    // the Agent Metra AI Helper number (owners teach their bot there): never a business inbox
    if (await HelperWebhook.take(body)) return { accepted: true, ai_helper: true };
    // WhatsApp Business app + Cloud API on one number: messages sent from the phone, past chats, phone contacts
    const coexistence = await this.coexistence?.handle(body).catch((error: unknown) => {
      this.logger.warn(`coexistence webhook failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    const statusResult = await this.processMetaStatusCallbacks(body);
    const normalizedMessages = this.providerFactory.normalizeInboundWebhooks(body);
    if (!normalizedMessages.length) {
      return statusResult ?? coexistence ?? { accepted: false, reason: 'unsupported_payload' };
    }

    const results: Awaited<ReturnType<WhatsappService['processNormalizedInbound']>>[] = [];
    for (const [index, normalized] of normalizedMessages.entries()) {
      results.push(await this.processNormalizedInbound(body, normalized, index === 0));
    }
    return results.length === 1
      ? results[0]
      : { accepted: true, processed: results.length, results };
  }

  private async processMetaStatusCallbacks(body: unknown) {
    const payload = ((body as Record<string, unknown>)?.body as Record<string, unknown>) ?? (body as Record<string, unknown>) ?? {};
    if (payload.object !== 'whatsapp_business_account') return null;
    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    let updated = 0;
    for (const rawEntry of entries) {
      const entry = rawEntry as Record<string, unknown>;
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const rawChange of changes) {
        const value = (rawChange as Record<string, unknown>)?.value as Record<string, unknown> | undefined;
        const statuses = Array.isArray(value?.statuses) ? value.statuses : [];
        for (const rawStatus of statuses) {
          const item = rawStatus as Record<string, unknown>;
          const messageId = String(item.id ?? '').trim();
          const nextStatus = this.normalizeDeliveryStatus(String(item.status ?? '').trim());
          if (!messageId || !nextStatus) continue;
          // statuses can arrive out of order: never go back (read → delivered); failed always wins
          const result = await this.messageRepository
            .createQueryBuilder()
            .update(BotMessage)
            .set({ delivery_status: nextStatus })
            .where('provider_message_id = :messageId', { messageId })
            .andWhere("platform = 'whatsapp'")
            .andWhere("direction::text = 'outbound'")
            .andWhere(`(:next = 'failed' OR (COALESCE(delivery_status, '') NOT IN ('failed', 'read') AND NOT (delivery_status = 'delivered' AND :next = 'sent')))`, { next: nextStatus })
            .execute();
          updated += Number(result.affected ?? 0);
          if (nextStatus === 'failed') {
            // keep Meta's reason (number not on WhatsApp, 24h window …) for the broadcast report
            const errors = Array.isArray(item.errors) ? (item.errors as Array<Record<string, unknown>>) : [];
            const reason = errors
              .map((e) => String((e.error_data as Record<string, unknown> | undefined)?.details ?? e.title ?? e.message ?? e.code ?? ''))
              .filter(Boolean).join('; ').slice(0, 500);
            const codes = errors.map((e) => String(e.code ?? '')).filter(Boolean).join(',');
            this.logger.warn(`WhatsApp message ${messageId} failed: code ${codes || '-'} ${reason || 'no reason given'}`);
            await this.messageRepository.manager.query(
              `UPDATE marketing_broadcast_recipient SET error = COALESCE(NULLIF($2, ''), 'failed after sending'), updated_at = NOW() WHERE provider_message_id = $1`,
              [messageId, reason]).catch(() => undefined);
          }
        }
      }
    }
    return updated > 0 ? { accepted: true, status_updates: updated } : null;
  }

  private normalizeDeliveryStatus(status: string): 'sent' | 'delivered' | 'read' | 'failed' | null {
    const normalized = status.toLowerCase();
    if (normalized === 'sent') return 'sent';
    if (normalized === 'delivered') return 'delivered';
    if (normalized === 'read') return 'read';
    if (normalized === 'failed') return 'failed';
    return null;
  }
  /**
   * Builds the chat row for an inbound message.
   * Meta: read the full message from the raw webhook (location, contact, document name,
   * video, sticker…) – the adapter alone only gives "[location]" / "[document]".
   */
  private buildInboundRow(body: unknown, normalized: NormalizedWhatsAppInbound): InboundRow | { skip: string } | null {
    const adapterText = normalized.message?.trim() ?? '';
    const adapterMediaUrl = normalized.meta_media_id?.trim() ? `meta-media:${normalized.meta_media_id.trim()}` : null;

    if (normalized.provider === 'meta') {
      const raw = findMetaRawMessage(body, normalized.message_id);
      if (raw) {
        const rich = contentFromMetaMessage(raw);
        if ('skip' in rich) return rich;
        // keep what Meta sent for a message we cannot show, so the next case can be handled
        if (!('skip' in rich) && rich.content.startsWith('[unsupported]')) {
          this.logger.warn(`WhatsApp unsupported message: ${JSON.stringify(raw).slice(0, 1500)}`);
        }
        return {
          // voice notes: keep the adapter's text only if it is a real transcript,
          // not a placeholder like "[voice note]" (those show as a voice player anyway)
          content:
            rich.message_type === 'voice' && adapterText && !/^\[[^\]]*\]$/.test(adapterText)
              ? adapterText
              : rich.content || adapterText,
          message_type: rich.message_type,
          media_url: rich.media_url ?? adapterMediaUrl,
        };
      }
    }

    if (!adapterText) return null;
    return {
      content: adapterText,
      message_type:
        normalized.input_type === 'voice'
          ? 'voice'
          : normalized.input_type === 'image'
            ? 'image'
            : normalized.input_type === 'system'
              ? 'system'
              : 'text',
      media_url: adapterMediaUrl,
    };
  }

  /**
   * The real content of a message we first saved as "[unsupported]" (same Meta message id, same company):
   * replaces the placeholder and returns its conversation id, else null.
   */
  async fillUnsupportedPlaceholder(
    channel: Pick<WhatsappChannel, 'company_id'>,
    normalized: Pick<NormalizedWhatsAppInbound, 'message_id'>,
    row: InboundRow | null,
  ): Promise<number | null> {
    const messageId = normalized.message_id?.trim();
    if (!messageId || !row?.content || row.content.startsWith('[unsupported]')) return null;
    const rows: Array<{ conversation_id: number }> = await this.messageRepository.manager.query(
      `UPDATE bot_message m SET content = $3, message_type = $4, media_url = COALESCE($5, m.media_url), updated_at = NOW()
         FROM bot_conversation c JOIN bot_channel_user cu ON cu.id = c.bot_channel_user_id
        WHERE m.conversation_id = c.id AND cu.company_id = $2 AND m.provider_message_id = $1 AND m.platform = 'whatsapp'
          AND m.direction::text = 'inbound' AND m.content LIKE '[unsupported]%'
        RETURNING m.conversation_id`,
      [messageId, Number(channel.company_id), row.content, row.message_type, row.media_url ?? null]).catch((error: unknown) => {
      this.logger.warn(`unsupported placeholder not filled: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    });
    // pg returns [rows, count] for UPDATE … RETURNING through manager.query
    const list = (Array.isArray(rows[0]) ? rows[0] : rows) as Array<{ conversation_id: number }>;
    return list.length ? Number(list[0].conversation_id) : null;
  }

  private async processNormalizedInbound(
    body: unknown,
    normalized: NormalizedWhatsAppInbound,
    forwardMeta: boolean,
  ) {
    if (normalized.from_me || !normalized.phone) {
      return { accepted: true, ignored: true, normalized };
    }

    const row = this.buildInboundRow(body, normalized);
    if (row && 'skip' in row) {
      // e.g. a reaction – nothing to show in the chat, and nothing for the bot to answer
      return { accepted: true, ignored: true, reason: row.skip, normalized };
    }

    const channel = await this.resolveChannelForInbound(normalized);
    if (!channel) {
      this.logger.warn(
        `No WhatsApp channel matched provider=${normalized.provider} routing_key=${normalized.routing_key}`,
      );
      return { accepted: true, routed: false, normalized };
    }

    await this.whatsappChannelRepository.update(channel.id, { last_used_at: new Date() });

    // Meta (mostly coexistence numbers, first message after an ad) first sends a message as "unsupported – This message
    // is unavailable" and a few seconds later the SAME message id again with the real text and the ad (referral).
    // Fill the placeholder with the real message and let ad tracking and the bot see it.
    const upgraded = await this.fillUnsupportedPlaceholder(channel, normalized, row);
    if (upgraded) {
      await MarketingHook.run(body, 'whatsapp');
      const botOn = channel.bot_enabled !== false;
      const sales = botOn && SalesBotHook.isActive() && (await SalesBotHook.notify({
        companyId: Number(channel.company_id), conversationId: upgraded, phone: normalized.phone, provider: normalized.provider,
      }));
      return { accepted: true, routed: true, upgraded_unsupported: true, company_id: Number(channel.company_id), provider: normalized.provider, normalized, sales_bot: sales };
    }

    const routing = await this.agentRoutingService.handleWhatsAppInboundForRouting(
      Number(channel.company_id),
      normalized.phone,
      normalized.display_name,
      row?.content
        ? {
            content: row.content,
            message_type: row.message_type,
            media_url: row.media_url,
            source: 'customer',
            provider_message_id: normalized.message_id?.trim() || undefined,
          }
        : undefined,
      { serviceMessage: looksLikeServiceMessage(row?.content, { phone: normalized.phone, name: normalized.display_name }),
        officialSender: isOfficialSender(normalized.phone, normalized.display_name) },
    );

    // OTP / service messages from other companies: kept for admins only – no flows, ads, AI or agent
    if (routing.system) {
      return { accepted: true, routed: true, system: true, company_id: Number(channel.company_id), provider: normalized.provider, normalized, agent_routing: routing };
    }

    // several numbers per company: remember which one this customer wrote to (never blocks the message)
    if (routing.conversationId && !routing.duplicate) {
      await this.rememberCustomerNumber(channel, normalized.phone, normalized.message_id)
        .catch((error: unknown) => this.logger.warn(`customer number not saved: ${error instanceof Error ? error.message : String(error)}`));
    }

    // the customer replied to (quoted) an earlier message: keep the quote for the inbox and the AI
    if (routing.conversationId && !routing.duplicate && normalized.message_id) {
      const quoted = normalized.provider === 'meta'
        ? quotedFromMetaMessage(findMetaRawMessage(body, normalized.message_id))
        : quotedFromEvolutionBody(body, normalized.message_id);
      if (quoted) {
        await linkQuotedReply(this.messageRepository.manager, Number(routing.conversationId), normalized.message_id.trim(), quoted)
          .catch((error: unknown) => this.logger.warn(`quoted reply not saved: ${error instanceof Error ? error.message : String(error)}`));
      }
    }

    // ad tracking (Click-to-WhatsApp, Cloud API and QR WhatsApp): saved before flows and the AI so they know which ad it was
    if (routing.conversationId && !routing.duplicate) await MarketingHook.run(body, 'whatsapp');

    // Automation flows (first message / keyword / ad / waiting answers) go first; a handled message gets no AI reply
    const flowHandled =
      Boolean(routing.conversationId) && !routing.duplicate && normalized.input_type !== 'system' && Boolean(row?.content) &&
      (await FlowHook.inbound({
        companyId: Number(channel.company_id),
        conversationId: Number(routing.conversationId),
        platform: 'whatsapp',
        text: row?.content ?? '',
        adId: normalized.provider === 'meta' ? adIdOf(findMetaRawMessage(body, normalized.message_id)) : null,
      }));

    // Python sales bot (SALES_BOT_URL): owns bot replies for Meta and Evolution.
    // a number with the AI bot switched off is answered by the team only
    const botOnThisNumber = channel.bot_enabled !== false;
    const salesBotHandled =
      !flowHandled &&
      botOnThisNumber &&
      SalesBotHook.isActive() &&
      Boolean(routing.conversationId) &&
      !routing.duplicate &&
      normalized.input_type !== 'system' &&
      (await SalesBotHook.notify({
        companyId: Number(channel.company_id),
        conversationId: Number(routing.conversationId),
        phone: normalized.phone,
        provider: normalized.provider,
      }));

    if (
      !flowHandled &&
      botOnThisNumber &&
      !SalesBotHook.isActive() &&
      normalized.provider === 'meta' &&
      forwardMeta &&
      normalized.input_type !== 'system'
    ) {
      void this.forwardMetaInboundToN8nBot(body, {
        companyId: Number(channel.company_id),
        conversationId: routing.conversationId,
      });
    }

    return {
      accepted: true,
      routed: true,
      company_id: Number(channel.company_id),
      provider: normalized.provider,
      normalized,
      agent_routing: routing,
      sales_bot: salesBotHandled,
      n8n_forwarded:
        !SalesBotHook.isActive() &&
        normalized.provider === 'meta' &&
        forwardMeta &&
        normalized.input_type !== 'system',
    };
  }

  /** Meta webhook hits Nest first; forward raw payload to n8n AI workflow. */
  private async forwardMetaInboundToN8nBot(
    body: unknown,
    context: { companyId: number; conversationId: number | null },
  ): Promise<void> {
    const forwardEnabled =
      String(process.env.N8N_FORWARD_META_INBOUND ?? 'true').toLowerCase() !==
      'false';
    if (!forwardEnabled) {
      return;
    }

    const url = (
      process.env.N8N_WHATSAPP_WEBHOOK_URL ??
      process.env.EVOLUTION_WEBHOOK_URL ??
      ''
    ).trim();
    if (!url) {
      this.logger.debug('N8N_WHATSAPP_WEBHOOK_URL not set; skipping Meta n8n forward');
      return;
    }

    const timeoutMs = Math.max(
      15000,
      Number(process.env.META_N8N_FORWARD_TIMEOUT_MS ?? 120000) || 120000,
    );

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        this.logger.warn(
          `Meta n8n forward failed: ${response.status} ${response.statusText}`,
        );
        return;
      }

      const conversationId = Number(context.conversationId ?? 0);
      if (conversationId <= 0) {
        return;
      }

      let rawPayload: unknown = null;
      try {
        rawPayload = await response.json();
      } catch {
        return;
      }

      const payload = this.extractN8nWebhookPayload(rawPayload);
      const reply = String(payload?.reply ?? '').trim();
      if (reply) {
        await this.agentRoutingService.persistOutboundBotReply(
          context.companyId,
          conversationId,
          reply,
          { source: 'meta_bot' },
        );
      }

      const imageUrls = Array.isArray(payload?.product_image_urls)
        ? payload.product_image_urls
            .map((item) => String(item ?? '').trim())
            .filter(Boolean)
        : [];
      if (imageUrls.length) {
        await this.agentRoutingService.persistOutboundProductImages(
          context.companyId,
          conversationId,
          imageUrls,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Meta n8n forward error: ${message}`);
    }
  }

  private extractN8nWebhookPayload(raw: unknown): Record<string, unknown> | null {
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    if (Array.isArray(raw)) {
      const first = raw[0];
      if (first && typeof first === 'object' && 'json' in first) {
        const nested = (first as { json?: unknown }).json;
        return nested && typeof nested === 'object'
          ? (nested as Record<string, unknown>)
          : null;
      }
      return null;
    }
    const record = raw as Record<string, unknown>;
    if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
      return record.data as Record<string, unknown>;
    }
    return record;
  }

  async sendText(companyId: number, toPhone: string, text: string, options: WhatsappTextOptions = {}) {
    if (isTestPhone(toPhone)) return testSendResult(); // Customer simulator number: never sent to WhatsApp
    const channel = await this.whatsappChannelService.getForCustomer(companyId, toPhone);
    if (!channel) {
      throw new NotFoundException('WhatsApp channel not configured for this company.');
    }
    const adapter = this.providerFactory.getAdapterForChannel(channel);
    const result = await adapter.sendText(channel, toPhone, text, options);
    return { provider: adapter.provider, sent: true, messageId: result.messageId };
  }

  async sendMedia(
    companyId: number,
    toPhone: string,
    media: {
      buffer: Buffer;
      mimetype: string;
      fileName: string;
      caption?: string;
      mediaType: 'image' | 'document' | 'audio' | 'video';
    },
  ) {
    if (isTestPhone(toPhone)) return testSendResult(); // Customer simulator number: never sent to WhatsApp
    const channel = await this.whatsappChannelService.getForCustomer(companyId, toPhone);
    if (!channel) {
      throw new NotFoundException('WhatsApp channel not configured for this company.');
    }
    const adapter = this.providerFactory.getAdapterForChannel(channel);
    const result = await adapter.sendMedia(channel, toPhone, media);
    return { provider: adapter.provider, sent: true, messageId: result.messageId };
  }

  async verifyMetaWebhookToken(verifyToken: string): Promise<boolean> {
    const token = verifyToken.trim();
    if (!token) {
      return false;
    }
    // the platform-wide token (one Meta app for every shop) – the per-shop token is only for shops with their own Meta app
    const platformToken = process.env.META_WEBHOOK_VERIFY_TOKEN?.trim();
    if (platformToken && token === platformToken) {
      return true;
    }
    const match = await this.whatsappChannelRepository.findOne({
      where: {
        provider_type: 'meta',
        meta_verify_token: token,
      },
    });
    return Boolean(match);
  }

  getPublicWebhookUrls(apiBaseUrl: string) {
    const base = apiBaseUrl.replace(/\/+$/, '');
    return {
      meta_webhook_url: `${base}/integrations/whatsapp/webhook/meta`,
      evolution_webhook_url: `${base}/integrations/whatsapp/webhook/evolution`,
      unified_webhook_url: `${base}/integrations/whatsapp/webhook`,
    };
  }

  toRoutingContext(channel: WhatsappChannel | null) {
    const provider = (channel?.provider_type ?? 'evolution') as 'evolution' | 'meta';
    return {
      provider_type: provider,
      channel_instance: channel?.instance_name ?? '',
      evaluation_whatsapp_key: channel?.evaluation_whatsapp_key ?? '',
      meta_phone_number_id: channel?.meta_phone_number_id ?? '',
      meta_access_token: channel?.meta_access_token ?? '',
      meta_waba_id: channel?.meta_waba_id ?? '',
      meta_verify_token: channel?.meta_verify_token ?? '',
      evolution_api_base:
        channel?.evolution_api_base ??
        process.env.EVOLUTION_API_BASE ??
        process.env.EVOLUTION_BASE_URL ??
        '',
    };
  }
}
