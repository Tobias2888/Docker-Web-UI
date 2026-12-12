/**
 * Servers (environments): the Docker hosts Docker Web UI manages. This server is always there; others are
 * reached over SSH with a key Docker Web UI generates (or one you paste) and a host key you confirm once.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { api, errorMessage } from '../api';
import { confirmDialog } from '../confirm';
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
  Spinner,
  Textarea,
  toast
} from '../ui';

interface AdminEnvironment {
  id: number;
  slug: string;
  name: string;
  kind: 'local' | 'ssh';
  enabled: boolean;
  /** Its container stats are read in the background (always for the local server). */
  backgroundStats: boolean;
  config: {
    host?: string;
    port?: number;
    username?: string;
    stacksDir?: string;
    dockerSocket?: string;
    hostKey?: string;
    publicKey?: string;
    publicHost?: string;
  };
  status: { state: 'connected' | 'connecting' | 'error'; error?: string };
  stacks: number;
}

interface ProbeResult {
  fingerprint: string | null;
  trusted: boolean;
  dockerVersion?: string;
  error?: string;
}

const EMPTY = {
  name: '',
  slug: '',
  host: '',
  port: '22',
  username: '',
  stacksDir: '',
  dockerSocket: '/var/run/docker.sock',
  publicHost: '',
  keyMode: 'generate' as 'generate' | 'paste',
  privateKey: ''
};

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);

function StatusBadge({ env }: { env: AdminEnvironment }) {
  if (!env.enabled) return <Badge>disabled</Badge>;
  if (env.status.state === 'connected') return <Badge tone="green">connected</Badge>;
  if (env.status.state === 'connecting') return <Badge tone="amber">connecting…</Badge>;
  return <Badge tone="rose">not connected</Badge>;
}

function Copyable({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2">
      <code className="min-w-0 flex-1 break-all rounded bg-slate-950 px-3 py-2 font-mono text-xs text-cyan-300">
        {text}
      </code>
      <Button
        variant="ghost"
        className="shrink-0 text-xs"
        onClick={() => void navigator.clipboard.writeText(text).then(() => toast('Copied', 'success'))}
      >
        Copy
      </Button>
    </div>
  );
}

