/** The "Backups" tab of a stack: its volume backups, and the versions it can be rolled back to. */
import { useCallback, useEffect, useState } from 'react';
import { api, envUrl, errorMessage, fmtSize, short, timeAgo } from './api';
import { confirmDialog } from './confirm';
import { ScheduleField } from './schedule';
import { Badge, Button, Card, Field, Input, Spinner, toast, type Tone } from './ui';
import type { StackDetail } from './types';

interface BackupSettings {
  cron: string | null;
  timezone: string;
  beforeUpdate: boolean;
  pause: boolean;
  keep: number;
  keepUpdates: number;
  exclude: string[];
}

interface BackupInfo {
  id: number;
  kind: 'manual' | 'scheduled' | 'update' | 'restore';
  status: 'running' | 'success' | 'failed';
  error: string | null;
  started_at: string;
  finished_at: string | null;
  version_id: number | null;
  volumes: { name: string; bytes: number }[];
}

interface VersionInfo {
  id: number;
  current: boolean;
  active_at: string;
  created_at: string;
  images: { service: string; ref: string; imageId: string; digest: string | null }[];
  configChanged: boolean;
  /** When the backup was taken that has this version's data. */
  backup: string | null;
}

interface Overview {
  settings: BackupSettings;
  nextRun: string | null;
  /** Null while the server cannot be reached. */
  volumes: { name: string; excluded: boolean; reason: string | null }[] | null;
  folder: string | null;
  backups: BackupInfo[];
  versions: VersionInfo[];
}

export interface JobRequest {
  action: 'backup' | 'restore' | 'rollback';
  path: string;
  body?: object;
}

