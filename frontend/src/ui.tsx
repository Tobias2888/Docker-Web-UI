import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes
} from 'react';
import type { SortConfig } from './hooks/useSort';

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 text-slate-400">
      <div className="h-4 w-4 animate-spin rounded-full border-2 border-slate-600 border-t-cyan-400" />
      {label && <span className="text-sm">{label}</span>}
    </div>
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-slate-700 p-8 text-center text-slate-500">
      <div className="text-sm font-medium text-slate-400">{title}</div>
      {hint && <div className="mt-1 text-xs">{hint}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  wide = false
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** Room for editors (e.g. a compose file) instead of a short form. */
  wide?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className={`max-h-[92dvh] w-full ${wide ? 'sm:max-w-3xl' : 'sm:max-w-lg'} overflow-y-auto rounded-t-2xl border border-slate-700 bg-slate-900 pb-[env(safe-area-inset-bottom)] shadow-2xl sm:max-h-[85vh] sm:rounded-xl sm:pb-0`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-slate-800 bg-slate-900 px-4 py-3 sm:px-5">
          <h3 className="min-w-0 text-sm font-semibold text-slate-100">{title}</h3>
          <button
            onClick={onClose}
            aria-label="Close"
            className="-mr-2 flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-800 hover:text-slate-300"
          >
            ✕
          </button>
        </div>
        <div className="px-4 py-4 sm:px-5">{children}</div>
        {footer && (
          <div className="flex flex-wrap justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">{footer}</div>
        )}
      </div>
    </div>
  );
}

const SPINNER_PATH = 'M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z';

function SpinnerIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" fill="none" />
      <path className="opacity-75" fill="currentColor" d={SPINNER_PATH} />
    </svg>
  );
}

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'success';

const BUTTON_STYLES: Record<ButtonVariant, string> = {
  primary: 'bg-cyan-600 text-white hover:bg-cyan-500 active:bg-cyan-700 focus:ring-cyan-500',
  secondary:
    'bg-slate-800 text-slate-200 hover:bg-slate-700 border border-slate-700 active:bg-slate-600 focus:ring-slate-500',
  danger: 'bg-rose-600 text-white hover:bg-rose-500 active:bg-rose-700 focus:ring-rose-500',
  ghost: 'text-slate-300 hover:bg-slate-800 active:bg-slate-700 focus:ring-slate-500',
  success: 'bg-emerald-600 text-white hover:bg-emerald-500 active:bg-emerald-700 focus:ring-emerald-500'
};

export function Button({
  variant = 'primary',
  className = '',
  children,
  loading = false,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; loading?: boolean }) {
  const base =
    'inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-2 text-sm font-medium sm:py-1.5 transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-slate-950';
  return (
    <button className={`${base} ${BUTTON_STYLES[variant]} ${className}`} {...rest} disabled={disabled || loading}>
      {loading ? (
        <span className="flex items-center gap-1.5">
          <SpinnerIcon />
          <span>Working…</span>
        </span>
      ) : (
        children
      )}
    </button>
  );
}

type MiniTone = 'secondary' | 'danger' | 'success';

const MINI_TONES: Record<MiniTone, string> = {
  secondary: 'text-slate-300 hover:bg-slate-800 active:bg-slate-700 focus:ring-slate-500',
  danger: 'text-rose-400 hover:bg-rose-500/10 active:bg-rose-500/20 focus:ring-rose-500',
  success: 'text-emerald-400 hover:bg-emerald-500/10 active:bg-emerald-500/20 focus:ring-emerald-500'
};

/** Compact text button for table row actions. */
export function MiniBtn({
  label,
  onClick,
  tone = 'secondary',
  busy = false,
  disabled = false
}: {
  label: string;
  onClick?: () => void;
  tone?: MiniTone;
  busy?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      disabled={busy || disabled}
      onClick={onClick}
      className={`whitespace-nowrap rounded px-2.5 py-1.5 text-xs font-medium sm:px-2 sm:py-1 transition-all duration-150 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-slate-950 ${MINI_TONES[tone]}`}
    >
      {busy ? <SpinnerIcon className="h-3 w-3" /> : label}
    </button>
  );
}

export function Input({ className = '', ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`max-w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-base text-slate-100 placeholder-slate-600 sm:py-1.5 sm:text-sm focus:border-cyan-500 ${className}`}
    />
  );
}

