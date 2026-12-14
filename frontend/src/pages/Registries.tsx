import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { usePermissions } from '../auth';
import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Modal,
  NotAdmin,
  PageHeader,
  PasswordInput,
  toast,
  EmptyState
} from '../ui';
import type { Registry } from '../types';
import { confirmDialog } from '../confirm';

const EMPTY_FORM = { name: '', serverUrl: '', username: '', token: '' };

interface RegistryTemplate {
  id: string;
  name: string;
  /** Exactly what images are matched against, e.g. `ghcr.io/owner/app` → ghcr.io. */
  server: string;
  usernameHint: string;
  tokenLabel: string;
  tokenHint: string;
  /** Where to create the token. */
  tokenUrl?: string;
  badge: string;
  badgeClass: string;
}

const TEMPLATES: RegistryTemplate[] = [
  {
    id: 'dockerhub',
    name: 'Docker Hub',
    // docker.io (not index.docker.io): images without a registry prefix resolve to this host.
    server: 'docker.io',
    usernameHint: 'Your Docker Hub username',
    tokenLabel: 'Personal access token',
    tokenHint: 'Account settings → Personal access tokens, "Read-only" is enough for pulls.',
    tokenUrl: 'https://app.docker.com/settings/personal-access-tokens',
    badge: 'DH',
    badgeClass: 'bg-sky-500/15 text-sky-300'
  },
  {
    id: 'ghcr',
    name: 'GitHub',
    server: 'ghcr.io',
    usernameHint: 'Your GitHub username',
    tokenLabel: 'Personal access token (classic)',
    tokenHint: 'Needs the read:packages scope.',
    tokenUrl: 'https://github.com/settings/tokens/new?scopes=read:packages&description=Docker%20Web%20UI',
    badge: 'GH',
    badgeClass: 'bg-slate-500/20 text-slate-200'
  },
  {
    id: 'gitlab',
    name: 'GitLab',
    server: 'registry.gitlab.com',
    usernameHint: 'GitLab username, or the deploy token username',
    tokenLabel: 'Access token or deploy token',
    tokenHint: 'Needs the read_registry scope.',
    tokenUrl: 'https://gitlab.com/-/user_settings/personal_access_tokens',
    badge: 'GL',
    badgeClass: 'bg-orange-500/15 text-orange-300'
  },
  {
    id: 'quay',
    name: 'Quay.io',
    server: 'quay.io',
    usernameHint: 'Robot account name, e.g. myorg+puller',
    tokenLabel: 'Robot token',
    tokenHint: 'Organization → Robot accounts, with read access to the repositories.',
    badge: 'Q',
    badgeClass: 'bg-rose-500/15 text-rose-300'
  }
];

const CUSTOM: RegistryTemplate = {
  id: 'custom',
  name: 'Custom',
  server: '',
  usernameHint: '',
  tokenLabel: 'Access token / password',
  tokenHint: '',
  badge: '+',
  badgeClass: 'bg-cyan-500/15 text-cyan-300'
};

