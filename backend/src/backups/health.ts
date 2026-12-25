/**
 * Docker calls a paused container unhealthy, and still does after it was resumed, until its next check succeeds.
 * Compose gives up on services that wait for such a container (`condition: service_healthy`), so whatever follows
 * a backup has to wait for that check first.
 */
import type Docker from 'dockerode';

/** A container whose health is to come back, and for how long to wait for that. */
export interface HealthCheck {
  id: string;
  name: string;
  timeoutMs: number;
}

const DEFAULT_MS = 30_000; // Docker's, for both the interval and the timeout
const MAX_WAIT_MS = 5 * 60_000;

/** Time for two checks: the first comes one interval after the container was resumed, and may fail once. */
export function healthWaitMs(check: { Interval?: number; Timeout?: number } | undefined): number {
  const ms = (nanoseconds: number | undefined) => (nanoseconds ? nanoseconds / 1e6 : DEFAULT_MS);
  return Math.min(MAX_WAIT_MS, 2 * (ms(check?.Interval) + ms(check?.Timeout)) + 5000);
}

/** Null if the container has no checks, or fails them already: there is nothing to come back then. */
export async function healthBeforePause(docker: Docker, id: string): Promise<HealthCheck | null> {
  const c = await docker.getContainer(id).inspect();
  const status = c.State.Health?.Status;
  if (status !== 'healthy' && status !== 'starting') return null;
  return { id, name: c.Name.replace(/^\//, ''), timeoutMs: healthWaitMs(c.Config.Healthcheck) };
}

/** Waits until the containers are healthy again. Returns the names of those that are not in time. */
export async function waitUntilHealthy(docker: Docker, checks: HealthCheck[]): Promise<string[]> {
  const waits = checks.map(async ({ id, name, timeoutMs }) => {
    for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) {
      const state = await docker
        .getContainer(id)
        .inspect()
        .then(
          (c) => c.State,
          (err: { statusCode?: number }) => (err.statusCode === 404 ? null : undefined)
        );
      // Stopped or deleted by someone meanwhile: no more checks. An engine that does not answer is asked again.
      if (state === null || (state && (!state.Running || state.Health?.Status === 'healthy'))) return null;
    }
    return name;
  });
  return (await Promise.all(waits)).filter((name) => name !== null);
}
