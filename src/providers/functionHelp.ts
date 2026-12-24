import { DUCKDB_2_FUNCTIONS, DuckDBFunctionDefinition } from './duckdbFunctionCatalog';
import { SqlTokenizer } from '../diagnostics/sqlValidator';

const FUNCTION_INDEX: Map<string, DuckDBFunctionDefinition[]> = (() => {
  const index = new Map<string, DuckDBFunctionDefinition[]>();
  for (const def of DUCKDB_2_FUNCTIONS) {
    const key = def.name.toLowerCase();
    const list = index.get(key);
    if (list) {
      list.push(def);
    } else {
      index.set(key, [def]);
    }
  }
  return index;
})();

/**
 * Case-insensitive lookup for DuckDB function definitions (may return multiple overloads).
 */
export function getFunctionDefinitions(name: string): DuckDBFunctionDefinition[] {
  if (!name) {
    return [];
  }
  const defs = FUNCTION_INDEX.get(name.trim().toLowerCase());
  return defs ? [...defs] : [];
}

/**
 * Builds the DuckDB 2.0 SQL documentation URL for a function definition.
 */
export function buildDocUrl(def: DuckDBFunctionDefinition): string {
  return `https://duckdb.org/docs/2.0/sql/functions/${def.category}`;
}

/**
 * Splits a DuckDB function signature's parameter list into individual labels.
 * Respects nested parentheses and brackets, keeping optional `[, ...]` parameters
 * as their own labels when they appear at top-level parenthesis depth.
 */
export function splitSignatureParameters(signature: string): string[] {
  const openIdx = signature.indexOf('(');
  if (openIdx === -1) {
    return [];
  }
  const closeIdx = signature.lastIndexOf(')');
  if (closeIdx <= openIdx) {
    return [];
  }

  const inner = signature.slice(openIdx + 1, closeIdx).trim();
  if (!inner) {
    return [];
  }

  const params: string[] = [];
  let current = '';
  let parenDepth = 0;
  let unclosedOptBrackets = 0;
  let inQuote: string | null = null;

  const flush = (balanceUnclosed: boolean): void => {
    let part = current.trim();
    if (balanceUnclosed && unclosedOptBrackets > 0) {
      const opens = (part.match(/\[/g) || []).length;
      const closes = (part.match(/\]/g) || []).length;
      if (opens > closes) {
        part += ']'.repeat(opens - closes);
      }
    }
    if (part.length > 0) {
      params.push(part);
    }
    current = '';
  };

  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];

    if (inQuote) {
      current += ch;
      if (ch === '\\' && i + 1 < inner.length) {
        current += inner[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      }
      i++;
      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
      current += ch;
      i++;
      continue;
    }

    if (ch === '(') {
      parenDepth++;
      current += ch;
      i++;
      continue;
    }

    if (ch === ')') {
      if (parenDepth > 0) {
        parenDepth--;
      }
      current += ch;
      i++;
      continue;
    }

    if (parenDepth === 0 && ch === '[') {
      const optMatch = inner.slice(i).match(/^(\[+)(\s*,)/);
      if (optMatch) {
        flush(true);
        current = optMatch[0];
        unclosedOptBrackets += optMatch[1].length;
        i += optMatch[0].length;
        continue;
      }
    }

    if (parenDepth === 0 && ch === ']') {
      const opens = (current.match(/\[/g) || []).length;
      const closes = (current.match(/\]/g) || []).length;
      if (closes >= opens && unclosedOptBrackets > 0) {
        unclosedOptBrackets--;
        i++;
        continue;
      }
      if (unclosedOptBrackets > 0) {
        unclosedOptBrackets--;
      }
      current += ch;
      i++;
      continue;
    }

    if (parenDepth === 0 && ch === ',') {
      flush(false);
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  flush(false);
  return params;
}

export interface ActiveFunctionCall {
  name: string;
  activeParameter: number;
}

/**
 * Finds the innermost enclosing named function call and zero-based active parameter
 * index for the SQL text preceding the cursor. Strings and comments are ignored by
 * delegating tokenization to SqlTokenizer.
 */
export function findActiveCall(sqlPrefix: string): ActiveFunctionCall | null {
  if (!sqlPrefix) {
    return null;
  }

  const { tokens } = SqlTokenizer.tokenize(sqlPrefix);
  const stack: Array<{ name: string | null; arg: number }> = [];
  let prevNonTrivia: { type: string; text: string } | null = null;

  for (const token of tokens) {
    if (token.type === 'WHITESPACE' || token.type === 'COMMENT') {
      continue;
    }

    if (token.type === 'LPAREN') {
      const name =
        prevNonTrivia && (prevNonTrivia.type === 'IDENTIFIER' || prevNonTrivia.type === 'KEYWORD')
          ? prevNonTrivia.text
          : null;
      stack.push({ name, arg: 0 });
    } else if (token.type === 'COMMA') {
      if (stack.length > 0) {
        stack[stack.length - 1].arg++;
      }
    } else if (token.type === 'RPAREN') {
      if (stack.length > 0) {
        stack.pop();
      }
    }

    prevNonTrivia = token;
  }

  for (let i = stack.length - 1; i >= 0; i--) {
    const frame = stack[i];
    if (frame.name !== null) {
      return { name: frame.name, activeParameter: frame.arg };
    }
  }

  return null;
}
