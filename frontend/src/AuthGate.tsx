import { useEffect, useState, type FormEvent } from 'react';
import { useAuth } from './auth';
import { Button, Input, PasswordInput } from './ui';
import { ApiError } from './api';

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
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    try {
      await login(email, password);
      location.href = '/';
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Login failed');
    }
  }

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
      <Button type="submit" className="w-full">
        Sign in
      </Button>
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
