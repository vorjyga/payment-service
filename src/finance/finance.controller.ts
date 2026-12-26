import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { EntityManager } from 'typeorm';
import { AuthGuard, CurrentSession } from '../auth/guard';
import { Session } from '../auth/auth.service';
import { Financial, Tx } from './idempotency';
import {
  Amount,
  Cancel,
  Capture,
  CreateWallet,
  History,
  Page,
  Payment,
  Receipt,
  Reserve,
  Transfer,
  Wallet,
} from './dto';
import { Wallets } from './wallets';
import { Payments } from './payments';

const Id = () => Param('id', new ParseUUIDPipe({ version: '4' }));

@ApiBearerAuth()
@UseGuards(AuthGuard)
@ApiTags('Wallets & transfers')
@Controller()
export class WalletController {
  constructor(private readonly wallets: Wallets) {}
  @Get('wallets')
  @ApiOkResponse({ type: [Wallet] })
  list(@CurrentSession() s: Session) {
    return this.wallets.list(s.sub);
  }
  @Get('wallets/:id')
  @ApiOkResponse({ type: Wallet })
  get(@CurrentSession() s: Session, @Id() id: string) {
    return this.wallets.get(s.sub, id);
  }
  @Get('wallets/:id/history')
  @ApiOkResponse({ type: Page })
  history(@CurrentSession() s: Session, @Id() id: string, @Query() query: History) {
    return this.wallets.history(s.sub, id, query);
  }
  @Post('wallets')
  @Financial()
  @ApiCreatedResponse({ type: Wallet })
  create(@Tx() db: EntityManager, @CurrentSession() s: Session, @Body() body: CreateWallet) {
    return this.wallets.create(db, s.sub, body);
  }
  @Post('wallets/:id/deposit')
  @Financial()
  @ApiCreatedResponse({ type: Receipt, description: 'Local environment only' })
  deposit(
    @Tx() db: EntityManager,
    @CurrentSession() s: Session,
    @Id() id: string,
    @Body() body: Amount,
  ) {
    return this.wallets.deposit(db, s.sub, id, body.amount);
  }
  @Post('transfers')
  @Financial()
  @ApiCreatedResponse({ type: Receipt })
  transfer(@Tx() db: EntityManager, @CurrentSession() s: Session, @Body() body: Transfer) {
    return this.wallets.transfer(db, s.sub, body);
  }
}

@ApiBearerAuth()
@UseGuards(AuthGuard)
@ApiTags('Payments')
@Controller('payments')
export class PaymentController {
  constructor(private readonly payments: Payments) {}
  @Get()
  @ApiOkResponse({ type: [Payment] })
  list(@CurrentSession() s: Session) {
    return this.payments.list(s.sub);
  }
  @Get(':id')
  @ApiOkResponse({ type: Payment })
  get(@CurrentSession() s: Session, @Id() id: string) {
    return this.payments.get(s.sub, id);
  }
  @Post()
  @Financial()
  @ApiCreatedResponse({ type: Payment })
  reserve(@Tx() db: EntityManager, @CurrentSession() s: Session, @Body() body: Reserve) {
    return this.payments.create(db, s.sub, body);
  }
  @Post(':id/capture')
  @Financial()
  @ApiCreatedResponse({ type: Payment })
  capture(
    @Tx() db: EntityManager,
    @CurrentSession() s: Session,
    @Id() id: string,
    @Body() body: Capture,
  ) {
    return this.payments.capture(db, s.sub, id, body.amount);
  }
  @Post(':id/cancel')
  @Financial()
  @ApiCreatedResponse({ type: Payment })
  cancel(
    @Tx() db: EntityManager,
    @CurrentSession() s: Session,
    @Id() id: string,
    @Body() _body: Cancel,
  ) {
    return this.payments.cancel(db, s.sub, id);
  }
}
