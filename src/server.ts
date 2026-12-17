import 'dotenv/config';
import { createApp } from './app';
import { env } from './lib/env';
import { applyServerTimeouts } from './lib/http-server';
import { logger } from './lib/logger';
import { closeDb, sequelize } from './models';
import { assertCatalogueComplete } from './modules/subscriptions/subscriptions.seed';
import { startWorkers, stopWorkers, usesRedis } from './lib/queue';
import { closeRedis } from './lib/kv';
import { registerModules } from './register-modules';
import { syncTemplates } from './modules/communication/communication.public';

async function main(): Promise<void> {
  const e = env(); // fails fast with the name of every bad variable
  await sequelize.authenticate();
  logger.info('database connected');

  registerModules(); // every module, in order (src/register-modules.ts; the seed calls the same function)
  await assertCatalogueComplete(); // every catalogue key has a row in every plan version (module 04)
  // templates:sync at start (idempotent; never overwrites text the platform editor changed): a registered module never runs on placeholder rows
  try {
    const tpl = await syncTemplates();
    if (tpl.written) logger.info({ keys: tpl.keys, written: tpl.written }, 'notification templates synced');
  } catch (err) {
    logger.warn({ err }, 'notification template sync failed; continuing with the stored templates');
  }
  if (!usesRedis()) await startWorkers();

  const server = applyServerTimeouts(
    createApp().listen(e.PORT, () => logger.info({ port: e.PORT, env: e.NODE_ENV }, 'society-api listening')),
  );

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
    server.close(async () => {
      await stopWorkers();
      await closeRedis();
      await closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch(err => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
