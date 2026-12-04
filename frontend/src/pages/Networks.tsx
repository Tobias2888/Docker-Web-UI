import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, errorMessage } from '../api';
import { confirmDialog } from '../confirm';
import { usePermissions } from '../auth';
import { Button, Card, Field, Input, Modal, PageHeader, Select, SortableTh, toast, Spinner } from '../ui';
import { useSort } from '../hooks/useSort';
import type { NetworkSummary } from '../types';

/** Docker's default networks cannot be removed. */
const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none']);

interface Row {
  id: string;
  name: string;
  driver: string;
  scope: string;
  containers: number;
}

export default function Networks() {
  const { canManage } = usePermissions();
  const [networks, setNetworks] = useState<NetworkSummary[]>([]);
  // Until the first answer, an empty list means "loading", not "none".
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [driver, setDriver] = useState('bridge');
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState('');

  const rows = useMemo<Row[]>(
    () =>
      networks.map((n) => ({
        id: n.Id,
        name: n.Name,
        driver: n.Driver,
        scope: n.Scope,
        containers: Object.keys(n.Containers ?? {}).length
      })),
    [networks]
  );
  const { sortedItems, sort, handleSort } = useSort<Row>(rows, { key: 'name', direction: 'asc' });

  async function load() {
    try {
      setNetworks(await api.get<NetworkSummary[]>('/api/networks'));
      setLoadError('');
    } catch (e) {
      setLoadError(errorMessage(e));
    } finally {
      setLoaded(true);
    }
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
      setName('');
      setInternal(false);
      await load();
      toast('Network created', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function remove(id: string, networkName: string) {
    const ok = await confirmDialog({
      title: `Delete network ${networkName}?`,
      message: 'Containers can no longer attach to it. This cannot be undone.',
      confirmLabel: 'Delete network'
    });
    if (!ok) return;
    setBusy(id);
    try {
      await api.del(`/api/networks/${id}`);
      await load();
      toast('Network deleted', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  const th = (label: string, key: keyof Row) => (
    <SortableTh label={label} sortKey={key} sort={sort} onSort={handleSort} />
  );

  return (
    <div>
      <PageHeader
        title="Networks"
        action={canManage ? <Button onClick={() => setOpen(true)}>Create network</Button> : undefined}
      />
      <Card>
        {!loaded ? (
          <Spinner label="Loading networks…" />
        ) : loadError && networks.length === 0 ? (
          <p className="text-sm text-rose-400">{loadError}</p>
        ) : networks.length === 0 ? (
          <p className="text-sm text-slate-500">No networks.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                {th('Name', 'name')}
                {th('Driver', 'driver')}
                {th('Scope', 'scope')}
                {th('Containers', 'containers')}
                {canManage && <th className="pb-2 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {sortedItems.map((n) => (
                <tr key={n.id} className="border-t border-slate-800">
                  <td className="py-2 font-medium text-slate-200">{n.name}</td>
                  <td className="py-2 text-slate-400">{n.driver}</td>
                  <td className="py-2 text-slate-500">{n.scope}</td>
                  <td className="py-2 text-slate-500">{n.containers}</td>
                  {canManage && (
                    <td className="py-2 text-right">
                      {!BUILTIN_NETWORKS.has(n.name) && (
                        <Button
                          variant="ghost"
                          className="text-xs text-rose-400"
                          loading={busy === n.id}
                          onClick={() => void remove(n.id, n.name)}
                        >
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

      <Modal
        open={open}
        title="Create network"
        onClose={() => setOpen(false)}
        footer={
          <Button onClick={create} loading={busy === 'create'}>
            Create
          </Button>
        }
      >
        <form onSubmit={create} className="space-y-3">
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} className="w-full" />
          </Field>
          <Field label="Driver">
            <Select value={driver} onChange={(e) => setDriver(e.target.value)} className="w-full">
              <option value="bridge">bridge</option>
              <option value="overlay">overlay</option>
              <option value="macvlan">macvlan</option>
              <option value="ipvlan">ipvlan</option>
            </Select>
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={internal}
              onChange={(e) => setInternal(e.target.checked)}
              className="h-4 w-4 accent-cyan-500"
            />
            Internal (no external connectivity)
          </label>
        </form>
      </Modal>
    </div>
  );
}
