import * as vscode from 'vscode';
import { SchemaManager } from '../catalog/schemaManager';
import { TableMetadata } from '../catalog/types';
import { SqlToken, SqlTokenizer } from '../diagnostics/sqlValidator';
import { SqlContextAnalyzer } from '../parser/sqlContext';
import { SqlDetector } from '../parser/sqlDetector';
import { quoteIdentifierIfNeeded } from './sqlIdentifier';

const MISSING_TABLE_CODE = 'ducklake.missingTable';
const MISSING_COLUMN_PREFIX = 'ducklake.missingColumn:';
const TRAILING_COMMA_CODE = 'ducklake.trailingComma';

const SELECT_LEVEL_STOP_KEYWORDS = new Set(['UNION', 'INTERSECT', 'EXCEPT']);
const SELECT_CLAUSE_PREFIX_STOP_KEYWORDS = new Set([
  'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET',
  'WINDOW', 'QUALIFY', 'UNION', 'INTERSECT', 'EXCEPT', 'VALUES', 'SET', 'INTO'
]);
const WILDCARD_PREV_KEYWORDS = new Set(['SELECT', 'DISTINCT', 'ALL']);

export const PROVIDED_CODE_ACTION_KINDS = [
  vscode.CodeActionKind.QuickFix,
  vscode.CodeActionKind.RefactorRewrite
];

interface NameCandidate {
  searchText: string;
  replacement: string;
}

interface WildcardMatch {
  starToken: SqlToken;
  starIndex: number;
  replaceStart: number;
  qualifierText?: string;
}

export class DuckLakeDiagnosticsCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = PROVIDED_CODE_ACTION_KINDS;

  constructor(private readonly schemaManager: SchemaManager) {}

  public provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    const only = context?.only;
    const hasFilter = Boolean(only && only.value);
    const includeQuickFix = !hasFilter || only!.contains(vscode.CodeActionKind.QuickFix);
    const includeRefactorRewrite = !hasFilter || only!.contains(vscode.CodeActionKind.RefactorRewrite);

    if (includeQuickFix) {
      for (const diagnostic of context?.diagnostics ?? []) {
        if (typeof diagnostic.code !== 'string') {
          continue;
        }

        if (diagnostic.code === MISSING_TABLE_CODE) {
          actions.push(...this.createTableActions(document, diagnostic));
        } else if (diagnostic.code.startsWith(MISSING_COLUMN_PREFIX)) {
          actions.push(...this.createColumnActions(document, diagnostic, diagnostic.code.slice(MISSING_COLUMN_PREFIX.length)));
        } else if (diagnostic.code === TRAILING_COMMA_CODE) {
          actions.push(this.createTrailingCommaAction(document, diagnostic));
        }
      }
    }

    if (includeRefactorRewrite) {
      actions.push(...this.createExpandStarActions(document, range));
    }

    return actions;
  }

  private createTrailingCommaAction(document: vscode.TextDocument, diagnostic: vscode.Diagnostic): vscode.CodeAction {
    const action = new vscode.CodeAction(
      'Remove trailing comma',
      vscode.CodeActionKind.QuickFix
    );
    action.diagnostics = [diagnostic];
    action.isPreferred = true;
    action.edit = new vscode.WorkspaceEdit();
    action.edit.delete(document.uri, diagnostic.range);
    return action;
  }

  private createExpandStarActions(document: vscode.TextDocument, range: vscode.Range): vscode.CodeAction[] {
    const enableSmartHeuristic = typeof this.schemaManager.readConfig === 'function'
      ? (this.schemaManager.readConfig().enableSmartHeuristic ?? true)
      : true;
    const sqlCtx = SqlDetector.detect(document, range.start, enableSmartHeuristic);
    if (!sqlCtx || !sqlCtx.isSql) {
      return [];
    }

    const selStart = document.offsetAt(range.start) - sqlCtx.startOffset;
    const selEnd = document.offsetAt(range.end) - sqlCtx.startOffset;

    const { tokens } = SqlTokenizer.tokenize(sqlCtx.fullSql);
    const nonTrivia = tokens.filter(t => t.type !== 'WHITESPACE' && t.type !== 'COMMENT');

    const wildcard = findTouchedWildcard(nonTrivia, selStart, selEnd);
    if (!wildcard) {
      return [];
    }

    const { segment, hasSubquerySource } = extractQueryLevelSegment(
      sqlCtx.fullSql,
      tokens,
      wildcard.starToken.start
    );
    const { referencedTables, aliasMap } = SqlContextAnalyzer.analyze('SELECT * ', `SELECT * ${segment}`);

    const columnExpressions = this.resolveWildcardColumns(
      wildcard,
      referencedTables,
      aliasMap,
      hasSubquerySource
    );
    if (!columnExpressions || columnExpressions.length === 0) {
      return [];
    }

    const replaceRange = new vscode.Range(
      document.positionAt(sqlCtx.startOffset + wildcard.replaceStart),
      document.positionAt(sqlCtx.startOffset + wildcard.starToken.end)
    );
    const starPos = document.positionAt(sqlCtx.startOffset + wildcard.starToken.start);
    const indent = ' '.repeat(starPos.character);
    const count = columnExpressions.length;

    const singleLine = new vscode.CodeAction(
      `Expand * to ${count} columns`,
      vscode.CodeActionKind.RefactorRewrite
    );
    singleLine.edit = new vscode.WorkspaceEdit();
    singleLine.edit.replace(document.uri, replaceRange, columnExpressions.join(', '));

    const multiLine = new vscode.CodeAction(
      `Expand * to ${count} columns (one per line)`,
      vscode.CodeActionKind.RefactorRewrite
    );
    multiLine.edit = new vscode.WorkspaceEdit();
    multiLine.edit.replace(document.uri, replaceRange, columnExpressions.join(`,\n${indent}`));

    return [singleLine, multiLine];
  }

  private resolveWildcardColumns(
    wildcard: WildcardMatch,
    referencedTables: string[],
    aliasMap: Map<string, string>,
    hasSubquerySource: boolean
  ): string[] | null {
    if (wildcard.qualifierText) {
      const rawQualifier = stripQuotes(wildcard.qualifierText);
      const lowerQualifier = rawQualifier.toLowerCase();
      let table: TableMetadata | undefined;

      if (rawQualifier.includes('.')) {
        table = this.schemaManager.findTable(rawQualifier);
      }
      if (!table) {
        const mapped = aliasMap.get(lowerQualifier);
        if (!mapped) {
          return null;
        }
        table = this.schemaManager.findTable(mapped);
      }
      if (!table || table.columns.length === 0) {
        return null;
      }

      const prefix = `${wildcard.qualifierText}.`;
      return table.columns.map(col => `${prefix}${quoteIdentifierIfNeeded(col.name)}`);
    }

    if (hasSubquerySource || referencedTables.length === 0) {
      return null;
    }

    const distinctTables: TableMetadata[] = [];
    const seenFullNames = new Set<string>();

    for (const ref of referencedTables) {
      const table = this.schemaManager.findTable(ref);
      if (!table) {
        return null;
      }
      const key = (table.fullName || table.name).toLowerCase();
      if (!seenFullNames.has(key)) {
        seenFullNames.add(key);
        distinctTables.push(table);
      }
    }

    if (distinctTables.length === 0) {
      return null;
    }

    for (const table of distinctTables) {
      if (table.columns.length === 0) {
        return null;
      }
    }

    if (distinctTables.length === 1) {
      return distinctTables[0].columns.map(col => quoteIdentifierIfNeeded(col.name));
    }

    const expressions: string[] = [];
    for (const table of distinctTables) {
      const prefix = findAliasForTable(table, aliasMap, this.schemaManager);
      const quotedPrefix = quoteIdentifierIfNeeded(prefix);
      for (const col of table.columns) {
        expressions.push(`${quotedPrefix}.${quoteIdentifierIfNeeded(col.name)}`);
      }
    }
    return expressions;
  }

  private createTableActions(document: vscode.TextDocument, diagnostic: vscode.Diagnostic): vscode.CodeAction[] {
    const typedName = document.getText(diagnostic.range);
    const candidates: NameCandidate[] = [];
    const seen = new Set<string>();

    for (const table of this.schemaManager.getTables()) {
      const choices = this.getTableNames(table, typedName.includes('.'));
      for (const choice of choices) {
        const key = choice.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push({ searchText: choice, replacement: renderIdentifier(choice, typedName) });
        }
      }
    }

    return this.createReplacementActions(document, diagnostic, typedName, candidates);
  }

  private createColumnActions(
    document: vscode.TextDocument,
    diagnostic: vscode.Diagnostic,
    encodedTableName: string
  ): vscode.CodeAction[] {
    let tableName: string;
    try {
      tableName = decodeURIComponent(encodedTableName);
    } catch {
      return [];
    }

    const table = this.schemaManager.findTable(tableName);
    if (!table) {
      return [];
    }

    const typedName = document.getText(diagnostic.range);
    const quote = getPreferredQuote(typedName);
    const candidates = table.columns.map(column => ({
      searchText: column.name,
      replacement: quoteIdentifierIfNeeded(column.name, quote)
    }));

    return this.createReplacementActions(document, diagnostic, typedName, candidates);
  }

  private getTableNames(table: TableMetadata, qualified: boolean): string[] {
    if (!qualified) {
      return [table.name];
    }

    const names = [table.fullName, table.name];
    if (table.databaseAlias) {
      names.push(`${table.databaseAlias}.${table.name}`);
      names.push(`${table.databaseAlias}.${table.fullName}`);
    }
    return names;
  }

  private createReplacementActions(
    document: vscode.TextDocument,
    diagnostic: vscode.Diagnostic,
    typedName: string,
    candidates: NameCandidate[]
  ): vscode.CodeAction[] {
    const ranked = rankCandidates(typedName, candidates);
    return ranked.map((candidate, index) => {
      const action = new vscode.CodeAction(
        `Replace with ${candidate.replacement}`,
        vscode.CodeActionKind.QuickFix
      );
      action.diagnostics = [diagnostic];
      action.isPreferred = ranked.length === 1 && index === 0;
      action.edit = new vscode.WorkspaceEdit();
      action.edit.replace(document.uri, diagnostic.range, candidate.replacement);
      return action;
    });
  }
}

