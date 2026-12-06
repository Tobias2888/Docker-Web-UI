import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, containerName, fmtSize, hostUsage, timeAgo } from '../api';
import { usePermissions } from '../auth';
import { Badge, Button, Card, NotAdmin, PageHeader, Spinner, Progress, Input } from '../ui';
import type { ContainerSummary, StatsMap, SystemUsage } from '../types';

export default function System() {
  const { canManage, canViewHost } = usePermissions();
  const [usage, setUsage] = useState<SystemUsage | null>(null);
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  const [stats, setStats] = useState<StatsMap>({});
  const [filter, setFilter] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  async function load() {
    if (!canViewHost) return;
    try {
      const [u, cs, s] = await Promise.all([
        api.get<SystemUsage>('/api/system/usage'),
        api.get<ContainerSummary[]>('/api/containers'),
        api.get<StatsMap>('/api/containers/stats')
      ]);
      setUsage(u);
      setContainers(cs);
      setStats(s);
      setLastUpdated(new Date());
    } catch (e) {
      console.error('Failed to load system usage:', e);
    }
  }

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canViewHost]);

  if (!canViewHost) return <NotAdmin />;
  if (!usage) return <Spinner label="Loading system usage…" />;

  const host = hostUsage(containers, stats, usage.info);
  const { disk } = usage;
  const diskTotal = disk.images + disk.containers + disk.volumes + disk.buildCache;
  const term = filter.toLowerCase();
  const matching = containers.filter((c) =>
    [containerName(c), c.Image, c.Id].some((v) => v.toLowerCase().includes(term))
  );
  const running = matching.filter((c) => c.State === 'running');
  const stoppedCount = matching.length - running.length;

  return (
    <div className="space-y-4">
      <PageHeader
        title="System"
        desc="Host resources and container utilization"
        action={
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <Input
              placeholder="Filter containers…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="w-full sm:w-56"
            />
            <Button variant="secondary" onClick={() => void load()} className="whitespace-nowrap">
              Refresh
            </Button>
          </div>
        }
      />

      {lastUpdated && (
        <div className="mb-4 text-right text-xs text-slate-500">Last updated: {timeAgo(lastUpdated.toISOString())}</div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card title="CPU">
          <div className="space-y-3">
            <Meter
              label="Usage"
              value={`${host.cpuHostPct.toFixed(1)}% of ${host.cpuCores} cores`}
              pct={host.cpuHostPct}
            />
            <div className="grid grid-cols-2 gap-2 text-xs text-slate-500">
              <div>
                Cores: <span className="text-slate-300">{host.cpuCores}</span>
              </div>
              <div>
                Containers running:{' '}
                <span className="text-slate-300">{containers.filter((c) => c.State === 'running').length}</span>
              </div>
            </div>
          </div>
        </Card>

        <Card title="Memory">
          <div className="space-y-3">
            <Meter
              label="Usage"
              value={`${fmtSize(host.memUsed)} / ${fmtSize(host.memTotal)} (${host.memPct.toFixed(1)}%)`}
              pct={host.memPct}
            />
            <div className="grid grid-cols-2 gap-2 text-xs text-slate-500">
              <div>
                Total: <span className="text-slate-300">{fmtSize(host.memTotal)}</span>
              </div>
              <div>
                Used: <span className="text-slate-300">{fmtSize(host.memUsed)}</span>
              </div>
            </div>
          </div>
        </Card>

        <Card title="Disk (Docker)">
          <div className="space-y-3">
            <Meter
              label="Images"
              value={fmtSize(disk.images)}
              pct={diskTotal > 0 ? (disk.images / diskTotal) * 100 : 0}
            />
            <div className="grid grid-cols-3 gap-2 text-xs text-slate-500">
              <div>
                Containers: <span className="text-slate-300">{fmtSize(disk.containers)}</span>
              </div>
              <div>
                Volumes: <span className="text-slate-300">{fmtSize(disk.volumes)}</span>
              </div>
              <div>
                Build cache: <span className="text-slate-300">{fmtSize(disk.buildCache)}</span>
              </div>
            </div>
          </div>
        </Card>
      </div>

      <Card title="Container resource usage">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">Container</th>
                <th className="pb-2">Status</th>
                <th className="pb-2">CPU %</th>
                <th className="pb-2">Memory</th>
                <th className="pb-2">Memory %</th>
                <th className="pb-2">Net I/O</th>
                <th className="pb-2">Block I/O</th>
                {canManage && <th className="pb-2">Logs</th>}
              </tr>
            </thead>
            <tbody>
              {running.map((c) => {
                const st = stats[c.Id];
                return (
                  <tr key={c.Id} className="border-t border-slate-800">
                    <td className="py-2 font-medium text-slate-200">{containerName(c)}</td>
                    <td className="py-2">
                      <Badge tone="green">{c.State}</Badge>
                    </td>
                    <td className="py-2 font-mono text-slate-400">{st ? `${st.cpuPct.toFixed(2)}%` : '—'}</td>
                    <td className="py-2 text-slate-400">
                      {st ? `${fmtSize(st.memUsage)} / ${fmtSize(st.memLimit)}` : '—'}
                    </td>
                    <td className="py-2 text-slate-400">{st ? `${st.memPct.toFixed(1)}%` : '—'}</td>
                    <td className="py-2 text-xs text-slate-400">
                      {st ? `${fmtSize(st.netIn)} / ${fmtSize(st.netOut)}` : '—'}
                    </td>
                    <td className="py-2 text-xs text-slate-400">
                      {st ? `${fmtSize(st.blkRead)} / ${fmtSize(st.blkWrite)}` : '—'}
                    </td>
                    {canManage && (
                      <td className="py-2">
                        <Link to={`/containers/${c.Id}`} className="text-xs text-cyan-300 hover:underline">
                          View logs
                        </Link>
                      </td>
                    )}
                  </tr>
                );
              })}
              {stoppedCount > 0 && (
                <tr className="border-t border-slate-800">
                  <td colSpan={canManage ? 8 : 7} className="py-2 text-center text-slate-500">
                    {stoppedCount} stopped containers hidden
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function Meter({ label, value, pct }: { label: string; value: string; pct: number }) {
  return (
    <div>
      <div className="mb-1 flex justify-between text-sm">
        <span>{label}</span>
        <span className="font-mono">{value}</span>
      </div>
      <Progress value={pct} className="h-2" />
    </div>
  );
}
