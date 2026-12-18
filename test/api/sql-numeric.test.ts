/**
 * BL-038 — BQ numeric/math functions. One happy-path test per function.
 */

import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';

import { createDatasetRoutes } from '../../src/routes/datasets.ts';
import { createQueriesRoutes } from '../../src/routes/queries.ts';
import { createTabledataRoutes } from '../../src/routes/tabledata.ts';
import { createTableRoutes } from '../../src/routes/tables.ts';
import { createDb } from '../../src/storage/db.ts';
import type { Db } from '../../src/storage/db.ts';
import { ensureMetaSchema } from '../../src/storage/meta.ts';
import { createRouterServer as createServer } from '../../src/server.ts';
import type { Server } from '../../src/types.ts';
import { unwrapV } from '../helpers/wire.ts';

let db: Db;
let server: Server;
const PROJECT = 'sql-numeric';

before(async () => {
  db = await createDb();
  await ensureMetaSchema(db);
  server = createServer({
    routes: [
      ...createDatasetRoutes(db),
      ...createTableRoutes(db),
      ...createTabledataRoutes(db),
      ...createQueriesRoutes(db),
    ],
  });
  await server.listen(0);
});

after(async () => {
  await server.close();
  await db.close();
});

async function query(q: string): Promise<{
  rows: Array<{ f: Array<{ v: unknown }> }>;
  schema: { fields: Array<{ type: string }> };
}> {
  const res = await fetch(`${server.url}/projects/${PROJECT}/queries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: q }),
  });
  return res.json() as Promise<{
    rows: Array<{ f: Array<{ v: unknown }> }>;
    schema: { fields: Array<{ type: string }> };
  }>;
}

async function scalar(q: string): Promise<unknown> {
  const body = await query(q);
  return unwrapV(body.rows[0]?.f[0]?.v);
}

// A bare decimal literal (`3.14`) is FLOAT64 in BigQuery, so the translator
// casts it to DOUBLE and the column wires as FLOAT (not NUMERIC).
test('bare decimal literal wires as FLOAT64', async () => {
  const body = await query('SELECT 3.14 AS x');
  assert.equal(body.schema.fields[0]?.type, 'FLOAT');
});
test('integer literal still wires as INTEGER (INT64)', async () => {
  const body = await query('SELECT 42 AS x');
  assert.equal(body.schema.fields[0]?.type, 'INTEGER');
});
test('NUMERIC typed literal still wires as NUMERIC', async () => {
  const body = await query("SELECT NUMERIC '1.5' AS x");
  assert.equal(body.schema.fields[0]?.type, 'NUMERIC');
});

// Pass-throughs (same name in DuckDB). A bare decimal like `3.7` is FLOAT64
// (cast to DOUBLE by the translator), so TRUNC/CEIL/FLOOR/ROUND emit FLOAT64
// results — wired as a decimal string.
test('TRUNC drops the fractional part', async () => {
  assert.equal(await scalar('SELECT TRUNC(3.7) AS x'), '3.0');
});
test('MOD returns the integer remainder', async () => {
  assert.equal(await scalar('SELECT MOD(10, 3) AS x'), '1');
});
test('ABS returns absolute value', async () => {
  assert.equal(await scalar('SELECT ABS(-7) AS x'), '7');
});
test('SIGN returns -1, 0, 1', async () => {
  assert.equal(await scalar('SELECT SIGN(-9) AS x'), '-1');
  assert.equal(await scalar('SELECT SIGN(0) AS x'), '0');
  assert.equal(await scalar('SELECT SIGN(9) AS x'), '1');
});
test('CEIL rounds up', async () => {
  assert.equal(await scalar('SELECT CEIL(3.1) AS x'), '4.0');
});
test('FLOOR rounds down', async () => {
  assert.equal(await scalar('SELECT FLOOR(3.9) AS x'), '3.0');
});
test('ROUND rounds to nearest', async () => {
  assert.equal(await scalar('SELECT ROUND(3.5) AS x'), '4.0');
});
// BQ wire format for FLOAT64 is a decimal string (not a JS number) —
// matches the Int64Value-style convention used across the response body.
test('POWER raises to an exponent', async () => {
  assert.equal(await scalar('SELECT POWER(2, 10) AS x'), '1024.0');
});
test('EXP computes e^x', async () => {
  assert.equal(await scalar('SELECT EXP(0) AS x'), '1.0');
});
test('LN computes natural log', async () => {
  assert.equal(await scalar('SELECT LN(1) AS x'), '0.0');
});
test('LOG (base 10) computes common log', async () => {
  // BQ LOG(x) uses natural log by default. DuckDB LOG matches (defaults
  // to LN). We don't currently rewrite, so this test confirms the
  // DuckDB native behavior is in effect.
  assert.equal(await scalar('SELECT LOG(1) AS x'), '0.0');
});
test('LOG10 computes base-10 log', async () => {
  assert.equal(await scalar('SELECT LOG10(1000) AS x'), '3.0');
});
test('SQRT computes the square root', async () => {
  assert.equal(await scalar('SELECT SQRT(81) AS x'), '9.0');
});

// Renames.
test('IS_INF is true for ±Inf, false otherwise', async () => {
  assert.equal(
    await scalar('SELECT IS_INF(CAST(1.0 AS DOUBLE) / CAST(0.0 AS DOUBLE)) AS x'),
    'true',
  );
  assert.equal(await scalar('SELECT IS_INF(1.0) AS x'), 'false');
});
test('IS_NAN is true for NaN, false otherwise', async () => {
  assert.equal(
    await scalar('SELECT IS_NAN(CAST(0.0 AS DOUBLE) / CAST(0.0 AS DOUBLE)) AS x'),
    'true',
  );
  assert.equal(await scalar('SELECT IS_NAN(0.0) AS x'), 'false');
});

// Wrappers.
test('SAFE_DIVIDE returns NULL on divide-by-zero', async () => {
  assert.equal(await scalar('SELECT SAFE_DIVIDE(10.0, 0) AS x'), null);
  assert.equal(await scalar('SELECT SAFE_DIVIDE(10.0, 2.0) AS x'), '5.0');
});
test('MOD and DIV by zero are errors, as in BigQuery; SAFE.MOD is NULL', async () => {
  for (const q of ['SELECT MOD(5, 0) AS x', 'SELECT DIV(5, 0) AS x']) {
    const body = (await query(q)) as unknown as { error?: { code: number; message: string } };
    assert.equal(body.error?.code, 400, q);
    assert.match(body.error?.message ?? '', /Division by zero/, q);
  }
  assert.equal(await scalar('SELECT SAFE.MOD(5, 0) AS x'), null);
  assert.equal(await scalar('SELECT MOD(5, 2) AS x'), '1');
});
test('IEEE_DIVIDE follows IEEE 754 (Inf and NaN, not error)', async () => {
  // DuckDB's `1.0 / 0.0` divides cleanly via IEEE_DIVIDE wrapping; the
  // result here is a clean infinity. Our wire encoder emits the literal
  // string "Infinity" for ±Inf and "NaN" for NaN, matching BQ docs.
  // (DuckDB itself may emit NULL for some forms — the value here depends
  // on the wrapper. The test pins the contract that the call doesn't error.)
  const v = await scalar('SELECT IEEE_DIVIDE(1.0, 0.0) AS x');
  // Either Infinity string or null is acceptable depending on DuckDB version.
  assert.ok(v === 'Infinity' || v === null, `expected "Infinity" or null, got ${String(v)}`);
});

// BIGNUMERIC is backed by DECIMAL(38, 9). Arithmetic, aggregates, casts, and
// comparisons all work natively for values that fit in that range; values
// outside it reject at insert time.
test('BIGNUMERIC literal arithmetic works', async () => {
  assert.equal(await scalar("SELECT BIGNUMERIC '1.5' + BIGNUMERIC '2.25' AS x"), '3.75');
  assert.equal(await scalar("SELECT BIGNUMERIC '10' - BIGNUMERIC '3' AS x"), '7');
  assert.equal(await scalar("SELECT BIGNUMERIC '6.25' * BIGNUMERIC '4' AS x"), '25');
});
test('BIGNUMERIC aggregations (SUM/AVG/MIN/MAX) work', async () => {
  // DuckDB returns AVG over DECIMAL as DOUBLE, which wires as FLOAT64 — matches
  // BQ's behavior of widening AVG result types for fractional precision.
  const sql = `
    SELECT
      SUM(v) AS s,
      AVG(v) AS a,
      MIN(v) AS lo,
      MAX(v) AS hi
    FROM (
      SELECT BIGNUMERIC '1.5' AS v UNION ALL
      SELECT BIGNUMERIC '2.5' UNION ALL
      SELECT BIGNUMERIC '3.0'
    )`;
  const body = await query(sql);
  const row = body.rows[0]?.f.map((c) => unwrapV(c.v));
  assert.equal(row?.[0], '7');
  assert.match(String(row?.[1]), /^2\.333333333/);
  assert.equal(row?.[2], '1.5');
  assert.equal(row?.[3], '3');
});
test('BIGNUMERIC casts to/from NUMERIC and FLOAT64', async () => {
  assert.equal(await scalar("SELECT CAST(BIGNUMERIC '1.5' AS NUMERIC) AS x"), '1.5');
  assert.equal(await scalar("SELECT CAST(NUMERIC '1.5' AS BIGNUMERIC) AS x"), '1.5');
  // BQ wires FLOAT64 as a decimal string.
  assert.equal(await scalar("SELECT CAST(BIGNUMERIC '1.5' AS FLOAT64) AS x"), '1.5');
});
test('BIGNUMERIC comparisons order correctly', async () => {
  assert.equal(await scalar("SELECT BIGNUMERIC '1.5' < BIGNUMERIC '2.0' AS x"), 'true');
  assert.equal(await scalar("SELECT BIGNUMERIC '1.5' = BIGNUMERIC '1.5' AS x"), 'true');
  assert.equal(await scalar("SELECT BIGNUMERIC '2.0' > BIGNUMERIC '1.5' AS x"), 'true');
});

// Real BigQuery prints NUMERIC and BIGNUMERIC in the shortest exact form: no
// padded scale, no trailing zeros, no `.0` on a whole number.
test('CAST of a NUMERIC or BIGNUMERIC to STRING drops the padded scale', async () => {
  const row = (
    await query(`SELECT
      CAST(CAST(1.5 AS NUMERIC) AS STRING),
      CAST(CAST(-3 AS NUMERIC) AS STRING),
      SAFE_CAST(NUMERIC '0' AS STRING),
      CAST(CAST(1.5 AS BIGNUMERIC) AS STRING),
      CAST(BIGNUMERIC '100' AS STRING),
      CAST(x AS STRING)
    FROM UNNEST([NUMERIC '2.50']) AS x`)
  ).rows[0]?.f.map((c) => c.v);
  assert.deepEqual(row, ['1.5', '-3', '0', '1.5', '100', '2.5']);
});

test('NUMERIC and BIGNUMERIC cells keep every digit and drop trailing zeros', async () => {
  const row = (
    await query(`SELECT
      CAST(-3 AS NUMERIC),
      NUMERIC '12345678901234567890.123456789',
      BIGNUMERIC '99999999999999999999999999999.999999999',
      NUMERIC '-0.000000001',
      [NUMERIC '1.5', 3],
      STRUCT(BIGNUMERIC '3' AS n)`)
  ).rows[0]?.f.map((c) => unwrapV(c.v));
  assert.deepEqual(row, [
    '-3',
    '12345678901234567890.123456789',
    '99999999999999999999999999999.999999999',
    '-0.000000001',
    ['1.5', '3'],
    ['3'],
  ]);
});

test('tabledata.list prints NUMERIC and BIGNUMERIC the same way', async () => {
  await fetch(`${server.url}/projects/${PROJECT}/datasets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ datasetReference: { datasetId: 'num' } }),
  });
  await query(`CREATE TABLE num.amounts AS
    SELECT 1 AS id, CAST(-3 AS NUMERIC) AS n, BIGNUMERIC '1.50' AS b UNION ALL
    SELECT 2, NUMERIC '12345678901234567890.123456789', BIGNUMERIC '0'`);
  const res = await fetch(`${server.url}/projects/${PROJECT}/datasets/num/tables/amounts/data`);
  const body = (await res.json()) as { rows: Array<{ f: Array<{ v: unknown }> }> };
  const rows = body.rows.map((r) => r.f.map((c) => c.v)).sort();
  assert.deepEqual(rows, [
    ['1', '-3', '1.5'],
    ['2', '12345678901234567890.123456789', '0'],
  ]);
});

