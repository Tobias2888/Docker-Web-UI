import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage, timeAgo } from '../api';
import { useAuth } from '../auth';
import { confirmDialog } from '../confirm';
import { Badge, Button, Card, Field, Input, Modal, PageHeader, toast } from '../ui';
import type { ApiToken } from '../types';

export const isMcpToken = (t: ApiToken) => (t.scopes ?? []).includes('mcp:read');

const ACCESS = {
  read: {
    label: 'Read-only',
    desc: 'List and inspect stacks, containers, images, volumes and networks; read logs and deploy output.'
  },
  operate: {
    label: 'Read & operate',
    desc: 'Everything above, plus start / stop / restart containers and stacks, and deploy or take down stacks.'
  }
} as const;
type Access = keyof typeof ACCESS;

function CopyBlock({ label, text }: { label: string; text: string }) {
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
    return 'Your agents see only the stacks you have access to, and can deploy or take down only those where you have deploy or manage access.';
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

  async function revoke(t: ApiToken) {
    const ok = await confirmDialog({
      title: `Revoke ${t.name}?`,
      message: 'The AI agent using this token loses access immediately. This cannot be undone.',
      confirmLabel: 'Revoke token'
    });
    if (!ok) return;
    setBusy(`revoke:${t.id}`);
    try {
      await api.post(`/api/mcp-tokens/${t.id}/revoke`);
      await load();
      toast('Token revoked', 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy('');
    }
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
          compose files within the safe-compose policy, but never delete anything, open a shell or read .env values.
          Every call appears in{' '}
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
                <th className="pb-2">Access</th>
                {isAdmin && <th className="pb-2">Created by</th>}
                <th className="pb-2">Last used</th>
                <th className="pb-2">Expires</th>
                <th className="pb-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id} className="border-t border-slate-800">
                  <td className="py-2 font-medium text-slate-200">{t.name}</td>
                  <td className="py-2">
                    {t.scopes.includes('mcp:operate') ? (
                      <Badge tone="amber">read & operate</Badge>
                    ) : (
                      <Badge tone="cyan">read-only</Badge>
                    )}
                  </td>
                  {isAdmin && (
                    <td className="py-2 text-xs text-slate-400">
                      {t.mine ? 'you' : (t.created_by_email ?? 'deleted user')}
                    </td>
                  )}
                  <td className="py-2 text-xs text-slate-500">{t.last_used_at ? timeAgo(t.last_used_at) : 'never'}</td>
                  <td className="py-2 text-xs text-slate-500">
                    {t.expires_at ? new Date(t.expires_at).toLocaleDateString() : 'never'}
                  </td>
                  <td className="py-2 text-right">
                    {t.revoked_at ? (
                      <Badge tone="rose">revoked</Badge>
                    ) : (
                      <Button
                        variant="ghost"
                        className="text-xs text-rose-400"
                        loading={busy === `revoke:${t.id}`}
                        onClick={() => void revoke(t)}
                      >
                        Revoke
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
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
