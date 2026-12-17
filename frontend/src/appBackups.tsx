/** Admin → Backups: the backups of Docker Web UI itself, and the storage locations all backups are copied to. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorMessage, fmtSize, timeAgo, uploadFile } from './api';
import { Check, CopyBadges, NumberInput, when, type BackupCopy } from './backups';
import { BackupTargetsCard, type Target } from './backupTargets';
import { confirmDialog } from './confirm';
import { ScheduleField } from './schedule';
import { Badge, Button, Card, Field, Modal, Select, Spinner, toast, type Tone } from './ui';

interface Settings {
  cron: string | null;
  timezone: string;
  beforeUpdate: boolean;
  keep: number;
}

interface AppBackup {
  name: string;
  kind: 'manual' | 'scheduled' | 'update' | 'restore' | 'uploaded';
  createdAt: string;
  bytes: number;
  copies: BackupCopy[];
}

interface Overview {
  settings: Settings;
  nextRun: string | null;
  lastError: string | null;
  folder: string;
  backups: AppBackup[];
}

const KIND: Record<AppBackup['kind'], { label: string; tone: Tone }> = {
  manual: { label: 'by hand', tone: 'slate' },
  scheduled: { label: 'scheduled', tone: 'cyan' },
  update: { label: 'before update', tone: 'violet' },
  restore: { label: 'before restore', tone: 'amber' },
  uploaded: { label: 'uploaded', tone: 'slate' }
};

const SHOWN = 8;

export function AppBackups() {
  const [data, setData] = useState<Overview | null>(null);
  const [targets, setTargets] = useState<Target[]>([]);
  const [edits, setEdits] = useState<Partial<Settings>>({});
  const [busy, setBusy] = useState('');
  const [all, setAll] = useState(false);
  const [finding, setFinding] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    try {
      const [overview, t] = await Promise.all([
        api.get<Overview>('/api/app-backups'),
        api.get<{ targets: Target[] }>('/api/backup-targets')
      ]);
      setData(overview);
      setTargets(t.targets);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // Copies are made in the background.
  const copying =
    targets.some((t) => t.copies.waiting > 0 && !t.lastError) ||
    data?.backups.some((b) => b.copies.some((c) => c.status === 'running'));
  useEffect(() => {
    if (!copying) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [copying, load]);

  async function run(what: string, work: () => Promise<string | void>) {
    setBusy(what);
    try {
      const message = await work();
      if (message) toast(message, 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy('');
      await load();
    }
  }

  if (!data) return <Spinner label="Loading backups…" />;
  const settings = { ...data.settings, ...edits };
  const edit = (part: Partial<Settings>) => setEdits((e) => ({ ...e, ...part }));

  const save = () =>
    run('save', async () => {
      await api.put('/api/app-backups/settings', settings);
      setEdits({});
      return 'Backup settings saved';
    });

  async function remove(b: AppBackup) {
    const ok = await confirmDialog({
      title: `Delete the backup from ${when(b.createdAt)}?`,
      message: b.copies.length
        ? `It is deleted here and at ${b.copies.map((c) => c.target).join(', ')}. This cannot be undone.`
        : 'This cannot be undone.',
      confirmLabel: 'Delete backup'
    });
    if (ok)
      await run(b.name, async () => {
        await api.del(`/api/app-backups/${b.name}`);
        return 'Backup deleted';
      });
  }

  async function restore(b: Pick<AppBackup, 'name' | 'createdAt'>) {
    const ok = await confirmDialog({
      title: `Restore the backup from ${when(b.createdAt)}?`,
      message: (
        <div className="space-y-2">
          <p>
            Stacks with their compose files and .env, users, tokens, servers and all settings become what they were
            then. Everything changed since is lost, and everyone has to sign in again.
          </p>
          <p>
            Containers and their volumes are not touched. The state as it is now is backed up first. Docker Web UI
            restarts afterwards.
          </p>
        </div>
      ),
      confirmLabel: 'Restore'
    });
    if (!ok) return;
    setBusy(b.name);
    const send = (otherSecret: boolean) => api.post(`/api/app-backups/${b.name}/restore`, { otherSecret });
    try {
      try {
        await send(false);
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'OTHER_SECRET') throw e;
        const anyway = await confirmDialog({
          title: 'This backup was made with another APP_SECRET',
          message:
            'It is best to cancel, put the old APP_SECRET into the .env of Docker Web UI and try again. Otherwise ' +
            'the .env files of stacks, registry logins, server keys and 2FA in the backup cannot be read and have to ' +
            'be set up again.',
          confirmLabel: 'Restore without them'
        });
        if (!anyway) return setBusy('');
        await send(true);
      }
      setRestarting(true);
      await waitForRestart();
      window.location.assign('/');
    } catch (e) {
      setRestarting(false);
      setBusy('');
      toast(errorMessage(e), 'error');
      await load();
    }
  }

  const upload = (file: File) =>
    run('upload', async () => {
      await uploadFile('/api/app-backups/upload', file);
      return 'Backup uploaded: you can restore it now';
    });

  const shown = all ? data.backups : data.backups.slice(0, SHOWN);
  return (
    <div className="space-y-4">
      <Card
        title="Docker Web UI"
        action={
          <Button
            loading={busy === 'create'}
            disabled={!!busy}
            onClick={() =>
              void run('create', async () => {
                await api.post('/api/app-backups');
                return 'Backed up';
              })
            }
          >
            Back up now
          </Button>
        }
      >
        <p className="text-sm text-slate-400">
          Everything Docker Web UI knows: stacks with their compose files and .env, users, servers, settings and the
          activity log. The volumes of your stacks are backed up on each stack&apos;s own Backups tab.
        </p>
        <p className="mt-2 text-sm text-amber-200/90">
          Keep a copy of your <code>.env</code> somewhere else. Without its <code>APP_SECRET</code>, passwords and keys
          in a backup cannot be read.
        </p>
        {data.lastError && (
          <p className="mt-3 break-words rounded-md border border-rose-800 bg-rose-950 px-3 py-2 text-sm text-rose-300">
            The last backup failed: {data.lastError}
          </p>
        )}
        {data.backups.length === 0 ? (
          <p className="mt-4 text-sm text-slate-500">No backups yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-slate-800 border-t border-slate-800">
            {shown.map((b) => (
              <li key={b.name} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium text-slate-200" title={timeAgo(b.createdAt)}>
                    {when(b.createdAt)}
                  </span>
                  <Badge tone={KIND[b.kind].tone}>{KIND[b.kind].label}</Badge>
                  <CopyBadges copies={b.copies} />
                  <a
                    href={`/api/app-backups/${b.name}/file`}
                    download
                    className="text-xs text-cyan-400 hover:underline"
                    title="Download"
                  >
                    {fmtSize(b.bytes)}
                  </a>
                </div>
                <div className="flex gap-1">
                  <Button
                    variant="secondary"
                    className="text-xs"
                    loading={busy === b.name}
                    disabled={!!busy}
                    onClick={() => void restore(b)}
                  >
                    Restore
                  </Button>
                  <Button variant="ghost" className="text-xs" disabled={!!busy} onClick={() => void remove(b)}>
                    Delete
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {data.backups.length > SHOWN && (
          <Button variant="ghost" className="mt-1 text-xs" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${data.backups.length}`}
          </Button>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
          <input
            ref={fileInput}
            type="file"
            accept=".gz,application/gzip"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void upload(file);
            }}
          />
          <Button
            variant="secondary"
            className="text-xs"
            loading={busy === 'upload'}
            disabled={!!busy}
            onClick={() => fileInput.current?.click()}
          >
            Upload a backup
          </Button>
          {targets.length > 0 && (
            <Button variant="secondary" className="text-xs" disabled={!!busy} onClick={() => setFinding(true)}>
              Find backups off-site
            </Button>
          )}
          <span className="break-all text-xs text-slate-500">
            Kept in <code className="text-slate-400">{data.folder}</code>
          </span>
        </div>
      </Card>

      <BackupTargetsCard targets={targets} reload={load} />

      <Card title="Backup settings of Docker Web UI">
        <div className="space-y-5 text-sm">
          <ScheduleField
            label="Back up automatically"
            note="Takes seconds and interrupts nothing."
            value={{ cron: settings.cron, timezone: settings.timezone }}
            onChange={(s) => edit({ cron: s.cron, timezone: s.timezone })}
          />
          <Check
            checked={settings.beforeUpdate}
            onChange={(beforeUpdate) => edit({ beforeUpdate })}
            label="Back up before Docker Web UI is updated"
            hint="For updates started under Admin → Updates. If the backup fails, the update is not installed."
          />
          <Field label="Scheduled backups to keep">
            <NumberInput value={settings.keep} max={365} onChange={(keep) => edit({ keep })} />
          </Field>
          <Button onClick={() => void save()} loading={busy === 'save'} disabled={Object.keys(edits).length === 0}>
            Save
          </Button>
        </div>
      </Card>

      {finding && (
        <FindBackups
          targets={targets}
          known={data.backups.map((b) => b.name)}
          onClose={() => setFinding(false)}
          onFetched={load}
        />
      )}
      {restarting && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/90 p-6 text-center">
          <div className="max-w-sm space-y-3">
            <Spinner />
            <p className="text-base font-semibold text-slate-100">Restarting Docker Web UI…</p>
            <p className="text-sm text-slate-400">
              The backup is restored. Sign in with a user and password from the time of the backup.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

/** Until the server has gone and come back. */
async function waitForRestart(): Promise<void> {
  const until = Date.now() + 2 * 60_000;
  await new Promise((r) => setTimeout(r, 3000));
  while (Date.now() < until) {
    const up = await fetch('/healthz', { cache: 'no-store' }).then(
      (r) => r.ok,
      () => false
    );
    if (up) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error('The backup is restored, but Docker Web UI did not start again. Start it: docker compose up -d');
}

/** The backups of Docker Web UI at a storage location that are not here, e.g. after moving to a new server. */
function FindBackups({
  targets,
  known,
  onClose,
  onFetched
}: {
  targets: Target[];
  known: string[];
  onClose: () => void;
  onFetched: () => Promise<void>;
}) {
  const [id, setId] = useState(targets[0].id);
  const [found, setFound] = useState<Omit<AppBackup, 'bytes' | 'copies'>[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  useEffect(() => {
    let stale = false;
    setFound(null);
    setError('');
    api
      .get<{ backups: AppBackup[] }>(`/api/backup-targets/${id}/app-backups`)
      .then((r) => !stale && setFound(r.backups))
      .catch((e: unknown) => !stale && setError(errorMessage(e)));
    return () => {
      stale = true;
    };
  }, [id]);

  async function fetchBackup(name: string) {
    setBusy(name);
    try {
      await api.post(`/api/backup-targets/${id}/app-backups/${name}/fetch`);
      toast('Downloaded: you can restore it now', 'success');
      await onFetched();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <Modal open title="Find backups off-site" onClose={onClose}>
      <div className="space-y-4 text-sm">
        <p className="text-slate-400">
          Backups of Docker Web UI at a storage location, also those another installation made. Download one to restore
          it.
        </p>
        <Field label="Storage location">
          <Select value={id} onChange={(e) => setId(Number(e.target.value))} className="w-full">
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
        </Field>
        {error ? (
          <p className="break-words text-rose-400">{error}</p>
        ) : !found ? (
          <Spinner label="Looking…" />
        ) : found.length === 0 ? (
          <p className="text-slate-500">There are none.</p>
        ) : (
          <ul className="divide-y divide-slate-800">
            {found.map((b) => (
              <li key={b.name} className="flex items-center gap-2 py-2">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span className="text-slate-200">{when(b.createdAt)}</span>
                  <Badge tone={KIND[b.kind].tone}>{KIND[b.kind].label}</Badge>
                </div>
                {known.includes(b.name) ? (
                  <span className="text-xs text-slate-500">here</span>
                ) : (
                  <Button
                    variant="secondary"
                    className="text-xs"
                    loading={busy === b.name}
                    disabled={!!busy}
                    onClick={() => void fetchBackup(b.name)}
                  >
                    Download
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
