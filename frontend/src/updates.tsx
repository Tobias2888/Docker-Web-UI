import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, errorMessage, timeAgo } from './api';
import { Badge, Button, toast } from './ui';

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
}

export interface UpdateReport {
  checkedAt: string | null;
  checking: boolean;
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
    <span title={`A newer ${update.image} is available in its registry`}>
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
  const images = [...new Set(updates.map((u) => u.image))];
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-4 py-3 text-sm text-cyan-100 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="font-medium">Newer images available</div>
        <div className="break-words font-mono text-xs text-cyan-200/80">{images.join(', ')}</div>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
