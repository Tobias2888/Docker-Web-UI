import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  exitCode: 0,
  checkProject: vi.fn(async () => {}),
  broadcast: vi.fn(),
  finishJob: vi.fn(async () => {})
}));
const stack = { id: 1, name: 'web', environment_id: 1, compose_yaml: 'services: {}', allow_build: false };
const driver = {
  id: 1,
  kind: 'local',
  docker: () => ({ listContainers: async () => [] }),
  isOwnContainer: () => false,
  runCompose: () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    setImmediate(() => child.emit('close', mocks.exitCode));
    return child;
  }
};
vi.mock('../../src/environments/registry', () => ({ driverForStack: () => driver }));
vi.mock('../../src/updates/checker', () => ({ checkProject: mocks.checkProject }));
vi.mock('../../src/streaming/hub', () => ({ hub: { broadcast: mocks.broadcast } }));
vi.mock('../../src/audit', () => ({ audit: vi.fn(async () => {}) }));
vi.mock('../../src/notifications/dispatch', () => ({ notify: vi.fn() }));
vi.mock('../../src/db/repos/stacks', () => ({
  findStackById: async () => stack,
  updateStackStatus: async () => {},
  updateStack: async () => {}
}));
vi.mock('../../src/db/repos/jobs', () => ({
  createJob: async () => ({ id: 1 }),
  appendJobOutput: async () => {},
  finishJob: mocks.finishJob
}));
vi.mock('../../src/compose/versions', () => ({
  secureCurrentVersion: async () => null,
  recordVersion: async () => null,
  tidyVersions: async () => {}
}));
vi.mock('../../src/compose/manager', () => ({
  envContentFor: () => null,
  ensureStackFiles: async () => {},
  syncDockerConfig: async () => {},
  validateStackYaml: async () => {},
  validateResolved: async () => {}
}));

import { getActiveJob, startJob } from '../../src/compose/jobs';

async function run(action: 'up' | 'down', opts: { pull?: 'always' | 'missing' } = {}) {
  await startJob(stack, action, { type: 'system', id: null, label: 'schedule' }, opts);
  await vi.waitFor(() => {
    expect(mocks.finishJob).toHaveBeenCalledTimes(1);
    expect(getActiveJob(stack.id)).toBeFalsy();
  });
}
const CHECKED = { type: 'updates.checked', data: { project: 'web', env: 1 } };

describe('update check after a deploy', () => {
  beforeEach(() => {
    mocks.exitCode = 0;
    vi.clearAllMocks();
  });

  it.each(['always', 'missing'] as const)('checks the stack and tells open pages (pull: %s)', async (pull) => {
    await run('up', { pull });
    expect(mocks.checkProject.mock.calls).toEqual([[driver, 'web']]);
    expect(mocks.broadcast).toHaveBeenCalledWith(CHECKED);
  });

  it('does not hold up the job when the registry is slow', async () => {
    let answer = () => {};
    mocks.checkProject.mockImplementationOnce(() => new Promise<void>((r) => (answer = r)));
    await run('up');
    expect(mocks.broadcast).not.toHaveBeenCalledWith(CHECKED);
    answer();
    await vi.waitFor(() => expect(mocks.broadcast).toHaveBeenCalledWith(CHECKED));
  });

  it('does not check after a failed deploy or a down', async () => {
    mocks.exitCode = 1;
    await run('up');
    mocks.exitCode = 0;
    mocks.finishJob.mockClear();
    await run('down');
    expect(mocks.checkProject).not.toHaveBeenCalled();
  });
});
