/**
 * Database files move between releases in both directions: 1.x creates files
 * in the same DuckDB storage format 0.7.x writes, and opens what 0.7.x wrote.
 * 0.7.3 is installed from npm as `bigquery-local-0.7.3`.
 */

import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import { DuckDBInstance } from '@duckdb/node-api';

import { createServer } from '../../src/index.ts';
import { createDb } from '../../src/storage/db.ts';

const V073_ENTRY = pathToFileURL(
  fileURLToPath(new URL('../../node_modules/bigquery-local-0.7.3/dist/index.js', import.meta.url)),
).href;
// Written by 0.7.3 from POPULATE below, then gzipped.
const FIXTURE_073 = fileURLToPath(new URL('./fixtures/db-0.7.3.duckdb.gz', import.meta.url));
// DuckDB's number for the v1.0.0 storage format, which DuckDB 1.0 to 1.5 write.
const V1_0_0_FORMAT = 64n;

const dir = await mkdtemp(join(tmpdir(), 'bigquery-local-file-versions-'));
after(() => rm(dir, { recursive: true, force: true }));

const POPULATE = [
  'CREATE SCHEMA ds',
  `CREATE TABLE \`ds.t\` AS
     SELECT 1 AS id, 'one' AS name, TIMESTAMP '2026-01-15 03:30:00.123456+00' AS ts,
       ST_GEOGPOINT(1, 2) AS g
     UNION ALL SELECT 2, 'two', TIMESTAMP '2026-01-16 00:00:00+00', ST_GEOGPOINT(3, 4)`,
  'CREATE VIEW `ds.v` AS SELECT id, UPPER(name) AS loud FROM `ds.t` WHERE id > 1',
];
const READ_TABLE = 'SELECT id, name, CAST(ts AS STRING), ST_ASTEXT(g) FROM `ds.t` ORDER BY id';
const READ_VIEW = 'SELECT id, loud FROM `ds.v`';
const TABLE_ROWS = [
  ['1', 'one', '2026-01-15 03:30:00.123456+00', 'POINT(1 2)'],
  ['2', 'two', '2026-01-16 00:00:00+00', 'POINT(3 4)'],
];
const VIEW_ROWS = [['2', 'TWO']];

interface QueryResponse {
  readonly rows?: Array<{ f: Array<{ v: unknown }> }>;
  readonly error?: unknown;
}

function cells(response: QueryResponse): unknown[][] {
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return (response.rows ?? []).map((row) => row.f.map((cell) => cell.v));
}

async function runOnCurrent(database: string, queries: string[]): Promise<QueryResponse[]> {
  const server = await createServer({ database });
  await server.listen(0);
  try {
    const out: QueryResponse[] = [];
    for (const query of queries) {
      const res = await fetch(`${server.url}/projects/p/queries`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query }),
      });
      out.push((await res.json()) as QueryResponse);
    }
    return out;
  } finally {
    await server.close();
  }
}

// 0.7.3 runs in its own process, so its DuckDB 1.5 binding never loads next
// to ours.
async function runOn073(database: string, queries: string[]): Promise<QueryResponse[]> {
  const script = `
    import { createServer } from ${JSON.stringify(V073_ENTRY)};
    const [database, queries] = process.argv.slice(-2);
    const server = await createServer({ database });
    await server.listen(0);
    const out = [];
    for (const query of JSON.parse(queries)) {
      const res = await fetch(server.url + '/projects/p/queries', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query }),
      });
      out.push(await res.json());
    }
    await server.close();
    process.stdout.write(JSON.stringify(out));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', script, database, JSON.stringify(queries)],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as QueryResponse[];
}

// The storage format number sits after the 8-byte checksum and the "DUCK"
// magic in the file header.
async function storageFormat(path: string): Promise<bigint> {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(20);
    await file.read(header, 0, 20, 0);
    assert.equal(header.toString('latin1', 8, 12), 'DUCK');
    return header.readBigUInt64LE(12);
  } finally {
    await file.close();
  }
}

test('a new file uses the v1.0.0 storage format', async () => {
  const path = join(dir, 'new.duckdb');
  const db = await createDb({ path });
  await db.exec('CREATE TABLE t AS SELECT 1 AS a');
  await db.close();
  assert.equal(await storageFormat(path), V1_0_0_FORMAT);
});

test('a file this release creates opens in 0.7.3 with its tables and views', async () => {
  const path = join(dir, 'current.duckdb');
  for (const response of await runOnCurrent(path, POPULATE)) cells(response);
  const [table, view] = await runOn073(path, [READ_TABLE, READ_VIEW]);
  assert.deepEqual(cells(table as QueryResponse), TABLE_ROWS);
  assert.deepEqual(cells(view as QueryResponse), VIEW_ROWS);
});

test('a file 0.7.3 wrote opens with its tables and views', async () => {
  const path = join(dir, 'from-073.duckdb');
  await writeFile(path, gunzipSync(await readFile(FIXTURE_073)));
  const [table, view] = await runOnCurrent(path, [READ_TABLE, READ_VIEW]);
  assert.deepEqual(cells(table as QueryResponse), TABLE_ROWS);
  assert.deepEqual(cells(view as QueryResponse), VIEW_ROWS);
  assert.equal(await storageFormat(path), V1_0_0_FORMAT);
});

test('a file in a newer storage format keeps it', async () => {
  const path = join(dir, 'v2.duckdb');
  const instance = await DuckDBInstance.create(path, { storage_compatibility_version: 'v2.0.0' });
  instance.closeSync();
  const before = await storageFormat(path);
  assert.notEqual(before, V1_0_0_FORMAT);
  const db = await createDb({ path });
  await db.exec('CREATE TABLE t AS SELECT 1 AS a');
  await db.close();
  assert.equal(await storageFormat(path), before);
});
