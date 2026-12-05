import { FeatureGuard, RequiresFeature } from '../platform/feature.guard';
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Put,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  StreamableFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminOnly } from '../auth/decorators/roles.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { BotAdminService, type NoteListQuery, type OrderListQuery } from './bot-admin.service';
import { CreateBotTrainingDto } from './dto/create-bot-training.dto';
import { UpdateBotTrainingDto } from './dto/update-bot-training.dto';
import { BotUsersQueryDto } from './dto/bot-users-query.dto';
import { CreateContactDto } from './dto/create-contact.dto';
import { UpdateContactDto } from './dto/update-contact.dto';
import { ToggleBotUserDto } from './dto/toggle-bot-user.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { UpdateStatusTemplateDto } from './dto/update-status-template.dto';
import { CreateBotOrderDto } from './dto/create-bot-order.dto';
import { MessageFeedbackDto } from './dto/message-feedback.dto';
import { SendLocationDto } from './dto/send-location.dto';
import { SendContactDto } from './dto/send-contact.dto';
import { SendConversationMessageDto } from './dto/send-conversation-message.dto';
import { AssignConversationDto } from './dto/assign-conversation.dto';
import { UpdateLeadStageDto } from './dto/update-lead-stage.dto';
import { AssignConversationLabelsDto } from './dto/assign-conversation-labels.dto';
import { CreateBotCustomerLabelDto } from './dto/create-bot-customer-label.dto';
import { CreateBotCustomerNoteDto } from './dto/create-bot-customer-note.dto';
import { UpdateOrderNoteDto } from './dto/update-order-note.dto';
import { UpdateBotOrderDto } from './dto/update-bot-order.dto';
import { RawResponse } from '../common/decorators/raw-response.decorator';
import { SaveMessageTemplateDto, SendMessageTemplateDto } from './dto/save-message-template.dto';
import { MessagePrivacyService, maskRows, maskThread, type MessagePrivacy } from './message-privacy';

