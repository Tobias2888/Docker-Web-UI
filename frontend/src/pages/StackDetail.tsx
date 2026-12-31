import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useParams, useSearchParams, useNavigate, Link } from 'react-router-dom';
import { confirmDialog } from '../confirm';
import { PortLinks } from '../ports';
import { MountList } from '../mounts';
import { StackVolumesCard } from '../stackVolumes';
import { UpdateBadge, UpdatesNotice, useUpdates } from '../updates';
import { StackBandwidthCard, useStackBandwidth } from '../bandwidth';
import { RequirementsList } from '../requirements';
import { ScheduleBadge, ScheduleField, type Schedule } from '../schedule';
import { StackUsageCard } from '../usage';
import { StackLogsCard } from '../logs';
import { BackupsTab, type JobRequest } from '../backups';
import { ActivityFeed } from './Activity';
import {
  api,
  errorMessage,
  timeAgo,
  containerDisplayStatus,
  containerStatusTone,
  isRunningStatus,
  envUrl
} from '../api';
import { hasLevel } from '../access';
import { useAuth, usePermissions } from '../auth';
import { Badge, Button, Card, JobStatusPill, MiniBtn, PageHeader, Select, Spinner, toast, stateTone } from '../ui';
import {
  containerKey,
  containerOp,
  isActive,
  OpInline,
  stackDeployOp,
  stackKey,
  useOps,
  useRefreshWhileRunning
} from '../ops';
import { CodeEditor, ReviewChanges } from '../codeEditor';
import { useEvents } from '../ws';
import { applyPullLine, applySizes, isPullLine, NO_PULL, settlePull } from '../pullProgress';
import { DeployOutput, type DeployResult } from '../deployOutput';
import type {
  DeployJob,
  GrantLevel,
  GrantsResponse,
  JobEvent,
  StackContainer,
  StackDetail as Stack,
  StackJob
} from '../types';

type Tab = 'overview' | 'logs' | 'config' | 'backups' | 'settings';

/** What each level adds to the ones before it. */
const LEVEL_HINTS: Record<GrantLevel, string> = {
  view: 'Sees status, logs, volumes and backups.',
  deploy: 'Can also deploy, take down, back up and roll back.',
  manage: 'Can also edit the compose file and .env, control containers, set bandwidth limits and restore backups.',
  admin: 'Can also change settings and access, open terminals, delete containers and use the files in volumes.'
};

const MAX_LINES = 2000;
const appendLine = (prev: string[], line: string) => [...prev.slice(-(MAX_LINES - 1)), line];

