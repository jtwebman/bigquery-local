/**
 * Format elements in FORMAT_* and PARSE_* on DATE, TIME, DATETIME and
 * TIMESTAMP. Expected values come from GoogleSQL's compliance tests
 * (googlesql/compliance/functions_testlib_timestamp.cc), which use 2015-07-08
 * 01:02:03.456789.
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
const PROJECT = 'sql-format-elements';
const DATE = "DATE '2015-07-08'";
const TIME = "TIME '01:02:03.456789'";
const DATETIME = "DATETIME '2015-07-08 01:02:03.456789'";
// 01:02:03.456789 in Los Angeles (UTC-7 in July).
const TS = "TIMESTAMP '2015-07-08 08:02:03.456789+00'";
const LA = "'America/Los_Angeles'";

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

interface QueryBody {
  schema?: { fields: Array<{ type: string }> };
  rows?: Array<{ f: Array<{ v: unknown }> }>;
  error?: { message: string };
}

async function run(query: string): Promise<{ status: number; body: QueryBody }> {
  const res = await fetch(`${server.url}/projects/${PROJECT}/queries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  return { status: res.status, body: (await res.json()) as QueryBody };
}

async function scalar(query: string): Promise<unknown> {
  const { status, body } = await run(query);
  assert.equal(status, 200, JSON.stringify(body));
  return unwrapV(body.rows?.[0]?.f[0]?.v);
}

async function rejects(query: string, message: string): Promise<void> {
  const { status, body } = await run(query);
  assert.equal(status, 400, query);
  assert.equal(body.error?.message, message, query);
}

const utcMicros = (...parts: [number, number, number, number?, number?, number?]): string =>
  String(
    BigInt(
      Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3] ?? 0, parts[4] ?? 0, parts[5] ?? 0),
    ) * 1000n,
  );

test('FORMAT_DATE prints time of day and zone elements as written', async () => {
  const elements = '%H %M %S %I %p %P %k %l %T %R %X %r %c %s %E3S %E*S %Z %z %Ez %2H %OH';
  assert.equal(
    await scalar(`SELECT FORMAT_DATE('%Y-%m-%d ${elements}', ${DATE}) AS x`),
    `2015-07-08 ${elements}`,
  );
  assert.equal(await scalar(`SELECT FORMAT_DATE('%%H %%%H %%%%H', ${DATE}) AS x`), '%H %%H %%H');
});

test('FORMAT_DATE prints the date elements', async () => {
  const cases: Array<[string, string]> = [
    ['%A %a %B %b %h', 'Wednesday Wed July Jul Jul'],
    ['%C %y %Y %E4Y %G %g', '20 15 2015 2015 2015 15'],
    ['%D|%x|%F', '07/08/15|07/08/15|2015-07-08'],
    ['%d|%e|%Od|%Oe', '08| 8|08| 8'],
    ['%j %J %Q', '189 192 3'],
    ['%U %V %W %u %w', '27 28 27 3 3'],
    ['%n%t', '\n\t'],
    ['%f %i %K %L %N %q %v %+ %E %EO %Eb', '%f %i %K %L %N %q %v %+ %E %EO %Eb'],
    ['%-d %_m %^a %#B %10A', '8  7 WED JULY  Wednesday'],
  ];
  for (const [format, expected] of cases) {
    assert.equal(await scalar(`SELECT FORMAT_DATE('${format}', ${DATE}) AS x`), expected, format);
  }
  // %Y and %F print the year without padding; %E4Y pads it to four digits.
  assert.equal(
    await scalar("SELECT FORMAT_DATE('%Y|%E4Y|%F|%4Y', DATE '0005-01-02') AS x"),
    '5|0005|5-01-02|0005',
  );
});

test('FORMAT_TIME prints the time elements', async () => {
  const cases: Array<[string, string]> = [
    ['%H:%M:%S', '01:02:03'],
    ['%E6S|%E3S|%E1S|%E0S|%E9S|%E*S', '03.456789|03.456|03.4|03|03.456789000|03.456789'],
    ['%T|%R|%X|%EX|%r', '01:02:03|01:02|01:02:03|01:02:03|01:02:03 AM'],
    ['%I|%k|%l|%p|%P|%OH|%OM|%OS', '01| 1| 1|AM|am|01|02|03'],
    ['100%%|%%%%', '100%|%%'],
  ];
  for (const [format, expected] of cases) {
    assert.equal(await scalar(`SELECT FORMAT_TIME('${format}', ${TIME}) AS x`), expected, format);
  }
  assert.equal(
    await scalar("SELECT FORMAT_TIME('%I:%M %p|%l|%E*S', TIME '13:05:09') AS x"),
    '01:05 PM| 1|09',
  );
  assert.equal(await scalar("SELECT FORMAT_TIME('%I %l', TIME '00:30:00') AS x"), '12 12');
});

test('FORMAT_TIME prints date and zone elements as written', async () => {
  const elements = '%Y %E4Y %4Y %m %d %e %j %J %Q %U %V %W %u %w %A %a %B %b %c %D %F %x %s %Z %z';
  assert.equal(await scalar(`SELECT FORMAT_TIME('${elements}', ${TIME}) AS x`), elements);
});

test('FORMAT_* and PARSE_* read columns and keep NULL', async () => {
  assert.equal(
    await scalar("SELECT FORMAT_TIME(f, t) AS x FROM (SELECT '%R' AS f, TIME '23:59:00' AS t)"),
    '23:59',
  );
  assert.equal(await scalar(`SELECT FORMAT_TIME(NULL, ${TIME}) AS x`), null);
  assert.equal(await scalar("SELECT FORMAT_TIME('%H', CAST(NULL AS TIME)) AS x"), null);
  const column = async (query: string): Promise<unknown[] | undefined> =>
    (await run(query)).body.rows?.map((r) => r.f[0]?.v);
  assert.deepEqual(
    await column("SELECT FORMAT_DATE('%x', d) AS x FROM UNNEST([DATE '2020-01-02', NULL]) AS d"),
    ['01/02/20', null],
  );
  assert.deepEqual(
    await column("SELECT PARSE_TIME('%R', t) AS x FROM UNNEST(['07:08', NULL]) AS t"),
    ['07:08:00', null],
  );
});

test('FORMAT_DATETIME prints date, time and epoch elements and zone elements as written', async () => {
  assert.equal(
    await scalar(
      `SELECT FORMAT_DATETIME('%c|%e|%k|%P|%F %T|%s|%Q|%J|%E*S|%Z|%z|%Ez', ${DATETIME}) AS x`,
    ),
    'Wed Jul  8 01:02:03 2015| 8| 1|am|2015-07-08 01:02:03|1436317323|3|192|03.456789|%Z|%z|%Ez',
  );
});

test('FORMAT_TIMESTAMP prints each element in the zone', async () => {
  assert.equal(
    await scalar(
      `SELECT FORMAT_TIMESTAMP('%c|%e|%k|%P|%F %T|%E*S|%E4Y|%Q|%J|%z|%Ez|%Z', ${TS}, ${LA}) AS x`,
    ),
    'Wed Jul  8 01:02:03 2015| 8| 1|am|2015-07-08 01:02:03|03.456789|2015|3|192|-0700|-07:00|UTC-7',
  );
  // %s is the instant, whatever the zone.
  assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP('%s', ${TS}, ${LA}) AS x`), '1436342523');
});

test('PARSE_DATE reads the date elements', async () => {
  const cases: Array<[string, string, string]> = [
    ['%A, %B %e %Y', 'Sunday, June 15 2025', '2025-06-15'],
    ['%b %d %y', 'jun 15 25', '2025-06-15'],
    ['%Y%m%d', '20250615', '2025-06-15'],
    ['%m/%d/%Y', '6/5/2025', '2025-06-05'],
    ['%D', '06/15/25', '2025-06-15'],
    ['%F', '2025-06-15', '2025-06-15'],
    ['%Y-%j', '2025-166', '2025-06-15'],
    ['%Y Q%Q', '2025 Q3', '2025-07-01'],
    ['%G-%J', '2015-192', '2015-07-08'],
    ['%Y %U', '1970 01', '1970-01-04'],
    ['%C%y', '1969', '1969-01-01'],
    ['  %Y  %m %d ', '2025\t6   15  ', '2025-06-15'],
  ];
  for (const [format, text, expected] of cases) {
    assert.equal(
      await scalar(`SELECT PARSE_DATE('${format}', '${text}') AS x`),
      expected,
      `${format} <- ${text}`,
    );
  }
});

test('PARSE_DATE rejects time and zone elements and bad input with BigQuery messages', async () => {
  await rejects(
    "SELECT PARSE_DATE('%Y-%m-%d %H', '2025-06-15 10')",
    'Invalid format: %H is not allowed for the DATE type.',
  );
  await rejects(
    "SELECT PARSE_DATE('%Y-%m-%d %E*S', '2025-06-15 10')",
    'Invalid format: %E*S is not allowed for the DATE type.',
  );
  await rejects(
    "SELECT PARSE_DATE('%Y-%m-%d', '2025-13-01')",
    'Failed to parse input string "2025-13-01"',
  );
  await rejects(
    "SELECT PARSE_DATE('%Y-%m-%d', '2025/06/15')",
    "Mismatch between format character '-' and string character '/' at string index: 4 with format: '%Y-%m-%d'",
  );
  await rejects(
    "SELECT PARSE_DATE('%Y-%m-%d', '2025-02-30')",
    'Out-of-range datetime field in parsing function',
  );
  await rejects(
    "SELECT PARSE_DATE('%Y-%j', '2025-366')",
    'Year 2025 has 365 days, but the specified day of year was 366',
  );
  await rejects(
    "SELECT PARSE_DATE('%Y-%m-%d', '0000-01-01')",
    'Invalid result from parsing function',
  );
  assert.equal(await scalar("SELECT SAFE.PARSE_DATE('%Y-%m-%d', '2025-13-01') AS x"), null);
});

test('PARSE_TIME reads the time elements', async () => {
  const cases: Array<[string, string, string]> = [
    ['%H:%M:%S', '12:34:56', '12:34:56'],
    ['%H:%M:%E*S', '23:59:59.999999', '23:59:59.999999'],
    ['%H:%M:%E*S', '23:59:59.9999999999', '23:59:59.999999'],
    ['%H:%M:%E3S', '10:00:07.12', '10:00:07.12'],
    ['%E1S%M', '4.321', '00:21:04.3'],
    ['%I:%M %p', '01:05 pm', '13:05:00'],
    ['%l:%M %P', '12:05 AM', '00:05:00'],
    ['%r', '11:59:59 PM', '23:59:59'],
    ['%T', '7:08:09', '07:08:09'],
    ['%R', '07:08', '07:08:00'],
    ['%k.%M', ' 7.08', '07:08:00'],
    ['%H:%M:%S', '23:59:60', '00:00:00'],
    ['', '', '00:00:00'],
  ];
  for (const [format, text, expected] of cases) {
    assert.equal(
      await scalar(`SELECT PARSE_TIME('${format}', '${text}') AS x`),
      expected,
      `${format} <- ${text}`,
    );
  }
});

test('PARSE_TIME returns TIME and rejects bad input with BigQuery messages', async () => {
  const { body } = await run("SELECT PARSE_TIME('%H:%M', '07:08') AS x");
  assert.equal(body.schema?.fields[0]?.type, 'TIME');
  await rejects(
    "SELECT PARSE_TIME('%H:%M:%S', '24:00:00')",
    'Failed to parse input string "24:00:00"',
  );
  await rejects(
    "SELECT PARSE_TIME('%H:%M:%E9S', '01:02:03.123456789')",
    'Failed to parse input string "01:02:03.123456789"',
  );
  await rejects(
    "SELECT PARSE_TIME('%Y %H', '2020 01')",
    'Invalid format: %Y is not allowed for the TIME type.',
  );
  await rejects(
    "SELECT PARSE_TIME('%E4Y', '2020')",
    'Invalid format: %E4Y is not allowed for the TIME type.',
  );
  await rejects(
    "SELECT PARSE_TIME('%H:%M', '07-08')",
    "Mismatch between format character ':' and string character '-' at string index: 2 with format: '%H:%M'",
  );
  await rejects("SELECT PARSE_TIME('%H %', '07 ')", "Format string cannot end with a single '%'");
  assert.equal(await scalar("SELECT SAFE.PARSE_TIME('%H', '25') AS x"), null);
  assert.equal(await scalar("SELECT PARSE_TIME('%H', CAST(NULL AS STRING)) AS x"), null);
});

test('PARSE_DATETIME reads fractional seconds and epoch seconds', async () => {
  assert.equal(
    await scalar("SELECT PARSE_DATETIME('%Y-%m-%d %H:%M:%E*S', '2016-06-21 12:34:56.123456') AS x"),
    '2016-06-21T12:34:56.123456',
  );
  assert.equal(
    await scalar("SELECT PARSE_DATETIME('%c', 'Tue Feb 28 12:34:56 2006') AS x"),
    '2006-02-28T12:34:56',
  );
  assert.equal(
    await scalar("SELECT PARSE_DATETIME('%s', '1436317323') AS x"),
    '2015-07-08T01:02:03',
  );
});

test('PARSE_TIMESTAMP returns a TIMESTAMP', async () => {
  const { body } = await run("SELECT PARSE_TIMESTAMP('%Y-%m-%d', '2026-05-17') AS x");
  assert.equal(body.schema?.fields[0]?.type, 'TIMESTAMP');
  assert.equal(unwrapV(body.rows?.[0]?.f[0]?.v), utcMicros(2026, 5, 17));
});

test('PARSE_TIMESTAMP reads offsets, Z, epoch seconds and fractional seconds', async () => {
  const cases: Array<[string, string, string]> = [
    ['%Y-%m-%dT%H:%M:%E3S%Ez', '2016-06-30T00:00:00.000Z', utcMicros(2016, 6, 30)],
    ['%Y-%m-%d %H:%M%z', '2016-06-30 05:30+0530', utcMicros(2016, 6, 30)],
    ['%Y-%m-%d %H:%M%Ez', '2016-06-29 16:00-08:00', utcMicros(2016, 6, 30)],
    ['%s', '1436342523', utcMicros(2015, 7, 8, 8, 2, 3)],
    [
      '%Y-%m-%d %H:%M:%E*S',
      '2016-06-30 00:00:00.5',
      String(BigInt(utcMicros(2016, 6, 30)) + 500000n),
    ],
  ];
  for (const [format, text, expected] of cases) {
    assert.equal(
      await scalar(`SELECT PARSE_TIMESTAMP('${format}', '${text}') AS x`),
      expected,
      `${format} <- ${text}`,
    );
  }
  // The offset in the text wins over the zone argument.
  assert.equal(
    await scalar(`SELECT PARSE_TIMESTAMP('%Y-%m-%d %H:%M%Ez', '2016-06-30 00:00Z', ${LA}) AS x`),
    utcMicros(2016, 6, 30),
  );
  assert.equal(
    await scalar(`SELECT PARSE_TIMESTAMP('%Y-%m-%d %H:%M', '2016-06-29 17:00', ${LA}) AS x`),
    utcMicros(2016, 6, 30),
  );
  await rejects(
    "SELECT PARSE_TIMESTAMP('%H:%M%z', '00:00+1500')",
    'Timezone offset out of valid range -14:00 to +14:00: +15:00',
  );
  await rejects("SELECT PARSE_TIMESTAMP('%Z', 'Nowhere/Zone')", 'Invalid time zone: Nowhere/Zone');
  await rejects(
    "SELECT PARSE_TIMESTAMP('%Y-%m-%d %H:%M:%S%Ez', '9999-12-31 23:59:59-01:00')",
    'Invalid result from parsing function',
  );
});

// Expected values in the two tests below are real BigQuery results.
test('PARSE_* reads a week number with a weekday', async () => {
  const cases: Array<[string, string, string]> = [
    ['%Y %U %a', '2026 00 Sun', '2025-12-28'],
    ['%Y %W %a', '2026 00 Mon', '2025-12-29'],
    ['%Y %W %a', '2026 00 Sun', '2026-01-04'],
    ['%Y %U %w', '2026 03 0', '2026-01-18'],
    ['%Y %U %w', '2026 03 6', '2026-01-24'],
    ['%Y %W %u', '2026 03 7', '2026-01-25'],
    ['%Y %W %w', '2026 03 0', '2026-01-25'],
    ['%G %V %a', '2026 01 Sun', '2026-01-04'],
    ['%G %V %u', '2020 53 7', '2021-01-03'],
    ['%g %V %u', '26 03 1', '2026-01-12'],
    ['%Y %a', '2026 Mon', '2026-01-01'],
    ['%V %u', '03 1', '1970-01-01'],
    ['%Y %V %u', '2026 03 1', '2026-01-01'],
    // The element later in the format wins.
    ['%Y %m %d %W %a', '2026 05 05 03 Mon', '2026-01-19'],
    ['%Y %W %a %m %d', '2026 03 Mon 05 05', '2026-05-05'],
    ['%Y %j %W %a', '2026 100 03 Mon', '2026-01-19'],
    ['%Y %W %a %j', '2026 03 Mon 100', '2026-04-10'],
  ];
  for (const [format, text, expected] of cases) {
    assert.equal(
      await scalar(`SELECT PARSE_DATE('${format}', '${text}') AS x`),
      expected,
      `${format} <- ${text}`,
    );
  }
  assert.equal(
    await scalar("SELECT PARSE_DATETIME('%Y %W %a %H:%M', '2026 03 Mon 10:30') AS x"),
    '2026-01-19T10:30:00',
  );
  assert.equal(
    await scalar(
      "SELECT PARSE_TIMESTAMP('%Y %W %a %H %Z', '2026 03 Mon 10 America/Los_Angeles') AS x",
    ),
    utcMicros(2026, 1, 19, 18),
  );
  await rejects(
    "SELECT PARSE_DATE('%G %V %u', '2021 53 1')",
    'Invalid ISO week 53 specified for ISO year 2021',
  );
  await rejects(
    "SELECT PARSE_DATE('%Y %U %a', '2026 54 Sun')",
    'Failed to parse input string "2026 54 Sun"',
  );
});

test('FORMAT_TIMESTAMP prints a flagged zone element as Pacific time with no offset', async () => {
  const winter = "TIMESTAMP '2026-01-15 12:00:00+00'";
  const summer = "TIMESTAMP '2026-07-15 12:00:00+00'";
  const cases: Array<[string, string]> = [
    [`'%#Z', ${summer}, ${LA}`, 'pdt'],
    [`'%#Z', ${winter}, '+05:30'`, 'pst'],
    [`'%#Z', ${winter}, 'Asia/Tokyo'`, 'pst'],
    [`'%#Z', ${summer}, 'Europe/Paris'`, 'pdt'],
    [`'%#Z', ${winter}`, 'pst'],
    [
      `'%^Z|%-Z|%8Z|%_z|%5z|%-z', ${summer}, 'Asia/Kolkata'`,
      'PST|PST|     PST|+   0|    +00000|+0',
    ],
    [`'%-z', ${winter}, ${LA}`, '+0'],
    [`'%-z', ${winter}, '+05:30'`, '+0'],
  ];
  for (const [args, expected] of cases) {
    assert.equal(await scalar(`SELECT FORMAT_TIMESTAMP(${args}) AS x`), expected, args);
  }
});
