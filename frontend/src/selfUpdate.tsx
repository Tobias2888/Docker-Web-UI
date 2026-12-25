import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, errorMessage } from './api';
import { confirmDialog } from './confirm';
import { Badge, Button, Card, Spinner, toast } from './ui';
import { RESOLVE_POLL_MS, versionChange, type ContainerUpdate } from './updates';

/** Docker Web UI's own version and updating it (see the server's selfupdate.ts). */

export interface SelfInfo {
  version: string;
  containerId: string | null;
  image: string | null;
  project: string | null;
  service: string | null;
  workingDir: string | null;
  configFiles: string[];
  updateStatus: 'up_to_date' | 'update_available' | 'unknown';
  updateReason?: string;
  /** The app and the other running services of its project (the database), updated together. */
  services: ContainerUpdate[];
  /** The versions of new images are still being looked up. */
  resolvingVersions: boolean;
  supported: boolean;
  reason?: string;
  hostCommand: string;
  updating: boolean;
  lastError: string | null;
}

interface SelfUpdateResult {
  started: boolean;
  upToDate: boolean;
  services: string[];
  skipped: Array<{ service: string; image: string; error: string }>;
}

const POLL_MS = 2000;
const GIVE_UP_MS = 3 * 60_000;

export function useSelfInfo(enabled: boolean) {
  const [info, setInfo] = useState<SelfInfo | null>(null);
  const reload = useCallback(async () => {
    try {
      setInfo(await api.get<SelfInfo>('/api/self'));
    } catch {
      // extra information: the page works without it
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    void reload();
    const t = setInterval(() => void reload(), 5 * 60_000);
    return () => clearInterval(t);
  }, [enabled, reload]);
  // Which version "newer" is comes in after the check: asked for again until it is known.
  const resolving = enabled && !!info?.resolvingVersions;
  useEffect(() => {
    if (!resolving) return;
    const t = setTimeout(() => void reload(), RESOLVE_POLL_MS);
    return () => clearTimeout(t);
  }, [resolving, info, reload]);
  return { info, setInfo, reload };
}

/**
 * Waits for the update to finish: either the app comes back with another container id, or (when only other
 * services such as the database had a new image) the same app reports that the helper is done.
 * Resolves 'done', 'failed' (the old app kept running and the helper reported an error) or 'timeout'.
 */
async function waitForNewVersion(oldContainerId: string | null): Promise<'done' | 'failed' | 'timeout'> {
  const start = Date.now();
  let wentAway = false;
  while (Date.now() - start < GIVE_UP_MS) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    try {
      const res = await fetch('/healthz', { cache: 'no-store' });
      if (!res.ok) {
        wentAway = true;
        continue;
      }
      const self = await api.get<SelfInfo>('/api/self');
      if (self.containerId !== oldContainerId) return 'done';
      if (!self.updating) return self.lastError ? 'failed' : 'done';
    } catch (e) {
      // Back, but refusing this request (signed out, say): reloading sorts it out. A 5xx is the database restarting.
      if (wentAway && e instanceof ApiError && e.status < 500) return 'done';
      wentAway = true;
    }
  }
  return 'timeout';
}

