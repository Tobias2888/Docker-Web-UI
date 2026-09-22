import { docker } from '../dockerclient/client';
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
    docker.getEvents({ since: 0 }, (err, stream) => {
      if (err || !stream) return;
      stream.on('data', (buf: Buffer) => {
        try {
          const e = JSON.parse(buf.toString());
          void handleEvent(e);
        } catch {}
      });
      stream.on('error', () => {});
      if (stream.resume) stream.resume();
    });
  } catch {}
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
      const health = await healthOf(c);
      const item = { id: c.Id.slice(0, 12), name, image: c.Image, state: c.State, health, project };
      hub.broadcast({ type: 'containers.upsert', data: item });
      if (prev) {
        if (prev.health !== 'unhealthy' && health === 'unhealthy' && notCooled(healthCooldown, c.Id, 600000)) {
          notify('container.unhealthy', { container: name, stack: project ?? '', health });
          void project;
        }
        if (prev.state === 'running' && c.State === 'restarting' && notCooled(crashCooldown, c.Id, 60000)) {
          notify('container.crashed', { container: name, stack: project ?? '' });
        }
      }
      tracked.set(c.Id, { state: c.State, health, restarts: 0 });
    }
    for (const [id, t] of tracked) {
      if (!seen.has(id)) {
        hub.broadcast({ type: 'containers.remove', data: { id: id.slice(0, 12) } });
        tracked.delete(id);
        void t;
      }
    }
  } catch {}
}

async function healthOf(c: any): Promise<string | null> {
  if (c.State !== 'running' && c.State !== 'restarting') return null;
  try {
    const insp: any = await docker.getContainer(c.Id).inspect();
    return insp.State?.Health?.Status ?? null;
  } catch {
    return null;
  }
}

async function handleEvent(e: any) {
  const type = e.Type;
  if (type === 'container') {
    const id = e.id ? e.id.slice(0, 12) : '';
    const action = e.Action;
    hub.broadcast({ type: 'event', data: { kind: type, action, id } });
  }
}

function notCooled(map: Map<string, number>, key: string, ms: number): boolean {
  const now = Date.now();
  const last = map.get(key) ?? 0;
  if (now - last < ms) return false;
  map.set(key, now);
  return true;
}