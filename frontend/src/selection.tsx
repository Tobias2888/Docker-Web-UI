/**
 * Multi-select for resource tables (containers, images, volumes, networks): a selection hook, the header and
 * row checkboxes, the bar with bulk actions, and a helper that runs one request per item and reports the outcome.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { errorMessage } from './api';
import { toast } from './ui';

export interface Selection<T> {
  selected: Set<string>;
  /** Selected items, in the order of `items`. */
  selectedItems: T[];
  selectableCount: number;
  allSelected: boolean;
  /** Some but not all selectable items are selected. */
  partlySelected: boolean;
  isSelected: (id: string) => boolean;
  toggle: (id: string, on: boolean) => void;
  toggleAll: (on: boolean) => void;
  clear: () => void;
}

/**
 * Selection over `items`. Only items for which `canSelect` holds can be ticked; a ticked item that disappears
 * (deleted, filtered out) or can no longer be ticked (now in use) is unticked, so a bulk action never reaches
 * something the user cannot see as selected.
 */
export function useSelection<T>(
  items: T[],
  idOf: (item: T) => string,
  canSelect: (item: T) => boolean = () => true
): Selection<T> {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectableIds = useMemo(
    () => items.filter(canSelect).map(idOf),
    // canSelect / idOf are usually inline lambdas: recompute on item changes only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items]
  );
  const key = selectableIds.join('\n');

  useEffect(() => {
    setSelected((prev) => {
      const keep = new Set(selectableIds);
      const next = new Set([...prev].filter((id) => keep.has(id)));
      return next.size === prev.size ? prev : next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const toggle = useCallback((id: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const toggleAll = useCallback((on: boolean) => setSelected(on ? new Set(selectableIds) : new Set()), [selectableIds]);
  const clear = useCallback(() => setSelected(new Set()), []);

  const selectedItems = useMemo(() => items.filter((i) => selected.has(idOf(i))), [items, selected, idOf]);
  const count = selectedItems.length;
  return {
    selected,
    selectedItems,
    selectableCount: selectableIds.length,
    allSelected: selectableIds.length > 0 && count === selectableIds.length,
    partlySelected: count > 0 && count < selectableIds.length,
    isSelected: (id) => selected.has(id),
    toggle,
    toggleAll,
    clear
  };
}

const BOX = 'h-4 w-4 cursor-pointer accent-cyan-500 disabled:cursor-not-allowed disabled:opacity-40';

/** Header cell that ticks every selectable row. */
export function SelectAllTh<T>({ sel, noun, disabled }: { sel: Selection<T>; noun: string; disabled?: boolean }) {
  return (
    <th className="w-8 pb-2">
      <input
        type="checkbox"
        className={BOX}
        aria-label={`Select all ${noun}`}
        title={sel.selectableCount ? `Select all ${noun}` : `No ${noun} can be selected`}
        checked={sel.allSelected}
        ref={(el) => {
          if (el) el.indeterminate = sel.partlySelected;
        }}
        disabled={disabled || sel.selectableCount === 0}
        onChange={(e) => sel.toggleAll(e.target.checked)}
      />
    </th>
  );
}

/** Row cell with the row's checkbox; `reason` explains why it cannot be ticked. */
export function SelectTd<T>({
  sel,
  id,
  label,
  reason,
  disabled
}: {
  sel: Selection<T>;
  id: string;
  label: string;
  reason?: string;
  disabled?: boolean;
}) {
  return (
    <td className="py-2">
      <input
        type="checkbox"
        className={BOX}
        aria-label={`Select ${label}`}
        title={reason}
        checked={sel.isSelected(id)}
        disabled={disabled || !!reason}
        onChange={(e) => sel.toggle(id, e.target.checked)}
      />
    </td>
  );
}

/** Highlight for a selected row. */
export const selectedRowClass = (on: boolean) => (on ? 'bg-cyan-500/5' : '');

/** Bar above a table while something is selected: count, optional summary, Clear, and the bulk actions. */
export function SelectionBar<T>({
  sel,
  summary,
  busy,
  children
}: {
  sel: Selection<T>;
  summary?: ReactNode;
  busy?: boolean;
  children: ReactNode;
}) {
  if (sel.selectedItems.length === 0) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-3 rounded-md border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
      <span className="text-slate-300">
        {sel.selectedItems.length} selected
        {summary && <span className="text-slate-500"> · {summary}</span>}
      </span>
      <div className="ml-auto flex flex-wrap gap-2">
        <button
          type="button"
          className="rounded-md px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 disabled:opacity-40"
          onClick={sel.clear}
          disabled={busy}
        >
          Clear
        </button>
        {children}
      </div>
    </div>
  );
}

/** "1 image" / "3 images". */
export const plural = (n: number, noun: string, many = `${noun}s`) => `${n} ${n === 1 ? noun : many}`;

/**
 * Runs `fn` for each item, one at a time: each request is audited on its own and one failure does not stop the
 * rest. Then shows one success and (if any failed) one error toast. Returns how many succeeded.
 */
export async function runBulk<T>(
  items: T[],
  fn: (item: T) => Promise<unknown>,
  opts: { label: (item: T) => string; done: (n: number) => string; failed: (n: number) => string }
): Promise<number> {
  const failures: string[] = [];
  for (const item of items) {
    try {
      await fn(item);
    } catch (err) {
      failures.push(`${opts.label(item)}: ${errorMessage(err)}`);
    }
  }
  const ok = items.length - failures.length;
  if (ok > 0) toast(opts.done(ok), 'success');
  if (failures.length) toast(`${opts.failed(failures.length)}: ${failures.join('; ')}`, 'error');
  return ok;
}

/** Confirm-dialog body listing what a bulk action will hit. */
export function BulkList({ intro, names }: { intro: ReactNode; names: string[] }) {
  return (
    <div className="space-y-2">
      <p>{intro}</p>
      <ul className="max-h-48 overflow-y-auto rounded bg-slate-950 px-3 py-2 font-mono text-xs text-slate-300">
        {names.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </div>
  );
}