export default function StackDetail() {
  const { name = '' } = useParams();
  const { isAdmin } = usePermissions();
  const { user } = useAuth();
  const [stack, setStack] = useState<Stack | null>(null);
  const [jobs, setJobs] = useState<DeployJob[]>([]);
  const [containers, setContainers] = useState<StackContainer[]>([]);
  const [yaml, setYaml] = useState('');
  const [env, setEnv] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const navigate = useNavigate();
  const [deployLines, setDeployLines] = useState<string[]>([]);
  const [pull, setPull] = useState(NO_PULL);
  const [deployOpen, setDeployOpen] = useState(false);
  const [jobKind, setJobKind] = useState<StackJob>('up');
  const [backupsDirty, setBackupsDirty] = useState(false);
  const [deployResult, setDeployResult] = useState<DeployResult>('running');
  const [grants, setGrants] = useState<GrantsResponse>({ grants: [], users: [] });
  /** Unsaved changes to the stack settings; what is missing is as saved. */
  const [flagEdits, setFlagEdits] = useState<{
    trusted?: boolean;
    allowBuild?: boolean;
    mcpEnvAccess?: boolean;
    schedule?: Schedule;
  }>({});
  const [savingFlags, setSavingFlags] = useState(false);
  const [grantUserId, setGrantUserId] = useState('');
  const [grantLevel, setGrantLevel] = useState<GrantLevel>('view');
  const deployStream = useRef<EventSource | null>(null);
  /** A job was asked for here and has not started yet. */
  const starting = useRef(false);
  /** The stack this page shows; null once it is left. */
  const shown = useRef<string | null>(null);
  const [review, setReview] = useState<'look' | 'deploy' | null>(null);
  // The tab lives in the URL (?tab=config), so reload and back/forward keep it.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = (searchParams.get('tab') as Tab | null) ?? 'overview';
  const setTab = (t: Tab) => setSearchParams(t === 'overview' ? {} : { tab: t }, { replace: true });
  // Reloads (e.g. after a deploy) must not overwrite edits that are not saved yet.
  const loadedLevel = stack?.name === name ? stack.level : null;
  const isStackAdmin = hasLevel(loadedLevel, 'admin');
  const bandwidth = useStackBandwidth(name, hasLevel(loadedLevel, 'manage'));
  /** Unsaved changes anywhere on the "Compose & env" tab. */
  const configDirty = dirty || bandwidth.dirty;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  async function loadStack(opts: { keepEdits?: boolean } = {}) {
    const r = await api.get<Stack>(`/api/stacks/${name}`);
    setStack(r);
    if (opts.keepEdits && dirtyRef.current) return;
    setYaml(r.manifest ?? '');
    setEnv(r.env ?? '');
    setDirty(false);
  }

  async function loadJobs() {
    try {
      setJobs((await api.get<{ jobs: DeployJob[] }>(`/api/stacks/${name}/jobs`)).jobs);
    } catch {
      // keep the previous list; the next poll retries
    }
  }

  async function loadContainers() {
    try {
      const r = await api.get<{
        containers: StackContainer[];
        deploying: boolean;
        job: StackJob | null;
        pullAll: boolean;
      }>(`/api/stacks/${name}/status`);
      if (shown.current !== name) return;
      setContainers(r.containers);
      if (r.deploying) joinJob(r.job ?? 'up', r.pullAll);
    } catch {
      // keep the previous list; the next poll retries
    }
  }

  async function loadGrants() {
    try {
      setGrants(await api.get<GrantsResponse>(`/api/stacks/${name}/grants`));
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }

  useEffect(() => {
    shown.current = name;
    setFlagEdits({});
    loadStack().catch((e: unknown) => toast(errorMessage(e), 'error'));
    void loadJobs();
    void loadContainers();
    const t = setInterval(() => {
      void loadJobs();
      void loadContainers();
    }, 15000);
    return () => {
      shown.current = null;
      clearInterval(t);
      deployStream.current?.close();
      deployStream.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload everything when the stack changes
  }, [name]);

  useEffect(() => {
    setGrants({ grants: [], users: [] });
    if (isStackAdmin) void loadGrants();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload when the stack or the right to see them changes
  }, [name, isStackAdmin]);

  /** Saves everything changed on the "Compose & env" tab: compose file, .env and bandwidth limit. */
  async function saveManifest(): Promise<boolean> {
    if (!bandwidth.validate()) return false;
    setSaving(true);
    try {
      if (dirty) {
        // The .env first: the compose file is checked with its variables filled in.
        await api.put(`/api/stacks/${name}/env`, { env });
        await api.put(`/api/stacks/${name}/manifest`, { yaml });
      }
      await bandwidth.save();
      toast('Saved', 'success');
      if (dirty) await loadStack();
      return true;
    } catch (e) {
      toast(errorMessage(e), 'error');
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function saveAndDeploy() {
    if (configDirty && !(await saveManifest())) return;
    run('up');
  }

  const ops = useOps();
  const updates = useUpdates();
  const deployOp = ops.get(stackKey(name));
  const acting = isActive(deployOp);
  const anyBusy = acting || containers.some((c) => isActive(ops.get(containerKey(c.id))));
  useRefreshWhileRunning(anyBusy, () => void loadContainers());

  function openDeployOutput() {
    setDeployOpen(true);
    setDeployLines([]);
    setPull(NO_PULL);
    setDeployResult('running');
  }

  function run(action: 'up' | 'down', pullAll = false) {
    runJob(action, { pullAll });
  }

  function runJob(action: StackJob, opts: { pullAll?: boolean; request?: JobRequest }) {
    if (acting) return;
    setTab('overview');
    setJobKind(action);
    openDeployOutput();
    starting.current = true;
    void ops.run(
      stackDeployOp(name, action, {
        ...opts,
        onJobStarted: () => {
          starting.current = false;
          followDeploy();
        },
        onSettled: () => {
          starting.current = false;
          // Refused before it started: there will be no output.
          if (!deployStream.current) setDeployResult((prev) => (prev === 'running' ? 'lost' : prev));
          void updates.reload();
          void loadJobs();
          void loadContainers();
          loadStack({ keepEdits: true }).catch(() => {});
        }
      })
    );
  }

  /**
   * Follows a job that was not started on this page: by someone else, a schedule, a webhook, the API or an AI agent,
   * or before the page was reloaded.
   */
  function joinJob(job: StackJob, pullAll: boolean) {
    if (deployStream.current || starting.current) return;
    setJobKind(job);
    followDeploy();
    // Progress bar and locked buttons; does nothing if this page has them already.
    void ops.run(stackDeployOp(name, job, { pullAll: pullAll && job === 'up', resumed: true }));
  }
  useEvents((msg) => {
    if (msg.type === 'stack.job' && msg.data.project === name) joinJob(msg.data.action, msg.data.pullAll);
  });

  function followDeploy() {
    deployStream.current?.close();
    // The stream starts with everything logged so far.
    openDeployOutput();
    const es = new EventSource(envUrl(`/api/stacks/${name}/stream`));
    deployStream.current = es;
    const finish = (result: DeployResult) => {
      es.close();
      setPull(settlePull);
      setDeployResult(result);
      deployStream.current = null;
      void updates.reload();
      void loadJobs();
      void loadContainers();
      loadStack({ keepEdits: true }).catch(() => {});
    };
    es.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string) as JobEvent;
      if (msg.type === 'log') {
        const { line } = msg;
        setPull((prev) => applyPullLine(prev, line));
        if (!isPullLine(line)) setDeployLines((prev) => appendLine(prev, line));
      }
      if (msg.type === 'sizes') setPull((prev) => applySizes(prev, msg.images));
      if (msg.type === 'status') setContainers(msg.containers);
      if (msg.type === 'done') finish(msg.ok ? 'ok' : 'failed');
    };
    es.onerror = () => finish('lost');
  }

  async function saveFlags() {
    const { trusted, allowBuild, mcpEnvAccess, schedule } = flagEdits;
    setSavingFlags(true);
    try {
      await api.put(`/api/stacks/${name}/flags`, {
        trusted,
        allowBuild,
        mcpEnvAccess,
        ...(schedule ? { autoRedeployCron: schedule.cron, autoRedeployTimezone: schedule.timezone } : {})
      });
      toast('Settings saved', 'success');
      await loadStack({ keepEdits: true });
      setFlagEdits({});
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setSavingFlags(false);
    }
  }

  async function addGrant(e: FormEvent) {
    e.preventDefault();
    if (!grantUserId) return;
    try {
      await api.post(`/api/stacks/${name}/grants`, { userId: Number(grantUserId), level: grantLevel });
      setGrantUserId('');
      toast('Grant added', 'success');
      await loadGrants();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function deleteStack() {
    // Read when the dialog closes; uncontrolled checkboxes need no state inside the dialog.
    // Both start ticked: deleting a stack removes everything it left behind unless you keep it.
    let withData = true;
    let withImages = true;
    let withBackups = false;
    const ok = await confirmDialog({
      title: `Delete stack ${name}?`,
      message: (
        <div className="space-y-3">
          <p>
            Its containers and networks are removed, together with its compose file, environment, access grants,
            webhooks and deploy history in Docker Web UI.
          </p>
          <label className="flex items-start gap-2 text-slate-300">
            <input type="checkbox" className="mt-0.5" defaultChecked onChange={(e) => (withData = e.target.checked)} />
            <span>
              Delete its data: named volumes and the stack folder (including files written to relative paths such as{' '}
              <code>./data</code>). This cannot be undone.
            </span>
          </label>
          <label className="flex items-start gap-2 text-slate-300">
            <input
              type="checkbox"
              className="mt-0.5"
              defaultChecked
              onChange={(e) => (withImages = e.target.checked)}
            />
            <span>Delete its images. Images another container or stack still uses are kept.</span>
          </label>
          <label className="flex items-start gap-2 text-slate-300">
            <input type="checkbox" className="mt-0.5" onChange={(e) => (withBackups = e.target.checked)} />
            <span>
              Delete its backups too. Otherwise their files stay in the backup folder on the server, but no longer show
              up here.
            </span>
          </label>
        </div>
      ),
      confirmLabel: 'Delete stack'
    });
    if (!ok) return;
    setDeleting(true);
    try {
      const r = await api.del<{ removed: { imagesKept: string[] } }>(
        `/api/stacks/${name}?data=${withData}&images=${withImages}&backups=${withBackups}`
      );
      const kept = r.removed.imagesKept;
      toast(
        kept.length
          ? `Stack ${name} deleted; kept ${kept.length === 1 ? 'image' : 'images'} still in use: ${kept.join(', ')}`
          : `Stack ${name} deleted`,
        'success'
      );
      navigate('/stacks');
    } catch (err) {
      toast(errorMessage(err), 'error');
      setDeleting(false);
    }
  }

  async function revokeGrant(userId: number) {
    try {
      await api.del(`/api/stacks/${name}/grants/${userId}`);
      toast('Grant removed', 'success');
      await loadGrants();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  if (!stack) return <Spinner label="Loading stack…" />;

  const canManage = hasLevel(stack.level, 'manage');
  const canDeploy = hasLevel(stack.level, 'deploy');

  const tabs: Array<{ id: Tab; label: string; show: boolean; dot?: boolean }> = [
    { id: 'overview', label: 'Overview', show: true },
    { id: 'logs', label: 'Logs', show: true },
    { id: 'config', label: 'Compose & env', show: canManage, dot: configDirty },
    { id: 'backups', label: 'Backups', show: true, dot: backupsDirty },
    { id: 'settings', label: 'Settings & access', show: isStackAdmin }
  ];
  const activityFilter = { resource: 'stack', resourceId: stack.name };
  const activeTab = tabs.find((t) => t.id === tab && t.show) ? tab : 'overview';

  return (
    <div className="space-y-4">
      <PageHeader
        title={stack.name}
        desc={`Created ${timeAgo(stack.created_at)} · level ${stack.level}`}
        action={
          canDeploy && (
            <div className="flex flex-wrap gap-2">
              <DeployButton
                busy={acting}
                deploying={acting && (deployOp?.action === 'up' || deployOp?.action === 'pull')}
                onDeploy={(pullAll) => run('up', pullAll)}
                onVersions={() => setTab('backups')}
              />
              <Button
                variant="secondary"
                onClick={() => run('down')}
                loading={acting && deployOp?.action === 'down'}
                disabled={acting}
              >
                Down
              </Button>
            </div>
          )
        }
      />

      <div className="flex flex-wrap gap-1.5">
        <Badge tone={stateTone(stack.last_deploy_status)}>{stack.last_deploy_status ?? 'never deployed'}</Badge>
        {stack.trusted && <Badge tone="violet">trusted</Badge>}
        {stack.allow_build && <Badge tone="amber">allow_build</Badge>}
        {stack.mcp_env_access && <Badge tone="cyan">AI env access</Badge>}
        <ScheduleBadge stack={stack} />
      </div>

      {deployOp && (
        <Card>
          <OpInline op={deployOp} />
        </Card>
      )}

      {stack.last_deploy_error && (
        <div className="rounded-lg border border-rose-800 bg-rose-950 px-4 py-3 text-sm text-rose-200">
          Last error: {stack.last_deploy_error}
        </div>
      )}

      <div role="tablist" className="-mx-3 flex gap-1 overflow-x-auto border-b border-slate-800 px-3 sm:mx-0 sm:px-0">
        {tabs
          .filter((t) => t.show)
          .map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={activeTab === t.id}
              onClick={() => setTab(t.id)}
              className={`-mb-px flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm sm:py-2 font-medium transition-colors ${
                activeTab === t.id
                  ? 'border-cyan-400 text-cyan-300'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {t.label}
              {t.dot && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" title="Unsaved changes" />}
            </button>
          ))}
      </div>

      {activeTab === 'overview' && (
        <>
          {deployOpen && (
            <DeployOutput
              lines={deployLines}
              pull={pull}
              result={deployResult}
              project={stack.name}
              job={jobKind}
              onClose={() => setDeployOpen(false)}
            />
          )}
          <UpdatesNotice updates={updates.forProject(stack.name)}>
            {canDeploy ? (
              <Button
                onClick={() => run('up', true)}
                disabled={acting}
                title="Pull the newest version of every image, then redeploy"
              >
                Pull & redeploy
              </Button>
            ) : (
              <span className="text-xs">Someone who may deploy this stack can update it.</span>
            )}
          </UpdatesNotice>
          <StackUsageCard containers={containers} project={stack.name} />
          <Card title="Containers">
            {containers.length === 0 ? (
              <p className="text-sm text-slate-500">No containers for this stack.</p>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                    <th className="pb-1">Name</th>
                    <th className="pb-1">Status</th>
                    <th className="pb-1">Ports</th>
                    <th className="hidden pb-1 sm:table-cell">Volumes</th>
                    {canManage && <th className="pb-1 text-right">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {containers.map((c) => (
                    <tr key={c.id} className="border-b border-slate-800 last:border-0">
                      <td className="py-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link to={`/containers/${c.id}`} className="text-cyan-300 hover:underline">
                            {c.name}
                          </Link>
                          <UpdateBadge update={updates.forContainer(c.id)} />
                        </div>
                      </td>
                      <td className="py-1.5">
                        {ops.get(containerKey(c.id)) ? (
                          <OpInline op={ops.get(containerKey(c.id))} className="max-w-[10rem]" />
                        ) : (
                          <Badge tone={containerStatusTone(c.state, c.health)}>
                            {containerDisplayStatus(c.state, c.health)}
                          </Badge>
                        )}
                      </td>
                      <td className="py-1.5">
                        <PortLinks ports={c.ports} />
                      </td>
                      <td className="hidden py-1.5 sm:table-cell">
                        <MountList mounts={c.mounts ?? []} compact />
                      </td>
                      {canManage && (
                        <td className="py-1.5 text-right">
                          <ContainerActions container={c} disabled={acting} onChange={() => void loadContainers()} />
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
          <StackVolumesCard
            url={`/api/stacks/${encodeURIComponent(name)}/volumes`}
            refreshKey={containers.map((c) => `${c.id}:${c.state}`).join(',')}
            stopHint="Stop the stack with Down to export or import its volumes."
          />
          {isAdmin && (
            <Card title="Activity">
              <ActivityFeed filter={activityFilter} compact />
            </Card>
          )}
          <Card title="Recent deploys">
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
                  {jobs.map((j) => (
                    <tr key={j.id} className="border-b border-slate-800 last:border-0">
                      <td className="py-1.5 text-slate-400">{timeAgo(j.started_at)}</td>
                      <td className="py-1.5">{j.action}</td>
                      <td className="py-1.5">
                        <JobStatusPill status={j.status} />
                      </td>
                      <td className="py-1.5 text-xs text-slate-500">{j.triggered_by_label ?? 'user'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}

      {activeTab === 'logs' && <StackLogsCard key={name} url={`/api/stacks/${name}/logs`} project={stack.name} />}

      {activeTab === 'backups' && (
        <BackupsTab
          key={name}
          stack={stack}
          busy={acting}
          refreshKey={jobs[0] ? `${jobs[0].id}:${jobs[0].status}` : ''}
          onRun={(request) => runJob(request.action, { request })}
          onDirty={setBackupsDirty}
        />
      )}

      {activeTab === 'config' && canManage && (
        <>
          {stack.files_dir && <FilesDir dir={stack.files_dir} />}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card title="Compose manifest" className="xl:col-span-2">
              <CodeEditor
                value={yaml}
                onChange={(v) => {
                  setYaml(v);
                  setDirty(true);
                }}
                language="yaml"
                label="Compose file"
                className="h-[60dvh] min-h-72"
              />
            </Card>
            <Card title="Environment (.env)">
              <CodeEditor
                value={env}
                onChange={(v) => {
                  setEnv(v);
                  setDirty(true);
                }}
                language="env"
                label=".env"
                hint="KEY=value lines (secrets encrypted at rest)"
                className="h-[40dvh] min-h-48 xl:h-[60dvh]"
              />
            </Card>
          </div>
          <StackBandwidthCard state={bandwidth} />
          <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 rounded-lg border border-slate-800 bg-slate-900/95 px-3 py-2.5 backdrop-blur sm:gap-3 sm:px-4">
            <span className={`mr-auto text-xs ${configDirty ? 'text-amber-300' : 'text-slate-500'}`}>
              {configDirty ? 'Unsaved changes' : 'All changes saved'}
            </span>
            {dirty && (
              <Button variant="ghost" onClick={() => setReview('look')}>
                Changes
              </Button>
            )}
            <Button variant="secondary" onClick={() => void saveManifest()} loading={saving} disabled={!configDirty}>
              Save
            </Button>
            {canDeploy && (
              <Button onClick={() => setReview('deploy')} disabled={saving || acting || !yaml.trim()}>
                Save & deploy
              </Button>
            )}
          </div>
          {review && (
            <ReviewChanges
              stack={name}
              saved={{ manifest: stack.manifest ?? '', env: stack.env ?? '' }}
              edited={{ manifest: yaml, env }}
              onClose={() => setReview(null)}
              onConfirm={review === 'deploy' ? () => void saveAndDeploy() : undefined}
            />
          )}
        </>
      )}

      {activeTab === 'settings' && isStackAdmin && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <Card title="Stack settings">
            <div className="space-y-3 text-sm">
              <Toggle
                checked={flagEdits.trusted ?? stack.trusted}
                onChange={(trusted) => setFlagEdits((f) => ({ ...f, trusted }))}
                label="Trusted (does not have to meet the requirements below)"
                disabled={!isAdmin}
              />
              <Toggle
                checked={flagEdits.allowBuild ?? stack.allow_build}
                onChange={(allowBuild) => setFlagEdits((f) => ({ ...f, allowBuild }))}
                label="Allow build (docker compose build)"
                disabled={!isAdmin}
              />
              {!isAdmin && (
                <p className="text-xs text-slate-500">
                  Only global admins can change these two: they give the stack control over the server it runs on.
                </p>
              )}
              <RequirementsList
                stackName={stack.name}
                version={stack.updated_at}
                trusted={flagEdits.trusted ?? stack.trusted}
                allowBuild={flagEdits.allowBuild ?? stack.allow_build}
              />
              <ScheduleField
                value={flagEdits.schedule ?? { cron: stack.auto_redeploy_cron, timezone: stack.auto_redeploy_timezone }}
                onChange={(schedule) => setFlagEdits((f) => ({ ...f, schedule }))}
              />
              <div className="border-t border-slate-800 pt-3">
                <Toggle
                  checked={flagEdits.mcpEnvAccess ?? stack.mcp_env_access}
                  onChange={(mcpEnvAccess) => setFlagEdits((f) => ({ ...f, mcpEnvAccess }))}
                  label="Let AI agents (MCP) view and edit the .env variables"
                />
                <p className="mt-1 text-xs text-slate-500">
                  Agents of everyone who can manage this stack then see its passwords and keys. Read-only tokens can
                  only view them. When off, agents see the variable names only.
                </p>
              </div>
              <Button
                onClick={() => void saveFlags()}
                loading={savingFlags}
                disabled={Object.keys(flagEdits).length === 0}
              >
                Save
              </Button>
            </div>
          </Card>
          <Card title="Access grants">
            <div className="space-y-3">
              <form onSubmit={addGrant} className="flex flex-wrap items-end gap-2">
                <div>
                  <label className="mb-1 block text-xs text-slate-400">User</label>
                  <Select value={grantUserId} onChange={(e) => setGrantUserId(e.target.value)}>
                    <option value="">Select…</option>
                    {grants.users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.email}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Level</label>
                  <Select value={grantLevel} onChange={(e) => setGrantLevel(e.target.value as GrantLevel)}>
                    <option value="view">view</option>
                    <option value="deploy">deploy</option>
                    <option value="manage">manage</option>
                    <option value="admin">admin</option>
                  </Select>
                </div>
                <Button type="submit" disabled={!grantUserId}>
                  Add grant
                </Button>
              </form>
              <p className="text-xs text-slate-500">{LEVEL_HINTS[grantLevel]}</p>
              <table className="w-full text-sm">
                <tbody>
                  {grants.grants.map((g) => (
                    <tr key={g.user_id} className="border-b border-slate-800 last:border-0">
                      <td className="py-1.5">{g.email}</td>
                      <td className="py-1.5">
                        <Badge tone="violet">{g.level}</Badge>
                      </td>
                      <td className="py-1.5 text-right">
                        {g.user_id === user?.id && user.role === 'stack_member' ? (
                          <span className="text-xs text-slate-500">you</span>
                        ) : (
                          <Button
                            variant="ghost"
                            className="text-xs text-rose-400"
                            onClick={() => void revokeGrant(g.user_id)}
                          >
                            Revoke
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          {isAdmin && (
            <Card title="Delete stack" className="border-rose-900/60 xl:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <p className="text-slate-400">
                  Removes the stack from Docker Web UI and everything it left in Docker: containers, networks, and by
                  default its volumes, files and images.
                </p>
                <Button variant="danger" onClick={() => void deleteStack()} loading={deleting} disabled={acting}>
                  Delete stack
                </Button>
              </div>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

/** Deploy, with a menu for "Pull & redeploy" (download the newest version of every image first). */
function DeployButton({
  busy,
  deploying,
  onDeploy,
  onVersions
}: {
  busy: boolean;
  deploying: boolean;
  onDeploy: (pullAll: boolean) => void;
  /** Shows the versions the stack can go back to. */
  onVersions: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const choose = (pullAll: boolean) => {
    setOpen(false);
    onDeploy(pullAll);
  };

  return (
    <div ref={ref} className="relative flex">
      <Button
        onClick={() => choose(false)}
        loading={deploying}
        disabled={busy}
        className="rounded-r-none"
        title="Deploy with the images already on this machine (missing ones are pulled)"
      >
        Deploy
      </Button>
      <Button
        onClick={() => setOpen((v) => !v)}
        disabled={busy}
        className="rounded-l-none border-l border-cyan-700 px-2"
        aria-label="More deploy options"
        aria-expanded={open}
      >
        ▾
      </Button>
      {open && (
        <div className="absolute left-0 top-full z-40 mt-1 w-72 max-w-[calc(100vw-1.5rem)] sm:left-auto sm:right-0 overflow-hidden rounded-lg border border-slate-700 bg-slate-900 shadow-2xl">
          <button onClick={() => choose(false)} className="block w-full px-4 py-2.5 text-left hover:bg-slate-800">
            <div className="text-sm text-slate-100">Deploy</div>
            <div className="text-xs text-slate-500">Use local images, pull only missing ones</div>
          </button>
          <button
            onClick={() => choose(true)}
            className="block w-full border-t border-slate-800 px-4 py-2.5 text-left hover:bg-slate-800"
          >
            <div className="text-sm text-slate-100">Pull & redeploy</div>
            <div className="text-xs text-slate-500">Download the newest version of every image, then deploy</div>
          </button>
          <button
            onClick={() => {
              setOpen(false);
              onVersions();
            }}
            className="block w-full border-t border-slate-800 px-4 py-2.5 text-left hover:bg-slate-800"
          >
            <div className="text-sm text-slate-100">Roll back…</div>
            <div className="text-xs text-slate-500">Go back to an earlier version, or restore a backup</div>
          </button>
        </div>
      )}
    </div>
  );
}

function ContainerActions({
  container,
  disabled,
  onChange
}: {
  container: StackContainer;
  disabled: boolean;
  onChange: () => void;
}) {
  const ops = useOps();
  const op = ops.get(containerKey(container.id));
  const busy = isActive(op);
  const busyAction = busy ? op?.action : undefined;

  function act(action: 'start' | 'stop' | 'restart') {
    void ops.run(containerOp(container.id, container.name, action, onChange));
  }

  return (
    <div className="flex justify-end gap-1">
      {isRunningStatus(containerDisplayStatus(container.state, container.health)) ? (
        <>
          <MiniBtn
            label="Stop"
            tone="danger"
            busy={busyAction === 'stop'}
            disabled={busy || disabled}
            onClick={() => act('stop')}
          />
          <MiniBtn
            label="Restart"
            busy={busyAction === 'restart'}
            disabled={busy || disabled}
            onClick={() => act('restart')}
          />
        </>
      ) : (
        <MiniBtn
          label="Start"
          tone="success"
          busy={busyAction === 'start'}
          disabled={busy || disabled}
          onClick={() => act('start')}
        />
      )}
    </div>
  );
}

function FilesDir({ dir }: { dir: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(dir);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast('Could not copy to the clipboard', 'error');
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2 text-xs">
      <span className="text-slate-500">Stack folder</span>
      <code className="rounded bg-slate-950 px-1.5 py-0.5 text-slate-300">{dir}</code>
      <button onClick={() => void copy()} className="text-cyan-400 hover:underline">
        {copied ? 'Copied' : 'Copy'}
      </button>
      <span className="text-slate-500">
        · relative paths like <code className="text-slate-400">./data</code> in the manifest refer to this folder
      </span>
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  label,
  disabled = false
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <label className={`flex items-center justify-between gap-2 ${disabled ? 'opacity-60' : 'cursor-pointer'}`}>
      <span className="text-slate-300">{label}</span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 shrink-0 accent-cyan-500"
      />
    </label>
  );
}
