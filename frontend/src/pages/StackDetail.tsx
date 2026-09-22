import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { api, ApiError, timeAgo, containerDisplayStatus, containerStatusTone } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, Input, JobStatusPill, PageHeader, Spinner, Textarea, toast, stateTone } from '../ui';

export default function StackDetail() {
  const { name = '' } = useParams();
  const { user } = useAuth();
  const [stack, setStack] = useState<any>(null);
  const [jobs, setJobs] = useState<any[]>([]);
  const [containers, setContainers] = useState<any[]>([]);
  const [yaml, setYaml] = useState('');
  const [env, setEnv] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [acting, setActing] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [following, setFollowing] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [grants, setGrants] = useState<any[]>([]);
  const [flagCron, setFlagCron] = useState('');
  const [flagTrusted, setFlagTrusted] = useState(false);
  const [flagBuild, setFlagBuild] = useState(false);
  const [grantUserId, setGrantUserId] = useState('');
  const [grantLevel, setGrantLevel] = useState('view');
  const abortRef = useRef<AbortController | null>(null);

  async function loadStack() {
    const r = await api.get<any>(`/api/stacks/${name}`);
    setStack(r);
    setYaml(r.manifest ?? '');
    setEnv(r.env ?? '');
    setFlagCron(r.auto_redeploy_cron ?? '');
    setFlagTrusted(!!r.trusted);
    setFlagBuild(!!r.allow_build);
    setDirty(false);
  }

  async function loadJobs() {
    try {
      const r = await api.get<{ jobs: any[] }>(`/api/stacks/${name}/jobs`);
      setJobs(r.jobs);
    } catch {}
  }

  async function loadContainers() {
    try {
      const r = await api.get<{ containers: any[] }>(`/api/stacks/${name}/status`);
      setContainers(r.containers);
    } catch {}
  }

  async function loadAll() {
    try {
      await Promise.all([loadStack(), loadJobs(), loadContainers()]);
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  useEffect(() => {
    void loadAll();
    const t = setInterval(() => {
      void loadJobs();
      void loadContainers().catch(() => {});
    }, 15000);
    return () => clearInterval(t);
  }, [name]);

  async function saveManifest() {
    setSaving(true);
    try {
      await api.put(`/api/stacks/${name}/manifest`, { yaml });
      await api.put(`/api/stacks/${name}/env`, { env });
      setDirty(false);
      toast('Saved', 'success');
      await loadStack();
    } catch (e: any) {
      toast(e instanceof ApiError ? e.message : 'Save failed', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function run(action: 'up' | 'down') {
    if (acting) return;
    setActing(true);
    setStatusOpen(true);
    setLogs([]);
    try {
      await api.post(`/api/stacks/${name}/deploy`, { action });
      poll();
    } catch (e: any) {
      toast(e.message, 'error');
      setActing(false);
    }
  }

  function poll() {
    const controller = new AbortController();
    abortRef.current = controller;
    const url = `/api/stacks/${name}/stream`;
    const es = new EventSource(url);
    es.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'log') {
        setLogs((prev) => [...prev.slice(-500), msg.line]);
      }
      if (msg.type === 'job') {
        setJobs((prev) => [msg.job, ...prev.filter((j) => j.id !== msg.job.id)]);
      }
      if (msg.type === 'done' || msg.type === 'job.finished') {
        es.close();
        setActing(false);
        void loadContainers();
      }
    };
    es.onerror = () => {
      es.close();
      setActing(false);
    };
  }

  async function saveFlags() {
    try {
      await api.put(`/api/stacks/${name}/flags`, {
        trusted: flagTrusted,
        allowBuild: flagBuild,
        autoRedeployCron: flagCron || null
      });
      toast('Flags updated', 'success');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  async function toggleFollow() {
    if (following) {
      setFollowing(false);
      return;
    }
    setFollowing(true);
    const es = new EventSource(`/api/stacks/${name}/logs?follow=1&tail=300`);
    es.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      setLogs((prev) => [...prev.slice(-500), msg.line]);
    };
    es.onerror = () => {
      es.close();
      setFollowing(false);
    };
  }

  async function loadGrants() {
    if (user?.role !== 'admin') return;
    try {
      const r = await api.get<{ grants: any[]; users: any[] }>(`/api/stacks/${name}/grants`);
      setGrants((prev) => {
        const users = r.users;
        (window as any).__grantUsers = users;
        return r.grants;
      });
    } catch {}
  }

  async function addGrant(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api.post(`/api/stacks/${name}/grants`, { userId: Number(grantUserId), level: grantLevel });
      setGrantUserId('');
      toast('Grant added', 'success');
      await loadGrants();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  }

  async function revokeGrant(userId: string) {
    try {
      await api.del(`/api/stacks/${name}/grants/${userId}`);
      toast('Grant removed', 'success');
      await loadGrants();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  }

  useEffect(() => {
    void loadGrants();
  }, [name]);

  const canManage = stack?.level === 'manage';
  const canDeploy = stack && (stack.level === 'manage' || stack.level === 'deploy');

  if (!stack) return <Spinner label="Loading stack…" />;

  const users: any[] = (window as any).__grantUsers ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        title={stack.name}
        desc={`Created ${timeAgo(stack.created_at)} · level ${stack.level}`}
        action={
          <div className="flex gap-2">
            {canDeploy && (
              <>
                <Button onClick={() => void run('up')} loading={acting}>
                  Deploy
                </Button>
                <Button variant="secondary" onClick={() => void run('down')} disabled={acting}>
                  Down
                </Button>
              </>
            )}
          </div>
        }
      />

      <div className="flex flex-wrap gap-1.5">
        <Badge tone={stateTone(stack.last_deploy_status)}>{stack.last_deploy_status ?? 'never deployed'}</Badge>
        {stack.trusted && <Badge tone="violet">trusted</Badge>}
        {stack.allow_build && <Badge tone="amber">allow_build</Badge>}
        {stack.auto_redeploy_cron && <Badge tone="cyan">{stack.auto_redeploy_cron}</Badge>}
      </div>

      {stack.last_deploy_error && <div className="rounded-lg border border-rose-800 bg-rose-950 px-4 py-3 text-sm text-rose-200">Last error: {stack.last_deploy_error}</div>}

      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Containers" className="xl:col-span-1">
          {containers.length === 0 ? (
            <p className="text-sm text-slate-500">No containers for this stack.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="pb-1">Name</th>
                  <th className="pb-1">Status</th>
                  {canManage && <th className="pb-1 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {containers.map((c: any) => {
                  const displayStatus = containerDisplayStatus(c.state, c.health);
                  return (
                    <tr key={c.id} className="border-b border-slate-800 last:border-0">
                      <td className="py-1.5">
                        <Link to={`/containers/${c.id}`} className="text-cyan-300 hover:underline">
                          {c.name}
                        </Link>
                      </td>
                      <td className="py-1.5">
                        <Badge tone={containerStatusTone(c.state, c.health)}>{displayStatus}</Badge>
                      </td>
                      {canManage && (
                        <td className="py-1.5 text-right">
                          <ContainerActions container={c} stackName={name} onChange={loadContainers} />
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>

        <Card title="Recent deploys" className="xl:col-span-2">
          {jobs.length === 0 ? (
            <p className="text-sm text-slate-500">No deployments yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="pb-1">Time</th>
                  <th className="pb-1">Action</th>
                  <th className="pb-1">Status</th>
                  <th className="pb-1">Source</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j: any) => (
                  <tr key={j.id} className="border-b border-slate-800 last:border-0">
                    <td className="py-1.5 text-slate-400">{timeAgo(j.started_at)}</td>
                    <td className="py-1.5">{j.action}</td>
                    <td className="py-1.5"><JobStatusPill status={j.status} /></td>
                    <td className="py-1.5 text-xs text-slate-500">{j.triggered_by_label ?? 'user'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>

      {statusOpen && (
        <Card
          title="Deploy output"
          action={
            <Button variant="ghost" onClick={() => setStatusOpen(false)}>
              Close
            </Button>
          }
        >
          <TerminalBox lines={logs} autoScroll />
        </Card>
      )}

      {canManage && (
        <div className="grid gap-4 xl:grid-cols-2">
          <Card title="Compose manifest">
            <div className="mb-3 space-y-2">
              <Textarea rows={22} value={yaml} onChange={(e: any) => { setYaml(e.target.value); setDirty(true); }} spellCheck={false} className="font-mono text-xs" />
              <div className="flex items-center justify-between">
                <span className="text-xs text-slate-500">{dirty ? 'Unsaved changes' : 'Saved'}</span>
                <Button onClick={() => void saveManifest()} loading={saving} disabled={!dirty}>
                  Save manifest
                </Button>
              </div>
            </div>
          </Card>
          <div className="space-y-4">
            <Card title="Environment (.env)">
              <Textarea rows={8} value={env} onChange={(e: any) => { setEnv(e.target.value); setDirty(true); }} spellCheck={false} className="font-mono text-xs" placeholder="KEY=value lines (secrets encrypted at rest)" />
            </Card>
            <Card title="Deploy flags">
              <div className="space-y-3 text-sm">
                <Toggle checked={flagTrusted} onChange={setFlagTrusted} label="Trusted (bypasses safe-compose policy — admin only)" />
                <Toggle checked={flagBuild} onChange={setFlagBuild} label="Allow build (docker compose build)" />
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Auto-redeploy cron</label>
                  <Input value={flagCron} onChange={(e: any) => setFlagCron(e.target.value)} placeholder="0 4 * * *" className="w-full" />
                </div>
                <Button onClick={() => void saveFlags()}>Save flags</Button>
              </div>
            </Card>
            <Card title="Live logs" action={following ? <Badge tone="cyan">streaming</Badge> : undefined}>
              <div className="mb-2">
                <Button variant="secondary" onClick={() => void toggleFollow()}>{following ? 'Stop' : 'Follow logs'}</Button>
              </div>
              {logs.length > 0 && <TerminalBox lines={logs} autoScroll />}
            </Card>
          </div>
        </div>
      )}

      {user?.role === 'admin' && (
        <Card title="Access grants">
          <div className="space-y-3">
            <form onSubmit={addGrant} className="flex flex-wrap items-end gap-2">
              <div>
                <label className="mb-1 block text-xs text-slate-400">User</label>
                <select value={grantUserId} onChange={(e: any) => setGrantUserId(e.target.value)} className="rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm">
                  <option value="">Select…</option>
                  {users.map((u: any) => (
                    <option key={u.id} value={u.id}>
                      {u.email}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Level</label>
                <select value={grantLevel} onChange={(e: any) => setGrantLevel(e.target.value)} className="rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm">
                  <option value="view">view</option>
                  <option value="deploy">deploy</option>
                  <option value="manage">manage</option>
                </select>
              </div>
              <Button type="submit">Add grant</Button>
            </form>
            <table className="w-full text-sm">
              <tbody>
                {grants.map((g: any) => (
                  <tr key={g.user_id} className="border-b border-slate-800 last:border-0">
                    <td className="py-1.5">{g.email}</td>
                    <td className="py-1.5"><Badge tone="violet">{g.level}</Badge></td>
                    <td className="py-1.5 text-right">
                      <Button variant="ghost" className="text-xs text-rose-400" onClick={() => void revokeGrant(g.user_id)}>
                        Revoke
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}

function ContainerActions({ container, stackName, onChange }: { container: any; stackName: string; onChange: () => void }) {
  const [busyAction, setBusyAction] = useState('');

  async function act(action: string) {
    setBusyAction(action);
    try {
      await api.post(`/api/containers/${container.id}/${action}`);
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusyAction('');
    }
  }

  const displayStatus = containerDisplayStatus(container.state, container.health);
  const isRunning = displayStatus === 'running' || displayStatus === 'healthy' || displayStatus === 'unhealthy';

  return (
    <div className="flex justify-end gap-1">
      {isRunning ? (
        <>
          <button disabled={busyAction === 'stop'} onClick={() => void act('stop')} className="rounded px-1.5 py-0.5 text-xs text-rose-400 hover:bg-rose-500/10 disabled:opacity-40">Stop</button>
          <button disabled={busyAction === 'restart'} onClick={() => void act('restart')} className="rounded px-1.5 py-0.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40">Restart</button>
        </>
      ) : (
        <button disabled={busyAction === 'start'} onClick={() => void act('start')} className="rounded px-1.5 py-0.5 text-xs text-emerald-400 hover:bg-emerald-500/10 disabled:opacity-40">Start</button>
      )}
    </div>
  );
}

function TerminalBox({ lines, autoScroll = true }: { lines: string[]; autoScroll?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (autoScroll && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines, autoScroll]);
  return (
    <div ref={ref} className="max-h-80 overflow-auto rounded-lg bg-black p-3 font-mono text-xs leading-relaxed text-emerald-300 whitespace-pre-wrap">
      {lines.length === 0 ? <span className="text-slate-600">Waiting for output…</span> : lines.join('\n')}
    </div>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-2">
      <span className="text-slate-300">{label}</span>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 accent-cyan-500" />
    </label>
  );
}