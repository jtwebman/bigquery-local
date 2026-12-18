/**
 * BigQuery's format elements for FORMAT_* and PARSE_* on DATE, TIME, DATETIME
 * and TIMESTAMP. A port of ZetaSQL (now GoogleSQL), which formats through
 * absl::FormatTime and glibc strftime and parses with its own loop over
 * glibc strptime:
 * https://github.com/google/googlesql/blob/master/googlesql/public/functions/date_time_util.cc
 * https://github.com/google/googlesql/blob/master/googlesql/public/functions/parse_date_time.cc
 * The expected outputs come from GoogleSQL's compliance tests:
 * https://github.com/google/googlesql/blob/master/googlesql/compliance/functions_testlib_timestamp.cc
 */

export type DateTimeKind = 'DATE' | 'TIME' | 'DATETIME' | 'TIMESTAMP';

const US_PER_SECOND = 1_000_000n;
const US_PER_DAY = 86_400_000_000n;
// 0001-01-01 and 10000-01-01 in epoch microseconds.
const MIN_US = -62_135_596_800_000_000n;
const END_US = 253_402_300_800_000_000n;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(days: number): [number, number, number] {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [m <= 2 ? era * 400 + yoe + 1 : era * 400 + yoe, m, d];
}

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y: number, m: number): number {
  return m === 2
    ? isLeap(y)
      ? 29
      : 28
    : ([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] ?? 0);
}

/** Sunday = 0. */
function weekday(days: number): number {
  return (((days + 4) % 7) + 7) % 7;
}

function isoWeek(days: number): { year: number; week: number } {
  const thursday = days - ((weekday(days) + 6) % 7) + 3;
  const year = civilFromDays(thursday)[0];
  return { year, week: Math.floor((thursday - daysFromCivil(year, 1, 1)) / 7) + 1 };
}

function pad(n: number | bigint, width: number, fill = '0'): string {
  const s = String(n < 0 ? -n : n).padStart(width, fill);
  return n < 0 ? `-${s}` : s;
}

interface Moment {
  year: number;
  month: number;
  day: number;
  /** Days since 1970-01-01 of the wall date. */
  days: number;
  hour: number;
  minute: number;
  second: number;
  /** Fraction of the second, in microseconds. */
  micro: number;
  /** Offset from UTC in seconds, whole minutes. */
  offset: number;
  epochSeconds: bigint;
  /** Whether the zone printed in is on daylight time, for glibc's %Z. */
  dst?: () => boolean;
}

function moment(wallUs: bigint, offset: number): Moment {
  const days = floorDiv(wallUs, US_PER_DAY);
  const ofDay = Number(wallUs - days * US_PER_DAY);
  const [year, month, day] = civilFromDays(Number(days));
  return {
    year,
    month,
    day,
    days: Number(days),
    hour: Math.floor(ofDay / 3_600_000_000),
    minute: Math.floor(ofDay / 60_000_000) % 60,
    second: Math.floor(ofDay / 1_000_000) % 60,
    micro: ofDay % 1_000_000,
    offset,
    epochSeconds: floorDiv(wallUs - BigInt(offset) * US_PER_SECOND, US_PER_SECOND),
  };
}

// --- FORMAT -----------------------------------------------------------------

// Elements each type prints as written (SanitizeDateFormat and friends).
const FORMAT_ESCAPED: Record<DateTimeKind, string> = {
  DATE: 'cHIklMPpRrSsTXZz',
  TIME: 'AaBbhCcDdeFGgjmQsUuVWwxYyZz',
  DATETIME: 'Zz',
  TIMESTAMP: '',
};

const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const isSpace = (c: string): boolean => c !== '' && ' \t\n\v\f\r'.includes(c);

// Port of SanitizeFormat: doubles the percent of each element in `escaped`, so
// it prints as written.
function sanitize(format: string, escaped: string): string {
  const esc = (c: string): boolean => c !== '' && escaped.includes(c);
  const end = format.length;
  let out = '';
  let cur = 0;
  let pending = 0;
  while (cur !== end) {
    while (cur !== end && format.charAt(cur) !== '%') cur++;
    const percent = cur;
    while (cur !== end && format.charAt(cur) === '%') cur++;
    if (cur !== pending) {
      out += format.slice(pending, cur);
      pending = cur;
    }
    if (cur === end || (cur - percent) % 2 === 0) continue;
    while (cur !== end && isDigit(format.charAt(cur))) cur++;
    if (cur !== end && esc(format.charAt(cur))) {
      cur++;
      out += `%${format.slice(pending, cur)}`;
      pending = cur;
      continue;
    }
    if (cur !== end) {
      const c = format.charAt(cur);
      if ((c !== 'E' && c !== 'O') || ++cur === end) {
        out += format.charAt(pending++);
        continue;
      }
      if (format.charAt(pending) === 'E') {
        const at = format.charAt(cur);
        let hit = esc(at);
        if (!hit && esc('S') && (at === '*' || isDigit(at)) && ++cur !== end) {
          hit = format.charAt(cur) === 'S';
        }
        if (!hit && esc('Y') && format.charAt(cur) === '4' && ++cur !== end) {
          hit = format.charAt(cur) === 'Y';
        }
        if (hit) {
          cur++;
          out += '%';
        }
      } else if (format.charAt(pending) === 'O' && esc(format.charAt(cur))) {
        cur++;
        out += '%';
      }
    }
    if (cur !== pending) {
      out += format.slice(pending, cur);
      pending = cur;
    }
  }
  return out;
}

