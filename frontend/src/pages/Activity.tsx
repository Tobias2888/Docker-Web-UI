import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage, timeAgo } from '../api';
import { usePermissions } from '../auth';
import { Badge, Button, Card, Input, NotAdmin, PageHeader, Select, Spinner, toast, type Tone } from '../ui';
import type { AuditEntry } from '../types';

/** What happened, as a phrase after the actor: "alice@… stopped container web". */
const PHRASES: Record<string, string> = {
  'auth.setup': 'set up Docker Web UI',
  'auth.login': 'signed in',
  'auth.login.failed': 'failed to sign in',
  'auth.logout': 'signed out',
  'auth.change_password': 'changed their password',
  'auth.two_factor.enable': 'turned on 2FA',
  'auth.two_factor.disable': 'turned off 2FA',
  'auth.recovery_codes.renew': 'made new recovery codes',
  'auth.passkey.create': 'added a passkey',
  'auth.passkey.rename': 'renamed a passkey',
  'auth.passkey.delete': 'deleted a passkey',
  'auth.session.revoke': 'signed out other devices',
  'system.self_update': 'updated Docker Web UI',
  'system.backup': 'backed up Docker Web UI',
  'system.backup.settings': 'changed the backup settings of Docker Web UI',
  'system.backup.download': 'downloaded a backup of Docker Web UI',
  'system.backup.delete': 'deleted a backup of Docker Web UI',
  'system.backup.upload': 'uploaded a backup of Docker Web UI',
  'system.backup.fetch': 'fetched a backup of Docker Web UI',
  'system.restore': 'restored a backup of Docker Web UI',
  'backup_target.create': 'added storage location',
  'backup_target.update': 'changed storage location',
  'backup_target.delete': 'removed storage location',
  'stack.create': 'created stack',
  'stack.delete': 'deleted stack',
  'stack.manifest.update': 'edited the compose file of',
  'stack.env.update': 'edited the .env of',
  'stack.flags.update': 'changed settings of',
  'stack.grant': 'granted access to',
  'stack.grant.revoke': 'revoked access to',
  'stack.up': 'deployed',
  'stack.up.succeeded': 'finished deploying',
  'stack.up.failed': 'failed to deploy',
  'stack.up.rejected': 'was refused deploying',
  'stack.down': 'took down',
  'stack.down.succeeded': 'finished taking down',
  'stack.down.failed': 'failed to take down',
  'stack.down.rejected': 'was refused taking down',
  'stack.backup': 'started a backup of',
  'stack.backup.succeeded': 'finished backing up',
  'stack.backup.failed': 'failed to back up',
  'stack.backup.settings': 'changed backup settings of',
  'stack.backup.download': 'downloaded a backup of',
  'stack.backup.delete': 'deleted a backup of',
  'stack.restore': 'started restoring a backup of',
  'stack.restore.succeeded': 'restored a backup of',
  'stack.restore.failed': 'failed to restore a backup of',
  'stack.rollback': 'started rolling back',
  'stack.rollback.succeeded': 'rolled back',
  'stack.rollback.failed': 'failed to roll back',
  'build_cache.prune': 'cleared the build cache',
  'stack.webhook_redeploy': 'triggered a redeploy of',
  'webhook.generic.deploy': 'triggered a deploy of',
  'external_stack.start': 'started stack',
  'external_stack.stop': 'stopped stack',
  'external_stack.restart': 'restarted stack',
  'external_stack.delete': 'deleted stack',
  'container.create': 'created container',
  'container.remove': 'removed container',
  'container.start': 'started container',
  'container.stop': 'stopped container',
  'container.restart': 'restarted container',
  'container.kill': 'killed container',
  'container.pause': 'paused container',
  'container.unpause': 'resumed container',
  'container.terminal.open': 'opened a terminal in',
  'container.terminal.close': 'closed the terminal in',
  'image.pull': 'pulled image',
  'image.pull.failed': 'failed to pull image',
  'image.remove': 'removed image',
  'image.tag': 'tagged image',
  'image.prune': 'pruned unused images',
  'volume.create': 'created volume',
  'volume.remove': 'deleted volume',
  'network.create': 'created network',
  'network.remove': 'deleted network',
  'registry.create': 'added registry',
  'registry.update': 'changed registry',
  'registry.delete': 'removed registry',
  'registry.test.ok': 'successfully tested registry',
  'registry.test.failed': 'failed testing registry',
  'user.create': 'created user',
  'user.update': 'changed user',
  'user.delete': 'deleted user',
  'user.sign_in.reset': 'reset 2FA and passkeys of',
  'token.create': 'created API token',
  'token.revoke': 'revoked API token',
  'token.restore': 'restored API token',
  'token.delete': 'deleted API token',
  'v1.manifest.update': 'edited the compose file of',
  'mcp.call': 'used AI tool on'
};

