import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  containerDisplayStatus,
  containerName,
  containerStatusTone,
  cpuShare,
  fmtCpu,
  fmtSize,
  isRunningStatus,
  short,
  errorMessage
} from '../api';
import { containerKey, containerOp, isActive, OpInline, useOps, useRefreshWhileRunning } from '../ops';
import { useEvents } from '../ws';
import { Badge, Button, Card, Input, MiniBtn, PageHeader, SortableTh, Spinner } from '../ui';
import { confirmDialog } from '../confirm';
import { deleteContainer } from '../deleteContainer';
import {
  BulkList,
  plural,
  runBulk,
  SelectAllTh,
  SelectionBar,
  SelectTd,
  selectedRowClass,
  useSelection
} from '../selection';
import { useSort } from '../hooks/useSort';
import { UpdateBadge, UpdatesBar, useUpdates } from '../updates';
import { PortLinks, portsText, toPortMappings } from '../ports';
import type { ContainerAccess, ContainerStats, ContainerSummary, LiveContainer, PortMapping, StatsMap } from '../types';

interface Row {
  id: string;
  name: string;
  image: string;
  state: string;
  health: string | null;
  displayStatus: string;
  stats: ContainerStats | null;
  cpuPct: number | null;
  memUsage: number | null;
  ports: string;
  portList: PortMapping[];
  created: number;
  self: boolean;
  access: ContainerAccess;
}

type BulkAction = 'start' | 'stop' | 'restart' | 'delete';

