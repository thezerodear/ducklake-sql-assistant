// test/qol_v050_lead.test.js
// Lead-owned QoL v0.5.0 checks: trigger characters, catalog commands, sidebar tree, package contributions.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

require('./e2e/harness/vscodeShim');

const { TRIGGER_CHARACTERS } = require('../dist/extension');
const {
  buildCatalogSearchItems,
  formatColumnList,
  buildSelectInsertion,
  buildSummarizeInsertion
} = require('../dist/commands/catalogCommands');
const { DuckLakeTreeDataProvider } = require('../dist/ui/treeDataProvider');
const { DuckLakeDiagnosticsCodeActionProvider } = require('../dist/providers/diagnosticsCodeActionProvider');
const { mockVscode } = require('./e2e/harness/vscodeShim');

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const usersTable = {
  schema: 'main', name: 'lake_users', fullName: 'main.lake_users', type: 'BASE TABLE', rowCount: 2,
  columns: [
    { name: 'user_id', dataType: 'BIGINT', isNullable: false },
    { name: 'username', dataType: 'VARCHAR', isNullable: true, comment: 'login name' }
  ]
};
const thaiTable = {
  schema: 'public', name: 'ตารางลูกค้า', fullName: 'public.ตารางลูกค้า', type: 'VIEW', comment: 'ลูกค้า',
  columns: [{ name: 'ชื่อลูกค้า', dataType: 'TEXT', isNullable: true }]
};

