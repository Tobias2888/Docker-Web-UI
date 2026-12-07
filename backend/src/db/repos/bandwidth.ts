import { query, queryOne } from '../pool';

export type BandwidthScope = 'container' | 'stack';

/** A limit in kbit/s per direction; null means that direction is unlimited. */
export interface Rates {
  downKbit: number | null;
  upKbit: number | null;
}

interface Row {
  scope: BandwidthScope;
  name: string;
  down_kbit: number | null;
  up_kbit: number | null;
}

export interface BandwidthLimit extends Rates {
  scope: BandwidthScope;
  name: string;
}

const toLimit = (r: Row): BandwidthLimit => ({
  scope: r.scope,
  name: r.name,
  downKbit: r.down_kbit,
  upKbit: r.up_kbit
});

export async function getLimit(environmentId: number, scope: BandwidthScope, name: string): Promise<Rates | null> {
  const r = await queryOne<Row>(
    'SELECT scope, name, down_kbit, up_kbit FROM bandwidth_limits WHERE environment_id = $1 AND scope = $2 AND name = $3',
    [environmentId, scope, name]
  );
  return r ? { downKbit: r.down_kbit, upKbit: r.up_kbit } : null;
}

/** Saves the limit; with both directions unlimited the row is removed. */
export async function setLimit(
  environmentId: number,
  scope: BandwidthScope,
  name: string,
  rates: Rates,
  updatedBy: number | null
): Promise<void> {
  if (rates.downKbit === null && rates.upKbit === null) {
    await query('DELETE FROM bandwidth_limits WHERE environment_id = $1 AND scope = $2 AND name = $3', [
      environmentId,
      scope,
      name
    ]);
    return;
  }
  await query(
    `INSERT INTO bandwidth_limits (environment_id, scope, name, down_kbit, up_kbit, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (environment_id, scope, name)
     DO UPDATE SET down_kbit = EXCLUDED.down_kbit, up_kbit = EXCLUDED.up_kbit,
                   updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [environmentId, scope, name, rates.downKbit, rates.upKbit, updatedBy]
  );
}

export async function listForEnv(environmentId: number): Promise<BandwidthLimit[]> {
  const rows = await query<Row>(
    'SELECT scope, name, down_kbit, up_kbit FROM bandwidth_limits WHERE environment_id = $1',
    [environmentId]
  );
  return rows.map(toLimit);
}
