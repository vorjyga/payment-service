import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { DataSource } from 'typeorm';
import { config } from '../config';
import { rows } from '../db/database';
import { Payments } from '../finance/payments';
import { retryDelay, Webhooks } from './webhooks';

type Task = { id: string };
@Injectable()
export class Dispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(Dispatcher.name);
  private readonly queues: Queue<Task>[] = [];
  private readonly workers: Worker<Task>[] = [];
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  constructor(
    private readonly db: DataSource,
    private readonly payments: Payments,
    private readonly hooks: Webhooks,
  ) {}
  onModuleInit() {
    const expiration = this.channel('expiration', async (id) => {
      await this.payments.expire(id);
    });
    const webhook = this.channel('webhook', (id) => this.hooks.deliver(id));
    const tick = () => {
      if (this.active) return;
      this.active = this.scan(expiration, webhook)
        .catch((error) => this.logger.warn(String(error)))
        .finally(() => {
          this.active = undefined;
        });
    };
    this.timer = setInterval(tick, 500);
    tick();
  }
  private channel(name: string, run: (id: string) => Promise<void>) {
    const queue = new Queue<Task>(name, {
      connection: { ...config.redis, maxRetriesPerRequest: 1 },
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: retryDelay },
        removeOnComplete: true,
        removeOnFail: true,
      },
    });
    const worker = new Worker<Task>(name, (job) => run(job.data.id), {
      connection: config.redis,
      concurrency: 6,
    });
    queue.on('error', (err) => this.logger.warn(err.message));
    worker.on('error', (err) => this.logger.warn(err.message));
    this.queues.push(queue);
    this.workers.push(worker);
    return queue;
  }
  private async scan(expiration: Queue<Task>, webhook: Queue<Task>) {
    // Both sets are durable. Re-publishing an unfinished task uses the same BullMQ jobId.
    const due = await rows<Task>(
      this.db.manager,
      `SELECT id FROM payments WHERE status IN ('reserved','partial')
 AND expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 100`,
    );
    if (due.length)
      await expiration.addBulk(
        due.map((data) => ({ name: 'expire', data, opts: { jobId: data.id } })),
      );
    await this.db.query(`UPDATE webhooks SET status='failed',last_error='Attempt lease expired'
 WHERE status='pending' AND attempts=5 AND next_at<=clock_timestamp()`);
    const pending = await rows<Task>(
      this.db.manager,
      `SELECT event_id AS id FROM webhooks
 WHERE status='pending' AND next_at<=clock_timestamp() ORDER BY next_at LIMIT 100`,
    );
    if (pending.length)
      await webhook.addBulk(
        pending.map((data) => ({ name: 'deliver', data, opts: { jobId: data.id } })),
      );
  }
  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.active;
    await Promise.all(this.workers.map((worker) => worker.close()));
    await Promise.all(this.queues.map((queue) => queue.close()));
  }
}
