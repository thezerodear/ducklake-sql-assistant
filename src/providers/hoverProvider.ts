import * as vscode from 'vscode';
import { SchemaManager } from '../catalog/schemaManager';
import { SqlDetector } from '../parser/sqlDetector';
import { SqlContextAnalyzer } from '../parser/sqlContext';
import { buildDocUrl, getFunctionDefinitions } from './functionHelp';

export class DuckLakeHoverProvider implements vscode.HoverProvider {
  private schemaManager: SchemaManager;

  constructor(schemaManager: SchemaManager) {
    this.schemaManager = schemaManager;
  }

  public provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.Hover> {
    const config = this.schemaManager.readConfig();
    const sqlDetection = SqlDetector.detect(document, position, config.enableSmartHeuristic);
    if (!sqlDetection || !sqlDetection.isSql) {
      return undefined;
    }

    const wordRange = document.getWordRangeAtPosition(position, /[a-zA-Z0-9_."`\u0E00-\u0E7F]+/);
    if (!wordRange) {
      return undefined;
    }

    const rawWord = document.getText(wordRange);
    const word = rawWord.replace(/["`]/g, '');

    // 1. Direct Table match (e.g. "customers", "main.customers", or "lake.main.customers")
    const table = this.schemaManager.findTable(word);
    if (table) {
      const md = new vscode.MarkdownString();
      const isView = (table.type || '').toUpperCase().includes('VIEW');
      const icon = isView ? '👁️' : '🦆';
      const label = isView ? 'DuckLake / Postgres View' : 'DuckLake Table';
      md.appendMarkdown(`### ${icon} ${label}: \`${table.fullName}\`\n\n`);
      md.appendMarkdown(`**Type:** ${table.type}  \n`);
      if (table.comment) {
        md.appendMarkdown(`**Description:** ${table.comment}  \n\n`);
      }

      md.appendMarkdown(`| Column | Type | Nullable |\n| :--- | :--- | :--- |\n`);
      for (const col of table.columns) {
        md.appendMarkdown(`| \`${col.name}\` | \`${col.dataType}\` | ${col.isNullable ? 'YES' : 'NO'} |\n`);
      }
      return new vscode.Hover(md, wordRange);
    }

    // 2. Check if hovering over "table.column", "alias.column", or "schema.table.column"
    if (word.includes('.')) {
      const parts = word.split('.');
      const colName = parts[parts.length - 1];
      const qualifier = parts.slice(0, parts.length - 1).join('.');

      const { aliasMap } = SqlContextAnalyzer.analyze(sqlDetection.sqlPrefix, sqlDetection.fullSql);
      const tableName = aliasMap.get(qualifier.toLowerCase()) || qualifier;
      const qualifiedTable = this.schemaManager.findTable(tableName);

      if (qualifiedTable) {
        const col = qualifiedTable.columns.find(c => c.name.toLowerCase() === colName.toLowerCase());
        if (col) {
          const md = new vscode.MarkdownString();
          md.appendMarkdown(`### \`${qualifiedTable.name}.${col.name}\`\n\n`);
          md.appendMarkdown(`- **Type:** \`${col.dataType}\`\n`);
          md.appendMarkdown(`- **Table:** \`${qualifiedTable.fullName}\`\n`);
          md.appendMarkdown(`- **Nullable:** ${col.isNullable ? 'YES' : 'NO'}\n`);
          if (col.defaultValue) {
            md.appendMarkdown(`- **Default:** \`${col.defaultValue}\`\n`);
          }
          if (col.comment) {
            md.appendMarkdown(`- **Comment:** ${col.comment}\n`);
          }
          return new vscode.Hover(md, wordRange);
        }
      }
    }

    // 3. Check if hovering over a Column Name directly
    const { referencedTables } = SqlContextAnalyzer.analyze(sqlDetection.sqlPrefix, sqlDetection.fullSql);
    for (const tblName of referencedTables) {
      const tbl = this.schemaManager.findTable(tblName);
      if (tbl) {
        const col = tbl.columns.find(c => c.name.toLowerCase() === word.toLowerCase());
        if (col) {
          const md = new vscode.MarkdownString();
          md.appendMarkdown(`### Column \`${word}\` (\`${tbl.name}\`)\n\n`);
          md.appendMarkdown(`- **Type:** \`${col.dataType}\`\n`);
          md.appendMarkdown(`- **Nullable:** ${col.isNullable ? 'YES' : 'NO'}\n`);
          if (col.defaultValue) {
            md.appendMarkdown(`- **Default:** \`${col.defaultValue}\`\n`);
          }
          if (col.comment) {
            md.appendMarkdown(`- **Description:** ${col.comment}\n`);
          }
          return new vscode.Hover(md, wordRange);
        }
      }
    }

    // 4. Fallback: DuckDB built-in function hover (only when next non-whitespace char is '(')
    if (!word.includes('.')) {
      const docText = document.getText();
      let nextIdx = document.offsetAt(wordRange.end);
      while (nextIdx < sqlDetection.endOffset && /\s/.test(docText[nextIdx])) {
        nextIdx++;
      }
      if (nextIdx < sqlDetection.endOffset && docText[nextIdx] === '(') {
        const defs = getFunctionDefinitions(word);
        if (defs.length > 0) {
          const md = new vscode.MarkdownString();
          md.appendMarkdown(`### ƒ ${defs[0].name}\n\n`);
          for (let idx = 0; idx < defs.length; idx++) {
            const def = defs[idx];
            if (idx > 0) {
              md.appendMarkdown(`\n`);
            }
            md.appendMarkdown(`\`\`\`sql\n${def.signature}\n\`\`\`\n\n`);
            md.appendMarkdown(`- **Category:** \`${def.category}\`\n`);
            if (def.aliasOf) {
              md.appendMarkdown(`- Alias of \`${def.aliasOf}\`\n`);
            }
            if (def.tableFunction) {
              md.appendMarkdown(`- **Table function** (use in \`FROM\` clause)\n`);
            }
            md.appendMarkdown(`- [DuckDB 2.0 Documentation](${buildDocUrl(def)})\n`);
          }
          return new vscode.Hover(md, wordRange);
        }
      }
    }

    return undefined;
  }
}
