import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import ImportStackModal from './ImportStack';
import {
  api,
  ApiError,
  containerDisplayStatus,
  containerStatusTone,
  errorMessage,
  isRunningStatus,
  envUrl
} from '../api';
import { usePermissions } from '../auth';
import { confirmDialog } from '../confirm';
import { deleteContainer } from '../deleteContainer';
import { PortLinks } from '../ports';
import { MountList } from '../mounts';
import { StackVolumesCard } from '../stackVolumes';
import { StackUsageCard } from '../usage';
import { Badge, Button, Card, EmptyState, MiniBtn, NotAdmin, PageHeader, Spinner, toast } from '../ui';
import type { ExternalStack, StackContainer } from '../types';
import { UpdateBadge, UpdatesNotice, useUpdates } from '../updates';
import {
  containerKey,
  containerOp,
  externalStackKey,
  externalStackOp,
  isActive,
  OpInline,
  useOps,
  useRefreshWhileRunning
} from '../ops';

type StackAction = 'start' | 'stop' | 'restart';

const MAX_LINES = 500;

/** Read-mostly view of a compose project that was created outside this app. */
export default function ExternalStackDetail() {
  const { name = '' } = useParams();
  const { canManage, canViewHost, isAdmin } = usePermissions();
  const [searchParams, setSearchParams] = useSearchParams();
  const importOpen = searchParams.get('import') === '1';
  const setImportOpen = (open: boolean) => setSearchParams(open ? { import: '1' } : {}, { replace: true });
  const [stack, setStack] = useState<ExternalStack | null>(null);
  const [containers, setContainers] = useState<StackContainer[]>([]);
  const updates = useUpdates();
  const [logLines, setLogLines] = useState<string[]>([]);
  const [following, setFollowing] = useState(false);
  const logStream = useRef<EventSource | null>(null);
  const [missing, setMissing] = useState(false);
  const navigate = useNavigate();
  /** Last error shown, so a failing poll does not repeat the same toast every 10 seconds. */
  const lastError = useRef('');
  const base = `/api/external-stacks/${encodeURIComponent(name)}`;

  async function load() {
    try {
      const r = await api.get<{ stack: ExternalStack; containers: StackContainer[] }>(base);
      setStack(r.stack);
      setContainers(r.containers);
      setMissing(false);
      lastError.current = '';
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        // Imported meanwhile (here or elsewhere): it is a managed stack now, so show that page instead.
        const managed = await api.get(`/api/stacks/${encodeURIComponent(name)}`).then(
          () => true,
          () => false
        );
        if (managed) navigate(`/stacks/${encodeURIComponent(name)}`, { replace: true });
        else setMissing(true);
        return;
      }
      const msg = errorMessage(e);
      if (msg !== lastError.current) toast(msg, 'error');
      lastError.current = msg;
    }
  }

  useEffect(() => {
    if (!canViewHost) return;
    setStack(null);
    setMissing(false);
    void load();
    const t = setInterval(() => void load(), 10000);
    return () => {
      clearInterval(t);
      logStream.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload when the stack changes
  }, [name, canViewHost]);

  const ops = useOps();
  const stackOp = ops.get(externalStackKey(name));
  const stackBusy = isActive(stackOp);
  const anyBusy = stackBusy || containers.some((c) => isActive(ops.get(containerKey(c.id))));
  useRefreshWhileRunning(anyBusy, () => void load());

  function runStack(action: StackAction) {
    void ops.run(externalStackOp(name, action, () => void load()));
  }

  function runContainer(id: string, containerName: string, action: StackAction) {
    void ops.run(containerOp(id, containerName, action, () => void load()));
  }

  const [deleting, setDeleting] = useState(false);

  async function deleteStack() {
    if (!stack) return;
    const ok = await confirmDialog({
      title: `Delete stack ${stack.name}?`,
      message: (
        <>
          Stops and deletes its {stack.containers} container{stack.containers === 1 ? '' : 's'} and its networks, like{' '}
          <code>docker compose down</code>. What the containers stored in their own filesystem is lost. Named volumes,
          images and the stack&apos;s files on the host are kept.
        </>
      ),
      confirmLabel: 'Delete stack'
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await api.del(base);
      toast(`Deleted ${stack.name}`, 'success');
      navigate('/stacks');
    } catch (e) {
      toast(errorMessage(e), 'error');
      setDeleting(false);
      void load();
    }
  }

  async function removeContainer(c: StackContainer, running: boolean) {
    const gone = await deleteContainer({ id: c.id, name: c.name, running, project: name });
    if (!gone) return;
    // The stack is its containers: without any it no longer exists.
    if (containers.length === 1) navigate('/stacks');
    else void load();
  }

  function toggleFollow() {
    if (logStream.current) {
      logStream.current.close();
      logStream.current = null;
      setFollowing(false);
      return;
    }
    setLogLines([]);
    const es = new EventSource(envUrl(`${base}/logs?follow=1&tail=200`));
    logStream.current = es;
    setFollowing(true);
    es.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string) as { name: string; line: string };
      setLogLines((prev) => [...prev.slice(-(MAX_LINES - 1)), `${msg.name} | ${msg.line}`]);
    };
    es.onerror = () => {
      es.close();
      logStream.current = null;
      setFollowing(false);
    };
  }

  if (!canViewHost) return <NotAdmin />;
  if (missing)
    return (
      <EmptyState
        title={`No stack named ${name}`}
        hint="Its containers are gone, or it was removed."
        action={
          <Link to="/stacks">
            <Button variant="secondary">Back to stacks</Button>
          </Link>
        }
      />
    );
  if (!stack) return <Spinner label="Loading stack…" />;

  const canStop = canManage && !stack.self;

  return (
    <div className="space-y-4">
      {isAdmin && !stack.self && (
        <ImportStackModal name={stack.name} open={importOpen} onClose={() => setImportOpen(false)} />
      )}
      <PageHeader
        title={stack.name}
        desc={`${stack.running}/${stack.containers} containers running · services: ${stack.services.join(', ') || '—'}`}
        action={
          canManage && (
            <div className="flex flex-wrap gap-2">
              {isAdmin && !stack.self && (
                <Button onClick={() => setImportOpen(true)} title="Turn it into a stack managed by Docker Web UI">
                  Import
                </Button>
              )}
              <Button
                variant="success"
                onClick={() => runStack('start')}
                loading={stackBusy && stackOp?.action === 'start'}
                disabled={stackBusy}
              >
                Start
              </Button>
              <Button
                variant="secondary"
                onClick={() => runStack('restart')}
                loading={stackBusy && stackOp?.action === 'restart'}
                disabled={!canStop || stackBusy}
              >
                Restart
              </Button>
              <Button
                variant="secondary"
                onClick={() => runStack('stop')}
                loading={stackBusy && stackOp?.action === 'stop'}
                disabled={!canStop || stackBusy}
              >
                Stop
              </Button>
              <Button
                variant="danger"
                onClick={() => void deleteStack()}
                loading={deleting}
                disabled={!canStop || stackBusy}
              >
                Delete
              </Button>
            </div>
          )
        }
      />

      {stackOp && (
        <Card>
          <OpInline op={stackOp} />
        </Card>
      )}

      <div className="rounded-lg border border-amber-800/60 bg-amber-950/40 px-4 py-3 text-sm text-amber-200">
        <div className="mb-1 flex items-center gap-2 font-medium">
          <Badge tone="amber">limited</Badge> This stack was created outside Docker Web UI.
        </div>
        <p className="text-amber-200/80">
          Its compose file lives on the host and is not managed here, so you can start, stop, restart and delete its
          containers and read logs, but not edit or redeploy it. Use <span className="font-mono">docker compose</span>{' '}
          in the project directory for that.
          {stack.self &&
            ' This is the stack Docker Web UI itself runs in, so stopping or deleting it from here is disabled.'}
        </p>
        {(stack.workingDir || stack.configFiles.length > 0) && (
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 font-mono text-xs text-amber-200/70">
            {stack.workingDir && (
              <>
                <dt>directory</dt>
                <dd className="truncate">{stack.workingDir}</dd>
              </>
            )}
            {stack.configFiles.map((f) => (
              <div key={f} className="contents">
                <dt>compose file</dt>
                <dd className="truncate">{f}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>

      <UpdatesNotice updates={updates.forProject(stack.name)}>
        <p className="text-xs sm:max-w-xs">
          {isAdmin && stack.self && (
            <>
              <Link to="/admin?tab=updates" className="text-cyan-300 underline">
                Update Docker Web UI
              </Link>{' '}
              under Admin, or run{' '}
            </>
          )}
          {isAdmin && stack.self ? null : isAdmin ? 'Import the stack to update it from here, or run' : 'Run'}{' '}
          <code className="rounded bg-slate-900/60 px-1">docker compose pull && docker compose up -d</code> in its
          folder on the host.
        </p>
      </UpdatesNotice>
      <StackUsageCard containers={containers} project={stack.name} />
      <Card title="Containers">
        {containers.length === 0 ? (
          <p className="text-sm text-slate-500">No containers.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">Name</th>
                <th className="pb-2">Image</th>
                <th className="pb-2">Status</th>
                <th className="pb-2">Ports</th>
                <th className="pb-2">Volumes</th>
                {canManage && <th className="pb-2 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {containers.map((c) => {
                const display = containerDisplayStatus(c.state, c.health);
                const running = isRunningStatus(display);
                const op = ops.get(containerKey(c.id));
                const busy = stackBusy || isActive(op);
                return (
                  <tr key={c.id} className="border-t border-slate-800">
                    <td className="py-2">
                      <Link to={`/containers/${c.id}`} className="font-medium text-cyan-300 hover:underline">
                        {c.name}
                      </Link>
                      <UpdateBadge update={updates.forContainer(c.id)} />
                    </td>
                    <td className="max-w-[240px] truncate py-2 text-slate-400">{c.image}</td>
                    <td className="py-2">
                      {op ? (
                        <OpInline op={op} className="max-w-[12rem]" />
                      ) : (
                        <Badge tone={containerStatusTone(c.state, c.health)}>{display}</Badge>
                      )}
                    </td>
                    <td className="py-2">
                      <PortLinks ports={c.ports} />
                    </td>
                    <td className="py-2">
                      <MountList mounts={c.mounts ?? []} compact />
                    </td>
                    {canManage && (
                      <td className="py-2">
                        <div className="flex justify-end gap-1">
                          {running ? (
                            canStop && (
                              <>
                                <MiniBtn
                                  label="Stop"
                                  tone="danger"
                                  busy={isActive(op) && op?.action === 'stop'}
                                  disabled={busy}
                                  onClick={() => runContainer(c.id, c.name, 'stop')}
                                />
                                <MiniBtn
                                  label="Restart"
                                  busy={isActive(op) && op?.action === 'restart'}
                                  disabled={busy}
                                  onClick={() => runContainer(c.id, c.name, 'restart')}
                                />
                              </>
                            )
                          ) : (
                            <MiniBtn
                              label="Start"
                              tone="success"
                              busy={isActive(op) && op?.action === 'start'}
                              disabled={busy}
                              onClick={() => runContainer(c.id, c.name, 'start')}
                            />
                          )}
                          {canStop && (
                            <MiniBtn
                              label="Delete"
                              tone="danger"
                              disabled={busy || deleting}
                              onClick={() => void removeContainer(c, running)}
                            />
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>

      <StackVolumesCard
        url={`/api/external-stacks/${encodeURIComponent(name)}/volumes`}
        refreshKey={containers.map((c) => `${c.id}:${c.state}`).join(',')}
        stopHint="Stop the stack to export or import its volumes."
      />

      <Card title="Logs" action={following ? <Badge tone="cyan">streaming</Badge> : undefined}>
        <div className="mb-2">
          <Button variant="secondary" onClick={toggleFollow}>
            {following ? 'Stop' : 'Follow logs'}
          </Button>
        </div>
        {(following || logLines.length > 0) && <LogBox lines={logLines} />}
      </Card>
    </div>
  );
}

function LogBox({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);
  return (
    <div
      ref={ref}
      className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-black p-3 font-mono text-xs leading-relaxed text-emerald-300"
    >
      {lines.length === 0 ? <span className="text-slate-600">Waiting for output…</span> : lines.join('\n')}
    </div>
  );
}
