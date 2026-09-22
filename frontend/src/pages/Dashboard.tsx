import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, timeAgo, short, fmtSize } from '../api';
import { useAuth } from '../auth';
import { useEvents } from '../ws';
import { Badge, Button, Card, JobStatusPill, PageHeader, Spinner, Progress } from '../ui';

interface Status {
  docker: { version: string; os: string };
  containers: number;
  running: number;
  images: number;
  volumes: number;
  networks: number;
}

interface SystemUsage {
  info: any;
  LayersSize?: number;
  ImagesSize?: number;
  ContainersSize?: number;
  VolumesSize?: number;
  BuildCacheSize?: number;
}

export default function Dashboard() {
  const { user } = useAuth();
  const [status, setStatus] = useState<Status | null>(null);
  const [sysUsage, setSysUsage] = useState<SystemUsage | null>(null);
  const [containerStats, setContainerStats] = useState<Record<string, any>>({});
  const [stacks, setStacks] = useState<any[]>([]);
  const [containers, setContainers] = useState<any[]>([]);
  const [live, setLive] = useState<Record<string, any>>({});

  async function load() {
    try {
      const [st, ss, cs, vs, ns, su, cstats] = await Promise.all([
        api.get<{ info: any; counts: any }>('/api/status'),
        api.get<{ stacks: any[] }>('/api/stacks'),
        api.get<any[]>('/api/containers'),
        api.get<any[]>('/api/volumes'),
        api.get<any[]>('/api/networks'),
        api.get<SystemUsage>('/api/system/usage'),
        api.get<Record<string, any>>('/api/containers/stats')
      ]);
      setStatus({
        docker: { version: st.info.version, os: st.info.os },
        containers: st.counts.total,
        running: st.counts.running,
        images: st.counts.images,
        volumes: vs.length,
        networks: ns.length
      });
      setSysUsage(su);
      setContainerStats(cstats);
      setStacks(ss.stacks);
      setContainers(cs);
    } catch {}
  }

  useEffect(() => {
    void load();
    const t = setInterval(() => void load().catch(() => {}), 30000);
    return () => clearInterval(t);
  }, []);

  useEvents((msg) => {
    if (msg.type === 'containers.upsert') setLive((p) => ({ ...p, [msg.data.id]: msg.data }));
    if (msg.type === 'containers.remove') setLive((p) => {
      const n = { ...p };
      delete n[msg.data.id];
      return n;
    });
  });

  const runningNow = containers.filter((c) => c.State === 'running').length + Object.values(live).filter((c: any) => c.state === 'running').length;

  const memTotal = sysUsage?.info?.memTotal || 0;
  const memUsed = containers
    .filter((c) => c.State === 'running')
    .reduce((sum, c) => sum + (containerStats[c.Id]?.memUsage || 0), 0);
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;
  const cpuCores = sysUsage?.info?.nCPU || 0;
  const cpuTotalPct = containers
    .filter((c) => c.State === 'running')
    .reduce((sum, c) => sum + (containerStats[c.Id]?.cpuPct || 0), 0);

  return (
    <div>
      <PageHeader title="Dashboard" desc="Overview of your Docker host" />
      {!status ? (
        <Spinner label="Loading Docker status…" />
      ) : (
        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-6">
          <Stat label="Docker engine" value={status.docker.version.split('+')[0]} sub={status.docker.os} />
          <Stat label="Containers" value={String(status.containers)} sub={`${runningNow} running`} />
          <Stat label="Images" value={String(status.images)} sub="local images" />
          <Stat label="Stacks" value={String(stacks.length)} sub="deployed configs" />
          <Stat label="CPU" value={`${cpuCores} cores`} sub={`~${cpuTotalPct.toFixed(1)}% used`} />
          <Stat label="Memory" value={fmtSize(memUsed)} sub={`/${fmtSize(memTotal)} (${memPct.toFixed(1)}%)`} />
        </div>
      )}

      {sysUsage && (
        <div className="mb-6 grid gap-3 lg:grid-cols-2">
          <Card title="CPU Usage">
            <Progress value={cpuTotalPct / cpuCores * 100} max={100} className="h-3" />
            <div className="mt-2 text-xs text-slate-500">Total: {cpuTotalPct.toFixed(1)}% across {cpuCores} cores</div>
          </Card>
          <Card title="Memory Usage">
            <Progress value={memPct} max={100} className="h-3" />
            <div className="mt-2 text-xs text-slate-500">Host memory: {fmtSize(memUsed)} / {fmtSize(memTotal)} ({memPct.toFixed(1)}%)</div>
          </Card>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Stacks">
          {stacks.length === 0 ? (
            <p className="text-sm text-slate-500">
              No stacks yet. <Link className="text-cyan-400" to="/stacks">Create one →</Link>
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <tbody>
                  {stacks.map((s) => (
                    <tr key={s.name} className="border-b border-slate-800 last:border-0">
                      <td className="py-2">
                        <Link to={`/stacks/${s.name}`} className="font-medium text-cyan-300 hover:underline">
                          {s.name}
                        </Link>
                        <JobStatusPill status={s.last_deploy_status} />
                      </td>
                      <td className="py-2 text-right text-xs text-slate-500">{timeAgo(s.last_deployed_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title={`Live containers (${Object.keys(live).length + containers.length})`} action={<Link to="/containers"><Button variant="ghost" className="text-xs">Manage</Button></Link>}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <tbody>
                {containers.slice(0, 8).map((c) => {
                  const name = c.Names[0]?.replace(/^\//, '') ?? short(c.Id);
                  const liveC = live[c.Id.slice(0, 12)];
                  return (
                    <tr key={c.Id} className="border-b border-slate-800 last:border-0">
                      <td className="py-1.5">
                        <Link to={`/containers/${c.Id}`} className="text-cyan-300 hover:underline">
                          {name}
                        </Link>
                      </td>
                      <td className="py-1.5 text-xs text-slate-500">{c.Image}</td>
                      <td className="py-1.5 text-right">
                        <Badge tone={liveC ? (liveC.state === 'running' ? 'green' : 'rose') : c.State === 'running' ? 'green' : 'rose'}>{liveC?.state ?? c.State}</Badge>
                      </td>
                    </tr>
                  );
                })}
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
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-2xl font-bold text-slate-50">{value}</div>
      {sub && <div className="text-xs text-slate-500">{sub}</div>}
    </div>
  );
}

export function Section({ title, children }: { title: string; children: any }) {
  return (
    <div>
      <h2 className="mb-2 text-sm font-semibold text-slate-200">{title}</h2>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

export function ActionRow({ children }: { children: any }) {
  return <div className="flex flex-wrap gap-2">{children}</div>;
}