import { cancelSignIn } from './backups/remote/rclone';
import { config } from './config';
import { runMigrations } from './db/migrate';
import { buildApp } from './app';
import { initScheduler } from './scheduler';
import { failInterruptedJobs } from './db/repos/jobs';
import { startMonitor } from './streaming/monitor';
import { startUpdateChecks } from './updates/checker';
import { startStatsHistory } from './dockerclient/statsHistory';
import { startUsageRecorder, writeUsage } from './dockerclient/usageRecorder';
import { loadEnvironmentDrivers } from './environments/registry';
import * as manager from './compose/manager';
import { pruneExpiredSessions } from './db/repos/sessions';
import { pruneAudit } from './audit';
import { releaseAllExplorers } from './dockerclient/volumeExplorer';
import { cleanupSelfUpdateHelpers } from './selfupdate';
import { startOffsiteCopies } from './backups/offsite';
import { recoverInterruptedBackups } from './backups/run';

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
  // Write every stack's compose file and .env, so each stack folder exists (e.g. after moving STACKS_DIR)
  // and extra files can be put next to the compose file before the first deploy.
  // Connections to other Docker hosts are opened in the background; a host that is down does not block startup.
  await loadEnvironmentDrivers().catch((err: unknown) => console.error('[server] loading environments failed:', err));
  await manager
    .writeAllStackFiles()
    .catch((err: unknown) => console.error('[server] writing stack files failed:', err));
  const interrupted = await failInterruptedJobs().catch(() => 0);
  if (interrupted) console.warn(`[server] marked ${interrupted} interrupted deploy(s) as failed`);
  await recoverInterruptedBackups().catch((err: unknown) => console.error('[backups] recovery failed:', err));
  await startOffsiteCopies().catch((err: unknown) => console.error('[offsite] start failed:', err));
  await initScheduler();
  startMonitor();
  startUpdateChecks();
  startStatsHistory();
  startUsageRecorder();
  void cleanupSelfUpdateHelpers().catch(() => {});
  setInterval(
    () => {
      void pruneExpiredSessions().catch(() => {});
    },
    60 * 60 * 1000
  );
  if (config.auditRetentionDays > 0) {
    const prune = () => void pruneAudit(config.auditRetentionDays).catch(() => {});
    prune();
    setInterval(prune, 24 * 60 * 60 * 1000);
  }

  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`[server] listening on :${config.port} (${config.nodeEnv})`);

  const shutdown = async () => {
    cancelSignIn();
    await writeUsage({ all: true }).catch(() => {});
    await releaseAllExplorers().catch(() => {});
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
