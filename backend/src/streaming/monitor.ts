/**
 * Watches every connected Docker host: live engine events, and a reconcile poll every 5 s that broadcasts
 * container state to the UI and raises notifications (unhealthy, crashed). One watcher per environment; new
 * environments are picked up on the next tick, and a dropped event stream is reopened.
 */
import type { EnvironmentDriver } from '../environments/types';
import { connectedDrivers } from '../environments/registry';
import { containerHealth } from '../dockerclient/client';
import { hub } from './hub';
import { notify } from '../notifications/dispatch';
import { onContainerStart, sweepEnvironment } from '../bandwidth/apply';

interface Tracked {
  state: string;
  health: string | null;
  restarts: number;
}

/** Keyed by `<environment id>:<container id>`: container ids are only unique per host. */
const tracked = new Map<string, Tracked>();
const crashCooldown = new Map<string, number>();
const healthCooldown = new Map<string, number>();
/** Environments whose event stream is open (or being opened). */
const watching = new Set<number>();

let started = false;

export function startMonitor(): void {
  if (started) return;
  started = true;
  const tick = () => {
    for (const driver of connectedDrivers()) {
      if (!watching.has(driver.id)) watchEvents(driver);
      void reconcile(driver);
    }
  };
  tick();
  setInterval(tick, 5000);
}

/** Live events only (no `since`: that would replay the daemon's stored history on startup). */
function watchEvents(driver: EnvironmentDriver): void {
  watching.add(driver.id);
  // Reopened on the next tick after the stream ends or cannot be opened (host restarting, SSH reconnecting).
  const reopenLater = () => watching.delete(driver.id);
  try {
    driver.docker().getEvents({}, (err, stream) => {
      if (err || !stream) return reopenLater();
      // Docker sends newline-delimited JSON. A chunk can hold several events (a restart emits
      // kill/die/stop/start/restart at once) or end mid-event, so buffer and split on newlines.
      let pending = '';
      stream.on('data', (buf: Buffer) => {
        pending += buf.toString();
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            handleEvent(driver, JSON.parse(line) as DockerEvent);
          } catch {
            // ignore malformed event lines
          }
        }
      });
      stream.on('error', reopenLater);
      stream.on('end', reopenLater);
      stream.on('close', reopenLater);
      if (stream.resume) stream.resume();
      // tc settings die with a container's network namespace: re-apply bandwidth limits after (re)connecting,
      // since containers may have started while we were not listening.
      sweepEnvironment(driver).catch((err) => console.error('[bandwidth] sweep failed', err));
    });
  } catch {
    reopenLater();
  }
}

async function reconcile(driver: EnvironmentDriver) {
  const env = driver.id;
  try {
    const docker = driver.docker();
    const containers = await docker.listContainers({ all: true });
    const seen = new Set<string>();
    for (const c of containers) {
      const key = `${env}:${c.Id}`;
      seen.add(key);
      const prev = tracked.get(key);
      const project = c.Labels?.['com.docker.compose.project'] ?? null;
      const name = c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);
      const health = await containerHealth(docker, c);
      const item = { id: c.Id.slice(0, 12), env, name, image: c.Image, state: c.State, health, project };
      hub.broadcast({ type: 'containers.upsert', data: item });
      if (prev) {
        if (prev.health !== 'unhealthy' && health === 'unhealthy' && cooldownElapsed(healthCooldown, key, 600000)) {
          void notify('container.unhealthy', { container: name, stack: project ?? '', health, environment: env });
        }
        if (prev.state === 'running' && c.State === 'restarting' && cooldownElapsed(crashCooldown, key, 60000)) {
          void notify('container.crashed', { container: name, stack: project ?? '', environment: env });
        }
      }
      tracked.set(key, { state: c.State, health, restarts: 0 });
    }
    for (const key of tracked.keys()) {
      if (key.startsWith(`${env}:`) && !seen.has(key)) {
        hub.broadcast({
          type: 'containers.remove',
          data: { id: key.slice(`${env}:`.length, `${env}:`.length + 12), env }
        });
        tracked.delete(key);
      }
    }
  } catch {
    // Docker temporarily unreachable: retry on the next tick
  }
}

/** The fields we read from Docker engine events. */
interface DockerEvent {
  Type?: string;
  Action?: string;
  Actor?: { ID?: string };
  /** Removed from the API in Docker 29; older engines still send it. */
  id?: string;
}

function handleEvent(driver: EnvironmentDriver, e: DockerEvent): void {
  if (e.Type !== 'container') return;
  const id = e.Actor?.ID ?? e.id;
  if (e.Action === 'start' && id) {
    onContainerStart(driver, id).catch((err) => console.error('[bandwidth] apply failed', err));
  }
  hub.broadcast({
    type: 'event',
    data: { kind: e.Type, action: e.Action, id: id ? id.slice(0, 12) : '', env: driver.id }
  });
}

/** True (and restarts the cooldown) if at least `ms` passed since the last time `key` fired. */
function cooldownElapsed(map: Map<string, number>, key: string, ms: number): boolean {
  const now = Date.now();
  const last = map.get(key) ?? 0;
  if (now - last < ms) return false;
  map.set(key, now);
  return true;
}
