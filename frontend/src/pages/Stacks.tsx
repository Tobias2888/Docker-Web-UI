import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, timeAgo } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, JobStatusPill, Modal, PageHeader, Input, EmptyState, Spinner, toast } from '../ui';

export default function Stacks() {
  const { user } = useAuth();
  const [stacks, setStacks] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');

  async function load() {
    try {
      const r = await api.get<{ stacks: any[] }>('/api/stacks');
      setStacks(r.stacks);
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function create(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      await api.post('/api/stacks', { name });
      setCreateOpen(false);
      setName('');
      await load();
      toast('Stack created', 'success');
    } catch (err: any) {
      toast(err instanceof ApiError ? err.message : 'Create failed', 'error');
    } finally {
      setLoading(false);
    }
  }

  const canCreate = user?.role === 'admin' || user?.role === 'global_operator';

  return (
    <div>
      <PageHeader title="Stacks" desc="Compose-based application stacks" action={canCreate ? <Button onClick={() => setCreateOpen(true)}>Create stack</Button> : undefined} />
      {loading ? (
        <Spinner label="Loading…" />
      ) : stacks.length === 0 ? (
        <EmptyState title="No stacks" hint={canCreate ? 'Create a stack to manage its compose manifest and deploy lifecycle.' : 'No stacks are shared with you yet.'} />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {stacks.map((s) => (
            <Card key={s.name} className="flex flex-col">
              <div className="mb-2 flex items-center justify-between">
                <Link to={`/stacks/${s.name}`} className="text-base font-semibold text-cyan-300 hover:underline">
                  {s.name}
                </Link>
                <JobStatusPill status={s.last_deploy_status} />
              </div>
              <div className="mb-3 flex flex-wrap gap-1.5 text-xs text-slate-500">
                {s.trusted && <Badge tone="violet">trusted</Badge>}
                {s.allow_build && <Badge tone="amber">allow_build</Badge>}
                {s.auto_redeploy_cron ? <Badge tone="cyan">cron {s.auto_redeploy_cron}</Badge> : null}
                {!s.has_manifest && <Badge tone="rose">no manifest</Badge>}
                <span className="text-slate-600">last deploy {timeAgo(s.last_deployed_at)}</span>
              </div>
              <div className="flex items-center gap-2">
                <Link to={`/stacks/${s.name}`}><Button variant="secondary" className="text-xs">Open</Button></Link>
                {s.level !== 'view' && (
                  <Link to={`/stacks/${s.name}`}><Button className="text-xs">Deploy</Button></Link>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal open={createOpen} title="Create stack" onClose={() => setCreateOpen(false)} footer={<Button onClick={create} loading={loading}>Create</Button>}>
        <form onSubmit={create}>
          <label className="mb-1 block text-xs font-medium text-slate-400">Stack name (compose project name)</label>
          <Input required pattern="[a-z0-9][a-z0-9_-]*" title="lowercase letters, digits, - and _" value={name} onChange={(e: any) => setName(e.target.value)} className="w-full" />
        </form>
      </Modal>
    </div>
  );
}