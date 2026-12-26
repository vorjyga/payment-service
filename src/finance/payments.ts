import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { first, rows } from '../db/database';
import { Payment, Reserve } from './dto';
import { lockWallet, record, requireFunds } from './wallets';

const columns = `p.id,p.wallet_id AS "walletId",p.amount,p.captured,p.status,
 (CASE WHEN p.status IN ('reserved','partial') THEN p.amount-p.captured ELSE 0 END) AS remaining,
 p.expires_at AS "expiresAt",p.created_at AS "createdAt"`;

async function emit(db: EntityManager, payment: Payment) {
  const eventId = randomUUID();
  const payload = JSON.stringify({ eventId, type: 'payment.status_changed', payment });
  await db.query('INSERT INTO webhooks(event_id,payment_id,payload) VALUES($1,$2,$3)', [
    eventId,
    payment.id,
    payload,
  ]);
}
@Injectable()
export class Payments {
  constructor(private readonly db: DataSource) {}
  list(userId: string) {
    return rows<Payment>(
      this.db.manager,
      `SELECT ${columns} FROM payments p JOIN wallets w ON w.id=p.wallet_id WHERE w.user_id=$1 ORDER BY p.created_at DESC,p.id DESC`,
      [userId],
    );
  }
  async get(userId: string, id: string) {
    const result = await first<Payment>(
      this.db.manager,
      `SELECT ${columns} FROM payments p JOIN wallets w ON w.id=p.wallet_id WHERE w.user_id=$1 AND p.id=$2`,
      [userId, id],
    );
    if (!result) throw new NotFoundException('Payment not found');
    return result;
  }
  async create(db: EntityManager, userId: string, { walletId, amount, expiresAt }: Reserve) {
    const wallet = await lockWallet(db, walletId, userId);
    requireFunds(wallet, amount);
    const payment = await first<Payment>(
      db,
      `INSERT INTO payments AS p(wallet_id,amount,expires_at)
 SELECT $1,$2,$3 WHERE $3::timestamptz>clock_timestamp() RETURNING ${columns}`,
      [walletId, amount, expiresAt],
    );
    if (!payment) throw new BadRequestException('Expiration must be in the future');
    await record(db, walletId, 'reserve', -amount, amount, payment.id);
    await emit(db, payment);
    return payment;
  }
  capture(db: EntityManager, userId: string, id: string, amount?: number) {
    return this.change(db, id, { kind: 'capture', userId, amount });
  }
  cancel(db: EntityManager, userId: string, id: string) {
    return this.change(db, id, { kind: 'cancel', userId });
  }
  expire(id: string) {
    return this.db.transaction('READ COMMITTED', (db) => this.change(db, id, { kind: 'expire' }));
  }
  private async change(
    db: EntityManager,
    id: string,
    action:
      | { kind: 'capture'; userId: string; amount?: number }
      | { kind: 'cancel'; userId: string }
      | { kind: 'expire' },
  ) {
    const owner = action.kind === 'expire' ? null : action.userId;
    const payment = await first<Payment>(
      db,
      `SELECT ${columns} FROM payments p JOIN wallets w ON w.id=p.wallet_id WHERE p.id=$1 AND ($2::uuid IS NULL OR w.user_id=$2) FOR UPDATE OF p`,
      [id, owner],
    );
    if (!payment) throw new NotFoundException('Payment not found');
    if (!payment.remaining) {
      if (action.kind === 'expire') return payment;
      throw new ConflictException('Payment already closed');
    }
    await lockWallet(db, payment.walletId);
    const capture = action.kind === 'capture';
    const amount = capture ? (action.amount ?? payment.remaining) : payment.remaining;
    if (amount > payment.remaining) throw new ConflictException('Amount exceeds reservation');
    const status: Payment['status'] = capture
      ? amount === payment.remaining
        ? 'captured'
        : 'partial'
      : action.kind === 'cancel'
        ? 'cancelled'
        : 'expired';
    // Test the deadline in the UPDATE itself, after both locks, using database wall time.
    const updated = await first<Payment>(
      db,
      `WITH changed AS (
 UPDATE payments SET captured=captured+$2,status=$3 WHERE id=$1
 AND (expires_at<=clock_timestamp())=$4 RETURNING *)
 SELECT ${columns} FROM changed p`,
      [id, capture ? amount : 0, status, action.kind === 'expire'],
    );
    if (!updated) {
      if (action.kind === 'expire') return payment;
      throw new ConflictException('Payment has expired');
    }
    await record(db, payment.walletId, action.kind, capture ? 0 : amount, -amount, id);
    if (updated.status !== payment.status) await emit(db, updated);
    return updated;
  }
}
