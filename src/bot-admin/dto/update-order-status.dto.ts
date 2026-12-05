import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { BotOrderStatus } from '../entities/bot-order.entity';

export class UpdateOrderStatusDto {
  @IsIn(['Pending', 'Waiting', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'])
  status: BotOrderStatus;

  /** false = change the status without sending the status message to the customer (default true) */
  @IsOptional()
  @IsBoolean()
  notify_customer?: boolean;

  /** why – required when a person cancels an order */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}
