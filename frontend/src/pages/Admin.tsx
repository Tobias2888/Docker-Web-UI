import { useEffect, useState, type FormEvent } from 'react';
import { api, timeAgo, short } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, Input, Modal, PageHeader, Select, toast } from '../ui';
import { NotAdmin } from './Registries';

export default function Admin() {
  const { user } = useAuth();
  const [tab, setTab] = useState<'users' | 'tokens' | 'audit'>('users');
  const [users, setUsers] = useState<any[]>([]);
  const [tokens, setTokens] = useState<any[]>([]);
  const [audit, setAudit] = useState<any[]>([]);
  const [stacks, setStacks] = useState<any[]>([]);
  const [userOpen, setUserOpen] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [userForm, setUserForm] = useState({ name: '', email: '', password: '', role: 'stack_member' });
  const [tokenForm, setTokenForm] = useState({ name: '', stackName: '', scopes: 'deploy,status', expiresAt: '' });
  const [newToken, setNewToken] = useState('');
  const [busy, setBusy] = useState('');

  async function load() {
    try {
      const [u, t, a, s] = await Promise.all([
        api.get<{ users: any[] }>('/api/admin/users'),
        api.get<{ tokens: any[] }>('/api/admin/tokens'),
        api.get<{ entries: any[] }>('/api/admin/audit?limit=150'),
        api.get<{ stacks: any[] }>('/api/stacks')
      ]);
      setUsers(u.users);
      setTokens(t.tokens);
      setAudit(a.entries);
      setStacks(s.stacks);
    } catch {}
  }

  useEffect(() => {
    void load();
  }, [tab]);

  if (user?.role !== 'admin') return <NotAdmin />;

  async function createUser(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      await api.post('/api/admin/users', userForm);
      setUserOpen(false);
      setUserForm({ name: '', email: '', password: '', role: 'stack_member' });
      await load();
      toast('User created', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function setUserActive(id: string, active: boolean) {
    setBusy(id);
    try {
      await api.put(`/api/admin/users/${id}`, { isActive: active });
      await load();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function deleteUser(id: string) {
    if (!confirm('Delete this user?')) return;
    setBusy(id);
    try {
      await api.del(`/api/admin/users/${id}`);
      await load();
      toast('User deleted', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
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
        scopes: tokenForm.scopes.split(',').map((s) => s.trim()).filter(Boolean),
        expiresAt: tokenForm.expiresAt ? new Date(tokenForm.expiresAt).toISOString() : null
      });
      setTokenOpen(false);
      setNewToken(r.token || '(no token returned)');
      await load();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function revokeToken(id: number) {
    if (!confirm('Revoke this token? This cannot be undone.')) return;
    setBusy(String(id));
    try {
      await api.post(`/api/admin/tokens/${id}/revoke`);
      await load();
      toast('Token revoked', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <div>
      <PageHeader title="Administration" desc="Users, API tokens, and audit log" />
      <div className="mb-4 flex gap-2">
        {(['users', 'tokens', 'audit'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`rounded-md px-3 py-1.5 text-sm capitalize ${tab === t ? 'bg-cyan-600 text-white' : 'bg-slate-800 text-slate-300'}`}>
            {t}
          </button>
        ))}
      </div>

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
                  <td className="py-2"><Badge tone="violet">{u.role}</Badge></td>
                  <td className="py-2">{u.is_active ? <Badge tone="green">active</Badge> : <Badge tone="rose">disabled</Badge>}</td>
                  <td className="py-2 text-right">
                    {u.id !== user.id && (
                      <div className="flex justify-end gap-1">
                        <Button variant="ghost" className="text-xs" loading={busy === u.id} onClick={() => void setUserActive(u.id, !u.is_active)}>
                          {u.is_active ? 'Disable' : 'Enable'}
                        </Button>
                        <Button variant="ghost" className="text-xs text-rose-400" loading={busy === u.id} onClick={() => void deleteUser(u.id)}>Delete</Button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {tab === 'tokens' && (
        <Card title={`API tokens (${tokens.length})`} action={<Button onClick={() => setTokenOpen(true)}>Create token</Button>}>
          {tokens.length === 0 && <p className="text-sm text-slate-500">No tokens. Create one to call the external API.</p>}
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">Name</th>
                <th className="pb-2">Stack</th>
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
                  <td className="py-2 text-xs text-slate-500">{(t.scopes ?? []).join(', ')}</td>
                  <td className="py-2 text-xs text-slate-500">{t.expires_at ? new Date(t.expires_at).toLocaleDateString() : 'never'}</td>
                  <td className="py-2 text-right">
                    {!t.revoked_at ? (
                      <Button variant="ghost" className="text-xs text-rose-400" loading={busy === t.id} onClick={() => void revokeToken(t.id)}>Revoke</Button>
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

      {tab === 'audit' && (
        <Card title="Audit log">
          <div className="max-h-[70vh] overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-slate-900">
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="pb-2">Time</th>
                  <th className="pb-2">Actor</th>
                  <th className="pb-2">Action</th>
                  <th className="pb-2">Resource</th>
                  <th className="pb-2">IP</th>
                </tr>
              </thead>
              <tbody>
                {audit.map((a) => (
                  <tr key={a.id} className="border-t border-slate-800">
                    <td className="py-1.5 whitespace-nowrap text-xs text-slate-500">{timeAgo(a.created_at)}</td>
                    <td className="py-1.5 text-xs text-slate-400">{a.actor_label ?? a.actor_type}</td>
                    <td className="py-1.5"><Badge tone="cyan">{a.action}</Badge></td>
                    <td className="py-1.5 text-xs text-slate-400">{a.resource ?? ''} {a.resource_id ?? ''}</td>
                    <td className="py-1.5 text-xs text-slate-600">{a.ip ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal open={userOpen} title="Create user" onClose={() => setUserOpen(false)} footer={<Button onClick={createUser} loading={busy === 'create'}>Create</Button>}>
        <form onSubmit={createUser} className="space-y-3 text-sm">
          <Field label="Name"><Input value={userForm.name} onChange={(e: any) => setUserForm({ ...userForm, name: e.target.value })} className="w-full" /></Field>
          <Field label="Email"><Input type="email" value={userForm.email} onChange={(e: any) => setUserForm({ ...userForm, email: e.target.value })} className="w-full" /></Field>
          <Field label="Password (min 12)"><Input type="password" value={userForm.password} onChange={(e: any) => setUserForm({ ...userForm, password: e.target.value })} className="w-full" /></Field>
          <Field label="Role">
            <Select value={userForm.role} onChange={(e: any) => setUserForm({ ...userForm, role: e.target.value })} className="w-full">
              <option value="stack_member">stack_member</option>
              <option value="global_operator">global_operator</option>
              <option value="global_auditor">global_auditor</option>
            </Select>
          </Field>
        </form>
      </Modal>

      <Modal open={tokenOpen} title="Create API token" onClose={() => setTokenOpen(false)} footer={<Button onClick={createToken} loading={busy === 'create'}>Create</Button>}>
        <form onSubmit={createToken} className="space-y-3 text-sm">
          <Field label="Name"><Input value={tokenForm.name} onChange={(e: any) => setTokenForm({ ...tokenForm, name: e.target.value })} className="w-full" /></Field>
          <Field label="Stack">
            <Select value={tokenForm.stackName} onChange={(e: any) => setTokenForm({ ...tokenForm, stackName: e.target.value })} className="w-full">
              <option value="">Select…</option>
              {stacks.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="Scopes (comma separated)"><Input value={tokenForm.scopes} onChange={(e: any) => setTokenForm({ ...tokenForm, scopes: e.target.value })} className="w-full font-mono" /></Field>
          <Field label="Expires at (optional)"><Input type="date" value={tokenForm.expiresAt} onChange={(e: any) => setTokenForm({ ...tokenForm, expiresAt: e.target.value })} className="w-full" /></Field>
        </form>
      </Modal>

      {newToken && (
        <Modal open={!!newToken} title="Token created — copy it now" onClose={() => setNewToken('')} footer={<Button onClick={() => setNewToken('')}>Done</Button>}>
          <p className="mb-2 text-sm text-slate-400">This is the only time the full token is shown:</p>
          <div className="break-all rounded-lg bg-slate-950 p-3 font-mono text-xs text-cyan-300">{newToken}</div>
        </Modal>
      )}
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