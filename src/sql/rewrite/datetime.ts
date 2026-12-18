import { BqError } from '../../util/errors.ts';
import { type Token, sliceTokens } from '../tokenize.ts';
import type { CallHandler, RewriteCtx } from './context.ts';
import {
  areArgsEmpty,
  findMatchingClose,
  findTopLevelComma,
  rewriteDiff,
  rewriteGenerateArray,
  rewriteOneArg,
  rewriteTimestampArith,
  rewriteTwoArg,
  skipWhitespace,
  splitCallArgs,
} from './helpers.ts';

const OFFSET_ZONE = /^[+-]\d{1,2}(:\d{2})?$/;

// A literal zone is checked here so a bad one fails with BigQuery's message;
// a zone read from a column fails in DuckDB instead.
function zoneArg(zone: string): string {
  const literal = /^'([^'\\]*)'$/.exec(zone)?.[1];
  if (literal === undefined || OFFSET_ZONE.test(literal)) {
    return zone;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: literal });
  } catch {
    throw BqError.invalid(`Invalid time zone: ${literal}`, 'query');
  }
  return zone;
}

// Emit `replacement` when called with no args, `zoned(zone)` with one.
function nullary(replacement: string, zoned?: (zone: string) => string): CallHandler {
  return (c: RewriteCtx): number => {
    const { tokens, i, parenIdx, endIdx, out, funcName } = c;
    const close = findMatchingClose(tokens, parenIdx, endIdx);
    if (areArgsEmpty(tokens, parenIdx, close)) {
      out.push(replacement);
      return close + 1;
    }
    const args = splitCallArgs(c, close);
    if (zoned !== undefined && args.length === 1 && args[0] !== undefined) {
      out.push(zoned(zoneArg(args[0])));
      return close + 1;
    }
    out.push(funcName);
    return i + 1;
  };
}

// The token index after `AT TIME ZONE` at the top level of [start, end), or null.
function findAtTimeZone(tokens: readonly Token[], start: number, end: number): number | null {
  let depth = 0;
  for (let j = start; j < end; j += 1) {
    const t = tokens[j];
    if (t?.kind === 'punctuation' && (t.value === '(' || t.value === '[')) depth += 1;
    if (t?.kind === 'punctuation' && (t.value === ')' || t.value === ']')) depth -= 1;
    if (depth !== 0 || t?.kind !== 'identifier' || t.value.toUpperCase() !== 'AT') continue;
    const timeIdx = skipWhitespace(tokens, j + 1, end);
    const zoneIdx = timeIdx === null ? null : skipWhitespace(tokens, timeIdx + 1, end);
    if (
      timeIdx !== null &&
      zoneIdx !== null &&
      tokens[timeIdx]?.value.toUpperCase() === 'TIME' &&
      tokens[zoneIdx]?.value.toUpperCase() === 'ZONE'
    ) {
      return zoneIdx + 1;
    }
  }
  return null;
}

// EXTRACT(<part> FROM <expr>): DAYOFWEEK is BQ Sun=1..Sat=7 vs DuckDB
// Sun=0..Sat=6 (+1); ISOWEEK isn't a DuckDB specifier (its `week` is ISO).
function extract(c: RewriteCtx): number {
  const { tokens, parenIdx, endIdx, out, tr } = c;
  const close = findMatchingClose(tokens, parenIdx, endIdx);
  const firstArgIdx = skipWhitespace(tokens, parenIdx + 1, close);
  const firstArg = firstArgIdx !== null ? tokens[firstArgIdx] : undefined;
  const partName = firstArg?.kind === 'identifier' ? firstArg.value.toUpperCase() : '';
  const zoneIdx = findAtTimeZone(tokens, parenIdx + 1, close);
  const from = (start: number): string =>
    zoneIdx === null
      ? tr(start, close)
      : `${tr(start, zoneIdx)} bq_tz(${zoneArg(tr(zoneIdx, close).trim())})`;
  if (partName === 'ISOWEEK' && firstArgIdx !== null) {
    out.push(`EXTRACT(week${from(firstArgIdx + 1)})`);
    return close + 1;
  }
  const fromIdx = firstArgIdx === null ? null : skipWhitespace(tokens, firstArgIdx + 1, close);
  if (['DATE', 'TIME', 'DATETIME'].includes(partName) && fromIdx !== null) {
    const type = partName === 'DATETIME' ? 'TIMESTAMP' : partName;
    out.push(`CAST(${from(fromIdx + 1).trim()} AS ${type})`);
    return close + 1;
  }
  const inner = from(parenIdx + 1);
  out.push(partName === 'DAYOFWEEK' ? `(EXTRACT(${inner})::BIGINT + 1)` : `EXTRACT(${inner})`);
  return close + 1;
}

