import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, short, wsUrl } from '../api';
import { usePermissions } from '../auth';
import { Badge, Button, Card, PageHeader, Spinner, stateTone, toast } from '../ui';
import { deleteContainer } from '../deleteContainer';
import { useContainerLogs } from '../ws';
import { inspectPortMappings, PortLinks } from '../ports';
import { inspectMounts, MountList } from '../mounts';
import { containerKey, containerOp, isActive, OpInline, useOps, useRefreshWhileRunning } from '../ops';
import type { ContainerInspect } from '../types';
import type { ContainerUpdate } from '../updates';
import { ContainerBandwidthCard } from '../bandwidth';
import { tagOf, UpdatesNotice, useUpdates } from '../updates';
import { ContainerUsageCard } from '../usage';

export default function ContainerDetail() {
  const { id = '' } = useParams();
  const { canManage, isAdmin } = usePermissions();
  const navigate = useNavigate();
  const [insp, setInsp] = useState<ContainerInspect | null>(null);
  const { lines, connected } = useContainerLogs(id);
  const updates = useUpdates();

  async function load() {
    try {
      setInsp(await api.get<ContainerInspect>(`/api/containers/${id}`));
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only when the id changes
  }, [id]);

  const ops = useOps();
  const op = ops.get(containerKey(id));
  const busy = isActive(op);
  useRefreshWhileRunning(busy, () => void load());

  function act(action: 'start' | 'stop' | 'restart') {
    const label = insp?.Name?.replace(/^\//, '') ?? short(id);
    void ops.run(containerOp(id, label, action, () => void load()));
  }

  async function remove() {
    const gone = await deleteContainer({
      id,
      name: insp?.Name?.replace(/^\//, '') ?? short(id),
      running: insp?.State?.Status === 'running',
      project: insp?.Config?.Labels?.['com.docker.compose.project']
    });
    if (gone) navigate('/containers');
  }

  if (!insp) return <Spinner label="Loading container…" />;

  const name = insp.Name?.replace(/^\//, '') ?? short(id);
  const state = insp.State?.Status;
  const labels = Object.entries(insp.Config?.Labels ?? {});
  const ports = inspectPortMappings(insp.NetworkSettings?.Ports);
  const mounts = inspectMounts(insp.Mounts);

  return (
    <div className="space-y-4">
      <PageHeader
        title={name}
        desc={`${short(id, 18)} · image ${insp.Config?.Image}`}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={stateTone(state)}>{state ?? 'unknown'}</Badge>
            {canManage &&
              (state === 'running' ? (
                <>
                  <Button
                    variant="secondary"
                    onClick={() => act('stop')}
                    loading={busy && op?.action === 'stop'}
                    disabled={busy}
                  >
                    Stop
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => act('restart')}
                    loading={busy && op?.action === 'restart'}
                    disabled={busy}
                  >
                    Restart
                  </Button>
                </>
              ) : (
                <Button variant="success" onClick={() => act('start')} loading={busy} disabled={busy}>
                  Start
                </Button>
              ))}
            {canManage && (
              <Button variant="danger" onClick={() => void remove()} disabled={busy}>
                Delete
              </Button>
            )}
          </div>
        }
      />

      {op && (
        <Card>
          <OpInline op={op} />
        </Card>
      )}

      {(() => {
        const update = updates.forContainer(id);
        if (update?.status !== 'update_available') return null;
        return (
          <UpdatesNotice updates={[update]}>
            <p className="text-xs sm:max-w-xs">
              {update.project
                ? `Pull & redeploy its stack ${update.project} to update it.`
                : 'Pull the image and recreate the container with it.'}
            </p>
          </UpdatesNotice>
        );
      })()}

      {insp.State?.Status === 'running' && (
        <ContainerUsageCard id={insp.Id || id} memoryLimit={insp.HostConfig?.Memory ?? 0} />
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card title="Info">
          <dl className="space-y-1.5 text-sm">
            <InfoRow label="Image" value={insp.Config?.Image} />
            <InfoRow
              label="Version"
              value={<VersionValue image={insp.Config?.Image} update={updates.forContainer(id)} />}
            />
            <InfoRow label="Created" value={new Date(insp.Created).toLocaleString()} />
            <InfoRow label="Restart policy" value={insp.HostConfig?.RestartPolicy?.Name} />
            <InfoRow
              label="Memory limit"
              value={insp.HostConfig?.Memory ? `${(insp.HostConfig.Memory / 1024 / 1024).toFixed(0)}MB` : 'unlimited'}
            />
            <InfoRow label="Pid" value={String(insp.State?.Pid ?? '—')} />
            <InfoRow label="Exit code" value={String(insp.State?.ExitCode ?? '—')} />
          </dl>
        </Card>
        <Card title="Labels & network">
          <div className="mb-3 space-y-1">
            {labels.length === 0 ? (
              <p className="text-xs text-slate-600">No labels</p>
            ) : (
              labels.map(([k, v]) => (
                <div key={k} className="text-xs">
                  <span className="text-slate-500">{k}:</span> <span className="text-slate-300">{v}</span>
                </div>
              ))
            )}
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-500">
            Ports: <PortLinks ports={ports} />
          </div>
        </Card>
        <Card title="Volumes & mounts" className="xl:col-span-2">
          {mounts.length === 0 ? (
            <p className="text-sm text-slate-500">This container has no volumes or mounted folders.</p>
          ) : (
            <MountList mounts={mounts} />
          )}
        </Card>
        {insp && <ContainerBandwidthCard id={id} canManage={canManage} />}
      </div>

      <Card title="Live logs" action={connected ? <Badge tone="green">connected</Badge> : <Badge>connecting…</Badge>}>
        <div className="max-h-96 overflow-auto rounded-lg bg-black p-3 font-mono text-xs leading-relaxed">
          {lines.length === 0 ? (
            <span className="text-slate-600">{connected ? 'No log output yet.' : 'Connecting to log stream…'}</span>
          ) : (
            lines.map((l, i) => (
              <div key={i} className={`whitespace-pre-wrap ${l.s === 'stderr' ? 'text-rose-300' : 'text-emerald-300'}`}>
                {l.d}
              </div>
            ))
          )}
        </div>
      </Card>

      {isAdmin && (
        <Card title="Terminal (admin)">
          <TerminalMount containerId={id} />
        </Card>
      )}
    </div>
  );
}

function InfoRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b border-slate-800 pb-1.5">
      <dt className="shrink-0 text-slate-500">{label}</dt>
      <dd className="min-w-0 break-all text-right font-medium text-slate-200">{value ?? '—'}</dd>
    </div>
  );
}

/** The version the container runs (the tag, or what `latest` stands for), and the newer one when there is one. */
function VersionValue({ image, update }: { image: string | undefined; update: ContainerUpdate | undefined }) {
  if (!image) return <>—</>;
  const current = update?.version ?? tagOf(image);
  const next = update?.status === 'update_available' ? (update.latestVersion ?? null) : null;
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-x-1.5">
      <span className="font-mono">{current}</span>
      {update?.status === 'update_available' && (
        <span className="font-mono text-cyan-300" title="Newer in the registry">
          → {!next ? 'newer' : next === current ? 'rebuilt' : next}
        </span>
      )}
    </span>
  );
}

