import { provisionPostgres } from '../tests/helpers/env';
import * as inboundRepo from '../src/db/repos/webhooks';
import { runMigrations } from '../src/db/migrate';
import { config } from '../src/config';

async function main() {
  const db = await provisionPostgres();
  (config as any).databaseUrl = db.url;
  (config as any).appSecret = 'repro-app-secret-0123456789abcdef';
  await runMigrations();
  try {
    const hook = await inboundRepo.createInbound({
      kind: 'dockerhub',
      name: 'dh-repro',
      stackId: 1,
      secretHash: null,
      config: { repo: 'acme/app', token: 'dh-token-123' },
      createdBy: 1
    });
    console.log('created ok', JSON.stringify(hook).slice(0, 200));
  } catch (e: any) {
    console.log('CAUGHT', e?.stack || e);
  }
  process.exit(0);
}
main();