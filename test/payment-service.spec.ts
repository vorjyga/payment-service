import { INestApplication } from '@nestjs/common';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { database } from '../src/db/database';
import { Payments } from '../src/finance/payments';

interface User {
  id: string;
  wallet: string;
  token: string;
  refreshToken: string;
  email: string;
}
let app: INestApplication;
let db: DataSource;
const http = () => request(app.getHttpServer());
const attempts = new Map<string, { raw: string; signature: string; at: number }[]>();
const unavailable = new Set<string>();
const receiver = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req.setEncoding('utf8')) raw += chunk;
  const id = String(req.headers['x-event-id']);
  const events = attempts.get(id) ?? [];
  events.push({ raw, signature: String(req.headers['x-signature']), at: Date.now() });
  attempts.set(id, events);
  res
    .writeHead(events.length === 1 || unavailable.has(JSON.parse(raw).payment.id) ? 503 : 204)
    .end();
});
async function start() {
  app = await createApp();
  await app.init();
  db = app.get(DataSource);
}
beforeAll(async () => {
  if (new URL(config.database).pathname !== '/payment_service_test')
    throw new Error('Use an isolated payment_service_test database');
  const connection = await database().initialize();
  try {
    await connection.runMigrations();
  } finally {
    await connection.destroy();
  }
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  config.webhookUrl = 'http://127.0.0.1:' + (receiver.address() as AddressInfo).port;
  await start();
});
afterAll(async () => {
  await app?.close();
  receiver.close();
});
const post = (user: User, path: string, body: object = {}, key: string = randomUUID()) =>
  http().post(path).auth(user.token, { type: 'bearer' }).set('Idempotency-Key', key).send(body);
const get = (user: User, path: string) => http().get(path).auth(user.token, { type: 'bearer' });
const deposit = (user: User, amount: number, key?: string) =>
  post(user, `/wallets/${user.wallet}/deposit`, { amount }, key);
const transfer = (a: User, b: User, amount: number, key?: string) =>
  post(a, '/transfers', { fromWalletId: a.wallet, toWalletId: b.wallet, amount }, key);
async function user(amount = 0) {
  const email = randomUUID() + '@example.org';
  const { body } = await http()
    .post('/auth/register')
    .send({ email, password: 'long-password' })
    .expect(201);
  const result: User = {
    email,
    token: body.accessToken,
    refreshToken: body.refreshToken,
    id: body.userId,
    wallet: '',
  };
  const wallets = await get(result, '/wallets').expect(200);
  expect(wallets.body).toEqual([
    { currency: 'USD', id: expect.any(String), available: 0, reserved: 0, total: 0 },
  ]);
  result.wallet = wallets.body[0].id;
  if (amount) await deposit(result, amount).expect(201);
  return result;
}
async function reserve(u: User, amount: number, ttl = 60000) {
  const expiresAt = new Date(Date.now() + ttl).toISOString();
  const { body } = await post(u, '/payments', { walletId: u.wallet, amount, expiresAt }).expect(
    201,
  );
  return body.id as string;
}
async function assertBalance(u: User, available: number, reserved = 0) {
  const wallet = await get(u, '/wallets/' + u.wallet).expect(200);
  expect(wallet.body).toMatchObject({ available, reserved, total: available + reserved });
  const [journal] = await db.query(
    `SELECT coalesce(sum(available_delta),0)::bigint AS available,
 coalesce(sum(reserved_delta),0)::bigint AS reserved FROM ledger WHERE wallet_id=$1`,
    [u.wallet],
  );
  expect(journal).toEqual({ available, reserved });
  const [active] = await db.query(
    `SELECT coalesce(sum(amount-captured),0)::bigint AS held
 FROM payments WHERE wallet_id=$1 AND status IN ('partial','reserved')`,
    [u.wallet],
  );
  expect(active.held).toBe(reserved);
}
async function history(u: User) {
  return (await get(u, `/wallets/${u.wallet}/history?limit=100`).expect(200)).body.items as {
    type: string;
    operationId: string;
  }[];
}
async function eventually(check: () => Promise<boolean>, timeout = 12000) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await sleep(100);
  } while (Date.now() < end);
  throw new Error('Condition did not become true');
}

