/**
 * In-app replacement for window.confirm(): `if (!(await confirmDialog({...}))) return;`
 * Rendered by <ConfirmHost/>, mounted once near the root.
 */
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from './ui';

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  /** Label of the confirming button, e.g. "Delete". */
  confirmLabel?: string;
  /** Red confirm button, for destructive actions. Default true. */
  danger?: boolean;
}

interface Pending extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

let show: ((p: Pending) => void) | null = null;

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    if (!show) {
      // Host not mounted (should not happen): fall back to the native dialog rather than acting unconfirmed.
      resolve(window.confirm(opts.title));
      return;
    }
    show({ ...opts, resolve });
  });
}

export function ConfirmHost() {
  const [pending, setPending] = useState<Pending | null>(null);

  useEffect(() => {
    show = (p) =>
      setPending((prev) => {
        prev?.resolve(false);
        return p;
      });
    return () => {
      show = null;
    };
  }, []);

  const close = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };

  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        pending.resolve(false);
        setPending(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [pending]);

  if (!pending) return null;
  const danger = pending.danger ?? true;

  return (
    <div
      className="fixed inset-0 z-[110] flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => close(false)}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        className="w-full rounded-t-2xl border border-slate-700 bg-slate-900 pb-[env(safe-area-inset-bottom)] shadow-2xl sm:max-w-md sm:rounded-xl sm:pb-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex gap-3 px-5 pt-5">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-lg ${
              danger ? 'bg-rose-500/15 text-rose-400' : 'bg-cyan-500/15 text-cyan-300'
            }`}
          >
            {danger ? '!' : '?'}
          </div>
          <div className="min-w-0 pt-1">
            <h3 id="confirm-title" className="text-sm font-semibold text-slate-100">
              {pending.title}
            </h3>
            {pending.message && <div className="mt-1.5 text-sm text-slate-400">{pending.message}</div>}
          </div>
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2 border-t border-slate-800 px-5 py-3">
          {/* Cancel has focus, so a stray Enter never confirms a destructive action. */}
          <Button autoFocus variant="secondary" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={() => close(true)}>
            {pending.confirmLabel ?? 'Confirm'}
          </Button>
        </div>
      </div>
    </div>
  );
}
