import { createUser } from '../auth/auth.service';
import { config } from '../config';
import { record } from '../finance/wallets';
import { database, first } from './database';

async function seed() {
  if (!config.local) throw new Error('Seed only allowed locally');
  const db = await database().initialize();
  try {
    await db.transaction(async (tx) => {
      for (const email of ['alice@example.com', 'bob@example.com']) {
        if (await first(tx, 'SELECT id FROM users WHERE email=$1', [email])) continue;
        const { walletId } = await createUser(tx, { email, password: 'local-demo-123' });
        await record(tx, walletId, 'deposit', 100000, 0);
        console.log(email, walletId);
      }
    });
  } finally {
    await db.destroy();
  }
}
seed().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