describe('QoL v0.5.0 — Lead', () => {
  describe('Trigger characters', () => {
    it('excludes * and ! (no popup on SELECT * / multiplication / !=)', () => {
      assert.ok(!TRIGGER_CHARACTERS.includes('*'));
      assert.ok(!TRIGGER_CHARACTERS.includes('!'));
    });
    it('still excludes newline/space and keeps delimiters', () => {
      assert.ok(!TRIGGER_CHARACTERS.includes('\n'));
      assert.ok(!TRIGGER_CHARACTERS.includes(' '));
      for (const ch of ['.', ',', '(', '_', 'a', 'Z', '0']) assert.ok(TRIGGER_CHARACTERS.includes(ch), ch);
    });
  });

  describe('Catalog search items', () => {
    const sm = { getTables: () => [usersTable, usersTable, thaiTable] };
    const items = buildCatalogSearchItems(sm);
    it('lists each table once, followed by columns', () => {
      const tables = items.filter(i => i.itemKind === 'table');
      const cols = items.filter(i => i.itemKind === 'column');
      assert.strictEqual(tables.length, 2);
      assert.strictEqual(cols.length, 3);
      assert.ok(items.findIndex(i => i.itemKind === 'column') > items.findIndex(i => i.itemKind === 'table'));
    });
    it('table item carries full name, counts, and comment', () => {
      const t = items.find(i => i.itemKind === 'table' && i.insertText === 'main.lake_users');
      assert.ok(t.description.includes('2 columns'));
      assert.ok(t.description.includes('2 rows'));
      const v = items.find(i => i.insertText === 'public.ตารางลูกค้า');
      assert.ok(v.label.includes('$(eye)'));
      assert.strictEqual(v.detail, 'ลูกค้า');
    });
    it('column item is labelled table.column and inserts the bare column', () => {
      const c = items.find(i => i.itemKind === 'column' && i.insertText === 'username');
      assert.ok(c.label.endsWith('lake_users.username'));
      assert.strictEqual(c.detail, 'login name');
      const notNull = items.find(i => i.insertText === 'user_id');
      assert.ok(notNull.description.includes('not null'));
    });
    it('empty catalog yields no items', () => {
      assert.deepStrictEqual(buildCatalogSearchItems({ getTables: () => [] }), []);
    });
  });

  describe('Copy columns / smart insert', () => {
    it('formatColumnList joins names (Thai ok)', () => {
      assert.strictEqual(formatColumnList(usersTable), 'user_id, username');
      assert.strictEqual(formatColumnList(thaiTable), 'ชื่อลูกค้า');
    });
    it('outside SQL inserts the Python con.sql wrapper', () => {
      const s = buildSelectInsertion('main.t', false, 'x = ');
      assert.ok(s.startsWith('con.sql("""'));
      assert.ok(s.includes('SELECT * FROM main.t LIMIT 10;'));
    });
    it('inside SQL on blank line inserts bare SELECT (no nested con.sql)', () => {
      assert.strictEqual(buildSelectInsertion('main.t', true, '    '), 'SELECT * FROM main.t LIMIT 10;');
    });
    it('inside SQL mid-line inserts only the table name', () => {
      assert.strictEqual(buildSelectInsertion('main.t', true, '    SELECT * FROM '), 'main.t');
    });
    it('SUMMARIZE follows the same rules', () => {
      assert.ok(buildSummarizeInsertion('t', false, '').includes('SUMMARIZE t;'));
      assert.strictEqual(buildSummarizeInsertion('t', true, ''), 'SUMMARIZE t;');
      assert.strictEqual(buildSummarizeInsertion('t', true, 'x '), 'SUMMARIZE t');
    });
  });

  describe('Sidebar tree', () => {
    it('schema node no longer shows an empty Functions folder', async () => {
      const sm = {
        onDidChangeSchema: () => ({ dispose() {} }),
        getDatabases: () => [],
        getActiveDatabaseName: () => 'lake',
        readConfig: () => ({ connectionName: 'lake', databaseAlias: 'lake' }),
        getTables: () => [usersTable]
      };
      const tree = new DuckLakeTreeDataProvider(sm);
      const [db] = await tree.getChildren();
      const [schemasGroup] = await tree.getChildren(db);
      const [schema] = await tree.getChildren(schemasGroup);
      const kids = await tree.getChildren(schema);
      assert.deepStrictEqual(kids.map(k => k.label), ['Tables', 'Views']);
    });
  });

  describe('package.json contributions', () => {
    const cmds = pkg.contributes.commands.map(c => c.command);
    it('version is 0.5.4', () => assert.strictEqual(pkg.version, '0.5.4'));
    it('registers new commands', () => {
      for (const c of ['ducklake.searchCatalog', 'ducklake.copyColumns', 'ducklake.insertSummarizeQuery']) {
        assert.ok(cmds.includes(c), c);
      }
    });
    it('search is on the view title bar and has a keybinding', () => {
      assert.ok(pkg.contributes.menus['view/title'].some(m => m.command === 'ducklake.searchCatalog'));
      assert.ok(pkg.contributes.keybindings.some(k => k.command === 'ducklake.searchCatalog' && k.key === 'ctrl+alt+d'));
    });
    it('table context menu offers SELECT, SUMMARIZE, copy columns', () => {
      const ctx = pkg.contributes.menus['view/item/context'];
      for (const c of ['ducklake.insertSelectQuery', 'ducklake.insertSummarizeQuery', 'ducklake.copyColumns']) {
        assert.ok(ctx.some(m => m.command === c && /viewItem == table/.test(m.when)), c);
      }
    });
  });

  describe('Provider wiring', () => {
    it('code action provider declares QuickFix and RefactorRewrite, and extension.ts wires SignatureHelp & providedCodeActionKinds', () => {
      const kinds = DuckLakeDiagnosticsCodeActionProvider.providedCodeActionKinds;
      assert.ok(kinds.includes(mockVscode.CodeActionKind.QuickFix));
      assert.ok(kinds.includes(mockVscode.CodeActionKind.RefactorRewrite));

      const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
      assert.ok(extSrc.includes('registerSignatureHelpProvider'));
      assert.ok(extSrc.includes('new DuckLakeSignatureHelpProvider(schemaManager)'));
      assert.ok(extSrc.includes('DuckLakeDiagnosticsCodeActionProvider.providedCodeActionKinds'));
    });

    it('Python connect code disables DuckDB progress bar in both generators', () => {
      const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
      const webviewSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'connectionWebview.ts'), 'utf8');
      assert.ok(extSrc.includes('con.execute("SET enable_progress_bar = false;")'));
      assert.ok(webviewSrc.includes('con.execute("SET enable_progress_bar = false;")'));
    });
  });
});
