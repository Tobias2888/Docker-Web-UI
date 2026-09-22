import { useMemo, useState, type FormEvent } from 'react';

export type SortDirection = 'asc' | 'desc' | 'none';

export interface SortConfig<T> {
  key: keyof T | string;
  direction: SortDirection;
}

export function useSort<T extends Record<string, any>>(
  items: T[],
  defaultSort?: SortConfig<T>
) {
  const [sortConfig, setSortConfig] = useState<SortConfig<T>>(defaultSort ?? { key: '', direction: 'none' });

  const sortedItems = useMemo(() => {
    if (!sortConfig.key || sortConfig.direction === 'none') return items;

    return [...items].sort((a, b) => {
      const aVal = a[sortConfig.key];
      const bVal = b[sortConfig.key];

      if (aVal === null || aVal === undefined) return 1;
      if (bVal === null || bVal === undefined) return -1;

      let comparison = 0;
      if (typeof aVal === 'string' && typeof bVal === 'string') {
        comparison = aVal.localeCompare(bVal, undefined, { numeric: true });
      } else if (typeof aVal === 'number' && typeof bVal === 'number') {
        comparison = aVal - bVal;
      } else if (aVal && bVal && typeof aVal === 'object' && typeof bVal === 'object' && 'getTime' in aVal && 'getTime' in bVal) {
        comparison = (aVal as any).getTime() - (bVal as any).getTime();
      } else {
        comparison = String(aVal).localeCompare(String(bVal), undefined, { numeric: true });
      }

      return sortConfig.direction === 'asc' ? comparison : -comparison;
    });
  }, [items, sortConfig]);

  function handleSort(key: keyof T | string) {
    setSortConfig((current) => {
      if (current.key === key) {
        if (current.direction === 'asc') return { key, direction: 'desc' };
        if (current.direction === 'desc') return { key, direction: 'none' };
      }
      return { key, direction: 'asc' };
    });
  }

  function getSortIndicator(key: keyof T | string) {
    if (sortConfig.key !== key) return '⇅';
    return sortConfig.direction === 'asc' ? '↑' : sortConfig.direction === 'desc' ? '↓' : '⇅';
  }

  return { sortedItems, sortConfig, handleSort, getSortIndicator };
}