function rankCandidates(typedName: string, candidates: NameCandidate[]): NameCandidate[] {
  const normalized = normalizeIdentifier(typedName);
  if (!normalized) {
    return [];
  }

  const maxDistance = normalized.length <= 4 ? 1 : 2;
  const unique = new Map<string, { candidate: NameCandidate; distance: number }>();

  for (const candidate of candidates) {
    const key = candidate.replacement.toLowerCase();
    const distance = levenshteinDistance(normalized, normalizeIdentifier(candidate.searchText));
    const previous = unique.get(key);
    if (!previous || distance < previous.distance) {
      unique.set(key, { candidate, distance });
    }
  }

  const ranked = Array.from(unique.values()).sort((a, b) =>
    a.distance - b.distance || a.candidate.replacement.localeCompare(b.candidate.replacement)
  );
  if (ranked.length === 0 || ranked[0].distance > maxDistance) {
    return [];
  }

  const bestDistance = ranked[0].distance;
  return ranked
    .filter(item => item.distance <= maxDistance && item.distance <= bestDistance + 1)
    .slice(0, 3)
    .map(item => item.candidate);
}

function normalizeIdentifier(identifier: string): string {
  return identifier.replace(/["`]/g, '').toLowerCase();
}

function levenshteinDistance(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);

  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }

  return previous[b.length];
}

