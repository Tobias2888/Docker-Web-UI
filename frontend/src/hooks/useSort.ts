import { useMemo, useState } from 'react';

export type SortDirection = 'asc' | 'desc' | 'none';

export interface SortConfig<K> {
  key: K | null;
  direction: SortDirection;
}

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/**
 * Client-side table sorting. Clicking the same column cycles asc → desc → none; for the columns in `descFirst`
 * (how much something uses) desc → asc → none.
 * Null/undefined values always sort last.
 */
export function useSort<T, K extends keyof T = keyof T>(
  items: T[],
  defaultSort?: SortConfig<K>,
  descFirst: readonly K[] = []
) {
  const [sort, setSort] = useState<SortConfig<K>>(defaultSort ?? { key: null, direction: 'none' });

  const sortedItems = useMemo(() => {
    const { key, direction } = sort;
    if (key === null || direction === 'none') return items;
    const sign = direction === 'asc' ? 1 : -1;
    return [...items].sort((a, b) => {
      const av = a[key];
      const bv = b[key];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      return sign * compareValues(av, bv);
    });
  }, [items, sort]);

  function handleSort(key: K) {
    setSort((current) => {
      const order: SortDirection[] = descFirst.includes(key) ? ['desc', 'asc', 'none'] : ['asc', 'desc', 'none'];
      const at = current.key === key ? order.indexOf(current.direction) : -1;
      return { key, direction: order[(at + 1) % order.length] };
    });
  }

  return { sortedItems, sort, handleSort };
}