/** Password field with a Show / Hide toggle. */
export function PasswordInput({ className = '', ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const [visible, setVisible] = useState(false);
  return (
    <div className={`relative ${className.includes('w-full') ? 'w-full' : 'inline-block'}`}>
      <Input {...props} type={visible ? 'text' : 'password'} className={`pr-14 ${className}`} />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
        title={visible ? 'Hide password' : 'Show password'}
        className="absolute inset-y-0 right-0 flex items-center rounded-r-md px-2.5 text-xs text-slate-500 hover:text-slate-200 focus:outline-none focus:ring-1 focus:ring-cyan-500"
      >
        {visible ? 'Hide' : 'Show'}
      </button>
    </div>
  );
}

export function Textarea({ className = '', ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={`w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-base text-slate-100 sm:text-xs focus:border-cyan-500 ${className}`}
    />
  );
}

export function Select({ className = '', ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={`max-w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-base text-slate-100 sm:py-1.5 sm:text-sm ${className}`}
    />
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-xs text-slate-400">{label}</label>
      {children}
    </div>
  );
}

/** Clickable, sortable table header cell for use with `useSort`. */
export function SortableTh<K>({
  label,
  sortKey,
  sort,
  onSort,
  className = ''
}: {
  label: string;
  sortKey: K;
  sort: SortConfig<K>;
  onSort: (key: K) => void;
  className?: string;
}) {
  const active = sort.key === sortKey && sort.direction !== 'none';
  const indicator = !active ? '⇅' : sort.direction === 'asc' ? '↑' : '↓';
  return (
    <th
      className={`pb-2 ${className}`}
      aria-sort={!active ? 'none' : sort.direction === 'asc' ? 'ascending' : 'descending'}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className="flex select-none items-center gap-1 uppercase tracking-wide hover:text-slate-300"
      >
        <span>{label}</span>
        <span className={active ? 'text-cyan-400' : 'text-slate-600'}>{indicator}</span>
      </button>
    </th>
  );
}

export function NotAdmin() {
  return (
    <Card className="text-center">
      <p className="text-sm text-slate-500">This section is only available to administrators.</p>
    </Card>
  );
}

export function Card({
  title,
  action,
  children,
  className = ''
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`min-w-0 rounded-xl border border-slate-800 bg-slate-900/60 ${className}`}>
      {(title || action) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3 py-2.5 sm:px-4">
          <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
          {action}
        </div>
      )}
      <div className="card-body overflow-x-auto p-3 sm:p-4">{children}</div>
    </div>
  );
}

export function PageHeader({ title, desc, action }: { title: string; desc?: string; action?: ReactNode }) {
  return (
    <div className="page-header mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
      <div className="min-w-0">
        <h1 className="break-words text-lg font-bold text-slate-50 sm:text-xl">{title}</h1>
        {desc && <p className="mt-0.5 text-sm text-slate-500">{desc}</p>}
      </div>
      {action}
    </div>
  );
}

export type Tone = 'slate' | 'green' | 'cyan' | 'amber' | 'rose' | 'violet';

