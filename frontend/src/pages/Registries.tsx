import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, Input, Modal, PageHeader, toast, EmptyState } from '../ui';

export default function Registries() {
  const { user } = useAuth();
  const [regs, setRegs] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: '', serverUrl: '', username: '', token: '', enabled: true });
  const [busy, setBusy] = useState('');

  async function load() {
    try {
      const r = await api.get<{ registries: any[] }>('/api/registries');
      setRegs(r.registries);
    } catch {}
  }

  useEffect(() => {
    void load();
  }, []);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      await api.post('/api/registries', form);
      setOpen(false);
      setForm({ name: '', serverUrl: '', username: '', token: '', enabled: true });
      await load();
      toast('Registry added', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function act(id: number, action: string) {
    setBusy(`${id}:${action}`);
    try {
      if (action === 'test') {
        const r = await api.post<{ ok: boolean }>(`/api/registries/${id}/test`);
        toast(r.ok ? 'Connection OK' : 'Connection failed', r.ok ? 'success' : 'error');
      } else if (action === 'toggle') {
        const r = await api.get<any>(`/api/registries/${id}`);
        const enabled = !r.enabled;
        await api.put(`/api/registries/${id}`, { enabled });
        toast(`Registry ${enabled ? 'enabled' : 'disabled'}`, 'info');
      }
      await load();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  if (user?.role !== 'admin') return <NotAdmin />;

  return (
    <div>
      <PageHeader title="Registries" desc="Image sources allowed for pulls. Credentials are AES-encrypted." action={<Button onClick={() => setOpen(true)}>Add registry</Button>} />
      <Card>
        {regs.length === 0 ? (
          <EmptyState title="No registries" hint="Public registries are allowed by default. Add custom registries to enable their images." />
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
                  <td className="py-2 text-slate-400">{r.username}</td>
                  <td className="py-2">
                    {r.enabled ? <Badge tone="green">enabled</Badge> : <Badge tone="rose">disabled</Badge>}
                    {r.last_verified_at && <span className="ml-1 text-xs text-slate-600">verified {new Date(r.last_verified_at).toLocaleDateString()}</span>}
                  </td>
                  <td className="py-2">
                    <div className="flex justify-end gap-1">
                      <Button variant="ghost" className="text-xs" loading={busy === `${r.id}:test`} onClick={() => void act(r.id, 'test')}>
                        Test
                      </Button>
                      <Button variant="ghost" className="text-xs" loading={busy === `${r.id}:toggle`} onClick={() => void act(r.id, 'toggle')}>
                        {r.enabled ? 'Disable' : 'Enable'}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Modal open={open} title="Add registry" onClose={() => setOpen(false)} footer={<Button onClick={create} loading={busy === 'create'}>Add</Button>}>
        <form onSubmit={create} className="space-y-3">
          <Field label="Display name">
            <Input value={form.name} onChange={(e: any) => setForm({ ...form, name: e.target.value })} className="w-full" />
          </Field>
          <Field label="Server URL">
            <Input value={form.serverUrl} onChange={(e: any) => setForm({ ...form, serverUrl: e.target.value })} placeholder="https://registry.example.com" className="w-full" />
          </Field>
          <Field label="Username">
            <Input value={form.username} onChange={(e: any) => setForm({ ...form, username: e.target.value })} className="w-full" />
          </Field>
          <Field label="Access token / password">
            <Input type="password" value={form.token} onChange={(e: any) => setForm({ ...form, token: e.target.value })} className="w-full" />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} className="h-4 w-4 accent-cyan-500" />
            Enabled
          </label>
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

export function NotAdmin() {
  return <Card className="text-center"><p className="text-sm text-slate-500">This section is only available to administrators.</p></Card>;
}