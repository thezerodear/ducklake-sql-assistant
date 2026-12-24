// test/qol_v050_completion.test.js
// Tests for v0.5.0 completion improvements:
// 1. Multi-part dot completion
// 2. CTE autocomplete
// 3. JOIN ... ON key suggestions
// 4. f-string interpolation guard

const { describe, it } = require('node:test');
const assert = require('node:assert');

// Install headless VS Code shim before loading extension modules
const { mockVscode } = require('./e2e/harness/vscodeShim');

const { SqlContextAnalyzer, SqlContextType } = require('../dist/parser/sqlContext');
const {
  extractCtes,
  findJoinOnContext,
  isInsideFStringInterpolation
} = require('../dist/parser/sqlInsights');
const { DuckLakeCompletionProvider } = require('../dist/providers/completionProvider');

function makeColumn(name, dataType = 'VARCHAR', isNullable = true) {
  return { name, dataType, isNullable };
}

function makeTable(schema, name, columns, databaseAlias = 'lake', type = 'BASE TABLE') {
  return {
    schema,
    name,
    fullName: `${schema}.${name}`,
    type,
    databaseAlias,
    columns: columns.map(c => (typeof c === 'string' ? makeColumn(c) : c))
  };
}

function createMockSchemaManager(databases = []) {
  const allTables = databases.flatMap(db => db.tables);

  const getTables = (dbNameOrAlias) => {
    if (!dbNameOrAlias) return allTables;
    const clean = dbNameOrAlias.toLowerCase().trim();
    const db = databases.find(
      d => d.connectionName.toLowerCase() === clean || d.databaseAlias.toLowerCase() === clean
    );
    return db ? db.tables : [];
  };

  const findTable = (nameOrAlias, dbNameOrAlias) => {
    const clean = nameOrAlias.toLowerCase().trim().replace(/["`]/g, '');
    if (dbNameOrAlias) {
      const dbTables = getTables(dbNameOrAlias);
      const hit = dbTables.find(
        t => t.fullName.toLowerCase() === clean || t.name.toLowerCase() === clean
      );
      if (hit) return hit;
    }

    if (clean.includes('.')) {
      const parts = clean.split('.');
      if (parts.length >= 3) {
        const [dbPart, schPart, tblPart] = parts;
        const match = getTables(dbPart).find(
          t => t.schema.toLowerCase() === schPart && t.name.toLowerCase() === tblPart
        );
        if (match) return match;
      }
      if (parts.length === 2) {
        const [p1, p2] = parts;
        const dbHit = getTables(p1).find(t => t.name.toLowerCase() === p2);
        if (dbHit) return dbHit;
        const schHit = allTables.find(
          t => t.schema.toLowerCase() === p1 && t.name.toLowerCase() === p2
        );
        if (schHit) return schHit;
      }
    }

    return allTables.find(
      t => t.name.toLowerCase() === clean || t.fullName.toLowerCase() === clean
    );
  };

  return {
    readConfig: () => ({
      enableSmartHeuristic: true,
      suggestDuckDBFunctions: true
    }),
    getDatabases: () => databases,
    getTables,
    findTable,
    getColumnsForTable: (tableName, dbNameOrAlias) => {
      const tbl = findTable(tableName, dbNameOrAlias);
      return tbl ? tbl.columns : [];
    },
    getAllColumns: () => allTables.flatMap(table => table.columns.map(column => ({ column, table })))
  };
}

function createSampleSchemaManager() {
  const lakeTables = [
    makeTable('main', 'users', [
      makeColumn('id', 'BIGINT', false),
      makeColumn('email', 'VARCHAR'),
      makeColumn('name', 'VARCHAR'),
      makeColumn('status', 'VARCHAR'),
      makeColumn('type', 'VARCHAR'),
      makeColumn('description', 'VARCHAR'),
      makeColumn('created_at', 'TIMESTAMP'),
      makeColumn('updated_at', 'TIMESTAMP'),
      makeColumn('org_id', 'BIGINT'),
      makeColumn('region_code', 'VARCHAR')
    ], 'lake'),
    makeTable('main', 'orders', [
      makeColumn('id', 'BIGINT', false),
      makeColumn('user_id', 'BIGINT'),
      makeColumn('org_id', 'BIGINT'),
      makeColumn('amount', 'DOUBLE'),
      makeColumn('name', 'VARCHAR'),
      makeColumn('status', 'VARCHAR'),
      makeColumn('type', 'VARCHAR'),
      makeColumn('description', 'VARCHAR'),
      makeColumn('created_at', 'TIMESTAMP'),
      makeColumn('updated_at', 'TIMESTAMP'),
      makeColumn('region_code', 'VARCHAR')
    ], 'lake'),
    makeTable('main', 'invoices', [
      makeColumn('id', 'BIGINT', false),
      makeColumn('orders_id', 'BIGINT'),
      makeColumn('total', 'DOUBLE')
    ], 'lake'),
    makeTable('analytics', 'events', [
      makeColumn('id', 'BIGINT', false),
      makeColumn('event_name', 'VARCHAR')
    ], 'lake'),
    makeTable('My Schema', 'My Table', [
      makeColumn('id', 'BIGINT', false),
      makeColumn('label', 'VARCHAR')
    ], 'lake'),
    makeTable('main', 'ลูกค้า', [
      makeColumn('รหัสลูกค้า', 'BIGINT', false),
      makeColumn('ชื่อ', 'VARCHAR')
    ], 'lake'),
    makeTable('main', 'คำสั่งซื้อ', [
      makeColumn('รหัสคำสั่ง', 'BIGINT', false),
      makeColumn('รหัสลูกค้า', 'BIGINT'),
      makeColumn('ยอดรวม', 'DOUBLE')
    ], 'lake')
  ];

  const salesTables = [
    makeTable('main', 'deals', [
      makeColumn('id', 'BIGINT', false),
      makeColumn('value', 'DOUBLE')
    ], 'sales')
  ];

  return createMockSchemaManager([
    { connectionName: 'lake', databaseAlias: 'lake', catalogType: 'server', status: 'connected', tables: lakeTables },
    { connectionName: 'sales', databaseAlias: 'sales', catalogType: 'server', status: 'connected', tables: salesTables }
  ]);
}

function createMockDocument(content, uriPath = 'c:/project/test.py') {
  const lines = content.split(/\r?\n/);
  const lineOffsets = [0];
  let cur = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    cur = content.indexOf('\n', cur) + 1;
    lineOffsets.push(cur);
  }

  return {
    uri: mockVscode.Uri.file(uriPath),
    getText: (range) => {
      if (!range) return content;
      const start = lineOffsets[range.start.line] + range.start.character;
      const end = lineOffsets[range.end.line] + range.end.character;
      return content.slice(start, end);
    },
    lineCount: lines.length,
    lineAt: (lineNum) => {
      const text = lines[lineNum];
      return {
        text,
        range: new mockVscode.Range(lineNum, 0, lineNum, text.length),
        rangeIncludingLineBreak: new mockVscode.Range(lineNum, 0, lineNum + 1, 0)
      };
    },
    offsetAt: (position) => (lineOffsets[position.line] || 0) + position.character,
    positionAt: (offset) => {
      let line = 0;
      for (let i = 0; i < lineOffsets.length; i++) {
        if (offset >= lineOffsets[i]) line = i;
        else break;
      }
      return new mockVscode.Position(line, offset - lineOffsets[line]);
    },
    getWordRangeAtPosition: (position, regex) => {
      const lineText = lines[position.line] || '';
      let start = position.character;
      let end = position.character;
      const reg = regex || /[a-zA-Z0-9_]+/;
      while (start > 0 && reg.test(lineText.slice(start - 1, end))) start--;
      while (end < lineText.length && reg.test(lineText.slice(start, end + 1))) end++;
      if (start === end) return undefined;
      return new mockVscode.Range(position.line, start, position.line, end);
    }
  };
}

function positionAtEndOfToken(content, token) {
  const idx = content.indexOf(token);
  assert.ok(idx !== -1, `Token not found: ${token}`);
  const doc = createMockDocument(content);
  return { doc, pos: doc.positionAt(idx + token.length) };
}

// =========================================================================
// Task 1: Multi-part dot completion
// =========================================================================
describe('Task 1: Multi-part dot completion', () => {
  it('1.1: SqlContextAnalyzer captures full 2-part db.schema qualifier lake.main.', () => {
    const analysis = SqlContextAnalyzer.analyze('SELECT * FROM lake.main.', 'SELECT * FROM lake.main.');
    assert.strictEqual(analysis.contextType, SqlContextType.DOT_COLUMN);
    assert.strictEqual(analysis.dotQualifier, 'lake.main');
    assert.strictEqual(analysis.dotPrefix, '');
  });

  it('1.2: SqlContextAnalyzer captures dotPrefix for partial table after lake.main.us', () => {
    const analysis = SqlContextAnalyzer.analyze('SELECT * FROM lake.main.us', 'SELECT * FROM lake.main.us');
    assert.strictEqual(analysis.contextType, SqlContextType.DOT_COLUMN);
    assert.strictEqual(analysis.dotQualifier, 'lake.main');
    assert.strictEqual(analysis.dotPrefix, 'us');
  });

  it('1.3: SqlContextAnalyzer captures 2-part schema.table qualifier main.users.', () => {
    const analysis = SqlContextAnalyzer.analyze('SELECT main.users.', 'SELECT main.users.');
    assert.strictEqual(analysis.contextType, SqlContextType.DOT_COLUMN);
    assert.strictEqual(analysis.dotQualifier, 'main.users');
  });

  it('1.4: SqlContextAnalyzer captures quoted schema with space "My Schema".tbl.', () => {
    const analysis = SqlContextAnalyzer.analyze('SELECT "My Schema".tbl.', 'SELECT "My Schema".tbl.');
    assert.strictEqual(analysis.contextType, SqlContextType.DOT_COLUMN);
    assert.strictEqual(analysis.dotQualifier, 'My Schema.tbl');
  });

  it('1.5: SqlContextAnalyzer resolves alias only on the full qualifier', () => {
    const fullSql = 'SELECT lake.u. FROM users u';
    const analysis = SqlContextAnalyzer.analyze('SELECT lake.u.', fullSql);
    assert.strictEqual(analysis.contextType, SqlContextType.DOT_COLUMN);
    assert.strictEqual(analysis.dotQualifier, 'lake.u');
  });

  it('1.6: Single-segment alias u. still resolves to aliased table columns', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nSELECT u.\nFROM users u\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'SELECT u.');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const labels = items.map(i => i.label);
    assert.ok(labels.includes('email'));
    assert.ok(labels.includes('id'));
  });

  it('1.7: lake.main. returns only tables in lake.main (not sales.main or lake.analytics)', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nSELECT * FROM lake.main.\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'lake.main.');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const labels = items.map(i => i.label);
    assert.ok(labels.includes('users'));
    assert.ok(labels.includes('orders'));
    assert.ok(!labels.includes('deals'), 'Should not include sales.main.deals');
    assert.ok(!labels.includes('events'), 'Should not include lake.analytics.events');
  });

  it('1.8: main.users. returns columns of users (not schema table list)', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nSELECT main.users.\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'main.users.');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const labels = items.map(i => i.label);
    assert.ok(labels.includes('email'));
    assert.ok(labels.includes('org_id'));
    assert.ok(!labels.includes('orders'), '2-part schema.table must not trigger db.schema table listing');
  });

  it('1.9: 3-part lake.main.users. returns columns and does not trigger db.schema branch', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nSELECT lake.main.users.\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'lake.main.users.');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const labels = items.map(i => i.label);
    assert.ok(labels.includes('email'));
    assert.ok(!labels.includes('deals'));
  });

  it('1.10: Quoted "My Schema"."My Table". returns columns', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nSELECT "My Schema"."My Table".\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, '"My Schema"."My Table".');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const labels = items.map(i => i.label);
    assert.ok(labels.includes('id'));
    assert.ok(labels.includes('label'));
  });
});

