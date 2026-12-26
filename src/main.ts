import { createApp } from './app';
import { config } from './config';

async function start() {
  const app = await createApp();
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
}
start().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