function phrase(action: string): string {
  if (PHRASES[action]) return PHRASES[action];
  // container.stop.failed and similar: "failed: stop container"
  const failed = action.match(/^(.*)\.(failed|rejected)$/);
  if (failed && PHRASES[failed[1]]) return `failed: ${PHRASES[failed[1]]}`;
  return action;
}

const CATEGORIES: Array<{ value: string; label: string }> = [
  { value: '', label: 'All activity' },
  { value: 'auth.', label: 'Sign-ins' },
  { value: 'stack.', label: 'Stacks & deploys' },
  { value: 'external_stack.', label: 'External stacks' },
  { value: 'container.', label: 'Containers' },
  { value: 'image.', label: 'Images' },
  { value: 'volume.', label: 'Volumes' },
  { value: 'network.', label: 'Networks' },
  { value: 'registry.', label: 'Registries' },
  { value: 'user.', label: 'Users' },
  { value: 'token.', label: 'API tokens' },
  { value: 'system.', label: 'Docker Web UI' },
  { value: 'backup_target.', label: 'Storage locations' },
  { value: 'webhook.', label: 'Webhooks' },
  { value: 'mcp.', label: 'AI agents (MCP)' }
];

const RANGES: Array<{ value: string; label: string; hours: number | null }> = [
  { value: '24h', label: 'Last 24 hours', hours: 24 },
  { value: '7d', label: 'Last 7 days', hours: 24 * 7 },
  { value: '30d', label: 'Last 30 days', hours: 24 * 30 },
  { value: 'all', label: 'All time', hours: null }
];

const isFailure = (a: string) => /\.(failed|rejected)$/.test(a);

function actionTone(a: string): Tone {
  if (isFailure(a)) return 'rose';
  if (/\.(delete|remove|kill|revoke|prune|down)$/.test(a) || a.startsWith('container.terminal')) return 'amber';
  if (/\.(succeeded|ok)$/.test(a) || a === 'auth.login') return 'green';
  return 'cyan';
}

/** Link to the thing an entry is about, where there is a page for it. */
function targetLink(e: AuditEntry): string | null {
  if (!e.resource_id) return null;
  if (e.resource === 'stack') return `/stacks/${encodeURIComponent(e.resource_id)}`;
  const id = (e.detail as { id?: string } | null)?.id;
  if (e.resource === 'container' && id) return `/containers/${id}`;
  return null;
}

export interface FeedFilter {
  actor?: string;
  action?: string;
  resource?: string;
  resourceId?: string;
  q?: string;
  since?: string;
  failures?: boolean;
}