function stripQuotes(identifier: string): string {
  return identifier.replace(/["`]/g, '');
}

function findTouchedWildcard(
  nonTrivia: SqlToken[],
  selStart: number,
  selEnd: number
): WildcardMatch | null {
  for (let i = 0; i < nonTrivia.length; i++) {
    const token = nonTrivia[i];
    if (token.type !== 'OPERATOR' || token.text !== '*') {
      continue;
    }

    if (selStart > token.end || selEnd < token.start) {
      continue;
    }

    const prev = i > 0 ? nonTrivia[i - 1] : null;
    if (!prev) {
      continue;
    }

    if (prev.type === 'KEYWORD' && WILDCARD_PREV_KEYWORDS.has(prev.text.toUpperCase())) {
      return {
        starToken: token,
        starIndex: i,
        replaceStart: token.start
      };
    }

    if (prev.type === 'COMMA' && isInSelectList(nonTrivia, i)) {
      return {
        starToken: token,
        starIndex: i,
        replaceStart: token.start
      };
    }

    if (prev.type === 'DOT' && i >= 2) {
      const prev2 = nonTrivia[i - 2];
      if (prev2.type === 'IDENTIFIER' || prev2.type === 'QUOTED_IDENT') {
        let chainStartIdx = i - 2;
        let qualifierText = prev2.text;
        while (
          chainStartIdx >= 2 &&
          nonTrivia[chainStartIdx - 1].type === 'DOT' &&
          (nonTrivia[chainStartIdx - 2].type === 'IDENTIFIER' || nonTrivia[chainStartIdx - 2].type === 'QUOTED_IDENT')
        ) {
          qualifierText = `${nonTrivia[chainStartIdx - 2].text}.${qualifierText}`;
          chainStartIdx -= 2;
        }

        if (isInSelectList(nonTrivia, chainStartIdx)) {
          return {
            starToken: token,
            starIndex: i,
            replaceStart: nonTrivia[chainStartIdx].start,
            qualifierText
          };
        }
      }
    }
  }

  return null;
}

function isInSelectList(nonTrivia: SqlToken[], tokenIndex: number): boolean {
  let parenDepth = 0;
  for (let i = tokenIndex - 1; i >= 0; i--) {
    const tok = nonTrivia[i];
    if (tok.type === 'RPAREN') {
      parenDepth++;
    } else if (tok.type === 'LPAREN') {
      if (parenDepth === 0) {
        return false;
      }
      parenDepth--;
    } else if (parenDepth === 0) {
      if (tok.type === 'SEMICOLON') {
        return false;
      }
      if (tok.type === 'KEYWORD') {
        const upper = tok.text.toUpperCase();
        if (upper === 'SELECT') {
          return true;
        }
        if (SELECT_CLAUSE_PREFIX_STOP_KEYWORDS.has(upper)) {
          return false;
        }
      }
    }
  }
  return false;
}

function extractQueryLevelSegment(
  fullSql: string,
  allTokens: SqlToken[],
  starTokenStart: number
): { segment: string; hasSubquerySource: boolean } {
  let startIdx = allTokens.findIndex(t => t.start === starTokenStart);
  if (startIdx === -1) {
    return { segment: '', hasSubquerySource: false };
  }

  const startOffset = allTokens[startIdx].end;
  let endOffset = fullSql.length;
  const maskedRanges: { start: number; end: number }[] = [];
  let parenDepth = 0;
  let hasSubquerySource = false;
  let prevNonTrivia: SqlToken | null = null;
  let openParenMaskIndex = -1;

  for (let i = startIdx + 1; i < allTokens.length; i++) {
    const tok = allTokens[i];
    if (tok.type === 'WHITESPACE') {
      continue;
    }

    if (tok.type === 'COMMENT') {
      if (parenDepth === 0) {
        maskedRanges.push({ start: tok.start, end: tok.end });
      }
      continue;
    }

    if (tok.type === 'LPAREN') {
      if (parenDepth === 0) {
        if (prevNonTrivia && prevNonTrivia.type === 'KEYWORD') {
          const prevKw = prevNonTrivia.text.toUpperCase();
          if (prevKw === 'FROM' || prevKw === 'JOIN') {
            hasSubquerySource = true;
          }
        }
        openParenMaskIndex = maskedRanges.length;
        maskedRanges.push({ start: tok.end, end: tok.end });
      }
      parenDepth++;
      prevNonTrivia = tok;
      continue;
    }

    if (tok.type === 'RPAREN') {
      if (parenDepth === 0) {
        endOffset = tok.start;
        break;
      }
      parenDepth--;
      if (parenDepth === 0 && openParenMaskIndex !== -1) {
        maskedRanges[openParenMaskIndex].end = tok.start;
        openParenMaskIndex = -1;
      }
      prevNonTrivia = tok;
      continue;
    }

    if (parenDepth > 0) {
      prevNonTrivia = tok;
      continue;
    }

    if (tok.type === 'SEMICOLON') {
      endOffset = tok.start;
      break;
    }

    if (tok.type === 'KEYWORD' && SELECT_LEVEL_STOP_KEYWORDS.has(tok.text.toUpperCase())) {
      endOffset = tok.start;
      break;
    }

    if (tok.type === 'STRING') {
      maskedRanges.push({ start: tok.start, end: tok.end });
    }

    prevNonTrivia = tok;
  }

  if (parenDepth > 0 && openParenMaskIndex !== -1) {
    maskedRanges[openParenMaskIndex].end = endOffset;
  }

  if (maskedRanges.length === 0) {
    return { segment: fullSql.slice(startOffset, endOffset), hasSubquerySource };
  }

  let segment = '';
  let cursor = startOffset;
  for (const span of maskedRanges) {
    if (span.start > cursor) {
      segment += fullSql.slice(cursor, span.start);
    }
    if (span.end > span.start) {
      segment += ' ';
    }
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < endOffset) {
    segment += fullSql.slice(cursor, endOffset);
  }

  return { segment, hasSubquerySource };
}

function findAliasForTable(
  table: TableMetadata,
  aliasMap: Map<string, string>,
  schemaManager: SchemaManager
): string {
  const simpleLower = table.name.toLowerCase();
  const fullLower = (table.fullName || table.name).toLowerCase();

  for (const [alias, target] of aliasMap.entries()) {
    if (alias.includes('.') || alias === simpleLower) {
      continue;
    }
    const targetLower = target.toLowerCase();
    if (targetLower === simpleLower || targetLower === fullLower) {
      return alias;
    }
    const resolved = schemaManager.findTable(target);
    if (resolved && (resolved.fullName || resolved.name).toLowerCase() === fullLower) {
      return alias;
    }
  }

  return table.name;
}

function getPreferredQuote(original: string): '"' | '`' | '' {
  return original.startsWith('"') ? '"' : (original.startsWith('`') ? '`' : '');
}

function renderIdentifier(identifier: string, original: string): string {
  const quote = getPreferredQuote(original);
  return identifier.split('.').map(part => quoteIdentifierIfNeeded(part, quote)).join('.');
}
