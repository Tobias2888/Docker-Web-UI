/** What the safe-compose policy asks of a stack's compose file, and what of it is met. */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from './api';

interface Requirement {
  rule: string;
  met: boolean;
  /** Also applies while the stack is trusted. */
  always: boolean;
  /** `registry`: the one that would have to be allowed. */
  problems: Array<{ message: string; services: string[]; registry?: string }>;
}

interface Requirements {
  /** Why the file cannot be checked. */
  error: string | null;
  requirements: Requirement[];
  portRange?: [number, number];
  /** Public registries that are always allowed. */
  registries?: string[];
  /** Those an admin allowed on top. */
  addedRegistries?: string[];
}

/** Each rule in words. The server decides which ones there are. */
function label(rule: string, r: Requirements): string {
  switch (rule) {
    case 'privileges':
      return 'No extra privileges: privileged, cap_add, security_opt, devices, root group, other runtimes';
    case 'namespaces':
      return "Does not share the host's or another container's network, PID, IPC, UTS or user namespace";
    case 'mounts':
      return 'Named volumes only: no host folders and no Docker socket';
    case 'files':
      return 'env_file, extends and build context stay inside the stack folder';
    case 'secrets':
      return 'Files of secrets and configs stay inside the stack folder';
    case 'images':
      return 'Every service has an image from an allowed registry';
    case 'build':
      return 'Builds no images, unless "Allow build" is on';
    case 'ports':
      return `Published ports are between ${r.portRange?.[0]} and ${r.portRange?.[1]}`;
    case 'memory':
      return 'Every service has a memory limit (mem_limit)';
    case 'cpu':
      return 'Every service has a CPU limit (cpus)';
    default:
      return rule;
  }
}

export function RequirementsList({
  stackName,
  version,
  trusted,
  allowBuild
}: {
  stackName: string;
  /** Changes whenever the stack is saved, to check it again. */
  version: string;
  trusted: boolean;
  allowBuild: boolean;
}) {
  const [data, setData] = useState<Requirements | null>(null);
  const [failed, setFailed] = useState('');
  /** Opened or closed by hand; until then the list is open only if something in it needs attention. */
  const [toggled, setToggled] = useState<boolean | null>(null);

  useEffect(() => {
    let stale = false;
    api
      .get<Requirements>(`/api/stacks/${stackName}/requirements?allowBuild=${allowBuild}`)
      .then((r) => {
        if (stale) return;
        setData(r);
        setFailed('');
      })
      .catch((e: unknown) => !stale && setFailed(errorMessage(e)));
    return () => {
      stale = true;
    };
  }, [stackName, version, allowBuild]);

  const problem = failed ? `Could not check the requirements: ${failed}` : data?.error;
  const met = data?.requirements.filter((r) => r.met).length ?? 0;
  const total = data?.requirements.length ?? 0;
  /** Broken, and it matters: a trusted stack is let off most of them. */
  const blocks = (r: Requirement) => !r.met && (!trusted || r.always);
  const blocked = data?.requirements.some(blocks) ?? false;

  const open = toggled ?? blocked;

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/40 p-3">
      <button
        type="button"
        onClick={() => setToggled(!open)}
        disabled={total === 0}
        aria-expanded={open && total > 0}
        className="-m-1 flex w-[calc(100%+0.5rem)] items-center justify-between gap-x-3 rounded p-1 py-1.5 text-left enabled:hover:bg-slate-800/50 sm:py-1"
      >
        <span className="flex items-center gap-2 text-xs font-medium text-slate-300">
          {total > 0 && (
            <span aria-hidden className={`text-slate-500 transition-transform ${open ? 'rotate-90' : ''}`}>
              ▶
            </span>
          )}
          Requirements for untrusted stacks
        </span>
        {total > 0 && (
          <span className={`whitespace-nowrap text-xs ${met === total ? 'text-emerald-400' : 'text-slate-400'}`}>
            {met} of {total} met
          </span>
        )}
      </button>
      {problem ? (
        <p className="mt-1 text-xs text-amber-300">{problem}</p>
      ) : !data ? (
        <p className="mt-1 text-xs text-slate-500">Checking…</p>
      ) : (
        <>
          <p className="mt-0.5 text-xs text-slate-500">
            {blocked
              ? 'This stack cannot be deployed until every requirement marked ✕ is met.'
              : met === total
                ? trusted
                  ? 'The saved compose file meets all of them, so it does not need to be trusted.'
                  : 'The saved compose file meets all of them.'
                : 'Not enforced, because the stack is trusted.'}
          </p>
          {open && (
            <ul className="mt-2 space-y-1.5">
              {data.requirements.map((r) => (
                <li key={r.rule} className="flex gap-2 text-xs">
                  <span
                    aria-label={r.met ? 'Met' : blocks(r) ? 'Not met' : 'Not met, not enforced'}
                    className={`w-3 shrink-0 text-center font-bold ${
                      r.met ? 'text-emerald-400' : blocks(r) ? 'text-rose-400' : 'text-amber-300'
                    }`}
                  >
                    {r.met ? '✓' : blocks(r) ? '✕' : '!'}
                  </span>
                  <div className="min-w-0">
                    <span className={r.met ? 'text-slate-400' : 'text-slate-200'}>
                      {label(r.rule, data)}
                      {r.always && ' (also for trusted stacks)'}
                    </span>
                    {r.rule === 'images' && data.registries && (
                      <details className="text-slate-500">
                        <summary className="cursor-pointer">Allowed registries</summary>
                        <div className="break-words">
                          Built in: {data.registries.map((h) => (h === 'docker.io' ? 'Docker Hub' : h)).join(', ')}
                        </div>
                        <div className="break-words">
                          Added under{' '}
                          <Link to="/registries" className="text-cyan-400 hover:underline">
                            Registries
                          </Link>
                          : {data.addedRegistries?.join(', ') || 'none'}
                        </div>
                      </details>
                    )}
                    {r.problems.map((p) => (
                      <div
                        key={p.message}
                        className={`break-words ${blocks(r) ? 'text-rose-300' : 'text-amber-300/80'}`}
                      >
                        {p.services.length > 0 && <span className="font-mono">{p.services.join(', ')}: </span>}
                        {p.message}
                        {p.registry && (
                          <>
                            {' · '}
                            <Link
                              to={`/registries?add=${encodeURIComponent(p.registry)}`}
                              className="text-cyan-400 hover:underline"
                            >
                              Allow {p.registry}
                            </Link>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
