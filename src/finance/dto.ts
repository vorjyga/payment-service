import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsISO8601, IsInt, IsUUID, Matches, Max, Min, ValidateIf } from 'class-validator';
import { applyDecorators } from '@nestjs/common';

const currencies = ['USD', 'EUR', 'GBP'] as const;
const types = [
  'deposit',
  'transfer_in',
  'transfer_out',
  'reserve',
  'capture',
  'cancel',
  'expire',
] as const;
const states = ['reserved', 'partial', 'captured', 'cancelled', 'expired'] as const;
const Optional = () => ValidateIf((_, value) => value !== undefined);
const Money = () => applyDecorators(IsInt(), Min(1), Max(Number.MAX_SAFE_INTEGER));
const DateTime = () =>
  applyDecorators(
    IsISO8601({ strict: true, strictSeparator: true }),
    Matches(/T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/),
  );

export class CreateWallet {
  @ApiProperty({ enum: currencies }) @IsIn(currencies) currency!: (typeof currencies)[number];
}
export class Amount {
  @ApiProperty({ type: 'integer', example: 1000, minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
  @Money()
  amount!: number;
}
export class Transfer extends Amount {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') fromWalletId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') toWalletId!: string;
}
export class Reserve extends Amount {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') walletId!: string;
  @ApiProperty({ format: 'date-time' }) @DateTime() expiresAt!: string;
}
export class Capture {
  @ApiPropertyOptional({
    type: 'integer',
    description: 'Omit to capture the whole remaining amount',
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
  })
  @Optional()
  @Money()
  amount?: number;
}
export class Cancel {}
export class History {
  @ApiPropertyOptional({ enum: types }) @Optional() @IsIn(types) type?: (typeof types)[number];
  @ApiPropertyOptional({ format: 'date-time', description: 'Inclusive' })
  @Optional()
  @DateTime()
  from?: string;
  @ApiPropertyOptional({ format: 'date-time', description: 'Exclusive' })
  @Optional()
  @DateTime()
  to?: string;
  @ApiPropertyOptional() @Optional() @Matches(/^[1-9][0-9]{0,18}$/) cursor?: string;
  @ApiPropertyOptional({ type: 'integer', default: 20, minimum: 1, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;
}

export class Wallet extends CreateWallet {
  @ApiProperty() id!: string;
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) available!: number;
  @ApiProperty({ type: 'integer' }) reserved!: number;
}
export class Payment {
  @ApiProperty() id!: string;
  @ApiProperty() walletId!: string;
  @ApiProperty({ type: 'integer' }) amount!: number;
  @ApiProperty({ type: 'integer' }) captured!: number;
  @ApiProperty({ type: 'integer' }) remaining!: number;
  @ApiProperty({ enum: states }) status!: (typeof states)[number];
  @ApiProperty() expiresAt!: Date;
  @ApiProperty() createdAt!: Date;
}
export class Receipt extends Amount {
  @ApiProperty() operationId!: string;
}
export class Entry {
  @ApiProperty() id!: string;
  @ApiProperty() operationId!: string;
  @ApiProperty({ type: String, nullable: true }) paymentId!: string | null;
  @ApiProperty({ enum: types }) type!: (typeof types)[number];
  @ApiProperty({ type: 'integer' }) availableDelta!: number;
  @ApiProperty({ type: 'integer' }) reservedDelta!: number;
  @ApiProperty() createdAt!: Date;
}
export class Page {
  @ApiProperty({ type: [Entry] }) items!: Entry[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