@Controller('bot')
@ApiTags('Bot Admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
export class BotAdminController {
  constructor(
    private readonly botAdminService: BotAdminService,
    private readonly privacy: MessagePrivacyService,
  ) { }

  /** Settings → Inbox privacy (owner): hide the message text of WhatsApp / Messenger / Instagram chats in the inbox. */
  @Get('message-privacy')
  getMessagePrivacy(@CurrentUser() user: AuthenticatedUser) {
    return this.privacy.get(Number(user.company_id));
  }

  @Put('message-privacy')
  @AdminOnly()
  setMessagePrivacy(@CurrentUser() user: AuthenticatedUser, @Body() body: Partial<MessagePrivacy>) {
    return this.privacy.set(Number(user.company_id), body ?? {});
  }

  @Get('stats')
  getStats(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.getStats(user);
  }

  @Get('users')
  getUsers(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: BotUsersQueryDto,
  ) {
    return this.botAdminService.getUsers(user, query);
  }

  @Post('contacts')
  createContact(@CurrentUser() user: AuthenticatedUser, @Body() payload: CreateContactDto) {
    return this.botAdminService.createContact(user, payload);
  }

  @Patch('contacts/:id')
  updateContact(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number, @Body() payload: UpdateContactDto) {
    return this.botAdminService.updateContact(user, id, payload);
  }

  @Delete('contacts/:id')
  deleteContact(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.botAdminService.deleteContact(user, id);
  }
  @Post('user/:id/toggle')
  toggleUser(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: ToggleBotUserDto,
  ) {
    return this.botAdminService.toggleUser(user, id, payload);
  }

  @Get('conversations')
  async getConversations(
    @CurrentUser() user: AuthenticatedUser,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    const rows = await this.botAdminService.getConversations(
      user,
      page == null ? undefined : Number(page),
      limit == null ? undefined : Number(limit),
      search?.trim() || undefined,
    );
    return maskRows(rows, await this.privacy.get(Number(user.company_id)));
  }

  @Patch('conversations/:id/lead-stage')
  @UseGuards(FeatureGuard)
  @RequiresFeature('lead_management')
  updateLeadStage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpdateLeadStageDto,
  ) {
    return this.botAdminService.updateLeadStage(user, id, payload.lead_stage);
  }
  /** Admin: OTP / verification codes and other service messages sent to the business number (agents never see them). */
  @Get('system-messages')
  @AdminOnly()
  listSystemMessages(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.listSystemMessages(user);
  }

  @Get('system-messages/:channelUserId')
  @AdminOnly()
  systemMessages(@CurrentUser() user: AuthenticatedUser, @Param('channelUserId', ParseIntPipe) channelUserId: number) {
    return this.botAdminService.systemMessages(user, channelUserId);
  }

  /** Admin: move a chat to System messages (or back to a normal customer chat). */
  @Put('conversations/:id/system')
  @AdminOnly()
  setConversationSystem(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number, @Body() body: { system?: boolean }) {
    return this.botAdminService.setConversationSystem(user, id, body?.system !== false);
  }

  /** Admin: conversations waiting in the open/unassigned queue */
  @Get('conversations/unassigned')
  getUnassignedConversations(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.getUnassignedConversations(user);
  }

  /** Admin: manually assign an open conversation to an online agent */
  @Post('conversations/:id/assign')
  manualAssignConversation(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: AssignConversationDto,
  ) {
    return this.botAdminService.manualAssignConversation(
      user,
      id,
      payload.agent_id,
    );
  }

  @Get('conversations/evolution/messages')
  async getEvolutionInboxMessages(
    @CurrentUser() user: AuthenticatedUser,
    @Query('remoteJid') remoteJid: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const result = await this.botAdminService.getEvolutionInboxMessages(
      user,
      remoteJid,
      Number(page ?? 1),
      Number(limit ?? 30),
    );
    return maskThread(result as { messages?: Array<Record<string, any>> }, await this.privacy.get(Number(user.company_id)), 'whatsapp');
  }

  @Post('conversations/evolution/messages')
  sendEvolutionInboxMessage(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: SendConversationMessageDto,
    @Query('remoteJid') remoteJid: string,
  ) {
    return this.botAdminService.sendEvolutionInboxMessage(
      user,
      remoteJid,
      payload.text,
    );
  }

  @Get('message-templates')
  listMessageTemplates(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.listMessageTemplates(user);
  }

  @Post('message-templates')
  createMessageTemplate(@CurrentUser() user: AuthenticatedUser, @Body() payload: SaveMessageTemplateDto) {
    return this.botAdminService.createMessageTemplate(user, payload);
  }

  @Delete('message-templates/:id')
  deleteMessageTemplate(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.botAdminService.deleteMessageTemplate(user, id);
  }

  @Post('conversations/:id/messages/template/:templateId')
  sendConversationTemplate(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Param('templateId', ParseIntPipe) templateId: number,
    @Body() payload: SendMessageTemplateDto,
  ) {
    return this.botAdminService.sendConversationTemplate(user, id, templateId, payload);
  }
  @Get('conversations/:id/messages/search')
  async searchConversationMessages(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
  ) {
    const result = await this.botAdminService.searchConversationMessages(user, id, q ?? '', limit == null ? undefined : Number(limit));
    // hidden chat text is not searchable either
    return (await this.privacy.conversationHidden(Number(user.company_id), id)) ? { results: [] } : result;
  }

  /** Where the chat came from (ad / post / link / broadcast) – the banner at the top of the open chat. */
  @Get('conversations/:id/origin')
  conversationOrigin(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.botAdminService.conversationOrigin(user, id);
  }

  @Get('conversations/:id')
  async getConversation(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('before_id') beforeId?: string,
    @Query('after_id') afterId?: string,
    @Query('light') light?: string,
    @Query('peek') peek?: string,
  ) {
    const result = await this.botAdminService.getConversation(
      user,
      id,
      page == null ? undefined : Number(page),
      limit == null ? undefined : Number(limit),
      {
        beforeId: beforeId ? Number(beforeId) : undefined,
        afterId: afterId ? Number(afterId) : undefined,
        light: light === '1' || light === 'true',
        // the inbox loads a chat ahead (mouse over it) – that is not "read"
        peek: peek === '1' || peek === 'true',
      },
    );
    const platform = (result.conversation as { channelUser?: { platform?: string } } | null)?.channelUser?.platform;
    return maskThread(result, await this.privacy.get(Number(user.company_id)), platform);
  }

  @Get('conversations/:conversationId/messages/:messageId/media')
  @RawResponse()
  async getConversationMessageMedia(
    @CurrentUser() user: AuthenticatedUser,
    @Param('conversationId', ParseIntPipe) conversationId: number,
    @Param('messageId', ParseIntPipe) messageId: number,
  ) {
    if (await this.privacy.conversationHidden(Number(user.company_id), conversationId)) {
      throw new ForbiddenException('Messages of this channel are hidden (Settings → Inbox privacy).');
    }
    const media = await this.botAdminService.getConversationMessageMedia(
      user,
      conversationId,
      messageId,
    );
    return new StreamableFile(media.buffer, { type: media.contentType });
  }

  /** Must be registered before `conversations/:id/messages` so `/messages/media` is not swallowed. */
  @Post('conversations/:id/messages/media')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 16 * 1024 * 1024 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary' },
        caption: { type: 'string' },
      },
    },
  })
  sendConversationMedia(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: any,
    @Body('caption') caption?: string,
  ) {
    return this.botAdminService.sendConversationMedia(
      user,
      id,
      file,
      typeof caption === 'string' ? caption : undefined,
    );
  }

  @Post('conversations/:id/messages')
  sendConversationMessage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: SendConversationMessageDto,
  ) {
    return this.botAdminService.sendConversationMessage(user, id, payload.text, payload.reply_to_message_id, payload.confirm_risk === true);
  }

  /** Share a map location from the chat (the 📎 → Location button) */
  @Post('conversations/:id/messages/location')
  sendConversationLocation(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: SendLocationDto,
  ) {
    return this.botAdminService.sendConversationLocation(user, id, payload);
  }

  /** Share a contact card from the chat (the 📎 → Contact button) */
  @Post('conversations/:id/messages/contact')
  sendConversationContact(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: SendContactDto,
  ) {
    return this.botAdminService.sendConversationContact(user, id, payload);
  }

  /** Owner 👍 / 👎 on a bot reply: 👍 = style example, 👎 = better reply or "don't answer like this" */
  @AdminOnly()
  @Post('conversations/:id/messages/:messageId/feedback')
  messageFeedback(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Param('messageId', ParseIntPipe) messageId: number,
    @Body() payload: MessageFeedbackDto,
  ) {
    return this.botAdminService.setMessageFeedback(user, id, messageId, payload.rating, payload.better_reply);
  }

  /** Agent accepts their assigned pending conversation */
  @Post('conversations/:id/accept')
  acceptConversation(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.botAdminService.acceptConversation(user, id);
  }

  /** Agent rejects their assigned pending conversation */
  @Post('conversations/:id/reject')
  rejectConversation(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.botAdminService.rejectConversation(user, id);
  }

  /** The agent's inbox (same rows as the admin inbox, only the agent's own chats) */
  @Get('agent/inbox')
  getAgentInbox(@CurrentUser() user: AuthenticatedUser, @Query('page') page?: string, @Query('limit') limit?: string, @Query('search') search?: string) {
    return this.botAdminService.getAgentInbox(user, page ? Number(page) : 1, limit ? Number(limit) : 80, search?.trim() || undefined)
      .then(async (rows) => maskRows(rows, await this.privacy.get(Number(user.company_id))));
  }

  /** Get only conversations assigned to the currently logged-in agent */
  @Get('agent/conversations')
  getAgentConversations(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.getAgentConversations(user)
      .then(async (rows) => maskRows(rows, await this.privacy.get(Number(user.company_id))));
  }

  /** Orders for clients currently assigned to this agent only */
  @Get('agent/orders')
  getAgentOrders(@CurrentUser() user: AuthenticatedUser, @Query() query: OrderListQuery) {
    return this.botAdminService.getAgentOrders(user, query);
  }

  /** Toggle logged-in agent online/offline */
  @Post('agent/status/toggle')
  toggleOwnStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.toggleOwnStatus(user);
  }

  @AdminOnly()
  @Post('train')
  train(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: CreateBotTrainingDto,
  ) {
    return this.botAdminService.createTraining(user, payload);
  }

  @AdminOnly()
  @Post('train/upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        category: { type: 'string' },
      },
    },
  })
  uploadDocument(
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: any,
    @Body('category') category?: string,
    @Body('content') content?: string,
  ) {
    return this.botAdminService.uploadTrainingFile(user, file, category, content);
  }

  /** A photo / MP4 video / PDF for an AI knowledge entry (the bot can send it to customers). */
  @AdminOnly()
  @Post('train/files')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 16 * 1024 * 1024 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } })
  uploadTrainingAttachment(@CurrentUser() user: AuthenticatedUser, @UploadedFile() file: any) {
    return this.botAdminService.uploadTrainingAttachment(user, file);
  }

  @AdminOnly()
  @Get('train/history')
  getTrainingHistory(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.getTrainingHistory(user);
  }

  @AdminOnly()
  @Patch('train/:id')
  updateTraining(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpdateBotTrainingDto,
  ) {
    return this.botAdminService.updateTraining(user, id, payload);
  }
  @AdminOnly()
  @Delete('train/:id')
  deleteTraining(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.botAdminService.deleteTraining(user, id);
  }

  @Get('orders')
  getOrders(@CurrentUser() user: AuthenticatedUser, @Query() query: OrderListQuery) {
    return this.botAdminService.getOrders(user, query);
  }

  @Post('orders')
  createOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: CreateBotOrderDto,
  ) {
    return this.botAdminService.createOrder(user, payload);
  }

  @Post('orders/:id/status')
  updateOrderStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpdateOrderStatusDto,
  ) {
    return this.botAdminService.updateOrderStatus(user, id, payload);
  }

  @Post('orders/:id/send-invoice')
  sendOrderInvoice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.botAdminService.sendOrderInvoice(user, id);
  }

  @Post('orders/:id/note')
  updateOrderNote(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpdateOrderNoteDto,
  ) {
    return this.botAdminService.updateOrderNote(
      user,
      id,
      payload.admin_note ?? '',
    );
  }

  @Post('orders/:id/update')
  updateOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpdateBotOrderDto,
  ) {
    return this.botAdminService.updateOrder(user, id, payload);
  }

  @Delete('orders/:id')
  deleteOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.botAdminService.deleteOrder(user, id);
  }

  @Get('labels')
  listCustomerLabels(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.listCustomerLabels(user);
  }

  @Get('labels/assignments')
  listLabelAssignments(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.listLabelAssignments(user);
  }

  @Post('labels')
  createCustomerLabel(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: CreateBotCustomerLabelDto,
  ) {
    return this.botAdminService.createCustomerLabel(
      user,
      payload.name,
      payload.color_code,
    );
  }

  @Delete('labels/:id')
  deleteCustomerLabel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.botAdminService.deleteCustomerLabel(user, id);
  }

  @Post('conversations/:id/labels')
  assignConversationLabels(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: AssignConversationLabelsDto,
  ) {
    return this.botAdminService.assignConversationLabels(
      user,
      id,
      payload.label_ids,
    );
  }

  /** ?page=1&size=30&q=&status=open|checked|all&author=bot|team&agent=<id>|none&from=&to= → one page; no page = the old list */
  @Get('notes')
  listCustomerNotes(@CurrentUser() user: AuthenticatedUser, @Query() query: NoteListQuery) {
    return this.botAdminService.listCustomerNotes(user, query);
  }

  @Get('notes/channel-user/:channelUserId')
  listChannelUserNotes(
    @CurrentUser() user: AuthenticatedUser,
    @Param('channelUserId', ParseIntPipe) channelUserId: number,
  ) {
    return this.botAdminService.listChannelUserNotes(user, channelUserId);
  }

  @Post('notes')
  createCustomerNote(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: CreateBotCustomerNoteDto,
  ) {
    return this.botAdminService.createCustomerNote(
      user,
      payload.bot_channel_user_id,
      payload.content,
    );
  }

  /** Several notes at once: { ids: number[], checked?: boolean } */
  @Post('notes/check')
  setCustomerNotesChecked(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: { ids?: number[]; checked?: boolean },
  ) {
    return this.botAdminService.setCustomerNotesChecked(user, Array.isArray(payload?.ids) ? payload.ids : [], payload?.checked !== false);
  }

  /** Quick replies for the chat box (every team member reads and adds; edit / delete: the owner, or who wrote it) */
  @Get('quick-replies')
  getQuickReplies(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.getQuickReplies(user);
  }

  @Post('quick-replies')
  saveQuickReply(@CurrentUser() user: AuthenticatedUser, @Body() payload: { id?: number; shortcut?: string; text?: string }) {
    return this.botAdminService.saveQuickReply(user, payload ?? {});
  }

  @Delete('quick-replies/:id')
  deleteQuickReply(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.botAdminService.deleteQuickReply(user, id);
  }

  /** Menu badges: { chats, notes, orders } */
  @Get('badges')
  getBadges(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.getBadges(user);
  }

  @Patch('notes/:id/check')
  setCustomerNoteChecked(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: { checked?: boolean },
  ) {
    return this.botAdminService.setCustomerNoteChecked(user, id, payload.checked !== false);
  }

  @Delete('notes/:id')
  deleteCustomerNote(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.botAdminService.deleteCustomerNote(user, id);
  }

  @Post('notes/:id/send')
  sendCustomerNote(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.botAdminService.sendCustomerNote(user, id);
  }

  @Get('order-status-templates')
  getStatusTemplates(@CurrentUser() user: AuthenticatedUser) {
    return this.botAdminService.getStatusTemplates(user);
  }

  @Post('order-status-templates')
  updateStatusTemplate(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: UpdateStatusTemplateDto,
  ) {
    return this.botAdminService.updateStatusTemplate(user, payload);
  }
}
