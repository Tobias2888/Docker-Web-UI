/** The environment switcher: which Docker host the UI shows. Hidden while there is only the local host. */
import { useEffect, useRef, useState } from 'react';
import { api, getCurrentEnv, setCurrentEnv } from './api';
import type { EnvironmentSummary } from './types';

const STATUS_DOT: Record<EnvironmentSummary['status']['state'], string> = {
  connected: 'bg-emerald-400',
  connecting: 'bg-amber-400',
  error: 'bg-rose-500'
};

export function EnvironmentSwitcher({ onSwitch }: { onSwitch: (slug: string) => void }) {
  const [envs, setEnvs] = useState<EnvironmentSummary[]>([]);
  const current = getCurrentEnv();
  // The latest callback, without reloading the list whenever the parent re-renders.
  const onSwitchRef = useRef(onSwitch);
  onSwitchRef.current = onSwitch;

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await api.get<{ environments: EnvironmentSummary[] }>('/api/environments');
        if (!alive) return;
        setEnvs(r.environments);
        // The remembered environment was removed (or disabled): fall back to this server.
        if (!r.environments.some((e) => e.slug === getCurrentEnv())) {
          setCurrentEnv('local');
          onSwitchRef.current('local');
        }
      } catch {
        // keep the last list; the next poll retries
      }
    };
    void load();
    const t = setInterval(() => void load(), 30000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (envs.length < 2) return null;
  const active = envs.find((e) => e.slug === current);
  return (
    <div className="border-b border-slate-800 px-3 py-2">
      <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">Server</label>
      <div className="relative flex items-center">
        <span
          className={`pointer-events-none absolute left-2.5 h-2 w-2 rounded-full ${STATUS_DOT[active?.status.state ?? 'connected']}`}
          title={active?.status.error ?? active?.status.state}
        />
        <select
          value={current}
          onChange={(e) => {
            setCurrentEnv(e.target.value);
            onSwitch(e.target.value);
          }}
          className="w-full rounded-md border border-slate-700 bg-slate-950 py-1.5 pl-7 pr-2 text-sm text-slate-100 focus:border-cyan-500"
          aria-label="Server"
        >
          {envs.map((e) => (
            <option key={e.slug} value={e.slug}>
              {e.name}
              {e.status.state !== 'connected' ? ` (${e.status.state})` : ''}
            </option>
          ))}
        </select>
      </div>
      {active?.status.state === 'error' && (
        <p className="mt-1 truncate text-xs text-rose-400" title={active.status.error}>
          {active.status.error ?? 'not reachable'}
        </p>
      )}
    </div>
  );
}