// BigQuery weeks start on Sunday, or on the day WEEK(<day>) names; DuckDB's
// 'week' starts on Monday. Shift by the days between the two.
const WEEK_START_SHIFT: Readonly<Record<string, number>> = {
  monday: 0,
  sunday: 1,
  saturday: 2,
  friday: 3,
  thursday: 4,
  wednesday: 5,
  tuesday: 6,
};

const SUB_DAY_UNITS = new Set(['hour', 'minute', 'second', 'millisecond', 'microsecond']);

function truncSql(part: string, x: string): string {
  const unit = part.replace(/\s+/g, '').toLowerCase();
  const week = /^week(?:\((\w+)\))?$/.exec(unit);
  const shift = week === null ? undefined : WEEK_START_SHIFT[week[1] ?? 'sunday'];
  if (unit === 'isoweek' || shift === 0) {
    return `date_trunc('week', ${x})`;
  }
  if (shift !== undefined) {
    return `(date_trunc('week', ${x} + INTERVAL ${shift} DAY) - INTERVAL ${shift} DAY)`;
  }
  return `date_trunc('${unit}', ${x})`;
}

// X_TRUNC(x, part[, zone]). With a zone, TIMESTAMP_TRUNC truncates the wall
// time there.
function trunc(wrap: (sql: string) => string): CallHandler {
  return (c: RewriteCtx): number => {
    const { tokens, parenIdx, endIdx, out, funcName, tr } = c;
    const close = findMatchingClose(tokens, parenIdx, endIdx);
    const comma1 = findTopLevelComma(tokens, parenIdx + 1, close);
    if (comma1 === null) {
      throw BqError.invalid(`${funcName} requires (value, PART).`, funcName);
    }
    const comma2 = findTopLevelComma(tokens, comma1 + 1, close);
    const x = tr(parenIdx + 1, comma1).trim();
    const part = sliceTokens(tokens, comma1 + 1, comma2 ?? close);
    if (comma2 === null) {
      out.push(wrap(truncSql(part, x)));
    } else {
      const zone = zoneArg(tr(comma2 + 1, close).trim());
      const local = `bq_in_zone(${x}, ${zone})`;
      const truncated = truncSql(part, local);
      // Below a day, subtract what truncation cut from the wall time, so an
      // hour repeated by a DST change keeps its own offset.
      out.push(
        SUB_DAY_UNITS.has(part.replace(/\s+/g, '').toLowerCase())
          ? `(CAST(${x} AS TIMESTAMPTZ) - (${local} - ${truncated}))`
          : `bq_from_zone(${truncated}, ${zone})`,
      );
    }
    return close + 1;
  };
}

// `byArity` returns DuckDB SQL for a given translated arg list, or null to
// pass through. (The `NAME '...'` typed-literal form isn't a call, so it
// never reaches here.)
function arityCtor(byArity: (args: string[]) => string | null): CallHandler {
  return (c: RewriteCtx): number => {
    const { tokens, i, parenIdx, endIdx, out, funcName } = c;
    const close = findMatchingClose(tokens, parenIdx, endIdx);
    const sql = byArity(splitCallArgs(c, close));
    if (sql === null) {
      out.push(funcName);
      return i + 1;
    }
    out.push(sql);
    return close + 1;
  };
}

// DuckDB's strftime needs a constant format and knows no zone, so the zone
// elements become marker characters there and bq_zone_marks fills them in.
function formatTimestamp(fmt: string, ts: string, zone = "'UTC'"): string {
  const z = zoneArg(zone);
  const marked = replaceZoneElements(fmt, ['chr(1)', 'chr(2)', 'chr(3)']);
  return `bq_zone_marks(strftime(bq_in_zone(${ts}, ${z}), ${marked}), ${ts}, ${z})`;
}

const ZONE_ELEMENTS = ['%Ez', '%z', '%Z'] as const;

