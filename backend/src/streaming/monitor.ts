import { containerHealth, docker } from '../dockerclient/client';
import { hub } from './hub';
import { notify } from '../notifications/dispatch';

interface Tracked {
  state: string;
  health: string | null;
  restarts: number;
}

const tracked = new Map<string, Tracked>();
const crashCooldown = new Map<string, number>();
const healthCooldown = new Map<string, number>();

let started = false;

export function startMonitor(): void {
  if (started) return;
  started = true;

  setInterval(() => {
    void reconcile();
  }, 5000);

  try {
    // Live events only (no `since`: that would replay the daemon's stored history on startup).
    docker.getEvents({}, (err, stream) => {
      if (err || !stream) return;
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
            handleEvent(JSON.parse(line) as DockerEvent);
          } catch {
            // ignore malformed event lines
          }
        }
      });
      stream.on('error', () => {});
      if (stream.resume) stream.resume();
    });
  } catch {
    // event stream unavailable: reconcile() still polls every 5s
  }
}

async function reconcile() {
  try {
    const containers = await docker.listContainers({ all: true });
    const seen = new Set<string>();
    for (const c of containers) {
      seen.add(c.Id);
      const prev = tracked.get(c.Id);
      const project = c.Labels?.['com.docker.compose.project'] ?? null;
      const name = c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);
      const health = await containerHealth(c);
      const item = { id: c.Id.slice(0, 12), name, image: c.Image, state: c.State, health, project };
      hub.broadcast({ type: 'containers.upsert', data: item });
      if (prev) {
        if (prev.health !== 'unhealthy' && health === 'unhealthy' && cooldownElapsed(healthCooldown, c.Id, 600000)) {
          void notify('container.unhealthy', { container: name, stack: project ?? '', health });
        }
        if (prev.state === 'running' && c.State === 'restarting' && cooldownElapsed(crashCooldown, c.Id, 60000)) {
          void notify('container.crashed', { container: name, stack: project ?? '' });
        }
      }
      tracked.set(c.Id, { state: c.State, health, restarts: 0 });
    }
    for (const id of tracked.keys()) {
      if (!seen.has(id)) {
        hub.broadcast({ type: 'containers.remove', data: { id: id.slice(0, 12) } });
        tracked.delete(id);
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
  id?: string;
}

function handleEvent(e: DockerEvent): void {
  if (e.Type !== 'container') return;
  hub.broadcast({ type: 'event', data: { kind: e.Type, action: e.Action, id: e.id ? e.id.slice(0, 12) : '' } });
}

/** True (and restarts the cooldown) if at least `ms` passed since the last time `key` fired. */
function cooldownElapsed(map: Map<string, number>, key: string, ms: number): boolean {
  const now = Date.now();
  const last = map.get(key) ?? 0;
  if (now - last < ms) return false;
  map.set(key, now);
  return true;
}
