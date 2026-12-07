import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';

export class CheckoutDto {
  @IsIn(['subscription', 'token_pack', 'sms_pack', 'ai_helper_pack'])
  kind: 'subscription' | 'token_pack' | 'sms_pack' | 'ai_helper_pack';

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  package_id?: number;

  @IsOptional() @IsIn(['monthly', 'yearly'])
  billing_cycle?: 'monthly' | 'yearly';

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  token_pack_id?: number;

  /** Agent Metra SMS credits */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  sms_pack_id?: number;

  /** AI Helper credits */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  ai_helper_pack_id?: number;

  @IsIn(['payhere', 'bank_transfer', 'paypal', 'paymentslk'])
  method: 'payhere' | 'bank_transfer' | 'paypal' | 'paymentslk';

  /** PayHere / PayPal: renew automatically every month / year */
  @IsOptional() @IsBoolean()
  auto_renew?: boolean;
}

export class AutoRenewDto {
  @IsBoolean()
  enabled: boolean;
}

export class RejectPaymentDto {
  @IsString() @MinLength(3) @MaxLength(500)
  reason: string;
}

export class BankDetailsDto {
  @IsString() @MaxLength(120) bank_name: string;
  @IsString() @MaxLength(120) branch: string;
  @IsString() @MaxLength(120) account_name: string;
  @IsString() @MaxLength(60) account_number: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class TokenPackDto {
  @IsString() @MinLength(1) @MaxLength(120) name: string;
  @Type(() => Number) @IsInt() @Min(1) tokens: number;
  @Type(() => Number) @IsNumber() @Min(0) price: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) valid_days?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() sort_order?: number;
}

export class PaymentsQueryDto {
  @IsOptional() @IsIn(['pending', 'awaiting_approval', 'paid', 'rejected', 'failed', 'cancelled', 'refunded'])
  status?: string;
}

/** PayPal: rupees → US dollars. auto = the rate of the day, fixed = this rate; markup = percent added (PayPal fees). */
export class PaypalRateDto {
  @IsIn(['auto', 'fixed']) rate_mode: 'auto' | 'fixed';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) fixed_rate?: number | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) markup_percent?: number;
}

/** Super admin: which ways of paying businesses see (each still needs its keys in .env). */
export class PaymentMethodsDto {
  @IsOptional() @IsBoolean() paymentslk?: boolean;
  @IsOptional() @IsBoolean() paypal?: boolean;
  @IsOptional() @IsBoolean() bank_transfer?: boolean;
  @IsOptional() @IsBoolean() payhere?: boolean;
}
