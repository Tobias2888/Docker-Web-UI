import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, api, envUrl, errorMessage, fmtSize, uploadFile, type ApiErrorBody } from '../api';
import { usePermissions } from '../auth';
import { confirmDialog } from '../confirm';
import { Button, Card, Input, MiniBtn, Modal, NotAdmin, PageHeader, Spinner, Textarea, toast } from '../ui';

/** Browse and edit the files inside a volume. */

interface FileEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  /** Seconds since the epoch. */
  mtime: number;
  mode: number;
  uid: number;
  gid: number;
}

interface Listing {
  path: string;
  entries: FileEntry[];
  activeUsers: string[];
}

/** Larger files can be downloaded but are not opened in the editor. */
const MAX_EDIT_BYTES = 2 * 1024 * 1024;

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (p: string) => p.split('/').slice(0, -1).join('/');

function permString(mode: number, type: FileEntry['type']): string {
  const kind = type === 'dir' ? 'd' : type === 'symlink' ? 'l' : '-';
  let s = '';
  for (let shift = 6; shift >= 0; shift -= 3) {
    const bits = (mode >> shift) & 7;
    s += `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`;
  }
  return kind + s;
}

const fmtMtime = (s: number) => (s ? new Date(s * 1000).toLocaleString() : '—');

function filesUrl(volume: string, suffix: string, params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  return `/api/volumes/${encodeURIComponent(volume)}/files${suffix}?${q}`;
}

