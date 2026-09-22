import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, short, containerDisplayStatus, containerStatusTone, fmtSize } from '../api';
import { useAuth } from '../auth';
import { useEvents } from '../ws';
import { Badge, Button, Card, Input, PageHeader, SortSelect, stateTone, toast } from '../ui';
import { useSort } from '../hooks/useSort';

export default function Containers() {
  const { user } = useAuth();
  const [containers, setContainers] = useState<any[]>([]);
  const [stats, setStats] = useState<Record<string, any>>({});
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState('');
  const canManage = user?.role === 'admin' || user?.role === 'global_operator';
  const [live, setLive] = useState<Record<string, any>>({});

  const { sortedItems: sortedContainers, sortConfig, handleSort, getSortIndicator } = useSort(containers, { key: 'Created', direction: 'desc' });

  async function load() {
    try {
      const cs = await api.get<any[]>('/api/containers');
      setContainers(cs);
    } catch (e) {
      console.error('Failed to load containers:', e);
    }
  }

  async function loadStats() {
    try {
      const s = await api.get<Record<string, any>>('/api/containers/stats');
      setStats(s);
    } catch (e) {
      console.error('Failed to load container stats:', e);
    }
  }

  useEffect(() => {
    void load();
    void loadStats();
    const t = setInterval(() => {
      void load().catch((e) => console.error('Interval load failed:', e));
      void loadStats().catch((e) => console.error('Interval stats failed:', e));
    }, 5000);
    return () => clearInterval(t);
  }, []);

  useEvents((msg) => {
    if (!msg.data) return;
    if (msg.type === 'containers.upsert') setLive((p) => ({ ...p, [msg.data.id]: msg.data }));
    if (msg.type === 'containers.remove') setLive((p) => {
      const n = { ...p };
      delete n[msg.data.id];
      return n;
    });
  });

  async function act(id: string, action: string) {
    setBusy(`${id}:${action}`);
    try {
      await api.post(`/api/containers/${id}/${action}`);
      await load();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy('');
    }
  }

  const isBusy = (id: string, action: string) => busy === `${id}:${action}`;

  const filtered = useMemo(() => {
    const term = q.toLowerCase();
    return sortedContainers.filter((c) => (c.Names?.[0] ?? '').toLowerCase().includes(term) || (c.Image ?? '').toLowerCase().includes(term));
  }, [sortedContainers, q]);

  const allMerged = filtered.map((c) => {
    const id = c.Id?.slice(0, 12);
    const lv = id ? live[id] : null;
    const state = lv?.state ?? c.State;
    const health = lv?.health ?? c.Health?.Status ?? null;
    const displayStatus = containerDisplayStatus(state, health);
    const containerStats = id ? stats[c.Id] : null;
    return { ...c, _state: state, _health: health, displayStatus, stats: containerStats };
  });

  return (
    <div>
      <PageHeader title="Containers" action={<Input placeholder="Filter…" value={q} onChange={(e: any) => setQ(e.target.value)} className="w-56" />} />
      <Card>
        {allMerged.length === 0 ? (
          <p className="text-sm text-slate-500">No containers.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('Names')}>
                      <span>Name</span>
                      <SortSelect key="Names" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('State')}>
                      <span>Status</span>
                      <SortSelect key="State" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('stats.cpuPct')}>
                      <span>CPU %</span>
                      <SortSelect key="stats.cpuPct" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('stats.memUsage')}>
                      <span>Memory</span>
                      <SortSelect key="stats.memUsage" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('Image')}>
                      <span>Image</span>
                      <SortSelect key="Image" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('Ports')}>
                      <span>Ports</span>
                      <SortSelect key="Ports" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {allMerged.map((c) => {
                  const name = c.Names[0]?.replace(/^\//, '') ?? short(c.Id ?? '');
                  const st = c.stats;
                  return (
                    <tr key={c.Id} className="border-t border-slate-800">
                      <td className="py-2">
                        <Link to={`/containers/${c.Id ?? ''}`} className="font-medium text-cyan-300 hover:underline">
                          {name}
                        </Link>
                        <div className="text-xs text-slate-600">{short(c.Id, 18)}</div>
                      </td>
                      <td className="py-2">
                        <Badge tone={containerStatusTone(c._state, c._health)}>{c.displayStatus}</Badge>
                      </td>
                      <td className="py-2 text-slate-400">{st?.cpuPct !== undefined ? `${st.cpuPct.toFixed(2)}%` : '—'}</td>
                      <td className="py-2 text-slate-400">{st ? `${fmtSize(st.memUsage)} / ${fmtSize(st.memLimit)} (${st.memPct.toFixed(1)}%)` : '—'}</td>
                      <td className="max-w-[220px] truncate py-2 text-slate-400">{c.Image}</td>
                      <td className="py-2 text-xs text-slate-500">{c.Ports?.map((p: any) => p.PublicPort ? `${p.PublicPort}→${p.PrivatePort}/${p.Type}` : `${p.PrivatePort}/${p.Type}`).join(', ') || '—'}</td>
                      <td className="py-2">
                        <div className="flex justify-end gap-1">
                          {canManage && (
                            <>
                              {c.displayStatus === 'running' || c.displayStatus === 'healthy' || c.displayStatus === 'unhealthy' ? (
                                <>
                                  <MiniBtn label="Stop" tone="danger" busy={busy === `${c.Id ?? ''}:stop`} onClick={() => void act(c.Id ?? '', 'stop')} />
                                  <MiniBtn label="Restart" busy={busy === `${c.Id ?? ''}:restart`} onClick={() => void act(c.Id ?? '', 'restart')} />
                                </>
                              ) : (
                                <MiniBtn label="Start" tone="success" busy={busy === `${c.Id ?? ''}:start`} onClick={() => void act(c.Id ?? '', 'start')} />
                              )}
                              {(c.displayStatus === 'running' || c.displayStatus === 'healthy' || c.displayStatus === 'unhealthy') && <MiniBtn label="Kill" tone="danger" busy={busy === `${c.Id ?? ''}:kill`} onClick={() => void act(c.Id ?? '', 'kill')} />}
                            </>
                          )}
                          <Link to={`/containers/${c.Id ?? ''}`}><MiniBtn label="Logs" /></Link>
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

export function MiniBtn({ label, onClick, tone = 'secondary', busy = false }: any) {
  const tones: Record<string, string> = {
    secondary: 'text-slate-300 hover:bg-slate-800 active:bg-slate-700',
    danger: 'text-rose-400 hover:bg-rose-500/10 active:bg-rose-500/20',
    success: 'text-emerald-400 hover:bg-emerald-500/10 active:bg-emerald-500/20'
  };
  return (
    <button disabled={busy} onClick={onClick} className={`rounded px-2 py-1 text-xs font-medium transition-all duration-150 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-slate-950 ${tones[tone]} ${tone === 'danger' ? 'focus:ring-rose-500' : tone === 'success' ? 'focus:ring-emerald-500' : 'focus:ring-slate-500'}`}>
      {busy ? (
        <span className="flex items-center gap-1">
          <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" fill="none" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>
        </span>
      ) : label}
    </button>
  );
}