// =========================================================================
// Task 2: CTE autocomplete
// =========================================================================
describe('Task 2: CTE autocomplete', () => {
  it('2.1: extractCtes parses plain refs, AS aliases, qualified refs, skips * and unnamed expressions', () => {
    const sql = `
      WITH summary AS (
        SELECT
          u.id,
          email,
          COUNT(*),
          amount + 1,
          amount * 2 AS doubled,
          *,
          u.*
        FROM users u
      )
      SELECT * FROM summary
    `;
    const ctes = extractCtes(sql);
    assert.ok(ctes.has('summary'));
    assert.deepStrictEqual(ctes.get('summary'), {
      name: 'summary',
      columns: ['id', 'email', 'doubled']
    });
  });

  it('2.2: extractCtes handles multiple CTEs and explicit column list', () => {
    const sql = `
      WITH a AS (SELECT id, name FROM users),
           b(x, y) AS (SELECT id, amount FROM orders)
      SELECT * FROM b
    `;
    const ctes = extractCtes(sql);
    assert.deepStrictEqual(ctes.get('a').columns, ['id', 'name']);
    assert.deepStrictEqual(ctes.get('b'), { name: 'b', columns: ['x', 'y'] });
  });

  it('2.3: extractCtes handles WITH RECURSIVE', () => {
    const sql = `
      WITH RECURSIVE tree(n, parent_id) AS (
        SELECT 1, NULL
        UNION ALL
        SELECT n + 1, n FROM tree WHERE n < 10
      )
      SELECT * FROM tree
    `;
    const ctes = extractCtes(sql);
    assert.deepStrictEqual(ctes.get('tree'), { name: 'tree', columns: ['n', 'parent_id'] });
  });

  it('2.4: extractCtes handles AS MATERIALIZED and AS NOT MATERIALIZED', () => {
    const sql = `
      WITH m1 AS MATERIALIZED (SELECT id, total FROM invoices),
           m2(a, b) AS NOT MATERIALIZED (SELECT id, total FROM m1)
      SELECT * FROM m2
    `;
    const ctes = extractCtes(sql);
    assert.deepStrictEqual(ctes.get('m1'), { name: 'm1', columns: ['id', 'total'] });
    assert.deepStrictEqual(ctes.get('m2'), { name: 'm2', columns: ['a', 'b'] });
  });

  it('2.5: extractCtes handles quoted CTE and quoted column names', () => {
    const sql = `
      WITH "My CTE" AS (
        SELECT id, "Full Name", u.email AS "User Email" FROM users u
      )
      SELECT * FROM "My CTE"
    `;
    const ctes = extractCtes(sql);
    assert.deepStrictEqual(ctes.get('my cte'), {
      name: 'My CTE',
      columns: ['id', 'Full Name', 'User Email']
    });
  });

  it('2.6: extractCtes handles Thai CTE and column names', () => {
    const sql = `
      WITH ยอดขายรวม AS (
        SELECT รหัสลูกค้า, ยอดรวม AS มูลค่า FROM คำสั่งซื้อ
      )
      SELECT * FROM ยอดขายรวม
    `;
    const ctes = extractCtes(sql);
    assert.deepStrictEqual(ctes.get('ยอดขายรวม'), {
      name: 'ยอดขายรวม',
      columns: ['รหัสลูกค้า', 'มูลค่า']
    });
  });

  it('2.7: extractCtes ignores parens, commas, and FROM inside single-quoted strings', () => {
    const sql = `
      -- sql
      WITH parsed AS (
        SELECT 'it''s ) ( , FROM fake' AS note, id, CAST(x AS INT) AS x_int, CAST(y AS TEXT)
        FROM orders
      )
      SELECT * FROM parsed
    `;
    const ctes = extractCtes(sql);
    assert.deepStrictEqual(ctes.get('parsed'), {
      name: 'parsed',
      columns: ['note', 'id', 'x_int']
    });
  });

  it('2.8: extractCtes handles subquery in SELECT list and DISTINCT ON', () => {
    const sql = `
      WITH dedup AS (
        SELECT DISTINCT ON (user_id)
          user_id,
          (SELECT MAX(total) FROM invoices WHERE invoices.orders_id = o.id) AS max_inv
        FROM orders o
      )
      SELECT * FROM dedup
    `;
    const ctes = extractCtes(sql);
    assert.deepStrictEqual(ctes.get('dedup'), {
      name: 'dedup',
      columns: ['user_id', 'max_inv']
    });
  });

  it('2.9: TABLE context adds CTE names as Struct with detail CTE and sortText 0_', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nWITH active_users AS (SELECT id, email FROM users)\nSELECT * FROM a\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'FROM a');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const cteItem = items.find(i => i.label === 'active_users');
    assert.ok(cteItem, 'Expected CTE item in TABLE context');
    assert.strictEqual(cteItem.kind, mockVscode.CompletionItemKind.Struct);
    assert.strictEqual(cteItem.detail, 'CTE');
    assert.strictEqual(cteItem.sortText, '0_active_users');
  });

  it('2.10: COLUMN context contributes columns of referenced CTEs', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nWITH metrics AS (SELECT user_id, amount AS revenue FROM orders)\nSELECT r\nFROM metrics\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'SELECT r');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const labels = items.map(i => i.label);
    assert.ok(labels.includes('user_id'));
    assert.ok(labels.includes('revenue'));
  });

  it('2.11: DOT_COLUMN suggests CTE columns via alias and shadows catalog table of same name', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nWITH users AS (SELECT id, custom_flag AS active_flag FROM orders)\nSELECT u.\nFROM users u\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'SELECT u.');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const labels = items.map(i => i.label);
    assert.ok(labels.includes('id'));
    assert.ok(labels.includes('active_flag'));
    assert.ok(!labels.includes('email'), 'CTE should shadow catalog table users');
  });

  it('2.12: DOT_COLUMN suggests Thai CTE columns via Thai alias', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nWITH สรุปยอด AS (SELECT รหัสลูกค้า, ยอดรวม AS สุทธิ FROM คำสั่งซื้อ)\nSELECT ส.\nFROM สรุปยอด ส\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'SELECT ส.');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const labels = items.map(i => i.label);
    assert.ok(labels.includes('รหัสลูกค้า'));
    assert.ok(labels.includes('สุทธิ'));
  });
});

