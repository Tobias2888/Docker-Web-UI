import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, type PublicUser } from './api';
import { signInWithPasskey } from './passkeys';

interface AuthCtx {
  user: PublicUser | null;
  loading: boolean;
  setupRequired: boolean;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  /** Signs in, or returns a ticket for `loginWithCode` if a code from the authenticator app is needed too. */
  login: (email: string, password: string) => Promise<string | null>;
  loginWithCode: (ticket: string, code: string) => Promise<void>;
  loginWithPasskey: () => Promise<void>;
  setup: (name: string, email: string, password: string) => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);

  async function refresh() {
    try {
      const [me, setup] = await Promise.all([
        api.get<{ user: PublicUser }>('/api/auth/me'),
        api.get<{ required: boolean }>('/api/auth/setup-required')
      ]);
      setUser(me.user);
      setSetupRequired(setup.required);
    } catch {
      setUser(null);
      try {
        const setup = await api.get<{ required: boolean }>('/api/auth/setup-required');
        setSetupRequired(setup.required);
      } catch {
        setSetupRequired(false);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function login(email: string, password: string) {
    const r = await api.post<{ user: PublicUser } | { twoFactor: true; ticket: string }>('/api/auth/login', {
      email,
      password
    });
    if ('ticket' in r) return r.ticket;
    signedIn(r.user);
    return null;
  }

  async function loginWithCode(ticket: string, code: string) {
    signedIn((await api.post<{ user: PublicUser }>('/api/auth/login/code', { ticket, code })).user);
  }

  async function loginWithPasskey() {
    signedIn(await signInWithPasskey());
  }

  function signedIn(u: PublicUser) {
    setUser(u);
    setSetupRequired(false);
  }

  async function setup(name: string, email: string, password: string) {
    const r = await api.post<{ user: PublicUser }>('/api/auth/setup', { name, email, password });
    setUser(r.user);
    setSetupRequired(false);
  }

  async function logout() {
    await api.post('/api/auth/logout');
    setUser(null);
  }

  return (
    <Ctx.Provider
      value={{ user, loading, setupRequired, refresh, logout, login, loginWithCode, loginWithPasskey, setup }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useAuth(): AuthCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAuth outside provider');
  return ctx;
}
/** Role-derived capabilities. The server enforces the same rules; this only decides what to show. */
export function usePermissions(): { isAdmin: boolean; canManage: boolean; canViewHost: boolean } {
  const { user } = useAuth();
  const role = user?.role;
  return {
    isAdmin: role === 'admin',
    canManage: role === 'admin' || role === 'global_maintainer' || role === 'global_operator',
    /** Global roles see host-wide resources; stack members only see stacks granted to them. */
    canViewHost: !!role && role !== 'stack_member'
  };
}
