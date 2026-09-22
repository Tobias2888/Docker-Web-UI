import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, short } from '../api';
import { useAuth } from '../auth';
import { Badge, Button, Card, Input, Modal, PageHeader, SortSelect, toast, EmptyState } from '../ui';
import { useSort } from '../hooks/useSort';

export default function Images() {
  const { user } = useAuth();
  const canManage = user?.role === 'admin' || user?.role === 'global_operator';
  const [images, setImages] = useState<any[]>([]);
  const [pullOpen, setPullOpen] = useState(false);
  const [ref, setRef] = useState('');
  const [progress, setProgress] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const esRef = useRef<EventSource | null>(null);

  const { sortedItems: sortedImages, sortConfig, handleSort, getSortIndicator } = useSort(images, { key: 'Created', direction: 'desc' });

  async function load() {
    try {
      const list = await api.get<any[]>('/api/images');
      setImages(list);
    } catch {}
  }

  useEffect(() => {
    void load();
    const t = setInterval(() => void load().catch(() => {}), 20000);
    return () => {
      clearInterval(t);
      esRef.current?.close();
    };
  }, []);

  async function pull(e: FormEvent) {
    e.preventDefault();
    setPullOpen(false);
    setProgress((p) => ({ ...p, [ref]: 'queued…' }));
    const target = ref;
    const es = new EventSource(`/api/images/pull?ref=${encodeURIComponent(target)}`);
    esRef.current = es;
    es.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.status === 'in_progress') setProgress((p) => ({ ...p, [target]: msg.message }));
      if (msg.status === 'done' || msg.status === 'error') {
        setProgress((p) => ({ ...p, [target]: msg.status === 'done' ? 'complete' : `error: ${msg.message}` }));
        es.close();
        if (msg.status === 'error') toast(msg.message, 'error');
        void load();
      }
    };
    es.onerror = () => es.close();
  }

  async function act(id: string, action: 'remove' | 'prune') {
    if (action === 'remove' && !confirm('Delete this image?')) return;
    setBusy(`${id}:${action}`);
    try {
      if (action === 'remove') await api.del(`/api/images/${id}`);
      else await api.post('/api/images/prune');
      await load();
      toast(action === 'remove' ? 'Image deleted' : 'Images pruned', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <div>
      <PageHeader title="Images" action={canManage ? <Button onClick={() => setPullOpen(true)}>Pull image</Button> : undefined} />
      <Card>
        {Object.keys(progress).length > 0 && (
          <div className="mb-3 space-y-1">
            {Object.entries(progress).map(([k, v]) => (
              <div key={k} className="rounded bg-slate-950 px-3 py-1.5 text-xs">
                <span className="text-cyan-300">{k}</span> <span className="text-slate-500">· {v}</span>
              </div>
            ))}
          </div>
        )}
        {images.length === 0 ? (
          <EmptyState title="No images" hint="Pull an image from a registry to get started." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('RepoTags')}>
                      <span>Repository</span>
                      <SortSelect key="RepoTags" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('RepoTags')}>
                      <span>Tag</span>
                      <SortSelect key="RepoTags" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('Id')}>
                      <span>ID</span>
                      <SortSelect key="Id" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('Size')}>
                      <span>Size</span>
                      <SortSelect key="Size" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('Created')}>
                      <span>Created</span>
                      <SortSelect key="Created" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>
                  {canManage && <th className="pb-2">
                    <div className="flex flex-col items-center gap-0.5 cursor-pointer select-none hover:text-slate-300"
                         onClick={() => handleSort('Containers')}>
                      <span>In Use</span>
                      <SortSelect key="Containers" sortConfig={sortConfig} handleSort={handleSort} getSortIndicator={getSortIndicator} />
                    </div>
                  </th>}
                  {canManage && <th className="pb-2 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {sortedImages.map((im) => {
                  const tags = (im.RepoTags ?? ['<none>:<none>']);
                  const [repo, tag] = tags[0]?.split(':') ?? ['<none>', '<none>'];
                  const inUse = (im.Containers ?? 0) > 0;
                  return (
                    <tr key={im.Id} className="border-t border-slate-800">
                      <td className="py-2 font-medium text-slate-200">{repo}</td>
                      <td className="py-2"><Badge tone="cyan">{tag}</Badge></td>
                      <td className="py-2 text-slate-500">{short(im.Id.replace('sha256:', ''), 12)}</td>
                      <td className="py-2 text-slate-400">{fmtSize(im.Size)}</td>
                      <td className="py-2 text-slate-500">{new Date(im.Created * 1000).toLocaleDateString()}</td>
                      {canManage && (
                        <td className="py-2">
                          {inUse && (
                            <Badge tone="amber" className="flex items-center gap-1">
                              <span className="relative flex h-2 w-2">
                                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                                <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                              </span>
                              {im.Containers} container{im.Containers !== 1 ? 's' : ''}
                            </Badge>
                          )}
                        </td>
                      )}
                      {canManage && (
                        <td className="py-2 text-right">
                          <Button variant="ghost" className="text-xs text-rose-400" loading={busy === `${im.Id}:remove`} onClick={() => void act(im.Id, 'remove')} disabled={inUse} title={inUse ? 'Image is in use by containers' : undefined}>
                            Delete
                          </Button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={pullOpen} title="Pull image" onClose={() => setPullOpen(false)} footer={<Button onClick={pull} loading={Object.keys(progress).length > 0}>Pull</Button>}>
        <form onSubmit={pull}>
          <label className="mb-1 block text-xs text-slate-400">Image reference</label>
          <Input value={ref} onChange={(e: any) => setRef(e.target.value)} placeholder="ghcr.io/org/app:latest" className="w-full font-mono" />
          <p className="mt-2 text-xs text-slate-500">Only registries enabled in Settings → Registries may be used.</p>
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