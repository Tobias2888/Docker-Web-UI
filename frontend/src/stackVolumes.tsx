import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage, fmtSize } from './api';
import { Badge, Card } from './ui';
import { VolumeBackupActions } from './volumeBackup';
import type { StackVolume } from './types';

/**
 * A stack's volumes, listed by compose's labels rather than through its containers, so they stay visible after
 * the stack is taken down: that is when they can be exported and imported.
 *
 * @param url `/api/stacks/<name>/volumes` or `/api/external-stacks/<name>/volumes`
 * @param refreshKey reloads when it changes (e.g. the stack's container states), so the buttons switch on
 *   right after the stack stops
 * @param stopHint how to stop this kind of stack, shown while volumes are in use
 */
export function StackVolumesCard({ url, refreshKey, stopHint }: { url: string; refreshKey: string; stopHint: string }) {
  const [volumes, setVolumes] = useState<StackVolume[] | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api
      .get<{ volumes: StackVolume[] }>(url)
      .then((r) => {
        if (cancelled) return;
        setVolumes(r.volumes);
        setError('');
      })
      .catch((e) => !cancelled && setError(errorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [url, refreshKey, reload]);

  const canBackup = !!volumes?.some((v) => v.files);
  const anyActive = volumes?.some((v) => v.files && v.activeUsers.length > 0);
  return (
    <Card title="Volumes">
      {error && !volumes ? (
        <p className="text-sm text-rose-400">{error}</p>
      ) : !volumes ? (
        <p className="text-sm text-slate-500">Loading volumes…</p>
      ) : volumes.length === 0 ? (
        <p className="text-sm text-slate-500">This stack has no volumes.</p>
      ) : (
        <>
          {canBackup && anyActive && <p className="mb-2 text-xs text-slate-400">{stopHint}</p>}
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-1">Name</th>
                <th className="hidden pb-1 sm:table-cell">Size</th>
                <th className="pb-1">Used by</th>
                {canBackup && <th className="pb-1 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {volumes.map((v) => (
                <tr key={v.name} className="border-b border-slate-800 last:border-0">
                  <td className="py-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link
                        to={`/volumes?volume=${encodeURIComponent(v.name)}`}
                        className="break-all font-medium text-cyan-300 hover:underline"
                      >
                        {v.name}
                      </Link>
                      {v.external && <Badge title="Not created by this stack">external</Badge>}
                    </div>
                    {v.key && v.key !== v.name && <div className="text-xs text-slate-500">{v.key}</div>}
                  </td>
                  <td className="hidden py-1.5 text-slate-400 sm:table-cell">{v.size > 0 ? fmtSize(v.size) : '—'}</td>
                  <td className="py-1.5">
                    {v.containers.length === 0 ? (
                      <span className="text-slate-600">—</span>
                    ) : (
                      <ul className="space-y-0.5">
                        {v.containers.map((c) => (
                          <li key={c.id} className="flex items-center gap-1.5 text-xs">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${c.state === 'running' ? 'bg-emerald-400' : 'bg-slate-500'}`}
                              title={c.state}
                            />
                            <Link to={`/containers/${c.id}`} className="text-slate-300 hover:underline">
                              {c.name}
                            </Link>
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  {canBackup && (
                    <td className="whitespace-nowrap py-1.5 text-right">
                      {v.files && (
                        <VolumeBackupActions
                          name={v.name}
                          activeUsers={v.activeUsers}
                          onDone={() => setReload((n) => n + 1)}
                        />
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Card>
  );
}
