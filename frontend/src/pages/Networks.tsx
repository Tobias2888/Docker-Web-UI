import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { Button, Card, Input, Modal, PageHeader, SortSelect, toast } from '../ui';
import { useSort } from '../hooks/useSort';

export default function Networks() {
  const { user } = useAuth();
  const canManage = user?.role === 'admin' || user?.role === 'global_operator';
  const [networks, setNetworks] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [driver, setDriver] = useState('bridge');
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState('');

  const { sortedItems: sortedNetworks, sortConfig, handleSort, getSortIndicator } = useSort(networks, { key: 'Name', direction: 'asc' });

  async function load() {
    try {
      const net = await api.get<any[]>('/api/networks');
      setNetworks(net);
    } catch {}
  }

  useEffect(() => {
    void load();
  }, []);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      await api.post('/api/networks', { name, driver, internal });
      setOpen(false);
      await load();
      toast('Network created', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function remove(id: string) {
    if (!confirm('Delete this network?')) return;
    setBusy(id);
    try {
      await api.del(`/api/networks/${id}`);
      await load();
      toast('Network deleted', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <div>
      <PageHeader title="Networks" action={canManage ? <Button onClick={() => setOpen(true)}>Create network</Button> : undefined} />
      <Card>
        {networks.length === 0 ? (
          <p className="text-sm text-slate-500">No networks.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">
                  <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                       onClick={() => handleSort('Name')}>
                    <span>Name</span>
                    <SortSelect key="Name" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                  </div>
                </th>
                <th className="pb-2">
                  <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                       onClick={() => handleSort('Driver')}>
                    <span>Driver</span>
                    <SortSelect key="Driver" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                  </div>
                </th>
                <th className="pb-2">
                  <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                       onClick={() => handleSort('Scope')}>
                    <span>Scope</span>
                    <SortSelect key="Scope" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                  </div>
                </th>
                <th className="pb-2">
                  <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                       onClick={() => handleSort('Containers')}>
                    <span>Containers</span>
                    <SortSelect key="Containers" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                  </div>
                </th>
                {canManage && <th className="pb-2 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {sortedNetworks.map((n) => (
                <tr key={n.Id} className="border-t border-slate-800">
                  <td className="py-2 font-medium text-slate-200">{n.Name}</td>
                  <td className="py-2 text-slate-400">{n.Driver}</td>
                  <td className="py-2 text-slate-500">{n.Scope}</td>
                  <td className="py-2 text-slate-500">{n.Containers ? Object.keys(n.Containers).length : 0}</td>
                  {canManage && (
                    <td className="py-2 text-right">
                      {n.Name !== 'bridge' && n.Name !== 'host' && n.Name !== 'none' && (
                        <Button variant="ghost" className="text-xs text-rose-400" loading={busy === n.Id} onClick={() => void remove(n.Id)}>
                          Delete
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Modal open={open} title="Create network" onClose={() => setOpen(false)} footer={<Button onClick={create} loading={busy === 'create'}>Create</Button>}>
        <form onSubmit={create} className="space-y-3">
          <div>
            <label className="mb-1 block text-xs text-slate-400">Name</label>
            <Input value={name} onChange={(e: any) => setName(e.target.value)} className="w-full" />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} className="h-4 w-4 accent-cyan-500" />
            Internal (no external connectivity)
          </label>
        </form>
      </Modal>
    </div>
  );
}