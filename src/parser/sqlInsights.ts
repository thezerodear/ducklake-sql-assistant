export interface CteDefinition {
  name: string;
  columns: string[];
}

export interface JoinTableRef {
  table: string;
  alias?: string;
}

export interface JoinOnContext {
  right: JoinTableRef;
  left: JoinTableRef[];
}

const RESERVED_ALIAS_KEYWORDS = new Set([
  'on', 'where', 'join', 'left', 'right', 'inner', 'full', 'outer', 'cross',
  'natural', 'semi', 'anti', 'asof', 'positional', 'group', 'order', 'limit',
  'offset', 'using', 'set', 'values', 'select', 'union', 'intersect', 'except',
  'having', 'qualify', 'window', 'from', 'into', 'fetch', 'returning'
]);

const SELECT_STOP_KEYWORDS = new Set([
  'from', 'union', 'intersect', 'except', 'where', 'group', 'having',
  'order', 'limit', 'qualify', 'window', 'into'
]);

const JOIN_SCOPE_RESET_KEYWORDS = new Set([
  'union', 'intersect', 'except'
]);

function isIdentChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[a-zA-Z0-9_\u0E00-\u0E7F]/.test(ch);
}

function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/["`]/g, '');
}

function skipWsAndComments(sql: string, pos: number): number {
  const n = sql.length;
  while (pos < n) {
    const ch = sql[pos];
    if (/\s/.test(ch)) {
      pos++;
      continue;
    }
    if (ch === '-' && sql[pos + 1] === '-') {
      pos += 2;
      while (pos < n && sql[pos] !== '\n') pos++;
      continue;
    }
    if (ch === '/' && sql[pos + 1] === '*') {
      pos += 2;
      while (pos < n && !(sql[pos] === '*' && sql[pos + 1] === '/')) pos++;
      pos = pos < n ? pos + 2 : n;
      continue;
    }
    break;
  }
  return pos;
}

function skipSingleQuotedString(sql: string, pos: number): number {
  const n = sql.length;
  pos++; // opening '
  while (pos < n) {
    if (sql[pos] === "'") {
      if (sql[pos + 1] === "'") {
        pos += 2;
        continue;
      }
      return pos + 1;
    }
    pos++;
  }
  return n;
}

function skipQuotedIdent(sql: string, pos: number, quote: '"' | '`'): number {
  const n = sql.length;
  pos++; // opening quote
  while (pos < n) {
    if (sql[pos] === quote) {
      if (quote === '"' && sql[pos + 1] === '"') {
        pos += 2;
        continue;
      }
      return pos + 1;
    }
    pos++;
  }
  return n;
}

