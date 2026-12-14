import 'dotenv/config';
import { env } from './lib/env';
import { logger } from './lib/logger';
import { closeRedis } from './lib/kv';
import { startWorkers, stopWorkers } from './lib/queue';
import { closeDb, sequelize } from './models';
import { registerModules } from './register-modules';
import { assertCatalogueComplete } from './modules/subscriptions/subscriptions.seed';

/** BullMQ worker process (separate from the API). Each module registers its processors here. */
async function main(): Promise<void> {
  env();
  await sequelize.authenticate();
  registerModules(); // every module, in order (src/register-modules.ts)
  await assertCatalogueComplete(); // every catalogue key has a row in every plan version (module 04)
  await startWorkers();
  logger.info('society-worker started');
  const shutdown = async () => {
    await stopWorkers();
    await closeRedis();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(err => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
