import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage, timeAgo } from '../api';
import { useAuth } from '../auth';
import { confirmDialog } from '../confirm';
import { Badge, Button, Card, Field, Input, MiniBtn, Modal, PageHeader, toast } from '../ui';
import type { ApiToken } from '../types';

export const isMcpToken = (t: ApiToken) => (t.scopes ?? []).includes('mcp:read');

const ACCESS = {
  read: {
    label: 'Read-only',
    desc: 'List and inspect stacks, containers, images, volumes and networks; read logs and deploy output.'
  },
  operate: {
    label: 'Read & operate',
    desc: 'Everything above, plus start / stop / restart containers and stacks, deploy or take down stacks, and edit compose files.'
  }
} as const;
type Access = keyof typeof ACCESS;

export function CopyBlock({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-xs text-slate-400">
        <span>{label}</span>
        <button
          type="button"
          className="text-cyan-400 hover:underline"
          onClick={() =>
            void navigator.clipboard.writeText(text).then(
              () => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              },
              () => toast('Could not copy to the clipboard', 'error')
            )
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-slate-950 p-3 font-mono text-xs text-cyan-300">
        {text}
      </pre>
    </div>
  );
}

/** What an agent can reach, in the words of the current user's role. */
function reachFor(role: string | undefined): string {
  if (role === 'stack_member')
    return 'Your agents see only the stacks you have access to, and can deploy or take down only those where you have deploy access or more. With manage access they can also control single containers.';
  if (role === 'global_auditor') return 'As an auditor, your agents can read everything but change nothing.';
  return 'Your agents can see the whole host.';
}

