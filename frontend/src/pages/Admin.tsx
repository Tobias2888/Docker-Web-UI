import { useEffect, useState, type FormEvent } from 'react';
import { api, errorMessage, getCurrentEnv, timeAgo } from '../api';
import { confirmDialog } from '../confirm';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth';
import UserEditModal from '../UserEdit';
import { Badge, Button, Card, Field, Input, Modal, NotAdmin, PageHeader, PasswordInput, Select, toast } from '../ui';
import { isMcpToken } from './AiAgents';
import { AppBackups } from '../appBackups';
import { SelfUpdateCard } from '../selfUpdate';
import type { ApiToken, PublicUser, Role, StackSummary } from '../types';

const EMPTY_USER_FORM = { name: '', email: '', password: '', role: 'stack_member' as Role };
const TOKEN_SCOPES = ['manifest', 'deploy', 'down', 'status', 'logs'] as const;

const TABS = ['users', 'tokens', 'backups', 'updates'] as const;
type Tab = (typeof TABS)[number];

export default function Admin() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>(() => {
    const asked = new URLSearchParams(window.location.search).get('tab') as Tab;
    return TABS.includes(asked) ? asked : 'users';
  });
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [userOpen, setUserOpen] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [userForm, setUserForm] = useState(EMPTY_USER_FORM);
  const [tokenForm, setTokenForm] = useState({
    name: '',
    stackName: '',
    scopes: ['deploy', 'status'] as string[],
    expiresAt: ''
  });
  const [newToken, setNewToken] = useState('');
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState<PublicUser | null>(null);

  async function load() {
    try {
      const [u, t, s] = await Promise.all([
        api.get<{ users: PublicUser[] }>('/api/admin/users'),
        api.get<{ tokens: ApiToken[] }>('/api/admin/tokens'),
        api.get<{ stacks: StackSummary[] }>('/api/stacks')
      ]);
      setUsers(u.users);
      // AI-agent tokens are managed on their own tab.
      setTokens(t.tokens.filter((x) => !isMcpToken(x)));
      setStacks(s.stacks);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }

  const isAdmin = user?.role === 'admin';
  useEffect(() => {
    if (isAdmin) void load();
  }, [tab, isAdmin]);

  if (!user || !isAdmin) return <NotAdmin />;

  async function createUser(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      await api.post('/api/admin/users', userForm);
      setUserOpen(false);
      setUserForm(EMPTY_USER_FORM);
      await load();
      toast('User created', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function setUserActive(id: number, active: boolean) {
    setBusy(`user:${id}`);
    try {
      await api.put(`/api/admin/users/${id}`, { isActive: active });
      await load();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function deleteUser(id: number, label: string) {
    const ok = await confirmDialog({
      title: `Delete user ${label}?`,
      message: 'They are signed out and lose all access. This cannot be undone.',
      confirmLabel: 'Delete user'
    });
    if (!ok) return;
    setBusy(`user:${id}`);
    try {
      await api.del(`/api/admin/users/${id}`);
      await load();
      toast('User deleted', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function createToken(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      const r = await api.post<{ token: string }>('/api/admin/tokens', {
        name: tokenForm.name,
        stackName: tokenForm.stackName,
        environment: getCurrentEnv(),
        scopes: tokenForm.scopes,
        expiresAt: tokenForm.expiresAt ? new Date(tokenForm.expiresAt).toISOString() : null
      });
      setTokenOpen(false);
      setNewToken(r.token || '(no token returned)');
      await load();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function revokeToken(id: number, tokenName: string) {
    const ok = await confirmDialog({
      title: `Revoke token ${tokenName}?`,
      message: 'Anything using it (CI jobs, scripts) stops working immediately. This cannot be undone.',
      confirmLabel: 'Revoke token'
    });
    if (!ok) return;
    setBusy(`token:${id}`);
    try {
      await api.post(`/api/admin/tokens/${id}/revoke`);
      await load();
      toast('Token revoked', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <div>
      <PageHeader
        title="Administration"
        desc="Users, API tokens, backups and updates · who did what is under Activity"
      />
      <div className="mb-4 flex flex-wrap gap-2">
        {TABS.map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`rounded-md px-3 py-1.5 text-sm capitalize ${tab === t ? 'bg-cyan-600 text-white' : 'bg-slate-800 text-slate-300'}`}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === 'backups' && <AppBackups />}
      {tab === 'updates' && <SelfUpdateCard />}

      {tab === 'users' && (
        <Card title={`Users (${users.length})`} action={<Button onClick={() => setUserOpen(true)}>Create user</Button>}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">Name</th>
                <th className="pb-2">Email</th>
                <th className="pb-2">Role</th>
                <th className="pb-2">Status</th>
                <th className="pb-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className="border-t border-slate-800">
                  <td className="py-2 font-medium text-slate-200">{u.name}</td>
                  <td className="py-2 text-slate-400">{u.email}</td>
                  <td className="py-2">
                    <Badge tone="violet">{u.role}</Badge>
                  </td>
                  <td className="py-2">
                    <span className="flex gap-1">
                      {u.is_active ? <Badge tone="green">active</Badge> : <Badge tone="rose">disabled</Badge>}
                      {u.two_factor && (
                        <Badge tone="cyan" title="Two-factor authentication is on">
                          2FA
                        </Badge>
                      )}
                    </span>
                  </td>
                  <td className="py-2 text-right">
                    <div className="flex justify-end gap-1">
                      <Button
                        variant="ghost"
                        className="text-xs"
                        onClick={() => (u.id === user.id ? navigate('/profile') : setEditing(u))}
                      >
                        Edit
                      </Button>
                      {u.id !== user.id && (
                        <>
                          <Button
                            variant="ghost"
                            className="text-xs"
                            loading={busy === `user:${u.id}`}
                            onClick={() => void setUserActive(u.id, !u.is_active)}
                          >
                            {u.is_active ? 'Disable' : 'Enable'}
                          </Button>
                          <Button
                            variant="ghost"
                            className="text-xs text-rose-400"
                            loading={busy === `user:${u.id}`}
                            onClick={() => void deleteUser(u.id, u.name || u.email)}
                          >
                            Delete
                          </Button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {tab === 'tokens' && (
        <Card
          title={`API tokens (${tokens.length})`}
          action={<Button onClick={() => setTokenOpen(true)}>Create token</Button>}
        >
          {tokens.length === 0 && (
            <p className="text-sm text-slate-500">No tokens. Create one to call the external API.</p>
          )}
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">Name</th>
                <th className="pb-2">Stack</th>
                <th className="pb-2">Last used</th>
                <th className="pb-2">Scopes</th>
                <th className="pb-2">Expires</th>
                <th className="pb-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id} className="border-t border-slate-800">
                  <td className="py-2 font-medium text-slate-200">{t.name}</td>
                  <td className="py-2 text-slate-400">{t.stack_name ?? '—'}</td>
                  <td
                    className="whitespace-nowrap py-2 text-slate-400"
                    title={t.last_used_at ? new Date(t.last_used_at).toLocaleString() : undefined}
                  >
                    {timeAgo(t.last_used_at)}
                  </td>
                  <td className="py-2 text-xs text-slate-500">{(t.scopes ?? []).join(', ')}</td>
                  <td className="py-2 text-xs text-slate-500">
                    {t.expires_at ? new Date(t.expires_at).toLocaleDateString() : 'never'}
                  </td>
                  <td className="py-2 text-right">
                    {!t.revoked_at ? (
                      <Button
                        variant="ghost"
                        className="text-xs text-rose-400"
                        loading={busy === `token:${t.id}`}
                        onClick={() => void revokeToken(t.id, t.name)}
                      >
                        Revoke
                      </Button>
                    ) : (
                      <Badge tone="rose">revoked</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-3 text-xs text-slate-500">Tokens are shown once at creation. They are hashed at rest.</div>
        </Card>
      )}

      <UserEditModal target={editing} onClose={() => setEditing(null)} onSaved={() => void load()} />

      <Modal
        open={userOpen}
        title="Create user"
        onClose={() => setUserOpen(false)}
        footer={
          <Button type="submit" form="create-user-form" loading={busy === 'create'}>
            Create
          </Button>
        }
      >
        <form id="create-user-form" onSubmit={createUser} className="space-y-3 text-sm">
          <Field label="Name">
            <Input
              required
              maxLength={100}
              value={userForm.name}
              onChange={(e) => setUserForm({ ...userForm, name: e.target.value })}
              className="w-full"
            />
          </Field>
          <Field label="Email">
            <Input
              type="email"
              autoComplete="off"
              required
              maxLength={254}
              value={userForm.email}
              onChange={(e) => setUserForm({ ...userForm, email: e.target.value })}
              className="w-full"
            />
          </Field>
          <Field label="Password (min 12)">
            <PasswordInput
              required
              minLength={12}
              maxLength={200}
              autoComplete="new-password"
              value={userForm.password}
              onChange={(e) => setUserForm({ ...userForm, password: e.target.value })}
              className="w-full"
            />
          </Field>
          <Field label="Role">
            <Select
              value={userForm.role}
              onChange={(e) => setUserForm({ ...userForm, role: e.target.value as Role })}
              className="w-full"
            >
              <option value="stack_member">stack_member</option>
              <option value="global_operator">global_operator</option>
              <option value="global_auditor">global_auditor</option>
            </Select>
          </Field>
        </form>
      </Modal>

      <Modal
        open={tokenOpen}
        title="Create API token"
        onClose={() => setTokenOpen(false)}
        footer={
          <Button onClick={createToken} loading={busy === 'create'}>
            Create
          </Button>
        }
      >
        <form onSubmit={createToken} className="space-y-3 text-sm">
          <Field label="Name">
            <Input
              value={tokenForm.name}
              onChange={(e) => setTokenForm({ ...tokenForm, name: e.target.value })}
              className="w-full"
            />
          </Field>
          <Field label="Stack">
            <Select
              value={tokenForm.stackName}
              onChange={(e) => setTokenForm({ ...tokenForm, stackName: e.target.value })}
              className="w-full"
            >
              <option value="">Select…</option>
              {stacks.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Scopes">
            <div className="flex flex-wrap gap-3">
              {TOKEN_SCOPES.map((scope) => (
                <label key={scope} className="flex items-center gap-1.5 font-mono text-xs">
                  <input
                    type="checkbox"
                    checked={tokenForm.scopes.includes(scope)}
                    onChange={(e) =>
                      setTokenForm({
                        ...tokenForm,
                        scopes: e.target.checked
                          ? [...tokenForm.scopes, scope]
                          : tokenForm.scopes.filter((s) => s !== scope)
                      })
                    }
                    className="h-3.5 w-3.5 accent-cyan-500"
                  />
                  {scope}
                </label>
              ))}
            </div>
          </Field>
          <Field label="Expires at (optional)">
            <Input
              type="date"
              value={tokenForm.expiresAt}
              onChange={(e) => setTokenForm({ ...tokenForm, expiresAt: e.target.value })}
              className="w-full"
            />
          </Field>
        </form>
      </Modal>

      {newToken && (
        <Modal
          open={!!newToken}
          title="Token created — copy it now"
          onClose={() => setNewToken('')}
          footer={<Button onClick={() => setNewToken('')}>Done</Button>}
        >
          <p className="mb-2 text-sm text-slate-400">This is the only time the full token is shown:</p>
          <div className="break-all rounded-lg bg-slate-950 p-3 font-mono text-xs text-cyan-300">{newToken}</div>
        </Modal>
      )}
    </div>
  );
}
