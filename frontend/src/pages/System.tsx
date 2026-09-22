import { useEffect, useState } from 'react';
import { api, fmtSize, timeAgo } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, PageHeader, Spinner, Progress, Input } from '../ui';
import { Link } from 'react-router-dom';

export default function System() {
  const { user } = useAuth();
  const [usage, setUsage] = useState<any>(null);
  const [containers, setContainers] = useState<any[]>([]);
  const [stats, setStats] = useState<Record<string, any>>({});
  const [filter, setFilter] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const canManage = user?.role === 'admin' || user?.role === 'global_operator';

  async function load() {
    try {
      const [u, cs, s] = await Promise.all([
        api.get<any>('/api/system/usage'),
        api.get<any[]>('/api/containers'),
        api.get<Record<string, any>>('/api/containers/stats')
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
    const t = setInterval(() => void load().catch(() => {}), 5000);
    return () => clearInterval(t);
  }, []);

  const handleRefresh = () => {
    void load();
  };

  if (!usage) return <Spinner label="Loading system usage…" />;

  const memTotal = usage.info?.memTotal || 0;
  const memUsed = containers
    .filter((c) => c.State === 'running')
    .reduce((sum, c) => sum + (stats[c.Id]?.memUsage || 0), 0);
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;

  const cpuCores = usage.info?.nCPU || 0;
  const cpuTotalPct = containers
    .filter((c) => c.State === 'running')
    .reduce((sum, c) => sum + (stats[c.Id]?.cpuPct || 0), 0);

  const filteredContainers = containers.filter((c) =>
    c.Names?.[0]?.toLowerCase().includes(filter.toLowerCase()) ||
    c.Image?.toLowerCase().includes(filter.toLowerCase()) ||
    c.Id?.toLowerCase().includes(filter.toLowerCase())
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title="System"
        desc="Host resources and container utilization"
        action={
          <div className="flex items-center gap-2">
            <Input
              placeholder="Filter containers…"
              value={filter}
              onChange={(e: any) => setFilter(e.target.value)}
              className="w-56"
            />
            <Button variant="secondary" onClick={handleRefresh} className="whitespace-nowrap">
              Refresh
            </Button>
          </div>
        }
      />

      {lastUpdated && (
        <div className="text-xs text-slate-500 text-right mb-4">
          Last updated: {timeAgo(lastUpdated.toISOString())}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="CPU">
          <div className="space-y-3">
            <div>
              <div className="flex justify-between text-sm mb-1">
                <span>Usage</span>
                <span className="font-mono">{cpuTotalPct.toFixed(1)}% / {cpuCores} cores</span>
              </div>
              <Progress value={Math.min(cpuTotalPct / cpuCores * 100, 100)} max={100} className="h-2" />
            </div>
            <div className="text-xs text-slate-500 grid grid-cols-2 gap-2">
              <div>Cores: <span className="text-slate-300">{cpuCores}</span></div>
              <div>Containers running: <span className="text-slate-300">{containers.filter(c => c.State === 'running').length}</span></div>
            </div>
          </div>
        </Card>

        <Card title="Memory">
          <div className="space-y-3">
            <div>
              <div className="flex justify-between text-sm mb-1">
                <span>Usage</span>
                <span className="font-mono">{fmtSize(memUsed)} / {fmtSize(memTotal)} ({memPct.toFixed(1)}%)</span>
              </div>
              <Progress value={memPct} max={100} className="h-2" />
            </div>
            <div className="text-xs text-slate-500 grid grid-cols-2 gap-2">
              <div>Total: <span className="text-slate-300">{fmtSize(memTotal)}</span></div>
              <div>Used: <span className="text-slate-300">{fmtSize(memUsed)}</span></div>
            </div>
          </div>
        </Card>

        <Card title="Disk (Docker)">
          <div className="space-y-3">
            <div>
              <div className="flex justify-between text-sm mb-1">
                <span>Images</span>
                <span className="font-mono">{fmtSize(usage.LayersSize || 0)}</span>
              </div>
              <Progress value={usage.LayersSize && usage.ImagesSize ? (usage.LayersSize / (usage.LayersSize + usage.ImagesSize)) * 100 : 0} max={100} className="h-2" />
            </div>
            <div className="text-xs text-slate-500 grid grid-cols-3 gap-2">
              <div>Images: <span className="text-slate-300">{fmtSize(usage.ImagesSize || 0)}</span></div>
              <div>Containers: <span className="text-slate-300">{fmtSize(usage.ContainersSize || 0)}</span></div>
              <div>Volumes: <span className="text-slate-300">{fmtSize(usage.VolumesSize || 0)}</span></div>
            </div>
          </div>
        </Card>
      </div>

      <Card title="Container Resource Usage">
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
              {filteredContainers
                .filter((c) => c.State === 'running')
                .map((c) => {
                  const st = stats[c.Id];
                  const name = c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);
                  return (
                    <tr key={c.Id} className="border-t border-slate-800">
                      <td className="py-2 font-medium text-slate-200">{name}</td>
                      <td className="py-2"><Badge tone="green">{c.State}</Badge></td>
                      <td className="py-2 text-slate-400 font-mono">{st?.cpuPct?.toFixed(2) ?? '—'}%</td>
                      <td className="py-2 text-slate-400">{st ? `${fmtSize(st.memUsage)} / ${fmtSize(st.memLimit)}` : '—'}</td>
                      <td className="py-2 text-slate-400">{st?.memPct?.toFixed(1) ?? '—'}%</td>
                      <td className="py-2 text-slate-400 text-xs">{st ? `${fmtSize(st.netIn)} / ${fmtSize(st.netOut)}` : '—'}</td>
                      <td className="py-2 text-slate-400 text-xs">{st ? `${fmtSize(st.blkRead)} / ${fmtSize(st.blkWrite)}` : '—'}</td>
                      {canManage && (
                        <td className="py-2">
                          <Link to={`/containers/${c.Id}`} className="text-cyan-300 hover:underline text-xs">
                            View logs
                          </Link>
                        </td>
                      )}
                    </tr>
                  );
                })}
              {filteredContainers.filter((c) => c.State !== 'running').length > 0 && (
                <tr className="border-t border-slate-800">
                  <td colSpan={canManage ? 8 : 7} className="py-2 text-slate-500 text-center">
                    {filteredContainers.filter((c) => c.State !== 'running').length} stopped containers hidden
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