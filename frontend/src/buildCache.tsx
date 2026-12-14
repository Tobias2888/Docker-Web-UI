/** What Docker keeps from building images, and clearing it. */
import { useEffect, useState } from 'react';
import { api, errorMessage, fmtSize, timeAgo } from './api';
import { confirmDialog } from './confirm';
import { Badge, Button, Modal, Spinner, toast } from './ui';

interface CacheEntry {
  id: string;
  type: string;
  description: string;
  size: number;
  inUse: boolean;
  shared: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
  usageCount: number;
}

const SHOWN = 100;
const WEEK_MS = 7 * 24 * 60 * 60_000;

const TYPES: Record<string, string> = {
  regular: 'build step',
  'source.local': 'project files',
  'source.git.checkout': 'Git checkout',
  'exec.cachemount': 'cache folder',
  frontend: 'build tool',
  internal: 'internal'
};

/** "mount / from exec /bin/sh -c npm ci" → "npm ci" */
const readable = (description: string) =>
  description.replace(/^mount \/ from exec /, '').replace(/^\/bin\/(ba)?sh -c /, '') || '—';

export function BuildCacheModal({
  open,
  canManage,
  onClose,
  onChanged
}: {
  open: boolean;
  canManage: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [entries, setEntries] = useState<CacheEntry[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'old' | 'all' | ''>('');

  async function load() {
    try {
      setEntries((await api.get<{ entries: CacheEntry[] }>('/api/system/build-cache')).entries);
      setError('');
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  useEffect(() => {
    if (open) void load();
  }, [open]);

  const sum = (list: CacheEntry[]) => list.reduce((n, e) => n + e.size, 0);
  const all = entries ?? [];
  const old = all.filter((e) => Date.now() - new Date(e.lastUsedAt ?? e.createdAt ?? 0).getTime() > WEEK_MS);

  async function prune(which: 'old' | 'all') {
    const ok = await confirmDialog({
      title: which === 'all' ? 'Clear the whole build cache?' : 'Clear cache not used for a week?',
      message:
        'Images, containers and volumes are not touched. The next builds take longer, because they start from ' +
        'scratch. Can free less than shown: parts that images share stay.',
      confirmLabel: 'Clear'
    });
    if (!ok) return;
    setBusy(which);
    try {
      const r = await api.post<{ freed: number }>(
        '/api/system/build-cache/prune',
        which === 'old' ? { unusedForDays: 7 } : {}
      );
      toast(`Build cache cleared, ${fmtSize(r.freed)} freed`, 'success');
      await load();
      onChanged();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <Modal
      open={open}
      wide
      title="Build cache"
      onClose={onClose}
      footer={
        canManage && all.length > 0 ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              loading={busy === 'old'}
              disabled={!!busy || old.length === 0}
              onClick={() => void prune('old')}
            >
              Clear unused for a week
            </Button>
            <Button variant="danger" loading={busy === 'all'} disabled={!!busy} onClick={() => void prune('all')}>
              Clear all
            </Button>
          </div>
        ) : undefined
      }
    >
      {error ? (
        <p className="text-sm text-rose-400">{error}</p>
      ) : !entries ? (
        <Spinner label="Loading build cache…" />
      ) : all.length === 0 ? (
        <p className="text-sm text-slate-500">The build cache is empty.</p>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-slate-400">
            Saved steps from building images, so that the next build only repeats what changed.{' '}
            <span className="text-slate-200">
              {fmtSize(sum(all))} in {all.length} entries
            </span>
            , {fmtSize(sum(old))} of it not used for a week.
          </p>
          <ul className="max-h-[50vh] divide-y divide-slate-800 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/60">
            {all.slice(0, SHOWN).map((e) => (
              <li key={e.id} className="flex items-start gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="line-clamp-2 break-words font-mono text-xs text-slate-300" title={e.description}>
                    {readable(e.description)}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                    <span>{TYPES[e.type] ?? e.type}</span>
                    <span>last used {timeAgo(e.lastUsedAt ?? e.createdAt)}</span>
                    {e.inUse && <Badge tone="amber">in use</Badge>}
                    {e.shared && <Badge title="An image has the same data, so clearing it frees nothing">shared</Badge>}
                  </div>
                </div>
                <span className="whitespace-nowrap font-mono text-xs text-slate-300">{fmtSize(e.size)}</span>
              </li>
            ))}
          </ul>
          {all.length > SHOWN && (
            <p className="text-xs text-slate-500">
              The {SHOWN} largest of {all.length} entries.
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}
