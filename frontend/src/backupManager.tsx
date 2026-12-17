/** Where every backup is, here and at each storage location; copying, syncing and deleting them place by place. */
import { useCallback, useEffect, useState } from 'react';
import { api, errorMessage, fmtSize, fmtTime, timeAgo } from './api';
import { confirmDialog } from './confirm';
import { Badge, Button, Modal, toast, type Tone } from './ui';

type PlaceId = 'local' | number;
type State = 'present' | 'missing' | 'waiting' | 'copying' | 'failed' | 'deleting' | 'downloading';

interface Place {
  id: PlaceId;
  name: string;
  enabled: boolean;
  checkedAt: string | null;
  error: string | null;
}

interface ManagedBackup {
  folder: string;
  group: string;
  kind: string | null;
  createdAt: string | null;
  bytes: number | null;
  known: boolean;
  offsite: boolean;
  places: Record<string, { state: State; error?: string }>;
}

interface Overview {
  places: Place[];
  backups: ManagedBackup[];
}

const SHOWN: Record<State, { tone: Tone; mark: string; label: string }> = {
  present: { tone: 'green', mark: '✓', label: 'there' },
  missing: { tone: 'slate', mark: '–', label: 'not there' },
  waiting: { tone: 'cyan', mark: '…', label: 'waiting to be copied' },
  copying: { tone: 'cyan', mark: '↻', label: 'being copied' },
  downloading: { tone: 'cyan', mark: '↻', label: 'being downloaded' },
  failed: { tone: 'rose', mark: '!', label: 'copy failed' },
  deleting: { tone: 'amber', mark: '×', label: 'being deleted' }
};
const BUSY: State[] = ['waiting', 'copying', 'downloading', 'deleting'];
const UNKNOWN = 'Not known here';

/** "2 missing" and the like, for one place. */
const missingAt = (backups: ManagedBackup[], p: Place) =>
  backups.filter((b) => {
    const s = b.places[String(p.id)]?.state;
    return (
      b.known &&
      (s === 'missing' || s === 'failed') &&
      (p.id === 'local' || b.offsite) &&
      Object.values(b.places).some((x) => x.state === 'present')
    );
  }).length;

