import type { Token } from '../tokenize.ts';
import type { CallHandler, RewriteCtx } from './context.ts';
import {
  extractStringLiteral,
  findMatchingClose,
  findTopLevelComma,
  hasCaptureGroup,
  rewriteRegexpReplace,
  rewriteWholeArg,
  skipWhitespace,
  splitCallArgs,
  wrapCall,
} from './helpers.ts';

// BQ: returns first capture group if the pattern has one, else the whole
// match. DuckDB returns the whole match unless an explicit group index is
// given — append `, 1` when the pattern literal has a capture group.
function regexpExtract(c: RewriteCtx): number {
  const { tokens, parenIdx, endIdx, out, tr } = c;
  const close = findMatchingClose(tokens, parenIdx, endIdx);
  const commaIdx = findTopLevelComma(tokens, parenIdx + 1, close);
  if (commaIdx !== null) {
    const trailingCommaIdx = findTopLevelComma(tokens, commaIdx + 1, close);
    if (trailingCommaIdx === null) {
      const patternIdx = skipWhitespace(tokens, commaIdx + 1, close);
      const patternTok = patternIdx !== null ? tokens[patternIdx] : undefined;
      const patternValue = extractStringLiteral(patternTok);
      if (patternValue !== null && hasCaptureGroup(patternValue)) {
        out.push(`regexp_extract(${tr(parenIdx + 1, close)}, 1)`);
        return close + 1;
      }
    }
  }
  out.push(`regexp_extract(${tr(parenIdx + 1, close)})`);
  return close + 1;
}

// BQ CONCAT propagates NULL; DuckDB concat() skips NULLs. `||` propagates
// correctly but constant-folds all-NULL to an untyped NULL — cast to VARCHAR
// to keep the STRING result type.
function concat(c: RewriteCtx): number {
  const close = findMatchingClose(c.tokens, c.parenIdx, c.endIdx);
  const args = splitCallArgs(c, close);
  c.out.push(`CAST((${args.join(' || ')}) AS VARCHAR)`);
  return close + 1;
}

function genUuid(c: RewriteCtx): number {
  const close = findMatchingClose(c.tokens, c.parenIdx, c.endIdx);
  c.out.push('CAST(uuid() AS VARCHAR)');
  return close + 1;
}

// CAST(x AS STRING) goes through a macro that prints a NUMERIC as BigQuery
// does. A cast to any other type passes through.
function castToString(passThrough: string, macro: string): CallHandler {
  return (c: RewriteCtx): number => {
    const { tokens, i, parenIdx, endIdx, out, tr } = c;
    const close = findMatchingClose(tokens, parenIdx, endIdx);
    let depth = 0;
    let asIdx: number | null = null;
    for (let j = parenIdx + 1; j < close; j += 1) {
      const t = tokens[j] as Token;
      if (t.kind === 'punctuation' && '([{'.includes(t.value)) depth += 1;
      else if (t.kind === 'punctuation' && ')]}'.includes(t.value)) depth -= 1;
      else if (depth === 0 && t.kind === 'identifier' && t.value.toUpperCase() === 'AS') asIdx = j;
    }
    const target = tokens
      .slice(asIdx === null ? close : asIdx + 1, close)
      .filter((t) => !['whitespace', 'line-comment', 'block-comment'].includes(t.kind));
    if (
      asIdx === null ||
      target.length !== 1 ||
      target[0]?.value.replace(/`/g, '').toUpperCase() !== 'STRING'
    ) {
      out.push(passThrough);
      return i + 1;
    }
    out.push(`${macro}(${tr(parenIdx + 1, asIdx).trim()})`);
    return close + 1;
  };
}

export const stringHandlers: ReadonlyArray<[string, CallHandler]> = [
  ['CAST', castToString('CAST', 'bq_cast_string')],
  ['SAFE_CAST', castToString('try_cast', 'bq_safe_cast_string')],
  // BQ NORMALIZE_AND_CASEFOLD = lower(nfc_normalize(...)).
  ['NORMALIZE_AND_CASEFOLD', (c) => wrapCall(c, 'lower(nfc_normalize')],
  ['REGEXP_REPLACE', rewriteRegexpReplace],
  ['REGEXP_EXTRACT', regexpExtract],
  // BQ TO_HEX is lowercase; DuckDB to_hex is uppercase.
  ['TO_HEX', (c) => rewriteWholeArg(c, (x) => `lower(to_hex(${x}))`)],
  // BQ hash fns return BYTES (raw digest); DuckDB returns a hex string — wrap
  // in unhex() so the result is BYTES and TO_HEX behaves as in BQ.
  ['MD5', (c) => rewriteWholeArg(c, (x) => `unhex(md5(${x}))`)],
  ['SHA1', (c) => rewriteWholeArg(c, (x) => `unhex(sha1(${x}))`)],
  ['SHA256', (c) => rewriteWholeArg(c, (x) => `unhex(sha256(${x}))`)],
  // DuckDB has no SHA-512; bq_sha512 is registered by createDb and returns BYTES.
  ['SHA512', (c) => rewriteWholeArg(c, (x) => `bq_sha512(${x})`)],
  ['CONCAT', concat],
  // BQ GENERATE_UUID() returns a STRING; DuckDB uuid() returns a UUID value.
  ['GENERATE_UUID', genUuid],
];