test('100 concurrent debits of $10 from $100 commit exactly 10 pairs', async () => {
  const a = await user(10000),
    b = await user();
  const results = await Promise.all(Array.from({ length: 100 }, () => transfer(a, b, 1000)));
  expect(results.filter((r) => r.status === 201)).toHaveLength(10);
  expect(
    results.filter((r) => r.status === 409 && r.body.message === 'Insufficient available funds'),
  ).toHaveLength(90);
  await assertBalance(a, 0);
  await assertBalance(b, 10000);
  const out = (await history(a))
    .filter((e) => e.type === 'transfer_out')
    .map((e) => e.operationId)
    .sort();
  const incoming = (await history(b)).map((e) => e.operationId).sort();
  expect(out).toHaveLength(10);
  expect(incoming).toEqual(out);
});

test('20 identical requests, path/body conflicts, per-user scope and durable replay after restart', async () => {
  const a = await user(5000),
    b = await user();
  const key = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 20 }, () => transfer(a, b, 100, key).expect(201)),
  );
  const receipt = results[0]!.body;
  for (const result of results) expect(result.body).toEqual(receipt);
  await transfer(a, b, 101, key).expect(409);
  await deposit(a, 100, key).expect(409);
  await deposit(b, 100, key).expect(201);
  await app.close();
  await start();
  await transfer(a, b, 100, key).expect(201, receipt);
  expect((await history(a)).map((e) => e.type)).toEqual(['transfer_out', 'deposit']);
  await assertBalance(a, 4900);
  await assertBalance(b, 200);
  const denied = randomUUID();
  const failure = await transfer(a, b, 5000, denied).expect(409);
  await deposit(a, 1000).expect(201);
  await transfer(a, b, 5000, denied).expect(409, failure.body);
  await assertBalance(a, 5900);
});

test('opposite transfers conserve the sum and a failing credit rolls back both legs', async () => {
  const a = await user(10000),
    b = await user(10000);
  await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      (i % 2 ? transfer(a, b, 250) : transfer(b, a, 250)).expect(201),
    ),
  );
  for (const u of [a, b]) {
    await assertBalance(u, 10000);
    expect(await history(u)).toHaveLength(41);
  }
  // Inject a real PostgreSQL failure on the second insert, after the debit trigger ran.
  await db.query(`CREATE OR REPLACE FUNCTION fail_credit() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'injected failure'; END $$;
 CREATE TRIGGER fail_credit BEFORE INSERT ON ledger FOR EACH ROW
 WHEN (NEW.type='transfer_in' AND NEW.wallet_id='${b.wallet}'::uuid) EXECUTE FUNCTION fail_credit()`);
  const key = randomUUID();
  try {
    await transfer(a, b, 10, key).expect(500);
  } finally {
    await db.query('DROP TRIGGER fail_credit ON ledger; DROP FUNCTION fail_credit()');
  }
  for (const u of [a, b]) {
    await assertBalance(u, 10000);
    expect(await history(u)).toHaveLength(41);
  }
  await transfer(a, b, 10, key).expect(201);
  await assertBalance(a, 9990);
  await assertBalance(b, 10010);
});

test('partial captures, overcapture and releasing only the remaining reserve', async () => {
  const u = await user(100000);
  const id = await reserve(u, 25000);
  const path = '/payments/' + id;
  await assertBalance(u, 75000, 25000);
  await post(u, path + '/capture', { amount: 10000 }).expect(201);
  await assertBalance(u, 75000, 15000);
  await post(u, path + '/capture', { amount: 15001 }).expect(409);
  await post(u, path + '/capture', { amount: 1000 }).expect(201);
  await post(u, path + '/cancel').expect(201);
  await post(u, path + '/capture').expect(409);
  await assertBalance(u, 89000);
  expect((await history(u)).map((e) => e.type)).toEqual([
    'cancel',
    'capture',
    'capture',
    'reserve',
    'deposit',
  ]);
  expect((await get(u, path)).body).toMatchObject({
    status: 'cancelled',
    captured: 11000,
    remaining: 0,
  });
  expect((await get(u, '/payments')).body).toHaveLength(1);
  const events = await db.query('SELECT payload FROM webhooks WHERE payment_id=$1', [id]);
  expect(
    events.map((e: { payload: string }) => JSON.parse(e.payload).payment.status).sort(),
  ).toEqual(['cancelled', 'partial', 'reserved']);
});

