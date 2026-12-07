import { Link } from 'react-router-dom';
import type { ContainerInspect, ContainerMount } from './types';

/** Anonymous volumes are named by a 64-character hash. */
const isAnonymous = (name: string) => /^[0-9a-f]{64}$/.test(name);

/** Mounts from `docker inspect` in the shape the stack views get from the backend. */
export function inspectMounts(mounts: ContainerInspect['Mounts']): ContainerMount[] {
  return (mounts ?? [])
    .map((m) => ({
      type: m.Type,
      name: m.Name ?? null,
      source: m.Source,
      destination: m.Destination,
      readOnly: !m.RW
    }))
    .sort((a, b) => a.destination.localeCompare(b.destination));
}

/**
 * The volumes and host folders a container uses: volume name (linking to it on the Volumes page) or host path,
 * then where it appears inside the container.
 */
export function MountList({ mounts, compact = false }: { mounts: ContainerMount[]; compact?: boolean }) {
  if (mounts.length === 0) return <span className="text-xs text-slate-600">—</span>;
  return (
    <ul className={compact ? 'space-y-0.5' : 'space-y-1.5'}>
      {mounts.map((m) => (
        <li key={m.destination} className="flex flex-wrap items-baseline gap-x-1.5 text-xs">
          <MountSource mount={m} />
          <span className="text-slate-600">→</span>
          <span className="break-all font-mono text-slate-400">{m.destination}</span>
          {m.readOnly && <span className="rounded bg-slate-800 px-1 text-[10px] text-slate-400">ro</span>}
        </li>
      ))}
    </ul>
  );
}

function MountSource({ mount: m }: { mount: ContainerMount }) {
  if (m.type === 'volume' && m.name) {
    const label = isAnonymous(m.name) ? `${m.name.slice(0, 12)}… (anonymous)` : m.name;
    return (
      <Link
        to={`/volumes?volume=${encodeURIComponent(m.name)}`}
        title={`Volume ${m.name}`}
        className="break-all font-medium text-cyan-300 hover:underline"
      >
        {label}
      </Link>
    );
  }
  if (m.type === 'bind') {
    return (
      <span title="Folder on the host" className="break-all font-mono text-slate-300">
        {m.source}
      </span>
    );
  }
  return <span className="text-slate-300">{m.type}</span>;
}
