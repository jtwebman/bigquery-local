/**
 * TIMESTAMP, DATETIME and TIME keep all six fraction digits (microseconds) on
 * every path a value takes in and out: tabledata.insertAll, query parameters,
 * DML, scripting variables, load jobs and extract jobs, and every endpoint
 * and `formatOptions` output that returns rows.
 *
 * Sources:
 * - https://cloud.google.com/bigquery/docs/reference/standard-sql/data-types#timestamp_type
 * - https://cloud.google.com/bigquery/docs/reference/rest/v2/tabledata/insertAll
 * - https://cloud.google.com/bigquery/docs/reference/rest/v2/DataFormatOptions
 */

import { strict as assert } from 'node:assert';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { after, before, describe, test } from 'node:test';

import { createServer } from '../../src/index.ts';
import type { Server } from '../../src/types.ts';

type Cell = { v: unknown };
type Row = { f: Cell[] };

const PROJECT = 'ts-precision';
const DATASET = 'ds';

const TS = '2026-01-02T03:04:05.123456Z';
const TS_MICROS = '1767323045123456';
const DT = '2026-01-02T03:04:05.123456';
const TM = '03:04:05.123456';

const FIELDS = [
  { name: 'k', type: 'STRING' },
  { name: 'ts', type: 'TIMESTAMP' },
  { name: 'dt', type: 'DATETIME' },
  { name: 'tm', type: 'TIME' },
];

const OBJECTS = new Map<string, Buffer>();

let server: Server;
let gcs: HttpServer;
let prevEmulatorHost: string | undefined;

before(async () => {
  gcs = createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const download = url.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/);
    const upload = url.pathname.match(/^\/upload\/storage\/v1\/b\/([^/]+)\/o$/);
    if (req.method === 'GET' && download !== null) {
      const key = `${download[1]}/${decodeURIComponent(download[2] as string)}`;
      const bytes = OBJECTS.get(key);
      if (bytes === undefined) {
        res.statusCode = 404;
        res.end();
        return;
      }
      if ((url.searchParams.get('alt') ?? 'json') === 'json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ name: download[2], size: String(bytes.length) }));
      } else {
        res.end(bytes);
      }
      return;
    }
    if (req.method === 'POST' && upload !== null) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        OBJECTS.set(`${upload[1]}/${url.searchParams.get('name')}`, Buffer.concat(chunks));
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => gcs.listen(0, '127.0.0.1', resolve));
  const addr = gcs.address();
  if (addr === null || typeof addr === 'string') throw new Error('GCS stub failed to listen');
  prevEmulatorHost = process.env['STORAGE_EMULATOR_HOST'];
  process.env['STORAGE_EMULATOR_HOST'] = `http://127.0.0.1:${addr.port}`;

  server = await createServer();
  await server.listen(0);
  await post(`/projects/${PROJECT}/datasets`, { datasetReference: { datasetId: DATASET } });
  await createTable('t');
  await insertAll('t', [{ k: 'a', ts: TS, dt: DT, tm: TM }]);
});

after(async () => {
  await server.close();
  if (prevEmulatorHost === undefined) delete process.env['STORAGE_EMULATOR_HOST'];
  else process.env['STORAGE_EMULATOR_HOST'] = prevEmulatorHost;
  await new Promise<void>((resolve) => gcs.close(() => resolve()));
});

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as Record<string, unknown>;
}

async function createTable(tableId: string): Promise<void> {
  await post(`/projects/${PROJECT}/datasets/${DATASET}/tables`, {
    tableReference: { tableId },
    schema: { fields: FIELDS },
  });
}

async function insertAll(tableId: string, rows: Record<string, unknown>[]): Promise<void> {
  const body = await post(`/projects/${PROJECT}/datasets/${DATASET}/tables/${tableId}/insertAll`, {
    rows: rows.map((json) => ({ json })),
  });
  assert.equal(body['insertErrors'], undefined, JSON.stringify(body['insertErrors']));
}

