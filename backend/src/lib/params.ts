import { z } from 'zod';

/** `:id` route param as a positive integer. */
export const idParam = z.object({ id: z.coerce.number().int().positive() });

/** `:name` route param. */
export const nameParam = z.object({ name: z.string().min(1).max(200) });

/** Reads `?limit=` and clamps it to `[10, max]`, falling back to `def`. */
export function parseLimit(query: unknown, def: number, max: number): number {
  const raw = (query as Record<string, unknown> | undefined)?.limit;
  return Math.min(Math.max(Number(raw) || def, 10), max);
}
