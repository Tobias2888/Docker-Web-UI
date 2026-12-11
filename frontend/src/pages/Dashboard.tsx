import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, containerName, fmtSize, hostUsage, timeAgo } from '../api';
import { usePermissions } from '../auth';
import { useEvents } from '../ws';
import { useStatsHistory } from '../usage';
import { Badge, Button, Card, JobStatusPill, PageHeader, RunningBadge, Spinner, Progress } from '../ui';
import type {
  ContainerStats,
  ContainerSummary,
  LiveContainer,
  StackSummary,
  StatsMap,
  StatusResponse,
  SystemUsage
} from '../types';

export default function Dashboard() {
  const { canViewHost } = usePermissions();
  // Container stats are polled on their own, every few seconds, so the usage figures stay live.
  const snapshots = useStatsHistory();
  const stats: StatsMap = snapshots[snapshots.length - 1]?.stats ?? {};
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [sysUsage, setSysUsage] = useState<SystemUsage | null>(null);
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  const [live, setLive] = useState<Record<string, LiveContainer>>({});

  async function load() {
    // Each panel loads on its own: one failing request must not leave the whole page on its spinner.
    const settle = <T,>(p: Promise<T>, apply: (v: T) => void, what: string) =>
      p.then(apply).catch((e: unknown) => console.error(`Failed to load ${what}:`, e));
    await Promise.all([
      settle(api.get<StatusResponse>('/api/status'), setStatus, 'Docker status'),
      settle(api.get<{ stacks: StackSummary[] }>('/api/stacks'), (r) => setStacks(r.stacks), 'stacks'),
      settle(api.get<ContainerSummary[]>('/api/containers'), setContainers, 'containers'),
      // Disk usage of the whole host: global roles only.
      canViewHost ? settle(api.get<SystemUsage>('/api/system/usage'), setSysUsage, 'system usage') : undefined
    ]);
  }

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canViewHost]);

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

  /** Polled containers with their state overridden by live events (keyed by short id). */
  const merged = useMemo(
    () => containers.map((c) => ({ ...c, State: live[c.Id.slice(0, 12)]?.state ?? c.State })),
    [containers, live]
  );
  const runningNow = merged.filter((c) => c.State === 'running').length;
  const usage = hostUsage(merged, stats, sysUsage?.info ?? status?.info);

  return (
    <div>
      <PageHeader title="Dashboard" desc="Overview of your Docker host" />
      {!status ? (
        <Spinner label="Loading Docker status…" />
      ) : (
        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-6">
          <Stat label="Docker engine" value={status.info.version.split('+')[0]} sub={status.info.os} />
          <Stat label="Containers" value={String(status.counts.total)} sub={`${runningNow} running`} />
          <Stat label="Images" value={String(status.counts.images)} sub="local images" />
          <Stat label="Stacks" value={String(stacks.length)} sub="deployed configs" />
          <Stat label="CPU" value={`${usage.cpuCores} cores`} sub={`~${usage.cpuHostPct.toFixed(1)}% used`} />
          <Stat
            label="Memory"
            value={fmtSize(usage.memUsed)}
            sub={`/${fmtSize(usage.memTotal)} (${usage.memPct.toFixed(1)}%)`}
          />
        </div>
      )}

      {status && (
        <div className="mb-6 grid grid-cols-1 gap-3 lg:grid-cols-2">
          <Card title="CPU usage">
            <Progress value={usage.cpuHostPct} className="h-3" />
            <div className="mt-2 text-xs text-slate-500">
              {usage.cpuHostPct.toFixed(1)}% of {usage.cpuCores} cores
            </div>
          </Card>
          <Card title="Memory usage">
            <Progress value={usage.memPct} className="h-3" />
            <div className="mt-2 text-xs text-slate-500">
              Host memory: {fmtSize(usage.memUsed)} / {fmtSize(usage.memTotal)} ({usage.memPct.toFixed(1)}%)
            </div>
          </Card>
        </div>
      )}

      {status && (
        <StackUsage
          containers={merged}
          stats={stats}
          stacks={stacks}
          canViewHost={canViewHost}
          cpuCores={usage.cpuCores}
          memTotal={usage.memTotal}
        />
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card title="Stacks">
          {stacks.length === 0 ? (
            <p className="text-sm text-slate-500">
              No stacks yet.{' '}
              <Link className="text-cyan-400" to="/stacks">
                Create one →
              </Link>
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <tbody>
                  {stacks.map((s) => (
                    <tr key={s.name} className="border-b border-slate-800 last:border-0">
                      <td className="w-full max-w-0 py-2 pr-3">
                        <Link
                          to={`/stacks/${s.name}`}
                          className="block truncate font-medium text-cyan-300 hover:underline"
                        >
                          {s.name}
                        </Link>
                        <div
                          className="flex flex-wrap items-center gap-1 text-xs text-slate-600"
                          title={s.last_deploy_error ?? undefined}
                        >
                          last deploy
                          {s.last_deploy_status ? <JobStatusPill status={s.last_deploy_status} /> : null}
                          {timeAgo(s.last_deployed_at)}
                        </div>
                      </td>
                      <td className="whitespace-nowrap py-2 text-right">
                        <RunningBadge running={s.running} total={s.containers} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card
          title={`Containers (${merged.length})`}
          action={
            <Link to="/containers">
              <Button variant="ghost" className="text-xs">
                Manage
              </Button>
            </Link>
          }
        >
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <tbody>
                {merged.slice(0, 8).map((c) => (
                  <tr key={c.Id} className="border-b border-slate-800 last:border-0">
                    <td className="w-full max-w-0 py-1.5 pr-3">
                      <Link to={`/containers/${c.Id}`} className="block truncate text-cyan-300 hover:underline">
                        {containerName(c)}
                      </Link>
                    </td>
                    <td className="hidden max-w-[16rem] truncate py-1.5 text-xs text-slate-500 sm:table-cell">
                      {c.Image}
                    </td>
                    <td className="whitespace-nowrap py-1.5 text-right">
                      <Badge tone={c.State === 'running' ? 'green' : 'rose'}>{c.State}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 sm:p-4">
      <div className="truncate text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 truncate text-xl font-bold text-slate-50 sm:text-2xl" title={value}>
        {value}
      </div>
      {sub && (
        <div className="truncate text-xs text-slate-500" title={sub}>
          {sub}
        </div>
      )}
    </div>
  );
}

const PROJECT_LABEL = 'com.docker.compose.project';

/**
 * CPU and memory per stack: the containers grouped by their compose project, with each group's share of the host.
 * Containers outside any stack are summed up in one row at the end.
 */
function StackUsage({
  containers,
  stats,
  stacks,
  canViewHost,
  cpuCores,
  memTotal
}: {
  containers: ContainerSummary[];
  stats: StatsMap;
  stacks: StackSummary[];
  canViewHost: boolean;
  cpuCores: number;
  memTotal: number;
}) {
  const groups = new Map<string | null, ContainerSummary[]>();
  for (const c of containers) {
    const project = c.Labels?.[PROJECT_LABEL] ?? null;
    groups.set(project, [...(groups.get(project) ?? []), c]);
  }
  const managed = new Set(stacks.map((s) => s.name));
  const rows = [...groups.entries()]
    .map(([project, members]) => {
      const running = members.filter((c) => c.State === 'running');
      const live = running.map((c) => stats[c.Id]).filter((st): st is ContainerStats => !!st);
      return {
        project,
        total: members.length,
        running: running.length,
        cpu: live.reduce((sum, st) => sum + st.cpuPct, 0),
        mem: live.reduce((sum, st) => sum + st.memUsage, 0),
        link:
          project === null
            ? '/containers'
            : managed.has(project)
              ? `/stacks/${encodeURIComponent(project)}`
              : canViewHost
                ? `/stacks/external/${encodeURIComponent(project)}`
                : null
      };
    })
    // Stacks by name, then the containers outside any stack.
    .sort((a, b) => (a.project === null ? 1 : b.project === null ? -1 : a.project.localeCompare(b.project)));
  // Stopped stacks use nothing: name them in one line under the list instead of a row each.
  const active = rows.filter((r) => r.running > 0);
  const stopped = rows.filter((r) => r.running === 0);
  if (rows.length === 0) return null;
  const hasStats = Object.keys(stats).length > 0;

  return (
    <Card
      title="Usage by stack"
      className="mb-6"
      action={<span className="text-xs text-slate-500">share of the host · every 5 s</span>}
    >
      <div className="grid grid-cols-2 gap-x-4 pb-1 text-xs uppercase tracking-wide text-slate-500 sm:grid-cols-[minmax(0,1.2fr)_1fr_1fr]">
        <span className="hidden sm:block">Stack</span>
        <span>CPU</span>
        <span>Memory</span>
      </div>
      {active.length === 0 && <p className="text-sm text-slate-500">No stack is running.</p>}
      {active.map((r) => {
        const name = r.project ?? 'Containers outside a stack';
        return (
          <div
            key={r.project ?? ''}
            className="grid grid-cols-2 items-center gap-x-4 gap-y-1 border-t border-slate-800 py-2 sm:grid-cols-[minmax(0,1.2fr)_1fr_1fr]"
          >
            <div className="col-span-2 flex min-w-0 items-baseline gap-2 sm:col-span-1">
              {r.link ? (
                <Link
                  to={r.link}
                  className={`truncate font-medium hover:underline ${r.project === null ? 'text-slate-300' : 'text-cyan-300'}`}
                >
                  {name}
                </Link>
              ) : (
                <span className="truncate font-medium text-slate-200">{name}</span>
              )}
              <span className="shrink-0 text-xs text-slate-500">
                {r.running}/{r.total} running
              </span>
            </div>
            {!hasStats ? (
              <span className="col-span-2 text-xs text-slate-500">…</span>
            ) : (
              <>
                <UsageMeter
                  value={`${(r.cpu / 100).toFixed(2)} cores`}
                  pct={cpuCores > 0 ? r.cpu / cpuCores : 0}
                  title={`${r.cpu.toFixed(1)}% of one core, ${
                    cpuCores > 0 ? (r.cpu / cpuCores).toFixed(1) : '?'
                  }% of the host's ${cpuCores} cores`}
                />
                <UsageMeter
                  value={fmtSize(r.mem)}
                  pct={memTotal > 0 ? (r.mem / memTotal) * 100 : 0}
                  title={`${fmtSize(r.mem)} of the host's ${fmtSize(memTotal)}`}
                />
              </>
            )}
          </div>
        );
      })}
      {stopped.length > 0 && (
        <p className="border-t border-slate-800 pt-2 text-xs text-slate-500">
          Stopped:{' '}
          {stopped.map((r, i) => (
            <span key={r.project ?? ''}>
              {i > 0 && ', '}
              {r.link ? (
                <Link to={r.link} className="hover:text-slate-300 hover:underline">
                  {r.project ?? 'containers outside a stack'}
                </Link>
              ) : (
                (r.project ?? 'containers outside a stack')
              )}
            </span>
          ))}
        </p>
      )}
    </Card>
  );
}

function UsageMeter({ value, pct, title }: { value: string; pct: number; title: string }) {
  return (
    <div className="min-w-0" title={title}>
      <div className="flex items-baseline justify-between gap-2 font-mono text-xs">
        <span className="text-slate-200">{value}</span>
        <span className="text-slate-500">{pct.toFixed(1)}%</span>
      </div>
      <Progress value={pct} className="mt-1 h-1.5" />
    </div>
  );
}
