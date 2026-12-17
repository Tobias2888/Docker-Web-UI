import { useEffect, useState, type FormEvent } from 'react';
import { api, errorMessage, getCurrentEnv } from '../api';
import { confirmDialog } from '../confirm';
import { usePermissions } from '../auth';
import { Badge, Button, Card, Field, Input, Modal, NotAdmin, PageHeader, PasswordInput, Select, toast } from '../ui';
import type { InboundHook, InboundKind, OutboundHook, OutboundTarget, StackSummary } from '../types';

type Direction = 'inbound' | 'outbound';

interface HookForm {
  kind: InboundKind;
  name: string;
  stackName: string;
  secret: string;
  config: string;
  targetType: OutboundTarget;
  url: string;
  signingSecret: string;
  events: string;
  headers: string;
}

const EMPTY_FORM: HookForm = {
  kind: 'github',
  name: '',
  stackName: '',
  secret: '',
  config: '',
  targetType: 'generic',
  url: '',
  signingSecret: '',
  events: 'deploy.failed,container.unhealthy,container.crashed',
  headers: ''
};

/** Parses an optional JSON field from the form; throws a readable error for invalid JSON. */
function parseJsonField(label: string, value: string): Record<string, unknown> | undefined {
  if (!value.trim()) return undefined;
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

/** Events the server emits (keep in sync with EVENTS in backend notifications/dispatch.ts). */
const EVENTS = [
  'deploy.started',
  'deploy.succeeded',
  'deploy.failed',
  'deploy.skipped',
  'backup.failed',
  'backup.copy_failed',
  'container.unhealthy',
  'container.crashed',
  'test'
];

function inboundUrl(h: Pick<InboundHook, 'kind' | 'stack_name' | 'environment'>): string {
  if (h.kind === 'github') return `${location.origin}/api/v1/webhooks/github`;
  if (h.kind === 'dockerhub') return `${location.origin}/api/v1/webhooks/dockerhub?token=<token>`;
  const server = h.environment && h.environment !== 'local' ? `${h.environment}/` : '';
  return `${location.origin}/api/v1/webhooks/deploy/${server}${h.stack_name}`;
}

/** Shown once after creating an inbound hook whose secret or token the server generated. */
interface Created {
  kind: InboundKind;
  stackName: string;
  secret?: string;
  token?: string;
}

export default function Webhooks() {
  const { isAdmin } = usePermissions();
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [inbound, setInbound] = useState<InboundHook[]>([]);
  const [outbound, setOutbound] = useState<OutboundHook[]>([]);
  const [tab, setTab] = useState<Direction>('inbound');
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<HookForm>(EMPTY_FORM);
  const [busy, setBusy] = useState('');
  const [created, setCreated] = useState<Created | null>(null);

  const set = <K extends keyof HookForm>(key: K, value: HookForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  async function load() {
    try {
      const [s, i, o] = await Promise.all([
        api.get<{ stacks: StackSummary[] }>('/api/stacks'),
        api.get<{ hooks: InboundHook[] }>('/api/webhooks/inbound'),
        api.get<{ hooks: OutboundHook[] }>('/api/webhooks/outbound')
      ]);
      setStacks(s.stacks);
      setInbound(i.hooks);
      setOutbound(o.hooks);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }

  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      if (tab === 'inbound') {
        const r = await api.post<{ secret?: string; token?: string }>('/api/webhooks/inbound', {
          kind: form.kind,
          name: form.name,
          stackName: form.stackName,
          // The stack picker lists the stacks of the server selected in the sidebar.
          environment: getCurrentEnv(),
          secret: form.secret || undefined,
          config: parseJsonField('Config', form.config)
        });
        if (r.secret || r.token) setCreated({ kind: form.kind, stackName: form.stackName, ...r });
      } else {
        await api.post('/api/webhooks/outbound', {
          name: form.name,
          targetType: form.targetType,
          url: form.url,
          signingSecret: form.signingSecret || undefined,
          events: form.events
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          headers: parseJsonField('Headers', form.headers)
        });
      }
      setOpen(false);
      setForm(EMPTY_FORM);
      await load();
      toast('Webhook created', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function toggle(direction: Direction, id: number, enabled: boolean) {
    setBusy(`${direction}${id}`);
    try {
      await api.put(`/api/webhooks/${direction}/${id}`, { enabled });
      await load();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function remove(direction: Direction, id: number, name: string) {
    const ok = await confirmDialog({
      title: `Delete webhook ${name}?`,
      message:
        direction === 'inbound'
          ? 'Requests to its URL will be rejected from now on.'
          : 'Events will no longer be sent to this endpoint.',
      confirmLabel: 'Delete webhook'
    });
    if (!ok) return;
    setBusy(`${direction}${id}`);
    try {
      await api.del(`/api/webhooks/${direction}/${id}`);
      await load();
      toast('Webhook deleted', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function testOutbound(id: number) {
    setBusy(`test${id}`);
    try {
      const r = await api.post<{ status: 'success' | 'failed'; responseStatus: number | null }>(
        `/api/webhooks/outbound/${id}/test`
      );
      toast(
        r.status === 'success' ? `Delivered (HTTP ${r.responseStatus})` : 'Delivery failed — see deliveries log',
        r.status === 'success' ? 'success' : 'error'
      );
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  if (!isAdmin) return <NotAdmin />;

  const tabButton = (t: Direction, label: string) => (
    <button
      onClick={() => setTab(t)}
      className={`rounded-md px-3 py-1.5 text-sm ${tab === t ? 'bg-cyan-600 text-white' : 'bg-slate-800 text-slate-300'}`}
    >
      {label}
    </button>
  );
  const enabledBadge = (enabled: boolean) =>
    enabled ? <Badge tone="green">enabled</Badge> : <Badge tone="rose">disabled</Badge>;

  return (
    <div>
      <PageHeader
        title="Webhooks"
        desc="Inbound triggers (GitHub, Docker Hub, generic) and outbound notifications"
        action={
          <Button
            onClick={() => {
              setForm(EMPTY_FORM);
              setOpen(true);
            }}
          >
            Create webhook
          </Button>
        }
      />
      <div className="mb-4 flex flex-wrap gap-2">
        {tabButton('inbound', `Inbound (${inbound.length})`)}
        {tabButton('outbound', `Outbound (${outbound.length})`)}
      </div>

      {tab === 'inbound' ? (
        <div className="space-y-3">
          {inbound.length === 0 && (
            <Card>
              <p className="text-sm text-slate-500">No inbound webhooks.</p>
            </Card>
          )}
          {inbound.map((h) => (
            <Card key={h.id}>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Badge tone="violet">{h.kind}</Badge>
                  <span className="font-medium">{h.name}</span>
                  <span className="text-xs text-slate-500">
                    → {h.environment !== 'local' ? `${h.environment} / ` : ''}
                    {h.stack_name}
                  </span>
                  {enabledBadge(h.enabled)}
                </div>
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    className="text-xs"
                    loading={busy === `inbound${h.id}`}
                    onClick={() => void toggle('inbound', h.id, !h.enabled)}
                  >
                    {h.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  <Button
                    variant="ghost"
                    className="text-xs text-rose-400"
                    loading={busy === `inbound${h.id}`}
                    onClick={() => void remove('inbound', h.id, h.name)}
                  >
                    Delete
                  </Button>
                </div>
              </div>
              <div className="mb-1 rounded bg-slate-950 px-3 py-2 font-mono text-xs text-cyan-300">{inboundUrl(h)}</div>
              {h.kind === 'github' && h.config?.branch && (
                <div className="text-xs text-slate-500">Branch: {h.config.branch}</div>
              )}
              {h.kind === 'dockerhub' && h.config?.repo && (
                <div className="text-xs text-slate-500">Repository: {h.config.repo}</div>
              )}
              <div className="mt-2 text-xs text-slate-600">
                Secret {h.has_secret ? 'set' : 'not set'} · last triggered{' '}
                {h.last_triggered_at ? new Date(h.last_triggered_at).toLocaleString() : 'never'}
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <div className="space-y-3">
          {outbound.length === 0 && (
            <Card>
              <p className="text-sm text-slate-500">No outbound webhooks.</p>
            </Card>
          )}
          {outbound.map((h) => (
            <Card key={h.id}>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Badge tone="violet">{h.target_type}</Badge>
                  <span className="font-medium">{h.name}</span>
                  {enabledBadge(h.enabled)}
                </div>
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    className="text-xs"
                    loading={busy === `test${h.id}`}
                    onClick={() => void testOutbound(h.id)}
                  >
                    Test
                  </Button>
                  <Button
                    variant="ghost"
                    className="text-xs"
                    loading={busy === `outbound${h.id}`}
                    onClick={() => void toggle('outbound', h.id, !h.enabled)}
                  >
                    {h.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  <Button
                    variant="ghost"
                    className="text-xs text-rose-400"
                    loading={busy === `outbound${h.id}`}
                    onClick={() => void remove('outbound', h.id, h.name)}
                  >
                    Delete
                  </Button>
                </div>
              </div>
              <div className="text-sm text-slate-300">{h.url}</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {h.events.map((e) => (
                  <Badge key={e}>{e}</Badge>
                ))}
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal
        open={open}
        title={tab === 'inbound' ? 'Create inbound webhook' : 'Create outbound webhook'}
        onClose={() => setOpen(false)}
        footer={
          <Button onClick={save} loading={busy === 'create'}>
            Create
          </Button>
        }
      >
        <form onSubmit={save} className="space-y-3 text-sm">
          {tab === 'inbound' ? (
            <>
              <Field label="Type">
                <Select
                  value={form.kind}
                  onChange={(e) => set('kind', e.target.value as InboundKind)}
                  className="w-full"
                >
                  <option value="github">GitHub</option>
                  <option value="dockerhub">Docker Hub</option>
                  <option value="generic">Generic (token URL)</option>
                </Select>
              </Field>
              <Field label="Name">
                <Input value={form.name} onChange={(e) => set('name', e.target.value)} className="w-full" />
              </Field>
              <Field label="Stack">
                <Select value={form.stackName} onChange={(e) => set('stackName', e.target.value)} className="w-full">
                  <option value="">Select…</option>
                  {stacks.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </Field>
              {form.kind !== 'dockerhub' && (
                <Field label="Secret (min 16; leave empty to generate one)">
                  <PasswordInput
                    value={form.secret}
                    onChange={(e) => set('secret', e.target.value)}
                    className="w-full"
                    autoComplete="off"
                  />
                </Field>
              )}
              <Field label="Config (JSON)">
                <Input
                  value={form.config}
                  onChange={(e) => set('config', e.target.value)}
                  placeholder={
                    form.kind === 'dockerhub'
                      ? '{"repo":"org/image"}  (token is generated if not set)'
                      : form.kind === 'github'
                        ? '{"branch":"main"}'
                        : '{"env":{"KEY":"value"}}'
                  }
                  className="w-full font-mono"
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="Name">
                <Input value={form.name} onChange={(e) => set('name', e.target.value)} className="w-full" />
              </Field>
              <Field label="Target type">
                <Select
                  value={form.targetType}
                  onChange={(e) => set('targetType', e.target.value as OutboundTarget)}
                  className="w-full"
                >
                  <option value="generic">Generic (signed)</option>
                  <option value="discord">Discord</option>
                  <option value="slack">Slack</option>
                  <option value="telegram">Telegram</option>
                  <option value="ntfy">ntfy</option>
                </Select>
              </Field>
              <Field label="URL">
                <Input value={form.url} onChange={(e) => set('url', e.target.value)} className="w-full" />
              </Field>
              {form.targetType === 'generic' && (
                <Field label="Signing secret (optional, min 16)">
                  <PasswordInput
                    value={form.signingSecret}
                    onChange={(e) => set('signingSecret', e.target.value)}
                    className="w-full"
                    autoComplete="off"
                  />
                </Field>
              )}
              <Field label="Events (comma separated, or *)">
                <Input value={form.events} onChange={(e) => set('events', e.target.value)} className="w-full" />
              </Field>
              <p className="-mt-2 text-xs text-slate-500">Available: {EVENTS.join(', ')}</p>
              <Field label="Headers (JSON)">
                <Input
                  value={form.headers}
                  onChange={(e) => set('headers', e.target.value)}
                  className="w-full font-mono"
                />
              </Field>
            </>
          )}
        </form>
      </Modal>

      <Modal open={!!created} title="Webhook created" onClose={() => setCreated(null)}>
        {created && (
          <div className="space-y-3 text-sm">
            <p className="text-slate-300">Copy this {created.token ? 'token' : 'secret'} now: it is shown only once.</p>
            <div className="break-all rounded bg-slate-950 px-3 py-2 font-mono text-xs text-cyan-300">
              {created.token ?? created.secret}
            </div>
            <p className="text-slate-400">
              {created.kind === 'github' &&
                'In the GitHub repository: Settings → Webhooks → Add webhook, content type application/json, with this secret and the URL:'}
              {created.kind === 'dockerhub' && 'In Docker Hub: repository → Webhooks, with this URL (token included):'}
              {created.kind === 'generic' && 'Call this URL with POST and the header X-Stack-Token: <secret>:'}
            </p>
            <div className="break-all rounded bg-slate-950 px-3 py-2 font-mono text-xs text-cyan-300">
              {created.kind === 'dockerhub'
                ? inboundUrl({
                    kind: 'dockerhub',
                    stack_name: created.stackName,
                    environment: getCurrentEnv()
                  }).replace('<token>', created.token ?? '')
                : inboundUrl({ kind: created.kind, stack_name: created.stackName, environment: getCurrentEnv() })}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