// %Z: UTC, UTC-7, UTC+0530.
function zoneName(offset: number): string {
  if (offset === 0) return 'UTC';
  const minutes = Math.abs(offset) / 60;
  const sign = offset < 0 ? '-' : '+';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${pad(h, 2)}${pad(m, 2)}`;
}

// Port of ExpandPercentZQJ. %J prints the ISO day of the year, as BigQuery
// does, though GoogleSQL's open source leaves it to strftime.
function expandZQJ(format: string, t: Moment, dateParts: boolean): string {
  let out = '';
  for (let index = 0; ; index += 2) {
    const pct = format.indexOf('%', index);
    if (pct === -1 || pct === format.length - 1) {
      return out + format.slice(index);
    }
    if (pct !== index) {
      out += format.slice(index, pct);
      index = pct;
    }
    const c = format.charAt(pct + 1);
    if (dateParts && c === 'Q') {
      out += String(Math.floor((t.month - 1) / 3) + 1);
    } else if (c === 'Z') {
      out += zoneName(t.offset);
    } else if (dateParts && c === 'J') {
      const iso = isoWeek(t.days);
      out += pad((iso.week - 1) * 7 + ((weekday(t.days) + 6) % 7) + 1, 3);
    } else {
      out += format.slice(index, index + 2);
    }
  }
}

// cctz's FormatOffset: '' gives +hhmm, ':' +hh:mm, ':*' +hh:mm:ss and ':*:'
// the shortest of +hh[:mm[:ss]].
function formatOffset(offset: number, mode: string): string {
  let sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const s = abs % 60;
  const m = Math.floor(abs / 60) % 60;
  const h = Math.floor(abs / 3600);
  const sep = mode.charAt(0);
  const ext = sep !== '' && mode.charAt(1) === '*';
  const minimal = ext && mode.charAt(2) === ':';
  let out = '';
  if (ext && (!minimal || s !== 0)) {
    out = `${sep}${pad(s, 2)}`;
  } else if (h === 0 && m === 0) {
    sign = '+';
  }
  if (!minimal || m !== 0 || s !== 0) {
    out = `${sep}${pad(m, 2)}${out}`;
  }
  return `${sign}${pad(h, 2)}${out}`;
}

// %E#S / %E#f digits: microseconds, then zeros, at most 18.
function fraction(t: Moment, n: number): string {
  return `${pad(t.micro, 6)}${'0'.repeat(12)}`.slice(0, Math.min(n, 18));
}

// The elements absl::FormatTime prints itself; null passes the element on to
// strftime. `at` is the index just past the percent.
function abslElement(format: string, at: number, t: Moment): [string, number] | null {
  const c = format.charAt(at);
  const two = (n: number): [string, number] => [pad(n, 2), at + 1];
  switch (c) {
    case 'Y':
      return [String(t.year), at + 1];
    case 'm':
      return two(t.month);
    case 'd':
      return two(t.day);
    case 'e':
      return [pad(t.day, 2, ' '), at + 1];
    case 'U':
      return two(Math.floor((dayOfYear(t) + 7 - weekday(t.days)) / 7));
    case 'W':
      return two(Math.floor((dayOfYear(t) + 7 - ((weekday(t.days) + 6) % 7)) / 7));
    case 'u':
      return [String(weekday(t.days) || 7), at + 1];
    case 'w':
      return [String(weekday(t.days)), at + 1];
    case 'H':
      return two(t.hour);
    case 'M':
      return two(t.minute);
    case 'S':
      return two(t.second);
    case 'z':
      return [formatOffset(t.offset, ''), at + 1];
    case 's':
      return [String(t.epochSeconds), at + 1];
    case ':':
      for (const [tail, mode] of [
        [':z', ':'],
        ['::z', ':*'],
        [':::z', ':*:'],
      ] as const) {
        if (format.startsWith(tail, at)) return [formatOffset(t.offset, mode), at + tail.length];
      }
      return null;
    case 'E':
      return abslExtension(format, at + 1, t);
    default:
      return null;
  }
}

function abslExtension(format: string, at: number, t: Moment): [string, number] | null {
  const c = format.charAt(at);
  const next = format.charAt(at + 1);
  if (c === 'T') return ['T', at + 1];
  if (c === 'z') return [formatOffset(t.offset, ':'), at + 1];
  if (c === '*' && next === 'z') return [formatOffset(t.offset, ':*'), at + 2];
  if (c === '*' && next === 'S') {
    const digits = pad(t.micro, 6).replace(/0+$/, '');
    return [`${pad(t.second, 2)}${digits === '' ? '' : `.${digits}`}`, at + 2];
  }
  if (c === '*' && next === 'f') {
    return [pad(t.micro, 6).replace(/0+$/, '') || '0', at + 2];
  }
  if (c === '4' && next === 'Y') return [pad(t.year, 4), at + 2];
  if (isDigit(c)) {
    let np = at;
    while (isDigit(format.charAt(np))) np++;
    const n = Number(format.slice(at, np));
    const unit = format.charAt(np);
    if (n <= 1024 && (unit === 'S' || unit === 'f')) {
      const digits = n > 0 ? fraction(t, n) : '';
      if (unit === 'f') return [digits, np + 1];
      return [`${pad(t.second, 2)}${digits === '' ? '' : `.${digits}`}`, np + 1];
    }
  }
  return null;
}

function dayOfYear(t: Moment): number {
  return t.days - daysFromCivil(t.year, 1, 1);
}

// glibc strftime in the C locale. cctz prints %Y and %F without padding the
// year; GoogleSQL's tests expect that.
const GLIBC_E = 'cCxXyY';
const GLIBC_O = 'deHIklmMSuUVwWy';
const GLIBC_COMPOSITE: Readonly<Record<string, string>> = {
  c: '%a %b %e %H:%M:%S %Y',
  D: '%m/%d/%y',
  F: '%Y-%m-%d',
  r: '%I:%M:%S %p',
  R: '%H:%M',
  T: '%H:%M:%S',
  x: '%m/%d/%y',
  X: '%H:%M:%S',
};

function glibcNumber(t: Moment, c: string): [number, number, string] | null {
  const hour12 = t.hour % 12 || 12;
  const iso = isoWeek(t.days);
  switch (c) {
    case 'C':
      return [Math.floor(t.year / 100), 2, '0'];
    case 'd':
      return [t.day, 2, '0'];
    case 'e':
      return [t.day, 2, ' '];
    case 'G':
      return [iso.year, 1, '0'];
    case 'g':
      return [iso.year % 100, 2, '0'];
    case 'H':
      return [t.hour, 2, '0'];
    case 'I':
      return [hour12, 2, '0'];
    case 'j':
      return [dayOfYear(t) + 1, 3, '0'];
    case 'k':
      return [t.hour, 2, ' '];
    case 'l':
      return [hour12, 2, ' '];
    case 'm':
      return [t.month, 2, '0'];
    case 'M':
      return [t.minute, 2, '0'];
    case 'S':
      return [t.second, 2, '0'];
    case 's':
      return [Number(t.epochSeconds), 1, '0'];
    case 'U':
      return [Math.floor((dayOfYear(t) + 7 - weekday(t.days)) / 7), 2, '0'];
    case 'u':
      return [weekday(t.days) || 7, 1, '0'];
    case 'V':
      return [iso.week, 2, '0'];
    case 'W':
      return [Math.floor((dayOfYear(t) + 7 - ((weekday(t.days) + 6) % 7)) / 7), 2, '0'];
    case 'w':
      return [weekday(t.days), 1, '0'];
    case 'y':
      return [t.year % 100, 2, '0'];
    case 'Y':
      return [t.year, 1, '0'];
    default:
      return null;
  }
}

function glibcText(t: Moment, c: string): string | null {
  switch (c) {
    case 'a':
      return (WEEKDAYS[weekday(t.days)] ?? '').slice(0, 3);
    case 'A':
      return WEEKDAYS[weekday(t.days)] ?? '';
    case 'b':
    case 'h':
      return (MONTHS[t.month - 1] ?? '').slice(0, 3);
    case 'B':
      return MONTHS[t.month - 1] ?? '';
    case 'p':
      return t.hour < 12 ? 'AM' : 'PM';
    case 'P':
      return t.hour < 12 ? 'am' : 'pm';
    case 'n':
      return '\n';
    case 't':
      return '\t';
    // GoogleSQL hands glibc a struct tm without a zone, so glibc prints the
    // server's own zone name, and Google servers run on Pacific time.
    case 'Z':
      return t.dst?.() ? 'PDT' : 'PST';
    default:
      return null;
  }
}

// One strftime element starting at the percent `start`. An element glibc does
// not know prints as written.
function glibcElement(format: string, start: number, t: Moment): [string, number] {
  let at = start + 1;
  let flags = '';
  while ('_-0^#'.includes(format.charAt(at)) && format.charAt(at) !== '')
    flags += format.charAt(at++);
  let width = 0;
  while (isDigit(format.charAt(at))) width = width * 10 + Number(format.charAt(at++));
  let modifier = '';
  if (format.charAt(at) === 'E' || format.charAt(at) === 'O') modifier = format.charAt(at++);
  const c = format.charAt(at);
  const bad: [string, number] = [format.slice(start, at + 1), c === '' ? at : at + 1];
  if (c === '') return bad;
  if (modifier === 'E' && !GLIBC_E.includes(c)) return bad;
  if (modifier === 'O' && !GLIBC_O.includes(c)) return bad;
  const upper = flags.includes('^');
  const fill = flags.includes('_') ? ' ' : flags.includes('0') ? '0' : undefined;
  const composite = GLIBC_COMPOSITE[c];
  if (composite !== undefined) {
    const text = strftime(composite, t);
    return [(upper ? text.toUpperCase() : text).padStart(width, fill ?? ' '), at + 1];
  }
  if (c === '%') return modifier === '' ? ['%', at + 1] : bad;
  if (c === 'z' && modifier === '') {
    // tm_gmtoff is 0 here too. Old glibc pads the sign and the number apart.
    if (flags.includes('-')) return ['+0', at + 1];
    const sign = '+'.padStart(width, fill === '0' ? '0' : ' ');
    return [sign + pad(0, Math.max(4, width), fill ?? '0'), at + 1];
  }
  const number = glibcNumber(t, c);
  if (number !== null) {
    const [value, digits, defaultFill] = number;
    if (flags.includes('-')) return [String(value), at + 1];
    return [pad(value, Math.max(digits, width), fill ?? defaultFill), at + 1];
  }
  let text = glibcText(t, c);
  if (text === null) return bad;
  if (flags.includes('#')) {
    text = c === 'p' || c === 'Z' ? text.toLowerCase() : text.toUpperCase();
  }
  if (upper) text = text.toUpperCase();
  return [text.padStart(width, fill ?? ' '), at + 1];
}

function strftime(format: string, t: Moment): string {
  let out = '';
  let i = 0;
  while (i < format.length) {
    const pct = format.indexOf('%', i);
    if (pct === -1) return out + format.slice(i);
    out += format.slice(i, pct);
    let j = pct;
    while (format.charAt(j) === '%') j++;
    out += '%'.repeat(Math.floor((j - pct) / 2));
    if ((j - pct) % 2 === 0) {
      i = j;
      continue;
    }
    if (j === format.length) return `${out}%`;
    const [text, next] = abslElement(format, j, t) ?? glibcElement(format, j - 1, t);
    out += text;
    i = next;
  }
  return out;
}

// A zone is on daylight time when its offset is above the lower of its
// January and July offsets that year, unless ICU names it standard time, as
// after a permanent change of offset mid-year. ICU's daylight names lag
// tzdata where daylight time became permanent, so they are not trusted.
function isDst(zone: string, us: bigint): boolean {
  try {
    if (offsetZone(zone) !== null) return false;
    const format = intlFormat(zone, 'longOffset');
    const { year } = moment(us, 0);
    const at = (month: number): number =>
      offsetSecondsAt(format, BigInt(daysFromCivil(year, month, 1)) * US_PER_DAY);
    if (offsetSecondsAt(format, us) <= Math.min(at(1), at(7))) return false;
    return !/Standard/.test(zoneNameAt(intlFormat(zone, 'long'), us));
  } catch {
    return false;
  }
}

/**
 * FORMAT_<kind>. `us` is days * 86400e6 for a DATE, microseconds since
 * midnight for a TIME, the wall time as epoch microseconds for a DATETIME and
 * the instant for a TIMESTAMP, which prints at `offsetSeconds` from UTC in
 * `zone`.
 */
export function formatDateTime(
  kind: DateTimeKind,
  format: string,
  us: bigint,
  offsetSeconds = 0,
  zone = 'UTC',
): string {
  // Sub-minute offsets (local mean time before 1884) print truncated to the
  // minute, as GetNormalizedTimeZone does.
  const offset = offsetSeconds - (offsetSeconds % 60);
  const t = moment(us + BigInt(offset) * US_PER_SECOND, offset);
  t.dst = () => isDst(zone, us);
  const expanded = expandZQJ(sanitize(format, FORMAT_ESCAPED[kind]), t, kind !== 'TIME');
  return strftime(expanded, t);
}

// --- PARSE ------------------------------------------------------------------

// Elements each type rejects (ValidateDateFormat and friends).
const PARSE_INVALID: Record<DateTimeKind, string> = {
  DATE: 'cHIklMPpRrSsTXZz',
  TIME: 'AaBbhCcDdeFGgjmsUuVWwxYyZz',
  DATETIME: 'Zz',
  TIMESTAMP: '',
};

export class DateTimeParseError extends Error {}

const fail = (message: string): never => {
  throw new DateTimeParseError(message);
};

function validateParseFormat(format: string, kind: DateTimeKind): void {
  const invalid = PARSE_INVALID[kind];
  const bad = (c: string): boolean => c !== '' && invalid.includes(c);
  const reject = (element: string): never =>
    fail(`Invalid format: %${element} is not allowed for the ${kind} type.`);
  const end = format.length;
  let cur = 0;
  while (cur !== end) {
    while (cur !== end && format.charAt(cur) !== '%') cur++;
    const percent = cur;
    while (cur !== end && format.charAt(cur) === '%') cur++;
    if (cur === end || (cur - percent) % 2 === 0) continue;
    if (bad(format.charAt(cur))) reject(format.charAt(cur));
    const prev = cur;
    const c = format.charAt(cur);
    if ((c !== 'E' && c !== 'O') || ++cur === end) continue;
    if (c === 'E') {
      const at = format.charAt(cur);
      let hit = bad(at);
      if (!hit && bad('S') && (at === '*' || isDigit(at)) && ++cur !== end) {
        hit = format.charAt(cur) === 'S';
      }
      if (!hit && bad('Y') && format.charAt(cur) === '4' && ++cur !== end) {
        hit = format.charAt(cur) === 'Y';
      }
      if (hit) reject(format.slice(prev, cur + 1));
    } else if (bad(format.charAt(cur))) {
      reject(`O${format.charAt(cur)}`);
    }
  }
}

// GoogleSQL's ToStringLiteral.
function stringLiteral(s: string): string {
  const quote = s.includes('"') && !s.includes("'") ? "'" : '"';
  const escapes: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };
  const body = [...s]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      if (ch === '\\' || ch === quote) return `\\${ch}`;
      if (escapes[ch] !== undefined) return escapes[ch];
      return code < 0x20 || code === 0x7f ? `\\x${code.toString(16).padStart(2, '0')}` : ch;
    })
    .join('');
  return `${quote}${body}${quote}`;
}

interface ParseElement {
  fmt: string;
  /** Index in the input where the element's text starts. */
  data: number;
  position: number;
  value?: number;
}

interface Tm {
  /** Years since 1900, as struct tm keeps them. */
  year: number;
  mon: number;
  mday: number;
  hour: number;
  min: number;
  sec: number;
  wday: number;
}

class Parser {
  readonly text: string;
  readonly tm: Tm = { year: 70, mon: 0, mday: 1, hour: 0, min: 0, sec: 0, wday: 4 };

  constructor(text: string) {
    this.text = text;
  }

  // GoogleSQL's ParseInt: an optional '-' that counts toward the width.
  int(d: number | null, maxWidth: number, min: number, max: number): [number, number] | null {
    if (d === null || d >= this.text.length || maxWidth <= 0) return null;
    let width = maxWidth;
    let neg = false;
    if (this.text.charAt(d) === '-') {
      neg = true;
      if (--width === 0) return null;
      d++;
    }
    const begin = d;
    let value = 0;
    while (d < this.text.length && isDigit(this.text.charAt(d))) {
      value = value * 10 + Number(this.text.charAt(d++));
      if (--width === 0) break;
    }
    if (d === begin || (neg && value === 0)) return null;
    const v = neg ? -value : value;
    return v >= min && v <= max ? [v, d] : null;
  }

  spaces(d: number | null): number | null {
    if (d === null) return null;
    while (isSpace(this.text.charAt(d))) d++;
    return d;
  }

  // glibc strptime's get_number: skips spaces, stops before a digit that
  // would pass `max`.
  number(d: number, min: number, max: number, width: number): [number, number] | null {
    d = this.spaces(d) ?? d;
    if (!isDigit(this.text.charAt(d))) return null;
    let value = 0;
    let n = width;
    do {
      value = value * 10 + Number(this.text.charAt(d++));
    } while (--n > 0 && value * 10 <= max && isDigit(this.text.charAt(d)));
    return value >= min && value <= max ? [value, d] : null;
  }

  name(d: number, names: readonly string[]): [number, number] | null {
    let best: [number, number] | null = null;
    names.forEach((full, k) => {
      for (const candidate of [full, full.slice(0, 3)]) {
        const piece = this.text.slice(d, d + candidate.length);
        if (
          piece.toLowerCase() === candidate.toLowerCase() &&
          (best === null || best[1] < d + candidate.length)
        ) {
          best = [k, d + candidate.length];
        }
      }
    });
    return best;
  }

  // glibc strptime in the C locale, for the elements GoogleSQL hands to it.
  strptime(format: string, d: number): number | null {
    let f = 0;
    let at: number | null = d;
    while (f < format.length && at !== null) {
      const c = format.charAt(f);
      if (isSpace(c)) {
        at = this.spaces(at);
        f++;
        continue;
      }
      if (c !== '%') {
        if (this.text.charAt(at) !== c) return null;
        at++;
        f++;
        continue;
      }
      f++;
      while ('-_0^#'.includes(format.charAt(f)) && format.charAt(f) !== '') f++;
      while (isDigit(format.charAt(f))) f++;
      let e = format.charAt(f++);
      if (e === 'E') {
        e = format.charAt(f++);
        if (!'cCxXyY'.includes(e) || e === '') return null;
      } else if (e === 'O') {
        e = format.charAt(f++);
        if (!'bBhdeHmMSy'.includes(e) || e === '') return null;
      }
      at = this.strptimeElement(e, at);
    }
    return at;
  }

  strptimeElement(e: string, d: number): number | null {
    const tm = this.tm;
    const num = (
      min: number,
      max: number,
      width: number,
      set: (v: number) => void,
    ): number | null => {
      const r = this.number(d, min, max, width);
      if (r === null) return null;
      set(r[0]);
      return r[1];
    };
    const composite = GLIBC_COMPOSITE[e];
    if (composite !== undefined && e !== 'r') return this.strptime(composite, d);
    switch (e) {
      case '%':
        return this.text.charAt(d) === '%' ? d + 1 : null;
      case 'a':
      case 'A': {
        const r = this.name(d, WEEKDAYS);
        if (r === null) return null;
        tm.wday = r[0];
        return r[1];
      }
      case 'b':
      case 'B':
      case 'h': {
        const r = this.name(d, MONTHS);
        if (r === null) return null;
        tm.mon = r[0];
        return r[1];
      }
      case 'd':
      case 'e':
        return num(1, 31, 2, (v) => {
          tm.mday = v;
        });
      case 'H':
      case 'k':
        return num(0, 23, 2, (v) => {
          tm.hour = v;
        });
      case 'm':
        return num(1, 12, 2, (v) => {
          tm.mon = v - 1;
        });
      case 'M':
        return num(0, 59, 2, (v) => {
          tm.min = v;
        });
      case 'S':
        return num(0, 61, 2, (v) => {
          tm.sec = v;
        });
      case 'u':
        return num(1, 7, 1, (v) => {
          tm.wday = v % 7;
        });
      case 'w':
        return num(0, 6, 1, (v) => {
          tm.wday = v;
        });
      case 'y':
        return num(0, 99, 2, (v) => {
          tm.year = v >= 69 ? v : v + 100;
        });
      case 'Y':
        return num(0, 9999, 4, (v) => {
          tm.year = v - 1900;
        });
      default:
        return null;
    }
  }
}

// [UTC]+/-H[H][[:]MM], within 14 hours: minutes east of UTC, or null.
function offsetZone(zone: string): number | null {
  const m = /^(?:UTC)?([+-])(\d{1,2})(?::?(\d{1,2}))?$/.exec(zone);
  if (m === null) return null;
  const h = Number(m[2]);
  const min = Number(m[3] ?? 0);
  if (h > 14 || min > 59 || h * 60 + min > 14 * 60) fail(`Invalid time zone: ${zone}`);
  return (m[1] === '-' ? -1 : 1) * (h * 60 + min);
}

// absl looks a zone name up by exact case; Intl ignores case and returns the
// canonical name.
const intlFormats = new Map<string, Intl.DateTimeFormat>();

function intlFormat(zone: string, timeZoneName: 'long' | 'longOffset'): Intl.DateTimeFormat {
  // Intl ignores case, so this holds at most one entry per zone it knows.
  const key = `${timeZoneName} ${zone.toLowerCase()}`;
  let format = intlFormats.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName });
    intlFormats.set(key, format);
  }
  return format;
}

function zoneFormat(zone: string): Intl.DateTimeFormat {
  if (zone === '') fail('Invalid empty time zone');
  let format: Intl.DateTimeFormat;
  try {
    format = intlFormat(zone, 'longOffset');
  } catch {
    return fail(`Invalid time zone: ${zone}`);
  }
  const resolved = format.resolvedOptions().timeZone;
  if (resolved !== zone && resolved.toLowerCase() === zone.toLowerCase()) {
    fail(`Invalid time zone: ${zone}`);
  }
  return format;
}

const zoneNameAt = (format: Intl.DateTimeFormat, us: bigint): string =>
  format.formatToParts(Number(us / 1000n)).find((p) => p.type === 'timeZoneName')?.value ?? '';

function offsetSecondsAt(format: Intl.DateTimeFormat, us: bigint): number {
  const name = zoneNameAt(format, us);
  const m = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(name);
  if (m === null) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0));
}

// absl TimeZone::At(civil).pre: in a fold or a gap, the instant read with the
// offset in effect before the transition.
function fromZone(civilUs: bigint, zone: string): bigint {
  const format = zoneFormat(zone);
  const at = (offset: number): bigint => civilUs - BigInt(offset) * US_PER_SECOND;
  const before = offsetSecondsAt(format, civilUs - US_PER_DAY);
  const after = offsetSecondsAt(format, civilUs + US_PER_DAY);
  if (before === after || offsetSecondsAt(format, at(before)) === before) return at(before);
  return offsetSecondsAt(format, at(after)) === after ? at(after) : at(before);
}

const offsetText = (minutes: number): string =>
  `${minutes < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(minutes) / 60), 2)}:${pad(Math.abs(minutes) % 60, 2)}`;

function weekNumberBounds(year: number, element: string): [number, number] {
  const jan1 = weekday(daysFromCivil(year, 1, 1)) + 1;
  const first = (element === 'U' ? jan1 === 1 : jan1 === 2) ? 1 : 0;
  let jan1Integer = jan1;
  let firstDayOfWeek: number;
  if (element === 'U') {
    firstDayOfWeek = 8;
    if (jan1Integer === 1) jan1Integer = 8;
  } else {
    firstDayOfWeek = 9;
    if (jan1Integer <= 2) jan1Integer += 7;
  }
  const weekZeroDays = firstDayOfWeek - jan1Integer;
  return [first, (isLeap(year) ? 366 : 365) - weekZeroDays > 364 ? 53 : 52];
}

function daysInIsoYear(isoYear: number): number {
  const p = (y: number): number =>
    (y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400)) % 7;
  return (52 + (p(isoYear) === 4 || p(isoYear - 1) === 3 ? 1 : 0)) * 7;
}

interface DateContext {
  lastYear: number;
  lastMonth: number;
  lastMday: number;
  nonIso: boolean;
  elements: ParseElement[];
}

// Port of UpdateYearMonthDayIfNeeded: day of year, week and ISO elements.
function resolveDate(
  date: [number, number, number],
  ctx: DateContext,
  parser: Parser,
): [number, number, number] {
  let weekdayIdx = -1;
  let isoYearIdx = -1;
  let doyIdx = -1;
  let weekIdx = -1;
  let isoWeekIdx = -1;
  let isoDoyIdx = -1;
  ctx.elements.forEach((e, idx) => {
    if ('Aauw'.includes(e.fmt)) weekdayIdx = idx;
    else if (e.fmt === 'G' || e.fmt === 'g') isoYearIdx = idx;
    else if (e.fmt === 'J') isoDoyIdx = idx;
    else if (e.fmt === 'j') doyIdx = idx;
    else if (e.fmt === 'U' || e.fmt === 'W') weekIdx = idx;
    else if (e.fmt === 'V') isoWeekIdx = idx;
  });
  if (ctx.elements.length === 0) return date;
  if (ctx.nonIso) {
    isoYearIdx = -1;
    isoWeekIdx = -1;
    isoDoyIdx = -1;
  }
  const pick = (week: number, doy: number): [number, number, number] => {
    if (doy >= 0) {
      return doy > week || weekdayIdx === -1 ? [-1, doy, -1] : [week, -1, weekdayIdx];
    }
    return [week, -1, week === -1 ? -1 : weekdayIdx];
  };
  const at = (idx: number): ParseElement | undefined => (idx >= 0 ? ctx.elements[idx] : undefined);
  const outOfRange = ([y, m, d]: [number, number, number]): never =>
    fail(`Out-of-range datetime field in parsing function; year: ${y}, month: ${m}, day: ${d}`);
  const valid = (ymd: [number, number, number]): [number, number, number] => {
    const [y, m, d] = ymd;
    return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m) ? ymd : outOfRange(ymd);
  };

  const isoYearElement = at(isoYearIdx);
  if (isoYearElement !== undefined) {
    const [week, doy, wd] = pick(isoWeekIdx, isoDoyIdx);
    const raw =
      parser.int(
        isoYearElement.data,
        isoYearElement.fmt === 'G' ? 20 : 2,
        0,
        isoYearElement.fmt === 'G' ? 99999 : 99,
      )?.[0] ?? 0;
    const isoYear = isoYearElement.fmt === 'G' ? raw : raw + (raw <= 68 ? 2000 : 1900);
    // The Monday of ISO week 1.
    let days = daysFromCivil(isoYear, 1, 5) - 1;
    days -= (weekday(days) + 6) % 7;
    const weekElement = at(week);
    if (weekElement !== undefined) {
      const isoWeekNumber = parser.int(weekElement.data, 2, 1, 53)?.[0] ?? 1;
      if (isoWeekNumber === 53 && daysInIsoYear(isoYear) < 371) {
        fail(`Invalid ISO week ${isoWeekNumber} specified for ISO year ${isoYear}`);
      }
      days += 7 * (isoWeekNumber - 1) + (wd >= 0 ? (parser.tm.wday + 6) % 7 : 0);
      return valid(civilFromDays(days));
    }
    const doyElement = at(doy);
    if (doyElement?.value !== undefined) {
      if (doyElement.value > 364 && doyElement.value > daysInIsoYear(isoYear)) {
        fail(
          `ISO Year ${isoYear} has ${daysInIsoYear(isoYear)} days, but the specified day of year was ${doyElement.value}`,
        );
      }
      days += doyElement.value - 1;
    }
    return valid(civilFromDays(days));
  }

  const [week, doy, wd] = pick(weekIdx, doyIdx);
  let [year, month, mday] = date;
  let days: number;
  let position: number;
  const weekElement = at(week);
  const doyElement = at(doy);
  if (weekElement?.value !== undefined) {
    const [first, last] = weekNumberBounds(year, weekElement.fmt);
    if (weekElement.value < first || weekElement.value > last) {
      fail(`Week number ${weekElement.value} is invalid for year ${year}`);
    }
    const start = weekElement.fmt === 'U' ? 0 : 1;
    const jan1 = daysFromCivil(year, 1, 1);
    days = jan1 + ((start - weekday(jan1) + 7) % 7) + 7 * (weekElement.value - 1);
    if (wd >= 0) days += (parser.tm.wday - start + 7) % 7;
    position = weekElement.position;
  } else if (doyElement?.value !== undefined) {
    if (doyElement.value === 366 && !isLeap(year)) {
      fail(`Year ${year} has 365 days, but the specified day of year was 366`);
    }
    days = daysFromCivil(year, 1, 1) + doyElement.value - 1;
    position = doyElement.position;
  } else {
    return date;
  }
  const [y, m, d] = civilFromDays(days);
  if (ctx.lastYear < position) year = y;
  if (ctx.lastMonth < position) month = m;
  if (ctx.lastMday < position) mday = d;
  return valid([year, month, mday]);
}

interface Parsed {
  /** Epoch microseconds of the parsed fields read as UTC, offset applied. */
  us: bigint;
  /** True when the text fixed the instant: %s, %z, %Ez, or a %Z offset. */
  absolute: boolean;
}

// Port of GoogleSQL's ParseTime, microsecond precision, parse_version2 on.
function parseTime(formatIn: string, textIn: string): Parsed {
  const text = textIn.endsWith('\0') ? textIn.slice(0, -1) : textIn;
  const format = formatIn.endsWith('\0') ? formatIn.slice(0, -1) : formatIn;
  const p = new Parser(text);
  const tm = p.tm;
  const end = text.length;
  const endFmt = format.length;
  const ctx: DateContext = {
    lastYear: -1,
    lastMonth: -1,
    lastMday: -1,
    nonIso: false,
    elements: [],
  };
  let data: number | null = p.spaces(0);
  let sub = 0n;
  let offsetMinutes = 0;
  let sawOffset = false;
  let zone: string | undefined;
  let twelveHour = false;
  let afternoon = false;
  let percentS: number | undefined;
  let century = 0;
  let useCentury = false;
  let explicitCentury = false;
  let position = 0;
  let f = 0;

  const take = (r: [number, number] | null, set: (v: number) => void): number | null => {
    if (r === null) return null;
    set(r[0]);
    return r[1];
  };
  const meridian = (d: number | null): number | null => {
    if (d === null || end - d < 2) return null;
    const two = text.slice(d, d + 2).toUpperCase();
    if (two !== 'AM' && two !== 'PM') return null;
    afternoon = two === 'PM';
    return d + 2;
  };
  const twelve = (d: number | null): number | null =>
    take(p.int(p.spaces(d), 2, 1, 12), (v) => {
      tm.hour = v % 12;
      twelveHour = true;
    });
  const subseconds = (d: number | null, maxDigits: number): number | null => {
    if (d === null || text.charAt(d) !== '.') return d;
    let at = d + 1;
    let digits = '';
    while (at < end && isDigit(text.charAt(at)) && (maxDigits === 0 || at - d - 1 < maxDigits)) {
      digits += text.charAt(at++);
    }
    if (digits === '') return null;
    sub = BigInt(digits.slice(0, 6).padEnd(6, '0'));
    return at;
  };
  const offset = (d: number | null, sep: string): number | null => {
    if (d === null) return null;
    const sign = text.charAt(d);
    if (sign !== '+' && sign !== '-') return null;
    const h = p.int(d + 1, 2, 0, 23);
    if (h === null || h[1] - (d + 1) !== 2) return null;
    let next = h[1];
    let at = next;
    if (sep !== '' && text.charAt(at) === sep) at++;
    const m = p.int(at, 2, 0, 59);
    let minutes = 0;
    if (m !== null && m[1] - at === 2) {
      next = m[1];
      minutes = m[0];
    }
    offsetMinutes = (sign === '-' ? -1 : 1) * (h[0] * 60 + minutes);
    if (Math.abs(offsetMinutes) > 14 * 60) {
      fail(`Timezone offset out of valid range -14:00 to +14:00: ${offsetText(offsetMinutes)}`);
    }
    sawOffset = true;
    zone = undefined;
    return next;
  };
  const yearElement = (d: number, nextIsPercent: boolean): number | null => {
    const r = nextIsPercent ? p.int(d, 4, 0, 9999) : p.int(d, 5, 0, 10000);
    useCentury = false;
    explicitCentury = false;
    ctx.lastYear = position;
    ctx.nonIso = true;
    return take(r, (v) => {
      tm.year = v - 1900;
    });
  };
  const centuryElement = (d: number, nextIsPercent: boolean): number | null => {
    const r = nextIsPercent ? p.int(d, 2, 0, 99) : p.int(d, 3, 0, 100);
    if (r !== null) {
      century = r[0];
      if (!useCentury) tm.year = 0;
    }
    useCentury = true;
    explicitCentury = true;
    ctx.lastYear = position;
    ctx.nonIso = true;
    return r?.[1] ?? null;
  };
  const shortYear = (d: number): number | null => {
    const r = p.int(d, 2, 0, 99);
    if (r !== null) {
      tm.year = r[0];
      if (!explicitCentury) century = r[0] < 69 ? 20 : 19;
    }
    useCentury = true;
    ctx.nonIso = true;
    ctx.lastYear = position;
    return r?.[1] ?? null;
  };
  const allDateParts = (): void => {
    ctx.nonIso = true;
    ctx.lastYear = position;
    ctx.lastMonth = position;
    ctx.lastMday = position;
  };
  const element = (fmt: string, d: number, value?: [number, number] | null): number | null => {
    const e: ParseElement = { fmt, data: d, position };
    ctx.elements.push(e);
    if (value === undefined) return d;
    if (value === null) return null;
    e.value = value[0];
    return value[1];
  };

  while (data !== null && data < end && f < endFmt) {
    const fc = format.charAt(f);
    if (isSpace(fc)) {
      data = p.spaces(data);
      while (++f < endFmt && isSpace(format.charAt(f)));
      continue;
    }
    if (fc !== '%') {
      if (text.charAt(data) !== fc) {
        const index = Buffer.byteLength(text.slice(0, data));
        fail(
          `Mismatch between format character '${fc}' and string character '${text.charAt(data)}' at string index: ${index} with format: '${format}'`,
        );
      }
      data++;
      f++;
      continue;
    }
    const percent = f;
    if (++f === endFmt) fail("Format string cannot end with a single '%'");
    position++;
    const d: number = data;
    const c = format.charAt(f++);
    const nextIsPercent = format.charAt(f) === '%';
    let strptime = false;
    switch (c) {
      case 'Y':
        data = yearElement(d, nextIsPercent);
        break;
      case 'C':
        data = centuryElement(d, nextIsPercent);
        break;
      case 'm':
        data = take(p.int(d, 2, 1, 12), (v) => {
          tm.mon = v - 1;
        });
        ctx.lastMonth = position;
        ctx.nonIso = true;
        break;
      case 'd':
        data = take(p.int(d, 2, 1, 31), (v) => {
          tm.mday = v;
        });
        ctx.lastMday = position;
        ctx.nonIso = true;
        break;
      case 'H':
        data = take(p.int(d, 2, 0, 23), (v) => {
          tm.hour = v;
        });
        twelveHour = false;
        break;
      case 'M':
        data = take(p.int(d, 2, 0, 59), (v) => {
          tm.min = v;
        });
        break;
      case 'S':
        data = take(p.int(d, 2, 0, 60), (v) => {
          tm.sec = v;
        });
        break;
      case 'Q':
        data = take(p.int(d, 1, 1, 4), (v) => {
          tm.mon = (v - 1) * 3;
          tm.mday = 1;
        });
        ctx.nonIso = true;
        ctx.lastMonth = position;
        ctx.lastMday = position;
        break;
      case 'P':
      case 'p':
        data = meridian(d);
        break;
      case 'r':
        data = twelve(d);
        data = data !== null && text.charAt(data) === ':' ? data + 1 : null;
        data = take(p.int(data, 2, 0, 59), (v) => {
          tm.min = v;
        });
        data = data !== null && text.charAt(data) === ':' ? data + 1 : null;
        data = take(p.int(data, 2, 0, 60), (v) => {
          tm.sec = v;
        });
        data = meridian(p.spaces(data));
        break;
      case 'c':
        allDateParts();
        twelveHour = false;
        strptime = true;
        break;
      case 'R':
      case 'T':
      case 'X':
        twelveHour = false;
        strptime = true;
        break;
      case 'y':
        data = shortYear(d);
        break;
      case 'z':
        data = offset(d, '');
        sawOffset = true;
        break;
      case 'Z': {
        let at = d;
        while (at < end && !isSpace(text.charAt(at))) at++;
        const name = text.slice(d, at);
        data = name === '' ? null : at;
        const fixed = offsetZone(name);
        if (fixed === null) {
          zoneFormat(name);
          zone = name;
        } else {
          zone = undefined;
          offsetMinutes = fixed;
        }
        sawOffset = fixed !== null;
        if (fixed === null) offsetMinutes = 0;
        break;
      }
      case 's': {
        const r = p.int(d, 12, Number(MIN_US / 1000n), Number((END_US - 1n) / 1000n));
        data = take(r, (v) => {
          percentS = v;
        });
        allDateParts();
        break;
      }
      case 'E': {
        const e = format.charAt(f);
        const e2 = format.charAt(f + 1);
        if (e === 'z') {
          f++;
          if (text.charAt(d) === 'Z') {
            offsetMinutes = 0;
            sawOffset = true;
            zone = undefined;
            data = d + 1;
          } else {
            data = offset(d, ':');
            sawOffset = true;
          }
          break;
        }
        if (e === 'Y' || e === 'y' || e === 'C') {
          f++;
          const beforePercent = format.charAt(f) === '%';
          data =
            e === 'Y'
              ? yearElement(d, beforePercent)
              : e === 'y'
                ? shortYear(d)
                : centuryElement(d, beforePercent);
          break;
        }
        if (e === '*' && e2 === 'S') {
          f += 2;
          data = subseconds(
            take(p.int(d, 2, 0, 60), (v) => {
              tm.sec = v;
            }),
            0,
          );
          break;
        }
        if (e === '4' && e2 === 'Y') {
          f += 2;
          const r = p.int(d, 4, 0, 9999);
          data = r !== null && r[1] - d === 4 ? r[1] : null;
          if (data !== null && r !== null) tm.year = r[0] - 1900;
          useCentury = false;
          ctx.nonIso = true;
          ctx.lastYear = position;
          break;
        }
        if (isDigit(e)) {
          const digits = /^\d{1,2}/.exec(format.slice(f))?.[0] ?? '';
          const n = Number(digits);
          if (n <= 6 && format.charAt(f + digits.length) === 'S') {
            f += digits.length + 1;
            data = take(p.int(d, 2, 0, 60), (v) => {
              tm.sec = v;
            });
            if (n > 0) data = subseconds(data, n);
            break;
          }
        }
        if (e === 'c' || e === 'X') twelveHour = false;
        if (f < endFmt) f++;
        strptime = true;
        break;
      }
      case 'I':
      case 'l':
        data = twelve(d);
        break;
      case 'O': {
        const o = format.charAt(f);
        if (o === 'H') twelveHour = false;
        if (o === 'I') {
          f++;
          data = twelve(d);
          break;
        }
        if (o === 'u' || o === 'w') {
          f++;
          data = element(o, d);
          data = take(o === 'u' ? p.int(d, 1, 1, 7) : p.int(d, 1, 0, 6), (v) => {
            tm.wday = v;
          });
          break;
        }
        if (o === 'U' || o === 'V' || o === 'W') {
          f++;
          if (o === 'U') ctx.nonIso = true;
          data = element(o, d, o === 'V' ? p.int(d, 2, 1, 53) : p.int(d, 2, 0, 53));
          break;
        }
        if (f < endFmt) f++;
        strptime = true;
        break;
      }
      case 'D':
      case 'F':
      case 'x':
        allDateParts();
        strptime = true;
        break;
      case 'B':
      case 'b':
      case 'h':
        ctx.nonIso = true;
        ctx.lastMonth = position;
        strptime = true;
        break;
      case 'e':
        ctx.nonIso = true;
        ctx.lastMday = position;
        strptime = true;
        break;
      case 'U':
      case 'W':
        ctx.nonIso = true;
        data = element(c, d, p.int(d, 2, 0, 53));
        break;
      case 'V':
        data = element(c, d, p.int(d, 2, 1, 53));
        break;
      case 'A':
      case 'a':
      case 'u':
      case 'w':
        element(c, d);
        strptime = true;
        break;
      case 'J':
        data = element(c, d, p.int(d, 3, 1, 371));
        break;
      case 'j':
        ctx.nonIso = true;
        data = element(c, d, p.int(d, 3, 1, 366));
        break;
      case 't':
      case 'n':
        data = p.spaces(d);
        break;
      case 'g':
        data = element(c, d, p.int(d, 2, 0, 99));
        break;
      case 'G':
        data = element(c, d, p.int(d, 20, 0, 99999));
        break;
      default:
        strptime = true;
    }
    if (strptime) data = p.strptime(format.slice(percent, f), d);
  }

  if (twelveHour && afternoon) tm.hour += 12;
  data = p.spaces(data);
  while (f < endFmt && (isSpace(format.charAt(f)) || format.charAt(f) === '%')) {
    if (isSpace(format.charAt(f))) {
      f++;
      continue;
    }
    if (++f === endFmt) fail("Format string cannot end with a single '%'");
    if (format.charAt(f) !== 'n' && format.charAt(f) !== 't') {
      f--;
      break;
    }
    f++;
  }
  if (data !== end || f !== endFmt) fail(`Failed to parse input string ${stringLiteral(textIn)}`);

  const invalid = (): never => fail('Invalid result from parsing function');
  if (percentS !== undefined) {
    const us = BigInt(percentS) * US_PER_SECOND;
    return us >= MIN_US && us < END_US ? { us, absolute: true } : invalid();
  }
  if (tm.sec === 60) {
    tm.sec = 59;
    sub = US_PER_SECOND;
  }
  let year = tm.year + 1900;
  if (useCentury) year += century * 100 - 1900;
  const [y, month, mday] = resolveDate([year, tm.mon + 1, tm.mday], ctx, p);
  if (mday > daysInMonth(y, month) || tm.hour > 23 || tm.sec > 59) {
    fail('Out-of-range datetime field in parsing function');
  }
  const us =
    BigInt(daysFromCivil(y, month, mday)) * US_PER_DAY +
    BigInt(tm.hour * 3600 + tm.min * 60 + tm.sec - offsetMinutes * 60) * US_PER_SECOND +
    sub;
  const utc = zone === undefined ? us : fromZone(us, zone);
  return utc >= MIN_US && utc < END_US
    ? { us: utc, absolute: sawOffset || zone !== undefined }
    : invalid();
}

function civilText(us: bigint): string {
  const t = moment(us, 0);
  return `${pad(t.year, 4)}-${pad(t.month, 2)}-${pad(t.day, 2)} ${pad(t.hour, 2)}:${pad(t.minute, 2)}:${pad(t.second, 2)}.${pad(t.micro, 6)}`;
}

/**
 * PARSE_<kind>, as text DuckDB casts to the type. A TIMESTAMP is the UTC
 * instant with `+00`, or the bare wall time for the caller to place in the
 * default zone.
 */
export function parseDateTime(kind: DateTimeKind, format: string, text: string): string {
  validateParseFormat(format, kind);
  const parsed = parseTime(format, text);
  const civil = civilText(parsed.us);
  switch (kind) {
    case 'DATE':
      return civil.slice(0, 10);
    case 'TIME':
      return civil.slice(11);
    case 'DATETIME':
      return civil;
    case 'TIMESTAMP':
      return parsed.absolute ? `${civil}+00` : civil;
  }
}