async function query(sql: string, extra: Record<string, unknown> = {}): Promise<unknown[][]> {
  const body = await post(`/projects/${PROJECT}/queries`, { query: sql, ...extra });
  return ((body['rows'] as Row[] | undefined) ?? []).map((row) => row.f.map((cell) => cell.v));
}

// ===========================================================================
// Reads: every endpoint, every TIMESTAMP output format
// ===========================================================================

const SELECT = `SELECT ts, dt, tm FROM \`${DATASET}.t\` WHERE k = 'a'`;

const endpoints: Record<string, (qs: string) => Promise<Response>> = {
  'jobs.query': (qs) => {
    const formatOptions = Object.fromEntries(
      [...new URLSearchParams(qs)].map(([k, v]) => [k.replace('formatOptions.', ''), v]),
    );
    return fetch(`${server.url}/projects/${PROJECT}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: SELECT, formatOptions }),
    });
  },
  'jobs.getQueryResults': async (qs) => {
    const first = await post(`/projects/${PROJECT}/queries`, { query: SELECT });
    const { jobId } = first['jobReference'] as { jobId: string };
    return fetch(`${server.url}/projects/${PROJECT}/queries/${jobId}?${qs}`);
  },
  'tabledata.list': (qs) =>
    fetch(
      `${server.url}/projects/${PROJECT}/datasets/${DATASET}/tables/t/data?${qs}&selectedFields=ts,dt,tm`,
    ),
};

const formats: Record<string, { qs: string; ts: string }> = {
  default: { qs: '', ts: TS_MICROS },
  INT64: { qs: 'formatOptions.timestampOutputFormat=INT64', ts: TS_MICROS },
  FLOAT64: { qs: 'formatOptions.timestampOutputFormat=FLOAT64', ts: '1767323045.123456' },
  ISO8601_STRING: {
    qs: 'formatOptions.timestampOutputFormat=ISO8601_STRING',
    ts: '2026-01-02T03:04:05.123456000000Z',
  },
  'useInt64Timestamp=true': { qs: 'formatOptions.useInt64Timestamp=true', ts: TS_MICROS },
  'useInt64Timestamp=false': {
    qs: 'formatOptions.useInt64Timestamp=false',
    ts: '1767323045.123456',
  },
};

for (const [endpoint, call] of Object.entries(endpoints)) {
  describe(`${endpoint} keeps microseconds`, () => {
    for (const [name, format] of Object.entries(formats)) {
      test(name, async () => {
        const res = await call(format.qs);
        assert.equal(res.status, 200);
        const body = (await res.json()) as { rows: Row[] };
        assert.equal(body.rows.length, 1);
        const cells = body.rows[0]?.f.map((cell) => cell.v);
        assert.deepEqual(cells, [format.ts, DT, TM]);
      });
    }
  });
}

// ===========================================================================
// insertAll: every accepted TIMESTAMP and DATETIME input form
// ===========================================================================

test('insertAll keeps microseconds for every TIMESTAMP input form', async () => {
  await createTable('ts_forms');
  const forms: Record<string, unknown> = {
    iso_z: TS,
    space_utc: '2026-01-02 03:04:05.123456 UTC',
    offset: '2026-01-02T05:04:05.123456+02:00',
    epoch_seconds_number: 1767323045.123456,
    epoch_seconds_string: '1767323045.123456',
  };
  await insertAll(
    'ts_forms',
    Object.entries(forms).map(([k, ts]) => ({ k, ts })),
  );
  await insertAll('ts_forms', [{ k: 'before_epoch', ts: '1969-12-31T23:59:59.999999Z' }]);
  const rows = await query(`SELECT k, ts FROM \`${DATASET}.ts_forms\` ORDER BY k`);
  assert.deepEqual(rows, [
    ['before_epoch', '-1'],
    ['epoch_seconds_number', TS_MICROS],
    ['epoch_seconds_string', TS_MICROS],
    ['iso_z', TS_MICROS],
    ['offset', TS_MICROS],
    ['space_utc', TS_MICROS],
  ]);
});

