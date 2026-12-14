import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, errorMessage, fmtSize, short, envUrl } from '../api';
import { confirmDialog } from '../confirm';
import { usePermissions } from '../auth';
import {
  Badge,
  Button,
  Card,
  Input,
  UsedByBadge,
  usingContainers,
  Modal,
  PageHeader,
  SortableTh,
  toast,
  EmptyState,
  Spinner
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
import type { ContainerSummary, ImageSummary } from '../types';

interface Row {
  id: string;
  repo: string;
  tag: string;
  size: number;
  created: number;
  containers: number;
  /** Has no other tag, but a stack can be rolled back to it. */
  forRollback: boolean;
}

function toRow(im: ImageSummary, containers: ContainerSummary[] | null): Row {
  const tags = im.RepoTags ?? [];
  // Tags of our own, which only keep the image for a rollback.
  const named = tags.filter((t) => !t.startsWith('dwui-rollback/'));
  const digests = (im.RepoDigests ?? []).filter((d) => !d.startsWith('dwui-rollback/'));
  const ref = named[0] ?? `${digests[0]?.split('@')[0] ?? '<none>'}:<none>`;
  const sep = ref.lastIndexOf(':');
  return {
    id: im.Id,
    repo: sep > 0 ? ref.slice(0, sep) : ref,
    tag: sep > 0 ? ref.slice(sep + 1) : '<none>',
    size: im.Size,
    created: im.Created,
    // Docker may report -1 (not counted), so the containers are counted here too.
    containers: Math.max(im.Containers ?? 0, containers?.filter((c) => c.ImageID === im.Id).length ?? 0, 0),
    forRollback: named.length === 0 && tags.length > 0
  };
}

const isUntagged = (r: Row) => r.tag === '<none>';

/** Untagged images of one repository differ only by their id. */
const imageLabel = (r: Row) => {
  if (!isUntagged(r)) return `${r.repo}:${r.tag}`;
  const id = short(r.id.replace('sha256:', ''), 12);
  return r.repo === '<none>' ? id : `${r.repo} (${id})`;
};

export default function Images() {
  const { canManage } = usePermissions();
  const [images, setImages] = useState<ImageSummary[]>([]);
  /** For "which containers use this image"; null if they could not be loaded. */
  const [containers, setContainers] = useState<ContainerSummary[] | null>(null);
  // Until the first answer, an empty list means "loading", not "none".
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [pullOpen, setPullOpen] = useState(false);
  const [ref, setRef] = useState('');
  /** Latest status line per image reference being pulled. */
  const [progress, setProgress] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [pruning, setPruning] = useState(false);
  const sources = useRef(new Set<EventSource>());

  const rows = useMemo(() => images.map((im) => toRow(im, containers)), [images, containers]);
  const { sortedItems, sort, handleSort } = useSort<Row>(rows, { key: 'created', direction: 'desc' });
  /** What a prune deletes: left without a tag (mostly by pulling a newer version) and used by no container. */
  const oldImages = rows.filter((r) => isUntagged(r) && r.containers === 0 && !r.forRollback);
  const sel = useSelection(
    rows,
    (r) => r.id,
    (r) => r.containers === 0
  );

  async function load() {
    try {
      const [imgs, cs] = await Promise.all([
        api.get<ImageSummary[]>('/api/images'),
        api.get<ContainerSummary[]>('/api/containers').catch(() => null)
      ]);
      setImages(imgs);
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
    const t = setInterval(() => void load(), 20000);
    const open = sources.current;
    return () => {
      clearInterval(t);
      open.forEach((es) => es.close());
    };
  }, []);

  function pull(e: FormEvent) {
    e.preventDefault();
    const target = ref.trim();
    if (!target) return;
    setPullOpen(false);
    setRef('');
    const update = (status: string) => setProgress((p) => ({ ...p, [target]: status }));
    update('queued…');

    const es = new EventSource(envUrl(`/api/images/pull?ref=${encodeURIComponent(target)}`));
    sources.current.add(es);
    const finish = (status: string, ok: boolean) => {
      es.close();
      sources.current.delete(es);
      update(status);
      if (!ok) toast(status, 'error');
      void load();
    };
    const parse = (ev: MessageEvent) =>
      JSON.parse(ev.data as string) as { id?: string; status?: string; message?: string };

    es.onmessage = (ev) => update(parse(ev).status || 'pulling…');
    es.addEventListener('progress', (ev) => {
      const msg = parse(ev as MessageEvent);
      update(`${msg.id}: ${msg.status}`);
    });
    es.addEventListener('done', () => finish('complete', true));
    es.addEventListener('failed', (ev) => finish(`error: ${parse(ev as MessageEvent).message}`, false));
    es.onerror = () => {
      if (es.readyState !== EventSource.CLOSED) finish('error: connection lost', false);
    };
  }

  async function remove(id: string, label: string) {
    const ok = await confirmDialog({
      title: `Delete image ${label}?`,
      message: 'You will have to pull or build it again to use it.',
      confirmLabel: 'Delete image'
    });
    if (!ok) return;
    setBusy(id);
    try {
      await api.del(`/api/images/${id}`);
      await load();
      toast('Image deleted', 'success');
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
      title: `Delete ${plural(targets.length, 'image')}?`,
      message: (
        <BulkList
          intro={`Frees about ${fmtSize(targets.reduce((n, r) => n + r.size, 0))}. You will have to pull or build them again to use them.`}
          names={targets.map(imageLabel)}
        />
      ),
      confirmLabel: `Delete ${plural(targets.length, 'image')}`
    });
    if (!ok) return;
    setBulkBusy(true);
    await runBulk(targets, (r) => api.del(`/api/images/${r.id}`), {
      label: imageLabel,
      done: (n) => `${plural(n, 'image')} deleted`,
      failed: (n) => `Could not delete ${plural(n, 'image')}`
    });
    setBulkBusy(false);
    sel.clear();
    await load();
  }

  async function prune() {
    const ok = await confirmDialog({
      title: `Delete ${plural(oldImages.length, 'old image')}?`,
      message: (
        <BulkList
          intro={`Images without a tag that no container uses, usually older versions replaced by a newer pull. Frees up to ${fmtSize(oldImages.reduce((n, r) => n + r.size, 0))}.`}
          names={oldImages.map((r) => `${imageLabel(r)} · ${fmtSize(r.size)}`)}
        />
      ),
      confirmLabel: `Delete ${plural(oldImages.length, 'old image')}`
    });
    if (!ok) return;
    setPruning(true);
    try {
      const r = await api.post<{ SpaceReclaimed?: number }>('/api/images/prune');
      toast(`Old images deleted, ${fmtSize(r.SpaceReclaimed ?? 0)} freed`, 'success');
      sel.clear();
      await load();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setPruning(false);
    }
  }

  const th = (label: string, key: keyof Row) => (
    <SortableTh label={label} sortKey={key} sort={sort} onSort={handleSort} />
  );

  return (
    <div>
      <PageHeader
        title="Images"
        action={
          canManage ? (
            <div className="flex flex-wrap gap-2">
              {oldImages.length > 0 && (
                <Button
                  variant="secondary"
                  loading={pruning}
                  disabled={bulkBusy}
                  onClick={() => void prune()}
                  title="Delete images without a tag that no container uses"
                >
                  Prune old images ({oldImages.length})
                </Button>
              )}
              <Button onClick={() => setPullOpen(true)}>Pull image</Button>
            </div>
          ) : undefined
        }
      />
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
        {!loaded ? (
          <Spinner label="Loading images…" />
        ) : loadError && images.length === 0 ? (
          <p className="text-sm text-rose-400">{loadError}</p>
        ) : sortedItems.length === 0 ? (
          <EmptyState title="No images" hint="Pull an image from a registry to get started." />
        ) : (
          <div className="overflow-x-auto">
            {canManage && (
              <SelectionBar
                sel={sel}
                busy={bulkBusy}
                summary={fmtSize(sel.selectedItems.reduce((n, r) => n + r.size, 0))}
              >
                <Button variant="danger" className="text-xs" loading={bulkBusy} onClick={() => void removeSelected()}>
                  Delete selected
                </Button>
              </SelectionBar>
            )}
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  {canManage && <SelectAllTh sel={sel} noun="images not in use" disabled={bulkBusy} />}
                  {th('Repository', 'repo')}
                  {th('Tag', 'tag')}
                  {th('ID', 'id')}
                  {th('Size', 'size')}
                  {th('Created', 'created')}
                  {th('In use', 'containers')}
                  {canManage && <th className="pb-2 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {sortedItems.map((im) => {
                  const inUse = im.containers > 0;
                  return (
                    <tr key={im.id} className={`border-t border-slate-800 ${selectedRowClass(sel.isSelected(im.id))}`}>
                      {canManage && (
                        <SelectTd
                          sel={sel}
                          id={im.id}
                          label={imageLabel(im)}
                          reason={inUse ? 'Image is in use by containers' : undefined}
                          disabled={bulkBusy}
                        />
                      )}
                      <td className="py-2 font-medium text-slate-200">{im.repo}</td>
                      <td className="py-2">
                        <Badge tone="cyan">{im.tag}</Badge>
                        {im.forRollback && (
                          <Badge
                            tone="violet"
                            className="ml-1.5"
                            title="The version a stack ran before its last update. Deleted by itself after the next one."
                          >
                            for rollback
                          </Badge>
                        )}
                      </td>
                      <td className="py-2 text-slate-500">{short(im.id.replace('sha256:', ''), 12)}</td>
                      <td className="py-2 text-slate-400">{fmtSize(im.size)}</td>
                      <td className="py-2 text-slate-500">{new Date(im.created * 1000).toLocaleDateString()}</td>
                      <td className="py-2">
                        {inUse && (
                          <UsedByBadge
                            count={im.containers}
                            containers={containers && usingContainers(containers, (c) => c.ImageID === im.id)}
                          />
                        )}
                      </td>
                      {canManage && (
                        <td className="py-2 text-right">
                          <Button
                            variant="ghost"
                            className="text-xs text-rose-400"
                            loading={busy === im.id}
                            onClick={() => void remove(im.id, imageLabel(im))}
                            disabled={inUse}
                            title={inUse ? 'Image is in use by containers' : undefined}
                          >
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

      <Modal
        open={pullOpen}
        title="Pull image"
        onClose={() => setPullOpen(false)}
        footer={<Button onClick={pull}>Pull</Button>}
      >
        <form onSubmit={pull}>
          <label className="mb-1 block text-xs text-slate-400">Image reference</label>
          <Input
            value={ref}
            onChange={(e) => setRef(e.target.value)}
            placeholder="ghcr.io/org/app:latest"
            className="w-full font-mono"
          />
          <p className="mt-2 text-xs text-slate-500">Only registries enabled in Settings → Registries may be used.</p>
        </form>
      </Modal>
    </div>
  );
}
