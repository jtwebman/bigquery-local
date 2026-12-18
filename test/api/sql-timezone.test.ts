/**
 * Functions that take a time zone argument. The instant 2026-01-15 03:30 UTC
 * is 2026-01-14 19:30 in Los Angeles (UTC-8 in January) and 09:00 in India
 * (UTC+05:30).
 */

import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';

import { createQueriesRoutes } from '../../src/routes/queries.ts';
import { createDb } from '../../src/storage/db.ts';
import type { Db } from '../../src/storage/db.ts';
import { ensureMetaSchema } from '../../src/storage/meta.ts';
import { createRouterServer as createServer } from '../../src/server.ts';
import type { Server } from '../../src/types.ts';
import { unwrapV } from '../helpers/wire.ts';

let db: Db;
let server: Server;
const PROJECT = 'sql-timezone';
const TS = "TIMESTAMP '2026-01-15 03:30:00+00'";
const LA = "'America/Los_Angeles'";
const UTC_FMT = "'%Y-%m-%d %H:%M:%S'";

before(async () => {
  db = await createDb();
  await ensureMetaSchema(db);
  server = createServer({ routes: [...createQueriesRoutes(db)] });
  await server.listen(0);
});

after(async () => {
  await server.close();
  await db.close();
});

async function run(
  query: string,
  queryParameters?: unknown[],
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${server.url}/projects/${PROJECT}/queries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, queryParameters, parameterMode: 'NAMED' }),
  });
  return { status: res.status, body: await res.json() };
}

async function scalar(query: string, queryParameters?: unknown[]): Promise<unknown> {
  const { status, body } = await run(query, queryParameters);
  assert.equal(status, 200, JSON.stringify(body));
  const rows = (body as { rows: Array<{ f: Array<{ v: unknown }> }> }).rows;
  return unwrapV(rows[0]?.f[0]?.v);
}

// Reads a TIMESTAMP back as its UTC wall time.
function utc(timestampSql: string): Promise<unknown> {
  return scalar(`SELECT FORMAT_TIMESTAMP(${UTC_FMT}, ${timestampSql}) AS x`);
}

test('FORMAT_TIMESTAMP renders the instant in a named zone', async () => {
  assert.equal(
    await scalar(`SELECT FORMAT_TIMESTAMP('%Y-%m-%d %H:%M', ${TS}, ${LA}) AS x`),
    '2026-01-14 19:30',
  );
});

test('FORMAT_TIMESTAMP takes an offset zone', async () => {
  assert.equal(
    await scalar(`SELECT FORMAT_TIMESTAMP('%Y-%m-%d %H:%M', ${TS}, '+05:30') AS x`),
    '2026-01-15 09:00',
  );
  assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP('%H:%M', ${TS}, '-8') AS x`), '19:30');
});

test('FORMAT_TIMESTAMP %z and %Ez print the offset of the zone', async () => {
  assert.equal(
    await scalar(`SELECT FORMAT_TIMESTAMP('%H:%M %z %Ez', ${TS}, ${LA}) AS x`),
    '19:30 -0800 -08:00',
  );
  assert.equal(
    await scalar(`SELECT FORMAT_TIMESTAMP('%z %Ez', ${TS}, '+05:30') AS x`),
    '+0530 +05:30',
  );
  assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP('%z', ${TS}) AS x`), '+0000');
});

// Values from real BigQuery.
test('FORMAT_TIMESTAMP %Z prints the UTC offset, not the zone name', async () => {
  const jan = "TIMESTAMP '2026-01-15 12:00:00+00'";
  const jul = "TIMESTAMP '2026-07-15 12:00:00+00'";
  assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP('%Z', ${jan}, ${LA}) AS x`), 'UTC-8');
  assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP('%Z', ${jul}, ${LA}) AS x`), 'UTC-7');
  assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP('%Z', ${jan}, '+05:30') AS x`), 'UTC+0530');
  assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP('%Z', ${jan}) AS x`), 'UTC');
  assert.equal(
    await scalar(`SELECT FORMAT_TIMESTAMP('%H %Z %%Z', ${jan}, '-09:30') AS x`),
    '02 UTC-0930 %Z',
  );
  assert.equal(
    await scalar(
      `SELECT FORMAT_TIMESTAMP('%Z', ${jan}, z) AS x FROM (SELECT 'Asia/Tokyo' AS z) AS t`,
    ),
    'UTC+9',
  );
});

test('FORMAT_DATETIME and FORMAT_DATE print a zone element as written', async () => {
  assert.equal(
    await scalar("SELECT FORMAT_DATETIME('%H %Z %z %Ez', DATETIME '2026-01-15 12:00:00') AS x"),
    '12 %Z %z %Ez',
  );
  assert.equal(await scalar("SELECT FORMAT_DATE('%Y %Z', DATE '2026-01-15') AS x"), '2026 %Z');
});

