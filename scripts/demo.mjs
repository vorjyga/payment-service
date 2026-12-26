import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const origin = 'http://127.0.0.1:' + (process.env.PORT || 3000);
let token;
async function call(path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Idempotency-Key'] = randomUUID();
  const res = await fetch(origin + path, {
    method: body ? 'POST' : 'GET',
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(path + ' ' + res.status + ' ' + (await res.text()));
  return res.json();
}

const session = await call('/auth/register', {
  email: randomUUID() + '@example.com',
  password: randomUUID(),
});
token = session.accessToken;
const [{ id: walletId }] = await call('/wallets');
const path = '/wallets/' + walletId;
const snapshots = [];
async function check(step, expected) {
  const { total, available, reserved } = await call(path);
  assert.deepEqual([total, available, reserved], expected);
  snapshots.push({ step, total, available, reserved });
}

await call(path + '/deposit', { amount: 100000 });
await check('deposit', [100000, 100000, 0]);
const payment = await call('/payments', {
  walletId,
  amount: 25000,
  expiresAt: new Date(Date.now() + 60000).toISOString(),
});
await check('reserve', [100000, 75000, 25000]);
await call('/payments/' + payment.id + '/capture', { amount: 10000 });
await check('capture', [90000, 75000, 15000]);
await call('/payments/' + payment.id + '/cancel', {});
await check('cancel', [90000, 90000, 0]);
console.table(snapshots);
console.log('Payment', payment.id);
