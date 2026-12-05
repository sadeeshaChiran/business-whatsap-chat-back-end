import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntitySubscriberInterface, InsertEvent, RemoveEvent, UpdateEvent } from 'typeorm';
import { PusherService } from '../common/pusher.service';
import { BotCustomerNote } from './entities/bot-customer-note.entity';
import { BotOrder } from './entities/bot-order.entity';

/**
 * Live Orders / Notes pages: every order or note saved anywhere (bot, agent, admin) sends one small event
 * to the company channel, so the open pages and the menu badges refresh without a reload.
 * A new order for a customer who already ordered in the last 24 hours also makes a bell alert ("same customer again").
 */
@Injectable()
export class LiveEventsSubscriber implements EntitySubscriberInterface {
  private readonly logger = new Logger(LiveEventsSubscriber.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource, private readonly pusher: PusherService) {
    if (!dataSource.subscribers.includes(this)) dataSource.subscribers.push(this);
  }

  afterInsert(event: InsertEvent<unknown>) {
    this.changed(event.entity, 'created');
    if (event.entity instanceof BotOrder) void this.repeatOrderAlert(event.entity);
  }

  afterUpdate(event: UpdateEvent<unknown>) {
    this.changed(event.entity ?? event.databaseEntity, 'updated');
  }

  afterRemove(event: RemoveEvent<unknown>) {
    this.changed(event.entity ?? event.databaseEntity, 'deleted', event.entityId);
  }

  private changed(entity: unknown, action: string, removedId?: unknown) {
    try {
      if (entity instanceof BotOrder || (entity && typeof entity === 'object' && 'total_amount' in entity && 'bot_channel_user_id' in entity)) {
        const order = entity as BotOrder;
        if (!order.company_id) return;
        this.pusher.trigger(`company-${order.company_id}`, 'order_changed', {
          action, order_id: Number(order.id ?? removedId) || null, channel_user_id: Number(order.bot_channel_user_id) || null, agent_id: order.agent_id ?? null,
        });
      } else if (entity instanceof BotCustomerNote || (entity && typeof entity === 'object' && 'content' in entity && 'checked_by_admin' in entity)) {
        const note = entity as BotCustomerNote;
        if (!note.company_id) return;
        this.pusher.trigger(`company-${note.company_id}`, 'note_changed', {
          action, note_id: Number(note.id ?? removedId) || null, channel_user_id: Number(note.bot_channel_user_id) || null,
          checked: Boolean(note.checked_by_admin), by_bot: note.created_by_user_id == null,
        });
      }
    } catch {
      /* a live update must never break a save */
    }
  }

  /** Same customer ordered again within 24 hours → one bell alert (team checks it is not a double order). */
  private async repeatOrderAlert(order: BotOrder) {
    try {
      if (!order.id || !order.company_id || !order.bot_channel_user_id) return;
      const earlier: Array<{ id: number; order_no: number | null; created_at: Date }> = await this.dataSource.query(
        `SELECT id, order_no, created_at FROM bot_order
          WHERE company_id = $1 AND bot_channel_user_id = $2 AND id <> $3 AND status <> 'Cancelled'
            AND created_at >= NOW() - INTERVAL '24 hours'
          ORDER BY id DESC LIMIT 3`,
        [order.company_id, order.bot_channel_user_id, order.id]);
      if (!earlier.length) return;
      const [chat] = await this.dataSource.query(
        `SELECT c.id FROM bot_conversation c WHERE c.bot_channel_user_id = $1 ORDER BY c.id DESC LIMIT 1`, [order.bot_channel_user_id]);
      const [fresh] = await this.dataSource.query(`SELECT order_no FROM bot_order WHERE id = $1`, [order.id]);
      const no = (value: { id: number; order_no?: number | null }) => `#${value.order_no && value.order_no > 0 ? value.order_no : value.id}`;
      const name = order.customer_name || order.customer_phone || 'A customer';
      const title = `Same customer ordered again – ${name}`.slice(0, 255);
      const message = `Order ${no({ id: order.id, order_no: fresh?.order_no })} – this customer already has ${earlier.map(no).join(', ')} in the last 24 hours. Check it is not a double order.`;
      await this.dataSource.query(
        `INSERT INTO bot_notification (company_id, kind, priority, title, message, conversation_id, order_id) VALUES ($1, 'repeat_order', 'HIGH', $2, $3, $4, $5)`,
        [order.company_id, title, message, chat?.id ?? null, order.id]);
      this.pusher.trigger(`company-${order.company_id}`, 'bot_notification', {
        kind: 'repeat_order', priority: 'HIGH', title, message, conversation_id: chat?.id ?? null, order_id: order.id,
      });
    } catch (error) {
      this.logger.warn(`repeat order alert skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
