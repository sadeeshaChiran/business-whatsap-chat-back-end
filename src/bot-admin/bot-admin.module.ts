import { ChatMediaPublicController } from './chat-media-public.controller';
import { MetaSocialSenderService } from '../integrations/meta/meta-social-sender.service';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { Company } from '../company/entities/company.entity';
import { User } from '../users/entities/user.entity';
import { PusherService } from '../common/pusher.service';
import { BotAdminController } from './bot-admin.controller';
import { BotAdminService } from './bot-admin.service';
import { MessagePrivacyService } from './message-privacy';
import { SendSafetyService } from './send-safety';
import { LiveEventsSubscriber } from './live-events.subscriber';
import { BotChannelUser } from './entities/bot-channel-user.entity';
import { BotConversation } from './entities/bot-conversation.entity';
import { BotFlag } from './entities/bot-flag.entity';
import { BotMessage } from './entities/bot-message.entity';
import { BotMessageTemplate } from './entities/bot-message-template.entity';
import { BotOrderItem } from './entities/bot-order-item.entity';
import { BotOrderStatusHistory } from './entities/bot-order-status-history.entity';
import { BotOrderStatusTemplate } from './entities/bot-order-status-template.entity';
import { BotConversationLabel } from './entities/bot-conversation-label.entity';
import { BotCustomerLabel } from './entities/bot-customer-label.entity';
import { BotCustomerNote } from './entities/bot-customer-note.entity';
import { BotOrder } from './entities/bot-order.entity';
import { BotTrainingData } from './entities/bot-training-data.entity';
import { SupabaseCustomer } from '../supabase/entities/supabase-customer.entity';
import { WhatsappChannel } from '../whatsapp/entities/whatsapp-channel.entity';
import { MetaPageConnection } from '../meta/entities/meta-page-connection.entity';
import { EvolutionModule } from '../integrations/evolution/evolution.module';
import { AgentRoutingModule } from '../agent-routing/agent-routing.module';
import { WhatsappIntegrationModule } from '../integrations/whatsapp/whatsapp.module';
import { TrainingFilesPublicController } from './training-files';

@Module({
  imports: [
    AgentRoutingModule,
    WhatsappIntegrationModule,
    TypeOrmModule.forFeature([
      Company,
      SupabaseCustomer,
      WhatsappChannel,
      MetaPageConnection,
      BotChannelUser,
      BotConversation,
      BotConversationLabel,
      BotCustomerLabel,
      BotCustomerNote,
      BotMessage,
      BotMessageTemplate,
      BotTrainingData,
      BotFlag,
      BotOrder,
      BotOrderItem,
      BotOrderStatusHistory,
      BotOrderStatusTemplate,
      User,
    ]),
    AuthModule,
    EvolutionModule,
  ],
  // ChatMediaPublicController serves the signed public links (invoice PDFs, Instagram media)
  controllers: [BotAdminController, ChatMediaPublicController, TrainingFilesPublicController],
  providers: [BotAdminService, PusherService, MetaSocialSenderService, MessagePrivacyService, SendSafetyService, LiveEventsSubscriber],
  // the sales bot reuses order messages and invoices
  exports: [BotAdminService, MessagePrivacyService],
})
export class BotAdminModule {}