export function Badge({
  tone = 'slate',
  children,
  className = '',
  title
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  /** Hover text. */
  title?: string;
}) {
  const tones: Record<Tone, string> = {
    slate: 'bg-slate-800 text-slate-300',
    green: 'bg-emerald-500/15 text-emerald-400',
    cyan: 'bg-cyan-500/15 text-cyan-300',
    amber: 'bg-amber-500/15 text-amber-300',
    rose: 'bg-rose-500/15 text-rose-300',
    violet: 'bg-violet-500/15 text-violet-300'
  };
  return (
    <span
      title={title}
      className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${tones[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

/** Pulsing "N containers" badge for images/volumes that are in use. */
export function InUseBadge({ count }: { count: number }) {
  return (
    <Badge tone="amber" className="flex items-center gap-1">
      <span className="relative flex h-2 w-2">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
      </span>
      {count} container{count !== 1 ? 's' : ''}
    </Badge>
  );
}

/** A container that uses an image or volume, for UsedByBadge. */
export interface UsingContainer {
  id: string;
  name: string;
  state: string;
}

/** The containers using something, by name and id, from a container list. */
export function usingContainers<T extends { Id: string; Names: string[]; State: string }>(
  containers: T[],
  uses: (c: T) => boolean
): UsingContainer[] {
  return containers
    .filter(uses)
    .map((c) => ({ id: c.Id, name: c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12), state: c.State }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** "N containers": click to see which ones, each linking to the container. */
export function UsedByBadge({ count, containers }: { count: number; containers: UsingContainer[] | null }) {
  // Where the list opens, relative to the window: tables scroll horizontally and would clip it otherwise.
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const open = pos !== null;
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setPos(null);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setPos(null);
    const dismiss = () => setPos(null);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [open]);
  const toggle = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (open) return setPos(null);
    const r = e.currentTarget.getBoundingClientRect();
    setPos({ top: r.bottom + 4, left: Math.min(r.left, window.innerWidth - 280) });
  };
  if (!containers) return <InUseBadge count={count} />;
  return (
    <span ref={ref} className="inline-block">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        title="Show which containers"
        className="rounded-full focus:outline-none focus:ring-2 focus:ring-amber-500/50"
      >
        <InUseBadge count={count} />
      </button>
      {open && (
        <div
          style={{ top: pos.top, left: pos.left }}
          className="fixed z-30 max-h-72 min-w-[16rem] overflow-y-auto rounded-md border border-slate-700 bg-slate-900 p-1 shadow-xl"
        >
          {containers.length === 0 ? (
            <p className="px-2 py-1 text-xs text-slate-500">None of them is visible to you.</p>
          ) : (
            containers.map((c) => (
              <Link
                key={c.id}
                to={`/containers/${c.id}`}
                className="flex items-center gap-2 rounded px-2 py-1 text-xs hover:bg-slate-800"
              >
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${c.state === 'running' ? 'bg-emerald-400' : 'bg-slate-500'}`}
                />
                <span className="truncate text-slate-200">{c.name}</span>
                <span className="ml-auto pl-3 text-slate-500">{c.state}</span>
              </Link>
            ))
          )}
        </div>
      )}
    </span>
  );
}

/** "2/3 running", like external stacks; while something is still deploying the live status page tells more. */
export function RunningBadge({ running, total }: { running?: number | null; total?: number | null }) {
  if (total === null || total === undefined || running === null || running === undefined)
    return <Badge title="The server is not reachable right now">unknown</Badge>;
  if (total === 0) return <Badge title="No containers: not deployed, or taken down">not running</Badge>;
  return (
    <Badge tone={running === 0 ? 'rose' : running === total ? 'green' : 'amber'}>
      {running}/{total} running
    </Badge>
  );
}

export function stateTone(state: string | null | undefined): Tone {
  if (!state) return 'slate';
  if (state === 'running') return 'green';
  if (state === 'exited' || state === 'dead') return 'rose';
  if (state === 'restarting' || state === 'created' || state === 'paused') return 'amber';
  return 'cyan';
}

export function JobStatusPill({ status }: { status: string | null | undefined }) {
  if (!status) return <Badge>never</Badge>;
  if (status === 'success') return <Badge tone="green">success</Badge>;
  if (status === 'running') return <Badge tone="cyan">running</Badge>;
  if (status === 'failed' || status === 'error') return <Badge tone="rose">failed</Badge>;
  return <Badge tone="amber">{status}</Badge>;
}

export function toast(message: string, kind: 'error' | 'success' | 'info' = 'info') {
  const colors = {
    error: 'border-rose-500 bg-rose-950 text-rose-200',
    success: 'border-emerald-500 bg-emerald-950 text-emerald-200',
    info: 'border-cyan-500 bg-cyan-950 text-cyan-200'
  };
  const el = document.createElement('div');
  el.className = `fixed top-[max(1rem,env(safe-area-inset-top))] left-4 right-4 z-[100] sm:left-auto sm:max-w-sm rounded-lg border px-4 py-2.5 text-sm shadow-xl ${colors[kind]}`;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

export function Progress({
  value = 0,
  max = 100,
  className = ''
}: {
  value: number;
  max?: number;
  className?: string;
}) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  return (
    <div className={`w-full h-2 bg-slate-800 rounded-full overflow-hidden ${className}`}>
      <div
        className="h-full bg-gradient-to-r from-cyan-500 to-emerald-500 rounded-full transition-all duration-500 ease-out"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export const NAV_SHORTCUTS: Record<string, { path: string; label: string }> = {
  d: { path: '/', label: 'Dashboard' },
  s: { path: '/stacks', label: 'Stacks' },
  c: { path: '/containers', label: 'Containers' },
  i: { path: '/images', label: 'Images' },
  v: { path: '/volumes', label: 'Volumes' },
  n: { path: '/networks', label: 'Networks' },
  y: { path: '/system', label: 'System' }
};

export function ShortcutsHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const rows: Array<[string, string]> = [
    ['Esc', 'Close dialog'],
    ['Ctrl/Cmd + K', 'Focus the filter field'],
    ['?', 'Show this help'],
    ...Object.entries(NAV_SHORTCUTS).map(([key, { label }]): [string, string] => [
      `G then ${key.toUpperCase()}`,
      `Go to ${label}`
    ])
  ];
  return (
    <Modal open={open} title="Keyboard shortcuts" onClose={onClose}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
        {rows.map(([keys, action]) => (
          <div key={keys} className="contents">
            <dt className="font-mono text-slate-300">{keys}</dt>
            <dd className="text-slate-400">{action}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}
