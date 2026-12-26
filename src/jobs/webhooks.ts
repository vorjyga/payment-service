import { Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { DataSource } from 'typeorm';
import { config } from '../config';
import { first } from '../db/database';

export const retryDelay = 1000;
@Injectable()
export class Webhooks {
  constructor(private readonly db: DataSource) {}
  async deliver(id: string) {
    // Claim one attempt without keeping a transaction open during HTTP.
    const attempt = await first<{ payload: string; attempts: number }>(
      this.db.manager,
      `WITH claimed AS (
 UPDATE webhooks SET attempts=attempts+1,next_at=clock_timestamp()+interval '30 seconds'
 WHERE event_id=$1 AND status='pending' AND next_at<=clock_timestamp() AND attempts<5
 RETURNING payload,attempts) SELECT * FROM claimed`,
      [id],
    );
    if (!attempt) return;
    const { payload, attempts } = attempt;
    const signature = createHmac('sha256', config.webhookSecret).update(payload).digest('hex');
    let failure: string | null = null;
    try {
      const response = await fetch(config.webhookUrl, {
        method: 'POST',
        body: payload,
        headers: { 'content-type': 'application/json', 'x-signature': signature, 'x-event-id': id },
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      await response.body?.cancel();
      if (!response.ok) failure = `HTTP ${response.status}`;
    } catch (error) {
      failure = String(error);
    }
    await this.db.query(
      `UPDATE webhooks SET status=$3,last_error=$4,
 delivered_at=CASE WHEN $3='delivered' THEN clock_timestamp() END,
 next_at=clock_timestamp()+$5*interval '1 millisecond'
 WHERE event_id=$1 AND attempts=$2 AND status='pending'`,
      [
        id,
        attempts,
        failure ? (attempts === 5 ? 'failed' : 'pending') : 'delivered',
        failure,
        retryDelay * 2 ** (attempts - 1),
      ],
    );
    if (failure) throw new Error(failure);
  }
}
