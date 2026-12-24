import * as vscode from 'vscode';
import { SchemaManager } from '../catalog/schemaManager';
import { SqlDetector } from '../parser/sqlDetector';
import { SqlContextAnalyzer, SqlContextType } from '../parser/sqlContext';
import {
  extractCtes,
  findJoinOnContext,
  isInsideFStringInterpolation,
  CteDefinition,
  JoinOnContext,
  JoinTableRef
} from '../parser/sqlInsights';
import { TableMetadata, ColumnMetadata } from '../catalog/types';
import { DUCKDB_2_FUNCTIONS, DuckDBFunctionDefinition as DuckDBCatalogFunctionDefinition } from './duckdbFunctionCatalog';

const GENERIC_JOIN_COLUMNS = new Set([
  'created_at', 'updated_at', 'name', 'status', 'description', 'type'
]);
const MAX_JOIN_CONDITION_SUGGESTIONS = 8;

const PATTERN_OPERATOR_KEYWORDS = [
  'LIKE', 'ILIKE', 'NOT LIKE', 'NOT ILIKE', 'SIMILAR TO', 'NOT SIMILAR TO', 'GLOB',
  '~~', '!~~', '~~*', '!~~*', '~', '!~', '~*', '!~*', '~~~'
];

interface DuckDBFunctionDefinition {
  name: string;
  snippet: string;
  detail: string;
  doc?: string;
  filterText?: string;
}

const DUCKDB_LIST_FUNCTION_NAMES = [
  'aggregate', 'apply', 'array_aggr', 'array_aggregate', 'array_append', 'array_apply',
  'array_cat', 'array_concat', 'array_contains', 'array_distinct', 'array_extract',
  'array_filter', 'array_grade_up', 'array_has', 'array_has_all', 'array_has_any',
  'array_indexof', 'array_intersect', 'array_length', 'array_pop_back', 'array_pop_front',
  'array_position', 'array_prepend', 'array_push_back', 'array_push_front', 'array_reduce',
  'array_resize', 'array_reverse', 'array_reverse_sort', 'array_select', 'array_slice',
  'array_sort', 'array_to_string', 'array_to_string_comma_default', 'array_transform',
  'array_unique', 'array_where', 'array_zip', 'char_length', 'character_length', 'concat',
  'contains', 'filter', 'flatten', 'generate_series', 'grade_up', 'len', 'length',
  'list_aggr', 'list_aggregate', 'list_any_value', 'list_append', 'list_apply',
  'list_approx_count_distinct', 'list_avg', 'list_bit_and', 'list_bit_or', 'list_bit_xor',
  'list_bool_and', 'list_bool_or', 'list_cat', 'list_concat', 'list_contains',
  'list_cosine_distance', 'list_cosine_similarity', 'list_count', 'list_distance',
  'list_distinct', 'list_dot_product', 'list_element', 'list_entropy', 'list_extract',
  'list_filter', 'list_first', 'list_grade_up', 'list_has', 'list_has_all', 'list_has_any',
  'list_histogram', 'list_indexof', 'list_inner_product', 'list_intersect', 'list_kurtosis',
  'list_kurtosis_pop', 'list_last', 'list_mad', 'list_max', 'list_median', 'list_min',
  'list_mode', 'list_negative_dot_product', 'list_negative_inner_product', 'list_pack',
  'list_position', 'list_prepend', 'list_product', 'list_reduce', 'list_resize',
  'list_reverse', 'list_reverse_sort', 'list_select', 'list_sem', 'list_skewness',
  'list_slice', 'list_sort', 'list_stddev_pop', 'list_stddev_samp', 'list_string_agg',
  'list_sum', 'list_transform', 'list_unique', 'list_value', 'list_var_pop', 'list_var_samp',
  'list_where', 'list_zip', 'range', 'reduce', 'repeat', 'unnest', 'unpivot_list'
];

const DUCKDB_LIST_FUNCTION_ARGUMENTS: Record<string, string> = {
  aggregate: "${1:list}, '${2:sum}'",
  apply: '${1:list}, ${2:x} -> ${3:x}',
  array_aggr: "${1:list}, '${2:sum}'",
  array_aggregate: "${1:list}, '${2:sum}'",
  array_append: '${1:list}, ${2:element}',
  array_apply: '${1:list}, ${2:x} -> ${3:x}',
  array_cat: '${1:list1}, ${2:list2}',
  array_concat: '${1:list1}, ${2:list2}',
  array_contains: '${1:list}, ${2:element}',
  array_extract: '${1:list}, ${2:index}',
  array_filter: '${1:list}, ${2:x} -> ${3:condition}',
  array_has: '${1:list}, ${2:element}',
  array_has_all: '${1:list1}, ${2:list2}',
  array_has_any: '${1:list1}, ${2:list2}',
  array_indexof: '${1:list}, ${2:element}',
  array_intersect: '${1:list1}, ${2:list2}',
  array_pop_back: '${1:list}',
  array_pop_front: '${1:list}',
  array_position: '${1:list}, ${2:element}',
  array_prepend: '${1:element}, ${2:list}',
  array_push_back: '${1:list}, ${2:element}',
  array_push_front: '${1:list}, ${2:element}',
  array_reduce: '${1:list}, (${2:acc}, ${3:x}) -> ${4:acc}',
  array_resize: '${1:list}, ${2:size}, ${3:value}',
  array_select: '${1:value_list}, ${2:index_list}',
  array_slice: '${1:list}, ${2:begin}, ${3:end}, ${4:step}',
  array_to_string: '${1:list}, ${2:delimiter}',
  array_to_string_comma_default: '${1:list}',
  array_transform: '${1:list}, ${2:x} -> ${3:x}',
  array_where: '${1:value_list}, ${2:mask_list}',
  array_zip: '${1:list1}, ${2:list2}',
  concat: '${1:value1}, ${2:value2}',
  contains: '${1:list}, ${2:element}',
  filter: '${1:list}, ${2:x} -> ${3:condition}',
  generate_series: '${1:start}, ${2:stop}, ${3:step}',
  list_aggr: "${1:list}, '${2:sum}'",
  list_aggregate: "${1:list}, '${2:sum}'",
  list_append: '${1:list}, ${2:element}',
  list_apply: '${1:list}, ${2:x} -> ${3:x}',
  list_cat: '${1:list1}, ${2:list2}',
  list_concat: '${1:list1}, ${2:list2}',
  list_contains: '${1:list}, ${2:element}',
  list_cosine_distance: '${1:list1}, ${2:list2}',
  list_cosine_similarity: '${1:list1}, ${2:list2}',
  list_distance: '${1:list1}, ${2:list2}',
  list_dot_product: '${1:list1}, ${2:list2}',
  list_element: '${1:list}, ${2:index}',
  list_extract: '${1:list}, ${2:index}',
  list_filter: '${1:list}, ${2:x} -> ${3:condition}',
  list_has: '${1:list}, ${2:element}',
  list_has_all: '${1:list1}, ${2:list2}',
  list_has_any: '${1:list1}, ${2:list2}',
  list_indexof: '${1:list}, ${2:element}',
  list_inner_product: '${1:list1}, ${2:list2}',
  list_intersect: '${1:list1}, ${2:list2}',
  list_negative_dot_product: '${1:list1}, ${2:list2}',
  list_negative_inner_product: '${1:list1}, ${2:list2}',
  list_pack: '${1:value1}, ${2:value2}',
  list_position: '${1:list}, ${2:element}',
  list_prepend: '${1:element}, ${2:list}',
  list_reduce: '${1:list}, (${2:acc}, ${3:x}) -> ${4:acc}',
  list_resize: '${1:list}, ${2:size}, ${3:value}',
  list_select: '${1:value_list}, ${2:index_list}',
  list_slice: '${1:list}, ${2:begin}, ${3:end}, ${4:step}',
  list_transform: '${1:list}, ${2:x} -> ${3:x}',
  list_value: '${1:value1}, ${2:value2}',
  list_where: '${1:value_list}, ${2:mask_list}',
  list_zip: '${1:list1}, ${2:list2}',
  range: '${1:start}, ${2:stop}, ${3:step}',
  reduce: '${1:list}, (${2:acc}, ${3:x}) -> ${4:acc}',
  repeat: '${1:list}, ${2:count}',
  unnest: '${1:list}',
  unpivot_list: '${1:value1}, ${2:value2}'
};

