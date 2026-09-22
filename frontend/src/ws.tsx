import { useCallback, useEffect, useRef, useState } from 'react';
import { wsUrl } from './api';

export function useEvents(onMessage: (msg: any) => void, enabled = true): { connected: boolean } {
  const cb = useRef(onMessage);
  cb.current = onMessage;

  useEffect(() => {
    if (!enabled) return;
    let ws: WebSocket | null = null;
    let retries = 0;
    let closed = false;

    const connect = () => {
      ws = new WebSocket(wsUrl('/api/ws/events'));
      ws.onopen = () => {
        retries = 0;
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string);
          cb.current(msg);
        } catch {}
      };
      ws.onclose = () => {
        ws = null;
        if (!closed) {
          retries++;
          setTimeout(connect, Math.min(1000 * retries, 10000));
        }
      };
      ws.onerror = () => ws?.close();
    };

    connect();
    return () => {
      closed = true;
      ws?.close();
    };
  }, [enabled]);

  return { connected: false };
}

export interface WsLogMsg {
  t: 'o' | 'err' | 'c';
  s?: 'stdout' | 'stderr';
  d?: string;
}

export function useContainerLogs(containerId: string | null, enabled = true): { lines: WsLogMsg[] } {
  return useWsLines<WsLogMsg>(containerId ? `/api/ws/logs?container=${encodeURIComponent(containerId)}` : null, enabled);
}

export function useTerminal(containerId: string, onOutput: (data: string) => void): {
  send: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
  connected: boolean;
} {
  const wsRef = useRef<WebSocket | null>(null);
  const cb = useRef(onOutput);
  cb.current = onOutput;

  useEffect(() => {
    const ws = new WebSocket(wsUrl(`/api/ws/terminal?container=${encodeURIComponent(containerId)}`));
    wsRef.current = ws;
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string);
        if (msg.t === 'o') cb.current(msg.d ?? '');
        if (msg.t === 'err') cb.current(`\r\n\x1b[31m${msg.d}\x1b[0m\r\n`);
      } catch {}
    };
    return () => ws.close();
  }, [containerId]);

  return {
    send: (data: string) => wsRef.current?.send(JSON.stringify({ t: 'd', d: data })),
    resize: (cols: number, rows: number) => wsRef.current?.send(JSON.stringify({ t: 'r', c: cols, h: rows })),
    close: () => wsRef.current?.close(),
    connected: false
  };
}

function useWsLines<T extends { t: string }>(url: string | null, enabled: boolean): { lines: T[] } {
  const [lines, setLines] = useStateBuffer<T>();

  useEffect(() => {
    if (!url || !enabled) return;
    let ws: WebSocket | null = null;
    let retries = 0;
    let closed = false;

    const connect = () => {
      ws = new WebSocket(url);
      ws.onopen = () => void retries;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as T;
          if (msg.t === 'c') setLines([]);
          setLines((prev) => [...prev.slice(-1999), msg]);
        } catch {}
      };
      ws.onerror = () => ws?.close();
      ws.onclose = () => {
        if (!closed) {
          retries++;
          setTimeout(connect, Math.min(1000 * retries, 8000));
        }
      };
    };

    connect();
    return () => {
      closed = true;
      ws?.close();
    };
  }, [url, enabled, setLines]);

  return { lines };
}

function useStateBuffer<T extends { t: string }>(): [T[], React.Dispatch<React.SetStateAction<T[]>>, () => void] {
  const [state, setState] = useState<T[]>([]);
  const clear = useCallback(() => setState([]), []);
  return [state, setState, clear] as const;
}

export function useLiveStats(containerId: string | null, enabled = true): { stats: any } {
  const [stats, setStats] = useState<any>(null);
  const ref = useRef<WebSocket | null>(null);

  useEffect(() => {
    if (!containerId || !enabled) return;
    let ws: WebSocket | null = null;
    let retries = 0;
    let closed = false;
    const connect = () => {
      ws = new WebSocket(wsUrl(`/api/ws/stats?container=${encodeURIComponent(containerId)}`));
      ref.current = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string);
          if (msg.t === 'stats') setStats(msg.d);
        } catch {}
      };
      ws.onerror = () => ws?.close();
      ws.onclose = () => {
        if (!closed) {
          retries++;
          setTimeout(connect, Math.min(1000 * retries, 8000));
        }
      };
    };
    connect();
    return () => {
      closed = true;
      ws?.close();
      ref.current = null;
    };
  }, [containerId, enabled]);

  return { stats };
}