function findMatchingParen(sql: string, openIdx: number): number {
  const n = sql.length;
  if (sql[openIdx] !== '(') return -1;
  let depth = 0;
  let i = openIdx;
  while (i < n) {
    const ch = sql[i];
    if (ch === "'") {
      i = skipSingleQuotedString(sql, i);
      continue;
    }
    if (ch === '"' || ch === '`') {
      i = skipQuotedIdent(sql, i, ch);
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = i < n ? i + 2 : n;
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function readIdent(sql: string, pos: number): { raw: string; value: string; nextPos: number } | null {
  const n = sql.length;
  if (pos >= n) return null;
  const ch = sql[pos];
  if (ch === '"' || ch === '`') {
    const end = skipQuotedIdent(sql, pos, ch);
    if (end <= pos + 1 || sql[end - 1] !== ch) return null;
    const raw = sql.slice(pos, end);
    return { raw, value: unquoteIdent(raw), nextPos: end };
  }
  if (isIdentChar(ch)) {
    let end = pos + 1;
    while (end < n && isIdentChar(sql[end])) end++;
    const raw = sql.slice(pos, end);
    return { raw, value: raw, nextPos: end };
  }
  return null;
}

function readQualifiedIdent(sql: string, pos: number): { raw: string; value: string; nextPos: number } | null {
  const first = readIdent(sql, pos);
  if (!first) return null;
  const parts = [first.value];
  let end = first.nextPos;
  while (true) {
    const wsAfter = skipWsAndComments(sql, end);
    if (sql[wsAfter] !== '.') break;
    const afterDot = skipWsAndComments(sql, wsAfter + 1);
    const next = readIdent(sql, afterDot);
    if (!next) break;
    parts.push(next.value);
    end = next.nextPos;
  }
  return { raw: sql.slice(pos, end), value: parts.join('.'), nextPos: end };
}

function matchKeyword(sql: string, pos: number, keyword: string): number {
  const n = sql.length;
  if (pos + keyword.length > n) return -1;
  if (sql.slice(pos, pos + keyword.length).toUpperCase() !== keyword) return -1;
  if (isIdentChar(sql[pos - 1]) || isIdentChar(sql[pos + keyword.length])) return -1;
  return pos + keyword.length;
}

function splitTopLevelCommas(segment: string): string[] {
  const items: string[] = [];
  const n = segment.length;
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < n) {
    const ch = segment[i];
    if (ch === "'") {
      i = skipSingleQuotedString(segment, i);
      continue;
    }
    if (ch === '"' || ch === '`') {
      i = skipQuotedIdent(segment, i, ch);
      continue;
    }
    if (ch === '-' && segment[i + 1] === '-') {
      i += 2;
      while (i < n && segment[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && segment[i + 1] === '*') {
      i += 2;
      while (i < n && !(segment[i] === '*' && segment[i + 1] === '/')) i++;
      i = i < n ? i + 2 : n;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      items.push(segment.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  items.push(segment.slice(start));
  return items;
}

function stripOuterCommentsAndWhitespace(expr: string): string {
  let pos = skipWsAndComments(expr, 0);
  let end = expr.length;
  while (end > pos) {
    if (/\s/.test(expr[end - 1])) {
      end--;
      continue;
    }
    if (end - pos >= 2 && expr[end - 2] === '*' && expr[end - 1] === '/') {
      const openComment = expr.lastIndexOf('/*', end - 2);
      if (openComment >= pos) {
        end = openComment;
        continue;
      }
    }
    break;
  }
  return expr.slice(pos, end).trim();
}

function extractSelectItemName(rawItem: string): string | null {
  const item = stripOuterCommentsAndWhitespace(rawItem);
  if (!item || item === '*') return null;

  // Scan top-level tokens to locate a trailing top-level "AS <alias>"
  let depth = 0;
  let i = 0;
  const n = item.length;
  let lastTopLevelAsAlias: string | null = null;
  let sawTopLevelStar = false;

  while (i < n) {
    const ch = item[i];
    if (ch === "'") {
      i = skipSingleQuotedString(item, i);
      continue;
    }
    if (ch === '"' || ch === '`') {
      const next = skipQuotedIdent(item, i, ch);
      i = next;
      continue;
    }
    if (ch === '-' && item[i + 1] === '-') {
      i += 2;
      while (i < n && item[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && item[i + 1] === '*') {
      i += 2;
      while (i < n && !(item[i] === '*' && item[i + 1] === '/')) i++;
      i = i < n ? i + 2 : n;
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0) {
      if (ch === '*') {
        sawTopLevelStar = true;
      }
      const afterAs = matchKeyword(item, i, 'AS');
      if (afterAs !== -1) {
        const aliasStart = skipWsAndComments(item, afterAs);
        const alias = readIdent(item, aliasStart);
        if (alias) {
          const afterAlias = skipWsAndComments(item, alias.nextPos);
          if (afterAlias >= n) {
            lastTopLevelAsAlias = alias.value;
          }
        }
        i = afterAs;
        continue;
      }
      if (isIdentChar(ch)) {
        let end = i + 1;
        while (end < n && isIdentChar(item[end])) end++;
        i = end;
        continue;
      }
    }
    i++;
  }

  if (lastTopLevelAsAlias) {
    return lastTopLevelAsAlias;
  }

  if (sawTopLevelStar) {
    return null;
  }

  // Plain column reference (e.g. col, t.col, schema.t.col, "My Table"."My Col")
  const qualified = readQualifiedIdent(item, 0);
  if (qualified && skipWsAndComments(item, qualified.nextPos) >= n) {
    const parts = splitQualifiedParts(qualified.raw);
    return parts.length > 0 ? parts[parts.length - 1] : null;
  }

  return null;
}

function splitQualifiedParts(rawQualified: string): string[] {
  const parts: string[] = [];
  let pos = skipWsAndComments(rawQualified, 0);
  while (pos < rawQualified.length) {
    const ident = readIdent(rawQualified, pos);
    if (!ident) break;
    parts.push(ident.value);
    pos = skipWsAndComments(rawQualified, ident.nextPos);
    if (rawQualified[pos] === '.') {
      pos = skipWsAndComments(rawQualified, pos + 1);
    } else {
      break;
    }
  }
  return parts;
}

function parseSelectColumns(body: string): string[] {
  const n = body.length;
  let depth = 0;
  let selectListStart = -1;
  let selectListEnd = n;
  let i = 0;

  while (i < n) {
    const ch = body[i];
    if (ch === "'") {
      i = skipSingleQuotedString(body, i);
      continue;
    }
    if (ch === '"' || ch === '`') {
      i = skipQuotedIdent(body, i, ch);
      continue;
    }
    if (ch === '-' && body[i + 1] === '-') {
      i += 2;
      while (i < n && body[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && body[i + 1] === '*') {
      i += 2;
      while (i < n && !(body[i] === '*' && body[i + 1] === '/')) i++;
      i = i < n ? i + 2 : n;
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0) {
      if (selectListStart === -1) {
        const afterSelect = matchKeyword(body, i, 'SELECT');
        if (afterSelect !== -1) {
          let p = skipWsAndComments(body, afterSelect);
          const afterAll = matchKeyword(body, p, 'ALL');
          if (afterAll !== -1) {
            p = skipWsAndComments(body, afterAll);
          } else {
            const afterDistinct = matchKeyword(body, p, 'DISTINCT');
            if (afterDistinct !== -1) {
              p = skipWsAndComments(body, afterDistinct);
              const afterOn = matchKeyword(body, p, 'ON');
              if (afterOn !== -1) {
                const parenPos = skipWsAndComments(body, afterOn);
                if (body[parenPos] === '(') {
                  const closeParen = findMatchingParen(body, parenPos);
                  if (closeParen !== -1) {
                    p = skipWsAndComments(body, closeParen + 1);
                  }
                }
              }
            }
          }
          selectListStart = p;
          i = p;
          continue;
        }
      } else {
        if (ch === ';') {
          selectListEnd = i;
          break;
        }
        if (isIdentChar(ch)) {
          let end = i + 1;
          while (end < n && isIdentChar(body[end])) end++;
          const word = body.slice(i, end).toLowerCase();
          if (SELECT_STOP_KEYWORDS.has(word)) {
            selectListEnd = i;
            break;
          }
          i = end;
          continue;
        }
      }
    }
    i++;
  }

  if (selectListStart === -1) {
    return [];
  }

  const rawList = body.slice(selectListStart, selectListEnd);
  const items = splitTopLevelCommas(rawList);
  const columns: string[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    const colName = extractSelectItemName(item);
    if (!colName) continue;
    const key = colName.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      columns.push(colName);
    }
  }

  return columns;
}

/**
 * Extracts CTE definitions from a leading WITH [RECURSIVE] clause.
 * Returns a map keyed by lowercase unquoted CTE name.
 */
export function extractCtes(sql: string): Map<string, CteDefinition> {
  const ctes = new Map<string, CteDefinition>();
  let pos = skipWsAndComments(sql, 0);

  const afterWith = matchKeyword(sql, pos, 'WITH');
  if (afterWith === -1) {
    return ctes;
  }

  pos = skipWsAndComments(sql, afterWith);
  const afterRecursive = matchKeyword(sql, pos, 'RECURSIVE');
  if (afterRecursive !== -1) {
    pos = skipWsAndComments(sql, afterRecursive);
  }

  while (pos < sql.length) {
    const nameToken = readIdent(sql, pos);
    if (!nameToken) break;

    pos = skipWsAndComments(sql, nameToken.nextPos);

    let explicitColumns: string[] | null = null;
    if (sql[pos] === '(') {
      const closeCols = findMatchingParen(sql, pos);
      if (closeCols === -1) break;
      const colText = sql.slice(pos + 1, closeCols);
      explicitColumns = splitTopLevelCommas(colText)
        .map(c => stripOuterCommentsAndWhitespace(c))
        .filter(Boolean)
        .map(unquoteIdent)
        .filter(Boolean);
      pos = skipWsAndComments(sql, closeCols + 1);
    }

    const afterAs = matchKeyword(sql, pos, 'AS');
    if (afterAs === -1) break;
    pos = skipWsAndComments(sql, afterAs);

    const afterNot = matchKeyword(sql, pos, 'NOT');
    if (afterNot !== -1) {
      pos = skipWsAndComments(sql, afterNot);
    }
    const afterMat = matchKeyword(sql, pos, 'MATERIALIZED');
    if (afterMat !== -1) {
      pos = skipWsAndComments(sql, afterMat);
    }

    if (sql[pos] !== '(') break;
    const bodyEnd = findMatchingParen(sql, pos);
    if (bodyEnd === -1) break;

    const body = sql.slice(pos + 1, bodyEnd);
    const columns = explicitColumns !== null ? explicitColumns : parseSelectColumns(body);
    ctes.set(nameToken.value.toLowerCase(), {
      name: nameToken.value,
      columns
    });

    pos = skipWsAndComments(sql, bodyEnd + 1);
    if (sql[pos] === ',') {
      pos = skipWsAndComments(sql, pos + 1);
      continue;
    }
    break;
  }

  return ctes;
}

interface ScannedTableRef {
  kind: 'FROM' | 'JOIN';
  table: string;
  alias?: string;
  endPos: number;
}

/**
 * If sqlPrefix ends with `JOIN <table> [[AS] alias] ON <partialWord?>`,
 * returns the right table ref and preceding left table refs in the same query scope.
 */
export function findJoinOnContext(sqlPrefix: string): JoinOnContext | null {
  const n = sqlPrefix.length;
  const refsByDepth = new Map<number, ScannedTableRef[]>();
  let depth = 0;
  let i = 0;

  while (i < n) {
    const ch = sqlPrefix[i];
    if (ch === "'") {
      i = skipSingleQuotedString(sqlPrefix, i);
      continue;
    }
    if (ch === '"' || ch === '`') {
      i = skipQuotedIdent(sqlPrefix, i, ch);
      continue;
    }
    if (ch === '-' && sqlPrefix[i + 1] === '-') {
      i += 2;
      while (i < n && sqlPrefix[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sqlPrefix[i + 1] === '*') {
      i += 2;
      while (i < n && !(sqlPrefix[i] === '*' && sqlPrefix[i + 1] === '/')) i++;
      i = i < n ? i + 2 : n;
      continue;
    }
    if (ch === '(') {
      depth++;
      refsByDepth.set(depth, []);
      i++;
      continue;
    }
    if (ch === ')') {
      refsByDepth.delete(depth);
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (ch === ';') {
      refsByDepth.set(depth, []);
      i++;
      continue;
    }
    if (isIdentChar(ch)) {
      let end = i + 1;
      while (end < n && isIdentChar(sqlPrefix[end])) end++;
      const word = sqlPrefix.slice(i, end).toLowerCase();

      if (JOIN_SCOPE_RESET_KEYWORDS.has(word)) {
        refsByDepth.set(depth, []);
        i = end;
        continue;
      }

      if (word === 'from' || word === 'join') {
        const tblStart = skipWsAndComments(sqlPrefix, end);
        const tblToken = readQualifiedIdent(sqlPrefix, tblStart);
        if (tblToken) {
          let alias: string | undefined;
          let refEnd = tblToken.nextPos;
          const afterTbl = skipWsAndComments(sqlPrefix, tblToken.nextPos);
          const afterAs = matchKeyword(sqlPrefix, afterTbl, 'AS');
          if (afterAs !== -1) {
            const aliasStart = skipWsAndComments(sqlPrefix, afterAs);
            const aliasToken = readIdent(sqlPrefix, aliasStart);
            if (aliasToken) {
              alias = aliasToken.value;
              refEnd = aliasToken.nextPos;
            }
          } else {
            const candidate = readIdent(sqlPrefix, afterTbl);
            if (candidate && !RESERVED_ALIAS_KEYWORDS.has(candidate.value.toLowerCase())) {
              alias = candidate.value;
              refEnd = candidate.nextPos;
            }
          }

          let list = refsByDepth.get(depth);
          if (!list) {
            list = [];
            refsByDepth.set(depth, list);
          }
          list.push({
            kind: word === 'join' ? 'JOIN' : 'FROM',
            table: tblToken.value,
            alias,
            endPos: refEnd
          });
          i = refEnd;
          continue;
        }
      }

      i = end;
      continue;
    }
    i++;
  }

  const scopeRefs = refsByDepth.get(depth);
  if (!scopeRefs || scopeRefs.length < 2) {
    return null;
  }

  const lastRef = scopeRefs[scopeRefs.length - 1];
  if (lastRef.kind !== 'JOIN') {
    return null;
  }

  const tailStart = skipWsAndComments(sqlPrefix, lastRef.endPos);
  const afterOn = matchKeyword(sqlPrefix, tailStart, 'ON');
  if (afterOn === -1) {
    return null;
  }

  // Require at least one whitespace character after ON, followed by optional partial word
  const afterOnRaw = sqlPrefix.slice(afterOn);
  if (!/^\s+(?:[a-zA-Z0-9_"`\u0E00-\u0E7F]*)?$/.test(afterOnRaw)) {
    return null;
  }

  return {
    right: { table: lastRef.table, alias: lastRef.alias },
    left: scopeRefs.slice(0, -1).map(r => ({ table: r.table, alias: r.alias }))
  };
}

/**
 * Returns true if the given Python string prefix (text immediately before opening quote)
 * denotes an f-string (prefix letters contain f or F).
 */
export function isPythonFStringPrefix(textBeforeOpenQuote: string): boolean {
  const match = textBeforeOpenQuote.match(/(?:^|[^a-zA-Z0-9_])([rRbBuUfF]+)$/);
  return !!match && /[fF]/.test(match[1]);
}

/**
 * Returns true if the cursor at the end of sqlPrefix is inside an unclosed `{...}`
 * interpolation of a Python f-string, treating `{{` and `}}` as escapes at depth 0.
 */
export function isInsideFStringInterpolation(sqlPrefix: string, textBeforeOpenQuote: string): boolean {
  if (!isPythonFStringPrefix(textBeforeOpenQuote)) {
    return false;
  }
  let depth = 0;
  for (let i = 0; i < sqlPrefix.length; i++) {
    const ch = sqlPrefix[i];
    if (ch === '{') {
      if (depth === 0 && sqlPrefix[i + 1] === '{') {
        i++; // escaped literal '{'
      } else {
        depth++;
      }
    } else if (ch === '}') {
      if (depth === 0 && sqlPrefix[i + 1] === '}') {
        i++; // escaped literal '}'
      } else if (depth > 0) {
        depth--;
      }
    }
  }
  return depth > 0;
}