test('PARSE_TIMESTAMP %Z reads the offset forms FORMAT_TIMESTAMP prints', async () => {
  const parse = (zone: string, arg = ''): Promise<unknown> =>
    utc(`PARSE_TIMESTAMP('%Y-%m-%d %H:%M %Z', '2026-01-15 04:00 ${zone}'${arg})`);
  assert.equal(await parse('UTC+0530'), '2026-01-14 22:30:00');
  assert.equal(await parse('+05:30'), '2026-01-14 22:30:00');
  assert.equal(await parse('UTC-8'), '2026-01-15 12:00:00');
  assert.equal(await parse('UTC-0930'), '2026-01-15 13:30:00');
  assert.equal(await parse('UTC', `, ${LA}`), '2026-01-15 04:00:00');
  assert.equal(await parse('America/Los_Angeles', ", 'Asia/Tokyo'"), '2026-01-15 12:00:00');
});

test('PARSE_DATETIME and PARSE_DATE reject a zone element', async () => {
  for (const [q, message] of [
    [
      "SELECT PARSE_DATETIME('%Y-%m-%d %H:%M %Z', '2026-01-15 04:00 UTC')",
      'Invalid format: %Z is not allowed for the DATETIME type.',
    ],
    [
      "SELECT PARSE_DATE('%Y-%m-%d %Ez', '2026-01-15 +00:00')",
      'Invalid format: %Ez is not allowed for the DATE type.',
    ],
  ] as const) {
    const { status, body } = await run(q);
    assert.equal(status, 400, q);
    assert.equal((body as { error: { message: string } }).error.message, message);
  }
  assert.equal(
    await scalar("SELECT PARSE_DATE('%Y-%m-%d %%Z', '2026-01-15 %Z') AS x"),
    '2026-01-15',
  );
});

test('FORMAT_TIMESTAMP reads the zone from a column', async () => {
  assert.equal(
    await scalar(
      `SELECT FORMAT_TIMESTAMP('%H:%M', ${TS}, z) AS x FROM (SELECT '+05:30' AS z) AS t`,
    ),
    '09:00',
  );
});

test('DATETIME(timestamp, zone) is the wall time in that zone', async () => {
  assert.match(String(await scalar(`SELECT DATETIME(${TS}, ${LA}) AS x`)), /^2026-01-14T19:30:00/);
});

test('DATETIME(date, time) joins the two', async () => {
  assert.match(
    String(await scalar("SELECT DATETIME(DATE '2026-01-15', TIME '10:20:30') AS x")),
    /^2026-01-15T10:20:30/,
  );
});

test('DATE(timestamp, zone) is the calendar date in that zone', async () => {
  assert.equal(await scalar(`SELECT DATE(${TS}, ${LA}) AS x`), '2026-01-14');
});

test('TIME(timestamp, zone) is the clock time in that zone', async () => {
  assert.equal(await scalar(`SELECT TIME(${TS}, ${LA}) AS x`), '19:30:00');
});

test('TIMESTAMP(string, zone) reads the string as wall time in that zone', async () => {
  assert.equal(await utc(`TIMESTAMP('2026-01-14 19:30:00', ${LA})`), '2026-01-15 03:30:00');
});

test('TIMESTAMP(date, zone) is midnight in that zone', async () => {
  assert.equal(await utc(`TIMESTAMP(DATE '2026-01-15', '+05:30')`), '2026-01-14 18:30:00');
});

test('TIMESTAMP(datetime, zone) reads the datetime as wall time in that zone', async () => {
  assert.equal(
    await utc(`TIMESTAMP(DATETIME '2026-01-14 19:30:00', ${LA})`),
    '2026-01-15 03:30:00',
  );
});

test('EXTRACT(... FROM ts AT TIME ZONE zone) reads the part in that zone', async () => {
  assert.equal(await scalar(`SELECT EXTRACT(HOUR FROM ${TS} AT TIME ZONE ${LA}) AS x`), '19');
  assert.equal(await scalar(`SELECT EXTRACT(HOUR FROM ${TS} AT TIME ZONE '+05:30') AS x`), '9');
  assert.equal(
    await scalar(`SELECT EXTRACT(DATE FROM ${TS} AT TIME ZONE ${LA}) AS x`),
    '2026-01-14',
  );
  assert.match(
    String(await scalar(`SELECT EXTRACT(DATETIME FROM ${TS} AT TIME ZONE ${LA}) AS x`)),
    /^2026-01-14T19:30:00/,
  );
  assert.equal(await scalar(`SELECT EXTRACT(TIME FROM ${TS} AT TIME ZONE ${LA}) AS x`), '19:30:00');
});

test('TIMESTAMP_TRUNC(ts, DAY, zone) truncates to midnight in that zone', async () => {
  assert.equal(await utc(`TIMESTAMP_TRUNC(${TS}, DAY, ${LA})`), '2026-01-14 08:00:00');
});

test('TIMESTAMP_TRUNC(ts, part) without a zone still truncates in UTC', async () => {
  assert.equal(await utc(`TIMESTAMP_TRUNC(${TS}, DAY)`), '2026-01-15 00:00:00');
});

