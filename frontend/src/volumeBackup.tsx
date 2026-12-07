import { useState, type FormEvent } from 'react';
import { api, containerName, envUrl, errorMessage, fmtSize, uploadFile } from './api';
import { Button, Input, Modal, toast } from './ui';
import type { ContainerSummary } from './types';

/** Backup and restore of volumes (export as .tar.gz, import into an existing or a new volume). */

export const ACTIVE_STATES = new Set(['running', 'restarting', 'paused']);

/**
 * Containers that use the volume and may write to it (running, restarting, paused): a backup taken under them
 * can be inconsistent, and restoring under them can damage their live data. The server refuses both then.
 */
export function activeUsers(containers: ContainerSummary[], volumeName: string): string[] {
  return containers
    .filter(
      (c) => ACTIVE_STATES.has(c.State) && (c.Mounts ?? []).some((m) => m.Type === 'volume' && m.Name === volumeName)
    )
    .map(containerName);
}

/**
 * Export and Import buttons for one volume, disabled (with the reason) while containers that may write to it
 * run: the server refuses both then.
 */
export function VolumeBackupActions({
  name,
  activeUsers: users,
  onDone
}: {
  name: string;
  /** Running / restarting / paused containers that use the volume. */
  activeUsers: string[];
  onDone: () => void;
}) {
  const [restoring, setRestoring] = useState(false);
  const blockedTitle = users.length > 0 ? `Stop the containers using it first: ${users.join(', ')}` : undefined;
  return (
    <>
      {blockedTitle ? (
        <Button variant="ghost" className="text-xs" disabled title={blockedTitle}>
          Export
        </Button>
      ) : (
        <a
          href={envUrl(`/api/volumes/${encodeURIComponent(name)}/export`)}
          download
          title="Download the volume's files as .tar.gz"
          className="inline-flex items-center rounded-md px-3 py-2 text-xs font-medium text-slate-300 transition-colors hover:bg-slate-800 sm:py-1.5"
        >
          Export
        </a>
      )}
      <Button
        variant="ghost"
        className="text-xs"
        onClick={() => setRestoring(true)}
        disabled={users.length > 0}
        title={blockedTitle ?? 'Restore a backup into this volume'}
      >
        Import
      </Button>
      {restoring && (
        <RestoreModal target={name} runningUsers={users} onClose={() => setRestoring(false)} onDone={onDone} />
      )}
    </>
  );
}

/** `myvol-2026-12-07-10-30-00.tar.gz` (as exported) → `myvol`. */
function volumeNameFromFile(fileName: string): string {
  return fileName
    .replace(/\.(tar\.gz|tgz|tar)$/i, '')
    .replace(/-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/, '')
    .replace(/[^a-zA-Z0-9_.-]/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '');
}

/** Restores a .tar / .tar.gz backup into an existing volume (target) or a new one (target null). */
export function RestoreModal({
  target,
  runningUsers,
  onClose,
  onDone
}: {
  target: string | null;
  runningUsers: string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [newName, setNewName] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  /** Containers that must be stopped first; refreshed right before uploading. */
  const [users, setUsers] = useState(runningUsers);
  const [checking, setChecking] = useState(false);
  const busy = progress !== null;
  const blocked = target !== null && users.length > 0;
  const name = target ?? newName.trim();

  function pick(f: File | null) {
    setFile(f);
    if (f && target === null && !newName) setNewName(volumeNameFromFile(f.name));
  }

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!file || !name || busy || blocked) return;
    if (target) {
      // A container may have started since the page loaded: check before sending a possibly large file only
      // for the server to refuse it.
      setChecking(true);
      try {
        const now = activeUsers(await api.get<ContainerSummary[]>('/api/containers'), target);
        setUsers(now);
        if (now.length > 0) return;
      } catch {
        // could not check: the server checks again anyway
      } finally {
        setChecking(false);
      }
    }
    setProgress(0);
    try {
      const query = target ? '' : '?create=true';
      await uploadFile(`/api/volumes/${encodeURIComponent(name)}/import${query}`, file, setProgress);
      toast(target ? `Backup restored into ${name}` : `Volume ${name} created from backup`, 'success');
      onDone();
      onClose();
    } catch (err) {
      toast(errorMessage(err), 'error');
      setProgress(null);
    }
  }

  const uploaded = progress !== null && progress >= 1;
  return (
    <Modal
      open
      title={target ? `Import into ${target}` : 'Restore backup into a new volume'}
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={!file || !name || blocked} loading={busy || checking}>
            Restore
          </Button>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)} className="space-y-3 text-sm">
        <p className="text-slate-400">
          {target ? (
            <>
              Files in the archive replace files with the same path in the volume; other files in it are kept.
              Containers using the volume must be stopped.
            </>
          ) : (
            <>Creates a new volume and unpacks the archive into it.</>
          )}{' '}
          Accepts the <span className="font-mono">.tar.gz</span> files from Export, or any{' '}
          <span className="font-mono">.tar</span> / <span className="font-mono">.tar.gz</span> of a folder&apos;s
          contents.
        </p>
        {blocked && (
          <p className="rounded-md border border-rose-800/60 bg-rose-950/40 px-3 py-2 text-xs text-rose-300">
            In use by running containers: {users.join(', ')}. Stop them before restoring; restoring under a running
            container (e.g. a database) can damage its data.
          </p>
        )}
        <input
          type="file"
          accept=".tar,.gz,.tgz,application/gzip,application/x-tar"
          disabled={busy}
          onChange={(e) => pick(e.target.files?.[0] ?? null)}
          className="block w-full text-sm text-slate-300 file:mr-3 file:rounded-md file:border-0 file:bg-slate-800 file:px-3 file:py-1.5 file:text-slate-200 hover:file:bg-slate-700"
        />
        {target === null && (
          <label className="block">
            <span className="mb-1 block text-xs text-slate-500">Name of the new volume</span>
            <Input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="my-volume"
              disabled={busy}
              className="w-full"
            />
          </label>
        )}
        {busy && (
          <div>
            <div className="h-1.5 overflow-hidden rounded bg-slate-800">
              <div className="h-full bg-cyan-500 transition-all" style={{ width: `${Math.round(progress * 100)}%` }} />
            </div>
            <p className="mt-1 text-xs text-slate-500">
              {uploaded
                ? 'Unpacking into the volume…'
                : `Uploading ${fmtSize(file?.size ?? 0)}… ${Math.round(progress * 100)}%`}
            </p>
          </div>
        )}
      </form>
    </Modal>
  );
}
