// test/qol_v050_function_help.test.js
// Verification suite for DuckDB 2.0 function help, signature help, and function hover

const { describe, it } = require('node:test');
const assert = require('node:assert');

// Install headless VS Code shim before loading compiled extension modules
const { mockVscode } = require('./e2e/harness/vscodeShim');

const {
  getFunctionDefinitions,
  buildDocUrl,
  splitSignatureParameters,
  findActiveCall
} = require('../dist/providers/functionHelp');
const {
  DuckLakeSignatureHelpProvider,
  SIGNATURE_TRIGGER_CHARACTERS,
  SIGNATURE_RETRIGGER_CHARACTERS
} = require('../dist/providers/signatureHelpProvider');
const { DuckLakeHoverProvider } = require('../dist/providers/hoverProvider');

function createMockSchemaManager(options = {}) {
  const tables = options.tables || [];
  const enableSmartHeuristic = options.enableSmartHeuristic ?? true;
  return {
    readConfig: () => ({
      enableSmartHeuristic,
      suggestDuckDBFunctions: true
    }),
    findTable: (name) => {
      if (!name) return undefined;
      const lower = name.toLowerCase();
      return tables.find(
        (t) =>
          t.name.toLowerCase() === lower ||
          t.fullName.toLowerCase() === lower
      );
    },
    getColumnsForTable: () => [],
    getTables: () => tables,
    getDatabases: () => [],
    getAllColumns: () => []
  };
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
        if (offset >= lineOffsets[i]) {
          line = i;
        } else {
          break;
        }
      }
      return new mockVscode.Position(line, offset - lineOffsets[line]);
    },
    getWordRangeAtPosition: (position, regex) => {
      const lineText = lines[position.line] || '';
      const char = position.character;
      const src = regex ? regex.source : '[a-zA-Z0-9_]+';
      const flags = (regex ? regex.flags.replace(/g/g, '') : '') + 'g';
      const reg = new RegExp(src, flags);
      let match;
      while ((match = reg.exec(lineText)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        if (start <= char && char <= end) {
          return new mockVscode.Range(position.line, start, position.line, end);
        }
        if (match[0].length === 0) {
          reg.lastIndex++;
        }
      }
      return undefined;
    }
  };
}

function positionAtMarker(content, marker = '|') {
  const idx = content.indexOf(marker);
  assert.notStrictEqual(idx, -1, `Marker "${marker}" not found in test fixture`);
  const clean = content.slice(0, idx) + content.slice(idx + marker.length);
  const doc = createMockDocument(clean);
  return { doc, pos: doc.positionAt(idx) };
}

