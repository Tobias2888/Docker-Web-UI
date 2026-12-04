import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  containerDisplayStatus,
  containerName,
  containerStatusTone,
  fmtSize,
  isRunningStatus,
  short,
  errorMessage
} from '../api';
import { usePermissions } from '../auth';
import { containerKey, containerOp, isActive, OpInline, useOps, useRefreshWhileRunning } from '../ops';
import { useEvents } from '../ws';
import { Badge, Card, Input, MiniBtn, PageHeader, SortableTh, Spinner } from '../ui';
import { useSort } from '../hooks/useSort';
import { PortLinks, portsText, toPortMappings } from '../ports';
import type { ContainerStats, ContainerSummary, LiveContainer, PortMapping, StatsMap } from '../types';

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
}

export default function Containers() {
  const { canManage } = usePermissions();
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  // Until the first answer, an empty list means "loading", not "none".
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [stats, setStats] = useState<StatsMap>({});
  const [live, setLive] = useState<Record<string, LiveContainer>>({});
  const [q, setQ] = useState('');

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
          cpuPct: st?.cpuPct ?? null,
          memUsage: st?.memUsage ?? null,
          ports: portsText(toPortMappings(c.Ports)),
          portList: toPortMappings(c.Ports),
          created: c.Created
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
  const th = (label: string, key: keyof Row) => (
    <SortableTh label={label} sortKey={key} sort={sort} onSort={handleSort} />
  );

  return (
    <div>
      <PageHeader
        title="Containers"
        action={<Input placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} className="w-56" />}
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
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  {th('Name', 'name')}
                  {th('Status', 'displayStatus')}
                  {th('CPU %', 'cpuPct')}
                  {th('Memory', 'memUsage')}
                  {th('Image', 'image')}
                  {th('Ports', 'ports')}
                  <th className="pb-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sortedItems.map((c) => {
                  const running = isRunningStatus(c.displayStatus);
                  const op = ops.get(containerKey(c.id));
                  const busy = isActive(op);
                  return (
                    <tr key={c.id} className="border-t border-slate-800">
                      <td className="py-2">
                        <Link to={`/containers/${c.id}`} className="font-medium text-cyan-300 hover:underline">
                          {c.name}
                        </Link>
                        <div className="text-xs text-slate-600">{short(c.id, 18)}</div>
                      </td>
                      <td className="py-2">
                        {op ? (
                          <OpInline op={op} className="max-w-[12rem]" />
                        ) : (
                          <Badge tone={containerStatusTone(c.state, c.health)}>{c.displayStatus}</Badge>
                        )}
                      </td>
                      <td className="py-2 text-slate-400">{c.stats ? `${c.stats.cpuPct.toFixed(2)}%` : '—'}</td>
                      <td className="py-2 text-slate-400">
                        {c.stats
                          ? `${fmtSize(c.stats.memUsage)} / ${fmtSize(c.stats.memLimit)} (${c.stats.memPct.toFixed(1)}%)`
                          : '—'}
                      </td>
                      <td className="max-w-[220px] truncate py-2 text-slate-400">{c.image}</td>
                      <td className="py-2">
                        <PortLinks ports={c.portList} />
                      </td>
                      <td className="py-2">
                        <div className="flex justify-end gap-1">
                          {canManage &&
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
                              <MiniBtn
                                label="Start"
                                tone="success"
                                busy={busy && op?.action === 'start'}
                                disabled={busy}
                                onClick={() => act(c.id, c.name, 'start')}
                              />
                            ))}
                          <Link to={`/containers/${c.id}`}>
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
