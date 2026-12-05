import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { BotOrder, type BotOrderStatus } from './bot-order.entity';

@Entity('bot_order_status_history')
export class BotOrderStatusHistory {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  order_id: number;

  @Column({ type: 'enum', enum: ['Pending', 'Waiting', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'] })
  status: BotOrderStatus;

  @Column({ type: 'text', nullable: true })
  message: string | null;

  /** who changed the status (null = the system / bot) */
  @Column({ type: 'int', nullable: true })
  changed_by_user_id: number | null;

  /** "Dewmini", "Bot", … – shown as "Confirmed by Dewmini" */
  @Column({ type: 'varchar', length: 120, nullable: true })
  changed_by_name: string | null;

  /** why (a cancel needs a reason) */
  @Column({ type: 'text', nullable: true })
  note: string | null;

  @ManyToOne(() => BotOrder, (order) => order.statusHistory, { nullable: false, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'order_id' })
  order: BotOrder;

  @CreateDateColumn({ type: 'timestamp', name: 'created_at' })
  created_at: Date;
}
