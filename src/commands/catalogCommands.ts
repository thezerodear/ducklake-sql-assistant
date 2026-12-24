import * as vscode from 'vscode';
import { SchemaManager } from '../catalog/schemaManager';
import { TableMetadata } from '../catalog/types';
import { SqlDetector } from '../parser/sqlDetector';

export interface CatalogSearchItem extends vscode.QuickPickItem {
  itemKind: 'table' | 'column';
  insertText: string;
  table: TableMetadata;
}

/**
 * Builds the flat QuickPick list used by "DuckLake: Search Tables & Columns".
 * Tables come first, followed by every column labelled as `table.column`.
 */
export function buildCatalogSearchItems(schemaManager: Pick<SchemaManager, 'getTables'>): CatalogSearchItem[] {
  const tables = schemaManager.getTables();
  const seen = new Set<string>();
  const tableItems: CatalogSearchItem[] = [];
  const columnItems: CatalogSearchItem[] = [];

  for (const table of tables) {
    const key = `${table.databaseAlias || ''}|${table.fullName}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const isView = (table.type || '').toUpperCase().includes('VIEW');
    tableItems.push({
      itemKind: 'table',
      label: `$(${isView ? 'eye' : 'table'}) ${table.fullName}`,
      description: `${table.columns.length} columns${table.rowCount != null ? ` • ${table.rowCount} rows` : ''}${table.databaseAlias ? ` • ${table.databaseAlias}` : ''}`,
      detail: table.comment || undefined,
      insertText: table.fullName,
      table
    });

    for (const column of table.columns) {
      columnItems.push({
        itemKind: 'column',
        label: `$(symbol-field) ${table.name}.${column.name}`,
        description: `${column.dataType}${column.isNullable ? '' : ' • not null'}`,
        detail: column.comment || undefined,
        insertText: column.name,
        table
      });
    }
  }

  return [...tableItems, ...columnItems];
}

/** Column names joined with ", " (used by "Copy All Column Names"). */
export function formatColumnList(table: TableMetadata): string {
  return table.columns.map(c => c.name).join(', ');
}

/** Returns true when `position` is inside a detected SQL string block. */
export function isInsideSql(document: vscode.TextDocument, position: vscode.Position, enableSmartHeuristic: boolean): boolean {
  try {
    const detection = SqlDetector.detect(document, position, enableSmartHeuristic);
    return !!(detection && detection.isSql);
  } catch {
    return false;
  }
}

/**
 * Chooses what "Insert SELECT Query" should insert:
 * - outside SQL: a full `con.sql("""...""").show()` Python wrapper
 * - inside SQL on an empty line: a bare SELECT statement
 * - inside SQL mid-line: just the table name (avoids nesting a Python call inside SQL)
 */
export function buildSelectInsertion(tableName: string, insideSql: boolean, linePrefix: string): string {
  if (!insideSql) {
    return `con.sql("""\n    SELECT * FROM ${tableName} LIMIT 10;\n""").show()\n`;
  }
  if (linePrefix.trim().length === 0) {
    return `SELECT * FROM ${tableName} LIMIT 10;`;
  }
  return tableName;
}

/** Same rules as buildSelectInsertion, for DuckDB's SUMMARIZE statement. */
export function buildSummarizeInsertion(tableName: string, insideSql: boolean, linePrefix: string): string {
  if (!insideSql) {
    return `con.sql("""\n    SUMMARIZE ${tableName};\n""").show()\n`;
  }
  if (linePrefix.trim().length === 0) {
    return `SUMMARIZE ${tableName};`;
  }
  return `SUMMARIZE ${tableName}`;
}

/** Inserts text at the active editor using the inside/outside-SQL rules above. */
export async function insertTableQuery(
  schemaManager: SchemaManager,
  tableName: string,
  builder: (tableName: string, insideSql: boolean, linePrefix: string) => string
): Promise<boolean> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    await vscode.env.clipboard.writeText(builder(tableName, false, ''));
    vscode.window.showInformationMessage(`DuckLake: Query for "${tableName}" copied to clipboard (no active editor).`);
    return false;
  }
  const position = editor.selection.active;
  const insideSql = isInsideSql(editor.document, position, schemaManager.readConfig().enableSmartHeuristic);
  const linePrefix = editor.document.lineAt(position.line).text.substring(0, position.character);
  const text = builder(tableName, insideSql, linePrefix);
  // Plain insert (not a snippet) so `$` in identifiers is never interpreted as a tab stop.
  return editor.edit(edit => edit.insert(position, text));
}

/** "DuckLake: Search Tables & Columns" QuickPick. */
export async function searchCatalogCommand(schemaManager: SchemaManager): Promise<void> {
  const items = buildCatalogSearchItems(schemaManager);
  if (items.length === 0) {
    vscode.window.showInformationMessage('DuckLake: Catalog is empty. Connect a catalog first.');
    return;
  }

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Search DuckLake tables and columns (type part of a table or column name)',
    matchOnDescription: true,
    matchOnDetail: true
  });
  if (!picked) return;

  const actions = picked.itemKind === 'table'
    ? ['Insert table name', 'Insert SELECT query', 'Insert SUMMARIZE query', 'Copy table name', 'Copy all column names']
    : ['Insert column name', 'Insert qualified name (table.column)', 'Copy column name'];

  const action = await vscode.window.showQuickPick(actions, { placeHolder: picked.insertText });
  if (!action) return;

  const editor = vscode.window.activeTextEditor;
  const insertPlain = async (text: string) => {
    if (editor) {
      await editor.edit(edit => edit.replace(editor.selection, text));
    } else {
      await vscode.env.clipboard.writeText(text);
      vscode.window.showInformationMessage(`DuckLake: Copied "${text}" to clipboard.`);
    }
  };

  switch (action) {
    case 'Insert table name':
    case 'Insert column name':
      await insertPlain(picked.insertText);
      break;
    case 'Insert qualified name (table.column)':
      await insertPlain(`${picked.table.name}.${picked.insertText}`);
      break;
    case 'Insert SELECT query':
      await insertTableQuery(schemaManager, picked.table.fullName, buildSelectInsertion);
      break;
    case 'Insert SUMMARIZE query':
      await insertTableQuery(schemaManager, picked.table.fullName, buildSummarizeInsertion);
      break;
    case 'Copy table name':
    case 'Copy column name':
      await vscode.env.clipboard.writeText(picked.insertText);
      vscode.window.showInformationMessage(`DuckLake: Copied "${picked.insertText}".`);
      break;
    case 'Copy all column names':
      await vscode.env.clipboard.writeText(formatColumnList(picked.table));
      vscode.window.showInformationMessage(`DuckLake: Copied ${picked.table.columns.length} column names of "${picked.table.name}".`);
      break;
  }
}
