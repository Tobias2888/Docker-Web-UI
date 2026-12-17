/**
 * Docker Web UI's own database as a file, and back. Written and read through SQL alone, so it needs no pg_dump of
 * the right version, works with any Postgres, and can be restored from the UI. One JSON value per line:
 *
 *   {"format":1, …}                       what it is and which migrations its tables come from
 *   #{"table":"users","columns":["id",…]} a table, followed by its rows, as Postgres writes them
 *   {"id":1,…}
 *   #{"end":true,"rows":123}              without this line, the file is not complete
 *
 * A restore builds the tables as they were at the time of the backup, fills them, and then applies the migrations
 * that came later, all in one transaction: it works or nothing has happened.
 */
import { pipeline, Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';
import type { PoolClient } from 'pg';
import { appVersion } from '../version';
import { config } from '../config';
import { pool } from '../db/pool';
import { applyMigration, CREATE_MIGRATIONS_TABLE, migrationFiles, readMigration } from '../db/migrate';
import { hmacSign, timingSafeEqual } from '../lib/crypto';
import { AppError, errorMessage, unprocessable } from '../lib/errors';

const FORMAT = 1;
/** Left out: sign-ins, which must not come back to life, and the charts' history, most of the size for little use. */
const SKIPPED = ['schema_migrations', 'sessions', 'login_attempts', 'usage_series', 'usage_minutes', 'usage_hours'];
const FETCH_ROWS = 500;

export interface DumpHeader {
  format: number;
  app: 'docker-web-ui';
  version: string;
  createdAt: string;
  /** Tells whether APP_SECRET is the same, without giving it away. */
  secretCheck: string;
  migrations: string[];
}

const secretCheck = () => hmacSign(config.appSecret, 'docker-web-ui backup');
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function tablesOf(client: PoolClient): Promise<string[]> {
  // Only what Docker Web UI created: the database may be shared.
  const own = new Set(['schema_migrations']);
  for (const file of await migrationFiles())
    for (const m of (await readMigration(file)).matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)) own.add(m[1]);
  const { rows } = await client.query<{ name: string }>(
    'SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename'
  );
  return rows.map((r) => r.name).filter((n) => own.has(n));
}

async function columnsOf(client: PoolClient, table: string): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`,
    [table]
  );
  return rows.map((r) => r.name);
}

async function* dumpLines(): AsyncGenerator<string> {
  const client = await pool.connect();
  let failed = true;
  try {
    // One view of all tables, whatever is written meanwhile.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: migrations } = await client.query<{ name: string }>(
      'SELECT name FROM schema_migrations ORDER BY name'
    );
    const header: DumpHeader = {
      format: FORMAT,
      app: 'docker-web-ui',
      version: appVersion,
      createdAt: new Date().toISOString(),
      secretCheck: secretCheck(),
      migrations: migrations.map((m) => m.name)
    };
    yield `${JSON.stringify(header)}\n`;
    let count = 0;
    for (const table of (await tablesOf(client)).filter((t) => !SKIPPED.includes(t))) {
      yield `#${JSON.stringify({ table, columns: await columnsOf(client, table) })}\n`;
      await client.query(
        `DECLARE dump NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS line FROM ${ident(table)} t`
      );
      for (;;) {
        const { rows } = await client.query<{ line: string }>(`FETCH ${FETCH_ROWS} FROM dump`);
        if (!rows.length) break;
        count += rows.length;
        yield rows.map((r) => `${r.line}\n`).join('');
      }
      await client.query('CLOSE dump');
    }
    yield `#${JSON.stringify({ end: true, rows: count })}\n`;
    await client.query('COMMIT');
    failed = false;
  } finally {
    // Cut off in the middle: the connection is not used again.
    client.release(failed);
  }
}

export const dumpDatabase = (): Readable => Readable.from(dumpLines());

type Line = { header: DumpHeader } | { table: string; columns: string[] } | { row: string } | { end: number };

/** A stream's lines. Not with `readline`, which lets an error of the stream crash the app. */
async function* linesOf(input: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  let parts: string[] = [];
  for await (const chunk of input) {
    const lines = decoder.write(chunk).split('\n');
    parts.push(lines[0]);
    if (lines.length === 1) continue;
    yield parts.join('');
    yield* lines.slice(1, -1);
    parts = [lines[lines.length - 1]];
  }
  const rest = parts.join('') + decoder.end();
  if (rest) yield rest;
}

