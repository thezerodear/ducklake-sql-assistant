// test/qol_v050_code_actions.test.js
// Tests for v0.5.0 identifier quoting, trailing-comma QuickFix, and Expand * RefactorRewrite

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { mockVscode } = require('./e2e/harness/vscodeShim');

const { quoteIdentifierIfNeeded } = require('../dist/providers/sqlIdentifier');
const {
  DuckLakeDiagnosticsCodeActionProvider,
  PROVIDED_CODE_ACTION_KINDS
} = require('../dist/providers/diagnosticsCodeActionProvider');
const { SqlValidator } = require('../dist/diagnostics/sqlValidator');
const { SqlDetector } = require('../dist/parser/sqlDetector');

function createMockDocument(content, uriPath = 'c:/project/query.py') {
  const lines = content.split(/\r?\n/);
  const lineOffsets = [0];
  let cur = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    cur = content.indexOf('\n', cur) + 1;
    lineOffsets.push(cur);
  }

  return {
    uri: mockVscode.Uri.file(uriPath),
    languageId: 'python',
    getText: (range) => {
      if (!range) return content;
      const start = lineOffsets[range.start.line] + range.start.character;
      const end = lineOffsets[range.end.line] + range.end.character;
      return content.slice(start, end);
    },
    lineCount: lines.length,
    lineAt: (lineNum) => {
      const text = lines[lineNum] !== undefined ? lines[lineNum] : '';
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
        if (offset >= lineOffsets[i]) {
          line = i;
        } else {
          break;
        }
      }
      return new mockVscode.Position(line, offset - lineOffsets[line]);
    }
  };
}

function applyWorkspaceEdit(doc, edit) {
  const content = doc.getText();
  const edits = edit._edits
    .map(e => ({
      start: doc.offsetAt(e.range.start),
      end: doc.offsetAt(e.range.end),
      newText: e.newText
    }))
    .sort((a, b) => b.start - a.start);
  let out = content;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.newText + out.slice(e.end);
  }
  return out;
}

const sampleTables = [
  {
    schema: 'public',
    name: 'users',
    fullName: 'public.users',
    type: 'BASE TABLE',
    databaseAlias: 'lake',
    columns: [
      { name: 'id', dataType: 'integer', isNullable: false },
      { name: 'email', dataType: 'varchar', isNullable: false },
      { name: 'name', dataType: 'varchar', isNullable: true }
    ]
  },
  {
    schema: 'public',
    name: 'orders',
    fullName: 'public.orders',
    type: 'BASE TABLE',
    databaseAlias: 'lake',
    columns: [
      { name: 'order_id', dataType: 'integer', isNullable: false },
      { name: 'user_id', dataType: 'integer', isNullable: false },
      { name: 'total_amount', dataType: 'numeric', isNullable: false }
    ]
  },
  {
    schema: 'public',
    name: 'ตารางลูกค้า',
    fullName: 'public.ตารางลูกค้า',
    type: 'BASE TABLE',
    databaseAlias: 'lake',
    columns: [
      { name: 'รหัส', dataType: 'integer', isNullable: false },
      { name: 'ชื่อลูกค้า', dataType: 'varchar', isNullable: false },
      { name: 'order', dataType: 'integer', isNullable: true },
      { name: 'full name', dataType: 'varchar', isNullable: true },
      { name: 'note"1', dataType: 'varchar', isNullable: true }
    ]
  },
  {
    schema: 'public',
    name: 'empty_table',
    fullName: 'public.empty_table',
    type: 'BASE TABLE',
    databaseAlias: 'lake',
    columns: []
  },
  {
    schema: 'public',
    name: 'quirky_cols',
    fullName: 'public.quirky_cols',
    type: 'BASE TABLE',
    databaseAlias: 'lake',
    columns: [
      { name: 'order', dataType: 'integer', isNullable: true },
      { name: 'a.b', dataType: 'varchar', isNullable: true }
    ]
  }
];

