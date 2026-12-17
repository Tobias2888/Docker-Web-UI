/** The devices a user is signed in on, each of which can be signed out. */
import { useCallback, useEffect, useState } from 'react';
import { api, errorMessage, fmtTime, timeAgo } from './api';
import { confirmDialog } from './confirm';
import { Badge, Button, Card, MiniBtn, toast } from './ui';

interface Session {
  id: number;
  current: boolean;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  /** When the device last came back after a break, also without signing in again. */
  visitedAt: string;
}

const first = (ua: string, names: [RegExp, string][], other: string) => names.find(([re]) => re.test(ua))?.[1] ?? other;

/** "Firefox on Android", as far as the browser tells. Order matters: most browsers also claim to be others. */
export function deviceName(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = first(
    ua,
    [
      [/Edg(e|A|iOS)?\//, 'Edge'],
      [/OPR\/|Opera/, 'Opera'],
      [/SamsungBrowser/, 'Samsung Internet'],
      [/Firefox|FxiOS/, 'Firefox'],
      [/Chrome|CriOS/, 'Chrome'],
      [/Safari/, 'Safari'],
      [/curl/, 'curl']
    ],
    'Unknown browser'
  );
  const system = first(
    ua,
    [
      [/iPhone/, 'iPhone'],
      [/iPad/, 'iPad'],
      [/Android/, 'Android'],
      [/Windows/, 'Windows'],
      [/Mac OS X|Macintosh/, 'Mac'],
      [/CrOS/, 'ChromeOS'],
      [/Linux/, 'Linux']
    ],
    ''
  );
  return system ? `${browser} on ${system}` : browser;
}

/** E.g. "opened 5 min ago · signed in 4d ago": coming back to a remembered device counts as opening it. */
function visits(s: Session): string {
  const opened = Date.parse(s.visitedAt) - Date.parse(s.createdAt) > 60_000;
  return [
    opened && `opened ${timeAgo(s.visitedAt)}`,
    !s.current && `active ${timeAgo(s.lastSeenAt)}`,
    `signed in ${timeAgo(s.createdAt)}`
  ]
    .filter(Boolean)
    .join(' · ');
}

export function SessionsCard() {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [busy, setBusy] = useState<number | 'all' | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ sessions: Session[] }>('/api/auth/sessions');
      setSessions(r.sessions.sort((a, b) => Number(b.current) - Number(a.current)));
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function run(which: number | 'all', work: () => Promise<string>) {
    setBusy(which);
    try {
      toast(await work(), 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
      await load();
    }
  }

  const signOut = (s: Session) =>
    run(s.id, async () => {
      await api.del(`/api/auth/sessions/${s.id}`);
      return `${deviceName(s.userAgent)} is signed out`;
    });

  async function signOutOthers() {
    const ok = await confirmDialog({
      title: 'Sign out everywhere else?',
      message: 'All your other devices have to sign in again. This one stays signed in.',
      confirmLabel: 'Sign out'
    });
    if (!ok) return;
    await run('all', async () => {
      const { ended } = await api.post<{ ended: number }>('/api/auth/sessions/revoke-others');
      return `${ended} ${ended === 1 ? 'device' : 'devices'} signed out`;
    });
  }

  const others = sessions?.filter((s) => !s.current).length ?? 0;
  return (
    <Card
      title={`Signed-in devices${sessions ? ` (${sessions.length})` : ''}`}
      action={
        others > 1 && (
          <Button variant="secondary" loading={busy === 'all'} onClick={() => void signOutOthers()}>
            Sign out others
          </Button>
        )
      }
    >
      <p className="text-sm text-slate-400">
        If you do not recognize one, sign it out and change your password. AI agents and API tokens are not listed here.
      </p>
      <ul className="mt-3">
        {sessions?.map((s) => (
          <li key={s.id} className="flex items-center gap-3 border-t border-slate-800 py-2">
            <div className="min-w-0 flex-1">
              <div
                className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-200"
                title={s.userAgent ?? undefined}
              >
                {deviceName(s.userAgent)}
                {s.current && <Badge tone="green">this device</Badge>}
              </div>
              <div
                className="break-words text-xs text-slate-500"
                title={`Opened ${fmtTime(s.visitedAt)}, last active ${fmtTime(s.lastSeenAt)}, signed in ${fmtTime(s.createdAt)}`}
              >
                {s.ip && (
                  <>
                    <span className="break-all font-mono">{s.ip}</span> ·{' '}
                  </>
                )}
                {visits(s)}
              </div>
            </div>
            {!s.current && (
              <MiniBtn label="Sign out" tone="danger" busy={busy === s.id} onClick={() => void signOut(s)} />
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
