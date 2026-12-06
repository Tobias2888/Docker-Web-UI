import type { WebSocket } from 'ws';
import type { PublicUser } from '../db/repos/users';
import { listStacksForUser, levelForUser } from '../db/repos/stacks';

/**
 * Any JSON-serializable event pushed to browsers. `project` (top-level or in `data`) scopes it to a stack,
 * `env` (in `data`) to the clients watching that environment; events without `env` go to everyone.
 */
export interface HubMessage {
  type?: string;
  project?: string | null;
  data?: unknown;
  [key: string]: unknown;
}

interface Client {
  id: number;
  ws: WebSocket;
  user: PublicUser;
  globalAll: boolean;
  /** The environment this client watches (the one its socket URL addressed). */
  envId: number;
  allowedStacks: Set<string>;
}

export class Hub {
  private clients = new Map<number, Client>();
  private nextId = 1;

  add(ws: WebSocket, user: PublicUser, envId: number): number {
    const id = this.nextId++;
    const globalAll = user.role !== 'stack_member';
    const client: Client = { id, ws, user, globalAll, envId, allowedStacks: new Set() };
    if (!globalAll) void this.loadAllowed(user, client);
    this.clients.set(id, client);
    return id;
  }

  private async loadAllowed(user: PublicUser, client: Client) {
    const stacks = await listStacksForUser(user.id, false, client.envId);
    for (const s of stacks) {
      const lvl = await levelForUser(s.id, user.id);
      if (lvl) client.allowedStacks.add(s.name);
    }
  }

  remove(id: number) {
    this.clients.delete(id);
  }

  isAllowed(client: Client, message: HubMessage): boolean {
    const data = message.data as { project?: unknown; env?: unknown } | null | undefined;
    if (data?.env !== undefined && data.env !== client.envId) return false;
    if (client.globalAll) return true;
    const project = message.project ?? data?.project ?? null;
    if (project) return client.allowedStacks.has(String(project));
    return false;
  }

  sendTo(item: { user: PublicUser; project?: string | null }, message: HubMessage): void {
    for (const c of this.clients.values()) {
      if (c.user.id === item.user.id) {
        c.ws.send(JSON.stringify(message));
      }
    }
  }

  broadcast(message: HubMessage): void {
    for (const c of this.clients.values()) {
      if (this.isAllowed(c, message)) {
        c.ws.send(JSON.stringify(message));
      }
    }
  }

  broadcastToAll(message: HubMessage): void {
    for (const c of this.clients.values()) {
      c.ws.send(JSON.stringify(message));
    }
  }

  count(): number {
    return this.clients.size;
  }
}

export const hub = new Hub();
