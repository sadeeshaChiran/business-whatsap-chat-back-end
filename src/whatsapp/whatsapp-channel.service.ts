import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Company } from '../company/entities/company.entity';
import { WhatsappChannel } from './entities/whatsapp-channel.entity';
import { adoptOldChats } from './release-whatsapp-channel';

export type WhatsappChannelSnapshot = {
  instance_name: string | null;
  evaluation_whatsapp_key: string | null;
  status: string | null;
  provider_type: 'evolution' | 'meta' | null;
  meta_phone_number_id: string | null;
  meta_waba_id: string | null;
  evolution_api_base: string | null;
};

@Injectable()
export class WhatsappChannelService {
  private readonly logger = new Logger(WhatsappChannelService.name);
  constructor(
    @InjectRepository(WhatsappChannel)
    private readonly whatsappChannelRepository: Repository<WhatsappChannel>,
    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,
  ) {}

  normalizePhone(value: string | null | undefined): string | null {
    if (!value) {
      return null;
    }
    const digits = value.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) {
      return null;
    }
    return digits;
  }

  /** One company phone per company; no other company may use the same digits. */
  async assertUniqueCompanyPhone(companyId: number, phoneDigits: string) {
    const companies = await this.companyRepository.find();
    const conflict = companies.find((row) => {
      if (Number(row.id) === Number(companyId)) {
        return false;
      }
      return this.normalizePhone(row.phone) === phoneDigits;
    });
    if (conflict) {
      throw new ConflictException(
        'This phone number is already used by another company.',
      );
    }
  }

  /** The company's main number (the first one when none is marked). */
  async getForCompany(companyId: number) {
    return this.whatsappChannelRepository.findOne({
      where: { company_id: companyId },
      order: { is_primary: 'DESC', id: 'ASC' },
    });
  }

  /** Every number of the company, main number first. */
  async listForCompany(companyId: number) {
    return this.whatsappChannelRepository.find({
      where: { company_id: companyId },
      order: { is_primary: 'DESC', id: 'ASC' },
    });
  }

  /**
   * The number to answer a customer from: the one they wrote to last, else the main number.
   * With one number this is always the main number.
   */
  async getForCustomer(companyId: number, phone: string | null | undefined) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (digits) {
      const [row] = await this.whatsappChannelRepository.query(
        `SELECT cu.whatsapp_channel_id AS id FROM bot_channel_user cu
          WHERE cu.company_id = $1 AND cu.platform = 'whatsapp' AND cu.external_user_id = $2 AND cu.whatsapp_channel_id IS NOT NULL
          LIMIT 1`, [companyId, digits]).catch(() => []) as Array<{ id: number }>;
      if (row?.id) {
        const channel = await this.whatsappChannelRepository.findOne({ where: { id: Number(row.id), company_id: companyId } });
        if (channel) return channel;
      }
    }
    return this.getForCompany(companyId);
  }

  mapEvolutionState(state: string | null | undefined): string {
    const normalized = (state ?? '').trim().toLowerCase();
    if (normalized === 'open') {
      return 'CONNECTED';
    }
    if (normalized === 'connecting') {
      return 'CONNECTING';
    }
    return 'DISCONNECTED';
  }

  async upsertForCompany(
    companyId: number,
    companyName: string,
    patch: Partial<WhatsappChannel>,
  ): Promise<WhatsappChannel> {
    const existing = await this.getForCompany(companyId);

    if (existing) {
      return this.whatsappChannelRepository.save({
        ...existing,
        ...patch,
        company_name: companyName,
      });
    }

    const instanceName = patch.instance_name?.trim();
    const metaPhoneNumberId = patch.meta_phone_number_id?.trim();
    // Allow saving without WhatsApp credentials — use a placeholder so the
    // channel row is created and can be updated later once credentials are added.
    const resolvedInstanceName =
      instanceName || metaPhoneNumberId || `company-${companyId}`;

    const created = await this.whatsappChannelRepository.save(
      this.whatsappChannelRepository.create({
        company_id: companyId,
        company_name: companyName,
        instance_name: resolvedInstanceName,
        evaluation_whatsapp_key: patch.evaluation_whatsapp_key ?? null,
        provider_type: patch.provider_type ?? 'meta',
        meta_phone_number_id: patch.meta_phone_number_id ?? null,
        meta_access_token: patch.meta_access_token ?? null,
        meta_waba_id: patch.meta_waba_id ?? null,
        meta_verify_token: patch.meta_verify_token ?? null,
        evolution_api_base: patch.evolution_api_base ?? null,
        role_type: 'general',
        status: patch.status ?? 'DISCONNECTED',
        weight: 1,
        created_at: new Date(),
      }),
    );
    await this.adoptOldChats(companyId, Number(created.id));
    return created;
  }

  /** Another number for the company (not the main one). The first number of a company becomes its main number. */
  async addNumber(companyId: number, companyName: string, patch: Partial<WhatsappChannel>): Promise<WhatsappChannel> {
    const count = await this.whatsappChannelRepository.count({ where: { company_id: companyId } });
    const saved = await this.whatsappChannelRepository.save(this.whatsappChannelRepository.create({
      company_id: companyId,
      company_name: companyName,
      instance_name: patch.meta_phone_number_id?.trim() || `company-${companyId}-${Date.now()}`,
      provider_type: 'meta',
      role_type: 'general',
      status: 'CONNECTED',
      weight: 1,
      bot_enabled: true,
      is_primary: count === 0,
      created_at: new Date(),
      ...patch,
    }));
    await this.adoptOldChats(companyId, Number(saved.id));
    return saved;
  }

  /** The same number connected again: its earlier chats, agents and label come back (see adoptOldChats). */
  async adoptOldChats(companyId: number, channelId: number): Promise<number> {
    try {
      const moved = await adoptOldChats(this.whatsappChannelRepository.manager, companyId, channelId);
      if (moved > 0) this.logger.log(`WhatsApp number ${channelId}: ${moved} earlier customer(s) of the same number came back (company ${companyId})`);
      return moved;
    } catch (error) {
      this.logger.warn(`adopt old chats skipped: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  }

  toSnapshot(channel: WhatsappChannel | null): WhatsappChannelSnapshot {
    return {
      instance_name: channel?.instance_name ?? null,
      evaluation_whatsapp_key: channel?.evaluation_whatsapp_key ?? null,
      status: channel?.status ?? null,
      provider_type: (channel?.provider_type as 'evolution' | 'meta' | null) ?? 'meta',
      meta_phone_number_id: channel?.meta_phone_number_id ?? null,
      meta_waba_id: channel?.meta_waba_id ?? null,
      evolution_api_base: channel?.evolution_api_base ?? null,
    };
  }
}
