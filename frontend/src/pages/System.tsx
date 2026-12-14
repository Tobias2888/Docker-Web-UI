import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, containerName, fmtSize } from '../api';
import { usePermissions } from '../auth';
import { Card, NotAdmin, PageHeader, SortableTh, Spinner, Input } from '../ui';
import { useSort } from '../hooks/useSort';
import { BuildCacheModal } from '../buildCache';
import { averageCpu, ContainerSparkCells, HostUsageCard, TopContainers, useStatsHistory } from '../usage';
import type { ContainerSummary, SystemUsage } from '../types';

interface Row {
  id: string;
  name: string;
  /** What the columns sort by; null while there is no reading. */
  cpu: number | null;
  mem: number | null;
  memPct: number | null;
  /** Both directions together. */
  net: number | null;
  block: number | null;
}

/** Sorted from the top first: one looks for what uses the most. */
const USAGE_COLUMNS = ['cpu', 'mem', 'memPct', 'net', 'block'] as const;

export default function System() {
  const { canManage, canViewHost } = usePermissions();
  const [usage, setUsage] = useState<SystemUsage | null>(null);
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  // Polled on its own every two seconds; the server already has the last two minutes.
  const snapshots = useStatsHistory(canViewHost);
  const [filter, setFilter] = useState('');
  const [cacheOpen, setCacheOpen] = useState(false);

  async function load() {
    if (!canViewHost) return;
    try {
      const [u, cs] = await Promise.all([
        api.get<SystemUsage>('/api/system/usage'),
        api.get<ContainerSummary[]>('/api/containers')
      ]);
      setUsage(u);
      setContainers(cs);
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

  const stats = useMemo(() => snapshots[snapshots.length - 1]?.stats ?? {}, [snapshots]);
  const term = filter.toLowerCase();
  const matching = containers.filter((c) =>
    [containerName(c), c.Image, c.Id].some((v) => v.toLowerCase().includes(term))
  );
  const running = matching.filter((c) => c.State === 'running');
  const stoppedCount = matching.length - running.length;
  const { sortedItems, sort, handleSort } = useSort<Row>(
    running.map((c) => {
      const st = stats[c.Id];
      return {
        id: c.Id,
        name: containerName(c),
        cpu: st ? averageCpu(snapshots, c.Id) : null,
        mem: st?.memUsage ?? null,
        memPct: st?.memPct ?? null,
        net: st ? st.netIn + st.netOut : null,
        block: st ? st.blkRead + st.blkWrite : null
      };
    }),
    undefined,
    USAGE_COLUMNS
  );
  const th = (label: string, key: keyof Row) => (
    <SortableTh label={label} sortKey={key} sort={sort} onSort={handleSort} />
  );

  if (!canViewHost) return <NotAdmin />;
  if (!usage) return <Spinner label="Loading system usage…" />;

  return (
    <div className="space-y-4">
      <PageHeader title="System" desc="Host resources and container utilization" />

      <HostUsageCard snapshots={snapshots} cpuCores={usage.info.nCPU} memTotal={usage.info.memTotal} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <TopContainers
          containers={containers
            .filter((c) => c.State === 'running')
            .map((c) => ({ id: c.Id, name: containerName(c) }))}
          snapshots={snapshots}
        />
        <DiskCard disk={usage.disk} onBuildCache={() => setCacheOpen(true)} />
      </div>

      <Card
        title="Container resource usage"
        action={
          <Input
            placeholder="Filter containers…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="w-full sm:w-56"
          />
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                {th('Container', 'name')}
                {th('CPU', 'cpu')}
                {th('Memory', 'mem')}
                {th('Memory limit', 'memPct')}
                {th('Net I/O', 'net')}
                {th('Block I/O', 'block')}
                {canManage && <th className="pb-2">Logs</th>}
              </tr>
            </thead>
            <tbody>
              {sortedItems.map((c) => {
                const st = stats[c.id];
                return (
                  <tr key={c.id} className="border-t border-slate-800">
                    <td className="min-w-40 break-words py-2 font-medium text-slate-200">{c.name}</td>
                    <ContainerSparkCells id={c.id} snapshots={snapshots} />
                    <td className="whitespace-nowrap py-2 text-xs text-slate-400">
                      {st ? `${st.memPct.toFixed(1)}% of ${fmtSize(st.memLimit)}` : '—'}
                    </td>
                    <td className="whitespace-nowrap py-2 text-xs text-slate-400">
                      {st ? `${fmtSize(st.netIn)} / ${fmtSize(st.netOut)}` : '—'}
                    </td>
                    <td className="whitespace-nowrap py-2 text-xs text-slate-400">
                      {st ? `${fmtSize(st.blkRead)} / ${fmtSize(st.blkWrite)}` : '—'}
                    </td>
                    {canManage && (
                      <td className="py-2">
                        <Link
                          to={`/containers/${c.id}`}
                          className="whitespace-nowrap text-xs text-cyan-300 hover:underline"
                        >
                          View logs
                        </Link>
                      </td>
                    )}
                  </tr>
                );
              })}
              {stoppedCount > 0 && (
                <tr className="border-t border-slate-800">
                  <td colSpan={canManage ? 7 : 6} className="py-2 text-center text-slate-500">
                    {stoppedCount} stopped containers hidden
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      <BuildCacheModal
        open={cacheOpen}
        canManage={canManage}
        onClose={() => setCacheOpen(false)}
        onChanged={() => void load()}
      />
    </div>
  );
}

/** What Docker's disk space goes to. The colours stay with their part, and are told apart by colour-blind readers. */
const DISK_PARTS = [
  { key: 'images', label: 'Images', tone: 'bg-[#0891b2]', to: '/images' },
  { key: 'volumes', label: 'Volumes', tone: 'bg-[#d97706]', to: '/volumes' },
  { key: 'buildCache', label: 'Build cache', tone: 'bg-[#8b5cf6]', to: null },
  { key: 'containers', label: 'Containers', tone: 'bg-[#059669]', to: '/containers' }
] as const;

function DiskCard({ disk, onBuildCache }: { disk: SystemUsage['disk']; onBuildCache: () => void }) {
  const total = DISK_PARTS.reduce((sum, p) => sum + disk[p.key], 0);
  const share = (bytes: number) => (total > 0 ? (bytes / total) * 100 : 0);
  return (
    <Card title="Disk used by Docker">
      <div className="font-mono text-2xl font-semibold text-slate-100">{fmtSize(total)}</div>
      <div className="mt-3 flex h-4 gap-0.5 overflow-hidden rounded" aria-hidden>
        {DISK_PARTS.filter((p) => disk[p.key] > 0).map((p) => (
          <div
            key={p.key}
            className={`min-w-0.5 ${p.tone}`}
            style={{ flex: `${share(disk[p.key])} 0 0%` }}
            title={`${p.label}: ${fmtSize(disk[p.key])} (${share(disk[p.key]).toFixed(1)}%)`}
          />
        ))}
      </div>
      <ul className="mt-4 space-y-2 text-sm">
        {DISK_PARTS.map((p) => (
          <li key={p.key} className="flex items-center gap-2">
            <span className={`h-2.5 w-2.5 shrink-0 rounded-sm ${p.tone}`} />
            {p.to ? (
              <Link to={p.to} className="text-slate-200 hover:underline">
                {p.label}
              </Link>
            ) : (
              <button
                type="button"
                onClick={onBuildCache}
                title="View or clear the build cache"
                className="text-slate-200 hover:underline"
              >
                {p.label}
              </button>
            )}
            <span className="ml-auto font-mono text-xs text-slate-300">{fmtSize(disk[p.key])}</span>
            <span className="w-12 text-right font-mono text-xs text-slate-500">{share(disk[p.key]).toFixed(1)}%</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