const DUCKDB_LIST_FUNCTIONS: DuckDBFunctionDefinition[] = DUCKDB_LIST_FUNCTION_NAMES.map(name => ({
  name: `${name}()`,
  snippet: `${name}(${DUCKDB_LIST_FUNCTION_ARGUMENTS[name] || '${1:list}'})`,
  detail: 'DuckDB List Function',
  doc: `List function: ${name}. See DuckDB's List Functions documentation for details.`
}));

export class DuckLakeCompletionProvider implements vscode.CompletionItemProvider {
  private schemaManager: SchemaManager;

  constructor(schemaManager: SchemaManager) {
    this.schemaManager = schemaManager;
  }

  public provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken,
    _context: vscode.CompletionContext
  ): vscode.ProviderResult<vscode.CompletionItem[] | vscode.CompletionList> {
    const config = this.schemaManager.readConfig();
    const sqlDetection = SqlDetector.detect(document, position, config.enableSmartHeuristic);

    if (!sqlDetection || !sqlDetection.isSql) {
      return undefined;
    }

    // Do not generate completions on blank lines or lines containing only whitespace up to the cursor
    const lineText = document.lineAt(position.line).text;
    const linePrefix = lineText.substring(0, position.character);
    if (linePrefix.trim().length === 0) {
      return undefined;
    }

    // Do not generate SQL completions inside an f-string {interpolation}
    const openQuoteOffset = sqlDetection.startOffset - sqlDetection.quoteType.length;
    const docText = document.getText();
    const textBeforeOpenQuote = docText.slice(Math.max(0, openQuoteOffset - 16), Math.max(0, openQuoteOffset));
    if (isInsideFStringInterpolation(sqlDetection.sqlPrefix, textBeforeOpenQuote)) {
      return undefined;
    }

    const ctes = extractCtes(sqlDetection.fullSql);
    const analysis = SqlContextAnalyzer.analyze(sqlDetection.sqlPrefix, sqlDetection.fullSql);
    const items: vscode.CompletionItem[] = [];
    const wordRange = document.getWordRangeAtPosition(position, /[a-zA-Z0-9_\u0E00-\u0E7F]+/);

    switch (analysis.contextType) {
      case SqlContextType.DOT_COLUMN: {
        if (analysis.dotQualifier) {
          const lowerQualifier = analysis.dotQualifier.toLowerCase();
          const cte = ctes.get(lowerQualifier);
          if (cte) {
            for (const colName of cte.columns) {
              items.push(this.createCteColumnCompletionItem(colName, cte.name, '0_', wordRange));
            }
          } else {
            const cols = this.schemaManager.getColumnsForTable(analysis.dotQualifier);
            for (const col of cols) {
              items.push(this.createColumnCompletionItem(col, analysis.dotQualifier, '0_', wordRange));
            }
          }

          // Suggest tables within this schema (e.g., "main." or "public.")
          const schemaTables = this.schemaManager.getTables().filter(
            tbl => tbl.schema.toLowerCase() === lowerQualifier
          );
          for (const tbl of schemaTables) {
            items.push(this.createTableCompletionItem(tbl, '0_', wordRange));
          }

          // Check if qualifier is exactly 2-part db.schema (e.g. "lake.main.") and first part is a known database
          const qualifierParts = lowerQualifier.split('.');
          if (qualifierParts.length === 2) {
            const [dbPart, schPart] = qualifierParts;
            const dbTables = this.schemaManager.getTables(dbPart);
            if (dbTables.length > 0) {
              const matchedTables = dbTables.filter(t => (t.schema || 'main').toLowerCase() === schPart);
              for (const tbl of matchedTables) {
                items.push(this.createTableCompletionItem(tbl, '0_', wordRange));
              }
            }
          }

          // If qualifier matches any database alias or connectionName (e.g. "lake.", "sales.")
          const databases = this.schemaManager.getDatabases();
          for (const db of databases) {
            const alias = (db.databaseAlias || db.connectionName).toLowerCase();
            const conn = db.connectionName.toLowerCase();
            if (lowerQualifier === alias || lowerQualifier === conn) {
              // Suggest schemas in this database
              const schemas = new Set(db.tables.map(t => t.schema || 'main'));
              for (const sch of schemas) {
                const schItem = new vscode.CompletionItem(sch, vscode.CompletionItemKind.Module);
                schItem.detail = `Schema (${db.databaseAlias || db.connectionName})`;
                schItem.sortText = `0_${sch}`;
                if (wordRange) schItem.range = wordRange;
                items.push(schItem);
              }
              // Suggest tables in this database
              for (const tbl of db.tables) {
                items.push(this.createTableCompletionItem(tbl, '1_', wordRange));
              }
            }
          }
        }
        break;
      }

      case SqlContextType.TABLE: {
        // Suggest CTE names
        for (const cte of ctes.values()) {
          const cteItem = new vscode.CompletionItem(cte.name, vscode.CompletionItemKind.Struct);
          cteItem.detail = 'CTE';
          cteItem.sortText = `0_${cte.name}`;
          if (wordRange) cteItem.range = wordRange;
          if (cte.columns.length > 0) {
            cteItem.documentation = new vscode.MarkdownString(
              `Common Table Expression \`${cte.name}\`\n\nColumns: ${cte.columns.map(c => `\`${c}\``).join(', ')}`
            );
          }
          items.push(cteItem);
        }

        // Suggest database aliases
        const databases = this.schemaManager.getDatabases();
        for (const db of databases) {
          const alias = db.databaseAlias || db.connectionName;
          const dbItem = new vscode.CompletionItem(alias, vscode.CompletionItemKind.Module);
          dbItem.detail = `Database (${db.catalogType === 'local' ? 'Local DuckDB' : 'DuckLake Metastore'})`;
          dbItem.sortText = `0_${alias}`;
          if (wordRange) dbItem.range = wordRange;
          items.push(dbItem);
        }

        const tables = this.schemaManager.getTables();
        for (const tbl of tables) {
          items.push(this.createTableCompletionItem(tbl, '1_', wordRange));
        }
        if (config.suggestDuckDBFunctions) {
          items.push(...this.getDuckDBTableFunctions('2_', wordRange));
        }
        break;
      }

      case SqlContextType.COLUMN: {
        const joinOnCtx = findJoinOnContext(sqlDetection.sqlPrefix);
        if (joinOnCtx) {
          items.push(...this.buildJoinConditionItems(joinOnCtx, ctes, wordRange));
        }

        const addedCols = new Set<string>();
        if (analysis.referencedTables.length > 0) {
          for (const tblName of analysis.referencedTables) {
            const cte = ctes.get(tblName.toLowerCase());
            if (cte) {
              for (const colName of cte.columns) {
                const key = `${cte.name.toLowerCase()}.${colName.toLowerCase()}`;
                if (!addedCols.has(key)) {
                  addedCols.add(key);
                  items.push(this.createCteColumnCompletionItem(colName, cte.name, '0_', wordRange));
                }
              }
            } else {
              const cols = this.schemaManager.getColumnsForTable(tblName);
              for (const col of cols) {
                const key = `${tblName.toLowerCase()}.${col.name.toLowerCase()}`;
                if (!addedCols.has(key)) {
                  addedCols.add(key);
                  items.push(this.createColumnCompletionItem(col, tblName, '0_', wordRange));
                }
              }
            }
          }
        } else {
          const allCols = this.schemaManager.getAllColumns();
          for (const { column, table } of allCols) {
            const key = `${table.name}.${column.name}`;
            if (!addedCols.has(key)) {
              addedCols.add(key);
              items.push(this.createColumnCompletionItem(column, table.name, '1_', wordRange));
            }
          }
        }

        if (config.suggestDuckDBFunctions) {
          items.push(...this.getDuckDBColumnFunctions('2_', wordRange));
        }
        items.push(...this.getPatternOperatorKeywords('3_', wordRange));
        break;
      }

      case SqlContextType.GENERAL:
      default: {
        items.push(...this.getSqlKeywords('0_', wordRange));

        const tables = this.schemaManager.getTables();
        for (const tbl of tables) {
          items.push(this.createTableCompletionItem(tbl, '1_', wordRange));
        }

        if (config.suggestDuckDBFunctions) {
          items.push(...this.getDuckDBColumnFunctions('2_', wordRange));
          items.push(...this.getDuckDBTableFunctions('2_', wordRange));
        }
        break;
      }
    }

    return deduplicateCompletionItems(items);
  }

  private createTableCompletionItem(table: TableMetadata, sortPrefix: string, range?: vscode.Range): vscode.CompletionItem {
    const isView = (table.type || '').toUpperCase().includes('VIEW');
    const item = new vscode.CompletionItem(table.name, isView ? vscode.CompletionItemKind.Interface : vscode.CompletionItemKind.Class);
    const dbSuffix = table.databaseAlias ? ` • ${table.databaseAlias}` : '';
    item.detail = `${isView ? 'DuckLake / Postgres View' : 'DuckLake Table'} (${table.schema}${dbSuffix})`;
    item.sortText = `${sortPrefix}${table.name}`;
    if (range) {
      item.range = range;
    }

    const md = new vscode.MarkdownString();
    const icon = isView ? '👁️' : '🦆';
    md.appendMarkdown(`### ${icon} \`${table.fullName}\`\n\n`);
    md.appendMarkdown(`**Type:** ${table.type}  \n`);
    if (table.comment) {
      md.appendMarkdown(`**Description:** ${table.comment}  \n\n`);
    }

    md.appendMarkdown(`| Column | Type | Nullable |\n| :--- | :--- | :--- |\n`);
    for (const col of table.columns) {
      md.appendMarkdown(`| \`${col.name}\` | \`${col.dataType}\` | ${col.isNullable ? 'YES' : 'NO'} |\n`);
    }

    item.documentation = md;
    return item;
  }

  private createColumnCompletionItem(col: ColumnMetadata, tableName: string, sortPrefix: string, range?: vscode.Range): vscode.CompletionItem {
    const item = new vscode.CompletionItem(col.name, vscode.CompletionItemKind.Field);
    item.detail = `${col.dataType} — ${tableName}`;
    item.sortText = `${sortPrefix}${col.name}`;
    if (range) {
      item.range = range;
    }

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`Column: **\`${tableName}.${col.name}\`**\n\n`);
    md.appendMarkdown(`- **Type:** \`${col.dataType}\`\n`);
    md.appendMarkdown(`- **Nullable:** \`${col.isNullable ? 'YES' : 'NO'}\`\n`);
    if (col.defaultValue) {
      md.appendMarkdown(`- **Default:** \`${col.defaultValue}\`\n`);
    }
    if (col.comment) {
      md.appendMarkdown(`- **Description:** ${col.comment}\n`);
    }

    item.documentation = md;
    return item;
  }

  private createCteColumnCompletionItem(colName: string, cteName: string, sortPrefix: string, range?: vscode.Range): vscode.CompletionItem {
    const item = new vscode.CompletionItem(colName, vscode.CompletionItemKind.Field);
    item.detail = `CTE — ${cteName}`;
    item.sortText = `${sortPrefix}${colName}`;
    if (range) {
      item.range = range;
    }
    item.documentation = new vscode.MarkdownString(`Column **\`${cteName}.${colName}\`** (from CTE)`);
    return item;
  }

  private buildJoinConditionItems(
    joinCtx: JoinOnContext,
    ctes: Map<string, CteDefinition>,
    range?: vscode.Range
  ): vscode.CompletionItem[] {
    const getColumns = (tableName: string): string[] => {
      const cte = ctes.get(tableName.toLowerCase());
      if (cte) return cte.columns;
      return this.schemaManager.getColumnsForTable(tableName).map(c => c.name);
    };
    const simpleName = (tableName: string): string => {
      const parts = tableName.split('.');
      return parts[parts.length - 1];
    };
    const qualifierOf = (ref: JoinTableRef): string => ref.alias || simpleName(ref.table);
    const singularize = (name: string): string => (name.length > 1 && name.endsWith('s') ? name.slice(0, -1) : name);

    const rightRef = joinCtx.right;
    const rightCols = getColumns(rightRef.table);
    if (rightCols.length === 0) {
      return [];
    }
    const rightColsLower = new Map<string, string>();
    for (const c of rightCols) {
      const lower = c.toLowerCase();
      if (!rightColsLower.has(lower)) rightColsLower.set(lower, c);
    }
    const rightQual = qualifierOf(rightRef);
    const rightSimpleLower = simpleName(rightRef.table).toLowerCase();
    const rightFkNames = new Set([`${rightSimpleLower}_id`, `${singularize(rightSimpleLower)}_id`]);

    const candidates = new Map<string, { label: string; rank: number; subRank: number }>();
    const addCandidate = (label: string, rank: number, subRank: number) => {
      const key = label.toLowerCase();
      const existing = candidates.get(key);
      if (!existing || rank < existing.rank || (rank === existing.rank && subRank < existing.subRank)) {
        candidates.set(key, { label, rank, subRank });
      }
    };

    for (const leftRef of joinCtx.left) {
      const leftCols = getColumns(leftRef.table);
      if (leftCols.length === 0) continue;
      const leftColsLower = new Map<string, string>();
      for (const c of leftCols) {
        const lower = c.toLowerCase();
        if (!leftColsLower.has(lower)) leftColsLower.set(lower, c);
      }
      const leftQual = qualifierOf(leftRef);
      const leftSimpleLower = simpleName(leftRef.table).toLowerCase();
      const leftFkNames = new Set([`${leftSimpleLower}_id`, `${singularize(leftSimpleLower)}_id`]);

      // (b) FK pattern: left.id = right.<left>_id and right.id = left.<right>_id
      const leftId = leftColsLower.get('id');
      if (leftId) {
        for (const fkName of leftFkNames) {
          const rightFk = rightColsLower.get(fkName);
          if (rightFk) {
            addCandidate(`${leftQual}.${leftId} = ${rightQual}.${rightFk}`, 0, 0);
          }
        }
      }
      const rightId = rightColsLower.get('id');
      if (rightId) {
        for (const fkName of rightFkNames) {
          const leftFk = leftColsLower.get(fkName);
          if (leftFk) {
            addCandidate(`${leftQual}.${leftFk} = ${rightQual}.${rightId}`, 0, 0);
          }
        }
      }

      // (a) Same-named columns on both sides
      for (const [lowerCol, leftCol] of leftColsLower) {
        if (GENERIC_JOIN_COLUMNS.has(lowerCol)) continue;
        const rightCol = rightColsLower.get(lowerCol);
        if (rightCol) {
          const isIdLike = lowerCol === 'id' || lowerCol.endsWith('_id');
          addCandidate(`${leftQual}.${leftCol} = ${rightQual}.${rightCol}`, isIdLike ? 0 : 1, 1);
        }
      }
    }

    const sorted = Array.from(candidates.values())
      .sort((a, b) => a.rank - b.rank || a.subRank - b.subRank || a.label.localeCompare(b.label))
      .slice(0, MAX_JOIN_CONDITION_SUGGESTIONS);

    return sorted.map(entry => {
      const item = new vscode.CompletionItem(entry.label, vscode.CompletionItemKind.Snippet);
      item.insertText = entry.label;
      item.filterText = entry.label;
      item.detail = 'Join condition';
      item.sortText = `${entry.rank === 0 ? '0_0_' : '0_1_'}${entry.label}`;
      if (range) {
        item.range = range;
      }
      return item;
    });
  }

  public getSqlKeywords(sortPrefix: string, range?: vscode.Range): vscode.CompletionItem[] {
    const keywords = [
      'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN',
      'FULL JOIN', 'CROSS JOIN', 'ASOF JOIN', 'POSITIONAL JOIN', 'ON', 'AS',
      'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'WITH', 'UNION ALL',
      'UNION', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'QUALIFY', 'WINDOW', 'OVER',
      'PARTITION BY', 'DISTINCT', 'PIVOT', 'UNPIVOT', 'SAMPLE', 'COLUMNS',
      'EXCLUDE', 'REPLACE', 'AND', 'OR', 'NOT', 'IN', 'EXISTS', 'BETWEEN',
      'IS NULL', 'IS NOT NULL', 'DESC', 'ASC', 'ATTACH', 'DETACH', 'USE', 'PRAGMA'
    ];

    const items = keywords.map(kw => {
      const item = new vscode.CompletionItem(kw, vscode.CompletionItemKind.Keyword);
      item.sortText = `${sortPrefix}${kw}`;
      if (range) {
        item.range = range;
      }
      return item;
    });
    return [...items, ...this.getPatternOperatorKeywords(sortPrefix, range)];
  }

  public getPatternOperatorKeywords(sortPrefix: string, range?: vscode.Range): vscode.CompletionItem[] {
    return PATTERN_OPERATOR_KEYWORDS.map(keyword => {
      const item = new vscode.CompletionItem(keyword, vscode.CompletionItemKind.Keyword);
      item.sortText = `${sortPrefix}${keyword}`;
      if (range) {
        item.range = range;
      }
      return item;
    });
  }

  public getDuckDBTableFunctions(sortPrefix: string, range?: vscode.Range): vscode.CompletionItem[] {
    const functions = [
      {
        name: 'read_parquet',
        snippet: "read_parquet('${1:path/to/*.parquet}')",
        detail: 'DuckDB read_parquet reader',
        doc: 'Reads one or multiple Parquet files directly from local disk, S3, MinIO, or HTTP.'
      },
      {
        name: 'read_csv',
        snippet: "read_csv('${1:path/to/*.csv}', header=true, auto_detect=true)",
        detail: 'DuckDB read_csv reader',
        doc: 'Fast multi-threaded CSV reader with schema inference.'
      },
      {
        name: 'read_json',
        snippet: "read_json('${1:path/to/*.json}')",
        detail: 'DuckDB read_json reader',
        doc: 'Reads NDJSON or JSON files with automatic schema detection.'
      },
      {
        name: 'duckdb_tables()',
        snippet: 'duckdb_tables()',
        detail: 'Catalog Inspection',
        doc: 'Returns all tables present in the DuckDB session and attached catalogs.'
      },
      {
        name: 'duckdb_columns()',
        snippet: 'duckdb_columns()',
        detail: 'Catalog Inspection',
        doc: 'Returns all columns and their types present in the DuckDB session.'
      }
    ];

    const builtInItems = functions.map(fn => {
      const item = new vscode.CompletionItem(fn.name, vscode.CompletionItemKind.Function);
      item.insertText = new vscode.SnippetString(fn.snippet);
      item.detail = fn.detail;
      item.documentation = new vscode.MarkdownString(fn.doc);
      item.sortText = `${sortPrefix}${fn.name}`;
      if (range) {
        item.range = range;
      }
      return item;
    });
    return appendCatalogFunctionItems(builtInItems, range, fn => fn.tableFunction);
  }

  public getDuckDBColumnFunctions(sortPrefix: string, range?: vscode.Range): vscode.CompletionItem[] {
    const functions: DuckDBFunctionDefinition[] = [
      {
        name: 'COLUMNS(*)',
        snippet: 'COLUMNS(*)',
        detail: 'DuckDB Dynamic Column Selection',
        doc: 'Selects all columns dynamically, allowing expressions like MIN(COLUMNS(*)) or COLUMNS(*) + 1.'
      },
      {
        name: "COLUMNS('regex')",
        snippet: "COLUMNS('${1:regex_pattern}')",
        detail: 'DuckDB Regex Column Selection',
        doc: "Selects columns matching a regex pattern, e.g. COLUMNS('^lake_.*') or COLUMNS('.*_id$')."
      },
      {
        name: 'COLUMNS(lambda)',
        snippet: 'COLUMNS(${1:c} -> ${1:c} ${2:LIKE \'%_id\'})',
        detail: 'DuckDB Lambda Column Selection',
        doc: 'Selects columns matching a lambda predicate condition.'
      },
      {
        name: 'COLUMNS(* EXCLUDE)',
        snippet: 'COLUMNS(* EXCLUDE (${1:column_name}))',
        detail: 'DuckDB Star Expression with EXCLUDE',
        doc: 'Selects all columns except the specified excluded columns.'
      },
      {
        name: 'COLUMNS(* REPLACE)',
        snippet: 'COLUMNS(* REPLACE (${1:expression} AS ${2:column_name}))',
        detail: 'DuckDB Star Expression with REPLACE',
        doc: 'Selects all columns while replacing specific column expressions.'
      },
      {
        name: 'EXCLUDE',
        snippet: 'EXCLUDE (${1:column_name})',
        detail: 'DuckDB Star Modifier',
        doc: 'Excludes specific column(s) from * or COLUMNS(*).'
      },
      {
        name: 'REPLACE',
        snippet: 'REPLACE (${1:expression} AS ${2:column_name})',
        detail: 'DuckDB Star Modifier',
        doc: 'Replaces specific column(s) within * or COLUMNS(*).'
      },
      // ─── DuckDB Window & Analytical Functions ─────────────────────────
      {
        name: 'row_number()',
        snippet: 'row_number()',
        detail: 'DuckDB Window: Row Number',
        doc: 'Assigns a unique, sequential integer to each row within a window partition, starting at 1.'
      },
      {
        name: 'rank()',
        snippet: 'rank()',
        detail: 'DuckDB Window: Rank with Gaps',
        doc: 'Returns the rank of the current row with gaps; ties share the same rank, leaving gaps in subsequent ranks.'
      },
      {
        name: 'dense_rank()',
        snippet: 'dense_rank()',
        detail: 'DuckDB Window: Dense Rank (No Gaps)',
        doc: 'Returns the rank of the current row without gaps; consecutive groups always receive consecutive rank numbers.'
      },
      {
        name: 'percent_rank()',
        snippet: 'percent_rank()',
        detail: 'DuckDB Window: Relative Rank Percentile',
        doc: 'Calculates the relative rank of the current row: (rank() - 1) / (total partition rows - 1).'
      },
      {
        name: 'cume_dist()',
        snippet: 'cume_dist()',
        detail: 'DuckDB Window: Cumulative Distribution',
        doc: 'Calculates the cumulative distribution of a value within a window partition.'
      },
      {
        name: 'ntile()',
        snippet: 'ntile(${1:num_buckets})',
        detail: 'DuckDB Window: Ntile Buckets',
        doc: 'Divides rows in partition into num_buckets as equally as possible and returns bucket number from 1 to num_buckets.'
      },
      {
        name: 'lag()',
        snippet: 'lag(${1:col})',
        detail: 'DuckDB Window: Lag Previous Row',
        doc: 'Accesses data from a preceding row at a specified offset without needing a self-join.'
      },
      {
        name: 'lead()',
        snippet: 'lead(${1:col})',
        detail: 'DuckDB Window: Lead Subsequent Row',
        doc: 'Accesses data from a following row at a specified offset without needing a self-join.'
      },
      {
        name: 'first_value()',
        snippet: 'first_value(${1:col})',
        detail: 'DuckDB Window: First Value in Frame',
        doc: 'Returns the value evaluated at the first row of the window frame.'
      },
      {
        name: 'last_value()',
        snippet: 'last_value(${1:col})',
        detail: 'DuckDB Window: Last Value in Frame',
        doc: 'Returns the value evaluated at the last row of the window frame.'
      },
      {
        name: 'nth_value()',
        snippet: 'nth_value(${1:col}, ${2:1})',
        detail: 'DuckDB Window: Nth Value in Frame',
        doc: 'Returns the value evaluated at the nth row of the window frame (1-based index).'
      },
      {
        name: 'OVER (PARTITION BY ...)',
        snippet: 'OVER (PARTITION BY ${1:col} ORDER BY ${2:col})',
        detail: 'DuckDB Window Clause',
        doc: 'Defines window partitioning and ordering specification for window functions.'
      },
      {
        name: 'PARTITION BY',
        snippet: 'PARTITION BY ${1:column}',
        detail: 'DuckDB Window Partitioning',
        doc: 'Divides the result set into partitions to which the window function is independently applied.'
      },
      {
        name: 'QUALIFY',
        snippet: 'QUALIFY ${1:row_number() OVER (PARTITION BY ${2:id} ORDER BY ${3:date} DESC)} = 1',
        detail: 'DuckDB Window Filter Clause',
        doc: 'Filters rows based on the result of a window function directly, without needing a subquery or CTE.'
      },

      // ─── DuckDB List & Array Functions (https://duckdb.org/docs/sql/functions) ────
      {
        name: 'list()',
        snippet: 'list(${1:column})',
        detail: 'DuckDB List Aggregation',
        doc: 'Aggregates column values into a DuckDB LIST (array).'
      },
      {
        name: 'list_extract()',
        snippet: 'list_extract(${1:list_col}, ${2:1})',
        detail: 'DuckDB List: Extract by Index',
        doc: 'Extracts element at 1-based index from list. Equivalent to list[index].'
      },
      {
        name: 'list_element()',
        snippet: 'list_element(${1:list_col}, ${2:1})',
        detail: 'DuckDB List: Element by Index',
        doc: 'Extracts the element at 1-based index from a list.'
      },
      {
        name: 'list_append()',
        snippet: 'list_append(${1:list_col}, ${2:element})',
        detail: 'DuckDB List: Append',
        doc: 'Appends an element to the end of a list.'
      },
      {
        name: 'list_prepend()',
        snippet: 'list_prepend(${1:element}, ${2:list_col})',
        detail: 'DuckDB List: Prepend',
        doc: 'Prepends an element to the start of a list.'
      },
      {
        name: 'list_concat()',
        snippet: 'list_concat(${1:list1}, ${2:list2})',
        detail: 'DuckDB List: Concatenate Lists',
        doc: 'Concatenates two lists into a single list.'
      },
      {
        name: 'list_contains()',
        snippet: 'list_contains(${1:list_col}, ${2:element})',
        detail: 'DuckDB List: Contains Element',
        doc: 'Returns true if the list contains the given element.'
      },
      {
        name: 'list_position()',
        snippet: 'list_position(${1:list_col}, ${2:element})',
        detail: 'DuckDB List: Position of Element',
        doc: 'Returns 1-based index of element in list, or NULL if not found.'
      },
      {
        name: 'list_slice()',
        snippet: 'list_slice(${1:list_col}, ${2:1}, ${3:3})',
        detail: 'DuckDB List: Slice Sublist',
        doc: 'Extracts a slice of a list from begin to end index.'
      },
      {
        name: 'list_sort()',
        snippet: 'list_sort(${1:list_col})',
        detail: 'DuckDB List: Sort Elements',
        doc: 'Sorts elements of a list in ascending order.'
      },
      {
        name: 'list_reverse()',
        snippet: 'list_reverse(${1:list_col})',
        detail: 'DuckDB List: Reverse Order',
        doc: 'Reverses the order of elements in a list.'
      },
      {
        name: 'list_distinct()',
        snippet: 'list_distinct(${1:list_col})',
        detail: 'DuckDB List: Deduplicate Elements',
        doc: 'Removes duplicate elements from a list.'
      },
      {
        name: 'list_unique()',
        snippet: 'list_unique(${1:list_col})',
        detail: 'DuckDB List: Count Unique Elements',
        doc: 'Returns count of unique non-null elements in a list.'
      },
      {
        name: 'list_transform()',
        snippet: 'list_transform(${1:list_col}, ${2:x} -> ${3:x * 2})',
        detail: 'DuckDB List: Lambda Transform (Map)',
        doc: 'Transforms each element in list using a lambda function expression.'
      },
      {
        name: 'list_filter()',
        snippet: 'list_filter(${1:list_col}, ${2:x} -> ${3:x IS NOT NULL})',
        detail: 'DuckDB List: Lambda Filter',
        doc: 'Filters elements in list based on a boolean lambda condition.'
      },
      {
        name: 'list_reduce()',
        snippet: 'list_reduce(${1:list_col}, (${2:s, x}) -> ${3:s + x})',
        detail: 'DuckDB List: Lambda Reduce',
        doc: 'Reduces list elements to a single scalar value using an accumulator lambda.'
      },
      {
        name: 'list_aggregate()',
        snippet: "list_aggregate(${1:list_col}, '${2:sum}')",
        detail: 'DuckDB List: Aggregate List Elements',
        doc: 'Executes an aggregate function (e.g. sum, min, max, avg, string_agg) on list elements.'
      },
      {
        name: 'flatten()',
        snippet: 'flatten(${1:list_of_lists})',
        detail: 'DuckDB List: Flatten Nested Lists',
        doc: 'Flattens a list of lists into a single 1D list.'
      },
      {
        name: 'generate_series()',
        snippet: 'generate_series(${1:1}, ${2:10})',
        detail: 'DuckDB Series Generator',
        doc: 'Generates a table/list of sequential values from start to stop.'
      },
      {
        name: 'range()',
        snippet: 'range(${1:0}, ${2:10})',
        detail: 'DuckDB Range Generator',
        doc: 'Generates sequential values from start up to stop.'
      },
      {
        name: 'string_agg()',
        snippet: "string_agg(${1:column}, '${2:, '})",
        detail: 'DuckDB String Aggregation',
        doc: 'Concatenates strings into a single string separated by delimiter.'
      },
      {
        name: 'array_agg()',
        snippet: 'array_agg(${1:column})',
        detail: 'DuckDB Array Aggregation',
        doc: 'Aggregates values into an array/list.'
      },

      // ─── DuckDB Aggregation & Utility Functions ─────────────────────────
      // Common scalar functions are kept as bare names so typing the name
      // filters naturally, while the snippet still inserts its arguments.
      {
        name: 'DISTINCT ON …',
        snippet: 'DISTINCT ON (${1:column})',
        detail: 'DuckDB SELECT clause: one row per distinct key',
        doc: 'Returns one row per unique ON expression. Add ORDER BY to control which row is selected.'
      },
      {
        name: 'CASE WHEN …',
        snippet: 'CASE WHEN ${1:condition} THEN ${2:value} ELSE ${3:default} END',
        detail: 'SQL CASE expression',
        doc: 'Selects a value based on one or more conditions.'
      },
      { name: 'abs', snippet: 'abs(${1:value})', detail: 'DuckDB Math: Absolute Value', doc: 'Returns the absolute value of a number.' },
      { name: 'ceil', snippet: 'ceil(${1:value})', detail: 'DuckDB Math: Ceiling', doc: 'Rounds a number up to the nearest integer.' },
      { name: 'floor', snippet: 'floor(${1:value})', detail: 'DuckDB Math: Floor', doc: 'Rounds a number down to the nearest integer.' },
      { name: 'round', snippet: 'round(${1:value}, ${2:digits})', detail: 'DuckDB Math: Round', doc: 'Rounds a number to the requested number of decimal places.' },
      { name: 'sqrt', snippet: 'sqrt(${1:value})', detail: 'DuckDB Math: Square Root', doc: 'Returns the square root of a number.' },
      { name: 'power', snippet: 'power(${1:base}, ${2:exponent})', detail: 'DuckDB Math: Power', doc: 'Raises a number to a power.' },
      { name: 'greatest', snippet: 'greatest(${1:value1}, ${2:value2})', detail: 'DuckDB Scalar: Greatest', doc: 'Returns the largest of the supplied values.' },
      { name: 'least', snippet: 'least(${1:value1}, ${2:value2})', detail: 'DuckDB Scalar: Least', doc: 'Returns the smallest of the supplied values.' },
      { name: 'lower', snippet: 'lower(${1:string})', detail: 'DuckDB Text: Lowercase', doc: 'Converts a string to lowercase.' },
      { name: 'upper', snippet: 'upper(${1:string})', detail: 'DuckDB Text: Uppercase', doc: 'Converts a string to uppercase.' },
      { name: 'trim', snippet: 'trim(${1:string})', detail: 'DuckDB Text: Trim', doc: 'Removes leading and trailing whitespace.' },
      { name: 'length', snippet: 'length(${1:string})', detail: 'DuckDB Text: Length', doc: 'Returns the number of characters in a string or elements in a list.' },
      { name: 'substring', snippet: 'substring(${1:string}, ${2:start}, ${3:length})', detail: 'DuckDB Text: Substring', doc: 'Extracts a substring starting at the requested position.' },
      { name: 'concat', snippet: 'concat(${1:value1}, ${2:value2})', detail: 'DuckDB Text: Concatenate', doc: 'Concatenates strings or other values.' },
      { name: 'concat_ws', snippet: "concat_ws('${1:separator}', ${2:value1}, ${3:value2})", detail: 'DuckDB Text: Concatenate with Separator', doc: 'Concatenates values using a separator.' },
      { name: 'replace', snippet: "replace(${1:string}, '${2:search}', '${3:replacement}')", detail: 'DuckDB Text: Replace', doc: 'Replaces occurrences of a substring.' },
      { name: 'regexp_matches', snippet: "regexp_matches(${1:string}, '${2:pattern}')", detail: 'DuckDB Text: Regular Expression Match', doc: 'Returns whether a string matches a regular expression.' },
      { name: 'regexp_extract', snippet: "regexp_extract(${1:string}, '${2:pattern}', ${3:group_index})", detail: 'DuckDB Text: Regular Expression Extract', doc: 'Extracts a capture group from a regular expression match.' },
      { name: 'regexp_replace', snippet: "regexp_replace(${1:string}, '${2:pattern}', '${3:replacement}')", detail: 'DuckDB Text: Regular Expression Replace', doc: 'Replaces regular expression matches in a string.' },
      { name: 'date_part', snippet: "date_part('${1:part}', ${2:date_or_timestamp})", detail: 'DuckDB Date: Extract Part', doc: 'Extracts a field such as year, month, or day from a date or timestamp.' },
      { name: 'date_diff', snippet: "date_diff('${1:part}', ${2:start_date}, ${3:end_date})", detail: 'DuckDB Date: Difference', doc: 'Counts date-part boundaries between two dates or timestamps.' },
      { name: 'now', snippet: 'now()', detail: 'DuckDB Date: Current Timestamp', doc: 'Returns the current transaction timestamp.' },
      { name: 'current_date', snippet: 'current_date', detail: 'DuckDB Date: Current Date', doc: 'Returns the current date.' },
      { name: 'current_timestamp', snippet: 'current_timestamp', detail: 'DuckDB Date: Current Timestamp', doc: 'Returns the current timestamp.' },
      { name: 'json_extract', snippet: "json_extract(${1:json}, '${2:path}')", detail: 'DuckDB JSON: Extract', doc: 'Extracts a JSON value at the specified JSON path.' },
      { name: 'json_extract_string', snippet: "json_extract_string(${1:json}, '${2:path}')", detail: 'DuckDB JSON: Extract String', doc: 'Extracts a JSON value as a VARCHAR.' },
      { name: 'json_keys', snippet: 'json_keys(${1:json})', detail: 'DuckDB JSON: Keys', doc: 'Returns the keys from a JSON object.' },
      { name: 'count(*)', snippet: 'count(*)', detail: 'Aggregate function' },
      { name: 'sum', snippet: 'sum(${1:column})', detail: 'Aggregate function' },
      { name: 'avg', snippet: 'avg(${1:column})', detail: 'Aggregate function' },
      { name: 'min', snippet: 'min(${1:column})', detail: 'Aggregate function' },
      { name: 'max', snippet: 'max(${1:column})', detail: 'Aggregate function' },
      { name: 'coalesce', snippet: 'coalesce(${1:val1}, ${2:val2})', detail: 'Return first non-null' },
      { name: 'date_trunc', snippet: "date_trunc('${1:day}', ${2:timestamp_col})", detail: 'Truncate timestamp to interval' },
      { name: 'strftime', snippet: "strftime(${1:timestamp_col}, '${2:%Y-%m-%d}')", detail: 'Format timestamp as string' },
      { name: 'unnest()', snippet: 'unnest(${1:array_col})', detail: 'Unnest array/list into rows' },
      { name: 'struct_pack', snippet: 'struct_pack(${1:key := val})', detail: 'Create struct' },
      { name: 'quantile_cont', snippet: 'quantile_cont(${1:col}, ${2:0.5})', detail: 'Continuous quantile/percentile' }
    ];

    functions.push(...DUCKDB_LIST_FUNCTIONS);
    const seen = new Set<string>();
    const uniqueFunctions = functions.filter(fn => {
      const key = fn.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const builtInItems = uniqueFunctions.map(fn => {
      const item = new vscode.CompletionItem(fn.name, vscode.CompletionItemKind.Function);
      item.insertText = new vscode.SnippetString(fn.snippet);
      item.detail = fn.detail;
      if (fn.doc) {
        item.documentation = new vscode.MarkdownString(fn.doc);
      }
      if (fn.filterText) {
        item.filterText = fn.filterText;
      }
      item.sortText = `${sortPrefix}${fn.name}`;
      if (range) {
        item.range = range;
      }
      return item;
    });
    return appendCatalogFunctionItems(
      builtInItems,
      range,
      fn => !fn.tableFunction || fn.category === 'list' || (fn.name === 'read_text' && fn.category === 'text')
    );
  }
}

function appendCatalogFunctionItems(
  existingItems: vscode.CompletionItem[],
  range: vscode.Range | undefined,
  include: (definition: DuckDBCatalogFunctionDefinition) => boolean
): vscode.CompletionItem[] {
  const items = [...existingItems];
  const existingNames = new Set(existingItems.map(item => canonicalFunctionName(String(item.label))));

  for (const definition of DUCKDB_2_FUNCTIONS) {
    const canonicalName = canonicalFunctionName(definition.name);
    if (!include(definition) || existingNames.has(canonicalName)) {
      continue;
    }

    const item = new vscode.CompletionItem(definition.name, vscode.CompletionItemKind.Function);
    const snippet = buildFunctionSnippet(definition);
    item.insertText = new vscode.SnippetString(snippet);
    item.detail = definition.tableFunction
      ? `DuckDB 2.0 table function (${definition.category})`
      : `DuckDB 2.0 ${definition.category.replace(/_/g, ' ')} function${definition.aliasOf ? ` • alias of ${definition.aliasOf}` : ''}`;
    item.documentation = new vscode.MarkdownString(
      `Signature: \`${definition.signature}\`\n\n` +
      `${definition.aliasOf ? `Alias of \`${definition.aliasOf}\`.\n\n` : ''}` +
      `[DuckDB 2.0 reference](https://duckdb.org/docs/2.0/sql/functions/${definition.category})`
    );
    item.sortText = `2_${definition.name}`;
    item.filterText = definition.name;
    if (range) {
      item.range = range;
    }

    items.push(item);
    existingNames.add(canonicalName);
  }

  return items;
}

function canonicalFunctionName(label: string): string {
  return label.toLowerCase().replace(/\(\)$/, '').trim();
}

function deduplicateCompletionItems(items: vscode.CompletionItem[]): vscode.CompletionItem[] {
  const seen = new Set<string>();
  return items.filter(item => {
    const key = `${item.kind}:${canonicalFunctionName(String(item.label))}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function buildFunctionSnippet(definition: DuckDBCatalogFunctionDefinition): string {
  const functionName = definition.name.toLowerCase();
  if (functionName === 'switch') {
    return 'switch(${1:key}, ${2:map}, ${3:default})';
  }
  if (functionName === 'query') {
    return "query('${1:SELECT ...}')";
  }
  if (functionName === 'query_table') {
    return "query_table('${1:table_name}', ${2:false})";
  }
  if (functionName === 'read_blob' || functionName === 'read_text') {
    return `${definition.name}(\'\${1:path/to/file}\')`;
  }
  if (functionName === 'glob') {
    return "glob('${1:path/pattern}')";
  }
  if (functionName === 'date_part') {
    return "date_part('${1:part}', ${2:time})";
  }
  if (functionName === 'map_from_entries') {
    return 'map_from_entries(${1:entries})';
  }
  if (definition.tableFunction && functionName === 'repeat') {
    return 'repeat(${1:value}, ${2:count})';
  }

  const signature = definition.signature;
  const openParen = signature.indexOf('(');
  if (openParen === -1) {
    return definition.name;
  }

  let depth = 0;
  let closeParen = -1;
  for (let index = openParen; index < signature.length; index++) {
    if (signature[index] === '(') depth++;
    else if (signature[index] === ')' && --depth === 0) {
      closeParen = index;
      break;
    }
  }
  if (closeParen === -1) {
    return `${definition.name}()`;
  }

  const argumentText = removeOptionalSignatureParts(signature.slice(openParen + 1, closeParen)).trim();
  if (!argumentText) {
    return `${definition.name}()`;
  }

  const specialGrammar = definition.name.toLowerCase();
  if ((specialGrammar === 'extract' || specialGrammar === 'position') && /\s+(?:FROM|IN)\s+/i.test(argumentText)) {
    const separator = specialGrammar === 'extract' ? 'FROM' : 'IN';
    const parts = argumentText.split(new RegExp(`\\s+${separator}\\s+`, 'i'));
    if (parts.length === 2) {
      return `${definition.name}(${parameterSnippet(parts[0], 1)} ${separator} ${parameterSnippet(parts[1], 2)})`;
    }
  }

  const args = splitTopLevelArguments(argumentText);
  return `${definition.name}(${args.map((arg, index) => parameterSnippet(arg, index + 1)).join(', ')})`;
}

function removeOptionalSignatureParts(signature: string): string {
  let result = '';
  let optionalDepth = 0;
  for (const char of signature) {
    if (char === '[') {
      optionalDepth++;
      continue;
    }
    if (char === ']' && optionalDepth > 0) {
      optionalDepth--;
      continue;
    }
    if (optionalDepth === 0) {
      result += char;
    }
  }
  return result;
}

function splitTopLevelArguments(signature: string): string[] {
  const args: string[] = [];
  let current = '';
  let depth = 0;
  for (const char of signature) {
    if (char === '(') depth++;
    else if (char === ')' && depth > 0) depth--;
    if (char === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) {
    args.push(current.trim());
  }
  return args;
}

function parameterSnippet(rawParameter: string, index: number): string {
  const parameter = rawParameter.trim();
  if (!parameter || parameter === '...') {
    return `\${${index}:value}`;
  }

  const namedParameter = parameter.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*(.*)$/);
  if (namedParameter) {
    return `${namedParameter[1]} := \${${index}:${placeholderName(namedParameter[2], index)}}`;
  }

  if (/^lambda\s*\(/i.test(parameter)) {
    return `\${${index}:x -> x}`;
  }

  const quoted = parameter.match(/^'([^']+)'$/);
  if (quoted) {
    return `'\${${index}:${placeholderName(quoted[1], index)}}'`;
  }

  if (/^struct\s*\(/i.test(parameter)) {
    return `\${${index}:entries}`;
  }

  const name = parameter.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
  if (!name) {
    return `\${${index}:value}`;
  }
  const candidate = name[1];
  const typeOnly = /^(?:BIGINT|INTEGER|INT|DOUBLE|FLOAT|VARCHAR|STRING|BOOLEAN|TIMESTAMPTZ|TIMESTAMP|TIME|DATE|BLOB|NUMERIC|DECIMAL|ANY)$/i.test(candidate);
  return `\${${index}:${typeOnly ? 'value' : placeholderName(candidate, index)}}`;
}

const CLAUSE_KEYWORD_PLACEHOLDERS = new Set([
  'from', 'where', 'group', 'order', 'having', 'limit', 'offset',
  'select', 'join', 'set', 'values', 'union', 'intersect', 'except'
]);

function placeholderName(value: string, index: number): string {
  const cleaned = value.replace(/\.\.\.$/, '').replace(/[^A-Za-z0-9_]/g, '');
  if (!cleaned || /^(?:any|expr|value)$/i.test(cleaned)) {
    return `value${index}`;
  }
  return CLAUSE_KEYWORD_PLACEHOLDERS.has(cleaned.toLowerCase()) ? `${cleaned}_val` : cleaned;
}
