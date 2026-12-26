import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { config } from '../config';
import { first, rows } from '../db/database';
import { CreateWallet, Entry, History, Page, Transfer, Wallet } from './dto';

const columns = 'id,currency,total,available,reserved';
export function requireFunds(wallet: Wallet, amount: number) {
  if (wallet.available < amount) throw new ConflictException('Insufficient available funds');
}
function checkCapacity(wallet: Wallet, amount: number) {
  if (amount > Number.MAX_SAFE_INTEGER - wallet.total)
    throw new ConflictException('Balance limit exceeded');
}
export async function record(
  db: EntityManager,
  walletId: string,
  type: Entry['type'],
  available: number,
  reserved: number,
  paymentId: string | null = null,
  operationId: string = randomUUID(),
) {
  await db.query(
    `INSERT INTO ledger(operation_id,wallet_id,type,available_delta,reserved_delta,payment_id)
 VALUES ($1,$2,$3,$4,$5,$6)`,
    [operationId, walletId, type, available, reserved, paymentId],
  );
  return operationId;
}
export async function lockWallet(db: EntityManager, id: string, userId?: string) {
  const wallet = await first<Wallet>(
    db,
    `SELECT ${columns} FROM wallets WHERE id=$1 AND ($2::uuid IS NULL OR user_id=$2) FOR UPDATE`,
    [id, userId ?? null],
  );
  if (!wallet) throw new NotFoundException('Wallet not found');
  return wallet;
}
@Injectable()
export class Wallets {
  constructor(private readonly db: DataSource) {}
  async create(db: EntityManager, userId: string, input: CreateWallet) {
    const wallet = await first<Wallet>(
      db,
      `INSERT INTO wallets(user_id,currency) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING ${columns}`,
      [userId, input.currency],
    );
    if (!wallet) throw new ConflictException('Wallet already exists');
    return wallet;
  }
  list(userId: string) {
    return rows<Wallet>(
      this.db.manager,
      `SELECT ${columns} FROM wallets WHERE user_id=$1 ORDER BY currency`,
      [userId],
    );
  }
  async get(userId: string, id: string) {
    const wallet = await first<Wallet>(
      this.db.manager,
      `SELECT ${columns} FROM wallets WHERE id=$1 AND user_id=$2`,
      [id, userId],
    );
    if (!wallet) throw new NotFoundException('Wallet not found');
    return wallet;
  }
  async deposit(db: EntityManager, userId: string, id: string, amount: number) {
    if (!config.local) throw new NotFoundException();
    const wallet = await lockWallet(db, id, userId);
    checkCapacity(wallet, amount);
    return { operationId: await record(db, id, 'deposit', amount, 0), amount };
  }
  async transfer(
    db: EntityManager,
    userId: string,
    { fromWalletId: from, toWalletId: to, amount }: Transfer,
  ) {
    if (from.toLowerCase() === to.toLowerCase())
      throw new BadRequestException('Wallets must differ');
    // PostgreSQL locks both rows in the same UUID order for either direction.
    const pair = await rows<Wallet & { sender: boolean; owner: string }>(
      db,
      `SELECT ${columns},id=$1 AS sender,user_id AS owner FROM wallets WHERE id IN ($1,$2) ORDER BY id FOR UPDATE`,
      [from, to],
    );
    const source = pair.find((w) => w.sender);
    const target = pair.find((w) => !w.sender);
    if (!source || source.owner !== userId || !target)
      throw new NotFoundException('Wallet not found');
    if (source.currency !== target.currency) throw new BadRequestException('Currency mismatch');
    requireFunds(source, amount);
    checkCapacity(target, amount);
    const operationId = await record(db, from, 'transfer_out', -amount, 0);
    await record(db, to, 'transfer_in', amount, 0, null, operationId);
    return { operationId, amount };
  }
  async history(userId: string, id: string, q: History): Promise<Page> {
    await this.get(userId, id);
    if (q.from && q.to && Date.parse(q.from) >= Date.parse(q.to))
      throw new BadRequestException('Invalid date range');
    if (q.cursor && BigInt(q.cursor) > 9223372036854775807n)
      throw new BadRequestException('Invalid cursor');
    const items = await rows<Entry>(
      this.db.manager,
      `SELECT id::text,operation_id AS "operationId",payment_id AS "paymentId",type,
 available_delta AS "availableDelta",reserved_delta AS "reservedDelta",created_at AS "createdAt"
 FROM ledger WHERE wallet_id=$1 AND ($2::text IS NULL OR type=$2)
 AND ($3::timestamptz IS NULL OR created_at >= $3) AND ($4::timestamptz IS NULL OR created_at < $4)
 AND ($5::bigint IS NULL OR id < $5) ORDER BY ledger.id DESC LIMIT $6`,
      [id, q.type, q.from, q.to, q.cursor, q.limit + 1],
    );
    const more = items.length > q.limit;
    if (more) items.pop();
    return { items, nextCursor: more ? items.at(-1)!.id : null };
  }
}