test('PARSE_TIMESTAMP(fmt, string, zone) reads the string as wall time in that zone', async () => {
  assert.equal(
    await utc(`PARSE_TIMESTAMP('%Y-%m-%d %H:%M', '2026-01-14 19:30', ${LA})`),
    '2026-01-15 03:30:00',
  );
});

test('CURRENT_DATE, CURRENT_DATETIME and CURRENT_TIME take a zone', async () => {
  const zone = "'Pacific/Kiritimati'";
  assert.equal(
    await scalar(
      `SELECT CURRENT_DATE(${zone}) = DATE(CURRENT_TIMESTAMP(), ${zone})
         AND CURRENT_DATETIME(${zone}) = DATETIME(CURRENT_TIMESTAMP(), ${zone})
         AND CURRENT_TIME(${zone}) = TIME(CURRENT_TIMESTAMP(), ${zone}) AS x`,
    ),
    'true',
  );
});

test('FORMAT_DATETIME formats a DATETIME', async () => {
  assert.equal(
    await scalar(
      "SELECT FORMAT_DATETIME('%Y-%m-%d %H:%M:%S', DATETIME '2026-01-15 10:20:30') AS x",
    ),
    '2026-01-15 10:20:30',
  );
});

test('an unknown zone is an invalid query naming the zone', async () => {
  const { status, body } = await run(`SELECT DATE(${TS}, 'Mars/Base') AS x`);
  assert.equal(status, 400);
  assert.match(JSON.stringify(body), /Invalid time zone: Mars\/Base/);
});

test('DATETIME(timestamp, zone) reads the zone from a column or a parameter', async () => {
  assert.match(
    String(await scalar(`SELECT DATETIME(${TS}, z) AS x FROM (SELECT ${LA} AS z) AS t`)),
    /^2026-01-14T19:30:00/,
  );
  const tz = {
    name: 'tz',
    parameterType: { type: 'STRING' },
    parameterValue: { value: 'America/Los_Angeles' },
  };
  assert.match(
    String(await scalar(`SELECT DATETIME(${TS}, @tz) AS x`, [tz])),
    /^2026-01-14T19:30:00/,
  );
});

test('DATETIME(date, time) takes the time from a column', async () => {
  assert.match(
    String(
      await scalar(
        "SELECT DATETIME(DATE '2026-01-15', t) AS x FROM (SELECT TIME '10:20:30' AS t) AS s",
      ),
    ),
    /^2026-01-15T10:20:30/,
  );
});

test('a zone written in the string wins over the zone argument', async () => {
  assert.equal(await utc(`TIMESTAMP('2026-01-14 19:30:00+00', ${LA})`), '2026-01-14 19:30:00');
  assert.equal(
    await utc(`PARSE_TIMESTAMP('%Y-%m-%d %H:%M %z', '2026-01-14 19:30 +0100', ${LA})`),
    '2026-01-14 18:30:00',
  );
});

test('FORMAT_TIMESTAMP keeps a literal %% before z', async () => {
  assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP('%Y %%z', ${TS}) AS x`), '2026 %z');
});

test('WEEK truncation starts on Sunday, or on the day WEEK(<day>) names', async () => {
  // 2026-01-15 is a Thursday.
  assert.equal(await utc(`TIMESTAMP_TRUNC(${TS}, WEEK)`), '2026-01-11 00:00:00');
  assert.equal(await utc(`TIMESTAMP_TRUNC(${TS}, WEEK(MONDAY))`), '2026-01-12 00:00:00');
  assert.equal(await utc(`TIMESTAMP_TRUNC(${TS}, ISOWEEK)`), '2026-01-12 00:00:00');
  assert.equal(await utc(`TIMESTAMP_TRUNC(${TS}, WEEK, ${LA})`), '2026-01-11 08:00:00');
  assert.equal(
    await scalar("SELECT DATE_TRUNC(DATE '2026-01-15', WEEK(FRIDAY)) AS x"),
    '2026-01-09',
  );
  assert.match(
    String(await scalar("SELECT DATETIME_TRUNC(DATETIME '2026-01-15 10:00:00', WEEK) AS x")),
    /^2026-01-11T00:00:00/,
  );
});

test('a zone name in the string with no slash still wins over the zone argument', async () => {
  assert.equal(await utc(`TIMESTAMP('2026-01-14 19:30:00 UTC', ${LA})`), '2026-01-14 19:30:00');
});

test('TIMESTAMP_TRUNC to the hour in a zone keeps the repeated DST hour', async () => {
  // 08:30 UTC on 2026-11-01 is 01:30 PST, the second 01:00 hour in Los Angeles.
  assert.equal(
    await utc(`TIMESTAMP_TRUNC(TIMESTAMP '2026-11-01 08:30:00+00', HOUR, ${LA})`),
    '2026-11-01 08:00:00',
  );
  assert.equal(await utc(`TIMESTAMP_TRUNC(${TS}, HOUR, 'Asia/Kolkata')`), '2026-01-15 03:30:00');
});