async function* readLines(file: Readable): AsyncGenerator<Line> {
  let first = true;
  let rows = 0;
  let ended = false;
  const input = pipeline(file, createGunzip(), () => {});
  try {
    for await (const line of linesOf(input)) {
      if (first) {
        first = false;
        yield { header: parseHeader(line) };
      } else if (line.startsWith('#')) {
        const meta = JSON.parse(line.slice(1)) as { table: string; columns: string[]; end?: boolean; rows?: number };
        if (meta.end) {
          ended = meta.rows === rows;
          yield { end: rows };
        } else yield { table: meta.table, columns: meta.columns };
      } else {
        rows++;
        yield { row: line };
      }
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unprocessable(`This is not a backup of Docker Web UI, or it is damaged (${errorMessage(err)})`);
  } finally {
    input.destroy();
    file.destroy();
  }
  if (first) throw unprocessable('This is not a backup of Docker Web UI');
  if (!ended) throw unprocessable('This backup is not complete');
}

function parseHeader(line: string): DumpHeader {
  let header: Partial<DumpHeader> | null = null;
  try {
    header = JSON.parse(line) as Partial<DumpHeader>;
  } catch {
    // reported below
  }
  if (header?.app !== 'docker-web-ui' || !Array.isArray(header.migrations))
    throw unprocessable('This is not a backup of Docker Web UI');
  if (header.format !== FORMAT) throw unprocessable('This backup is from a newer version of Docker Web UI');
  return header as DumpHeader;
}

/** Reads a backup to its end; throws if it is not a complete one. */
export async function checkDump(file: Readable): Promise<DumpHeader> {
  let header: DumpHeader | null = null;
  for await (const line of readLines(file)) if ('header' in line) header = line.header;
  return header!;
}

/** Tables in the order in which rows can be inserted: those others refer to first. */
async function insertOrder(client: PoolClient, tables: string[]): Promise<string[]> {
  const { rows } = await client.query<{ child: string; parent: string }>(
    `SELECT c.relname AS child, p.relname AS parent FROM pg_constraint k
     JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
     WHERE k.contype = 'f' AND c.relnamespace = current_schema()::regnamespace AND c.oid <> p.oid`
  );
  const ordered: string[] = [];
  const visit = (table: string, path: string[]) => {
    if (ordered.includes(table) || path.includes(table)) return;
    for (const r of rows) if (r.child === table) visit(r.parent, [...path, table]);
    ordered.push(table);
  };
  tables.forEach((t) => visit(t, []));
  return ordered;
}

/** Refuses a backup that this installation cannot read. `otherSecret`: take it anyway, without what is encrypted. */
export async function assertRestorable(header: DumpHeader, opts: { otherSecret?: boolean }): Promise<void> {
  if (!opts.otherSecret && !timingSafeEqual(header.secretCheck, secretCheck()))
    throw unprocessable(
      'This backup was made with another APP_SECRET. Set that one in the .env first: without it, saved passwords, ' +
        'keys and .env files in the backup cannot be read',
      'OTHER_SECRET'
    );
  const files = await migrationFiles();
  if (header.migrations.some((m) => !files.includes(m)))
    throw unprocessable(`This backup is from version ${header.version}: update Docker Web UI to it first`);
}

/**
 * Replaces everything in the database with a backup. `open` is called twice: the file is read once for each step.
 * The app must be restarted afterwards, it still has the old state in memory.
 */
export async function restoreDatabase(
  open: () => Promise<Readable> | Readable,
  opts: { otherSecret?: boolean } = {}
): Promise<DumpHeader> {
  const header = await checkDump(await open());
  await assertRestorable(header, opts);
  const files = await migrationFiles();

  const client = await pool.connect();
  let failed = true;
  try {
    await client.query('BEGIN');
    const old = await tablesOf(client);
    if (old.length) await client.query(`DROP TABLE ${old.map(ident).join(', ')} CASCADE`);
    await client.query(CREATE_MIGRATIONS_TABLE);
    for (const file of files.filter((f) => header.migrations.includes(f))) await applyMigration(client, file);
    // Migrations put in rows too, which the backup has as they became.
    const tables = await tablesOf(client);
    const filled = tables.filter((t) => t !== 'schema_migrations');
    await client.query(`TRUNCATE ${filled.map(ident).join(', ')} CASCADE`);

    await loadRows(client, await open(), await insertOrder(client, filled));
    for (const table of filled)
      for (const column of await columnsOf(client, table)) {
        const { rows } = await client.query<{ seq: string | null }>('SELECT pg_get_serial_sequence($1, $2) AS seq', [
          ident(table),
          column
        ]);
        if (rows[0].seq)
          await client.query(
            `SELECT setval($1, GREATEST((SELECT max(${ident(column)}) FROM ${ident(table)}), 1),
               EXISTS (SELECT 1 FROM ${ident(table)}))`,
            [rows[0].seq]
          );
      }
    for (const file of files.filter((f) => !header.migrations.includes(f))) await applyMigration(client, file);
    await client.query('COMMIT');
    failed = false;
    return header;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release(failed);
  }
}

/**
 * The file has the tables by name, but rows can only go in after those they refer to: rows first go into temporary
 * tables without any rules, and from there into the real ones in order.
 */
async function loadRows(client: PoolClient, file: Readable, order: string[]): Promise<void> {
  const columns = new Map<string, string>();
  let current: { table: string; known: boolean } | null = null;
  let batch: string[] = [];
  const flush = async () => {
    if (current?.known && batch.length)
      await client.query(
        `INSERT INTO ${ident(`load_${current.table}`)}
         SELECT ${columns.get(current.table)} FROM json_populate_recordset(null::${ident(current.table)}, $1::json)`,
        [`[${batch.join(',')}]`]
      );
    batch = [];
  };
  for await (const line of readLines(file)) {
    if ('row' in line) {
      batch.push(line.row);
      if (batch.length >= FETCH_ROWS) await flush();
      continue;
    }
    await flush();
    if (!('table' in line)) continue;
    const known = order.includes(line.table);
    current = { table: line.table, known };
    if (!known) continue;
    const list = line.columns.map(ident).join(', ');
    columns.set(line.table, list);
    await client.query(
      `CREATE TEMP TABLE ${ident(`load_${line.table}`)} ON COMMIT DROP AS
       SELECT ${list} FROM ${ident(line.table)} WITH NO DATA`
    );
  }
  for (const table of order.filter((t) => columns.has(t))) {
    const list = columns.get(table)!;
    await client.query(`INSERT INTO ${ident(table)} (${list}) SELECT ${list} FROM ${ident(`load_${table}`)}`);
  }
}