/** Newest-first activity list with "load more"; re-queries whenever the filter changes. */
export function ActivityFeed({ filter, compact = false }: { filter: FeedFilter; compact?: boolean }) {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<number | null>(null);
  const query = useMemo(() => {
    const p = new URLSearchParams({ limit: compact ? '15' : '50' });
    for (const [k, v] of Object.entries(filter)) {
      if (v === undefined || v === '' || v === false) continue;
      p.set(k, v === true ? '1' : String(v));
    }
    return p.toString();
  }, [filter, compact]);

  async function load(before: number | null) {
    setLoading(true);
    try {
      const r = await api.get<{ entries: AuditEntry[]; nextBefore: number | null }>(
        `/api/admin/audit?${query}${before ? `&before=${before}` : ''}`
      );
      setEntries((prev) => (before ? [...prev, ...r.entries] : r.entries));
      setNextBefore(r.nextBefore);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    // Typing in the search box should not fire a request per keystroke.
    const t = setTimeout(() => void load(null), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload when the query changes
  }, [query]);

  if (loading && entries.length === 0) return <Spinner label="Loading activity…" />;
  if (entries.length === 0) return <p className="text-sm text-slate-500">No activity matches.</p>;

  return (
    <div>
      <table className="w-full text-sm">
        <tbody>
          {entries.map((e) => {
            const link = targetLink(e);
            const hasDetail = e.detail !== null && e.detail !== undefined;
            return (
              <Fragment key={e.id}>
                <tr
                  className={`border-t border-slate-800 first:border-0 ${hasDetail ? 'cursor-pointer hover:bg-slate-800/40' : ''}`}
                  onClick={() => hasDetail && setOpen(open === e.id ? null : e.id)}
                >
                  <td
                    className="w-16 whitespace-nowrap py-2 pr-3 sm:w-28 align-top text-xs text-slate-500"
                    title={new Date(e.created_at).toLocaleString()}
                  >
                    {timeAgo(e.created_at)}
                  </td>
                  <td className="py-2 align-top">
                    <span className="font-medium text-slate-200">{e.actor_label ?? e.actor_type}</span>
                    {e.actor_type !== 'user' && (
                      <Badge tone={e.actor_type === 'token' ? 'violet' : 'slate'} className="ml-1.5">
                        {e.actor_type === 'token' ? 'API token' : e.actor_type}
                      </Badge>
                    )}{' '}
                    <span className={isFailure(e.action) ? 'text-rose-300' : 'text-slate-400'}>{phrase(e.action)}</span>{' '}
                    {e.resource_id &&
                      e.resource !== 'user' &&
                      (link ? (
                        <Link
                          to={link}
                          onClick={(ev) => ev.stopPropagation()}
                          className="font-medium text-cyan-300 hover:underline"
                        >
                          {e.resource_id}
                        </Link>
                      ) : (
                        <span className="font-medium text-slate-200">{e.resource_id}</span>
                      ))}
                    {e.resource === 'user' && e.resource_id && e.resource_id !== e.actor_label && (
                      <span className="font-medium text-slate-200">{e.resource_id}</span>
                    )}
                    {hasDetail && <span className="ml-1.5 text-xs text-slate-600">{open === e.id ? '▾' : '▸'}</span>}
                  </td>
                  {!compact && (
                    <td className="hidden w-40 py-2 align-top sm:table-cell">
                      <Badge tone={actionTone(e.action)}>{e.action}</Badge>
                    </td>
                  )}
                  <td className="hidden w-32 py-2 text-right md:table-cell align-top font-mono text-xs text-slate-600">
                    {e.ip ?? ''}
                  </td>
                </tr>
                {open === e.id && hasDetail && (
                  <tr>
                    <td />
                    <td colSpan={compact ? 2 : 3} className="pb-2">
                      <pre className="overflow-x-auto rounded-md bg-slate-950 p-2 text-xs text-slate-400">
                        {JSON.stringify(e.detail, null, 2)}
                      </pre>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {nextBefore && (
        <div className="mt-3 text-center">
          <Button variant="secondary" loading={loading} onClick={() => void load(nextBefore)}>
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}

export default function Activity() {
  const { isAdmin } = usePermissions();
  const [actors, setActors] = useState<Array<{ actor_label: string; actor_type: string }>>([]);
  const [actor, setActor] = useState('');
  const [category, setCategory] = useState('');
  const [range, setRange] = useState('7d');
  const [q, setQ] = useState('');
  const [failures, setFailures] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    api
      .get<{ actors: typeof actors }>('/api/admin/audit/actors')
      .then((r) => setActors(r.actors))
      .catch(() => {});
  }, [isAdmin]);

  // Fixed per range choice, so the feed's query does not change on every render.
  const since = useMemo(() => {
    const hours = RANGES.find((r) => r.value === range)?.hours;
    return hours ? new Date(Date.now() - hours * 3600_000).toISOString() : undefined;
  }, [range]);
  const filter = useMemo<FeedFilter>(
    () => ({ actor, action: category, q, since, failures }),
    [actor, category, q, since, failures]
  );

  if (!isAdmin) return <NotAdmin />;

  return (
    <div>
      <PageHeader title="Activity" desc="Who did what, and when: every change, sign-in, deploy and AI-agent call." />
      <Card>
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Input placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} className="w-full sm:w-56" />
          <Select value={actor} onChange={(e) => setActor(e.target.value)}>
            <option value="">Everyone</option>
            {actors.map((a) => (
              <option key={a.actor_label} value={a.actor_label}>
                {a.actor_label}
                {a.actor_type !== 'user' ? ` (${a.actor_type})` : ''}
              </option>
            ))}
          </Select>
          <Select value={category} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </Select>
          <Select value={range} onChange={(e) => setRange(e.target.value)}>
            {RANGES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </Select>
          <label className="flex cursor-pointer items-center gap-1.5 text-sm text-slate-300">
            <input
              type="checkbox"
              checked={failures}
              onChange={(e) => setFailures(e.target.checked)}
              className="h-4 w-4 accent-rose-500"
            />
            Failures only
          </label>
        </div>
        <ActivityFeed filter={filter} />
      </Card>
    </div>
  );
}