const KIND: Record<BackupInfo['kind'], { label: string; tone: Tone; title: string }> = {
  manual: { label: 'by hand', tone: 'slate', title: 'Kept until you delete it' },
  scheduled: { label: 'scheduled', tone: 'cyan', title: 'Taken by the schedule' },
  update: { label: 'before update', tone: 'violet', title: 'Taken right before a pull & redeploy or a rollback' },
  restore: { label: 'before restore', tone: 'amber', title: 'What the volumes held before another backup was restored' }
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function BackupsTab({
  stack,
  isAdmin,
  busy,
  refreshKey,
  onRun,
  onDirty
}: {
  stack: StackDetail;
  isAdmin: boolean;
  /** Something is running for the stack already. */
  busy: boolean;
  /** Reloads when it changes, e.g. after a job. */
  refreshKey: string;
  onRun: (job: JobRequest) => void;
  onDirty: (dirty: boolean) => void;
}) {
  const base = `/api/stacks/${stack.name}`;
  const canManage = stack.level === 'manage';
  const canDeploy = canManage || stack.level === 'deploy';
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [edits, setEdits] = useState<Partial<BackupSettings>>({});
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.get<Overview>(`${base}/backups`));
      setError('');
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [base]);
  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const dirty = Object.keys(edits).length > 0;
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when it changes
  }, [dirty]);

  if (!data) return error ? <p className="text-sm text-rose-400">{error}</p> : <Spinner label="Loading backups…" />;
  const { backups, versions, volumes } = data;
  const settings = { ...data.settings, ...edits };
  const edit = (part: Partial<BackupSettings>) => setEdits((e) => ({ ...e, ...part }));

  async function save() {
    setSaving(true);
    try {
      await api.put(`${base}/backups/settings`, settings);
      await load();
      setEdits({});
      toast('Backup settings saved', 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function restore(b: BackupInfo) {
    const ok = await confirmDialog({
      title: `Restore the backup from ${when(b.started_at)}?`,
      message: (
        <div className="space-y-2">
          <p>
            The stack is taken down, {b.volumes.map((v) => v.name).join(', ')} {b.volumes.length === 1 ? 'is' : 'are'}{' '}
            put back exactly as in the backup, and the stack is started again. Everything written since then is
            replaced.
          </p>
          <p>The data as it is now is backed up first, so you can undo this.</p>
        </div>
      ),
      confirmLabel: 'Restore'
    });
    if (ok) onRun({ action: 'restore', path: `${base}/backups/${b.id}/restore` });
  }

  async function remove(b: BackupInfo) {
    const ok = await confirmDialog({
      title: `Delete the backup from ${when(b.started_at)}?`,
      message: 'Its archives are deleted from the backup folder. This cannot be undone.',
      confirmLabel: 'Delete backup'
    });
    if (!ok) return;
    try {
      await api.del(`${base}/backups/${b.id}`);
      toast('Backup deleted', 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
    await load();
  }

  async function rollBack(v: VersionInfo) {
    // Read when the dialog closes; uncontrolled checkboxes need no state inside the dialog.
    let restoreData = false;
    let stopSchedule = isAdmin && !!stack.auto_redeploy_cron;
    const ok = await confirmDialog({
      title: `Go back to the version from ${when(v.created_at)}?`,
      message: (
        <div className="space-y-3">
          <p>
            The containers are recreated with these images
            {v.configChanged && ', and the compose file and .env from then replace the current ones'}:
          </p>
          <ImageChanges version={v} current={versions[0]} />
          {v.backup && canManage ? (
            <label className="flex items-start gap-2 text-slate-300">
              <input type="checkbox" className="mt-0.5" onChange={(e) => (restoreData = e.target.checked)} />
              <span>
                Also restore the volumes from {when(v.backup)}. Needed if the update changed the data so that the old
                version cannot read it, as with a new major version of a database. Everything written since then is
                replaced (and backed up first).
              </span>
            </label>
          ) : (
            <p className="text-slate-400">
              The volumes stay as they are{!v.backup && ': there is no backup from then'}.
            </p>
          )}
          {stack.auto_redeploy_cron &&
            (isAdmin ? (
              <label className="flex items-start gap-2 text-slate-300">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  defaultChecked
                  onChange={(e) => (stopSchedule = e.target.checked)}
                />
                <span>Switch off the automatic redeploy, which would install the newer version again.</span>
              </label>
            ) : (
              <p className="text-amber-300">The automatic redeploy will install the newer version again.</p>
            ))}
        </div>
      ),
      confirmLabel: 'Roll back'
    });
    if (ok)
      onRun({ action: 'rollback', path: `${base}/rollback`, body: { versionId: v.id, restoreData, stopSchedule } });
  }

  const earlier = versions.filter((v) => !v.current);
  const total = backups.reduce((sum, b) => sum + b.volumes.reduce((n, v) => n + v.bytes, 0), 0);

  return (
    <div className="space-y-4">
      <Card
        title={`Backups${backups.length ? ` (${backups.length})` : ''}`}
        action={
          canDeploy && (
            <Button
              onClick={() => onRun({ action: 'backup', path: `${base}/backups` })}
              disabled={busy || volumes?.every((v) => v.excluded || v.reason)}
            >
              Back up now
            </Button>
          )
        }
      >
        {backups.length === 0 ? (
          <p className="text-sm text-slate-500">
            {volumes?.length === 0
              ? 'This stack has no volumes of its own, so there is nothing to back up.'
              : 'No backups yet.'}
          </p>
        ) : (
          <ul className="divide-y divide-slate-800">
            {backups.map((b) => (
              <li key={b.id} className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium text-slate-200" title={timeAgo(b.started_at)}>
                      {when(b.started_at)}
                    </span>
                    <Badge tone={KIND[b.kind].tone} title={KIND[b.kind].title}>
                      {KIND[b.kind].label}
                    </Badge>
                    {b.status === 'running' && <Badge tone="cyan">running</Badge>}
                    {b.status === 'failed' && <Badge tone="rose">failed</Badge>}
                  </div>
                  {b.error ? (
                    <p className="mt-0.5 break-words text-xs text-rose-300">{b.error}</p>
                  ) : (
                    <p className="mt-0.5 break-words text-xs text-slate-500">
                      {b.volumes.map((v, i) => (
                        <span key={v.name}>
                          {i > 0 && ' · '}
                          {canManage ? (
                            <a
                              href={envUrl(`${base}/backups/${b.id}/files/${encodeURIComponent(v.name)}`)}
                              download
                              className="text-cyan-400 hover:underline"
                              title="Download as .tar.gz"
                            >
                              {v.name}
                            </a>
                          ) : (
                            v.name
                          )}{' '}
                          {fmtSize(v.bytes)}
                        </span>
                      ))}
                    </p>
                  )}
                </div>
                {canManage && b.status !== 'running' && (
                  <div className="flex gap-1">
                    {b.status === 'success' && (
                      <Button variant="secondary" className="text-xs" disabled={busy} onClick={() => void restore(b)}>
                        Restore
                      </Button>
                    )}
                    <Button variant="ghost" className="text-xs" disabled={busy} onClick={() => void remove(b)}>
                      Delete
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {(total > 0 || data.folder) && (
          <p className="mt-3 break-words border-t border-slate-800 pt-3 text-xs text-slate-500">
            {total > 0 && `${fmtSize(total)} in total. `}
            {data.folder && (
              <>
                Kept in <code className="text-slate-400">{data.folder}</code>
              </>
            )}
          </p>
        )}
      </Card>

      <Card title="Versions">
        {earlier.length === 0 ? (
          <p className="text-sm text-slate-500">
            {versions.length
              ? 'Only the current version is known. After the next update you can go back to it here.'
              : 'Versions are recorded with every deploy from now on. After an update you can go back here.'}
          </p>
        ) : (
          <ul className="divide-y divide-slate-800">
            {versions.map((v) => (
              <li key={v.id} className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-start">
                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium text-slate-200">Deployed {when(v.created_at)}</span>
                    {v.current && <Badge tone="green">current</Badge>}
                    {v.backup && !v.current && (
                      <Badge tone="violet" title={`Backup from ${when(v.backup)}`}>
                        data available
                      </Badge>
                    )}
                  </div>
                  {v.current ? (
                    <p className="text-xs text-slate-500">
                      {v.images.length} {v.images.length === 1 ? 'service' : 'services'}
                    </p>
                  ) : (
                    <ImageChanges version={v} current={versions[0]} />
                  )}
                </div>
                {!v.current && canDeploy && (
                  <Button
                    variant="secondary"
                    className="self-start text-xs"
                    disabled={busy}
                    onClick={() => void rollBack(v)}
                  >
                    Roll back
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {isAdmin && (
        <Card title="Backup settings">
          <div className="space-y-5 text-sm">
            <ScheduleField
              label="Back up automatically"
              note="Needs no downtime: containers are only paused while their files are read."
              value={{ cron: settings.cron, timezone: settings.timezone }}
              onChange={(s) => edit({ cron: s.cron, timezone: s.timezone })}
            />
            <div className="space-y-3">
              <Check
                checked={settings.beforeUpdate}
                onChange={(beforeUpdate) => edit({ beforeUpdate })}
                label="Back up before every Pull & redeploy"
                hint="Also when it is started by the schedule, a webhook or the API. If the backup fails, the update is not installed."
              />
              <Check
                checked={settings.pause}
                onChange={(pause) => edit({ pause })}
                label="Pause containers while their files are read"
                hint="So that all files are from the same moment. Without it, the backup of a running database can be unusable."
              />
            </div>
            <div className="flex flex-wrap gap-3">
              <Field label="Scheduled backups to keep">
                <NumberInput value={settings.keep} max={365} onChange={(keep) => edit({ keep })} />
              </Field>
              <Field label="Backups before updates to keep">
                <NumberInput value={settings.keepUpdates} max={100} onChange={(keepUpdates) => edit({ keepUpdates })} />
              </Field>
            </div>
            {volumes && volumes.length > 0 && (
              <div>
                <div className="mb-1.5 text-xs text-slate-400">Volumes</div>
                <div className="space-y-2">
                  {volumes.map((v) => (
                    <Check
                      key={v.name}
                      checked={!v.reason && !settings.exclude.includes(v.name)}
                      disabled={!!v.reason}
                      onChange={(on) =>
                        edit({
                          exclude: on ? settings.exclude.filter((n) => n !== v.name) : [...settings.exclude, v.name]
                        })
                      }
                      label={v.name}
                      hint={v.reason ? `Not possible: it ${v.reason}` : undefined}
                    />
                  ))}
                </div>
              </div>
            )}
            <p className="text-xs text-slate-500">
              Only named volumes are backed up. Files in the stack folder or other host folders (such as ./data) are
              not.
            </p>
            <Button onClick={() => void save()} loading={saving} disabled={!dirty}>
              Save
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}

/** The services a version has other images for than the current one. */
function ImageChanges({ version, current }: { version: VersionInfo; current: VersionInfo }) {
  const now = new Map(current.images.map((i) => [i.service, i]));
  const changed = version.images.filter((i) => now.get(i.service)?.imageId !== i.imageId);
  if (changed.length === 0) return <p className="text-xs text-slate-500">Same images, other compose file or .env</p>;
  const id = (i: { imageId: string }) => short(i.imageId.replace('sha256:', ''), 12);
  return (
    <ul className="space-y-0.5 text-xs">
      {changed.map((i) => (
        <li key={i.service} className="break-words text-slate-400">
          <span className="text-slate-200">{i.service}</span> {i.ref}{' '}
          <span className="font-mono text-slate-500">{id(i)}</span>
          {now.has(i.service) && (
            <span className="text-slate-500">
              {' '}
              (now <span className="font-mono">{id(now.get(i.service)!)}</span>)
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function Check({
  checked,
  onChange,
  label,
  hint,
  disabled
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  label: string;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <label className={`flex items-start gap-2.5 ${disabled ? 'opacity-60' : 'cursor-pointer'}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 accent-cyan-500"
      />
      <span className="min-w-0">
        <span className="break-words text-slate-200">{label}</span>
        {hint && <span className="block text-xs text-slate-500">{hint}</span>}
      </span>
    </label>
  );
}

function NumberInput({ value, max, onChange }: { value: number; max: number; onChange: (n: number) => void }) {
  return (
    <Input
      type="number"
      inputMode="numeric"
      min={1}
      max={max}
      value={value || ''}
      onChange={(e) => onChange(Math.min(max, Math.max(0, Math.round(Number(e.target.value)))))}
      className="w-28"
    />
  );
}