test('racing full capture and cancel have exactly one winner', async () => {
  const u = await user(10000);
  const path = '/payments/' + (await reserve(u, 6000));
  const [capture, cancel] = await Promise.all([
    post(u, path + '/capture'),
    post(u, path + '/cancel'),
  ]);
  expect([capture.status, cancel.status].sort()).toEqual([201, 409]);
  await assertBalance(u, capture.status === 201 ? 4000 : 10000);
  expect(await history(u)).toHaveLength(3);
});

test('foreign wallets, history, payments and foreign debit are inaccessible', async () => {
  const a = await user(1000),
    b = await user();
  const path = '/payments/' + (await reserve(a, 200));
  await get(b, path).expect(404);
  await get(b, '/payments').expect(200, []);
  await post(b, path + '/capture').expect(404);
  await post(b, path + '/cancel').expect(404);
  await get(b, '/wallets/' + a.wallet).expect(404);
  await get(b, '/wallets/' + a.wallet + '/history').expect(404);
  await post(b, '/wallets/' + a.wallet + '/deposit', { amount: 10 }).expect(404);
  await post(b, '/transfers', { fromWalletId: a.wallet, toWalletId: b.wallet, amount: 10 }).expect(
    404,
  );
  await post(b, '/payments', {
    walletId: a.wallet,
    amount: 100,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  }).expect(404);
  await assertBalance(a, 800, 200);
  await assertBalance(b, 0);
});

test('webhook retries a 503 with stable signed bytes and event ID', async () => {
  const u = await user(500);
  const id = await reserve(u, 100);
  const [event] = await db.query('SELECT event_id FROM webhooks WHERE payment_id=$1', [id]);
  await eventually(async () => {
    const [e] = await db.query('SELECT * FROM webhooks WHERE event_id=$1', [event.event_id]);
    return e.status === 'delivered' && e.attempts === 2 && !!e.delivered_at;
  });
  const calls = attempts.get(event.event_id)!;
  expect(calls).toHaveLength(2);
  expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(900);
  expect(calls[0]!.raw).toEqual(calls[1]!.raw);
  for (const call of calls) {
    expect(JSON.parse(call.raw)).toMatchObject({
      eventId: event.event_id,
      payment: { id, status: 'reserved' },
    });
    expect(call.signature).toBe(
      createHmac('sha256', config.webhookSecret).update(call.raw).digest('hex'),
    );
  }
  await assertBalance(u, 400, 100);
});

test('refresh is single-use and revocation invalidates both tokens', async () => {
  const u = await user();
  const login = await http()
    .post('/auth/login')
    .send({ email: u.email, password: 'long-password' })
    .expect(200);
  const refresh = (refreshToken: string) => http().post('/auth/refresh').send({ refreshToken });
  const pair = await Promise.all([refresh(u.refreshToken), refresh(u.refreshToken)]);
  expect(pair.map((r) => r.status).sort()).toEqual([200, 401]);
  const next = pair.find((r) => r.status === 200)!.body;
  await post({ ...u, token: next.accessToken }, '/auth/logout').expect(204);
  await refresh(next.refreshToken).expect(401);
  await get(u, '/wallets').expect(401);
  await get({ ...u, token: login.body.accessToken }, '/wallets').expect(200);
  await get({ ...u, token: login.body.refreshToken }, '/wallets').expect(401);
});

test('unique currencies, integer money, mandatory keys, append-only ledger and history cursor', async () => {
  const u = await user();
  const path = '/wallets/' + u.wallet;
  await http()
    .post(path + '/deposit')
    .auth(u.token, { type: 'bearer' })
    .send({ amount: 100 })
    .expect(400);
  for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '100']) {
    await post(u, path + '/deposit', { amount }).expect(400);
  }
  const euro = await post(u, '/wallets', { currency: 'EUR' }).expect(201);
  await post(u, '/wallets', { currency: 'GBP' }).expect(201);
  await post(u, '/wallets', { currency: 'EUR' }).expect(409);
  await post(u, '/wallets', { currency: 'JPY' }).expect(400);
  await transfer(u, { ...u, wallet: euro.body.id }, 10).expect(400);
  await transfer(u, u, 1).expect(400);
  await deposit(u, 100).expect(201);
  await deposit(u, 200).expect(201);
  await reserve(u, 50);
  const filter =
    path + '/history?type=deposit&from=2000-01-01T00:00:00Z&to=2100-01-01T00:00:00Z&limit=1';
  const p1 = (await get(u, filter).expect(200)).body;
  expect(p1.items).toMatchObject([{ availableDelta: 200 }]);
  const p2 = (await get(u, filter + '&cursor=' + p1.nextCursor).expect(200)).body;
  expect(p2.items).toMatchObject([{ availableDelta: 100 }]);
  expect(p2.nextCursor).toBeNull();
  expect((await get(u, path + '/history?to=2000-01-01T00:00:00Z')).body.items).toEqual([]);
  await expect(
    db.query('UPDATE ledger SET available_delta=1 WHERE wallet_id=$1', [u.wallet]),
  ).rejects.toThrow('immutable ledger');
  await expect(db.query('DELETE FROM ledger WHERE wallet_id=$1', [u.wallet])).rejects.toThrow(
    'immutable ledger',
  );
  await expect(db.query('UPDATE wallets SET available=1 WHERE id=$1', [u.wallet])).rejects.toThrow(
    'immutable ledger',
  );
  await assertBalance(u, 250, 50);
});

