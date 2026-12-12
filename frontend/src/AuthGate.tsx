import { useEffect, useState, type FormEvent } from 'react';
import { useAuth } from './auth';
import { Button, Input, PasswordInput } from './ui';
import { ApiError, errorMessage } from './api';
import { passkeysUnavailable } from './passkeys';

export default function AuthGate() {
  const { user, loading, setupRequired, refresh } = useAuth();
  const [mode, setMode] = useState<'login' | 'setup' | 'loading'>('loading');

  useEffect(() => {
    if (loading) {
      setMode('loading');
      return;
    }
    if (user) setMode('login');
    else if (setupRequired) setMode('setup');
    else setMode('login');
  }, [loading, user, setupRequired]);

  if (mode === 'loading') return <div className="flex h-full items-center justify-center text-slate-500">Loading…</div>;

  return (
    <div className="flex min-h-full items-center justify-center bg-slate-950 p-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-cyan-600 text-xl font-black text-white">
            D
          </div>
          <h1 className="text-lg font-bold text-slate-100">Docker Web UI</h1>
          <p className="text-sm text-slate-500">
            {user
              ? `Signed in as ${user.name}`
              : mode === 'setup'
                ? 'Create the admin account to get started'
                : 'Sign in to your console'}
          </p>
        </div>
        {user ? <AlreadySignedIn refresh={refresh} /> : mode === 'setup' ? <Setup /> : <Login />}
      </div>
    </div>
  );
}

function AlreadySignedIn({ refresh }: { refresh: () => Promise<void> }) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900 p-6 text-center">
      <p className="mb-4 text-sm text-slate-300">You're already authenticated.</p>
      <Button variant="primary" onClick={() => void refresh()}>
        Enter console
      </Button>
    </div>
  );
}

function Login() {
  const { login, loginWithPasskey } = useAuth();
  /** Set once the password was right and a code is needed too. */
  const [ticket, setTicket] = useState<string | null>(null);
  const [busy, setBusy] = useState<'password' | 'passkey' | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy('password');
    try {
      const needsCode = await login(email, password);
      if (needsCode) setTicket(needsCode);
      else location.href = '/';
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Login failed');
    } finally {
      setBusy(null);
    }
  }

  async function passkeyLogin() {
    setError('');
    setBusy('passkey');
    try {
      await loginWithPasskey();
      location.href = '/';
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  if (ticket)
    return (
      <CodeStep
        ticket={ticket}
        onRestart={(message) => {
          setTicket(null);
          setPassword('');
          setError(message);
        }}
      />
    );

  return (
    <form onSubmit={onSubmit} className="space-y-3 rounded-xl border border-slate-800 bg-slate-900 p-6">
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-400">Email</label>
        <Input
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="w-full"
          name="email"
          autoComplete="email"
        />
      </div>
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-400">Password</label>
        <PasswordInput
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full"
          name="password"
          autoComplete="current-password"
        />
      </div>
      {error && (
        <div className="rounded-md border border-rose-800 bg-rose-950 px-3 py-2 text-xs text-rose-300">{error}</div>
      )}
      <Button type="submit" className="w-full" loading={busy === 'password'} disabled={!!busy}>
        Sign in
      </Button>
      {/* Where passkeys cannot work (plain HTTP, an IP address) nobody has one either. */}
      {!passkeysUnavailable() && (
        <Button
          variant="secondary"
          className="w-full"
          onClick={() => void passkeyLogin()}
          type="button"
          loading={busy === 'passkey'}
          disabled={!!busy}
        >
          Sign in with a passkey
        </Button>
      )}
    </form>
  );
}

/** The second step of signing in: the code from the authenticator app, or a recovery code. */
function CodeStep({ ticket, onRestart }: { ticket: string; onRestart: (message: string) => void }) {
  const { loginWithCode } = useAuth();
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await loginWithCode(ticket, code);
      location.href = '/';
    } catch (err) {
      if (err instanceof ApiError && err.code === 'TICKET_EXPIRED') return onRestart(err.message);
      setError(err instanceof ApiError ? err.message : 'Login failed');
      setCode('');
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3 rounded-xl border border-slate-800 bg-slate-900 p-6">
      <div>
        <label htmlFor="code" className="mb-1 block text-xs font-medium text-slate-400">
          {recovery ? 'Recovery code' : '2FA code from your authenticator app'}
        </label>
        <Input
          // A new field for each kind, so phones switch between the number pad and the full keyboard.
          key={String(recovery)}
          id="code"
          required
          autoFocus
          value={code}
          onChange={(e) => setCode(e.target.value)}
          inputMode={recovery ? 'text' : 'numeric'}
          autoComplete={recovery ? 'off' : 'one-time-code'}
          autoCapitalize="none"
          maxLength={recovery ? 20 : 7}
          placeholder={recovery ? 'a1b2c3-d4e5f6' : '123456'}
          className="w-full font-mono tracking-widest"
        />
      </div>
      {error && (
        <div className="rounded-md border border-rose-800 bg-rose-950 px-3 py-2 text-xs text-rose-300">{error}</div>
      )}
      <Button type="submit" className="w-full" loading={busy}>
        Sign in
      </Button>
      <div className="flex justify-between gap-3 text-xs">
        <button
          type="button"
          className="py-1 text-cyan-400 hover:underline"
          onClick={() => {
            setRecovery(!recovery);
            setCode('');
            setError('');
          }}
        >
          {recovery ? 'Use a 2FA code instead' : 'Use a recovery code'}
        </button>
        <button type="button" className="py-1 text-slate-400 hover:underline" onClick={() => onRestart('')}>
          Back
        </button>
      </div>
      {recovery && <p className="text-xs text-slate-500">No codes left either? An admin can reset 2FA for you.</p>}
    </form>
  );
}

function Setup() {
  const { setup } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    if (password.length < 12) return setError('Password must be at least 12 characters');
    if (password !== confirm) return setError('Passwords do not match');
    try {
      await setup(name, email, password);
      location.href = '/';
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Setup failed');
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3 rounded-xl border border-slate-800 bg-slate-900 p-6">
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-400">Display name</label>
        <Input required value={name} onChange={(e) => setName(e.target.value)} className="w-full" />
      </div>
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-400">Email</label>
        <Input
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="w-full"
          name="email"
          autoComplete="email"
        />
      </div>
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-400">Password (min 12 chars)</label>
        <PasswordInput
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full"
          autoComplete="new-password"
        />
      </div>
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-400">Confirm password</label>
        <PasswordInput
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          className="w-full"
          autoComplete="new-password"
        />
      </div>
      {error && (
        <div className="rounded-md border border-rose-800 bg-rose-950 px-3 py-2 text-xs text-rose-300">{error}</div>
      )}
      <Button type="submit" className="w-full">
        Create admin account
      </Button>
    </form>
  );
}