export default function VolumeExplorer() {
  const { canManage } = usePermissions();
  const { name: volume = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const dir = searchParams.get('path') ?? '';

  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState('');
  const [upload, setUpload] = useState<{ name: string; progress: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [naming, setNaming] = useState<NameRequest | null>(null);
  const [editing, setEditing] = useState<FileEntry | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const go = useCallback((p: string) => setSearchParams(p ? { path: p } : {}, { replace: false }), [setSearchParams]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setListing(await api.get<Listing>(filesUrl(volume, '', { path: dir })));
      setLoadError('');
    } catch (e) {
      setListing(null);
      setLoadError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [volume, dir]);

  useEffect(() => {
    if (canManage) void load();
  }, [load, canManage]);

  if (!canManage) return <NotAdmin />;

  const entries = [...(listing?.entries ?? [])].sort(
    (a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name)
  );
  const crumbs = dir ? dir.split('/') : [];

  async function uploadFiles(files: FileList | File[]) {
    for (const file of Array.from(files)) {
      const target = join(dir, file.name);
      const exists = listing?.entries.some((e) => e.name === file.name);
      if (exists) {
        const ok = await confirmDialog({
          title: `Replace ${file.name}?`,
          message: 'A file with this name already exists in this folder.',
          confirmLabel: 'Replace'
        });
        if (!ok) continue;
      }
      setUpload({ name: file.name, progress: 0 });
      try {
        await uploadFile(
          filesUrl(volume, '/content', { path: target }),
          file,
          (progress) => setUpload({ name: file.name, progress }),
          'PUT'
        );
        toast(`Uploaded ${file.name}`, 'success');
      } catch (e) {
        toast(`${file.name}: ${errorMessage(e)}`, 'error');
      }
    }
    setUpload(null);
    await load();
  }

  async function remove(entry: FileEntry) {
    const ok = await confirmDialog({
      title: `Delete ${entry.name}?`,
      message:
        entry.type === 'dir'
          ? 'The folder and everything in it are permanently deleted.'
          : 'The file is permanently deleted.',
      confirmLabel: 'Delete'
    });
    if (!ok) return;
    setBusy(entry.name);
    try {
      await api.del(filesUrl(volume, '', { path: join(dir, entry.name) }));
      toast(`Deleted ${entry.name}`, 'success');
      await load();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy('');
    }
  }

  async function submitName(req: NameRequest, value: string) {
    const target = join(dir, value);
    if (req.kind === 'folder') {
      await api.post(filesUrl(volume, '/mkdir', {}), { path: target });
      toast(`Created folder ${value}`, 'success');
    } else if (req.kind === 'file') {
      await uploadFile(filesUrl(volume, '/content', { path: target, create: 1 }), new Blob([]), undefined, 'PUT');
      toast(`Created ${value}`, 'success');
    } else {
      await api.post(filesUrl(volume, '/move', {}), { from: join(dir, req.entry.name), to: target });
      toast(`Renamed to ${value}`, 'success');
    }
    setNaming(null);
    await load();
    if (req.kind === 'file') {
      setEditing({ name: value, type: 'file', size: 0, mtime: 0, mode: 0o644, uid: 0, gid: 0 });
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length > 0 && !upload) void uploadFiles(e.dataTransfer.files);
  }

  const users = listing?.activeUsers ?? [];

  return (
    <div>
      <PageHeader
        title={volume}
        desc="Volume files"
        action={
          <Link to={`/volumes?volume=${encodeURIComponent(volume)}`} className="text-sm text-cyan-300 hover:underline">
            ← Volumes
          </Link>
        }
      />

      {users.length > 0 && (
        <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          Running containers use this volume: {users.join(', ')}. Changes take effect at once and may not be picked up
          until they restart, or may disturb them (e.g. a database's files).
        </div>
      )}

      <Card
        title={
          <nav
            className="flex min-w-0 flex-wrap items-center gap-x-1 font-mono text-xs font-normal break-all"
            aria-label="Path"
          >
            <button className="py-1 text-left text-cyan-300 hover:underline" onClick={() => go('')}>
              {volume}
            </button>
            {crumbs.map((c, i) => (
              <span key={i} className="flex min-w-0 items-center gap-1">
                <span className="text-slate-600">/</span>
                {i === crumbs.length - 1 ? (
                  <span className="py-1 text-slate-200">{c}</span>
                ) : (
                  <button
                    className="py-1 text-left text-cyan-300 hover:underline"
                    onClick={() => go(crumbs.slice(0, i + 1).join('/'))}
                  >
                    {c}
                  </button>
                )}
              </span>
            ))}
          </nav>
        }
        action={
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
            <Button variant="ghost" className="text-xs" onClick={() => void load()} disabled={loading}>
              Refresh
            </Button>
            <Button variant="secondary" className="text-xs" onClick={() => setNaming({ kind: 'folder' })}>
              New folder
            </Button>
            <Button variant="secondary" className="text-xs" onClick={() => setNaming({ kind: 'file' })}>
              New file
            </Button>
            <Button className="text-xs" onClick={() => fileInput.current?.click()} loading={!!upload}>
              Upload
            </Button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files?.length) void uploadFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </div>
        }
      >
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={`min-h-32 rounded-md ${dragging ? 'outline-2 outline-dashed outline-cyan-500 bg-cyan-500/5' : ''}`}
        >
          {upload && (
            <div className="mb-3 text-xs text-slate-400">
              Uploading {upload.name}… {Math.round(upload.progress * 100)}%
              <div className="mt-1 h-1 overflow-hidden rounded bg-slate-800">
                <div className="h-full bg-cyan-500 transition-all" style={{ width: `${upload.progress * 100}%` }} />
              </div>
            </div>
          )}
          {loading && !listing ? (
            <Spinner label="Opening volume…" />
          ) : loadError ? (
            <div className="space-y-2 text-sm">
              <p className="text-rose-400">{loadError}</p>
              {dir && (
                <button className="text-cyan-300 hover:underline" onClick={() => go('')}>
                  Back to the volume root
                </button>
              )}
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="pb-2">Name</th>
                  <th className="hidden pb-2 sm:table-cell">Size</th>
                  <th className="hidden pb-2 md:table-cell">Modified</th>
                  <th className="hidden pb-2 lg:table-cell">Permissions</th>
                  <th className="pb-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {dir && (
                  <tr className="border-t border-slate-800">
                    <td className="py-2" colSpan={5}>
                      <button
                        className="w-full py-1 text-left font-mono text-cyan-300 hover:underline"
                        onClick={() => go(parentOf(dir))}
                      >
                        ..
                      </button>
                    </td>
                  </tr>
                )}
                {entries.length === 0 && (
                  <tr className="border-t border-slate-800">
                    <td className="py-4 text-slate-500" colSpan={5}>
                      This folder is empty. Upload files, or drop them here.
                    </td>
                  </tr>
                )}
                {entries.map((e) => (
                  <tr key={e.name} className="border-t border-slate-800">
                    <td className="w-full max-w-0 py-2 font-mono" title={e.name}>
                      {e.type === 'dir' ? (
                        <button
                          className="block w-full truncate py-0.5 text-left text-cyan-300 hover:underline"
                          onClick={() => go(join(dir, e.name))}
                        >
                          📁 {e.name}/
                        </button>
                      ) : e.type === 'file' ? (
                        <button
                          className="block w-full truncate py-0.5 text-left text-slate-200 hover:underline"
                          onClick={() => setEditing(e)}
                        >
                          📄 {e.name}
                        </button>
                      ) : (
                        <span
                          className="block truncate py-0.5 text-slate-400"
                          title={e.type === 'symlink' ? 'Symbolic link' : 'Special file'}
                        >
                          {e.type === 'symlink' ? '🔗' : '⚙️'} {e.name}
                        </span>
                      )}
                      <div className="truncate font-sans text-xs text-slate-500 sm:hidden">
                        {e.type === 'file' ? `${fmtSize(e.size)} · ` : ''}
                        {fmtMtime(e.mtime)}
                      </div>
                    </td>
                    <td className="hidden whitespace-nowrap py-2 text-slate-500 sm:table-cell">
                      {e.type === 'file' ? fmtSize(e.size) : '—'}
                    </td>
                    <td className="hidden whitespace-nowrap py-2 text-slate-500 md:table-cell">{fmtMtime(e.mtime)}</td>
                    <td className="hidden whitespace-nowrap py-2 font-mono text-xs text-slate-500 lg:table-cell">
                      {permString(e.mode, e.type)} {e.uid}:{e.gid}
                    </td>
                    <td className="whitespace-nowrap py-2 text-right">
                      {e.type === 'file' && (
                        <a
                          href={envUrl(filesUrl(volume, '/content', { path: join(dir, e.name), download: 1 }))}
                          download
                          className="hidden whitespace-nowrap rounded px-2 py-1 text-xs font-medium text-slate-300 hover:bg-slate-800 sm:inline"
                        >
                          Download
                        </a>
                      )}
                      <MiniBtn label="Rename" onClick={() => setNaming({ kind: 'rename', entry: e })} />
                      <MiniBtn label="Delete" tone="danger" busy={busy === e.name} onClick={() => void remove(e)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </Card>

      {naming && <NameModal request={naming} onClose={() => setNaming(null)} onSubmit={submitName} />}
      {editing && (
        <FileEditor
          volume={volume}
          path={join(dir, editing.name)}
          entry={editing}
          onClose={() => setEditing(null)}
          onSaved={() => void load()}
        />
      )}
    </div>
  );
}

// ---- new folder / new file / rename ----

type NameRequest = { kind: 'folder' } | { kind: 'file' } | { kind: 'rename'; entry: FileEntry };

function NameModal({
  request,
  onClose,
  onSubmit
}: {
  request: NameRequest;
  onClose: () => void;
  onSubmit: (req: NameRequest, value: string) => Promise<void>;
}) {
  const [value, setValue] = useState(request.kind === 'rename' ? request.entry.name : '');
  const [busy, setBusy] = useState(false);
  const title =
    request.kind === 'folder' ? 'New folder' : request.kind === 'file' ? 'New file' : `Rename ${request.entry.name}`;
  const invalid = !value || value === '.' || value === '..' || value.includes('/');

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (invalid) return;
    setBusy(true);
    try {
      await onSubmit(request, value);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={title}
      onClose={onClose}
      footer={
        <Button onClick={() => void submit()} loading={busy} disabled={invalid}>
          {request.kind === 'rename' ? 'Rename' : 'Create'}
        </Button>
      }
    >
      <form onSubmit={(e) => void submit(e)}>
        <Input
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={request.kind === 'folder' ? 'folder name' : 'file name, e.g. config.yml'}
          className="w-full font-mono"
        />
        {value.includes('/') && <p className="mt-2 text-xs text-rose-400">A name cannot contain “/”.</p>}
      </form>
    </Modal>
  );
}

// ---- viewing and editing a file ----

type Loaded =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'binary' | 'large' }
  | { state: 'text'; text: string; mtime: number };

function FileEditor({
  volume,
  path,
  entry,
  onClose,
  onSaved
}: {
  volume: string;
  path: string;
  entry: FileEntry;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>(entry.size > MAX_EDIT_BYTES ? { state: 'large' } : { state: 'loading' });
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const downloadUrl = envUrl(filesUrl(volume, '/content', { path, download: 1 }));
  const dirty = loaded.state === 'text' && text !== loaded.text;

  useEffect(() => {
    if (entry.size > MAX_EDIT_BYTES) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(envUrl(filesUrl(volume, '/content', { path })), { credentials: 'include' });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as ApiErrorBody | null;
          throw new ApiError(res.status, body?.error?.message ?? `Request failed (${res.status})`);
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (cancelled) return;
        if (bytes.length > MAX_EDIT_BYTES) return setLoaded({ state: 'large' });
        let decoded: string;
        try {
          if (bytes.subarray(0, 8000).includes(0)) throw new Error('binary');
          decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          return setLoaded({ state: 'binary' });
        }
        setText(decoded);
        setLoaded({ state: 'text', text: decoded, mtime: Number(res.headers.get('X-File-Mtime')) || 0 });
      } catch (e) {
        if (!cancelled) setLoaded({ state: 'error', message: errorMessage(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [volume, path, entry.size]);

  async function close() {
    if (dirty) {
      const ok = await confirmDialog({
        title: 'Discard changes?',
        message: `Your changes to ${entry.name} are not saved.`,
        confirmLabel: 'Discard'
      });
      if (!ok) return;
    }
    onClose();
  }

  async function save(force = false) {
    if (loaded.state !== 'text' || saving) return;
    setSaving(true);
    try {
      const saved = await uploadFile<FileEntry>(
        filesUrl(volume, '/content', { path, expectMtime: force ? undefined : loaded.mtime || undefined }),
        new Blob([text]),
        undefined,
        'PUT'
      );
      setLoaded({ state: 'text', text, mtime: saved.mtime });
      toast(`Saved ${entry.name}`, 'success');
      onSaved();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CHANGED') {
        const ok = await confirmDialog({
          title: 'The file was changed meanwhile',
          message: `${entry.name} was changed in the volume since you opened it. Save anyway and replace those changes?`,
          confirmLabel: 'Replace'
        });
        setSaving(false);
        if (ok) await save(true);
        return;
      }
      toast(errorMessage(e), 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      wide
      title={`${path}${dirty ? ' •' : ''}`}
      onClose={() => void close()}
      footer={
        <>
          <a
            href={downloadUrl}
            download
            className="inline-flex items-center rounded-md px-3 py-2 text-sm font-medium text-slate-300 hover:bg-slate-800 sm:py-1.5"
          >
            Download
          </a>
          {loaded.state === 'text' && (
            <Button onClick={() => void save()} loading={saving} disabled={!dirty}>
              Save
            </Button>
          )}
        </>
      }
    >
      {loaded.state === 'loading' && <Spinner label="Loading file…" />}
      {loaded.state === 'error' && <p className="text-sm text-rose-400">{loaded.message}</p>}
      {loaded.state === 'binary' && (
        <p className="text-sm text-slate-400">
          This is not a text file, so it cannot be edited here. Download it instead.
        </p>
      )}
      {loaded.state === 'large' && (
        <p className="text-sm text-slate-400">
          This file is {fmtSize(entry.size)}, too large to edit here (up to {fmtSize(MAX_EDIT_BYTES)}). Download it
          instead.
        </p>
      )}
      {loaded.state === 'text' && (
        <Textarea
          autoFocus
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 's') {
              e.preventDefault();
              void save();
            }
          }}
          className="h-[60dvh] resize-y whitespace-pre"
          wrap="off"
        />
      )}
      {loaded.state === 'text' && (
        <p className="mt-2 text-xs text-slate-500">
          {permString(entry.mode, entry.type)} {entry.uid}:{entry.gid} · Ctrl+S saves · owner and permissions are kept
        </p>
      )}
    </Modal>
  );
}