test('Redis outage delays expiry but cannot extend capture or lose jobs', async () => {
  const net = await import('node:net');
  const redis = config.redis;
  let online = false;
  const proxy = net.createServer((socket) => {
    if (!online) {
      socket.destroy();
      return;
    }
    const target = net.connect(redis);
    socket.on('error', () => target.destroy()).on('close', () => target.destroy());
    target.on('error', () => socket.destroy()).on('close', () => socket.destroy());
    socket.pipe(target).pipe(socket);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  await app.close();
  config.redis = { host: '127.0.0.1', port: (proxy.address() as AddressInfo).port };
  try {
    await start();
    const u = await user(10000);
    const id = await reserve(u, 5000, 1100);
    const capture = '/payments/' + id + '/capture';
    await post(u, capture, { amount: 2000 }).expect(201);
    await sleep(1300);
    await post(u, capture).expect(409);
    await assertBalance(u, 5000, 3000);
    const [event] = await db.query('SELECT * FROM webhooks WHERE payment_id=$1', [id]);
    expect(event.attempts).toBe(0);
    online = true;
    await eventually(async () => (await get(u, '/payments/' + id)).body.status === 'expired');
    await Promise.all([app.get(Payments).expire(id), app.get(Payments).expire(id)]);
    await assertBalance(u, 8000);
    expect((await history(u)).map((e) => e.type)).toEqual([
      'expire',
      'capture',
      'reserve',
      'deposit',
    ]);
    await eventually(async () => {
      const events = await db.query('SELECT status FROM webhooks WHERE payment_id=$1', [id]);
      return (
        events.length === 3 && events.every((e: { status: string }) => e.status === 'delivered')
      );
    });
  } finally {
    online = true;
    config.redis = redis;
    await app.close();
    proxy.close();
    await start();
  }
});

test('concurrent partial captures cannot spend the same reserve twice', async () => {
  const u = await user(7000);
  const id = await reserve(u, 6000);
  const path = '/payments/' + id + '/capture';
  await post(u, path, { amount: null }).expect(400);
  await post(u, path, []).expect(400);
  await post(u, path, { ammount: 1 }).expect(400);
  const results = await Promise.all(
    Array.from({ length: 12 }, () => post(u, path, { amount: 1100 })),
  );
  expect(results.filter((r) => r.status === 201)).toHaveLength(5);
  expect(results.filter((r) => r.status === 409)).toHaveLength(7);
  await assertBalance(u, 1000, 500);
  const final = await post(u, path).expect(201);
  expect(final.body).toMatchObject({ captured: 6000, status: 'captured', remaining: 0 });
  await assertBalance(u, 1000);
  expect((await history(u)).filter((e) => e.type === 'capture')).toHaveLength(6);
});

test('permanent webhook failure is recorded after five attempts with exponential delays', async () => {
  const u = await user(500);
  const id = await reserve(u, 100);
  unavailable.add(id);
  const [event] = await db.query('SELECT event_id FROM webhooks WHERE payment_id=$1', [id]);
  await eventually(async () => {
    const [e] = await db.query('SELECT * FROM webhooks WHERE event_id=$1', [event.event_id]);
    return e.status === 'failed' && e.attempts === 5 && e.last_error === 'HTTP 503';
  }, 25000);
  const calls = attempts.get(event.event_id)!;
  expect(calls).toHaveLength(5);
  for (let i = 1; i < calls.length; i++) {
    expect(calls[i]!.at - calls[i - 1]!.at).toBeGreaterThanOrEqual(1000 * 2 ** (i - 1) - 150);
  }
  await assertBalance(u, 400, 100);
});
