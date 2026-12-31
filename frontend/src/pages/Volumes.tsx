import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorMessage, fmtSize } from '../api';
import { activeUsers, RestoreModal, VolumeBackupActions } from '../volumeBackup';
import { confirmDialog } from '../confirm';
import { usePermissions } from '../auth';
import {
  Button,
  Card,
  Input,
  Modal,
  PageHeader,
  SortableTh,
  toast,
  Spinner,
  UsedByBadge,
  usingContainers
} from '../ui';
import { useSort } from '../hooks/useSort';
import {
  BulkList,
  plural,
  runBulk,
  SelectAllTh,
  SelectionBar,
  SelectTd,
  selectedRowClass,
  useSelection
} from '../selection';
import type { ContainerSummary, VolumeSummary } from '../types';

export default function Volumes() {
  const { canManage } = usePermissions();
  const [volumes, setVolumes] = useState<VolumeSummary[]>([]);
  /** For "which containers use this volume"; null if they could not be loaded. */
  const [containers, setContainers] = useState<ContainerSummary[] | null>(null);
  // Until the first answer, an empty list means "loading", not "none".
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  /** Stack admins get no more than the files of their stacks' volumes. */
  const anyActions = canManage || volumes.some((v) => v.files);
  const [busy, setBusy] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  /** "Restore backup" dialog (into a new volume). */
  const [restoring, setRestoring] = useState(false);
  // `?volume=<name>`: links from containers and stacks point at one volume.
  const [searchParams] = useSearchParams();
  const highlighted = searchParams.get('volume');
  const highlightRef = useRef<HTMLTableRowElement | null>(null);

  const { sortedItems, sort, handleSort } = useSort<VolumeSummary>(volumes, { key: 'CreatedAt', direction: 'desc' });
  const sel = useSelection(
    volumes,
    (v) => v.Name,
    (v) => v.refCount === 0
  );

  async function load() {
    try {
      const [vols, cs] = await Promise.all([
        api.get<VolumeSummary[]>('/api/volumes'),
        api.get<ContainerSummary[]>('/api/containers').catch(() => null)
      ]);
      setVolumes(vols);
      setContainers(cs);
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

  useEffect(() => {
    if (loaded && highlighted) highlightRef.current?.scrollIntoView({ block: 'center' });
  }, [loaded, highlighted]);

  const runningUsers = (volumeName: string) => activeUsers(containers ?? [], volumeName);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy('create');
    try {
      await api.post('/api/volumes', { name: name || undefined });
      setOpen(false);
      setName('');
      await load();
      toast('Volume created', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function remove(volumeName: string) {
    const ok = await confirmDialog({
      title: `Delete volume ${volumeName}?`,
      message: 'All data stored in this volume is permanently lost.',
      confirmLabel: 'Delete volume'
    });
    if (!ok) return;
    setBusy(volumeName);
    try {
      await api.del(`/api/volumes/${encodeURIComponent(volumeName)}`);
      await load();
      toast('Volume deleted', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function removeSelected() {
    const targets = sel.selectedItems;
    if (targets.length === 0) return;
    const ok = await confirmDialog({
      title: `Delete ${plural(targets.length, 'volume')}?`,
      message: (
        <BulkList intro="All data stored in these volumes is permanently lost." names={targets.map((v) => v.Name)} />
      ),
      confirmLabel: `Delete ${plural(targets.length, 'volume')}`
    });
    if (!ok) return;
    setBulkBusy(true);
    await runBulk(targets, (v) => api.del(`/api/volumes/${encodeURIComponent(v.Name)}`), {
      label: (v) => v.Name,
      done: (n) => `${plural(n, 'volume')} deleted`,
      failed: (n) => `Could not delete ${plural(n, 'volume')}`
    });
    setBulkBusy(false);
    sel.clear();
    await load();
  }

  const th = (label: string, key: keyof VolumeSummary, className?: string) => (
    <SortableTh label={label} sortKey={key} sort={sort} onSort={handleSort} className={className} />
  );

  return (
    <div>
      <PageHeader
        title="Volumes"
        action={
          canManage ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => setRestoring(true)}>
                Restore backup
              </Button>
              <Button onClick={() => setOpen(true)}>Create volume</Button>
            </div>
          ) : undefined
        }
      />
      <Card>
        {!loaded ? (
          <Spinner label="Loading volumes…" />
        ) : loadError && volumes.length === 0 ? (
          <p className="text-sm text-rose-400">{loadError}</p>
        ) : volumes.length === 0 ? (
          <p className="text-sm text-slate-500">No volumes.</p>
        ) : (
          <>
            {canManage && (
              <SelectionBar
                sel={sel}
                busy={bulkBusy}
                summary={
                  sel.selectedItems.some((v) => v.size > 0)
                    ? fmtSize(sel.selectedItems.reduce((n, v) => n + Math.max(v.size, 0), 0))
                    : undefined
                }
              >
                <Button variant="danger" className="text-xs" loading={bulkBusy} onClick={() => void removeSelected()}>
                  Delete selected
                </Button>
              </SelectionBar>
            )}
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  {canManage && <SelectAllTh sel={sel} noun="volumes not in use" disabled={bulkBusy} />}
                  {th('Name', 'Name')}
                  {th('Driver', 'Driver', 'hidden sm:table-cell')}
                  {th('Size', 'size', 'hidden sm:table-cell')}
                  {th('In use', 'refCount')}
                  {anyActions && <th className="pb-2 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {sortedItems.map((v) => {
                  const inUse = v.refCount > 0;
                  return (
                    <tr
                      key={v.Name}
                      ref={v.Name === highlighted ? highlightRef : undefined}
                      className={`border-t border-slate-800 ${selectedRowClass(sel.isSelected(v.Name))} ${
                        v.Name === highlighted ? 'bg-cyan-500/10' : ''
                      }`}
                    >
                      {canManage && (
                        <SelectTd
                          sel={sel}
                          id={v.Name}
                          label={v.Name}
                          reason={inUse ? 'Volume is in use by containers' : undefined}
                          disabled={bulkBusy}
                        />
                      )}
                      <td className="break-all py-2 font-medium text-slate-200">
                        {v.files ? (
                          <Link
                            to={`/volumes/${encodeURIComponent(v.Name)}/files`}
                            title="Browse and edit the volume's files"
                            className="text-cyan-300 hover:underline"
                          >
                            {v.Name}
                          </Link>
                        ) : (
                          v.Name
                        )}
                      </td>
                      <td className="hidden py-2 text-slate-400 sm:table-cell">{v.Driver}</td>
                      <td className="hidden py-2 text-slate-500 sm:table-cell">{v.size > 0 ? fmtSize(v.size) : '—'}</td>
                      <td className="py-2">
                        {inUse && (
                          <UsedByBadge
                            count={v.refCount}
                            containers={
                              containers &&
                              usingContainers(containers, (c) =>
                                (c.Mounts ?? []).some((m) => m.Type === 'volume' && m.Name === v.Name)
                              )
                            }
                          />
                        )}
                      </td>
                      {anyActions && (
                        <td className="whitespace-nowrap py-2 text-right">
                          {v.files && (
                            <VolumeBackupActions
                              name={v.Name}
                              activeUsers={runningUsers(v.Name)}
                              onDone={() => void load()}
                            />
                          )}
                          {canManage && (
                            <Button
                              variant="ghost"
                              className="text-xs text-rose-400"
                              loading={busy === v.Name}
                              onClick={() => void remove(v.Name)}
                              disabled={inUse}
                              title={inUse ? 'Volume is in use by containers' : undefined}
                            >
                              Delete
                            </Button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )}
      </Card>

      {restoring && (
        <RestoreModal target={null} runningUsers={[]} onClose={() => setRestoring(false)} onDone={() => void load()} />
      )}

      <Modal
        open={open}
        title="Create volume"
        onClose={() => setOpen(false)}
        footer={
          <Button onClick={create} loading={busy === 'create'}>
            Create
          </Button>
        }
      >
        <form onSubmit={create}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="my-volume (leave empty for a generated name)"
            className="w-full"
          />
        </form>
      </Modal>
    </div>
  );
}