// chr(4) holds a literal %% out of the way.
function replaceZoneElements(fmt: string, replacements: readonly string[]): string {
  let out = `replace(${fmt}, '%%', chr(4))`;
  ZONE_ELEMENTS.forEach((element, k) => {
    out = `replace(${out}, '${element}', ${replacements[k]})`;
  });
  return `replace(${out}, chr(4), '%%')`;
}

// BigQuery prints a zone element in a DATE or DATETIME format as written.
function formatZoneless(fmt: string, x: string): string {
  return `strftime(${x}, ${replaceZoneElements(fmt, ["'%%Ez'", "'%%z'", "'%%Z'"])})`;
}

function literalZoneElements(fmt: string): string[] {
  const literal = /^'([^'\\]*)'$/.exec(fmt)?.[1] ?? '';
  return [...literal.matchAll(/%(%|Ez|z|Z)/g)].map((m) => `%${m[1]}`).filter((e) => e !== '%%');
}

function rejectZoneElements(fmt: string, type: string): string {
  const element = literalZoneElements(fmt)[0];
  if (element !== undefined) {
    throw BqError.invalid(
      `Invalid format: ${element} is not allowed for the ${type} type.`,
      'query',
    );
  }
  return fmt;
}

// %Z reads a zone name or an offset, with or without a UTC prefix. ICU takes
// an offset with minutes only behind GMT.
function parseZoneText(fmt: string, s: string): string {
  if (!literalZoneElements(fmt).includes('%Z')) {
    return s;
  }
  const prefixed = `regexp_replace(${s}, '(UTC|GMT)([+-]\\d)', 'GMT\\2', 'g')`;
  return `regexp_replace(${prefixed}, '(^|\\s)([+-]\\d{1,2}(:?\\d\\d)?)(\\s|$)', '\\1GMT\\2\\4', 'g')`;
}

// DATETIME(timestamp, zone) and DATETIME(date, time) differ only in the type
// of the second argument. DuckDB folds typeof() at bind time, and CASE runs
// only the branch a row takes.
function datetimeOf2(first: string, second: string): string {
  if (second.startsWith("'")) {
    return `bq_in_zone(${first}, ${zoneArg(second)})`;
  }
  return `(CASE WHEN typeof(${second}) = 'VARCHAR'
    THEN bq_in_zone(${first}, CAST(${second} AS VARCHAR))
    ELSE CAST(${first} AS DATE) + CAST(${second} AS TIME) END)`;
}

