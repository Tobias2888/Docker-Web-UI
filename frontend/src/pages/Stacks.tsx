import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage, timeAgo } from '../api';
import { usePermissions } from '../auth';
import { isActive, OpInline, stackDeployOp, stackKey, useOps } from '../ops';
import type { ExternalStack, StackSummary } from '../types';
import { StackUpdatesBadge, UpdatesBar, useUpdates } from '../updates';
import {
  Badge,
  Button,
  Card,
  JobStatusPill,
  Modal,
  PageHeader,
  Input,
  EmptyState,
  RunningBadge,
  Spinner,
  toast
} from '../ui';

export default function Stacks() {
  const { isAdmin, canViewHost } = usePermissions();
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [external, setExternal] = useState<ExternalStack[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const ops = useOps();
  const updates = useUpdates();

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
        action={
          <div className="flex w-full flex-wrap items-center justify-between gap-2 sm:w-auto sm:justify-end">
            <UpdatesBar updates={updates} />
            {canCreate && <Button onClick={() => setCreateOpen(true)}>Create stack</Button>}
          </div>
        }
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
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {stacks.map((s) => (
            <Card key={s.name} className="flex flex-col">
              <div className="mb-2 flex items-center justify-between gap-2">
                <Link
                  to={`/stacks/${s.name}`}
                  className="min-w-0 truncate text-base font-semibold text-cyan-300 hover:underline"
                >
                  {s.name}
                </Link>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                  <StackUpdatesBadge updates={updates.forProject(s.name)} />
                  <RunningBadge running={s.running} total={s.containers} />
                </div>
              </div>
              <div className="mb-3 flex flex-wrap gap-1.5 text-xs text-slate-500">
                {s.trusted && <Badge tone="violet">trusted</Badge>}
                {s.allow_build && <Badge tone="amber">allow_build</Badge>}
                {s.auto_redeploy_cron ? <Badge tone="cyan">cron {s.auto_redeploy_cron}</Badge> : null}
                {!s.has_manifest && <Badge tone="rose">no manifest</Badge>}
                <span
                  className="flex flex-wrap items-center gap-1 text-slate-600"
                  title={s.last_deploy_error ?? undefined}
                >
                  last deploy
                  {s.last_deploy_status ? <JobStatusPill status={s.last_deploy_status} /> : null}
                  {timeAgo(s.last_deployed_at)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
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
                {(s.level === 'deploy' || s.level === 'manage') &&
                  s.has_manifest &&
                  updates.forProject(s.name).length > 0 && (
                    <Button
                      variant="secondary"
                      className="text-xs"
                      title="Pull the newest version of every image, then redeploy"
                      disabled={isActive(ops.get(stackKey(s.name)))}
                      onClick={() =>
                        void ops.run(
                          stackDeployOp(s.name, 'up', {
                            pullAll: true,
                            onSettled: () => {
                              void load();
                              void updates.reload();
                            }
                          })
                        )
                      }
                    >
                      Update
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
          <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h2 className="text-sm font-semibold text-slate-200">Created outside this app</h2>
            <span className="text-xs text-slate-500">
              Detected from running compose projects. Limited control: start, stop, restart and logs.
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {external.map((s) => (
              <Card key={s.name} className="flex flex-col">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <Link
                    to={`/stacks/external/${encodeURIComponent(s.name)}`}
                    className="min-w-0 truncate text-base font-semibold text-cyan-300 hover:underline"
                  >
                    {s.name}
                  </Link>
                  <div className="flex flex-wrap gap-1.5">
                    <StackUpdatesBadge updates={updates.forProject(s.name)} />
                    {s.self && <Badge tone="violet">this app</Badge>}
                    <Badge tone="amber">limited</Badge>
                    <Badge tone={s.running === 0 ? 'rose' : s.running === s.containers ? 'green' : 'amber'}>
                      {s.running}/{s.containers} running
                    </Badge>
                  </div>
                </div>
                <div className="mb-1 break-words text-xs text-slate-500">{s.services.join(', ') || 'no services'}</div>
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