describe('v0.5.0 Function Help Helpers', () => {
  it('getFunctionDefinitions performs case-insensitive lookup', () => {
    const lower = getFunctionDefinitions('left');
    const upper = getFunctionDefinitions('LEFT');
    const mixed = getFunctionDefinitions('Left');
    assert.strictEqual(lower.length, 1);
    assert.deepStrictEqual(upper, lower);
    assert.deepStrictEqual(mixed, lower);
    assert.strictEqual(lower[0].signature, 'left(string, count)');
  });

  it('getFunctionDefinitions returns all overloads for duplicate names', () => {
    const defs = getFunctionDefinitions('localtime');
    assert.strictEqual(defs.length, 2);
    const categories = defs.map((d) => d.category).sort();
    assert.deepStrictEqual(categories, ['time', 'timestamptz']);
    assert.ok(defs.some((d) => d.aliasOf === 'current_localtime'));
  });

  it('getFunctionDefinitions returns empty array for unknown or empty name and protects cache', () => {
    assert.deepStrictEqual(getFunctionDefinitions('does_not_exist_fn'), []);
    assert.deepStrictEqual(getFunctionDefinitions(''), []);
    const defs = getFunctionDefinitions('abs');
    defs.push({ name: 'fake', signature: 'fake()', category: 'utility', tableFunction: false });
    assert.strictEqual(getFunctionDefinitions('abs').length, 1);
  });

  it('buildDocUrl builds DuckDB 2.0 URL including window_functions category', () => {
    assert.strictEqual(
      buildDocUrl(getFunctionDefinitions('left')[0]),
      'https://duckdb.org/docs/2.0/sql/functions/text'
    );
    assert.strictEqual(
      buildDocUrl(getFunctionDefinitions('row_number')[0]),
      'https://duckdb.org/docs/2.0/sql/functions/window_functions'
    );
    assert.strictEqual(
      buildDocUrl(getFunctionDefinitions('regexp_extract')[0]),
      'https://duckdb.org/docs/2.0/sql/functions/regular_expressions'
    );
  });

  it('splitSignatureParameters splits simple, typed, empty, and paren-less signatures', () => {
    assert.deepStrictEqual(
      splitSignatureParameters('date_diff(part, starttime, endtime)'),
      ['part', 'starttime', 'endtime']
    );
    assert.deepStrictEqual(
      splitSignatureParameters('round(v NUMERIC, s INTEGER)'),
      ['v NUMERIC', 's INTEGER']
    );
    assert.deepStrictEqual(splitSignatureParameters('dense_rank()'), []);
    assert.deepStrictEqual(splitSignatureParameters('current_timestamp'), []);
    assert.deepStrictEqual(
      splitSignatureParameters('coalesce(expr, ...)'),
      ['expr', '...']
    );
  });

  it('splitSignatureParameters keeps optional bracketed parameters and respects nested parens', () => {
    assert.deepStrictEqual(
      splitSignatureParameters('substring(string, start[, length])'),
      ['string', 'start', '[, length]']
    );
    assert.deepStrictEqual(
      splitSignatureParameters('generate_series(start[, stop][, step])'),
      ['start', '[, stop]', '[, step]']
    );
    assert.deepStrictEqual(
      splitSignatureParameters('array_resize(list, size[[, value]])'),
      ['list', 'size', '[[, value]]']
    );
    assert.deepStrictEqual(
      splitSignatureParameters('array_reduce(list, lambda(x,y)[, initial_value])'),
      ['list', 'lambda(x,y)', '[, initial_value]']
    );
    assert.deepStrictEqual(
      splitSignatureParameters('map_from_entries(STRUCT(k, v)[])'),
      ['STRUCT(k, v)[]']
    );
    assert.deepStrictEqual(
      splitSignatureParameters('cume_dist([ORDER BY ordering])'),
      ['[ORDER BY ordering]']
    );
    assert.deepStrictEqual(
      splitSignatureParameters('lag(expr[, offset[, default]][ ORDER BY ordering][ IGNORE NULLS])'),
      ['expr', '[, offset]', '[, default][ ORDER BY ordering][ IGNORE NULLS]']
    );
  });
});