test('insertAll takes epoch seconds written with an exponent', async () => {
  await createTable('ts_exponent');
  await insertAll('ts_exponent', [
    // A JS number this small prints as `1e-7`: a tenth of a microsecond.
    { k: 'number_tiny', ts: 1e-7 },
    { k: 'string_mantissa', ts: '1.767323045123456e9' },
    { k: 'string_negative_exponent', ts: '1767323045123456E-6' },
    { k: 'string_short', ts: '1.7e9' },
  ]);
  const rows = await query(`SELECT k, ts FROM \`${DATASET}.ts_exponent\` ORDER BY k`);
  assert.deepEqual(rows, [
    ['number_tiny', '0'],
    ['string_mantissa', TS_MICROS],
    ['string_negative_exponent', TS_MICROS],
    ['string_short', '1700000000000000'],
  ]);
});

test('insertAll keeps microseconds for DATETIME with a T or a space', async () => {
  await createTable('dt_forms');
  await insertAll('dt_forms', [
    { k: 'space', dt: '2026-01-02 03:04:05.123456' },
    { k: 't', dt: DT },
  ]);
  const rows = await query(`SELECT k, dt FROM \`${DATASET}.dt_forms\` ORDER BY k`);
  assert.deepEqual(rows, [
    ['space', DT],
    ['t', DT],
  ]);
});

// ===========================================================================
// Query parameters, DML and scripting
// ===========================================================================

test('query parameters keep microseconds in and out', async () => {
  const rows = await query(
    `SELECT @ts AS ts, @dt AS dt, @tm AS tm, (SELECT COUNT(*) FROM \`${DATASET}.t\` WHERE ts = @ts) AS n`,
    {
      useLegacySql: false,
      queryParameters: [
        { name: 'ts', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: TS } },
        { name: 'dt', parameterType: { type: 'DATETIME' }, parameterValue: { value: DT } },
        { name: 'tm', parameterType: { type: 'TIME' }, parameterValue: { value: TM } },
      ],
    },
  );
  assert.deepEqual(rows, [[TS_MICROS, DT, TM, '1']]);
});

test('DML INSERT and UPDATE keep microseconds', async () => {
  await createTable('dml');
  await query(
    `INSERT INTO \`${DATASET}.dml\` (k, ts, dt, tm)
     VALUES ('a', TIMESTAMP '2026-01-02 03:04:05.123456 UTC', DATETIME '${DT}', TIME '${TM}')`,
  );
  assert.deepEqual(await query(`SELECT ts, dt, tm FROM \`${DATASET}.dml\``), [[TS_MICROS, DT, TM]]);

  await query(`UPDATE \`${DATASET}.dml\` SET ts = @ts WHERE k = 'a'`, {
    queryParameters: [
      {
        name: 'ts',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: '2026-01-02T03:04:05.654321Z' },
      },
    ],
  });
  assert.deepEqual(await query(`SELECT ts FROM \`${DATASET}.dml\``), [['1767323045654321']]);
});

test('scripting variables keep microseconds', async () => {
  const rows = await query(
    `DECLARE saved_ts TIMESTAMP;
     DECLARE saved_dt DATETIME;
     DECLARE saved_tm TIME;
     SET saved_ts = (SELECT ts FROM \`${DATASET}.t\` WHERE k = 'a');
     SET saved_dt = (SELECT dt FROM \`${DATASET}.t\` WHERE k = 'a');
     SET saved_tm = (SELECT tm FROM \`${DATASET}.t\` WHERE k = 'a');
     SELECT saved_ts, saved_dt, saved_tm;`,
  );
  assert.deepEqual(rows, [[TS_MICROS, DT, TM]]);
});

// ===========================================================================
// Load and extract jobs
// ===========================================================================

async function runJob(configuration: Record<string, unknown>): Promise<void> {
  const body = await post(`/projects/${PROJECT}/jobs`, { configuration });
  const status = body['status'] as { state: string; errorResult?: unknown };
  assert.equal(status.state, 'DONE');
  assert.equal(status.errorResult, undefined, JSON.stringify(status.errorResult));
}

