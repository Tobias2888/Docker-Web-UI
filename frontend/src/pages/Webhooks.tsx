import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, Input, Modal, PageHeader, toast } from '../ui';
import { NotAdmin } from './Registries';

export default function Webhooks() {
  const { user } = useAuth();
  const [stacks, setStacks] = useState<any[]>([]);
  const [inbound, setInbound] = useState<any[]>([]);
  const [outbound, setOutbound] = useState<any[]>([]);
  const [tab, setTab] = useState<'inbound' | 'outbound'>('inbound');
  const [open, setOpen] = useState(false);
  const [deliveries, setDeliveries] = useState<Record<number, any[]>>({});
  const [form, setForm] = useState<any>({});
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try {
      const [s, i, o] = await Promise.all([
        api.get<{ stacks: any[] }>('/api/stacks'),
        api.get<{ hooks: any[] }>('/api/webhooks/inbound'),
        api.get<{ hooks: any[] }>('/api/webhooks/outbound')
      ]);
      setStacks(s.stacks);
      setInbound(i.hooks);
      setOutbound(o.hooks);
    } catch {}
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function showDeliveries(id: number) {
    try {
      const r = await api.get<{ deliveries: any[] }>(`/api/webhooks/inbound/${id}/deliveries`);
      setDeliveries((p) => ({ ...p, [id]: r.deliveries }));
    } catch {}
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      if (tab === 'inbound') {
        await api.post('/api/webhooks/inbound', {
          kind: form.kind,
          name: form.name,
          stackName: form.stackName,
          secret: form.secret || undefined,
          config: form.config ? JSON.parse(form.config) : undefined
        });
      } else {
        await api.post('/api/webhooks/outbound', {
          name: form.name,
          targetType: form.targetType,
          url: form.url,
          signingSecret: form.signingSecret || undefined,
          events: form.events ? form.events.split(',').map((s: string) => s.trim()) : ['deploy.failed'],
          headers: form.headers ? JSON.parse(form.headers) : undefined
        });
      }
      setOpen(false);
      setForm({});
      await load();
      toast('Webhook created', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    }
  }

  async function testInbound(id: number) {
    setBusy(`i${id}`);
    try {
      const r = await api.post<{ ok: boolean; output: string }>(`/api/webhooks/inbound/${id}/test`);
      toast(r.ok ? 'Test triggered deploy' : (r.output || 'Test failed'), r.ok ? 'success' : 'error');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function toggles(kind: 'inbound' | 'outbound', id: number, enabled: boolean) {
    setBusy(`${kind}${id}`);
    try {
      if (kind === 'inbound') await api.put(`/api/webhooks/inbound/${id}`, { enabled });
      else await api.put(`/api/webhooks/outbound/${id}`, { enabled });
      await load();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function remove(kind: 'inbound' | 'outbound', id: number, name: string) {
    if (!confirm(`Delete webhook ${name}?`)) return;
    setBusy(`${kind}${id}`);
    try {
      if (kind === 'inbound') await api.del(`/api/webhooks/inbound/${id}`);
      else await api.del(`/api/webhooks/outbound/${id}`);
      await load();
      toast('Webhook deleted', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  if (user?.role !== 'admin') return <NotAdmin />;

  const inboundUrl = (h: any) => {
    if (h.kind === 'github') return `${location.origin}/api/v1/webhooks/github`;
    if (h.kind === 'dockerhub') return `${location.origin}/api/v1/webhooks/dockerhub`;
    return `${location.origin}/api/v1/webhooks/deploy/${h.stack_name}?token=${h.slug || '—'}`;
  };

  return (
    <div>
      <PageHeader
        title="Webhooks"
        desc="Inbound triggers (GitHub, Docker Hub, generic) and outbound notifications"
        action={
          <Button
            onClick={() => {
              setForm({ kind: 'github', targetType: 'generic', events: 'deploy.failed,scheduled.redeploy' });
              setOpen(true);
            }}
          >
            Create webhook
          </Button>
        }
      />
      <div className="mb-4 flex gap-2">
        <button onClick={() => setTab('inbound')} className={`rounded-md px-3 py-1.5 text-sm ${tab === 'inbound' ? 'bg-cyan-600 text-white' : 'bg-slate-800 text-slate-300'}`}>
          Inbound ({inbound.length})
        </button>
        <button onClick={() => setTab('outbound')} className={`rounded-md px-3 py-1.5 text-sm ${tab === 'outbound' ? 'bg-cyan-600 text-white' : 'bg-slate-800 text-slate-300'}`}>
          Outbound ({outbound.length})
        </button>
      </div>

      {tab === 'inbound' ? (
        <div className="space-y-3">
          {inbound.length === 0 && <Card><p className="text-sm text-slate-500">No inbound webhooks.</p></Card>}
          {inbound.map((h) => (
            <Card key={h.id}>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Badge tone="violet">{h.kind}</Badge>
                  <span className="font-medium">{h.name}</span>
                  <span className="text-xs text-slate-500">→ {h.stack_name}</span>
                  {h.enabled ? <Badge tone="green">enabled</Badge> : <Badge tone="rose">disabled</Badge>}
                </div>
                <div className="flex gap-1">
                  <Button variant="ghost" className="text-xs" loading={busy === `i${h.id}`} onClick={() => void testInbound(h.id)}>Test</Button>
                  <Button variant="ghost" className="text-xs" loading={busy === `inbound${h.id}`} onClick={() => void toggles('inbound', h.id, !h.enabled)}>{h.enabled ? 'Disable' : 'Enable'}</Button>
                  <Button variant="ghost" className="text-xs text-rose-400" loading={busy === `inbound${h.id}`} onClick={() => void remove('inbound', h.id, h.name)}>Delete</Button>
                </div>
              </div>
              <div className="mb-1 rounded bg-slate-950 px-3 py-2 font-mono text-xs text-cyan-300">{inboundUrl(h)}</div>
              {h.kind === 'github' && h.config?.repo && <div className="text-xs text-slate-500">Repo: {h.config.repo}</div>}
              {h.kind === 'dockerhub' && h.config?.repo && <div className="text-xs text-slate-500">Repository: {h.config.repo}/{h.config.image ?? '*'}</div>}
              <div className="mt-2 text-xs text-slate-600">Secret {h.has_secret ? 'set' : 'not set'} · last triggered {h.last_triggered_at ? new Date(h.last_triggered_at).toLocaleString() : 'never'}</div>
            </Card>
          ))}
        </div>
      ) : (
        <div className="space-y-3">
          {outbound.length === 0 && <Card><p className="text-sm text-slate-500">No outbound webhooks.</p></Card>}
          {outbound.map((h) => (
            <Card key={h.id}>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Badge tone="violet">{h.target_type}</Badge>
                  <span className="font-medium">{h.name}</span>
                  {h.enabled ? <Badge tone="green">enabled</Badge> : <Badge tone="rose">disabled</Badge>}
                </div>
                <div className="flex gap-1">
                  <Button variant="ghost" className="text-xs" loading={busy === `outbound${h.id}`} onClick={() => void toggles('outbound', h.id, !h.enabled)}>{h.enabled ? 'Disable' : 'Enable'}</Button>
                  <Button variant="ghost" className="text-xs text-rose-400" loading={busy === `outbound${h.id}`} onClick={() => void remove('outbound', h.id, h.name)}>Delete</Button>
                </div>
              </div>
              <div className="text-sm text-slate-300">{h.url}</div>
              <div className="mt-1 flex flex-wrap gap-1">{h.events.map((e: string) => <Badge key={e}>{e}</Badge>)}</div>
            </Card>
          ))}
        </div>
      )}

      <Modal
        open={open}
        title={tab === 'inbound' ? 'Create inbound webhook' : 'Create outbound webhook'}
        onClose={() => setOpen(false)}
        footer={<Button onClick={save} loading={busy}>Create</Button>}
      >
        <form onSubmit={save} className="space-y-3 text-sm">
          {tab === 'inbound' ? (
            <>
              <Field label="Type">
                <select value={form.kind} onChange={(e: any) => setForm({ ...form, kind: e.target.value })} className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5">
                  <option value="github">GitHub</option>
                  <option value="dockerhub">Docker Hub</option>
                  <option value="generic">Generic (token URL)</option>
                </select>
              </Field>
              <Field label="Name"><Input value={form.name} onChange={(e: any) => setForm({ ...form, name: e.target.value })} className="w-full" /></Field>
              <Field label="Stack">
                <select value={form.stackName} onChange={(e: any) => setForm({ ...form, stackName: e.target.value })} className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5">
                  <option value="">Select…</option>
                  {stacks.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
                </select>
              </Field>
              <Field label="Webhook secret (GitHub: HMAC, Docker Hub: direct trigger)"><Input value={form.secret ?? ''} onChange={(e: any) => setForm({ ...form, secret: e.target.value })} className="w-full" /></Field>
              <Field label="Config (JSON)"><Input value={form.config ?? ''} onChange={(e: any) => setForm({ ...form, config: e.target.value })} placeholder={'{"repo":"org/repo"}'} className="w-full font-mono" /></Field>
            </>
          ) : (
            <>
              <Field label="Name"><Input value={form.name} onChange={(e: any) => setForm({ ...form, name: e.target.value })} className="w-full" /></Field>
              <Field label="Target type">
                <select value={form.targetType} onChange={(e: any) => setForm({ ...form, targetType: e.target.value })} className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5">
                  <option value="generic">Generic (signed)</option>
                  <option value="discord">Discord</option>
                  <option value="slack">Slack</option>
                  <option value="telegram">Telegram</option>
                  <option value="ntfy">ntfy</option>
                </select>
              </Field>
              <Field label="URL"><Input value={form.url} onChange={(e: any) => setForm({ ...form, url: e.target.value })} className="w-full" /></Field>
              <Field label="Signing secret"><Input value={form.signingSecret ?? ''} onChange={(e: any) => setForm({ ...form, signingSecret: e.target.value })} className="w-full" /></Field>
              <Field label="Events (comma separated)"><Input value={form.events ?? ''} onChange={(e: any) => setForm({ ...form, events: e.target.value })} className="w-full" /></Field>
              <Field label="Headers (JSON)"><Input value={form.headers ?? ''} onChange={(e: any) => setForm({ ...form, headers: e.target.value })} className="w-full font-mono" /></Field>
            </>
          )}
        </form>
      </Modal>
    </div>
  );
}

function Field({ label, children }: { label: string; children: any }) {
  return (
    <div>
      <label className="mb-1 block text-xs text-slate-400">{label}</label>
      {children}
    </div>
  );
}