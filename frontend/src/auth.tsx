import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, type PublicUser } from './api';

interface AuthCtx {
  user: PublicUser | null;
  loading: boolean;
  setupRequired: boolean;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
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
    const r = await api.post<{ user: PublicUser }>('/api/auth/login', { email, password });
    setUser(r.user);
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
    <Ctx.Provider value={{ user, loading, setupRequired, refresh, logout, login, setup }}>{children}</Ctx.Provider>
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
    canManage: role === 'admin' || role === 'global_operator',
    /** Global roles see host-wide resources; stack members only see stacks granted to them. */
    canViewHost: !!role && role !== 'stack_member'
  };
}