export default function Containers() {
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  // Until the first answer, an empty list means "loading", not "none".
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [stats, setStats] = useState<StatsMap>({});
  const [live, setLive] = useState<Record<string, LiveContainer>>({});
  const [q, setQ] = useState('');
  const [bulkBusy, setBulkBusy] = useState<BulkAction | null>(null);
  const updates = useUpdates();

  async function load() {
    try {
      setContainers(await api.get<ContainerSummary[]>('/api/containers'));
      setLoadError('');
    } catch (e) {
      setLoadError(errorMessage(e));
    } finally {
      setLoaded(true);
    }
  }

  async function loadStats() {
    try {
      setStats(await api.get<StatsMap>('/api/containers/stats'));
    } catch (e) {
      console.error('Failed to load container stats:', e);
    }
  }

  useEffect(() => {
    void load();
    void loadStats();
    const t = setInterval(() => {
      void load();
      void loadStats();
    }, 5000);
    return () => clearInterval(t);
  }, []);

  useEvents((msg) => {
    if (msg.type === 'containers.upsert') setLive((p) => ({ ...p, [msg.data.id]: msg.data }));
    if (msg.type === 'containers.remove') {
      setLive((p) => {
        const next = { ...p };
        delete next[msg.data.id];
        return next;
      });
    }
  });

  // Merge polled data with live events and stats first, so every column (incl. CPU/memory) can be sorted.
  const rows = useMemo<Row[]>(() => {
    const term = q.toLowerCase();
    return containers
      .filter((c) => containerName(c).toLowerCase().includes(term) || c.Image.toLowerCase().includes(term))
      .map((c) => {
        const lv = live[c.Id.slice(0, 12)];
        const state = lv?.state ?? c.State;
        const health = lv?.health ?? c.Health?.Status ?? null;
        const st = stats[c.Id] ?? null;
        return {
          id: c.Id,
          name: containerName(c),
          image: c.Image,
          state,
          health,
          displayStatus: containerDisplayStatus(state, health),
          stats: st,
          cpuPct: st ? cpuShare(st) : null,
          memUsage: st?.memUsage ?? null,
          ports: portsText(toPortMappings(c.Ports)),
          portList: toPortMappings(c.Ports),
          created: c.Created,
          self: !!c.Self,
          access: c.access
        };
      });
  }, [containers, live, stats, q]);

  const { sortedItems, sort, handleSort } = useSort<Row>(rows, { key: 'created', direction: 'desc' });

  const ops = useOps();
  const anyRunning = containers.some((c) => isActive(ops.get(containerKey(c.Id))));
  useRefreshWhileRunning(anyRunning, () => void load());

  function act(id: string, name: string, action: 'start' | 'stop' | 'restart' | 'kill') {
    void ops.run(containerOp(id, name, action, () => void load()));
  }
  // Filtered-out rows drop out of the selection, so a bulk action only reaches what is on screen.
  const sel = useSelection(
    rows,
    (r) => r.id,
    (r) => !r.self && r.access.control
  );
  const anyControl = rows.some((r) => r.access.control);
  const canDeleteSelected = sel.selectedItems.every((c) => c.access.remove);
  const selRunning = sel.selectedItems.filter((c) => isRunningStatus(c.displayStatus));
  const selStopped = sel.selectedItems.filter((c) => !isRunningStatus(c.displayStatus));

  /** " (2)" when an action applies to only some of the selected containers. */
  const partCount = (n: number) => (n > 0 && n < sel.selectedItems.length ? ` (${n})` : '');

  async function bulk(action: Exclude<BulkAction, 'delete'>) {
    const targets = action === 'start' ? selStopped : selRunning;
    if (targets.length === 0) return;
    setBulkBusy(action);
    // In parallel, each with its own progress in the status column and the operations tray.
    await Promise.all(targets.map((c) => ops.run(containerOp(c.id, c.name, action))));
    setBulkBusy(null);
    void load();
  }

  async function removeOne(c: Row) {
    if (await deleteContainer({ id: c.id, name: c.name, running: isRunningStatus(c.displayStatus) })) await load();
  }

  async function bulkDelete() {
    const targets = sel.selectedItems;
    if (targets.length === 0) return;
    const ok = await confirmDialog({
      title: `Delete ${plural(targets.length, 'container')}?`,
      message: (
        <BulkList
          intro={
            selRunning.length
              ? `${plural(selRunning.length, 'running container is', 'running containers are')} stopped first. Data in anonymous volumes and in the containers' own filesystem is lost; named volumes are kept. Containers of a stack come back with its next deploy.`
              : "Data in the containers' own filesystem is lost; named volumes are kept. Containers of a stack come back with its next deploy."
          }
          names={targets.map((c) => c.name)}
        />
      ),
      confirmLabel: `Delete ${plural(targets.length, 'container')}`
    });
    if (!ok) return;
    setBulkBusy('delete');
    await runBulk(targets, (c) => api.del(`/api/containers/${c.id}`), {
      label: (c) => c.name,
      done: (n) => `${plural(n, 'container')} deleted`,
      failed: (n) => `Could not delete ${plural(n, 'container')}`
    });
    setBulkBusy(null);
    sel.clear();
    await load();
  }

  const th = (label: string, key: keyof Row, className?: string) => (
    <SortableTh label={label} sortKey={key} sort={sort} onSort={handleSort} className={className} />
  );

  return (
    <div>
      <PageHeader
        title="Containers"
        action={
          <div className="flex w-full flex-col gap-1 sm:w-auto sm:items-end">
            <Input placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} className="w-full sm:w-56" />
            <UpdatesBar updates={updates} className="sm:justify-end" />
          </div>
        }
      />
      <Card>
        {!loaded ? (
          <Spinner label="Loading containers…" />
        ) : loadError && containers.length === 0 ? (
          <p className="text-sm text-rose-400">{loadError}</p>
        ) : sortedItems.length === 0 ? (
          <p className="text-sm text-slate-500">No containers.</p>
        ) : (
          <div className="overflow-x-auto">
            {anyControl && (
              <SelectionBar sel={sel} busy={!!bulkBusy}>
                <Button
                  variant="secondary"
                  className="text-xs"
                  loading={bulkBusy === 'start'}
                  disabled={!!bulkBusy || selStopped.length === 0}
                  title={selStopped.length ? undefined : 'None of the selected containers is stopped'}
                  onClick={() => void bulk('start')}
                >
                  Start
                  {partCount(selStopped.length)}
                </Button>
                <Button
                  variant="secondary"
                  className="text-xs"
                  loading={bulkBusy === 'stop'}
                  disabled={!!bulkBusy || selRunning.length === 0}
                  title={selRunning.length ? undefined : 'None of the selected containers is running'}
                  onClick={() => void bulk('stop')}
                >
                  Stop
                  {partCount(selRunning.length)}
                </Button>
                <Button
                  variant="secondary"
                  className="text-xs"
                  loading={bulkBusy === 'restart'}
                  disabled={!!bulkBusy || selRunning.length === 0}
                  title={selRunning.length ? undefined : 'None of the selected containers is running'}
                  onClick={() => void bulk('restart')}
                >
                  Restart
                  {partCount(selRunning.length)}
                </Button>
                {canDeleteSelected && (
                  <Button
                    variant="danger"
                    className="text-xs"
                    loading={bulkBusy === 'delete'}
                    disabled={!!bulkBusy}
                    onClick={() => void bulkDelete()}
                  >
                    Delete selected
                  </Button>
                )}
              </SelectionBar>
            )}
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  {anyControl && <SelectAllTh sel={sel} noun="containers" disabled={!!bulkBusy} />}
                  {th('Name', 'name')}
                  {th('Status', 'displayStatus')}
                  {th('CPU', 'cpuPct', 'hidden sm:table-cell')}
                  {th('Memory', 'memUsage', 'hidden sm:table-cell')}
                  {th('Image', 'image', 'hidden sm:table-cell')}
                  {th('Ports', 'ports', 'hidden sm:table-cell')}
                  <th className="pb-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sortedItems.map((c) => {
                  const running = isRunningStatus(c.displayStatus);
                  const op = ops.get(containerKey(c.id));
                  const busy = isActive(op);
                  return (
                    <tr key={c.id} className={`border-t border-slate-800 ${selectedRowClass(sel.isSelected(c.id))}`}>
                      {anyControl && (
                        <SelectTd
                          sel={sel}
                          id={c.id}
                          label={c.name}
                          reason={
                            c.self
                              ? 'Docker Web UI runs in this container'
                              : !c.access.control
                                ? 'You may only view this container'
                                : undefined
                          }
                          disabled={!!bulkBusy}
                        />
                      )}
                      <td className="py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link to={`/containers/${c.id}`} className="font-medium text-cyan-300 hover:underline">
                            {c.name}
                          </Link>
                          <UpdateBadge update={updates.forContainer(c.id)} />
                        </div>
                        <div className="hidden text-xs text-slate-600 sm:block">{short(c.id, 18)}</div>
                      </td>
                      <td className="py-2">
                        {op ? (
                          <OpInline op={op} className="max-w-[12rem]" />
                        ) : (
                          <Badge tone={containerStatusTone(c.state, c.health)}>{c.displayStatus}</Badge>
                        )}
                      </td>
                      <td className="hidden py-2 text-slate-400 sm:table-cell">
                        {c.cpuPct !== null ? fmtCpu(c.cpuPct) : '—'}
                      </td>
                      <td className="hidden py-2 text-slate-400 sm:table-cell">
                        {c.stats
                          ? `${fmtSize(c.stats.memUsage)} / ${fmtSize(c.stats.memLimit)} (${c.stats.memPct.toFixed(1)}%)`
                          : '—'}
                      </td>
                      <td className="hidden max-w-[220px] truncate py-2 text-slate-400 sm:table-cell">{c.image}</td>
                      <td className="hidden py-2 sm:table-cell">
                        <PortLinks ports={c.portList} />
                      </td>
                      <td className="py-2">
                        <div className="flex justify-end gap-1">
                          {c.access.control &&
                            (running ? (
                              <>
                                <MiniBtn
                                  label="Stop"
                                  tone="danger"
                                  busy={busy && op?.action === 'stop'}
                                  disabled={busy}
                                  onClick={() => act(c.id, c.name, 'stop')}
                                />
                                <MiniBtn
                                  label="Restart"
                                  busy={busy && op?.action === 'restart'}
                                  disabled={busy}
                                  onClick={() => act(c.id, c.name, 'restart')}
                                />
                                <MiniBtn
                                  label="Kill"
                                  tone="danger"
                                  busy={busy && op?.action === 'kill'}
                                  disabled={busy}
                                  onClick={() => act(c.id, c.name, 'kill')}
                                />
                              </>
                            ) : (
                              <>
                                <MiniBtn
                                  label="Start"
                                  tone="success"
                                  busy={busy && op?.action === 'start'}
                                  disabled={busy}
                                  onClick={() => act(c.id, c.name, 'start')}
                                />
                                {c.access.remove && (
                                  <MiniBtn
                                    label="Delete"
                                    tone="danger"
                                    disabled={busy || c.self}
                                    onClick={() => void removeOne(c)}
                                  />
                                )}
                              </>
                            ))}
                          <Link to={`/containers/${c.id}`} className={c.access.control ? 'hidden sm:block' : ''}>
                            <MiniBtn label="Logs" />
                          </Link>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
