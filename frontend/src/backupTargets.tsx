/** The storage locations backups are copied to: SFTP, WebDAV, S3, FTP, and cloud drives through rclone. */
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, errorMessage, timeAgo } from './api';
import { BackupManager } from './backupManager';
import { Check } from './backups';
import { confirmDialog } from './confirm';
import { Badge, Button, Card, Field, Input, Modal, PasswordInput, Select, Textarea, toast } from './ui';

type Kind = 'sftp' | 'webdav' | 's3' | 'ftp' | 'rclone';
type Provider = 'drive' | 'onedrive' | 'dropbox' | 'box' | 'protondrive' | 'other';
/** What the form offers to pick: a kind, or for rclone the cloud. */
type Choice = Exclude<Kind, 'rclone'> | Provider;
type SecretName = 'password' | 'privateKey' | 'passphrase' | 'encryption' | 'rclone' | 'clientSecret';
/** Sent, never saved as such. */
type InputOnly = 'code' | 'rcloneConfig';

interface Config {
  host?: string;
  port?: number;
  username?: string;
  url?: string;
  region?: string;
  bucket?: string;
  folder?: string;
  hostKey?: string;
  tls?: boolean;
  insecureTls?: boolean;
  provider?: Provider;
  clientId?: string;
}

export interface Target {
  id: number;
  name: string;
  kind: Kind;
  enabled: boolean;
  config: Config;
  /** Secrets that are saved; their values never leave the server. */
  saved: SecretName[];
  lastOkAt: string | null;
  lastError: string | null;
  copies: { done: number; waiting: number; failed: number };
}

const KINDS: Record<Exclude<Kind, 'rclone'>, string> = { sftp: 'SFTP (SSH)', webdav: 'WebDAV', s3: 'S3', ftp: 'FTP' };
const CLOUDS: Record<Provider, string> = {
  drive: 'Google Drive',
  onedrive: 'OneDrive',
  dropbox: 'Dropbox',
  box: 'Box',
  protondrive: 'Proton Drive',
  other: 'Other cloud (rclone)'
};
const CHOICES: Record<Choice, string> = { ...KINDS, ...CLOUDS };
const isCloud = (c: Choice): c is Provider => c in CLOUDS;
const signsInByBrowser = (c: Choice) => c === 'drive' || c === 'onedrive' || c === 'dropbox' || c === 'box';
const choiceOf = (t: Pick<Target, 'kind' | 'config'>): Choice =>
  t.kind === 'rclone' ? (t.config.provider ?? 'other') : t.kind;

/** Where it is, in a few words. */
function place({ kind, config: c }: Target): string {
  const folder = c.folder ? `/${c.folder.replace(/^\//, '')}` : '';
  if (kind === 'rclone') return `${c.username ? `${c.username} · ` : ''}${folder || 'top folder'}`;
  if (kind === 'webdav') return `${c.url?.replace(/\/$/, '')}${folder}`;
  if (kind === 's3') return `${c.url ? new URL(c.url).host : 'Amazon S3'} · ${c.bucket}${folder}`;
  return `${c.username}@${c.host}${c.port ? `:${c.port}` : ''}${folder}`;
}

