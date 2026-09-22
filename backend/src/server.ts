import { config } from './config';
import { runMigrations } from './db/migrate';
import { buildApp } from './app';
import { initScheduler } from './scheduler';
import { startMonitor } from './streaming/monitor';
import * as manager from './compose/manager';
import { pruneExpiredSessions } from './db/repos/sessions';

const RETRY_MS = 2000;
const MAX_ATTEMPTS = 60;

async function waitForDb(): Promise<void> {
  for (let i = 1; i <= MAX_ATTEMPTS; i++) {
    try {
      await runMigrations();
      return;
    } catch (err) {
      console.log(`[db] not ready (attempt ${i}/${MAX_ATTEMPTS}): ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }
  throw new Error('Database not reachable after retries');
}

async function main(): Promise<void> {
  await waitForDb();
  const app = await buildApp();
  await manager.setDockerConfigEnv();
  await manager.syncDockerConfig().catch(() => {});
  await initScheduler();
  startMonitor();
  setInterval(() => {
    void pruneExpiredSessions().catch(() => {});
  }, 60 * 60 * 1000);

  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`[server] listening on :${config.port} (${config.nodeEnv})`);

  const shutdown = async () => {
    await app.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[server] fatal', err);
  process.exit(1);
});