/**
 * `formatOptions.timestampOutputFormat` / `formatOptions.useInt64Timestamp`
 * on every endpoint that returns rows: `jobs.query`, `jobs.getQueryResults`
 * and `tabledata.list`.
 *
 * @google-cloud/bigquery 9.6+ asks `jobs.query` and `tabledata.list` for
 * ISO8601_STRING timestamps and parses the reply as ISO. Before 9.6 the client
 * asks for `useInt64Timestamp=true`. Both versions run through the same reads
 * and must see the same values.
 *
 * Sources:
 * - https://cloud.google.com/bigquery/docs/reference/rest/v2/DataFormatOptions
 * - https://bigquery.googleapis.com/discovery/v1/apis/bigquery/v2/rest
 */

import { strict as assert } from 'node:assert';
import { after, before, describe, test } from 'node:test';

import { BigQuery as BigQuery95 } from 'google-cloud-bigquery-9.5.0';
import { BigQuery as BigQuery97 } from '@google-cloud/bigquery';

import { emulatorGoogleAuth } from '../../src/client.ts';
import { createDatasetRoutes } from '../../src/routes/datasets.ts';
import { createJobsRoutes } from '../../src/routes/jobs.ts';
import { createQueriesRoutes } from '../../src/routes/queries.ts';
import { createTabledataRoutes } from '../../src/routes/tabledata.ts';
import { createTableRoutes } from '../../src/routes/tables.ts';
import { createDb } from '../../src/storage/db.ts';
import type { Db } from '../../src/storage/db.ts';
import { ensureMetaSchema } from '../../src/storage/meta.ts';
import { createRouterServer as createServer } from '../../src/server.ts';
import type { Server } from '../../src/types.ts';

type Cell = { v: unknown };
type Row = { f: Cell[] };

let db: Db;
let server: Server;
const PROJECT = 'ts-format';
const DATASET = 'ds';
const TABLE = 'events';
const SELECT = `SELECT ts, tss, rec FROM \`${DATASET}.${TABLE}\` ORDER BY ts DESC`;

before(async () => {
  db = await createDb();
  await ensureMetaSchema(db);
  server = createServer({
    routes: [
      ...createDatasetRoutes(db),
      ...createTableRoutes(db),
      ...createTabledataRoutes(db),
      ...createQueriesRoutes(db),
      ...createJobsRoutes(db),
    ],
  });
  await server.listen(0);
  await post(`/projects/${PROJECT}/datasets`, { datasetReference: { datasetId: DATASET } });
  await post(`/projects/${PROJECT}/datasets/${DATASET}/tables`, {
    tableReference: { tableId: TABLE },
    schema: {
      fields: [
        { name: 'ts', type: 'TIMESTAMP' },
        { name: 'tss', type: 'TIMESTAMP', mode: 'REPEATED' },
        { name: 'rec', type: 'RECORD', fields: [{ name: 'at', type: 'TIMESTAMP' }] },
      ],
    },
  });
  await post(`/projects/${PROJECT}/datasets/${DATASET}/tables/${TABLE}/insertAll`, {
    rows: [
      {
        json: {
          ts: '2026-05-01T10:00:00.123456Z',
          tss: ['2026-05-01T10:00:00.000001Z', null],
          rec: { at: '2026-05-01T10:00:00.654321Z' },
        },
      },
      { json: { ts: '1969-12-31T23:59:58.500001Z', tss: [], rec: { at: null } } },
    ],
  });
});
after(async () => {
  await server.close();
  await db.close();
});

async function post(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

// ===========================================================================
// Raw HTTP: the literal cells each endpoint sends for each option
// ===========================================================================

type FormatOptions = { timestampOutputFormat?: string; useInt64Timestamp?: boolean | string };

function queryString(opts: FormatOptions): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts)) qs.set(`formatOptions.${k}`, String(v));
  return qs.toString();
}

test('jobs.query treats JSON null formatOptions as unset', async () => {
  for (const formatOptions of [null, { timestampOutputFormat: null, useInt64Timestamp: null }]) {
    const body = (await post(`/projects/${PROJECT}/queries`, { query: SELECT, formatOptions })) as {
      rows: Row[];
    };
    assert.deepEqual(timestampCells(body.rows), INT64);
  }
});

