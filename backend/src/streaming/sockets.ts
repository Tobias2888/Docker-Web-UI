import type { WebSocket } from 'ws';

/** Open live connections by the session they were opened with: signing a device out has to end them too. */
const open = new Map<number, Set<WebSocket>>();
/** Whose each one is: what it may show is only checked when it opens. */
const owners = new WeakMap<WebSocket, number>();

export function trackSocket(sessionId: number | undefined, socket: WebSocket, userId?: number): void {
  if (sessionId === undefined) return;
  if (userId !== undefined) owners.set(socket, userId);
  const sockets = open.get(sessionId) ?? new Set();
  open.set(sessionId, sockets.add(socket));
  socket.on('close', () => {
    sockets.delete(socket);
    if (!sockets.size && open.get(sessionId) === sockets) open.delete(sessionId);
  });
}

export function closeSockets(sessionIds: number[]): void {
  for (const id of sessionIds) for (const s of open.get(id) ?? []) s.close(4001, 'signed out');
}

/** After a change to the user's role or grants. The page connects again, and is checked again. */
export function closeSocketsOfUser(userId: number): void {
  for (const sockets of open.values())
    for (const s of sockets) if (owners.get(s) === userId) s.close(4002, 'access changed');
}
