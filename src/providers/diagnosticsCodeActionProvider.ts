import * as vscode from 'vscode';
import { SchemaManager } from '../catalog/schemaManager';
import { TableMetadata } from '../catalog/types';

const MISSING_TABLE_CODE = 'ducklake.missingTable';
const MISSING_COLUMN_PREFIX = 'ducklake.missingColumn:';

interface NameCandidate {
  searchText: string;
  replacement: string;
}

export class DuckLakeDiagnosticsCodeActionProvider implements vscode.CodeActionProvider {
  constructor(private readonly schemaManager: SchemaManager) {}

  public provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];

    for (const diagnostic of context.diagnostics) {
      if (typeof diagnostic.code !== 'string') {
        continue;
      }

      if (diagnostic.code === MISSING_TABLE_CODE) {
        actions.push(...this.createTableActions(document, diagnostic));
      } else if (diagnostic.code.startsWith(MISSING_COLUMN_PREFIX)) {
        actions.push(...this.createColumnActions(document, diagnostic, diagnostic.code.slice(MISSING_COLUMN_PREFIX.length)));
      }
    }

    return actions;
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
    const candidates = table.columns.map(column => ({
      searchText: column.name,
      replacement: renderIdentifier(column.name, typedName)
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

function renderIdentifier(identifier: string, original: string): string {
  const quote = original.startsWith('"') ? '"' : (original.startsWith('`') ? '`' : '');
  return identifier.split('.').map(part => {
    if (quote) {
      return `${quote}${part.replaceAll(quote, quote + quote)}${quote}`;
    }
    if (/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(part)) {
      return part;
    }
    return `"${part.replaceAll('"', '""')}"`;
  }).join('.');
}