type TerminalMsg = { t: 'o'; d?: string } | { t: 'err'; d?: string } | { t: 'c' };

function TerminalMount({ containerId }: { containerId: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // xterm is loaded lazily; the cleanup must still run if we unmount before it has loaded.
    let disposed = false;
    let cleanup: (() => void) | undefined;

    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      if (disposed) return;
      const term = new Terminal({ fontSize: 12, theme: { background: '#020617' } });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host);
      fit.fit();

      const ws = new WebSocket(wsUrl(`/api/ws/terminal?container=${encodeURIComponent(containerId)}`));
      const send = (msg: object) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      };
      const sendSize = () => send({ t: 'r', w: term.cols, h: term.rows });
      ws.onopen = () => {
        setConnected(true);
        sendSize();
      };
      const dataSub = term.onData((d) => send({ t: 'd', d }));
      const resizeSub = term.onResize(sendSize);
      ws.onmessage = (ev) => {
        let msg: TerminalMsg;
        try {
          msg = JSON.parse(ev.data as string) as TerminalMsg;
        } catch {
          return;
        }
        if (msg.t === 'o') term.write(msg.d ?? '');
        if (msg.t === 'err') term.write(`\r\n\x1b[31m${msg.d}\x1b[0m\r\n`);
        if (msg.t === 'c') term.write('\r\n\x1b[90m[connection closed]\x1b[0m\r\n');
      };
      ws.onclose = () => setConnected(false);
      const ro = new ResizeObserver(() => fit.fit());
      ro.observe(host);

      cleanup = () => {
        ro.disconnect();
        dataSub.dispose();
        resizeSub.dispose();
        ws.close();
        term.dispose();
      };
    })();

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [containerId]);

  return (
    <div>
      <div className="mb-2 text-xs text-slate-500">
        {connected ? <Badge tone="green">connected</Badge> : <Badge>connecting…</Badge>} Interactive shell (admin only)
      </div>
      <div ref={hostRef} className="h-80 rounded-lg bg-black p-1 sm:h-72" />
    </div>
  );
}
