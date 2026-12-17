import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { renderSVG } from 'uqr';
import { api, errorMessage, fmtTime, timeAgo } from '../api';
import { useAuth } from '../auth';
import { confirmDialog } from '../confirm';
import { addPasskey, passkeysUnavailable, type Passkey } from '../passkeys';
import { Badge, Button, Card, Field, Input, MiniBtn, Modal, PageHeader, PasswordInput, toast } from '../ui';
import type { PublicUser } from '../types';
import { SessionsCard } from '../sessions';
import { CopyBlock } from './AiAgents';

interface SecurityInfo {
  twoFactor: boolean;
  recoveryCodesLeft: number;
  passkeys: Passkey[];
}

type Dialog = 'totp' | 'totp-off' | 'codes' | 'passkey' | { rename: Passkey } | null;

/** Everything users can change about their own account: name, email, password, 2FA and passkeys. */
export default function Profile() {
  const { user, refresh } = useAuth();
  const [info, setInfo] = useState<SecurityInfo | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [deleting, setDeleting] = useState(0);
  const unavailable = passkeysUnavailable();

  async function load() {
    try {
      setInfo(await api.get<SecurityInfo>('/api/auth/security'));
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }
  useEffect(() => {
    void load();
  }, []);

  const close = () => setDialog(null);
  const done = (message: string) => {
    close();
    toast(message, 'success');
    void load();
  };

  async function remove(p: Passkey) {
    const ok = await confirmDialog({
      title: `Delete passkey ${p.name}?`,
      message:
        'It can no longer be used to sign in here. The device may go on offering it until you delete it there too.',
      confirmLabel: 'Delete passkey'
    });
    if (!ok) return;
    setDeleting(p.id);
    try {
      await api.del(`/api/auth/passkeys/${p.id}`);
      toast('Passkey deleted', 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setDeleting(0);
      await load();
    }
  }

  if (!user) return null;
  return (
    <>
      <PageHeader title="Profile" desc="Your account and how you sign in" />
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
        <div className="space-y-4">
          <AccountCard user={user} onSaved={refresh} />
          <SessionsCard />
        </div>
        <div className="space-y-4">
          <Card
            title={
              <span className="flex items-center gap-2">
                Two-factor authentication (2FA)
                {info && (info.twoFactor ? <Badge tone="green">on</Badge> : <Badge>off</Badge>)}
              </span>
            }
            action={info && !info.twoFactor && <Button onClick={() => setDialog('totp')}>Set up</Button>}
          >
            <p className="text-sm text-slate-400">
              After your password, signing in also asks for a code from an authenticator app such as Aegis, Google
              Authenticator or 1Password.
            </p>
            {info?.twoFactor && (
              <>
                <p className={`mt-3 text-sm ${info.recoveryCodesLeft < 3 ? 'text-amber-300' : 'text-slate-400'}`}>
                  {info.recoveryCodesLeft} of 10 recovery codes left, for when you do not have your authenticator app at
                  hand.
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button variant="secondary" onClick={() => setDialog('codes')}>
                    New recovery codes
                  </Button>
                  <Button variant="danger" onClick={() => setDialog('totp-off')}>
                    Turn off
                  </Button>
                </div>
              </>
            )}
          </Card>

          <Card
            title={`Passkeys${info?.passkeys.length ? ` (${info.passkeys.length})` : ''}`}
            action={
              <Button onClick={() => setDialog('passkey')} disabled={!!unavailable}>
                Add a passkey
              </Button>
            }
          >
            <p className="text-sm text-slate-400">
              Sign in with your fingerprint, face, device PIN or a security key instead of your password. A passkey
              needs no 2FA code. Your password keeps working.
            </p>
            {unavailable && <p className="mt-3 text-sm text-amber-300">{unavailable}</p>}
            {info && info.passkeys.length > 0 && (
              <ul className="mt-3">
                {info.passkeys.map((p) => (
                  <li key={p.id} className="flex items-center gap-3 border-t border-slate-800 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-sm font-medium text-slate-200">{p.name}</div>
                      <div className="text-xs text-slate-500" title={`Added ${fmtTime(p.createdAt)}`}>
                        added {timeAgo(p.createdAt)} · {p.lastUsedAt ? `used ${timeAgo(p.lastUsedAt)}` : 'never used'}
                      </div>
                      {p.host !== window.location.hostname && (
                        <div className="break-all text-xs text-amber-300">works only on {p.host}</div>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <MiniBtn label="Rename" onClick={() => setDialog({ rename: p })} />
                      <MiniBtn label="Delete" tone="danger" busy={deleting === p.id} onClick={() => void remove(p)} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

      {dialog === 'totp' && (
        <TotpSetup
          onClose={() => {
            close();
            void load();
            void refresh();
          }}
        />
      )}
      {dialog === 'totp-off' && (
        <FormModal
          title="Turn off 2FA"
          submitLabel="Turn off"
          danger
          onClose={close}
          onSubmit={async (f) => {
            await api.post('/api/auth/totp/disable', { password: f.password });
            void refresh();
            done('2FA is off');
          }}
        >
          <p className="text-slate-400">
            Your password alone will be enough to sign in. The recovery codes stop working, and you can remove the entry
            from your authenticator app.
          </p>
        </FormModal>
      )}
      {dialog === 'codes' && (
        <NewCodes
          onClose={() => {
            close();
            void load();
          }}
        />
      )}
      {dialog === 'passkey' && (
        <FormModal
          title="Add a passkey"
          submitLabel="Continue"
          withName=""
          onClose={close}
          onSubmit={async (f) => {
            await addPasskey(f.name, f.password);
            done('Passkey added');
          }}
        >
          <p className="text-slate-400">Your browser then asks where to store it, and to unlock that device.</p>
        </FormModal>
      )}
      {dialog && typeof dialog === 'object' && (
        <FormModal
          title="Rename passkey"
          submitLabel="Save"
          withName={dialog.rename.name}
          withPassword={false}
          onClose={close}
          onSubmit={async (f) => {
            await api.patch(`/api/auth/passkeys/${dialog.rename.id}`, { name: f.name });
            done('Passkey renamed');
          }}
        />
      )}
    </>
  );
}

/** Name, email and password, with one Save for all of them. */
function AccountCard({ user, onSaved }: { user: PublicUser; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(user.name);
  const [email, setEmail] = useState(user.email);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [current, setCurrent] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const nameChanged = name.trim() !== user.name;
  const emailChanged = email.trim().toLowerCase() !== user.email;
  const needsCurrent = emailChanged || password.length > 0;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (password && password !== confirm) return setError('The new passwords do not match');
    setBusy(true);
    setError('');
    try {
      const r = await api.put<{ user: PublicUser }>('/api/auth/profile', {
        ...(nameChanged ? { name: name.trim() } : {}),
        ...(emailChanged ? { email: email.trim() } : {}),
        ...(password ? { newPassword: password } : {}),
        ...(needsCurrent ? { currentPassword: current } : {})
      });
      setName(r.user.name);
      setEmail(r.user.email);
      setPassword('');
      setConfirm('');
      setCurrent('');
      await onSaved();
      toast('Profile saved', 'success');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          Account <Badge title="Your role">{user.role}</Badge>
        </span>
      }
    >
      <form onSubmit={save} className="space-y-3 text-sm">
        <Field label="Name">
          <Input
            required
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full"
            name="name"
            autoComplete="name"
          />
        </Field>
        <Field label="Email (you sign in with it)">
          <Input
            type="email"
            required
            maxLength={254}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full"
            name="email"
            autoComplete="email"
          />
        </Field>
        <Field label="New password (min 12, leave empty to keep)">
          <PasswordInput
            minLength={12}
            maxLength={200}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full"
            name="new-password"
            autoComplete="new-password"
          />
        </Field>
        {password && (
          <>
            <Field label="Confirm new password">
              <PasswordInput
                required
                maxLength={200}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className="w-full"
                name="confirm-password"
                autoComplete="new-password"
              />
            </Field>
            <p className="text-xs text-slate-500">Changing your password signs you out on every other device.</p>
          </>
        )}
        {needsCurrent && (
          <Field label="Current password, to confirm the change">
            <PasswordInput
              required
              maxLength={200}
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              className="w-full"
              name="current-password"
              autoComplete="current-password"
            />
          </Field>
        )}
        {error && <ErrorBox>{error}</ErrorBox>}
        <Button type="submit" loading={busy} disabled={!nameChanged && !needsCurrent} className="w-full sm:w-auto">
          Save
        </Button>
      </form>
    </Card>
  );
}

function ErrorBox({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-md border border-rose-800 bg-rose-950 px-3 py-2 text-xs text-rose-300">{children}</div>
  );
}

/** A dialog that asks for a name, the current password, or both, and shows what went wrong. */
function FormModal({
  title,
  submitLabel,
  danger = false,
  withName,
  withPassword = true,
  onSubmit,
  onClose,
  children
}: {
  title: string;
  submitLabel: string;
  danger?: boolean;
  /** Ask for the passkey's name, starting with this one. */
  withName?: string;
  withPassword?: boolean;
  onSubmit: (fields: { name: string; password: string }) => Promise<void>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [name, setName] = useState(withName ?? '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSubmit({ name: name.trim(), password });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={title}
      onClose={onClose}
      footer={
        <Button
          type="submit"
          form="security-form"
          variant={danger ? 'danger' : 'primary'}
          loading={busy}
          disabled={(withPassword && !password) || (withName !== undefined && !name.trim())}
        >
          {submitLabel}
        </Button>
      }
    >
      <form id="security-form" onSubmit={submit} className="space-y-3 text-sm">
        {children}
        {withName !== undefined && (
          <Field label="Name">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={60}
              placeholder="e.g. Laptop, phone or YubiKey"
              className="w-full"
              autoComplete="off"
              autoFocus
            />
          </Field>
        )}
        {withPassword && (
          <Field label="Current password">
            <PasswordInput
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              maxLength={200}
              className="w-full"
              autoComplete="current-password"
              autoFocus={withName === undefined}
            />
          </Field>
        )}
        {error && <ErrorBox>{error}</ErrorBox>}
      </form>
    </Modal>
  );
}

/** Password, then the QR code and a first code, then the recovery codes. */
function TotpSetup({ onClose }: { onClose: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function enable(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api.post<{ recoveryCodes: string[] }>('/api/auth/totp/enable', { code });
      setCodes(r.recoveryCodes);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (codes) return <RecoveryCodes title="2FA is on" codes={codes} onClose={onClose} />;
  if (!setup)
    return (
      <FormModal
        title="Set up 2FA"
        submitLabel="Continue"
        onClose={onClose}
        onSubmit={async (f) => setSetup(await api.post('/api/auth/totp/setup', { password: f.password }))}
      >
        <p className="text-slate-400">You need an authenticator app on your phone or computer.</p>
      </FormModal>
    );
  return (
    <Modal
      open
      title="Set up 2FA"
      onClose={onClose}
      footer={
        <Button type="submit" form="totp-form" loading={busy} disabled={code.replace(/\s/g, '').length !== 6}>
          Turn on
        </Button>
      }
    >
      <form id="totp-form" onSubmit={enable} className="space-y-4 text-sm">
        <p className="text-slate-400">
          Scan this with your authenticator app. On this device,{' '}
          <a href={setup.uri} className="text-cyan-400 hover:underline">
            open it in your authenticator app
          </a>{' '}
          instead, or type in the key.
        </p>
        <img
          src={`data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(setup.uri, { border: 2 }))}`}
          alt="QR code for your authenticator app"
          className="mx-auto h-48 w-48 rounded-lg bg-white"
        />
        <CopyBlock label="Key" text={setup.secret} />
        <Field label="2FA code from your authenticator app">
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            placeholder="123456"
            className="w-full font-mono tracking-widest"
          />
        </Field>
        {error && <ErrorBox>{error}</ErrorBox>}
      </form>
    </Modal>
  );
}

function NewCodes({ onClose }: { onClose: () => void }) {
  const [codes, setCodes] = useState<string[] | null>(null);
  if (codes) return <RecoveryCodes title="New recovery codes" codes={codes} onClose={onClose} />;
  return (
    <FormModal
      title="New recovery codes"
      submitLabel="Create new codes"
      onClose={onClose}
      onSubmit={async (f) =>
        setCodes(
          (await api.post<{ recoveryCodes: string[] }>('/api/auth/totp/recovery-codes', { password: f.password }))
            .recoveryCodes
        )
      }
    >
      <p className="text-slate-400">Your old recovery codes stop working.</p>
    </FormModal>
  );
}

function RecoveryCodes({ title, codes, onClose }: { title: string; codes: string[]; onClose: () => void }) {
  // A stray click next to the dialog must not lose them.
  async function dismiss() {
    const ok = await confirmDialog({
      title: 'Have you saved the recovery codes?',
      message: 'They are not shown again.',
      confirmLabel: 'Yes, close',
      danger: false
    });
    if (ok) onClose();
  }
  return (
    <Modal
      open
      title={title}
      onClose={() => void dismiss()}
      footer={<Button onClick={onClose}>I have saved them</Button>}
    >
      <div className="space-y-3 text-sm">
        <p className="text-amber-300">
          Save these recovery codes now, for example in your password manager. They are not shown again.
        </p>
        <p className="text-slate-400">If you lose your authenticator app, each of them signs you in once.</p>
        <CopyBlock label="Recovery codes" text={codes.join('\n')} />
      </div>
    </Modal>
  );
}