/** Tokens that let AI agents use Docker Web UI through MCP (Model Context Protocol), for every user. */
export default function AiAgents() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const canOperate = user?.role !== 'global_auditor';
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<{ name: string; access: Access; expiresAt: string }>({
    name: '',
    access: 'read',
    expiresAt: ''
  });
  const [created, setCreated] = useState<{ token: string; name: string } | null>(null);
  const [busy, setBusy] = useState('');
  const url = `${window.location.origin}/mcp`;

  async function load() {
    try {
      setTokens((await api.get<{ tokens: ApiToken[] }>('/api/mcp-tokens')).tokens);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!form.name.trim()) return;
    setBusy('create');
    try {
      const r = await api.post<{ token: string; name: string }>('/api/mcp-tokens', {
        name: form.name.trim(),
        access: form.access,
        expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null
      });
      setOpen(false);
      setCreated(r);
      setForm({ name: '', access: 'read', expiresAt: '' });
      await load();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
  }

  async function act(t: ApiToken, request: () => Promise<unknown>, done: string) {
    setBusy(`token:${t.id}`);
    try {
      await request();
      toast(done, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      await load();
      setBusy('');
    }
  }

  async function revoke(t: ApiToken) {
    const ok = await confirmDialog({
      title: `Revoke ${t.name}?`,
      message:
        'The AI agent using this token loses access immediately. You can restore or delete the token afterwards.',
      confirmLabel: 'Revoke token'
    });
    if (ok) await act(t, () => api.post(`/api/mcp-tokens/${t.id}/revoke`), 'Token revoked');
  }

  async function restore(t: ApiToken) {
    const ok = await confirmDialog({
      title: `Restore ${t.name}?`,
      message: 'Any AI agent that still has this token gets its access back immediately.',
      confirmLabel: 'Restore token',
      danger: false
    });
    if (ok) await act(t, () => api.post(`/api/mcp-tokens/${t.id}/restore`), 'Token restored');
  }

  async function remove(t: ApiToken) {
    const ok = await confirmDialog({
      title: `Delete ${t.name}?`,
      message: 'The token is removed for good and can no longer be restored. Its past calls stay in Activity.',
      confirmLabel: 'Delete token'
    });
    if (ok) await act(t, () => api.del(`/api/mcp-tokens/${t.id}`), 'Token deleted');
  }

  const serverName = 'docker-web-ui';
  const snippets = created && {
    claude: `claude mcp add --transport http ${serverName} ${url} --header "Authorization: Bearer ${created.token}"`,
    json: JSON.stringify(
      { mcpServers: { [serverName]: { type: 'http', url, headers: { Authorization: `Bearer ${created.token}` } } } },
      null,
      2
    )
  };

  return (
    <>
      <PageHeader title="AI agents" desc="Connect AI agents such as Claude Code through MCP" />
      <Card
        title={isAdmin ? 'All agent tokens' : 'Your agent tokens'}
        action={<Button onClick={() => setOpen(true)}>Connect an agent</Button>}
      >
        <p className="mb-4 text-sm text-slate-400">
          Let AI agents such as Claude Code or Claude Desktop inspect and operate Docker through the{' '}
          <span className="text-slate-300">Model Context Protocol</span> at{' '}
          <code className="rounded bg-slate-950 px-1.5 py-0.5 text-xs text-slate-300">{url}</code>. Agents can edit
          compose files within the safe-compose policy, but never delete anything or open a shell. They reach the .env
          values only of stacks where an admin allowed it, under the stack&apos;s Settings &amp; access. Every call
          appears in{' '}
          <Link to="/activity" className="text-cyan-400 hover:underline">
            Activity
          </Link>{' '}
          under the token&apos;s name. An agent always acts with your current access, never more: {reachFor(user?.role)}
        </p>
        {tokens.length === 0 ? (
          <p className="text-sm text-slate-500">No agents connected yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">Name</th>
                <th className="hidden pb-2 sm:table-cell">Access</th>
                {isAdmin && <th className="hidden pb-2 md:table-cell">Created by</th>}
                <th className="hidden pb-2 sm:table-cell">Last used</th>
                <th className="hidden pb-2 md:table-cell">Expires</th>
                <th className="pb-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => {
                const creator = t.mine ? 'you' : (t.created_by_email ?? 'deleted user');
                const lastUsed = t.last_used_at ? timeAgo(t.last_used_at) : 'never';
                const expires = t.expires_at ? new Date(t.expires_at).toLocaleDateString() : 'never';
                const access = t.scopes.includes('mcp:operate') ? (
                  <Badge tone="amber">read & operate</Badge>
                ) : (
                  <Badge tone="cyan">read-only</Badge>
                );
                return (
                  <tr key={t.id} className="border-t border-slate-800">
                    <td className="py-2 font-medium">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className={`break-all ${t.revoked_at ? 'text-slate-500' : 'text-slate-200'}`}>
                          {t.name}
                        </span>
                        {t.revoked_at && <Badge tone="rose">revoked</Badge>}
                        <span className="sm:hidden">{access}</span>
                      </div>
                      {/* Narrow screens: the hidden columns as a sub-line. */}
                      <div className="mt-1 break-words text-xs font-normal text-slate-500 md:hidden">
                        {isAdmin && <>by {creator} · </>}
                        <span className="sm:hidden">used: {lastUsed} · </span>
                        expires: {expires}
                      </div>
                    </td>
                    <td className="hidden py-2 sm:table-cell">{access}</td>
                    {isAdmin && <td className="hidden py-2 text-xs text-slate-400 md:table-cell">{creator}</td>}
                    <td className="hidden py-2 text-xs text-slate-500 sm:table-cell">{lastUsed}</td>
                    <td className="hidden py-2 text-xs text-slate-500 md:table-cell">{expires}</td>
                    <td className="py-2">
                      <div className="flex flex-col items-end justify-end gap-1 sm:flex-row sm:items-center">
                        {t.revoked_at ? (
                          <>
                            <MiniBtn label="Restore" disabled={!!busy} onClick={() => void restore(t)} />
                            <MiniBtn label="Delete" tone="danger" disabled={!!busy} onClick={() => void remove(t)} />
                          </>
                        ) : (
                          <MiniBtn label="Revoke" tone="danger" disabled={!!busy} onClick={() => void revoke(t)} />
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>

      <Modal
        open={open}
        title="Connect an AI agent"
        onClose={() => setOpen(false)}
        footer={
          <Button onClick={create} loading={busy === 'create'} disabled={!form.name.trim()}>
            Create token
          </Button>
        }
      >
        <form onSubmit={create} className="space-y-4 text-sm">
          <Field label="Name (shown in Activity)">
            <Input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="e.g. claude-code-laptop"
              className="w-full"
              autoFocus
            />
          </Field>
          <div>
            <div className="mb-1.5 text-xs text-slate-400">Access</div>
            <div className="space-y-2">
              {(Object.keys(ACCESS) as Access[])
                .filter((a) => a === 'read' || canOperate)
                .map((a) => (
                  <label
                    key={a}
                    className={`flex cursor-pointer gap-3 rounded-lg border p-3 ${
                      form.access === a ? 'border-cyan-500 bg-cyan-500/10' : 'border-slate-700 hover:border-slate-500'
                    }`}
                  >
                    <input
                      type="radio"
                      name="access"
                      checked={form.access === a}
                      onChange={() => setForm({ ...form, access: a })}
                      className="mt-0.5 accent-cyan-500"
                    />
                    <span>
                      <span className="block font-medium text-slate-100">{ACCESS[a].label}</span>
                      <span className="block text-xs text-slate-400">{ACCESS[a].desc}</span>
                    </span>
                  </label>
                ))}
            </div>
          </div>
          <Field label="Expires (optional)">
            <Input
              type="date"
              value={form.expiresAt}
              onChange={(e) => setForm({ ...form, expiresAt: e.target.value })}
              className="w-full"
            />
          </Field>
        </form>
      </Modal>

      <Modal open={!!created} title={`Connect ${created?.name ?? ''}`} onClose={() => setCreated(null)}>
        {snippets && (
          <div className="space-y-4 text-sm">
            <p className="text-amber-300">This token is shown only now. Copy one of these into your agent:</p>
            <CopyBlock label="Claude Code (run in a terminal)" text={snippets.claude} />
            <CopyBlock label="Cursor and other MCP clients that take a JSON config" text={snippets.json} />
            <p className="text-xs text-slate-500">
              If the agent runs on another machine, replace <code>{window.location.host}</code> with an address that
              machine can reach.
            </p>
          </div>
        )}
      </Modal>
    </>
  );
}