function createMockSchemaManager(tables = sampleTables) {
  const map = new Map();
  for (const t of tables) {
    map.set(t.name.toLowerCase(), t);
    map.set(t.fullName.toLowerCase(), t);
    if (t.databaseAlias) {
      map.set(`${t.databaseAlias}.${t.name}`.toLowerCase(), t);
      map.set(`${t.databaseAlias}.${t.fullName}`.toLowerCase(), t);
    }
  }
  return {
    readConfig: () => ({ enableSmartHeuristic: true }),
    getTables: () => tables,
    findTable: (name) => {
      const clean = name.toLowerCase().trim().replace(/["`]/g, '');
      if (map.has(clean)) return map.get(clean);
      if (clean.includes('.')) {
        const parts = clean.split('.');
        const two = parts.slice(-2).join('.');
        if (map.has(two)) return map.get(two);
        const simple = parts[parts.length - 1];
        if (map.has(simple)) return map.get(simple);
      }
      return undefined;
    }
  };
}

function getTrailingCommaDiagnostics(doc) {
  const validator = new SqlValidator();
  const blocks = SqlDetector.findAllSqlBlocks(doc);
  const diags = [];
  for (const block of blocks) {
    for (const item of validator.validateSyntax(doc, block)) {
      const d = new mockVscode.Diagnostic(item.range, item.message, item.severity);
      d.code = item.code;
      diags.push(d);
    }
  }
  return diags;
}

describe('v0.5.0 Code Actions & Identifier Quoting Suite', () => {
  describe('1. quoteIdentifierIfNeeded', () => {
    it('leaves plain ASCII identifiers unquoted', () => {
      assert.strictEqual(quoteIdentifierIfNeeded('user_id'), 'user_id');
      assert.strictEqual(quoteIdentifierIfNeeded('_internal'), '_internal');
      assert.strictEqual(quoteIdentifierIfNeeded('col1$'), 'col1$');
      assert.strictEqual(quoteIdentifierIfNeeded('select_date'), 'select_date');
      assert.strictEqual(quoteIdentifierIfNeeded('order_id'), 'order_id');
    });

    it('leaves Thai identifiers with combining vowels and tone marks unquoted', () => {
      assert.strictEqual(quoteIdentifierIfNeeded('ชื่อ'), 'ชื่อ');
      assert.strictEqual(quoteIdentifierIfNeeded('ชื่อลูกค้า'), 'ชื่อลูกค้า');
      assert.strictEqual(quoteIdentifierIfNeeded('รหัส'), 'รหัส');
      assert.strictEqual(quoteIdentifierIfNeeded('ยอดเงิน'), 'ยอดเงิน');
    });

    it('quotes all required SQL reserved words case-insensitively', () => {
      const reserved = [
        'select', 'from', 'where', 'group', 'order', 'by', 'limit', 'join', 'on',
        'table', 'user', 'case', 'when', 'end', 'as', 'and', 'or', 'not', 'in', 'is',
        'null', 'union', 'all', 'distinct', 'having', 'offset', 'desc', 'asc',
        'default', 'check', 'primary', 'references'
      ];
      for (const word of reserved) {
        assert.strictEqual(quoteIdentifierIfNeeded(word), `"${word}"`);
        assert.strictEqual(quoteIdentifierIfNeeded(word.toUpperCase()), `"${word.toUpperCase()}"`);
        const mixed = word[0].toUpperCase() + word.slice(1);
        assert.strictEqual(quoteIdentifierIfNeeded(mixed), `"${mixed}"`);
      }
    });

    it('quotes names with spaces, punctuation, leading digits, or empty string', () => {
      assert.strictEqual(quoteIdentifierIfNeeded('my col'), '"my col"');
      assert.strictEqual(quoteIdentifierIfNeeded('user-name'), '"user-name"');
      assert.strictEqual(quoteIdentifierIfNeeded('a.b'), '"a.b"');
      assert.strictEqual(quoteIdentifierIfNeeded('123col'), '"123col"');
      assert.strictEqual(quoteIdentifierIfNeeded('ชื่อ ลูกค้า'), '"ชื่อ ลูกค้า"');
      assert.strictEqual(quoteIdentifierIfNeeded(''), '""');
    });

    it('escapes embedded quotes by doubling and respects preferredQuote', () => {
      assert.strictEqual(quoteIdentifierIfNeeded('a"b'), '"a""b"');
      assert.strictEqual(quoteIdentifierIfNeeded('a"b', '"'), '"a""b"');
      assert.strictEqual(quoteIdentifierIfNeeded('users', '"'), '"users"');
      assert.strictEqual(quoteIdentifierIfNeeded('ชื่อลูกค้า', '"'), '"ชื่อลูกค้า"');
      assert.strictEqual(quoteIdentifierIfNeeded('a`b', '`'), '`a``b`');
      assert.strictEqual(quoteIdentifierIfNeeded('users', '`'), '`users`');
      assert.strictEqual(quoteIdentifierIfNeeded('ชื่อลูกค้า', ''), 'ชื่อลูกค้า');
    });
  });

  describe('2. Remove trailing comma QuickFix', () => {
    it('exports QuickFix and RefactorRewrite in PROVIDED_CODE_ACTION_KINDS', () => {
      assert.deepStrictEqual(
        PROVIDED_CODE_ACTION_KINDS.map(k => k.value),
        ['quickfix', 'refactor.rewrite']
      );
      assert.deepStrictEqual(
        DuckLakeDiagnosticsCodeActionProvider.providedCodeActionKinds.map(k => k.value),
        ['quickfix', 'refactor.rewrite']
      );
    });

    it('fixes trailing comma at end of query', () => {
      const doc = createMockDocument('con.sql("""SELECT id, email,""")');
      const diags = getTrailingCommaDiagnostics(doc);
      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].code, 'ducklake.trailingComma');

      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const actions = provider.provideCodeActions(doc, diags[0].range, { diagnostics: diags });
      assert.strictEqual(actions.length, 1);
      assert.strictEqual(actions[0].title, 'Remove trailing comma');
      assert.strictEqual(actions[0].kind.value, mockVscode.CodeActionKind.QuickFix.value);
      assert.strictEqual(actions[0].isPreferred, true);
      assert.deepStrictEqual(actions[0].diagnostics, diags);
      assert.strictEqual(applyWorkspaceEdit(doc, actions[0].edit), 'con.sql("""SELECT id, email""")');
    });

    it('fixes trailing comma before closing parenthesis', () => {
      const doc = createMockDocument('con.sql("""SELECT * FROM users WHERE id IN (1, 2,)""")');
      const diags = getTrailingCommaDiagnostics(doc);
      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].code, 'ducklake.trailingComma');

      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const actions = provider.provideCodeActions(doc, diags[0].range, {
        diagnostics: diags,
        only: mockVscode.CodeActionKind.QuickFix
      });
      assert.strictEqual(actions.length, 1);
      assert.strictEqual(actions[0].title, 'Remove trailing comma');
      assert.strictEqual(actions[0].isPreferred, true);
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT * FROM users WHERE id IN (1, 2)""")'
      );
    });

    it('fixes trailing comma before clause keyword (FROM / GROUP BY)', () => {
      const doc = createMockDocument('con.sql("""SELECT id, email, FROM users""")');
      const diags = getTrailingCommaDiagnostics(doc);
      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].code, 'ducklake.trailingComma');

      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const actions = provider.provideCodeActions(doc, diags[0].range, { diagnostics: diags });
      assert.strictEqual(actions.length, 1);
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT id, email FROM users""")'
      );
    });

    it('fixes trailing comma before semicolon', () => {
      const doc = createMockDocument('con.sql("""SELECT id,;""")');
      const diags = getTrailingCommaDiagnostics(doc);
      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].code, 'ducklake.trailingComma');

      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const actions = provider.provideCodeActions(doc, diags[0].range, { diagnostics: diags });
      assert.strictEqual(applyWorkspaceEdit(doc, actions[0].edit), 'con.sql("""SELECT id;""")');
    });

    it('omits trailing comma QuickFix when context.only is RefactorRewrite', () => {
      const doc = createMockDocument('con.sql("""SELECT id, FROM users""")');
      const diags = getTrailingCommaDiagnostics(doc);
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const actions = provider.provideCodeActions(doc, diags[0].range, {
        diagnostics: diags,
        only: mockVscode.CodeActionKind.RefactorRewrite
      });
      assert.strictEqual(actions.length, 0);
    });
  });

  describe('3. Expand * into columns', () => {
    it('expands bare * for a single table (single-line and one-per-line) when context.only is undefined', () => {
      const doc = createMockDocument('con.sql("""SELECT * FROM users""")');
      const starIdx = doc.getText().indexOf('*');
      const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx));
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const actions = provider.provideCodeActions(doc, range, { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(actions[0].title, 'Expand * to 3 columns');
      assert.strictEqual(actions[0].kind.value, 'refactor.rewrite');
      assert.strictEqual(actions[1].title, 'Expand * to 3 columns (one per line)');
      assert.strictEqual(actions[1].kind.value, 'refactor.rewrite');

      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT id, email, name FROM users""")'
      );
      const spaces = ' '.repeat(starIdx);
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[1].edit),
        `con.sql("""SELECT id,\n${spaces}email,\n${spaces}name FROM users""")`
      );
    });

    it('respects context.only filtering for RefactorRewrite, Refactor, and QuickFix', () => {
      const doc = createMockDocument('con.sql("""SELECT * FROM users""")');
      const starIdx = doc.getText().indexOf('*');
      const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx + 1));
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      assert.strictEqual(
        provider.provideCodeActions(doc, range, { diagnostics: [], only: mockVscode.CodeActionKind.RefactorRewrite }).length,
        2
      );
      assert.strictEqual(
        provider.provideCodeActions(doc, range, { diagnostics: [], only: mockVscode.CodeActionKind.Refactor }).length,
        2
      );
      assert.strictEqual(
        provider.provideCodeActions(doc, range, { diagnostics: [], only: mockVscode.CodeActionKind.QuickFix }).length,
        0
      );
    });

    it('expands bare * after DISTINCT, ALL, and COMMA in SELECT list', () => {
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      for (const sql of [
        'SELECT DISTINCT * FROM users',
        'SELECT ALL * FROM users',
        'SELECT id, * FROM users'
      ]) {
        const doc = createMockDocument(`con.sql("""${sql}""")`);
        const starIdx = doc.getText().indexOf('*');
        const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx));
        const actions = provider.provideCodeActions(doc, range, { diagnostics: [] });
        assert.strictEqual(actions.length, 2, `Expected expand actions for: ${sql}`);
        assert.strictEqual(
          applyWorkspaceEdit(doc, actions[0].edit),
          `con.sql("""${sql.replace('*', 'id, email, name')}""")`
        );
      }
    });

    it('dedupes qualified table name (public.users) into plain column names for bare *', () => {
      const doc = createMockDocument('con.sql("""SELECT * FROM public.users""")');
      const starIdx = doc.getText().indexOf('*');
      const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx));
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const actions = provider.provideCodeActions(doc, range, { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT id, email, name FROM public.users""")'
      );
    });

    it('expands bare * across JOIN with table aliases', () => {
      const doc = createMockDocument('con.sql("""SELECT * FROM users u JOIN orders o ON u.id = o.user_id""")');
      const starIdx = doc.getText().indexOf('*');
      const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx));
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const actions = provider.provideCodeActions(doc, range, { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(actions[0].title, 'Expand * to 6 columns');
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT u.id, u.email, u.name, o.order_id, o.user_id, o.total_amount FROM users u JOIN orders o ON u.id = o.user_id""")'
      );
    });

    it('uses alias for aliased table and simple table name for unaliased table in JOIN', () => {
      const doc = createMockDocument('con.sql("""SELECT * FROM users u JOIN orders ON u.id = orders.user_id""")');
      const starIdx = doc.getText().indexOf('*');
      const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx));
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const actions = provider.provideCodeActions(doc, range, { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT u.id, u.email, u.name, orders.order_id, orders.user_id, orders.total_amount FROM users u JOIN orders ON u.id = orders.user_id""")'
      );
    });

    it('expands qualified t.* replacing full qualifier and prefixing with t.', () => {
      const doc = createMockDocument('con.sql("""SELECT u.* FROM users u JOIN orders o ON u.id = o.user_id""")');
      const starIdx = doc.getText().indexOf('*');
      const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx));
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const actions = provider.provideCodeActions(doc, range, { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(actions[0].title, 'Expand * to 3 columns');
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT u.id, u.email, u.name FROM users u JOIN orders o ON u.id = o.user_id""")'
      );
    });

    it('expands qualified public.users.* replacing full dotted qualifier', () => {
      const doc = createMockDocument('con.sql("""SELECT public.users.* FROM public.users""")');
      const starIdx = doc.getText().indexOf('*');
      const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx));
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const actions = provider.provideCodeActions(doc, range, { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT public.users.id, public.users.email, public.users.name FROM public.users""")'
      );
    });

    it('expands qualified u.* even when joined with a table function or CTE', () => {
      const doc = createMockDocument('con.sql("""SELECT u.* FROM users u JOIN read_parquet(\'x.parquet\') p ON u.id = p.id""")');
      const starIdx = doc.getText().indexOf('*');
      const range = new mockVscode.Range(doc.positionAt(starIdx), doc.positionAt(starIdx));
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const actions = provider.provideCodeActions(doc, range, { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT u.id, u.email, u.name FROM users u JOIN read_parquet(\'x.parquet\') p ON u.id = p.id""")'
      );
    });

    it('indents one-per-line continuation lines to the column of * in multiline SQL', () => {
      const content = 'con.sql("""\n    SELECT *\n    FROM users\n""")';
      const doc = createMockDocument(content);
      const starIdx = content.indexOf('*');
      const pos = doc.positionAt(starIdx);
      assert.strictEqual(pos.line, 1);
      assert.strictEqual(pos.character, 11);

      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const actions = provider.provideCodeActions(doc, new mockVscode.Range(pos, pos), { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[1].edit),
        'con.sql("""\n    SELECT id,\n           email,\n           name\n    FROM users\n""")'
      );
    });

    it('quotes reserved, spaced, and embedded-quote columns while leaving Thai columns unquoted', () => {
      const doc = createMockDocument('con.sql("""SELECT * FROM ตารางลูกค้า""")');
      const starIdx = doc.getText().indexOf('*');
      const pos = doc.positionAt(starIdx);
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const actions = provider.provideCodeActions(doc, new mockVscode.Range(pos, pos), { diagnostics: [] });
      assert.strictEqual(actions.length, 2);
      assert.strictEqual(actions[0].title, 'Expand * to 5 columns');
      assert.strictEqual(
        applyWorkspaceEdit(doc, actions[0].edit),
        'con.sql("""SELECT รหัส, ชื่อลูกค้า, "order", "full name", "note""1" FROM ตารางลูกค้า""")'
      );
    });

    it('does not leak tables from WHERE IN subquery, string literal, or comment', () => {
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const cases = [
        "SELECT * FROM users WHERE id IN (SELECT user_id FROM orders)",
        "SELECT *, 'FROM orders' FROM users",
        "SELECT * FROM users /* FROM orders */"
      ];
      for (const sql of cases) {
        const doc = createMockDocument(`con.sql("""${sql}""")`);
        const starIdx = doc.getText().indexOf('*');
        const pos = doc.positionAt(starIdx);
        const actions = provider.provideCodeActions(doc, new mockVscode.Range(pos, pos), { diagnostics: [] });
        assert.strictEqual(actions.length, 2, `Expected 2 actions for: ${sql}`);
        assert.strictEqual(actions[0].title, 'Expand * to 3 columns', `Should only expand users for: ${sql}`);
      }
    });

    it('scopes query level segment to stop at semicolon, UNION/INTERSECT/EXCEPT, and closing paren', () => {
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const semiDoc = createMockDocument('con.sql("""SELECT * FROM users; SELECT * FROM orders""")');
      const semiStar = semiDoc.getText().indexOf('*');
      const semiActions = provider.provideCodeActions(
        semiDoc,
        new mockVscode.Range(semiDoc.positionAt(semiStar), semiDoc.positionAt(semiStar)),
        { diagnostics: [] }
      );
      assert.strictEqual(semiActions[0].title, 'Expand * to 3 columns');
      assert.ok(applyWorkspaceEdit(semiDoc, semiActions[0].edit).startsWith('con.sql("""SELECT id, email, name FROM users;'));

      const unionDoc = createMockDocument('con.sql("""SELECT * FROM users UNION SELECT * FROM orders""")');
      const unionStar = unionDoc.getText().indexOf('*');
      const unionActions = provider.provideCodeActions(
        unionDoc,
        new mockVscode.Range(unionDoc.positionAt(unionStar), unionDoc.positionAt(unionStar)),
        { diagnostics: [] }
      );
      assert.strictEqual(unionActions[0].title, 'Expand * to 3 columns');

      const subDoc = createMockDocument('con.sql("""SELECT x FROM (SELECT * FROM users) s JOIN orders o ON 1=1""")');
      const subStar = subDoc.getText().indexOf('*');
      const subActions = provider.provideCodeActions(
        subDoc,
        new mockVscode.Range(subDoc.positionAt(subStar), subDoc.positionAt(subStar)),
        { diagnostics: [] }
      );
      assert.strictEqual(subActions[0].title, 'Expand * to 3 columns');
      assert.ok(applyWorkspaceEdit(subDoc, subActions[0].edit).includes('(SELECT id, email, name FROM users)'));
    });

    it('returns no actions for count(*), multiplication a * b, 2 * 3, 1 + *, and non-SELECT comma', () => {
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const cases = [
        'SELECT count(*) FROM users',
        'SELECT a * b FROM users',
        'SELECT 2 * 3 FROM users',
        'SELECT 1 + * FROM users',
        'INSERT INTO users VALUES (1, *)'
      ];
      for (const sql of cases) {
        const doc = createMockDocument(`con.sql("""${sql}""")`);
        const starIdx = doc.getText().indexOf('*');
        const pos = doc.positionAt(starIdx);
        const actions = provider.provideCodeActions(doc, new mockVscode.Range(pos, pos), { diagnostics: [] });
        assert.strictEqual(actions.length, 0, `Expected 0 actions for: ${sql}`);
      }
    });

    it('returns no actions for unresolvable bare * (CTE, table function, subquery, mixed join)', () => {
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());
      const cases = [
        { sql: 'WITH c AS (SELECT id FROM users) SELECT * FROM c', useLastStar: true },
        { sql: "SELECT * FROM read_parquet('a.parquet')", useLastStar: false },
        { sql: 'SELECT * FROM (SELECT id FROM users) sub', useLastStar: false },
        { sql: "SELECT * FROM users JOIN read_parquet('x.parquet') p ON users.id = p.id", useLastStar: false },
        { sql: 'SELECT * FROM users JOIN (SELECT id FROM orders) s ON users.id = s.id', useLastStar: false },
        { sql: 'SELECT x.* FROM users u', useLastStar: false }
      ];
      for (const c of cases) {
        const doc = createMockDocument(`con.sql("""${c.sql}""")`);
        const starIdx = c.useLastStar ? doc.getText().lastIndexOf('*') : doc.getText().indexOf('*');
        const pos = doc.positionAt(starIdx);
        const actions = provider.provideCodeActions(doc, new mockVscode.Range(pos, pos), { diagnostics: [] });
        assert.strictEqual(actions.length, 0, `Expected 0 actions for: ${c.sql}`);
      }
    });

    it('skips tables with 0 columns and cursors not touching * or outside SQL', () => {
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const emptyDoc = createMockDocument('con.sql("""SELECT * FROM empty_table""")');
      const emptyStar = emptyDoc.getText().indexOf('*');
      assert.strictEqual(
        provider.provideCodeActions(emptyDoc, new mockVscode.Range(emptyDoc.positionAt(emptyStar), emptyDoc.positionAt(emptyStar)), { diagnostics: [] }).length,
        0
      );

      const joinEmptyDoc = createMockDocument('con.sql("""SELECT * FROM users u JOIN empty_table e ON u.id = e.id""")');
      const joinEmptyStar = joinEmptyDoc.getText().indexOf('*');
      assert.strictEqual(
        provider.provideCodeActions(joinEmptyDoc, new mockVscode.Range(joinEmptyDoc.positionAt(joinEmptyStar), joinEmptyDoc.positionAt(joinEmptyStar)), { diagnostics: [] }).length,
        0
      );

      const nonStarDoc = createMockDocument('con.sql("""SELECT * FROM users""")');
      assert.strictEqual(
        provider.provideCodeActions(nonStarDoc, new mockVscode.Range(nonStarDoc.positionAt(12), nonStarDoc.positionAt(14)), { diagnostics: [] }).length,
        0
      );

      const pyDoc = createMockDocument('x = 2 * 3');
      assert.strictEqual(
        provider.provideCodeActions(pyDoc, new mockVscode.Range(pyDoc.positionAt(6), pyDoc.positionAt(7)), { diagnostics: [] }).length,
        0
      );
    });
  });

  describe('4. Existing typo QuickFixes remain intact with updated quoting', () => {
    it('suggests missing table typo fix preserving quote style and not quoting Thai names', () => {
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const plainDoc = createMockDocument('con.sql("""SELECT * FROM usres""")');
      const plainRange = new mockVscode.Range(plainDoc.positionAt(25), plainDoc.positionAt(30));
      const plainDiag = new mockVscode.Diagnostic(plainRange, "Table 'usres' does not exist", mockVscode.DiagnosticSeverity.Warning);
      plainDiag.code = 'ducklake.missingTable';
      const plainActions = provider.provideCodeActions(plainDoc, plainRange, { diagnostics: [plainDiag] });
      assert.strictEqual(plainActions.length, 1);
      assert.strictEqual(plainActions[0].title, 'Replace with users');
      assert.strictEqual(plainActions[0].isPreferred, true);
      assert.strictEqual(applyWorkspaceEdit(plainDoc, plainActions[0].edit), 'con.sql("""SELECT * FROM users""")');

      const dqDoc = createMockDocument('con.sql("""SELECT * FROM "usres\"""")');
      const dqRange = new mockVscode.Range(dqDoc.positionAt(25), dqDoc.positionAt(32));
      const dqDiag = new mockVscode.Diagnostic(dqRange, 'missing', mockVscode.DiagnosticSeverity.Warning);
      dqDiag.code = 'ducklake.missingTable';
      const dqActions = provider.provideCodeActions(dqDoc, dqRange, { diagnostics: [dqDiag] });
      assert.strictEqual(dqActions[0].title, 'Replace with "users"');

      const btDoc = createMockDocument('con.sql("""SELECT * FROM `usres`""")');
      const btRange = new mockVscode.Range(btDoc.positionAt(25), btDoc.positionAt(32));
      const btDiag = new mockVscode.Diagnostic(btRange, 'missing', mockVscode.DiagnosticSeverity.Warning);
      btDiag.code = 'ducklake.missingTable';
      const btActions = provider.provideCodeActions(btDoc, btRange, { diagnostics: [btDiag] });
      assert.strictEqual(btActions[0].title, 'Replace with `users`');

      const thaiDoc = createMockDocument('con.sql("""SELECT * FROM ตารางลูกค้""")');
      const thaiStart = thaiDoc.getText().indexOf('ตารางลูกค้');
      const thaiRange = new mockVscode.Range(thaiDoc.positionAt(thaiStart), thaiDoc.positionAt(thaiStart + 'ตารางลูกค้'.length));
      const thaiDiag = new mockVscode.Diagnostic(thaiRange, 'missing', mockVscode.DiagnosticSeverity.Warning);
      thaiDiag.code = 'ducklake.missingTable';
      const thaiActions = provider.provideCodeActions(thaiDoc, thaiRange, { diagnostics: [thaiDiag] });
      assert.strictEqual(thaiActions.length, 1);
      assert.strictEqual(thaiActions[0].title, 'Replace with ตารางลูกค้า');
    });

    it('suggests missing column typo fix without quoting Thai names and quotes reserved/dotted columns', () => {
      const provider = new DuckLakeDiagnosticsCodeActionProvider(createMockSchemaManager());

      const doc = createMockDocument('con.sql("""SELECT u.emial FROM users u""")');
      const start = doc.getText().indexOf('emial');
      const range = new mockVscode.Range(doc.positionAt(start), doc.positionAt(start + 5));
      const diag = new mockVscode.Diagnostic(range, 'missing', mockVscode.DiagnosticSeverity.Warning);
      diag.code = `ducklake.missingColumn:${encodeURIComponent('public.users')}`;
      const actions = provider.provideCodeActions(doc, range, { diagnostics: [diag] });
      assert.strictEqual(actions.length, 1);
      assert.strictEqual(actions[0].title, 'Replace with email');
      assert.strictEqual(actions[0].isPreferred, true);

      const thaiDoc = createMockDocument('con.sql("""SELECT c.ชื่อลูกค้ FROM ตารางลูกค้า c""")');
      const thaiStart = thaiDoc.getText().indexOf('ชื่อลูกค้');
      const thaiRange = new mockVscode.Range(thaiDoc.positionAt(thaiStart), thaiDoc.positionAt(thaiStart + 'ชื่อลูกค้'.length));
      const thaiDiag = new mockVscode.Diagnostic(thaiRange, 'missing', mockVscode.DiagnosticSeverity.Warning);
      thaiDiag.code = `ducklake.missingColumn:${encodeURIComponent('public.ตารางลูกค้า')}`;
      const thaiActions = provider.provideCodeActions(thaiDoc, thaiRange, { diagnostics: [thaiDiag] });
      assert.strictEqual(thaiActions.length, 1);
      assert.strictEqual(thaiActions[0].title, 'Replace with ชื่อลูกค้า');

      const resDoc = createMockDocument('con.sql("""SELECT q.ordr FROM quirky_cols q""")');
      const resStart = resDoc.getText().indexOf('ordr');
      const resRange = new mockVscode.Range(resDoc.positionAt(resStart), resDoc.positionAt(resStart + 4));
      const resDiag = new mockVscode.Diagnostic(resRange, 'missing', mockVscode.DiagnosticSeverity.Warning);
      resDiag.code = `ducklake.missingColumn:${encodeURIComponent('public.quirky_cols')}`;
      const resActions = provider.provideCodeActions(resDoc, resRange, { diagnostics: [resDiag] });
      assert.strictEqual(resActions.length, 1);
      assert.strictEqual(resActions[0].title, 'Replace with "order"');
    });
  });
});