export function SelfUpdateCard() {
  const { info, setInfo, reload } = useSelfInfo(true);
  const [checking, setChecking] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'pulling' | 'restarting'>('idle');

  async function check() {
    setChecking(true);
    try {
      const next = await api.post<SelfInfo>('/api/self/check');
      setInfo(next);
      toast(
        next.updateStatus === 'update_available' ? 'An update is available' : 'Docker Web UI is up to date',
        'success'
      );
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setChecking(false);
    }
  }

  async function update() {
    if (!info) return;
    const ok = await confirmDialog({
      title: 'Update Docker Web UI?',
      message: (
        <>
          The newest images of the app and the other services in its stack, such as the database, are pulled, and the
          containers with a new image are recreated. The database is backed up first (see Admin → Backups) and its
          volume is kept. The UI is unavailable for about a minute, and running deploys and terminals are cut off.
        </>
      ),
      confirmLabel: 'Update',
      danger: false
    });
    if (!ok) return;
    setPhase('pulling');
    try {
      const r = await api.post<SelfUpdateResult>('/api/self/update');
      for (const s of r.skipped) toast(`Could not pull ${s.image} for ${s.service}: ${s.error}`, 'error');
      if (!r.started) {
        if (r.upToDate) toast('Already running the newest images', 'success');
        setPhase('idle');
        void reload();
        return;
      }
      setPhase('restarting');
      const outcome = await waitForNewVersion(info.containerId);
      if (outcome === 'done') {
        window.location.reload();
        return;
      }
      setPhase('idle');
      await reload();
      toast(
        outcome === 'failed'
          ? 'The update failed; see the error on this page'
          : `Docker Web UI did not come back in time. Check it on the host: ${info.hostCommand}`,
        'error'
      );
    } catch (e) {
      setPhase('idle');
      toast(errorMessage(e), 'error');
    }
  }

  if (!info) return <Spinner label="Loading version…" />;

  return (
    <>
      <Card title="Docker Web UI">
        <div className="space-y-4">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
            <dt className="text-slate-500">Version</dt>
            <dd className="font-mono text-slate-200">{info.version}</dd>
            {info.image && (
              <>
                <dt className="text-slate-500">Image</dt>
                <dd className="break-all font-mono text-slate-200">{info.image}</dd>
              </>
            )}
            {info.project && (
              <>
                <dt className="text-slate-500">Compose project</dt>
                <dd className="break-all font-mono text-slate-200">
                  {info.project} · {info.service}
                </dd>
              </>
            )}
            <dt className="text-slate-500">Status</dt>
            <dd>
              {info.updateStatus === 'update_available' ? (
                <Badge tone="cyan">update available</Badge>
              ) : info.updateStatus === 'up_to_date' ? (
                <Badge tone="green">up to date</Badge>
              ) : (
                <span className="text-slate-400">{info.updateReason ?? 'unknown'}</span>
              )}
            </dd>
          </dl>

          {info.services.length > 1 && (
            <ul className="divide-y divide-slate-800 rounded-md border border-slate-800 text-sm">
              {info.services.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div className="min-w-0">
                    <div className="text-slate-200">{s.service ?? s.name}</div>
                    <div className="break-all font-mono text-xs text-slate-500">{s.image}</div>
                  </div>
                  <div className="shrink-0 text-right">
                    {s.status === 'update_available' ? (
                      <Badge tone="cyan">{versionChange(s)}</Badge>
                    ) : s.status === 'up_to_date' ? (
                      <Badge tone="green">up to date</Badge>
                    ) : (
                      <span className="text-xs text-slate-400" title={s.reason}>
                        unknown
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {info.lastError && (
            <div className="rounded-md border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
              <div className="mb-1 font-medium">The last update failed:</div>
              <pre className="whitespace-pre-wrap break-all font-mono">{info.lastError}</pre>
            </div>
          )}

          {info.supported ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button className="w-full sm:w-auto" loading={phase !== 'idle'} onClick={() => void update()}>
                Update Docker Web UI
              </Button>
              <Button
                variant="secondary"
                className="w-full sm:w-auto"
                loading={checking}
                onClick={() => void check()}
                title="Ask the registry whether a newer image exists"
              >
                Check now
              </Button>
            </div>
          ) : (
            <p className="text-sm text-slate-400">
              {info.reason} Update it on the host instead:{' '}
              <code className="break-all rounded bg-slate-950/60 px-1">{info.hostCommand}</code>
            </p>
          )}
        </div>
      </Card>

      {phase !== 'idle' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/90 p-6 text-center">
          <div className="max-w-sm space-y-3">
            <Spinner />
            <p className="text-base font-semibold text-slate-100">
              {phase === 'pulling' ? 'Downloading the new version…' : 'Restarting Docker Web UI…'}
            </p>
            <p className="text-sm text-slate-400">The page reloads by itself once the new version is up.</p>
          </div>
        </div>
      )}
    </>
  );
}
