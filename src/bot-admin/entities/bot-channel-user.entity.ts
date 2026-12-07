import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { BotConversation } from './bot-conversation.entity';
import { BotFlag } from './bot-flag.entity';

@Entity('bot_channel_user')
export class BotChannelUser {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  company_id: number;

  @Column({ type: 'int', nullable: true })
  app_user_id: number | null;

  @Column({ type: 'varchar', length: 30 })
  platform: string;

  @Column({ type: 'varchar', length: 255 })
  external_user_id: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  source_account_id: string | null;

  @Column({ type: 'varchar', length: 255, default: '' })
  display_name: string;

  @Column({ type: 'varchar', length: 30, default: 'English' })
  language: string;

  @Column({ type: 'boolean', default: false })
  language_locked: boolean;

  @Column({ type: 'text', nullable: true })
  session_state: string | null;

  @Column({ type: 'boolean', default: false })
  bot_enabled: boolean;

  @Column({ type: 'boolean', default: false })
  manual_mode: boolean;

  /** the bot is off for good for this customer: nothing switches it back on by itself (only a person, by switching it on) */
  @Column({ type: 'boolean', default: false })
  bot_off_forever: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  bot_off_forever_at: Date | null;

  @Column({ type: 'bigint', nullable: true })
  bot_off_forever_by: number | null;

  /** 'system' = OTP / service sender, kept apart for admins (no agent, no AI) · 'normal' = an admin said it is a customer */
  @Column({ type: 'varchar', length: 10, nullable: true })
  system_kind: string | null;

  @Column({ type: 'timestamp', nullable: true })
  last_seen_at: Date | null;

  /** WhatsApp number (whatsapp_channels.id) the customer wrote to last – replies go from it */
  @Column({ type: 'int', nullable: true })
  whatsapp_channel_id: number | null;

  /** WhatsApp number that brought the customer (first message) */
  @Column({ type: 'int', nullable: true })
  first_whatsapp_channel_id: number | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'app_user_id' })
  appUser: User | null;

  @OneToMany(() => BotConversation, (conversation) => conversation.channelUser)
  conversations: BotConversation[];

  @OneToMany(() => BotFlag, (flag) => flag.channelUser)
  flags: BotFlag[];

  @CreateDateColumn({ type: 'timestamp', name: 'created_at' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamp', name: 'updated_at' })
  updated_at: Date;
}
