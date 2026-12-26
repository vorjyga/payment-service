import {
  applyDecorators,
  BadRequestException,
  CallHandler,
  ConflictException,
  createParamDecorator,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
  UseInterceptors,
} from '@nestjs/common';
import { ApiConflictResponse, ApiHeader } from '@nestjs/swagger';
import { createHash } from 'node:crypto';
import { Response } from 'express';
import { from, lastValueFrom } from 'rxjs';
import { DataSource, EntityManager } from 'typeorm';
import { Authorized } from '../auth/guard';
import { first, one } from '../db/database';

interface Result {
  status: number;
  body: unknown;
}
type TransactionRequest = Authorized & { tx: EntityManager };
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly db: DataSource) {}
  intercept(ctx: ExecutionContext, next: CallHandler) {
    const http = ctx.switchToHttp();
    const req = http.getRequest<TransactionRequest>();
    const res = http.getResponse<Response>();
    const key = req.get('Idempotency-Key');
    if (!key || !/^[!-~]{1,128}$/.test(key))
      throw new BadRequestException('Invalid or missing Idempotency-Key');
    if (
      req.get('content-type') &&
      !req.is('application/json') &&
      req.headers['content-length'] !== '0'
    )
      throw new BadRequestException('Expected application/json');
    const fingerprint = createHash('sha256')
      .update(canonical([req.method, req.originalUrl, req.body ?? null]))
      .digest('hex');
    const ids = [req.session.sub, key];
    return from(
      this.db
        .transaction('READ COMMITTED', async (db): Promise<Result> => {
          // The unique index waits for any concurrent transaction holding this key.
          const inserted = await first(
            db,
            'INSERT INTO idempotency(user_id,key,fingerprint) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key',
            [...ids, fingerprint],
          );
          if (!inserted) {
            const saved = await one<Result & { fingerprint: string }>(
              db,
              'SELECT fingerprint,status,body FROM idempotency WHERE user_id=$1 AND key=$2',
              ids,
            );
            if (saved.fingerprint !== fingerprint)
              throw new ConflictException('Idempotency key reused with different request');
            return saved;
          }
          let result: Result;
          try {
            // TypeORM nests the operation in a savepoint so even a business rejection can be replayed.
            const body = await db.transaction(async (tx) => {
              req.tx = tx;
              if (Array.isArray(req.body)) throw new BadRequestException('Expected a JSON object');
              return lastValueFrom(next.handle());
            });
            result = { status: res.statusCode, body };
          } catch (error) {
            if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
            result = { status: error.getStatus(), body: error.getResponse() };
          }
          await db.query(
            'UPDATE idempotency SET status=$3,body=$4::jsonb WHERE user_id=$1 AND key=$2',
            [...ids, result.status, JSON.stringify(result.body)],
          );
          return result;
        })
        .then(({ status, body }) => {
          if (status >= 400) throw new HttpException(body as object, status);
          res.status(status);
          return body;
        }),
    );
  }
}
export const Financial = () =>
  applyDecorators(
    UseInterceptors(IdempotencyInterceptor),
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      description: 'Unique per user, 1–128 visible ASCII characters',
    }),
    ApiConflictResponse({
      description: 'Key reused, insufficient funds, or invalid operation state',
    }),
  );
export const Tx = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<TransactionRequest>().tx,
);
