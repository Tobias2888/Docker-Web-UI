import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, Input, Modal, PageHeader, SortSelect, toast } from '../ui';
import { useSort } from '../hooks/useSort';

export default function Volumes() {
  const { user } = useAuth();
  const canManage = user?.role === 'admin' || user?.role === 'global_operator';
  const [volumes, setVolumes] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState('');

  const { sortedItems: sortedVolumes, sortConfig, handleSort, getSortIndicator } = useSort(volumes, { key: 'CreatedAt', direction: 'desc' });

  async function load() {
    try {
      const r = await api.get<any[]>('/api/volumes');
      setVolumes(r ?? []);
    } catch (e) {
      console.error('Failed to load volumes:', e);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      await api.post('/api/volumes', { name });
      setOpen(false);
      setName('');
      await load();
      toast('Volume created', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function remove(name: string) {
    if (!confirm(`Delete volume ${name}?`)) return;
    setBusy(name);
    try {
      await api.del(`/api/volumes/${encodeURIComponent(name)}`);
      await load();
      toast('Volume deleted', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <div>
      <PageHeader title="Volumes" action={canManage ? <Button onClick={() => setOpen(true)}>Create volume</Button> : undefined} />
      <Card>
        {volumes.length === 0 ? (
          <p className="text-sm text-slate-500">No volumes.</p>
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
                       onClick={() => handleSort('size')}>
                    <span>Size</span>
                    <SortSelect key="size" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                  </div>
                </th>
                {canManage && <th className="pb-2">
                  <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                       onClick={() => handleSort('refCount')}>
                    <span>In Use</span>
                    <SortSelect key="refCount" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                  </div>
                </th>}
                {canManage && <th className="pb-2 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {sortedVolumes.map((v) => {
                const inUse = (v.refCount ?? 0) > 0;
                return (
                  <tr key={v.Name} className="border-t border-slate-800">
                    <td className="py-2 font-medium text-slate-200">{v.Name}</td>
                    <td className="py-2 text-slate-400">{v.Driver}</td>
                    <td className="py-2 text-slate-500">{v.size ? fmtSize(v.size) : '—'}</td>
                    {canManage && (
                      <td className="py-2">
                        {inUse && (
                          <Badge tone="amber" className="flex items-center gap-1">
                            <span className="relative flex h-2 w-2">
                              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                              <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                            </span>
                            {v.refCount} container{v.refCount !== 1 ? 's' : ''}
                          </Badge>
                        )}
                      </td>
                    )}
                    {canManage && (
                      <td className="py-2 text-right">
                        <Button variant="ghost" className="text-xs text-rose-400" loading={busy === v.Name} onClick={() => void remove(v.Name)} disabled={inUse} title={inUse ? 'Volume is in use by containers' : undefined}>
                          Delete
                        </Button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>

      <Modal open={open} title="Create volume" onClose={() => setOpen(false)} footer={<Button onClick={create} loading={busy === 'create'}>Create</Button>}>
        <form onSubmit={create}>
          <Input value={name} onChange={(e: any) => setName(e.target.value)} placeholder="my-volume" className="w-full" />
        </form>
      </Modal>
    </div>
  );
}

function fmtSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n > 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}