const endpoints: Record<string, (opts: FormatOptions) => Promise<Response>> = {
  'jobs.query': (opts) =>
    fetch(`${server.url}/projects/${PROJECT}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: SELECT, formatOptions: opts }),
    }),
  'jobs.getQueryResults': async (opts) => {
    const first = (await post(`/projects/${PROJECT}/queries`, { query: SELECT })) as {
      jobReference: { jobId: string };
    };
    return fetch(
      `${server.url}/projects/${PROJECT}/queries/${first.jobReference.jobId}?${queryString(opts)}`,
    );
  },
  // Insert order matches the ORDER BY above.
  'tabledata.list': (opts) =>
    fetch(
      `${server.url}/projects/${PROJECT}/datasets/${DATASET}/tables/${TABLE}/data?${queryString(opts)}`,
    ),
};

/** [ts, tss[0], tss[1], rec.at] of row 0, then ts and rec.at of row 1. */
function timestampCells(rows: Row[]): unknown[] {
  const [first, second] = rows;
  assert.ok(first !== undefined && second !== undefined, 'expected two rows');
  const tss = first.f[1]?.v as Cell[];
  const rec = (row: Row) => (row.f[2]?.v as Row | undefined)?.f[0]?.v;
  return [first.f[0]?.v, tss[0]?.v, tss[1]?.v, rec(first), second.f[0]?.v, rec(second)];
}

const INT64 = ['1777629600123456', '1777629600000001', null, '1777629600654321', '-1499999', null];
const FLOAT64 = [
  '1777629600.123456',
  '1777629600.000001',
  null,
  '1777629600.654321',
  '-1.499999',
  null,
];
const ISO = [
  '2026-05-01T10:00:00.123456000000Z',
  '2026-05-01T10:00:00.000001000000Z',
  null,
  '2026-05-01T10:00:00.654321000000Z',
  '1969-12-31T23:59:58.500001000000Z',
  null,
];

const cases: ReadonlyArray<{ name: string; opts: FormatOptions; expected: unknown[] }> = [
  { name: 'no formatOptions keeps int64 micros', opts: {}, expected: INT64 },
  { name: 'useInt64Timestamp=true', opts: { useInt64Timestamp: true }, expected: INT64 },
  { name: 'useInt64Timestamp=false', opts: { useInt64Timestamp: false }, expected: FLOAT64 },
  {
    name: 'useInt64Timestamp=True, as the Python client spells it',
    opts: { useInt64Timestamp: 'True' },
    expected: INT64,
  },
  { name: 'useInt64Timestamp=False', opts: { useInt64Timestamp: 'False' }, expected: FLOAT64 },
  { name: 'INT64', opts: { timestampOutputFormat: 'INT64' }, expected: INT64 },
  { name: 'FLOAT64', opts: { timestampOutputFormat: 'FLOAT64' }, expected: FLOAT64 },
  { name: 'ISO8601_STRING', opts: { timestampOutputFormat: 'ISO8601_STRING' }, expected: ISO },
  {
    name: 'ISO8601_STRING wins over useInt64Timestamp=true',
    opts: { timestampOutputFormat: 'ISO8601_STRING', useInt64Timestamp: true },
    expected: ISO,
  },
  {
    name: 'TIMESTAMP_OUTPUT_FORMAT_UNSPECIFIED falls back to useInt64Timestamp',
    opts: {
      timestampOutputFormat: 'TIMESTAMP_OUTPUT_FORMAT_UNSPECIFIED',
      useInt64Timestamp: false,
    },
    expected: FLOAT64,
  },
];

for (const [endpoint, call] of Object.entries(endpoints)) {
  describe(`${endpoint} wire`, () => {
    for (const c of cases) {
      test(c.name, async () => {
        const res = await call(c.opts);
        assert.equal(res.status, 200);
        const body = (await res.json()) as { rows: Row[] };
        assert.deepEqual(timestampCells(body.rows), c.expected);
      });
    }

    const invalid: Record<string, FormatOptions> = {
      timestampOutputFormat: { timestampOutputFormat: 'NANOS' },
      useInt64Timestamp: { useInt64Timestamp: 'maybe' },
    };
    for (const [option, opts] of Object.entries(invalid)) {
      test(`an unknown ${option} is a 400`, async () => {
        const res = await call(opts);
        assert.equal(res.status, 400);
        const body = (await res.json()) as {
          error: { errors: Array<{ reason: string; location: string }> };
        };
        assert.equal(body.error.errors[0]?.reason, 'invalid');
        assert.equal(body.error.errors[0]?.location, `formatOptions.${option}`);
      });
    }
  });
}

// ===========================================================================
// @google-cloud/bigquery: 9.5.0 (int64 micros) and 9.7.2 (ISO8601_STRING)
// ===========================================================================

type Ts = { value: string } | null;
type ClientRow = { ts: Ts; tss: Ts[]; rec: { at: Ts } };

// The clients read micros into a PreciseDate, whose ISO form has 9 digits.
const EXPECTED_CLIENT_ROWS = [
  {
    ts: '2026-05-01T10:00:00.123456000Z',
    tss: ['2026-05-01T10:00:00.000001000Z', null],
    at: '2026-05-01T10:00:00.654321000Z',
  },
  { ts: '1969-12-31T23:59:58.500001000Z', tss: [], at: null },
];

function clientValues(rows: ClientRow[]): unknown[] {
  return rows.map((r) => ({
    ts: r.ts?.value ?? null,
    tss: r.tss.map((t) => t?.value ?? null),
    at: r.rec.at?.value ?? null,
  }));
}

type Rows = Promise<[unknown[], ...unknown[]]>;
interface Client {
  query(query: string): Rows;
  createQueryJob(options: { query: string }): Promise<[{ getQueryResults(): Rows }, ...unknown[]]>;
  dataset(id: string): { table(id: string): { getRows(): Rows } };
}

// Each client nests its own google-auth-library, so the emulator stub is cast
// to whichever AnyAuthClient that copy declares.
const clientOptions = () => ({
  projectId: PROJECT,
  apiEndpoint: server.url,
  authClient: emulatorGoogleAuth() as never,
});
const clients: Record<string, () => Client> = {
  '9.5.0': () => new BigQuery95(clientOptions()),
  '9.7.2': () => new BigQuery97(clientOptions()),
};

for (const [version, bq] of Object.entries(clients)) {
  describe(`@google-cloud/bigquery ${version}`, () => {
    test('query() reads TIMESTAMP values (jobs.query)', async () => {
      const [rows] = await bq().query(SELECT);
      assert.deepEqual(clientValues(rows as ClientRow[]), EXPECTED_CLIENT_ROWS);
    });

    test('job.getQueryResults() reads TIMESTAMP values', async () => {
      const [job] = await bq().createQueryJob({ query: SELECT });
      const [rows] = await job.getQueryResults();
      assert.deepEqual(clientValues(rows as ClientRow[]), EXPECTED_CLIENT_ROWS);
    });

    test('table.getRows() reads TIMESTAMP values (tabledata.list)', async () => {
      const [rows] = await bq().dataset(DATASET).table(TABLE).getRows();
      assert.deepEqual(clientValues(rows as ClientRow[]), EXPECTED_CLIENT_ROWS);
    });
  });
}
