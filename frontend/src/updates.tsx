import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, errorMessage, timeAgo } from './api';
import { Badge, Button, toast } from './ui';
import { useEvents } from './ws';

/** Newer images in the registries than the containers run (see the server's update checker). */

export type UpdateStatus = 'up_to_date' | 'update_available' | 'unknown';

export interface ContainerUpdate {
  id: string;
  name: string;
  image: string;
  project: string | null;
  service: string | null;
  status: UpdateStatus;
  reason?: string;
  /** Version the container runs when its tag does not say (`latest` → `v2.12.1`). */
  version?: string;
  /** Version the tag points to in the registry now. */
  latestVersion?: string;
}

/** The tag in an image reference (`nginx:1.25` → `1.25`, `nginx` → `latest`). */
export function tagOf(image: string): string {
  const name = image.split('@')[0];
  const colon = name.lastIndexOf(':');
  return colon > name.lastIndexOf('/') ? name.slice(colon + 1) : 'latest';
}

/** "v2.12.0 → v2.12.1" for an update, from the versions found or else the tag; null when nothing is known. */
export function versionChange(u: ContainerUpdate): string | null {
  const from = u.version ?? tagOf(u.image);
  const to = u.latestVersion ?? (u.version ? null : tagOf(u.image));
  if (!to) return `${from} → newer`;
  return from === to ? `${from} (rebuilt)` : `${from} → ${to}`;
}

export interface UpdateReport {
  checkedAt: string | null;
  checking: boolean;
  /** The versions behind moving tags are still being looked up. */
  resolvingVersions: boolean;
  intervalHours: number;
  error: string | null;
  containers: ContainerUpdate[];
}

export interface Updates {
  report: UpdateReport | null;
  checking: boolean;
  check: () => Promise<void>;
  reload: () => Promise<void>;
  /** The container's update info, by full or short id. */
  forContainer: (id: string) => ContainerUpdate | undefined;
  /** Containers of the compose project that have an update. */
  forProject: (project: string) => ContainerUpdate[];
}

/** How often a report is asked for again while the versions of new images are being looked up. */
export const RESOLVE_POLL_MS = 3000;

export function useUpdates(): Updates {
  const [report, setReport] = useState<UpdateReport | null>(null);
  const [checking, setChecking] = useState(false);

  const reload = useCallback(async () => {
    try {
      setReport(await api.get<UpdateReport>('/api/updates'));
    } catch {
      // updates are extra information: the page works without them
    }
  }, []);

  useEffect(() => {
    void reload();
    const t = setInterval(() => void reload(), 60_000);
    return () => clearInterval(t);
  }, [reload]);

  // After a deploy the server checks that stack again, whoever started it.
  useEvents((msg) => {
    if (msg.type === 'updates.checked') void reload();
  });

  // Which version "newer" is comes in after the check: asked for again until it is known.
  const resolving = !!report?.resolvingVersions;
  useEffect(() => {
    if (!resolving) return;
    const t = setTimeout(() => void reload(), RESOLVE_POLL_MS);
    return () => clearTimeout(t);
  }, [resolving, report, reload]);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      const next = await api.post<UpdateReport>('/api/updates/check');
      setReport(next);
      const n = next.containers.filter((c) => c.status === 'update_available').length;
      toast(n ? `${n} container${n === 1 ? '' : 's'} can be updated` : 'Everything is up to date', 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setChecking(false);
    }
  }, []);

  return {
    report,
    checking: checking || !!report?.checking,
    check,
    reload,
    forContainer: (id) => (id ? report?.containers.find((c) => c.id.startsWith(id)) : undefined),
    forProject: (project) =>
      report?.containers.filter((c) => c.project === project && c.status === 'update_available') ?? []
  };
}

/** "update" badge for a container with a newer image in its registry; nothing otherwise. */
export function UpdateBadge({ update }: { update: ContainerUpdate | undefined }) {
  if (update?.status !== 'update_available') return null;
  return (
    <span title={`A newer ${update.image} is available in its registry: ${versionChange(update)}`}>
      <Badge tone="cyan">update</Badge>
    </span>
  );
}

/** "N updates" badge for a stack; nothing when none. */
export function StackUpdatesBadge({ updates }: { updates: ContainerUpdate[] }) {
  if (updates.length === 0) return null;
  const images = [...new Set(updates.map((u) => u.image))];
  return (
    <span title={`Newer images available: ${images.join(', ')}`}>
      <Badge tone="cyan">
        {updates.length} update{updates.length === 1 ? '' : 's'}
      </Badge>
    </span>
  );
}

/** "3 updates available · checked 2h ago · Check now", wrapping on small screens. */
export function UpdatesBar({ updates, className = '' }: { updates: Updates; className?: string }) {
  const { report } = updates;
  const n = report?.containers.filter((c) => c.status === 'update_available').length ?? 0;
  return (
    <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 ${className}`}>
      {report?.checkedAt ? (
        <>
          {n > 0 ? (
            <span className="font-medium text-cyan-300">
              {n} update{n === 1 ? '' : 's'} available
            </span>
          ) : (
            <span>Images up to date</span>
          )}
          <span title={new Date(report.checkedAt).toLocaleString()}>· checked {timeAgo(report.checkedAt)}</span>
          {report.intervalHours > 0 && (
            <span title="Checks run in the background, also while this page is closed">
              · every {report.intervalHours}h
            </span>
          )}
        </>
      ) : (
        <span>Not checked for image updates yet</span>
      )}
      <Button
        variant="ghost"
        className="text-xs"
        loading={updates.checking}
        onClick={() => void updates.check()}
        title="Ask the registries whether newer images exist for the tags in use"
      >
        Check now
      </Button>
    </div>
  );
}

/** Box naming what can be updated, with how to do it (a button or a hint); nothing when there is nothing. */
export function UpdatesNotice({
  updates,
  children
}: {
  updates: ContainerUpdate[];
  /** The way to update: a button, or a hint. */
  children: ReactNode;
}) {
  if (updates.length === 0) return null;
  const lines = [...new Map(updates.map((u) => [`${u.image} ${versionChange(u)}`, u])).values()];
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-4 py-3 text-sm text-cyan-100 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="font-medium">Newer images available</div>
        <ul className="space-y-0.5 font-mono text-xs text-cyan-200/80">
          {lines.map((u) => (
            <li key={`${u.image} ${versionChange(u)}`} className="break-words">
              {u.image} <span className="whitespace-nowrap text-cyan-100">{versionChange(u)}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