export function BackupTargetsCard({ targets, reload }: { targets: Target[]; reload: () => Promise<void> }) {
  const [editing, setEditing] = useState<Target | 'new' | null>(null);
  const [managing, setManaging] = useState(false);
  const [busy, setBusy] = useState(0);

  async function run(t: Target, work: () => Promise<string>) {
    setBusy(t.id);
    try {
      toast(await work(), 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(0);
      await reload();
    }
  }

  const test = (t: Target) =>
    run(t, async () => {
      await api.post(`/api/backup-targets/${t.id}/test`);
      return `${t.name} works`;
    });

  async function remove(t: Target) {
    const ok = await confirmDialog({
      title: `Remove ${t.name}?`,
      message: 'Backups are no longer copied there. The copies that are there stay, but are not shown here any more.',
      confirmLabel: 'Remove'
    });
    if (ok)
      await run(t, async () => {
        await api.del(`/api/backup-targets/${t.id}`);
        return `${t.name} removed`;
      });
  }

  return (
    <Card
      title="Off-site copies"
      action={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={() => setManaging(true)}>
            Manage backups
          </Button>
          <Button onClick={() => setEditing('new')}>Add location</Button>
        </div>
      }
    >
      <p className="text-sm text-slate-400">
        Every new backup, of Docker Web UI and of your stacks, is also copied to these locations: a NAS or server over
        SFTP, WebDAV (e.g. Nextcloud), S3 or FTP, or a cloud drive such as Google Drive, OneDrive, Dropbox or Proton
        Drive. If the backup folder here is lost, a restore downloads them again.
      </p>
      {targets.length > 0 && (
        <ul className="mt-3 divide-y divide-slate-800 border-t border-slate-800">
          {targets.map((t) => (
            <li key={t.id} className="flex flex-col gap-2 py-2.5 last:pb-0 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="break-words font-medium text-slate-200">{t.name}</span>
                  <Badge>{CHOICES[choiceOf(t)]}</Badge>
                  {!t.enabled && <Badge tone="amber">off</Badge>}
                  {t.saved.includes('encryption') && <Badge tone="green">encrypted</Badge>}
                  {t.copies.waiting > 0 && <Badge tone="cyan">{t.copies.waiting} waiting</Badge>}
                  {t.copies.failed > 0 && <Badge tone="rose">{t.copies.failed} failed</Badge>}
                </div>
                <p className="mt-0.5 break-all text-xs text-slate-500">
                  {place(t)} · {t.copies.done} {t.copies.done === 1 ? 'copy' : 'copies'}
                  {t.lastOkAt && ` · last reached ${timeAgo(t.lastOkAt)}`}
                </p>
                {t.lastError && <p className="mt-0.5 break-words text-xs text-rose-300">{t.lastError}</p>}
              </div>
              <div className="flex gap-1">
                <Button
                  variant="secondary"
                  className="text-xs"
                  loading={busy === t.id}
                  onClick={() => void test(t)}
                  title="Writes, reads and deletes a small file, and tries copies that failed again"
                >
                  {t.copies.failed > 0 ? 'Test & retry' : 'Test'}
                </Button>
                <Button variant="ghost" className="text-xs" onClick={() => setEditing(t)}>
                  Edit
                </Button>
                <Button variant="ghost" className="text-xs text-rose-400" onClick={() => void remove(t)}>
                  Remove
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {managing && <BackupManager onClose={() => setManaging(false)} onChanged={() => void reload()} />}
      {editing && (
        <TargetForm
          target={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      )}
    </Card>
  );
}

function TargetForm({ target, onClose, onSaved }: { target: Target | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(target?.name ?? '');
  const [choice, setChoice] = useState<Choice>(target ? choiceOf(target) : 'sftp');
  const kind: Kind = isCloud(choice) ? 'rclone' : choice;
  const [signIn, setSignIn] = useState<string | undefined>();
  const [enabled, setEnabled] = useState(target?.enabled ?? true);
  const [config, setConfig] = useState<Config>(target?.config ?? { tls: true });
  const [secrets, setSecrets] = useState<Partial<Record<SecretName | InputOnly, string>>>({});
  const [encrypt, setEncrypt] = useState(target ? target.saved.includes('encryption') : true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (part: Config) => setConfig((c) => ({ ...c, ...part }));
  const saved = (s: SecretName) => !!target && choiceOf(target) === choice && target.saved.includes(s);

  async function save(hostKey = config.hostKey) {
    setBusy(true);
    setError('');
    const body = {
      name,
      kind,
      enabled,
      config: { ...config, hostKey, provider: isCloud(choice) ? choice : undefined },
      secrets: { ...secrets, encryption: encrypt ? secrets.encryption : null },
      signIn
    };
    try {
      if (target) await api.put(`/api/backup-targets/${target.id}`, body);
      else await api.post('/api/backup-targets', body);
      toast(`${name} ${target ? 'saved' : 'added'}`, 'success');
      onSaved();
    } catch (e) {
      if (e instanceof ApiError && e.fingerprint) {
        const changed = e.code === 'HOST_KEY_CHANGED';
        const ok = await confirmDialog({
          title: changed ? 'The host key has changed' : 'Is this the right server?',
          message: (
            <div className="space-y-2">
              <p>
                {changed
                  ? 'The server identifies itself with another key than before. That is expected after it was reinstalled. Otherwise somebody may be intercepting the connection.'
                  : 'The server identifies itself with this key. To be sure, compare it on the server with ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub (or the file of the key type it uses).'}
              </p>
              <code className="block break-all rounded bg-slate-950 px-2 py-1.5 text-xs text-slate-200">
                SHA256:{e.fingerprint}
              </code>
            </div>
          ),
          confirmLabel: 'Trust this key',
          danger: changed
        });
        if (ok) return save(e.fingerprint);
      } else setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const text = (key: 'host' | 'username' | 'url' | 'region' | 'bucket' | 'folder', props: object = {}) => (
    <Input
      value={config[key] ?? ''}
      onChange={(e) => set({ [key]: e.target.value })}
      className="w-full"
      autoComplete="off"
      autoCapitalize="none"
      spellCheck={false}
      {...props}
    />
  );
  const secret = (key: SecretName | InputOnly, props: object = {}) => (
    <PasswordInput
      value={secrets[key] ?? ''}
      onChange={(e) => setSecrets((s) => ({ ...s, [key]: e.target.value || undefined }))}
      className="w-full"
      autoComplete="new-password"
      placeholder={key !== 'code' && key !== 'rcloneConfig' && saved(key) ? 'saved, leave empty to keep it' : ''}
      {...props}
    />
  );
  const remote = kind === 'sftp' || kind === 'ftp';

  return (
    <Modal
      open
      title={target ? `Edit ${target.name}` : 'Add a storage location'}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="target-form" loading={busy}>
            {enabled ? 'Test & save' : 'Save'}
          </Button>
        </>
      }
    >
      <form
        id="target-form"
        className="space-y-3 text-sm"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Type">
            <Select
              value={choice}
              onChange={(e) => {
                setChoice(e.target.value as Choice);
                setSignIn(undefined);
              }}
              className="w-full"
            >
              <optgroup label="Server or NAS">
                {Object.entries(KINDS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Cloud drive">
                {Object.entries(CLOUDS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </optgroup>
            </Select>
          </Field>
          <Field label="Name">
            <Input
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={isCloud(choice) && choice !== 'other' ? CLOUDS[choice] : 'NAS'}
              className="w-full"
            />
          </Field>
        </div>

        {remote && (
          <div className="grid grid-cols-[1fr_6rem] gap-3">
            <Field label="Host">{text('host', { required: true, placeholder: 'nas.example.com' })}</Field>
            <Field label="Port">
              <Input
                type="number"
                inputMode="numeric"
                min={1}
                max={65535}
                value={config.port ?? ''}
                onChange={(e) => set({ port: e.target.value ? Number(e.target.value) : undefined })}
                placeholder={kind === 'sftp' ? '22' : '21'}
                className="w-full"
              />
            </Field>
          </div>
        )}
        {kind === 'webdav' && (
          <div>
            <Field label="Address">
              {text('url', {
                required: true,
                type: 'url',
                placeholder: 'https://cloud.example.com'
              })}
            </Field>
            <p className="mt-1 text-xs text-slate-500">
              For Nextcloud and ownCloud, the address of the cloud is enough. With two-factor sign-in, use an app
              password: Personal settings → Security.
            </p>
          </div>
        )}
        {kind === 's3' && (
          <>
            <Field label="Address of the service (empty for Amazon)">
              {text('url', { type: 'url', placeholder: 'https://s3.example.com' })}
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Bucket">{text('bucket', { required: true })}</Field>
              <Field label="Region">{text('region', { placeholder: 'us-east-1' })}</Field>
            </div>
          </>
        )}
        {kind !== 'rclone' && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={kind === 's3' ? 'Access key' : 'User name'}>
              {text('username', { required: kind !== 'webdav' })}
            </Field>
            <Field label={kind === 's3' ? 'Secret key' : kind === 'sftp' ? 'Password (or a key below)' : 'Password'}>
              {secret('password')}
            </Field>
          </div>
        )}
        {signsInByBrowser(choice) && (
          <BrowserSignIn
            provider={choice as Provider}
            signedIn={!!signIn || (saved('rclone') && (target?.config.clientId ?? '') === (config.clientId ?? ''))}
            fresh={!!signIn}
            clientId={config.clientId}
            clientSecret={secrets.clientSecret}
            onSignedIn={setSignIn}
          >
            <Field label="Client ID">
              <Input
                value={config.clientId ?? ''}
                onChange={(e) => {
                  set({ clientId: e.target.value || undefined });
                  setSignIn(undefined);
                }}
                className="w-full"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field label="Client secret">{secret('clientSecret')}</Field>
          </BrowserSignIn>
        )}
        {choice === 'protondrive' && (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Email">
                {text('username', { required: true, type: 'email', placeholder: 'me@proton.me' })}
              </Field>
              <Field label="Password">{secret('password', { required: !saved('rclone') })}</Field>
            </div>
            <Field label="Two-factor code, if your account has it">
              {secret('code', { inputMode: 'numeric', autoComplete: 'one-time-code', placeholder: '123456' })}
            </Field>
            <Note>
              Proton offers no official access for other apps yet. This uses rclone's, which works today, but may stop
              working when Proton changes something: then copies fail and you get a notification. The code is only
              needed to sign in; after that the session is kept.
            </Note>
          </>
        )}
        {choice === 'other' && (
          <Field label="Settings of an rclone remote">
            <Textarea
              rows={5}
              value={secrets.rcloneConfig ?? ''}
              onChange={(e) => setSecrets((s) => ({ ...s, rcloneConfig: e.target.value || undefined }))}
              required={!saved('rclone')}
              placeholder={
                saved('rclone')
                  ? 'saved, leave empty to keep them'
                  : '[pcloud]\ntype = pcloud\ntoken = {"access_token":…}'
              }
              spellCheck={false}
              autoComplete="off"
              className="font-mono text-xs"
            />
            <p className="mt-1 text-xs text-slate-500">
              For any of the 70 clouds rclone knows: set it up with <code>rclone config</code> on your computer, then
              paste what <code>rclone config show NAME</code> prints.
            </p>
          </Field>
        )}
        {kind === 'sftp' && (
          <details className="rounded-md border border-slate-800 px-3 py-2" open={saved('privateKey')}>
            <summary className="cursor-pointer text-slate-300">Sign in with a private key</summary>
            <div className="mt-3 space-y-3">
              <Field label="Private key">
                <Textarea
                  rows={4}
                  value={secrets.privateKey ?? ''}
                  onChange={(e) => setSecrets((s) => ({ ...s, privateKey: e.target.value || undefined }))}
                  placeholder={
                    saved('privateKey') ? 'saved, leave empty to keep it' : '-----BEGIN OPENSSH PRIVATE KEY-----'
                  }
                  spellCheck={false}
                  autoComplete="off"
                />
              </Field>
              <Field label="Its passphrase, if it has one">{secret('passphrase')}</Field>
            </div>
          </details>
        )}
        <Field label="Folder">{text('folder', { placeholder: 'backups/docker-web-ui' })}</Field>
        {kind === 'ftp' && (
          <Check
            checked={!!config.tls}
            onChange={(tls) => set({ tls })}
            label="Encrypt the connection (FTPS)"
            hint={config.tls ? undefined : 'Without it, the password and your backups can be read on the way.'}
          />
        )}
        {kind !== 'sftp' && kind !== 'rclone' && (kind !== 'ftp' || config.tls) && (
          <Check
            checked={!!config.insecureTls}
            onChange={(insecureTls) => set({ insecureTls })}
            label="Accept a self-signed certificate"
            hint="Only in your own network: it is not checked who the server is."
          />
        )}

        <div className="space-y-3 border-t border-slate-800 pt-3">
          <Check
            checked={encrypt}
            onChange={setEncrypt}
            label="Encrypt the copies"
            hint="Recommended: backups hold passwords and all your data, and whoever runs the storage could read them."
          />
          {encrypt && (
            <>
              <Field label="Encryption password">
                {secret('encryption', { required: !saved('encryption'), minLength: 8 })}
              </Field>
              <Note>
                Write this password down somewhere else. Without it nobody can read the copies, also not to restore them
                on a new server. They are in the age format, so <code>age -d</code> opens them too. Copies made before a
                change of the password still need the old one.
              </Note>
            </>
          )}
        </div>
        <Check
          checked={enabled}
          onChange={setEnabled}
          label="Copy backups there"
          hint={enabled ? 'Saving first writes, reads and deletes a small file there.' : undefined}
        />
        {error && (
          <p className="break-words rounded-md border border-rose-800 bg-rose-950 px-3 py-2 text-rose-300">{error}</p>
        )}
      </form>
    </Modal>
  );
}

/** rclone's guide to an own app registration with each provider. */
const REGISTRATION_HELP: Partial<Record<Provider, string>> = {
  drive: 'https://rclone.org/drive/#making-your-own-client-id',
  onedrive: 'https://rclone.org/onedrive/#getting-your-own-client-id-and-key',
  dropbox: 'https://rclone.org/dropbox/#get-your-own-dropbox-app-id',
  box: 'https://rclone.org/box/#get-your-own-box-app-id'
};
/**
 * The redirect address to allow in the registration, as rclone's guides say. Google needs none for the app type
 * "Desktop app".
 */
const REDIRECT: Partial<Record<Provider, string>> = {
  onedrive: 'http://localhost:53682/',
  dropbox: 'http://localhost:53682/',
  box: 'http://127.0.0.1:53682/'
};

/** Signing in through the provider's page: rclone, on this server, waits for the browser to come back. */
function BrowserSignIn({
  provider,
  signedIn,
  fresh,
  clientId,
  clientSecret,
  onSignedIn,
  children
}: {
  provider: Provider;
  signedIn: boolean;
  /** Signed in just now, not saved yet. */
  fresh: boolean;
  clientId?: string;
  clientSecret?: string;
  onSignedIn: (id: string) => void;
  /** Fields for an own app registration. */
  children: ReactNode;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = CLOUDS[provider];

  async function start() {
    setError('');
    // Opened right away: a window opened after waiting for the server counts as a popup.
    const tab = window.open('', '_blank');
    // The provider's page gets no way back to this one.
    if (tab) tab.opener = null;
    setBusy(true);
    try {
      const { id, url } = await api.post<{ id: string; url: string }>('/api/backup-targets/sign-in', {
        provider,
        clientId,
        clientSecret
      });
      if (tab) tab.location.href = url;
      else window.open(url, '_blank', 'noopener');
      setPending(id);
      setAddress('');
    } catch (e) {
      tab?.close();
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function finish() {
    if (!pending) return;
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/backup-targets/sign-in/${pending}`, { address });
      onSignedIn(pending);
      setPending(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-md border border-slate-800 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-slate-300">{name} account</span>
        {signedIn ? (
          <Badge tone="green">{fresh ? 'signed in, save to keep it' : 'signed in'}</Badge>
        ) : (
          <Badge tone="amber">not signed in</Badge>
        )}
        <Button
          type="button"
          variant={signedIn ? 'ghost' : 'secondary'}
          className="ml-auto text-xs"
          loading={busy && !pending}
          onClick={() => void start()}
        >
          {signedIn ? 'Sign in again' : `Sign in with ${name}`}
        </Button>
      </div>
      {pending && (
        <div className="space-y-2">
          <p className="text-xs text-slate-400">
            Allow access in the tab that opened. Your browser then shows an error page at <code>127.0.0.1</code>: that
            is expected. Copy the whole address from its address bar and paste it here.
          </p>
          <div className="flex gap-2">
            <Input
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="http://127.0.0.1:53682/?state=…&code=…"
              className="min-w-0 flex-1"
              autoComplete="off"
              spellCheck={false}
              aria-label="Address the browser ended on"
            />
            <Button type="button" loading={busy} disabled={!address.trim()} onClick={() => void finish()}>
              Finish
            </Button>
          </div>
        </div>
      )}
      {error && <p className="break-words text-xs text-rose-300">{error}</p>}
      {!clientId && (
        <Note>
          {provider === 'drive'
            ? 'This signs in through the app registration rclone shares with all its users, which Google is retiring: it may stop working, and then copies fail. To be safe, use your own registration below.'
            : `This signs in through the app registration rclone shares with all its users. ${name} may stop accepting it one day; then copies fail, and you can use your own registration below.`}
        </Note>
      )}
      <details className="text-xs text-slate-400" open={!!clientId}>
        <summary className="cursor-pointer">Use your own app registration</summary>
        <p className="mt-2">
          Create one in the developer settings of {name} (
          <a
            href={REGISTRATION_HELP[provider]}
            target="_blank"
            rel="noreferrer"
            className="text-cyan-400 hover:underline"
          >
            how
          </a>
          )
          {REDIRECT[provider] ? (
            <>
              {' '}
              and allow <code>{REDIRECT[provider]}</code> as its redirect address
            </>
          ) : (
            ' of the type "Desktop app"'
          )}
          . Enter its client ID and secret here, then sign in again: backups made before stay visible.
        </p>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">{children}</div>
      </details>
    </div>
  );
}

const Note = ({ children }: { children: ReactNode }) => <p className="text-xs text-amber-200/90">{children}</p>;