describe('v0.5.0 findActiveCall', () => {
  it('tracks activeParameter for 1st, 2nd, and 3rd arguments', () => {
    assert.deepStrictEqual(findActiveCall('SELECT date_diff('), {
      name: 'date_diff',
      activeParameter: 0
    });
    assert.deepStrictEqual(findActiveCall("SELECT date_diff('day', "), {
      name: 'date_diff',
      activeParameter: 1
    });
    assert.deepStrictEqual(findActiveCall("SELECT date_diff('day', start_ts, "), {
      name: 'date_diff',
      activeParameter: 2
    });
  });

  it('handles nested calls both inside inner call and after inner call closes', () => {
    assert.deepStrictEqual(findActiveCall('SELECT left(upper('), {
      name: 'upper',
      activeParameter: 0
    });
    assert.deepStrictEqual(findActiveCall('SELECT left(upper(name), '), {
      name: 'left',
      activeParameter: 1
    });
  });

  it('ignores commas and parentheses inside strings and unclosed strings', () => {
    assert.deepStrictEqual(findActiveCall("SELECT replace('a, b, (c)', "), {
      name: 'replace',
      activeParameter: 1
    });
    assert.deepStrictEqual(findActiveCall("SELECT replace('a, b, c"), {
      name: 'replace',
      activeParameter: 0
    });
  });

  it('ignores commas and parentheses inside line and block comments', () => {
    const sql = 'SELECT split_part(a, -- ignored, (comment)\n/* also, ignored ) */ b, ';
    assert.deepStrictEqual(findActiveCall(sql), {
      name: 'split_part',
      activeParameter: 2
    });
  });

  it('returns null for closed calls or SQL with no active call', () => {
    assert.strictEqual(findActiveCall('SELECT left(name, 3)'), null);
    assert.strictEqual(findActiveCall('SELECT a, b FROM users'), null);
    assert.strictEqual(findActiveCall(''), null);
  });

  it('falls back through unnamed grouping parentheses to innermost named call', () => {
    assert.deepStrictEqual(findActiveCall('SELECT coalesce((a + b'), {
      name: 'coalesce',
      activeParameter: 0
    });
    assert.deepStrictEqual(findActiveCall('SELECT coalesce((a + b), '), {
      name: 'coalesce',
      activeParameter: 1
    });
  });

  it('supports keyword-named functions like left(, right(, and replace(', () => {
    assert.deepStrictEqual(findActiveCall('SELECT left(name, '), {
      name: 'left',
      activeParameter: 1
    });
    assert.deepStrictEqual(findActiveCall('SELECT right(name, '), {
      name: 'right',
      activeParameter: 1
    });
    assert.deepStrictEqual(findActiveCall('SELECT replace(name, '), {
      name: 'replace',
      activeParameter: 1
    });
  });

  it('supports Thai column names as function arguments', () => {
    assert.deepStrictEqual(findActiveCall('SELECT substring(ชื่อลูกค้า, '), {
      name: 'substring',
      activeParameter: 1
    });
  });
});

