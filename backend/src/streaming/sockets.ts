import type { WebSocket } from 'ws';

/** Open live connections by the session they were opened with: signing a device out has to end them too. */
const open = new Map<number, Set<WebSocket>>();

export function trackSocket(sessionId: number | undefined, socket: WebSocket): void {
  if (sessionId === undefined) return;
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
