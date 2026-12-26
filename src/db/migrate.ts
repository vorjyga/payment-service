import { database } from './database';

async function migrate() {
  const db = await database().initialize();
  try {
    console.log(
      'Migrations:',
      (await db.runMigrations()).map((m) => m.name),
    );
  } finally {
    await db.destroy();
  }
}
migrate().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