describe('v0.5.0 DuckLakeSignatureHelpProvider', () => {
  it('exports expected trigger and retrigger characters', () => {
    assert.deepStrictEqual(SIGNATURE_TRIGGER_CHARACTERS, ['(', ',']);
    assert.deepStrictEqual(SIGNATURE_RETRIGGER_CHARACTERS, [',']);
  });

  it('returns undefined when cursor is outside SQL string', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('result = date_diff(|');
    assert.strictEqual(provider.provideSignatureHelp(doc, pos, {}, {}), undefined);
  });

  it('returns undefined for unknown function inside SQL', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT my_custom_fn(a, |""")');
    assert.strictEqual(provider.provideSignatureHelp(doc, pos, {}, {}), undefined);
  });

  it('returns undefined when smart heuristic rejects non-SQL string', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager({ enableSmartHeuristic: true }));
    const { doc, pos } = positionAtMarker('msg = "left(foo, |"');
    assert.strictEqual(provider.provideSignatureHelp(doc, pos, {}, {}), undefined);
  });

  it('respects enableSmartHeuristic=false for non-SQL triple-quoted strings', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager({ enableSmartHeuristic: false }));
    const { doc, pos } = positionAtMarker('msg = """left(foo, |"""');
    const help = provider.provideSignatureHelp(doc, pos, {}, {});
    assert.ok(help, 'Expected signature help when smart heuristic is disabled');
    assert.strictEqual(help.activeParameter, 1);
  });

  it('returns activeParameter 0, 1, 2 for date_diff arguments', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager());
    const f0 = positionAtMarker('con.sql("""SELECT date_diff(| FROM t""")');
    const f1 = positionAtMarker('con.sql("""SELECT date_diff(\'day\', | FROM t""")');
    const f2 = positionAtMarker('con.sql("""SELECT date_diff(\'day\', s, | FROM t""")');

    const h0 = provider.provideSignatureHelp(f0.doc, f0.pos, {}, {});
    const h1 = provider.provideSignatureHelp(f1.doc, f1.pos, {}, {});
    const h2 = provider.provideSignatureHelp(f2.doc, f2.pos, {}, {});

    assert.strictEqual(h0.activeParameter, 0);
    assert.strictEqual(h1.activeParameter, 1);
    assert.strictEqual(h2.activeParameter, 2);
    assert.strictEqual(h0.signatures[0].label, 'date_diff(part, starttime, endtime)');
    assert.deepStrictEqual(
      h0.signatures[0].parameters.map((p) => p.label),
      ['part', 'starttime', 'endtime']
    );
    assert.ok(h0.signatures[0].documentation.value.includes('https://duckdb.org/docs/2.0/sql/functions/time'));
  });

  it('returns multiple SignatureInformation entries for overloaded names', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT localtime(|""")');
    const help = provider.provideSignatureHelp(doc, pos, {}, {});
    assert.ok(help);
    assert.strictEqual(help.signatures.length, 2);
    assert.strictEqual(help.activeSignature, 0);
    assert.strictEqual(help.activeParameter, 0);
    assert.ok(help.signatures.some((s) => s.documentation.value.includes('current_localtime')));
    assert.ok(help.signatures.some((s) => s.documentation.value.includes('/functions/timestamptz')));
  });

  it('clamps activeParameter for variadic functions and keeps last parameter', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT coalesce(a, b, c, d, |""")');
    const help = provider.provideSignatureHelp(doc, pos, {}, {});
    assert.ok(help);
    assert.deepStrictEqual(
      help.signatures[0].parameters.map((p) => p.label),
      ['expr', '...']
    );
    assert.strictEqual(help.activeParameter, 1);
  });

  it('clamps activeParameter to 0 for zero-argument functions', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT dense_rank(|""")');
    const help = provider.provideSignatureHelp(doc, pos, {}, {});
    assert.ok(help);
    assert.strictEqual(help.signatures[0].parameters.length, 0);
    assert.strictEqual(help.activeParameter, 0);
    assert.ok(help.signatures[0].documentation.value.includes('/functions/window_functions'));
  });

  it('includes alias and table-function notes in signature documentation', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager());
    const aliasFx = positionAtMarker('con.sql("""SELECT substr(s, |""")');
    const aliasHelp = provider.provideSignatureHelp(aliasFx.doc, aliasFx.pos, {}, {});
    assert.ok(aliasHelp.signatures[0].documentation.value.includes('substring'));

    const tblFx = positionAtMarker('con.sql("""SELECT * FROM generate_series(1, |""")');
    const tblHelp = provider.provideSignatureHelp(tblFx.doc, tblFx.pos, {}, {});
    assert.match(tblHelp.signatures[0].documentation.value, /table function/i);
  });

  it('works with keyword-named functions and Thai column arguments', () => {
    const provider = new DuckLakeSignatureHelpProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT replace(ชื่อลูกค้า, \'ก\', |""")');
    const help = provider.provideSignatureHelp(doc, pos, {}, {});
    assert.ok(help);
    assert.strictEqual(help.signatures[0].label, 'replace(string, source, target)');
    assert.strictEqual(help.activeParameter, 2);
  });
});

describe('v0.5.0 DuckLakeHoverProvider Function Fallback', () => {
  it('shows function hover when followed by "(" with heading, code block, category, and doc link', () => {
    const provider = new DuckLakeHoverProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT le|ft(name, 3) FROM users""")');
    const hover = provider.provideHover(doc, pos, {});
    assert.ok(hover, 'Expected hover for left(');
    const md = hover.contents[0].value;
    assert.ok(md.includes('### ƒ left'));
    assert.ok(md.includes('```sql\nleft(string, count)\n```'));
    assert.ok(md.includes('text'));
    assert.ok(md.includes('https://duckdb.org/docs/2.0/sql/functions/text'));
  });

  it('shows function hover when whitespace separates name and "("', () => {
    const provider = new DuckLakeHoverProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT upp|er  \n  (name) FROM users""")');
    const hover = provider.provideHover(doc, pos, {});
    assert.ok(hover, 'Expected hover for upper with whitespace before (');
    assert.ok(hover.contents[0].value.includes('### ƒ upper'));
  });

  it('includes alias and table-function notes in function hover', () => {
    const provider = new DuckLakeHoverProvider(createMockSchemaManager());
    const aliasFx = positionAtMarker('con.sql("""SELECT sub|str(name, 1, 2) FROM users""")');
    const aliasHover = provider.provideHover(aliasFx.doc, aliasFx.pos, {});
    assert.ok(aliasHover.contents[0].value.includes('Alias of `substring`'));

    const tblFx = positionAtMarker('con.sql("""SELECT * FROM generate_ser|ies(1, 5)""")');
    const tblHover = provider.provideHover(tblFx.doc, tblFx.pos, {});
    assert.match(tblHover.contents[0].value, /table function/i);
  });

  it('renders multiple overloads on function hover', () => {
    const provider = new DuckLakeHoverProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT local|time()""")');
    const hover = provider.provideHover(doc, pos, {});
    assert.ok(hover);
    const md = hover.contents[0].value;
    assert.ok(md.includes('timestamptz'));
    assert.ok(md.includes('Alias of `current_localtime`'));
  });

  it('does NOT show function hover for words not followed by "(" (e.g. LEFT JOIN)', () => {
    const provider = new DuckLakeHoverProvider(createMockSchemaManager());
    const joinFx = positionAtMarker('con.sql("""SELECT * FROM a LE|FT JOIN b ON a.id = b.id""")');
    assert.strictEqual(provider.provideHover(joinFx.doc, joinFx.pos, {}), undefined);

    const endFx = positionAtMarker('con.sql("""\nSELECT le|ft\n""")');
    assert.strictEqual(provider.provideHover(endFx.doc, endFx.pos, {}), undefined);
  });

  it('does NOT show function hover on dotted words', () => {
    const provider = new DuckLakeHoverProvider(createMockSchemaManager());
    const { doc, pos } = positionAtMarker('con.sql("""SELECT s.le|ft(a, 1) FROM t""")');
    assert.strictEqual(provider.provideHover(doc, pos, {}), undefined);
  });

  it('table hover wins over function hover when a table shares a function name', () => {
    const schemaManager = createMockSchemaManager({
      tables: [
        {
          name: 'range',
          fullName: 'lake.main.range',
          type: 'TABLE',
          columns: [{ name: 'id', dataType: 'INTEGER', isNullable: false }]
        }
      ]
    });
    const provider = new DuckLakeHoverProvider(schemaManager);
    const { doc, pos } = positionAtMarker('con.sql("""SELECT * FROM ran|ge(1, 5)""")');
    const hover = provider.provideHover(doc, pos, {});
    assert.ok(hover);
    assert.ok(hover.contents[0].value.includes('DuckLake Table'));
    assert.ok(hover.contents[0].value.includes('lake.main.range'));
  });

  it('qualified and bare column hovers still win over function hover', () => {
    const schemaManager = createMockSchemaManager({
      tables: [
        {
          name: 'orders',
          fullName: 'lake.main.orders',
          type: 'TABLE',
          columns: [{ name: 'left', dataType: 'VARCHAR', isNullable: true }]
        }
      ]
    });
    const provider = new DuckLakeHoverProvider(schemaManager);

    const qualFx = positionAtMarker('con.sql("""SELECT o.le|ft FROM orders o""")');
    const qualHover = provider.provideHover(qualFx.doc, qualFx.pos, {});
    assert.ok(qualHover);
    assert.ok(qualHover.contents[0].value.includes('`orders.left`'));

    const bareFx = positionAtMarker('con.sql("""SELECT le|ft(1) FROM orders""")');
    const bareHover = provider.provideHover(bareFx.doc, bareFx.pos, {});
    assert.ok(bareHover);
    assert.ok(bareHover.contents[0].value.includes('Column `left` (`orders`)'));
  });
});
