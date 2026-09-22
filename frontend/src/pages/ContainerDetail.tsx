import { useEffect, useRef, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { api, short } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, PageHeader, Spinner, stateTone, toast, EmptyState } from '../ui';
import { useContainerLogs } from '../ws';

export default function ContainerDetail() {
  const { id = '' } = useParams();
  const { user } = useAuth();
  const [insp, setInsp] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const canManage = user?.role === 'admin' || user?.role === 'global_operator';
  const isAdmin = user?.role === 'admin';
  const { lines } = useContainerLogs(id);

  async function load() {
    try {
      const r = await api.get<any>(`/api/containers/${id}`);
      setInsp(r);
    } catch {}
  }

  useEffect(() => {
    void load();
  }, [id]);

  async function act(action: string) {
    setBusy(true);
    try {
      await api.post(`/api/containers/${id}/${action}`);
      await load();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  if (!insp) return <Spinner label="Loading container…" />;

  const name = insp.Name?.replace(/^\//, '') ?? short(id);
  const state = insp.State?.Status;
  const labels = insp.Config?.Labels ?? {};

  return (
    <div className="space-y-4">
      <PageHeader
        title={name}
        desc={`${short(id, 18)} · image ${insp.Config?.Image}`}
        action={
          <div className="flex items-center gap-2">
            <Badge tone={stateTone(state)}>{state ?? 'unknown'}</Badge>
            {canManage && (
              <>
                {state === 'running' ? (
                  <>
                    <Button variant="secondary" onClick={() => void act('stop')} loading={busy}>Stop</Button>
                    <Button variant="secondary" onClick={() => void act('restart')} loading={busy}>Restart</Button>
                  </>
                ) : (
                  <Button variant="success" onClick={() => void act('start')} loading={busy}>Start</Button>
                )}
              </>
            )}
          </div>
        }
      />

      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Info">
          <dl className="space-y-1.5 text-sm">
            <Row k="Image" v={insp.Config?.Image} />
            <Row k="Created" v={new Date(insp.Created * 1000).toLocaleString()} />
            <Row k="Restart policy" v={insp.HostConfig?.RestartPolicy?.Name} />
            <Row k="Memory limit" v={insp.HostConfig?.Memory ? `${(insp.HostConfig.Memory / 1024 / 1024).toFixed(0)}MB` : 'unlimited'} />
            <Row k="Pid" v={String(insp.State?.Pid ?? '—')} />
            <Row k="Exit code" v={String(insp.State?.ExitCode ?? '—')} />
          </dl>
        </Card>
        <Card title="Labels & network">
          <div className="mb-3 space-y-1">
            {Object.entries(labels).length === 0 ? (
              <p className="text-xs text-slate-600">No labels</p>
            ) : (
              Object.entries(labels).map(([k, v]) => (
                <div key={k} className="text-xs">
                  <span className="text-slate-500">{k}:</span> <span className="text-slate-300">{String(v)}</span>
                </div>
              ))
            )}
          </div>
          <div className="text-xs text-slate-500">
            Ports: {insp.NetworkSettings?.Ports ? Object.entries(insp.NetworkSettings.Ports).map(([pk, pv]: any) => `${pk}:${pv?.map((p: any) => p.HostPort).join(',')}`).join(' · ') : '—'}
          </div>
        </Card>
      </div>

      <Card title="Live logs" action={<Link to={`/containers/${id}`}><Button variant="ghost" className="text-xs">Refresh</Button></Link>}>
        <div className="max-h-96 overflow-auto rounded-lg bg-black p-3 font-mono text-xs leading-relaxed">
          {lines.length === 0 ? (
            <span className="text-slate-600">Connecting to log stream…</span>
          ) : (
            lines.map((l, i) => (
              <div key={i} className={l.s === 'stderr' ? 'text-rose-300 whitespace-pre-wrap' : 'text-emerald-300 whitespace-pre-wrap'}>
                {l.d}
              </div>
            ))
          )}
        </div>
      </Card>

      {canManage && isAdmin && (
        <Card title="Terminal (admin)">
          <TerminalMount containerId={id} />
        </Card>
      )}
    </div>
  );
}

function Row({ k, v }: { k: string; v: any }) {
  return (
    <div className="flex justify-between gap-4 border-b border-slate-800 pb-1.5">
      <dt className="text-slate-500">{k}</dt>
      <dd className="text-right font-medium text-slate-200">{v ?? '—'}</dd>
    </div>
  );
}

function TerminalMount({ containerId }: { containerId: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [connected, setConnected] = useState(false);
  const termRef = useRef<{ dispose: () => void } | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    if (!hostRef.current) return;
    void (async () => {
      const { Terminal } = await import('@xterm/xterm');
      const { FitAddon } = await import('@xterm/addon-fit');
      const term = new Terminal({ fontSize: 12, theme: { background: '#020617' } });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(hostRef.current!);
      fit.fit();
      termRef.current = term;

      const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
      const ws = new WebSocket(`${proto}${location.host}/api/ws/terminal?container=${encodeURIComponent(containerId)}`);
      wsRef.current = ws;
      ws.onopen = () => {
        setConnected(true);
        term.onData((d) => ws.send(JSON.stringify({ t: 'd', d })));
        term.onResize(({ cols, rows }) => ws.send(JSON.stringify({ t: 'r', c: cols, h: rows })));
      };
      ws.onmessage = (ev) => {
        let msg: any;
        try {
          msg = JSON.parse(ev.data as string);
        } catch {
          return;
        }
        if (msg.t === 'o') term.write(msg.d ?? '');
        if (msg.t === 'err') term.write(`\r\n\x1b[31m${msg.d}\x1b[0m\r\n`);
        if (msg.t === 'c') term.write('\r\n\x1b[90m[connection closed]\x1b[0m\r\n');
      };
      ws.onclose = () => setConnected(false);
      const ro = new ResizeObserver(() => fit.fit());
      ro.observe(hostRef.current!);

      return () => {
        ro.disconnect();
        ws.close();
        term.dispose();
      };
    })();
    return () => {};
  }, [containerId]);

  return (
    <div>
      <div className="mb-2 text-xs text-slate-500">
        {connected ? <Badge tone="green">connected</Badge> : <Badge>connecting…</Badge>} Interactive shell (admin only)
      </div>
      <div ref={hostRef} className="h-72 rounded-lg bg-black p-1" />
    </div>
  );
}