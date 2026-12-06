import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage, timeAgo } from '../api';
import { usePermissions } from '../auth';
import { isActive, OpInline, stackDeployOp, stackKey, useOps } from '../ops';
import type { ExternalStack, StackSummary } from '../types';
import { Badge, Button, Card, JobStatusPill, Modal, PageHeader, Input, EmptyState, Spinner, toast } from '../ui';

/** "2/3 running", like external stacks; while something is still deploying the live status page tells more. */
function RunningBadge({ running, total }: { running?: number | null; total?: number | null }) {
  if (total === null || total === undefined || running === null || running === undefined)
    return <Badge title="The server is not reachable right now">unknown</Badge>;
  if (total === 0) return <Badge title="No containers: not deployed, or taken down">not running</Badge>;
  return (
    <Badge tone={running === 0 ? 'rose' : running === total ? 'green' : 'amber'}>
      {running}/{total} running
    </Badge>
  );
}

export default function Stacks() {
  const { isAdmin, canViewHost } = usePermissions();
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [external, setExternal] = useState<ExternalStack[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const ops = useOps();

  async function load() {
    try {
      const [managed, ext] = await Promise.all([
        api.get<{ stacks: StackSummary[] }>('/api/stacks'),
        canViewHost ? api.get<{ stacks: ExternalStack[] }>('/api/external-stacks') : Promise.resolve({ stacks: [] })
      ]);
      setStacks(managed.stacks);
      setExternal(ext.stacks);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once per role
  }, [canViewHost]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      await api.post('/api/stacks', { name });
      setCreateOpen(false);
      setName('');
      await load();
      toast('Stack created', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setLoading(false);
    }
  }

  // Creating stacks is admin-only on the server.
  const canCreate = isAdmin;

  return (
    <div>
      <PageHeader
        title="Stacks"
        desc="Compose-based application stacks"
        action={canCreate ? <Button onClick={() => setCreateOpen(true)}>Create stack</Button> : undefined}
      />
      {loading ? (
        <Spinner label="Loading…" />
      ) : stacks.length === 0 && external.length > 0 ? (
        <p className="text-sm text-slate-500">
          No stacks are managed by this app yet.
          {canCreate ? ' Create one to edit its compose file and deploy from here.' : ''}
        </p>
      ) : stacks.length === 0 ? (
        <EmptyState
          title="No stacks"
          hint={
            canCreate
              ? 'Create a stack to manage its compose manifest and deploy lifecycle.'
              : 'No stacks are shared with you yet.'
          }
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {stacks.map((s) => (
            <Card key={s.name} className="flex flex-col">
              <div className="mb-2 flex items-center justify-between">
                <Link to={`/stacks/${s.name}`} className="text-base font-semibold text-cyan-300 hover:underline">
                  {s.name}
                </Link>
                <RunningBadge running={s.running} total={s.containers} />
              </div>
              <div className="mb-3 flex flex-wrap gap-1.5 text-xs text-slate-500">
                {s.trusted && <Badge tone="violet">trusted</Badge>}
                {s.allow_build && <Badge tone="amber">allow_build</Badge>}
                {s.auto_redeploy_cron ? <Badge tone="cyan">cron {s.auto_redeploy_cron}</Badge> : null}
                {!s.has_manifest && <Badge tone="rose">no manifest</Badge>}
                <span className="flex items-center gap-1 text-slate-600" title={s.last_deploy_error ?? undefined}>
                  last deploy
                  {s.last_deploy_status ? <JobStatusPill status={s.last_deploy_status} /> : null}
                  {timeAgo(s.last_deployed_at)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Link to={`/stacks/${s.name}`}>
                  <Button variant="secondary" className="text-xs">
                    Open
                  </Button>
                </Link>
                {(s.level === 'deploy' || s.level === 'manage') && s.has_manifest && (
                  <Button
                    className="text-xs"
                    title="Deploy with the images already on this machine (missing ones are pulled)"
                    loading={isActive(ops.get(stackKey(s.name)))}
                    onClick={() => void ops.run(stackDeployOp(s.name, 'up', { onSettled: () => void load() }))}
                  >
                    Deploy
                  </Button>
                )}
                <OpInline op={ops.get(stackKey(s.name))} className="ml-auto max-w-[12rem]" />
              </div>
            </Card>
          ))}
        </div>
      )}

      {!loading && external.length > 0 && (
        <section className="mt-6">
          <div className="mb-2 flex items-baseline gap-2">
            <h2 className="text-sm font-semibold text-slate-200">Created outside this app</h2>
            <span className="text-xs text-slate-500">
              Detected from running compose projects. Limited control: start, stop, restart and logs.
            </span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {external.map((s) => (
              <Card key={s.name} className="flex flex-col">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <Link
                    to={`/stacks/external/${encodeURIComponent(s.name)}`}
                    className="truncate text-base font-semibold text-cyan-300 hover:underline"
                  >
                    {s.name}
                  </Link>
                  <div className="flex shrink-0 gap-1.5">
                    {s.self && <Badge tone="violet">this app</Badge>}
                    <Badge tone="amber">limited</Badge>
                    <Badge tone={s.running === 0 ? 'rose' : s.running === s.containers ? 'green' : 'amber'}>
                      {s.running}/{s.containers} running
                    </Badge>
                  </div>
                </div>
                <div className="mb-1 text-xs text-slate-500">{s.services.join(', ') || 'no services'}</div>
                {s.workingDir && <div className="truncate font-mono text-xs text-slate-600">{s.workingDir}</div>}
                {isAdmin && !s.self && (
                  <div className="mt-3">
                    <Link to={`/stacks/external/${encodeURIComponent(s.name)}?import=1`}>
                      <Button variant="secondary" className="text-xs">
                        Import
                      </Button>
                    </Link>
                  </div>
                )}
              </Card>
            ))}
          </div>
        </section>
      )}

      <Modal
        open={createOpen}
        title="Create stack"
        onClose={() => setCreateOpen(false)}
        footer={
          <Button onClick={create} loading={loading}>
            Create
          </Button>
        }
      >
        <form onSubmit={create}>
          <label className="mb-1 block text-xs font-medium text-slate-400">Stack name (compose project name)</label>
          <Input
            required
            pattern="[a-z0-9][a-z0-9_-]*"
            title="lowercase letters, digits, - and _"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full"
          />
        </form>
      </Modal>
    </div>
  );
}