export default function Environments() {
  const { isAdmin } = usePermissions();
  const [envs, setEnvs] = useState<AdminEnvironment[] | null>(null);
  /** STATS_INTERVAL_SECONDS; 0: nothing is read in the background. */
  const [statsInterval, setStatsInterval] = useState(2);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [slugTouched, setSlugTouched] = useState(false);
  const [busy, setBusy] = useState('');
  const [probes, setProbes] = useState<Record<number, ProbeResult>>({});
  /** SSH passwords typed for "Install key": kept only until the request is sent. */
  const [passwords, setPasswords] = useState<Record<number, string>>({});
  /** "Address for port links" being edited, per server. */
  const [linkEdits, setLinkEdits] = useState<Record<number, string>>({});

  const set = <K extends keyof typeof EMPTY>(k: K, v: (typeof EMPTY)[K]) => setForm((f) => ({ ...f, [k]: v }));

  async function load() {
    try {
      const r = await api.get<{ environments: AdminEnvironment[]; statsIntervalSeconds: number }>(
        '/api/admin/environments'
      );
      setEnvs(r.environments);
      setStatsInterval(r.statsIntervalSeconds);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }

  useEffect(() => {
    if (!isAdmin) return;
    void load();
    const t = setInterval(() => void load(), 10000);
    return () => clearInterval(t);
  }, [isAdmin]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      await api.post('/api/admin/environments', {
        name: form.name,
        slug: form.slug,
        host: form.host.trim(),
        port: Number(form.port) || 22,
        username: form.username.trim(),
        stacksDir: form.stacksDir.trim() || `/home/${form.username.trim()}/docker-web-ui/stacks`,
        dockerSocket: form.dockerSocket.trim() || '/var/run/docker.sock',
        ...(form.publicHost.trim() ? { publicHost: form.publicHost.trim() } : {}),
        ...(form.keyMode === 'paste' ? { privateKey: form.privateKey } : {})
      });
      setOpen(false);
      setForm(EMPTY);
      setSlugTouched(false);
      await load();
      toast('Server added: test the connection, trust the host key, then install the key', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function test(env: AdminEnvironment) {
    setBusy(`test${env.id}`);
    try {
      const r = await api.post<ProbeResult>(`/api/admin/environments/${env.id}/test`);
      setProbes((p) => ({ ...p, [env.id]: r }));
      if (r.error) toast(r.error, 'error');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function update(env: AdminEnvironment, patch: Record<string, unknown>, done: string) {
    setBusy(`update${env.id}`);
    try {
      await api.put(`/api/admin/environments/${env.id}`, patch);
      await load();
      toast(done, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function trust(env: AdminEnvironment, fingerprint: string) {
    const ok = await confirmDialog({
      title: `Trust the host key of ${env.config.host}?`,
      message: (
        <div className="space-y-2">
          <p>
            Only trust it if it matches the server's own key. On the server, run{' '}
            <code className="text-cyan-300">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> and compare:
          </p>
          <code className="block break-all rounded bg-slate-950 px-3 py-2 text-xs text-cyan-300">
            SHA256:{fingerprint}
          </code>
        </div>
      ),
      confirmLabel: 'Trust and connect',
      danger: false
    });
    if (!ok) return;
    await update(env, { hostKey: fingerprint }, `Trusted ${env.name}; connecting`);
    setProbes((p) => ({ ...p, [env.id]: { ...p[env.id], trusted: true } }));
  }

  async function installKey(env: AdminEnvironment) {
    const password = passwords[env.id] ?? '';
    setPasswords((p) => ({ ...p, [env.id]: '' }));
    setBusy(`key${env.id}`);
    try {
      await api.post(`/api/admin/environments/${env.id}/install-key`, { password });
      toast(`Key installed on ${env.config.host}; connecting`, 'success');
      await load();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function remove(env: AdminEnvironment) {
    const ok = await confirmDialog({
      title: `Remove ${env.name}?`,
      message: 'Docker Web UI stops managing this server. Nothing on the server itself is changed.',
      confirmLabel: 'Remove server'
    });
    if (!ok) return;
    setBusy(`update${env.id}`);
    try {
      await api.del(`/api/admin/environments/${env.id}`);
      await load();
      toast(`Removed ${env.name}`, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  if (!isAdmin) return <NotAdmin />;

  return (
    <div>
      <PageHeader
        title="Servers"
        desc="Docker hosts managed from here. Other servers are reached over SSH; nothing needs to be installed on them."
        action={<Button onClick={() => setOpen(true)}>Add server</Button>}
      />
      {!envs ? (
        <Spinner label="Loading servers…" />
      ) : (
        <div className="space-y-3">
          {envs.map((env) => {
            const probe = probes[env.id];
            const c = env.config;
            return (
              <Card key={env.id}>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-slate-100">{env.name}</span>
                    <span className="font-mono text-xs text-slate-500">{env.slug}</span>
                    <Badge tone="violet">{env.kind === 'local' ? 'this server' : 'SSH'}</Badge>
                    <StatusBadge env={env} />
                  </div>
                  {env.kind === 'ssh' && (
                    <div className="flex gap-1">
                      <Button
                        variant="ghost"
                        className="text-xs"
                        loading={busy === `test${env.id}`}
                        onClick={() => void test(env)}
                      >
                        Test connection
                      </Button>
                      <Button
                        variant="ghost"
                        className="text-xs"
                        loading={busy === `update${env.id}`}
                        onClick={() =>
                          void update(env, { enabled: !env.enabled }, env.enabled ? 'Disabled' : 'Enabled')
                        }
                      >
                        {env.enabled ? 'Disable' : 'Enable'}
                      </Button>
                      <Button
                        variant="ghost"
                        className="text-xs text-rose-400"
                        disabled={env.stacks > 0}
                        title={env.stacks ? 'Delete or move its stacks first' : undefined}
                        onClick={() => void remove(env)}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </div>

                {env.kind === 'ssh' && (
                  <div className="space-y-3 text-sm">
                    <div className="grid gap-x-6 gap-y-1 text-xs text-slate-400 sm:grid-cols-2">
                      <div>
                        Connection:{' '}
                        <span className="font-mono text-slate-300">
                          {c.username}@{c.host}:{c.port}
                        </span>
                      </div>
                      <div>
                        Stack folders: <span className="font-mono text-slate-300">{c.stacksDir}</span>
                      </div>
                      <div>
                        Docker socket: <span className="font-mono text-slate-300">{c.dockerSocket}</span>
                      </div>
                      <div className="sm:col-span-2">
                        Port links open:{' '}
                        {linkEdits[env.id] === undefined ? (
                          <>
                            <span className="font-mono text-slate-300">{c.publicHost || c.host}</span>{' '}
                            <button
                              type="button"
                              className="text-cyan-400 hover:underline"
                              onClick={() => setLinkEdits((l) => ({ ...l, [env.id]: c.publicHost ?? '' }))}
                            >
                              change
                            </button>
                          </>
                        ) : (
                          <form
                            className="inline-flex items-center gap-1"
                            onSubmit={(e) => {
                              e.preventDefault();
                              const publicHost = (linkEdits[env.id] ?? '').trim();
                              setLinkEdits(({ [env.id]: _done, ...rest }) => rest);
                              void update(env, { publicHost }, 'Saved');
                            }}
                          >
                            <Input
                              autoFocus
                              value={linkEdits[env.id]}
                              onChange={(e) => setLinkEdits((l) => ({ ...l, [env.id]: e.target.value }))}
                              placeholder={c.host}
                              className="w-48 py-0.5 font-mono text-xs"
                            />
                            <Button type="submit" variant="ghost" className="text-xs">
                              Save
                            </Button>
                          </form>
                        )}
                      </div>
                      <div>
                        Stacks: <span className="text-slate-300">{env.stacks}</span>
                      </div>
                      <div className="sm:col-span-2">
                        Host key:{' '}
                        {c.hostKey ? (
                          <span className="font-mono text-slate-300">SHA256:{c.hostKey}</span>
                        ) : (
                          <span className="text-amber-400">not confirmed yet: test the connection</span>
                        )}
                      </div>
                    </div>
                    <label className="flex cursor-pointer items-start gap-2 text-xs text-slate-300">
                      <input
                        type="checkbox"
                        className="mt-0.5 accent-cyan-500"
                        checked={env.backgroundStats}
                        disabled={busy === `update${env.id}` || statsInterval === 0}
                        onChange={(e) =>
                          void update(
                            env,
                            { backgroundStats: e.target.checked },
                            e.target.checked ? 'Usage is now read in the background' : 'Usage is read only while shown'
                          )
                        }
                      />
                      <span>
                        Read resource usage in the background
                        <span className="block text-slate-500">
                          {statsInterval === 0
                            ? 'Off for every server: STATS_INTERVAL_SECONDS is 0.'
                            : `So its usage charts are filled in when you open them and can go back in time. Asks this server's Docker for the stats of every running container every ${statsInterval} s, also while nobody looks. Otherwise only while a page shows them.`}
                        </span>
                      </span>
                    </label>
                    {env.enabled && env.status.state === 'error' && env.status.error && (
                      <p className="text-xs text-rose-400">{env.status.error}</p>
                    )}

                    {c.publicKey && env.enabled && env.status.state !== 'connected' && (
                      <div className="space-y-2 rounded-md border border-slate-800 px-3 py-2">
                        <p className="text-xs font-medium text-slate-300">Set up</p>
                        <p className={`text-xs ${c.hostKey ? 'text-slate-500 line-through' : 'text-slate-400'}`}>
                          1. Test the connection and trust the host key.
                        </p>
                        <p className="text-xs text-slate-400">
                          2. Let Docker Web UI log in as <span className="font-mono">{c.username}</span> (who also needs
                          access to Docker, e.g. the docker group), either with the user's password, once:
                        </p>
                        <form
                          className="flex flex-wrap items-center gap-2"
                          onSubmit={(e) => {
                            e.preventDefault();
                            void installKey(env);
                          }}
                        >
                          <PasswordInput
                            value={passwords[env.id] ?? ''}
                            onChange={(e) => setPasswords((p) => ({ ...p, [env.id]: e.target.value }))}
                            placeholder={c.hostKey ? `Password of ${c.username}` : 'Trust the host key first'}
                            disabled={!c.hostKey}
                            autoComplete="off"
                            className="w-64"
                          />
                          <Button
                            type="submit"
                            className="text-xs"
                            disabled={!c.hostKey || !passwords[env.id]}
                            loading={busy === `key${env.id}`}
                          >
                            Install key
                          </Button>
                          <span className="text-xs text-slate-500">used for this one login, never stored</span>
                        </form>
                        <p className="text-xs text-slate-400">or by running this on the server yourself:</p>
                        <Copyable
                          text={`mkdir -p ~/.ssh && echo '${c.publicKey}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`}
                        />
                      </div>
                    )}

                    {probe && (
                      <div className="rounded-md border border-slate-800 bg-slate-950 px-3 py-2 text-xs">
                        {probe.fingerprint && (
                          <div className="text-slate-400">
                            Host key: <span className="font-mono text-slate-200">SHA256:{probe.fingerprint}</span>{' '}
                            {probe.trusted ? (
                              <Badge tone="green">trusted</Badge>
                            ) : c.hostKey ? (
                              <Badge tone="rose">does not match the trusted key</Badge>
                            ) : (
                              <Badge tone="amber">not trusted yet</Badge>
                            )}
                          </div>
                        )}
                        {probe.dockerVersion && (
                          <div className="text-emerald-400">Docker {probe.dockerVersion} reachable</div>
                        )}
                        {probe.error && <div className="text-rose-400">{probe.error}</div>}
                        {probe.fingerprint && !probe.trusted && (
                          <Button
                            className="mt-2 text-xs"
                            loading={busy === `update${env.id}`}
                            onClick={() => void trust(env, probe.fingerprint!)}
                          >
                            Trust this host key
                          </Button>
                        )}
                      </div>
                    )}

                    {c.publicKey && c.hostKey && (
                      <details className="text-xs text-slate-500">
                        <summary className="cursor-pointer">Public key</summary>
                        <div className="mt-1">
                          <Copyable text={c.publicKey} />
                        </div>
                      </details>
                    )}
                  </div>
                )}
                {env.kind === 'local' && (
                  <p className="text-xs text-slate-500">
                    The server Docker Web UI runs on · {env.stacks} stack{env.stacks === 1 ? '' : 's'} ·{' '}
                    {statsInterval > 0
                      ? `resource usage read in the background every ${statsInterval} s`
                      : 'resource usage read only while shown (STATS_INTERVAL_SECONDS=0)'}
                  </p>
                )}
              </Card>
            );
          })}
        </div>
      )}

      <Modal
        open={open}
        title="Add server"
        onClose={() => setOpen(false)}
        footer={
          <Button type="submit" form="env-form" loading={busy === 'create'}>
            Add
          </Button>
        }
      >
        <form id="env-form" onSubmit={create} className="space-y-3 text-sm">
          <Field label="Name">
            <Input
              required
              value={form.name}
              onChange={(e) => {
                set('name', e.target.value);
                if (!slugTouched) set('slug', slugify(e.target.value));
              }}
              placeholder="Home server"
              className="w-full"
            />
          </Field>
          <Field label="Short name (used in URLs)">
            <Input
              required
              pattern="[a-z0-9][a-z0-9_-]{0,63}"
              value={form.slug}
              onChange={(e) => {
                setSlugTouched(true);
                set('slug', e.target.value);
              }}
              placeholder="home"
              className="w-full font-mono"
            />
          </Field>
          <div className="grid gap-2 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <Field label="Host">
                <Input
                  required
                  value={form.host}
                  onChange={(e) => set('host', e.target.value)}
                  placeholder="192.168.1.20"
                  className="w-full font-mono"
                />
              </Field>
            </div>
            <Field label="SSH port">
              <Input
                type="number"
                min={1}
                max={65535}
                value={form.port}
                onChange={(e) => set('port', e.target.value)}
                className="w-full"
              />
            </Field>
          </div>
          <Field label="SSH user (needs access to Docker)">
            <Input
              required
              value={form.username}
              onChange={(e) => set('username', e.target.value)}
              placeholder="deploy"
              className="w-full font-mono"
              autoComplete="off"
            />
          </Field>
          <Field label="Folder for stack files on that server">
            <Input
              value={form.stacksDir}
              onChange={(e) => set('stacksDir', e.target.value)}
              placeholder={`/home/${form.username || '<user>'}/docker-web-ui/stacks`}
              className="w-full font-mono"
            />
          </Field>
          <Field label="Docker socket on that server">
            <Input
              value={form.dockerSocket}
              onChange={(e) => set('dockerSocket', e.target.value)}
              className="w-full font-mono"
            />
          </Field>
          <Field label="Address for port links (optional)">
            <Input
              value={form.publicHost}
              onChange={(e) => set('publicHost', e.target.value)}
              placeholder={form.host || 'the host above'}
              className="w-full font-mono"
            />
          </Field>
          <Field label="SSH key">
            <div className="space-y-1">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  className="accent-cyan-500"
                  checked={form.keyMode === 'generate'}
                  onChange={() => set('keyMode', 'generate')}
                />
                Generate a new key (recommended)
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  className="accent-cyan-500"
                  checked={form.keyMode === 'paste'}
                  onChange={() => set('keyMode', 'paste')}
                />
                Use an existing private key (without passphrase)
              </label>
            </div>
          </Field>
          {form.keyMode === 'paste' && (
            <Textarea
              required
              rows={5}
              value={form.privateKey}
              onChange={(e) => set('privateKey', e.target.value)}
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              className="w-full font-mono text-xs"
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </form>
      </Modal>
    </div>
  );
}