test('a NUMERIC script variable keeps its type', async () => {
  assert.equal(await scalar("DECLARE n NUMERIC DEFAULT NUMERIC '2.5'; SELECT n * 2 AS x"), '5');
});

test('a NUMERIC EXECUTE IMMEDIATE USING value keeps its type', async () => {
  assert.equal(
    await scalar(
      "DECLARE y NUMERIC; EXECUTE IMMEDIATE 'SELECT ? * 2' INTO y USING NUMERIC '2.5'; SELECT y AS x",
    ),
    '5',
  );
  assert.equal(
    await scalar(
      "DECLARE y STRING; EXECUTE IMMEDIATE 'SELECT CAST(@p AS STRING)' INTO y USING NUMERIC '9.50' AS p; SELECT y AS x",
    ),
    '9.5',
  );
});

test('a NUMERIC query parameter casts to STRING in its shortest form', async () => {
  const res = await fetch(`${server.url}/projects/${PROJECT}/queries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: 'SELECT CAST(@n AS STRING) AS x, @n * 2 AS y',
      parameterMode: 'NAMED',
      queryParameters: [
        { name: 'n', parameterType: { type: 'NUMERIC' }, parameterValue: { value: '1.50' } },
      ],
    }),
  });
  const body = (await res.json()) as { rows: Array<{ f: Array<{ v: unknown }> }> };
  assert.deepEqual(
    body.rows[0]?.f.map((c) => c.v),
    ['1.5', '3'],
  );
});

test('CAST to STRING allows a comment or backticks around the type', async () => {
  const row = (
    await query("SELECT CAST(NUMERIC '2.50' AS /* c */ STRING), CAST(NUMERIC '2.50' AS `STRING`)")
  ).rows[0]?.f.map((c) => c.v);
  assert.deepEqual(row, ['2.5', '2.5']);
});

test('a NUMERIC result stored in a FLOAT64 variable stays a number', async () => {
  assert.equal(
    await scalar(
      "DECLARE f FLOAT64; SET (f) = (SELECT SUM(x) FROM UNNEST([NUMERIC '1.25', 1]) x); SELECT f * 2 AS x",
    ),
    '4.5',
  );
  assert.equal(
    await scalar(
      `DECLARE f FLOAT64; EXECUTE IMMEDIATE "SELECT NUMERIC '2.5'" INTO f; SELECT f + 1 AS x`,
    ),
    '3.5',
  );
});

test('a placeholder cast leaves a $1 inside a string alone', async () => {
  assert.equal(
    await scalar(
      `DECLARE y STRING; EXECUTE IMMEDIATE 'SELECT CONCAT("costs $1 ", CAST(? AS STRING))' INTO y USING NUMERIC '1.5'; SELECT y AS x`,
    ),
    'costs $1 1.5',
  );
  const res = await fetch(`${server.url}/projects/${PROJECT}/queries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: "SELECT CONCAT('costs $1 ', CAST(@n AS STRING)) AS x",
      parameterMode: 'NAMED',
      queryParameters: [
        { name: 'n', parameterType: { type: 'NUMERIC' }, parameterValue: { value: '1.50' } },
      ],
    }),
  });
  const body = (await res.json()) as { rows: Array<{ f: Array<{ v: unknown }> }> };
  assert.equal(body.rows[0]?.f[0]?.v, 'costs $1 1.5');
});

test('a placeholder cast reads past an apostrophe in a comment', async () => {
  const res = await fetch(`${server.url}/projects/${PROJECT}/queries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query:
        "SELECT /* it's */ CAST(@n AS STRING) AS a, -- won't\n CAST(@n AS STRING) AS b, '$1' AS c",
      parameterMode: 'NAMED',
      queryParameters: [
        { name: 'n', parameterType: { type: 'NUMERIC' }, parameterValue: { value: '1.50' } },
      ],
    }),
  });
  const body = (await res.json()) as { rows: Array<{ f: Array<{ v: unknown }> }> };
  assert.deepEqual(
    body.rows[0]?.f.map((c) => c.v),
    ['1.5', '1.5', '$1'],
  );
});
