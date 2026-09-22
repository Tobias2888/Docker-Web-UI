import type { ReactNode } from 'react';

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

export function Tooltip({ children, content }: { children: ReactNode; content: string }) {
  return (
    <div className="relative inline-block group">
      {children}
      <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2 py-1 text-xs bg-slate-900 text-slate-200 rounded shadow-lg opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap z-10">
        {content}
      </div>
    </div>
  );
}

export function Modal({ open, title, onClose, children, footer }: { open: boolean; title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3">
          <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300">
            ✕
          </button>
        </div>
        <div className="px-5 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-slate-800 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export function Button({ variant = 'primary', className = '', children, loading = false, ...rest }: any) {
  const base = 'inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-slate-950';
  const styles: Record<string, string> = {
    primary: 'bg-cyan-600 text-white hover:bg-cyan-500 active:bg-cyan-700 focus:ring-cyan-500',
    secondary: 'bg-slate-800 text-slate-200 hover:bg-slate-700 border border-slate-700 active:bg-slate-600 focus:ring-slate-500',
    danger: 'bg-rose-600 text-white hover:bg-rose-500 active:bg-rose-700 focus:ring-rose-500',
    ghost: 'text-slate-300 hover:bg-slate-800 active:bg-slate-700 focus:ring-slate-500',
    success: 'bg-emerald-600 text-white hover:bg-emerald-500 active:bg-emerald-700 focus:ring-emerald-500'
  };
  return (
    <button className={`${base} ${styles[variant] ?? styles.primary} ${className}`} {...rest} disabled={rest.disabled || loading}>
      {loading ? (
        <span className="flex items-center gap-1.5">
          <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" fill="none" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>
          <span>Working…</span>
        </span>
      ) : (
        children
      )}
    </button>
  );
}

export function Input(props: any) {
  return <input {...props} className={`rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-600 focus:border-cyan-500 ${props.className ?? ''}`} />;
}

export function Textarea(props: any) {
  return <textarea {...props} className={`w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-cyan-500 ${props.className ?? ''}`} />;
}

export function Select(props: any) {
  return <select {...props} className={`rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 ${props.className ?? ''}`} />;
}

export function SortSelect({ key, sortConfig, handleSort, getSortIndicator, options = ['asc', 'desc', 'none'] }: {
  key: string;
  sortConfig: { key: string | number | symbol; direction: 'asc' | 'desc' | 'none' };
  handleSort: (key: string) => void;
  getSortIndicator: (key: string) => string;
  options?: string[];
}) {
  const isActive = sortConfig.key === key;
  const currentDirection = isActive ? sortConfig.direction : 'none';

  return (
    <div className="flex flex-col items-center gap-0.5">
      <span className="text-xs uppercase tracking-wide text-slate-500 cursor-pointer select-none hover:text-slate-300 transition-colors"
            onClick={() => handleSort(key)}>
        {options.map((opt) => (
          <span key={opt} className={`mx-1 cursor-pointer select-none transition-colors ${currentDirection === opt ? 'text-cyan-400 font-medium' : 'text-slate-500 hover:text-slate-300'}`}
                onClick={(e) => { e.stopPropagation(); handleSort(key); }}>
            {opt === 'asc' ? '↑' : opt === 'desc' ? '↓' : '⇅'}
          </span>
        ))}
      </span>
    </div>
  );
}

export function Card({ title, action, children, className = '' }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={`rounded-xl border border-slate-800 bg-slate-900/60 ${className}`}>
      {(title || action) && (
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2.5">
          <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
          {action}
        </div>
      )}
      <div className="p-4">{children}</div>
    </div>
  );
}

export function PageHeader({ title, desc, action }: { title: string; desc?: string; action?: ReactNode }) {
  return (
    <div className="mb-4 flex items-start justify-between gap-4">
      <div>
        <h1 className="text-xl font-bold text-slate-50">{title}</h1>
        {desc && <p className="mt-0.5 text-sm text-slate-500">{desc}</p>}
      </div>
      {action}
    </div>
  );
}

export function Badge({ tone = 'slate', children, className = '' }: { tone?: 'slate' | 'green' | 'cyan' | 'amber' | 'rose' | 'violet'; children: ReactNode; className?: string }) {
  const tones: Record<string, string> = {
    slate: 'bg-slate-800 text-slate-300',
    green: 'bg-emerald-500/15 text-emerald-400',
    cyan: 'bg-cyan-500/15 text-cyan-300',
    amber: 'bg-amber-500/15 text-amber-300',
    rose: 'bg-rose-500/15 text-rose-300',
    violet: 'bg-violet-500/15 text-violet-300'
  };
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${tones[tone]} ${className}`}>{children}</span>;
}

export function stateTone(state: string | undefined): 'green' | 'amber' | 'rose' | 'slate' | 'cyan' {
  if (!state) return 'slate';
  if (state === 'running') return 'green';
  if (state === 'exited' || state === 'dead') return 'rose';
  if (state === 'restarting' || state === 'created' || state === 'paused') return 'amber';
  return 'cyan';
}

export function stateLabel(state: string | undefined): string {
  return state ?? 'unknown';
}

export function JobStatusPill({ status }: { status: string | null | undefined }) {
  if (!status) return <Badge>never</Badge>;
  if (status === 'success') return <Badge tone="green">success</Badge>;
  if (status === 'running') return <Badge tone="cyan">running</Badge>;
  if (status === 'failed' || status === 'error') return <Badge tone="rose">failed</Badge>;
  return <Badge tone="amber">{status}</Badge>;
}

export function toast(message: string, kind: 'error' | 'success' | 'info' = 'info') {
  const colors = { error: 'border-rose-500 bg-rose-950 text-rose-200', success: 'border-emerald-500 bg-emerald-950 text-emerald-200', info: 'border-cyan-500 bg-cyan-950 text-cyan-200' };
  const el = document.createElement('div');
  el.className = `fixed bottom-4 right-4 z-[100] max-w-sm rounded-lg border px-4 py-2.5 text-sm shadow-xl ${colors[kind]}`;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

export function Progress({ value = 0, max = 100, className = '' }: { value: number; max?: number; className?: string }) {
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

export function ShortcutsHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return (
    <Modal open={open} title="Keyboard Shortcuts" onClose={onClose}>
      <div className="space-y-3 text-sm">
        <dl className="grid grid-cols-2 gap-2">
          <dt className="text-slate-500">Global</dt>
          <dd className="text-slate-300 font-mono">Esc</dd>
          <dt>Close modal / cancel</dt>
          <dd className="font-mono">Ctrl/Cmd + K</dd>
          <dt>Focus search / filter</dt>
          <dd className="font-mono">R</dd>
          <dt>Refresh current page</dt>
          <dd className="font-mono">G then D</dd>
          <dt>Go to Dashboard</dt>
          <dd className="font-mono">G then C</dd>
          <dt>Go to Containers</dt>
          <dd className="font-mono">G then S</dd>
          <dt>Go to Stacks</dt>
          <dd className="font-mono">G then V</dd>
          <dt>Go to Volumes</dt>
          <dd className="font-mono">G then N</dd>
          <dt>Go to Networks</dt>
          <dd className="font-mono">G then I</dd>
          <dt>Go to Images</dt>
          <dd className="font-mono">G then Y</dd>
          <dt>Go to System</dt>
          <dd className="font-mono">?</dd>
          <dt>Show this help</dt>
        </dl>
      </div>
    </Modal>
  );
}