/**
 * Branches the SQL tests in test/api/sql-format-elements.test.ts do not reach.
 * Expected values follow GoogleSQL's date_time_util.cc and parse_date_time.cc;
 * some come from its compliance tests (functions_testlib_timestamp.cc).
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { formatDateTime, parseDateTime } from '../../src/sql/dateTimeFormat.ts';

const us = (iso: string): bigint => BigInt(Date.parse(`${iso}Z`)) * 1000n;
// 2015-07-08 01:02:03.456789 in Los Angeles.
const TS = us('2015-07-08T08:02:03.456') + 789n;
const LA = -7 * 3600;

test('formatDateTime prints offsets, epoch seconds and glibc flags', () => {
  const cases: Array<[string, string]> = [
    ['%z|%Ez|%E*z|%:z|%::z|%:::z', '-0700|-07:00|-07:00:00|-07:00|-07:00:00|-07'],
    ['%Z|%s|%E*f|%E3f|%E0f|%ET', 'UTC-7|1436342523|456789|456||T'],
    [
      '%-H|%_d|%05e|%^p|%#p|%-s|%-u|%-w|%-V|%-U|%-W|%-j',
      '1| 8|00008|AM|am|1436342523|3|3|28|27|27|189',
    ],
    ['%^c|%12D', 'WED JUL  8 01:02:03 2015|    07/08/15'],
    [
      '%Ec|%EC|%Ex|%EY|%Ey|%Od|%OI|%Ou|%Ow|%Oy|%Ob|%OY|%Ep|%O',
      'Wed Jul  8 01:02:03 2015|20|07/08/15|2015|15|08|01|3|3|15|%Ob|%OY|%Ep|%O',
    ],
    ['%E1025S|%E4|%E*|%%%', '%E1025S|%E4|%E*|%%'],
  ];
  for (const [format, expected] of cases) {
    assert.equal(formatDateTime('TIMESTAMP', format, TS, LA), expected, format);
  }
  assert.equal(formatDateTime('TIMESTAMP', '%Z|%z', TS, 5.5 * 3600), 'UTC+0530|+0530');
  assert.equal(formatDateTime('TIMESTAMP', '%Z|%Ez', TS, 0), 'UTC|+00:00');
  // Local mean time in Los Angeles before 1884 was -07:52:58; BigQuery drops
  // the seconds.
  assert.equal(
    formatDateTime('TIMESTAMP', '%F %T%Ez|%E*z', us('1812-09-07T07:52:01'), -28378),
    '1812-09-07 00:00:01-07:52|-07:52:00',
  );
  assert.equal(
    formatDateTime(
      'TIMESTAMP',
      '%Y-%m-%d %H:%M:%E6S%Ez',
      us('9999-12-31T23:59:59.999') + 999n,
      6.5 * 3600,
    ),
    '10000-01-01 06:29:59.999999+06:30',
  );
});

// BigQuery prints Pacific time for a flagged %Z, PDT when the zone asked for
// is on daylight time. These cases follow the zone data for that choice.
test('formatDateTime picks PST or PDT by daylight time in the zone', () => {
  const cases: Array<[string, string, string]> = [
    ['2026-01-15T12:00:00', 'Australia/Sydney', 'pdt'],
    ['2026-07-15T12:00:00', 'Australia/Sydney', 'pst'],
    ['2016-11-15T12:00:00', 'Europe/Istanbul', 'pst'],
    ['2011-07-15T12:00:00', 'Europe/Moscow', 'pst'],
    ['2027-01-15T12:00:00', 'America/Vancouver', 'pst'],
    ['2026-07-15T12:00:00', 'America/Punta_Arenas', 'pst'],
    ['2026-07-15T12:00:00', 'Europe/Paris', 'pdt'],
    ['0050-01-15T00:00:00', 'America/Los_Angeles', 'pst'],
    ['0050-07-15T00:00:00', 'Asia/Kolkata', 'pst'],
    ['2026-07-15T12:00:00', 'europe/paris', 'pdt'],
    ['2026-07-15T12:00:00', 'UTC-8', 'pst'],
    ['2026-07-15T12:00:00', 'Nowhere/Zone', 'pst'],
  ];
  for (const [instant, zone, expected] of cases) {
    assert.equal(formatDateTime('TIMESTAMP', '%#Z', us(instant), 0, zone), expected, zone);
  }
});

test('formatDateTime prints week, ISO and day elements at year boundaries', () => {
  const cases: Array<[string, string, string]> = [
    ['2013-12-31', '%U %V %W %G %g %j %J', '52 01 52 2014 14 365 002'],
    ['2016-01-01', '%U %V %W %G %u %w', '00 53 00 2015 5 5'],
    ['2016-01-02', '%U %V %W %j %J', '00 53 00 002 370'],
    ['2015-02-08', '%u %w %a', '7 0 Sun'],
    ['1900-01-01', '%y %C %Y', '00 19 1900'],
    ['0100-02-03', '%F|%Y%m%d|%C', '100-02-03|1000203|01'],
  ];
  for (const [day, format, expected] of cases) {
    assert.equal(
      formatDateTime('DATE', format, us(`${day}T00:00:00`)),
      expected,
      `${day} ${format}`,
    );
  }
  assert.equal(
    formatDateTime('DATETIME', '%s|%E*z|%:z', us('2015-07-08T01:02:03')),
    '1436317323|+00:00:00|+00:00',
  );
});

const parse = (kind: Parameters<typeof parseDateTime>[0], format: string, text: string): string => {
  try {
    return parseDateTime(kind, format, text);
  } catch (err) {
    return `error: ${(err as Error).message}`;
  }
};

test('parseDateTime reads O, ISO, week and day of year elements', () => {
  const cases: Array<[string, string, string]> = [
    ['%OH:%OM:%OS', '07:08:09', '1970-01-01 07:08:09.000000'],
    ['%OI %p|%Ou|%Ow', '11 PM|5|6', '1970-01-01 23:00:00.000000'],
    ['%Od/%Om/%Oy', '05/06/07', '2007-06-05 00:00:00.000000'],
    ['%Oe-%b', ' 5-Mar', '1970-03-05 00:00:00.000000'],
    ['%EC%Ey|%EY', '1969|1969', '1969-01-01 00:00:00.000000'],
    ['%y %C', '05 19', '1905-01-01 00:00:00.000000'],
    ['%g-%J', '15-192', '2015-07-08 00:00:00.000000'],
    ['%G', '2016', '2016-01-04 00:00:00.000000'],
    ['%G-%J', '2015-371', '2016-01-03 00:00:00.000000'],
    ['%Y %W', '1970 01', '1970-01-05 00:00:00.000000'],
    ['%Y %OU|%OW', '2015 00|00', '2014-12-29 00:00:00.000000'],
    ['%Y %j %m', '2015 60 04', '2015-04-01 00:00:00.000000'],
    ['%a %A %u %w %V', 'Mon Tuesday 3 4 10', '1970-01-01 00:00:00.000000'],
    ['%Y%n%t%m', '2015 \t 07', '2015-07-01 00:00:00.000000'],
    ['%Y %n%t', '2015', '2015-01-01 00:00:00.000000'],
    ['%%%Y', '%2015', '2015-01-01 00:00:00.000000'],
    ['%Ec', 'Thu July 23 12:00:00 2015', '2015-07-23 12:00:00.000000'],
    ['%x %X', '07/23/15 12:00:00', '2015-07-23 12:00:00.000000'],
    ['%EX', '12:00:00', '1970-01-01 12:00:00.000000'],
    ['%E4Y', '0001', '0001-01-01 00:00:00.000000'],
    ['%Y', '-1', 'error: Failed to parse input string "-1"'],
    ['%E4Y', '001', 'error: Failed to parse input string "001"'],
    ['%G-%J', '2015-372', 'error: Failed to parse input string "2015-372"'],
    ['%G-%J', '2015-366', '2015-12-29 00:00:00.000000'],
    [
      '%G-%J',
      '2014-365',
      'error: ISO Year 2014 has 364 days, but the specified day of year was 365',
    ],
    ['%G %V', '2014 53', 'error: Invalid ISO week 53 specified for ISO year 2014'],
    ['%g %V', '15 10', '2015-03-02 00:00:00.000000'],
    ['%Y %U', '1970 53', 'error: Week number 53 is invalid for year 1970'],
    [
      '%j %m %d',
      '60 02 30',
      'error: Out-of-range datetime field in parsing function; year: 1970, month: 2, day: 30',
    ],
    ['%E7S', '1', 'error: Failed to parse input string "1"'],
    ['%OS', '61', 'error: Out-of-range datetime field in parsing function'],
    ['%Ox', '1', 'error: Failed to parse input string "1"'],
    ['%Eq', '1', 'error: Failed to parse input string "1"'],
    ['%f', '1', 'error: Failed to parse input string "1"'],
    ['%Y-%m', '2015-07"x', `error: Failed to parse input string '2015-07"x'`],
    [
      'é-%Y',
      'é/2015',
      "error: Mismatch between format character '-' and string character '/' at string index: 2 with format: 'é-%Y'",
    ],
  ];
  for (const [format, text, expected] of cases) {
    assert.equal(parse('DATETIME', format, text), expected, `${format} <- ${text}`);
  }
  assert.equal(
    parse('DATETIME', '%Y', 'x"y\\\n\u0001'),
    `error: Failed to parse input string 'x"y\\\\\\n\\x01'`,
  );
});

test('parseDateTime reads zones only for TIMESTAMP', () => {
  const cases: Array<[string, string, string]> = [
    ['%Z', 'America/Los_Angeles', '1970-01-01 08:00:00.000000+00'],
    ['%Z', 'america/los_angeles', 'error: Invalid time zone: america/los_angeles'],
    ['%F %T %Z', '0001-01-01 00:00:00 Asia/Tokyo', 'error: Invalid result from parsing function'],
    ['%Y %Z', '10000 UTC', 'error: Invalid result from parsing function'],
    // absl takes the offset before the transition in a fold or a gap.
    ['%F %T %Z', '2021-11-07 01:30:00 America/Los_Angeles', '2021-11-07 08:30:00.000000+00'],
    ['%F %T %Z', '2021-03-14 02:30:00 America/Los_Angeles', '2021-03-14 10:30:00.000000+00'],
    ['%F %T %Z', '2021-11-06 23:00:00 America/Los_Angeles', '2021-11-07 06:00:00.000000+00'],
    ['%F %T %Z', '2021-11-07 23:00:00 America/Los_Angeles', '2021-11-08 07:00:00.000000+00'],
    ['%F %T %Z', '1812-09-07 00:00:01 America/Los_Angeles', '1812-09-07 07:52:59.000000+00'],
    ['%Z', 'UTC+8:30', '1969-12-31 15:30:00.000000+00'],
    ['%Z', '-00:30', '1970-01-01 00:30:00.000000+00'],
    ['%Z %z', 'Asia/Tokyo +0100', '1969-12-31 23:00:00.000000+00'],
    ['%z %Z', '+0100 Asia/Tokyo', '1969-12-31 15:00:00.000000+00'],
    ['%Ez', '  Z  ', '1970-01-01 00:00:00.000000+00'],
    ['%Eza', 'Za', '1970-01-01 00:00:00.000000+00'],
    ['%Ez', 'ZZ', 'error: Failed to parse input string "ZZ"'],
    ['%z', '+05', '1969-12-31 19:00:00.000000+00'],
    ['%z', 'UTC+0030', 'error: Failed to parse input string "UTC+0030"'],
    ['%Z', 'UTC+15', 'error: Invalid time zone: UTC+15'],
    ['%Z', 'Z', 'error: Invalid time zone: Z'],
    ['a%Z b', 'a b', 'error: Invalid empty time zone'],
    ['%s', '253402300800', 'error: Invalid result from parsing function'],
    ['%s', '-62135596800', '0001-01-01 00:00:00.000000+00'],
  ];
  for (const [format, text, expected] of cases) {
    assert.equal(parse('TIMESTAMP', format, text), expected, `${format} <- ${text}`);
  }
  assert.equal(
    parse('DATETIME', '%Ez', 'Z'),
    'error: Invalid format: %Ez is not allowed for the DATETIME type.',
  );
  assert.equal(
    parse('DATE', '%OH', '1'),
    'error: Invalid format: %OH is not allowed for the DATE type.',
  );
  assert.equal(
    parse('TIME', '%Ey', '1'),
    'error: Invalid format: %Ey is not allowed for the TIME type.',
  );
  assert.equal(parse('DATE', '%Y\0', '2015\0'), '2015-01-01');
});