export default function Registries() {
  const { isAdmin } = usePermissions();
  const [regs, setRegs] = useState<Registry[]>([]);
  // ?add=registry.example.com: opened from a stack whose image is from there.
  const [searchParams, setSearchParams] = useSearchParams();
  const [suggested] = useState(() => searchParams.get('add') ?? '');
  const [open, setOpen] = useState(!!suggested);
  const [form, setForm] = useState({ ...EMPTY_FORM, name: suggested, serverUrl: suggested });
  const [template, setTemplate] = useState<RegistryTemplate>(CUSTOM);
  const [busy, setBusy] = useState('');

  async function load() {
    try {
      setRegs((await api.get<{ registries: Registry[] }>('/api/registries')).registries);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }

  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin]);

  // The dialog is open now; a reload should not bring it back.
  useEffect(() => {
    if (suggested) setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once
  }, []);

  const existingServers = new Set(regs.map((r) => r.server_url.toLowerCase()));

  function pickTemplate(t: RegistryTemplate) {
    setTemplate(t);
    // Replace name/server only if they are empty or still the previous template's values; keep credentials.
    setForm((f) => ({
      ...f,
      name: !f.name || f.name === template.name ? (t.id === 'custom' ? '' : t.name) : f.name,
      serverUrl: !f.serverUrl || f.serverUrl === template.server ? t.server : f.serverUrl
    }));
  }

  function openAdd() {
    setForm(EMPTY_FORM);
    setTemplate(CUSTOM);
    setOpen(true);
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      await api.post('/api/registries', form);
      setOpen(false);
      setForm(EMPTY_FORM);
      await load();
      toast('Registry added', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function act(reg: Registry, action: 'test' | 'toggle') {
    setBusy(`${reg.id}:${action}`);
    try {
      if (action === 'test') {
        await api.post(`/api/registries/${reg.id}/test`);
        toast(reg.has_token ? 'Login works' : 'The registry answers', 'success');
      } else {
        await api.put(`/api/registries/${reg.id}`, { enabled: !reg.enabled });
        toast(`Registry ${reg.enabled ? 'disabled' : 'enabled'}`, 'info');
      }
      await load();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function remove(reg: Registry) {
    setBusy(`${reg.id}:remove`);
    let usage: Array<{ stack: string; images: string[] }> = [];
    try {
      usage = (await api.get<{ usage: typeof usage }>(`/api/registries/${reg.id}/usage`)).usage;
    } catch {
      // usage is only informational; still allow removing
    }
    setBusy('');
    const ok = await confirmDialog({
      title: `Remove registry ${reg.name}?`,
      message: (
        <div className="space-y-2">
          <p>
            {reg.has_token ? (
              <>
                The saved login for <span className="font-mono text-slate-300">{reg.server_url}</span> is deleted:
                private images from there can no longer be pulled. Unless the registry is allowed by default, stacks
                that are not trusted can no longer use any of its images.
              </>
            ) : (
              <>
                Stacks that are not trusted can no longer use images from{' '}
                <span className="font-mono text-slate-300">{reg.server_url}</span>.
              </>
            )}
          </p>
          {usage.length > 0 && (
            <div className="rounded-md border border-amber-800/60 bg-amber-950/40 px-3 py-2 text-amber-200">
              <div className="mb-1 font-medium">
                Used by {usage.length === 1 ? '1 stack' : `${usage.length} stacks`}:
              </div>
              <ul className="space-y-0.5 text-xs">
                {usage.map((u) => (
                  <li key={u.stack}>
                    <span className="font-medium">{u.stack}</span>{' '}
                    <span className="font-mono text-amber-200/70">{u.images.join(', ')}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ),
      confirmLabel: 'Remove registry'
    });
    if (!ok) return;
    setBusy(`${reg.id}:remove`);
    try {
      await api.del(`/api/registries/${reg.id}`);
      await load();
      toast('Registry removed', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  if (!isAdmin) return <NotAdmin />;

  // The templates are allowed anyway: adding one only makes sense with a login.
  const complete =
    !!form.name.trim() &&
    !!form.serverUrl.trim() &&
    (form.username.trim() ? !!form.token : !form.token && template.id === 'custom');

  return (
    <div>
      <PageHeader
        title="Registries"
        desc="Where stacks may get their images from, besides the well-known public registries. Logins are stored encrypted."
        action={<Button onClick={openAdd}>Add registry</Button>}
      />
      <Card>
        {regs.length === 0 ? (
          <EmptyState
            title="No registries"
            hint="Docker Hub, GitHub, GitLab, Quay, Google and Amazon's public registry are always allowed. Add others here, or a login for private images."
          />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">Name</th>
                <th className="pb-2">Server</th>
                <th className="pb-2">Username</th>
                <th className="pb-2">Status</th>
                <th className="pb-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {regs.map((r) => (
                <tr key={r.id} className="border-t border-slate-800">
                  <td className="py-2 font-medium text-slate-200">{r.name}</td>
                  <td className="py-2 text-slate-400">{r.server_url}</td>
                  <td className="py-2 text-slate-400">{r.username ?? 'no login needed'}</td>
                  <td className="py-2">
                    {r.enabled ? <Badge tone="green">enabled</Badge> : <Badge tone="rose">disabled</Badge>}
                    {r.last_verified_at && (
                      <span className="ml-1 text-xs text-slate-600">
                        verified {new Date(r.last_verified_at).toLocaleDateString()}
                      </span>
                    )}
                  </td>
                  <td className="py-2">
                    <div className="flex justify-end gap-1">
                      <Button
                        variant="ghost"
                        className="text-xs"
                        loading={busy === `${r.id}:test`}
                        onClick={() => void act(r, 'test')}
                      >
                        Test
                      </Button>
                      <Button
                        variant="ghost"
                        className="text-xs"
                        loading={busy === `${r.id}:toggle`}
                        onClick={() => void act(r, 'toggle')}
                      >
                        {r.enabled ? 'Disable' : 'Enable'}
                      </Button>
                      <Button
                        variant="ghost"
                        className="text-xs text-rose-400"
                        loading={busy === `${r.id}:remove`}
                        onClick={() => void remove(r)}
                      >
                        Remove
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Modal
        open={open}
        title="Add registry"
        onClose={() => setOpen(false)}
        footer={
          <Button onClick={create} loading={busy === 'create'} disabled={!complete}>
            Add
          </Button>
        }
      >
        <form onSubmit={create} className="space-y-3">
          <div>
            <div className="mb-1.5 text-xs text-slate-400">Template</div>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
              {[...TEMPLATES, CUSTOM].map((t) => {
                const selected = template.id === t.id;
                const added = !!t.server && existingServers.has(t.server);
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => pickTemplate(t)}
                    title={added ? `${t.name} (already added)` : t.name}
                    className={`flex flex-col items-center gap-1 rounded-lg border px-1 py-2 text-center transition-colors ${
                      selected
                        ? 'border-cyan-500 bg-cyan-500/10'
                        : 'border-slate-700 bg-slate-950 hover:border-slate-500'
                    }`}
                  >
                    <span
                      className={`flex h-7 w-7 items-center justify-center rounded-md text-xs font-bold ${t.badgeClass}`}
                    >
                      {t.badge}
                    </span>
                    <span className="text-[11px] leading-tight text-slate-300">{t.name}</span>
                    {added && <span className="text-[10px] text-amber-400">added</span>}
                  </button>
                );
              })}
            </div>
          </div>
          <Field label="Display name">
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="w-full" />
          </Field>
          <Field label="Server URL">
            <Input
              value={form.serverUrl}
              onChange={(e) => setForm({ ...form, serverUrl: e.target.value })}
              placeholder="registry.example.com"
              className="w-full"
            />
          </Field>
          {template.id !== 'custom' && (
            <p className="-mt-1 text-xs text-slate-500">
              Images like <span className="font-mono text-slate-400">{template.server}/owner/app</span>
              {template.id === 'dockerhub' && (
                <>
                  {' '}
                  or <span className="font-mono text-slate-400">owner/app</span>
                </>
              )}{' '}
              will use these credentials.
            </p>
          )}
          {template.id === 'custom' && (
            <p className="text-xs text-slate-500">
              Leave username and token empty if the registry needs no login, as for{' '}
              <span className="font-mono text-slate-400">docker.n8n.io</span>.
            </p>
          )}
          <Field label={template.id === 'custom' ? 'Username (optional)' : 'Username'}>
            <Input
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
              placeholder={template.usernameHint}
              className="w-full"
            />
          </Field>
          <Field label={template.id === 'custom' ? `${template.tokenLabel} (optional)` : template.tokenLabel}>
            <PasswordInput
              value={form.token}
              onChange={(e) => setForm({ ...form, token: e.target.value })}
              className="w-full"
            />
          </Field>
          {(template.tokenHint || template.tokenUrl) && (
            <p className="-mt-1 text-xs text-slate-500">
              {template.tokenHint}{' '}
              {template.tokenUrl && (
                <a
                  href={template.tokenUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-cyan-400 hover:underline"
                >
                  Create one ↗
                </a>
              )}
            </p>
          )}
        </form>
      </Modal>
    </div>
  );
}