export function BackupManager({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [busy, setBusy] = useState('');
  const [selected, setSelected] = useState<{ folder: string; place: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.get<Overview>('/api/backup-manager'));
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // Follows copies and deletions while they run.
  const working = !!data?.backups.some((b) => Object.values(b.places).some((p) => BUSY.includes(p.state)));
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [working, load]);

  async function run(key: string, work: () => Promise<Overview & { started?: number }>, done?: string) {
    setBusy(key);
    try {
      const next = await work();
      setData(next);
      onChanged();
      if (done) toast(done.replace('{n}', String(next.started ?? 0)), 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy('');
    }
  }

  const nameOf = (id: string) => data?.places.find((p) => String(p.id) === id)?.name ?? id;
  const act = (what: 'copy' | 'delete', folder: string, place: string) =>
    run(`${what}:${folder}:${place}`, () =>
      api.post<Overview>(`/api/backup-manager/${what}`, {
        folder,
        place: place === 'local' ? 'local' : Number(place)
      })
    );

  async function remove(b: ManagedBackup, place: string) {
    const ok = await confirmDialog({
      title: `Delete it from ${nameOf(place)}?`,
      message: `The backup from ${b.createdAt ? fmtTime(b.createdAt) : b.folder} stays at the other places that have it.`,
      confirmLabel: 'Delete'
    });
    if (ok) await act('delete', b.folder, place);
  }

  async function removeEverywhere(b: ManagedBackup) {
    const ok = await confirmDialog({
      title: 'Delete this backup everywhere?',
      message: 'It is deleted here and at every storage location, and cannot be restored any more.',
      confirmLabel: 'Delete everywhere',
      danger: true
    });
    if (ok) {
      setSelected(null);
      await run(`all:${b.folder}`, () =>
        api.post<Overview>('/api/backup-manager/delete-everywhere', { folder: b.folder })
      );
    }
  }

  const sync = (to: PlaceId | 'all') =>
    run(`sync:${to}`, () => api.post('/api/backup-manager/sync', { to }), '{n} copies started');

  const groups = data ? [...new Set(data.backups.map((b) => b.group))] : [];
  const total = data ? data.places.reduce((n, p) => n + (p.enabled ? missingAt(data.backups, p) : 0), 0) : 0;

  return (
    <Modal open wide title="Manage backups" onClose={onClose}>
      {!data ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-slate-400">
            Where each backup is: here on this server and at your storage locations. Tap a place to copy the backup
            there or delete it there. A backup can be restored as long as one place has it.
          </p>

          <ul className="divide-y divide-slate-800 rounded-md border border-slate-800">
            {data.places.map((p) => {
              const missing = missingAt(data.backups, p);
              const have = data.backups.filter((b) => b.places[String(p.id)]?.state === 'present').length;
              return (
                <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <span className="font-medium text-slate-200">{p.name}</span>
                    {!p.enabled && (
                      <Badge tone="amber" className="ml-2">
                        off
                      </Badge>
                    )}
                    <p className="text-xs text-slate-500">
                      {have} {have === 1 ? 'backup' : 'backups'}
                      {missing > 0 && ` · ${missing} missing`}
                      {p.id !== 'local' && (p.checkedAt ? ` · checked ${timeAgo(p.checkedAt)}` : ' · not checked yet')}
                    </p>
                    {p.error && <p className="break-words text-xs text-rose-300">{p.error}</p>}
                  </div>
                  {p.enabled && missing > 0 && (
                    <Button
                      variant="secondary"
                      className="text-xs"
                      loading={busy === `sync:${p.id}`}
                      disabled={!!busy}
                      onClick={() => void sync(p.id)}
                    >
                      {p.id === 'local' ? `Download ${missing}` : `Copy ${missing} here`}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              loading={busy === 'check'}
              disabled={!!busy}
              onClick={() => void run('check', () => api.post<Overview>('/api/backup-manager/check'))}
              title="Looks at what each storage location really holds"
            >
              Check storages
            </Button>
            {total > 0 && (
              <Button loading={busy === 'sync:all'} disabled={!!busy} onClick={() => void sync('all')}>
                Sync everything
              </Button>
            )}
          </div>
          <p className="text-xs text-slate-500">
            Copies between two storage locations go through this server and are not kept here afterwards. Syncing leaves
            out stacks whose backups stay on this server.
          </p>

          {groups.map((group) => (
            <section key={group}>
              <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">{group}</h4>
              {group === UNKNOWN && (
                <p className="mb-1 text-xs text-slate-500">
                  Found at a storage location, but not part of this installation: they can only be deleted.
                </p>
              )}
              <ul className="divide-y divide-slate-800 border-y border-slate-800">
                {data.backups
                  .filter((b) => b.group === group)
                  .map((b) => {
                    const open = selected?.folder === b.folder ? selected.place : null;
                    const place = open ? b.places[open] : null;
                    return (
                      <li key={b.folder} className="py-2">
                        <div className="flex flex-wrap items-baseline gap-x-2 text-slate-200">
                          <span>{b.createdAt ? fmtTime(b.createdAt) : b.folder.split('/').pop()}</span>
                          {b.kind && <span className="text-xs text-slate-500">{b.kind}</span>}
                          {b.bytes !== null && <span className="text-xs text-slate-500">{fmtSize(b.bytes)}</span>}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          {data.places.map((p) => {
                            const s = b.places[String(p.id)] ?? { state: 'missing' as State };
                            const shown = SHOWN[s.state];
                            const active = open === String(p.id);
                            return (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => setSelected(active ? null : { folder: b.folder, place: String(p.id) })}
                                aria-pressed={active}
                                title={`${p.name}: ${shown.label}${s.error ? ` (${s.error})` : ''}`}
                                className={`rounded-full ${active ? 'ring-2 ring-cyan-500' : ''}`}
                              >
                                <Badge tone={shown.tone}>
                                  {shown.mark} {p.name}
                                </Badge>
                              </button>
                            );
                          })}
                        </div>
                        {open && place && (
                          <div className="mt-2 space-y-2 rounded-md bg-slate-950/60 px-3 py-2">
                            <p className="text-xs text-slate-300">
                              {nameOf(open)}: {SHOWN[place.state].label}
                            </p>
                            {place.error && <p className="break-words text-xs text-rose-300">{place.error}</p>}
                            <div className="flex flex-wrap gap-2">
                              {b.known && (place.state === 'missing' || place.state === 'failed') && (
                                <Button
                                  className="text-xs"
                                  loading={busy === `copy:${b.folder}:${open}`}
                                  disabled={!!busy}
                                  onClick={() => void act('copy', b.folder, open)}
                                >
                                  {open === 'local' ? 'Download here' : `Copy to ${nameOf(open)}`}
                                </Button>
                              )}
                              {(place.state === 'present' || place.state === 'failed') && (
                                <Button
                                  variant="secondary"
                                  className="text-xs text-rose-300"
                                  loading={busy === `delete:${b.folder}:${open}`}
                                  disabled={!!busy}
                                  onClick={() => void remove(b, open)}
                                >
                                  Delete from {nameOf(open)}
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                className="text-xs text-rose-400"
                                loading={busy === `all:${b.folder}`}
                                disabled={!!busy}
                                onClick={() => void removeEverywhere(b)}
                              >
                                Delete everywhere
                              </Button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
              </ul>
            </section>
          ))}
          {data.backups.length === 0 && <p className="text-slate-400">No backups yet.</p>}
        </div>
      )}
    </Modal>
  );
}