// =========================================================================
// Task 3: JOIN ... ON key suggestions
// =========================================================================
describe('Task 3: JOIN ... ON key suggestions', () => {
  it('3.1: findJoinOnContext matches basic JOIN with alias and trailing space', () => {
    const ctx = findJoinOnContext('SELECT * FROM users u JOIN orders o ON ');
    assert.deepStrictEqual(ctx, {
      right: { table: 'orders', alias: 'o' },
      left: [{ table: 'users', alias: 'u' }]
    });
  });

  it('3.2: findJoinOnContext matches AS alias and partial word after ON', () => {
    const ctx = findJoinOnContext('SELECT * FROM users AS u LEFT JOIN orders AS o ON u_');
    assert.deepStrictEqual(ctx, {
      right: { table: 'orders', alias: 'o' },
      left: [{ table: 'users', alias: 'u' }]
    });
  });

  it('3.3: findJoinOnContext does not consume ON as alias when no alias given', () => {
    const ctx = findJoinOnContext('SELECT * FROM users JOIN orders ON ');
    assert.deepStrictEqual(ctx, {
      right: { table: 'orders', alias: undefined },
      left: [{ table: 'users', alias: undefined }]
    });
  });

  it('3.4: findJoinOnContext handles chained JOINs, quoted, dotted, and Thai identifiers', () => {
    const ctx1 = findJoinOnContext('SELECT * FROM lake.main.users u JOIN orders o ON u.id = o.user_id JOIN "My Schema".invoices i ON ');
    assert.deepStrictEqual(ctx1, {
      right: { table: 'My Schema.invoices', alias: 'i' },
      left: [
        { table: 'lake.main.users', alias: 'u' },
        { table: 'orders', alias: 'o' }
      ]
    });

    const ctx2 = findJoinOnContext('SELECT * FROM ลูกค้า ล JOIN คำสั่งซื้อ ค ON ล');
    assert.deepStrictEqual(ctx2, {
      right: { table: 'คำสั่งซื้อ', alias: 'ค' },
      left: [{ table: 'ลูกค้า', alias: 'ล' }]
    });
  });

  it('3.5: findJoinOnContext excludes CTE body tables from left list', () => {
    const ctx = findJoinOnContext('WITH active AS (SELECT id FROM raw_users) SELECT * FROM active a JOIN orders o ON ');
    assert.deepStrictEqual(ctx, {
      right: { table: 'orders', alias: 'o' },
      left: [{ table: 'active', alias: 'a' }]
    });
  });

  it('3.6: findJoinOnContext returns null when ON condition already started or no JOIN', () => {
    assert.strictEqual(findJoinOnContext('SELECT * FROM users u JOIN orders o ON u.id = o.user_id'), null);
    assert.strictEqual(findJoinOnContext('SELECT * FROM users u JOIN orders o ON u.id = '), null);
    assert.strictEqual(findJoinOnContext('SELECT * FROM users u JOIN orders o ON'), null);
    assert.strictEqual(findJoinOnContext('SELECT * FROM users u WHERE '), null);
    assert.strictEqual(findJoinOnContext('SELECT * FROM users u'), null);
  });

  it('3.7: Suggests FK pattern (singularized), same-name id/*_id before other cols, skips generics', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nSELECT *\nFROM users u\nJOIN orders o ON \n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'JOIN orders o ON ');
    const items = provider.provideCompletionItems(doc, pos, {}, {});
    const joinItems = items.filter(i => i.detail === 'Join condition');
    const labels = joinItems.map(i => i.label);

    assert.ok(labels.includes('u.id = o.user_id'), 'Expected FK match u.id = o.user_id');
    assert.ok(labels.includes('u.id = o.id'));
    assert.ok(labels.includes('u.org_id = o.org_id'));
    assert.ok(labels.includes('u.region_code = o.region_code'));

    for (const generic of ['created_at', 'updated_at', 'name', 'status', 'description', 'type']) {
      assert.ok(!labels.some(l => l.includes(`.${generic}`)), `Should skip generic column ${generic}`);
    }

    const fkItem = joinItems.find(i => i.label === 'u.id = o.user_id');
    const regionItem = joinItems.find(i => i.label === 'u.region_code = o.region_code');
    assert.strictEqual(fkItem.kind, mockVscode.CompletionItemKind.Snippet);
    assert.strictEqual(fkItem.insertText, fkItem.label);
    assert.strictEqual(fkItem.filterText, fkItem.label);
    assert.ok(fkItem.sortText.startsWith('0_0_'));
    assert.ok(regionItem.sortText.startsWith('0_1_'));
  });

  it('3.8: Reversed FK pattern and plural <table>_id work without aliases (uses simple name)', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code1 = `con.sql("""\nSELECT *\nFROM orders\nJOIN lake.main.users ON \n""")`;
    const t1 = positionAtEndOfToken(code1, 'JOIN lake.main.users ON ');
    const joins1 = provider.provideCompletionItems(t1.doc, t1.pos, {}, {}).filter(i => i.detail === 'Join condition');
    assert.ok(joins1.some(i => i.label === 'orders.user_id = users.id'));

    const code2 = `con.sql("""\nSELECT *\nFROM orders o\nJOIN invoices i ON \n""")`;
    const t2 = positionAtEndOfToken(code2, 'JOIN invoices i ON ');
    const joins2 = provider.provideCompletionItems(t2.doc, t2.pos, {}, {}).filter(i => i.detail === 'Join condition');
    assert.ok(joins2.some(i => i.label === 'o.id = i.orders_id'), 'Expected plural orders_id FK match');
  });

  it('3.9: Join condition suggestions are capped at 8 items', () => {
    const cols = Array.from({ length: 12 }, (_, i) => makeColumn(`metric_${i}_id`, 'BIGINT'));
    const sm = createMockSchemaManager([
      {
        connectionName: 'lake',
        databaseAlias: 'lake',
        catalogType: 'server',
        status: 'connected',
        tables: [makeTable('main', 't1', cols), makeTable('main', 't2', cols)]
      }
    ]);
    const provider = new DuckLakeCompletionProvider(sm);
    const code = `con.sql("""\nSELECT *\nFROM t1 a\nJOIN t2 b ON \n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'JOIN t2 b ON ');
    const joinItems = provider.provideCompletionItems(doc, pos, {}, {}).filter(i => i.detail === 'Join condition');
    assert.strictEqual(joinItems.length, 8);
  });

  it('3.10: Join condition suggestions use CTE columns when joining with a CTE', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nWITH active_users AS (SELECT id, org_id FROM users)\nSELECT *\nFROM active_users au\nJOIN orders o ON \n""")`;
    const { doc, pos } = positionAtEndOfToken(code, 'JOIN orders o ON ');
    const joinItems = provider.provideCompletionItems(doc, pos, {}, {}).filter(i => i.detail === 'Join condition');
    const labels = joinItems.map(i => i.label);
    assert.ok(labels.includes('au.id = o.id'));
    assert.ok(labels.includes('au.org_id = o.org_id'));
  });
});