export const datetimeHandlers: ReadonlyArray<[string, CallHandler]> = [
  ['CURRENT_TIMESTAMP', nullary('CURRENT_TIMESTAMP')],
  [
    'CURRENT_DATE',
    nullary('current_date', (z) => `CAST(bq_in_zone(CURRENT_TIMESTAMP, ${z}) AS DATE)`),
  ],
  [
    'CURRENT_DATETIME',
    nullary('current_localtimestamp()', (z) => `bq_in_zone(CURRENT_TIMESTAMP, ${z})`),
  ],
  [
    'CURRENT_TIME',
    nullary(
      'CAST(get_current_time() AS TIME)',
      (z) => `CAST(bq_in_zone(CURRENT_TIMESTAMP, ${z}) AS TIME)`,
    ),
  ],
  ['TIMESTAMP_SUB', (c) => rewriteTimestampArith(c, '-')],
  ['TIMESTAMP_ADD', (c) => rewriteTimestampArith(c, '+')],
  ['DATE_ADD', (c) => rewriteTwoArg(c, (d, iv) => `CAST((${d} + ${iv}) AS DATE)`)],
  ['DATE_SUB', (c) => rewriteTwoArg(c, (d, iv) => `CAST((${d} - ${iv}) AS DATE)`)],
  ['DATETIME_ADD', (c) => rewriteTwoArg(c, (d, iv) => `(${d} + ${iv})`)],
  ['DATETIME_SUB', (c) => rewriteTwoArg(c, (d, iv) => `(${d} - ${iv})`)],
  ['EXTRACT', extract],
  ['TIMESTAMP_TRUNC', trunc((sql) => sql)],
  ['DATETIME_TRUNC', trunc((sql) => sql)],
  ['DATE_TRUNC', trunc((sql) => `CAST(${sql} AS DATE)`)],
  [
    'FORMAT_TIMESTAMP',
    arityCtor(([fmt, ts, zone]) =>
      ts === undefined ? null : formatTimestamp(fmt ?? '', ts, zone),
    ),
  ],
  ['FORMAT_DATE', (c) => rewriteTwoArg(c, formatZoneless)],
  ['FORMAT_DATETIME', (c) => rewriteTwoArg(c, formatZoneless)],
  [
    'PARSE_TIMESTAMP',
    arityCtor(([fmt, s, zone]) =>
      s === undefined
        ? null
        : zone === undefined
          ? `strptime(${parseZoneText(fmt ?? '', s)}, ${fmt})`
          : `bq_from_zone(strptime(${parseZoneText(fmt ?? '', s)}, ${fmt}), ${zoneArg(zone)})`,
    ),
  ],
  [
    'PARSE_DATETIME',
    (c) => rewriteTwoArg(c, (fmt, s) => `strptime(${s}, ${rejectZoneElements(fmt, 'DATETIME')})`),
  ],
  [
    'PARSE_DATE',
    (c) =>
      rewriteTwoArg(
        c,
        (fmt, s) => `CAST(strptime(${s}, ${rejectZoneElements(fmt, 'DATE')}) AS DATE)`,
      ),
  ],
  ['GENERATE_DATE_ARRAY', (c) => rewriteGenerateArray(c, '::DATE', 'INTERVAL 1 DAY')],
  ['GENERATE_TIMESTAMP_ARRAY', (c) => rewriteGenerateArray(c, '')],
  [
    'DATE_FROM_UNIX_DATE',
    (c) => rewriteOneArg(c, (x) => `CAST(DATE '1970-01-01' + INTERVAL (${x}) DAY AS DATE)`),
  ],
  ['UNIX_DATE', (c) => rewriteOneArg(c, (x) => `date_diff('day', DATE '1970-01-01', ${x})`)],
  ['UNIX_SECONDS', (c) => rewriteOneArg(c, (x) => `CAST(epoch(${x}) AS BIGINT)`)],
  // make_timestamp takes microseconds; ::TIMESTAMPTZ so it wires as BQ TIMESTAMP.
  [
    'TIMESTAMP_SECONDS',
    (c) => rewriteOneArg(c, (x) => `make_timestamp((${x}) * 1000000)::TIMESTAMPTZ`),
  ],
  [
    'TIMESTAMP_MILLIS',
    (c) => rewriteOneArg(c, (x) => `make_timestamp((${x}) * 1000)::TIMESTAMPTZ`),
  ],
  ['TIMESTAMP_MICROS', (c) => rewriteOneArg(c, (x) => `make_timestamp(${x})::TIMESTAMPTZ`)],
  ['DATE_DIFF', rewriteDiff],
  ['TIMESTAMP_DIFF', rewriteDiff],
  ['DATETIME_DIFF', rewriteDiff],
  [
    'DATE',
    arityCtor((a) =>
      a.length === 3
        ? `make_date(${a.join(', ')})`
        : a.length === 2
          ? `CAST(bq_in_zone(${a[0]}, ${zoneArg(a[1] ?? '')}) AS DATE)`
          : a.length === 1
            ? `CAST(${a[0]} AS DATE)`
            : null,
    ),
  ],
  [
    'TIME',
    arityCtor((a) =>
      a.length === 3
        ? `make_time(${a.join(', ')})`
        : a.length === 2
          ? `CAST(bq_in_zone(${a[0]}, ${zoneArg(a[1] ?? '')}) AS TIME)`
          : a.length === 1
            ? `CAST(${a[0]} AS TIME)`
            : null,
    ),
  ],
  [
    'DATETIME',
    arityCtor((a) =>
      a.length === 6
        ? `make_timestamp(${a.join(', ')})`
        : a.length === 2
          ? datetimeOf2(a[0] ?? '', a[1] ?? '')
          : a.length === 1
            ? `CAST(${a[0]} AS TIMESTAMP)`
            : null,
    ),
  ],
  [
    'TIMESTAMP',
    arityCtor((a) =>
      a.length === 1
        ? `CAST(${a[0]} AS TIMESTAMPTZ)`
        : a.length === 2
          ? `bq_from_zone(${a[0]}, ${zoneArg(a[1] ?? '')})`
          : null,
    ),
  ],
];
