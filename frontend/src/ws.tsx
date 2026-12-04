import { useEffect, useRef, useState } from 'react';
import { wsUrl } from './api';
import type { HubEvent } from './types';

/**
 * Opens a WebSocket to `path` and reconnects with linear backoff (capped at `maxDelayMs`)
 * until the component unmounts or `path` becomes null. Messages are parsed as JSON.
 */
function useReconnectingSocket<T>(
  path: string | null,
  onMessage: (msg: T) => void,
  { maxDelayMs = 10000, onOpen }: { maxDelayMs?: number; onOpen?: () => void } = {}
): { connected: boolean } {
  const [connected, setConnected] = useState(false);
  const cb = useRef(onMessage);
  cb.current = onMessage;
  const openCb = useRef(onOpen);
  openCb.current = onOpen;

  useEffect(() => {
    if (!path) return;
    let ws: WebSocket | null = null;
    let retries = 0;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      ws = new WebSocket(wsUrl(path));
      ws.onopen = () => {
        retries = 0;
        setConnected(true);
        openCb.current?.();
      };
      ws.onmessage = (ev) => {
        try {
          cb.current(JSON.parse(ev.data as string) as T);
        } catch {
          // ignore malformed frames
        }
      };
      ws.onerror = () => ws?.close();
      ws.onclose = () => {
        ws = null;
        setConnected(false);
        if (closed) return;
        retries++;
        timer = setTimeout(connect, Math.min(1000 * retries, maxDelayMs));
      };
    };

    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    };
  }, [path, maxDelayMs]);

  return { connected };
}

/** Subscribes to live container events. */
export function useEvents(onMessage: (msg: HubEvent) => void, enabled = true): { connected: boolean } {
  return useReconnectingSocket<HubEvent>(enabled ? '/api/ws/events' : null, onMessage);
}

export interface WsLogMsg {
  t: 'o' | 'err' | 'c';
  s?: 'stdout' | 'stderr';
  d?: string;
}

const MAX_LOG_LINES = 2000;

/** Streams a container's logs, keeping the last 2000 lines. */
export function useContainerLogs(
  containerId: string | null,
  enabled = true
): { lines: WsLogMsg[]; connected: boolean } {
  const [lines, setLines] = useState<WsLogMsg[]>([]);
  const path = containerId && enabled ? `/api/ws/logs?container=${encodeURIComponent(containerId)}` : null;

  // The server replays the last 200 lines on every (re)connect, so start fresh each time.
  const { connected } = useReconnectingSocket<WsLogMsg>(
    path,
    (msg) => setLines((prev) => (msg.t === 'c' ? [] : [...prev.slice(-(MAX_LOG_LINES - 1)), msg])),
    { maxDelayMs: 8000, onOpen: () => setLines([]) }
  );
  return { lines, connected };
}