// =========================================================================
// Task 4: f-string interpolation guard
// =========================================================================
describe('Task 4: f-string interpolation guard', () => {
  it('4.1: isInsideFStringInterpolation detects f/F/rf/fr prefixes inside unclosed {', () => {
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', 'con.sql(f'), true);
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', 'query = F'), true);
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', 'query = rf'), true);
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', 'query = FR'), true);
  });

  it('4.2: isInsideFStringInterpolation respects {{ / }} escapes and closed braces', () => {
    assert.strictEqual(isInsideFStringInterpolation('SELECT {{a', 'f'), false);
    assert.strictEqual(isInsideFStringInterpolation('SELECT {{a}} FROM ', 'f'), false);
    assert.strictEqual(isInsideFStringInterpolation('SELECT {col} FROM ', 'f'), false);
    assert.strictEqual(isInsideFStringInterpolation('SELECT {{{x', 'f'), true);
    assert.strictEqual(isInsideFStringInterpolation("SELECT { {'a': 1}} FROM ", 'f'), false);
  });

  it('4.3: isInsideFStringInterpolation ignores non-f prefixes and identifiers ending in f', () => {
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', 'con.sql('), false);
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', 'con.sql(r'), false);
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', 'buf = '), false);
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', 'def'), false);
    assert.strictEqual(isInsideFStringInterpolation('SELECT * FROM {tb', '_f'), false);
  });

  it('4.4: Provider returns undefined inside f""" {interpolation}', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql(f"""\nSELECT * FROM {tbl\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, '{tbl');
    const result = provider.provideCompletionItems(doc, pos, {}, {});
    assert.strictEqual(result, undefined);
  });

  it('4.5: Provider returns undefined inside rf""" and F\' interpolations', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code1 = `query = rf"""\nSELECT {col} FROM {tbl\n"""`;
    const t1 = positionAtEndOfToken(code1, '{tbl');
    assert.strictEqual(provider.provideCompletionItems(t1.doc, t1.pos, {}, {}), undefined);

    const code2 = `query = F'SELECT {col FROM users'`;
    const t2 = positionAtEndOfToken(code2, '{col');
    assert.strictEqual(provider.provideCompletionItems(t2.doc, t2.pos, {}, {}), undefined);
  });

  it('4.6: Provider returns completions outside braces and after {{ escape in f-string', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code1 = `con.sql(f"""\nSELECT {col} FROM u\n""")`;
    const t1 = positionAtEndOfToken(code1, 'FROM u');
    const res1 = provider.provideCompletionItems(t1.doc, t1.pos, {}, {});
    assert.ok(Array.isArray(res1) && res1.some(i => i.label === 'users'));

    const code2 = `con.sql(f"""\nSELECT {{literal}} FROM u\n""")`;
    const t2 = positionAtEndOfToken(code2, 'FROM u');
    const res2 = provider.provideCompletionItems(t2.doc, t2.pos, {}, {});
    assert.ok(Array.isArray(res2) && res2.some(i => i.label === 'users'));
  });

  it('4.7: Provider returns completions in non-f triple-quoted string containing unclosed {', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql("""\nSELECT {x} FROM {u\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, '{u');
    const result = provider.provideCompletionItems(doc, pos, {}, {});
    assert.ok(Array.isArray(result) && result.some(i => i.label === 'users'));
  });

  it('4.8: Provider returns completions in raw r""" string containing unclosed {', () => {
    const provider = new DuckLakeCompletionProvider(createSampleSchemaManager());
    const code = `con.sql(r"""\nSELECT * FROM {u\n""")`;
    const { doc, pos } = positionAtEndOfToken(code, '{u');
    const result = provider.provideCompletionItems(doc, pos, {}, {});
    assert.ok(Array.isArray(result) && result.some(i => i.label === 'users'));
  });
});