for (const [sourceFormat, contents] of Object.entries({
  NEWLINE_DELIMITED_JSON: `${JSON.stringify({ k: 'a', ts: TS, dt: DT, tm: TM })}\n`,
  CSV: `k,ts,dt,tm\na,${TS},${DT},${TM}\n`,
})) {
  test(`a ${sourceFormat} load job keeps microseconds`, async () => {
    const tableId = `load_${sourceFormat.toLowerCase()}`;
    OBJECTS.set(`bq-load/${tableId}`, Buffer.from(contents));
    await runJob({
      load: {
        sourceUris: [`gs://bq-load/${tableId}`],
        sourceFormat,
        skipLeadingRows: sourceFormat === 'CSV' ? 1 : undefined,
        schema: { fields: FIELDS },
        destinationTable: { projectId: PROJECT, datasetId: DATASET, tableId },
      },
    });
    assert.deepEqual(await query(`SELECT ts, dt, tm FROM \`${DATASET}.${tableId}\``), [
      [TS_MICROS, DT, TM],
    ]);
  });
}

for (const [sourceFormat, contents] of Object.entries({
  NEWLINE_DELIMITED_JSON: '{"k":"a","ts":1.767323045123456e9}\n{"k":"b","ts":"1.7e9"}\n',
  CSV: 'k,ts\na,1.767323045123456e9\nb,1.7e9\n',
})) {
  test(`a ${sourceFormat} load job takes epoch seconds written with an exponent`, async () => {
    const tableId = `load_exponent_${sourceFormat.toLowerCase()}`;
    OBJECTS.set(`bq-load/${tableId}`, Buffer.from(contents));
    await runJob({
      load: {
        sourceUris: [`gs://bq-load/${tableId}`],
        sourceFormat,
        skipLeadingRows: sourceFormat === 'CSV' ? 1 : undefined,
        schema: { fields: FIELDS.slice(0, 2) },
        destinationTable: { projectId: PROJECT, datasetId: DATASET, tableId },
      },
    });
    assert.deepEqual(await query(`SELECT k, ts FROM \`${DATASET}.${tableId}\` ORDER BY k`), [
      ['a', TS_MICROS],
      ['b', '1700000000000000'],
    ]);
  });
}

for (const [destinationFormat, expected] of Object.entries({
  NEWLINE_DELIMITED_JSON: `${JSON.stringify({ k: 'a', ts: TS, dt: DT, tm: TM })}\n`,
  CSV: `k,ts,dt,tm\na,${TS},${DT},${TM}\n`,
})) {
  test(`a ${destinationFormat} extract job keeps microseconds`, async () => {
    const name = `t.${destinationFormat.toLowerCase()}`;
    await runJob({
      extract: {
        sourceTable: { projectId: PROJECT, datasetId: DATASET, tableId: 't' },
        destinationUris: [`gs://bq-extract/${name}`],
        destinationFormat,
      },
    });
    assert.equal(OBJECTS.get(`bq-extract/${name}`)?.toString('utf-8'), expected);
  });
}

test('an extract job writes DATE as YYYY-MM-DD', async () => {
  await post(`/projects/${PROJECT}/datasets/${DATASET}/tables`, {
    tableReference: { tableId: 'dates' },
    schema: { fields: [{ name: 'd', type: 'DATE' }] },
  });
  await insertAll('dates', [{ d: '2026-01-02' }]);
  await runJob({
    extract: {
      sourceTable: { projectId: PROJECT, datasetId: DATASET, tableId: 'dates' },
      destinationUris: ['gs://bq-extract/dates.json'],
      destinationFormat: 'NEWLINE_DELIMITED_JSON',
    },
  });
  assert.equal(OBJECTS.get('bq-extract/dates.json')?.toString('utf-8'), '{"d":"2026-01-02"}\n');
});
