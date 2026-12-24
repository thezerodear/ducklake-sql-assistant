import * as vscode from 'vscode';

export interface SqlStringContext {
  isSql: boolean;
  sqlPrefix: string;      // SQL text from start of string up to cursor
  fullSql: string;        // Full SQL string inside quote
  quoteType: string;      // '"""' | "'''" | '"' | "'"
  startOffset: number;
  endOffset: number;
}

export interface ExtractedSqlBlock {
  text: string;
  startOffset: number;
  endOffset: number;
  quoteType: string;
}

export class SqlDetector {
  private static readonly SQL_VERBS_REGEX =
    /^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*(?:SELECT|WITH|INSERT|CREATE|UPDATE|DELETE|DROP|ALTER|DESCRIBE|EXPLAIN|SHOW|ATTACH|DETACH|PRAGMA|COPY|USE|TRUNCATE)\b/i;

  private static readonly SQL_COMMENT_REGEX =
    /^\s*(?:--\s*sql|\/\*\s*sql\s*\*\/)/i;

  /**
   * Detects if the given position is inside a SQL string literal in Python/Jupyter Notebook
   */
  public static detect(document: vscode.TextDocument, position: vscode.Position, enableSmartHeuristic: boolean = true): SqlStringContext | null {
    const text = document.getText();
    const cursorOffset = document.offsetAt(position);

    // Find if the cursor is within a triple quote or single quote string
    const stringRange = this.findEnclosingString(text, cursorOffset);
    if (!stringRange) {
      return null;
    }

    const { start, end, quoteType, openPos } = stringRange;
    const content = text.slice(start, end);
    const contentUpToCursor = text.slice(start, cursorOffset);

    // Check if this string qualifies as SQL based on smart heuristics
    const isSql = this.isSqlContent(content, text, openPos, enableSmartHeuristic, quoteType);
    if (!isSql) {
      return null;
    }

    return {
      isSql: true,
      sqlPrefix: contentUpToCursor,
      fullSql: content,
      quoteType,
      startOffset: start,
      endOffset: end
    };
  }

  /**
   * Batch discovers all SQL string literals inside a Python or Jupyter notebook document
   */
  public static findAllSqlBlocks(document: vscode.TextDocument, enableSmartHeuristic: boolean = true): ExtractedSqlBlock[] {
    const text = document.getText();
    const blocks: ExtractedSqlBlock[] = [];
    const n = text.length;
    let pos = 0;

    while (pos < n) {
      const ch = text[pos];

      // Skip Python comments (# ...)
      if (ch === '#') {
        pos++;
        while (pos < n && text[pos] !== '\n') {
          pos++;
        }
        if (pos < n && text[pos] === '\n') {
          pos++;
        }
        continue;
      }

      // Check for triple quotes (""" or ''')
      if (
        (ch === '"' || ch === "'") &&
        pos + 2 < n &&
        text[pos + 1] === ch &&
        text[pos + 2] === ch
      ) {
        const quote = text.slice(pos, pos + 3);
        const openPos = pos;
        pos += 3;
        const contentStart = pos;
        let closePos = -1;

        while (pos < n) {
          if (text[pos] === '\\') {
            if (pos + 2 < n && text[pos + 1] === '\r' && text[pos + 2] === '\n') {
              pos += 3;
            } else {
              pos += 2;
            }
            continue;
          }
          if (
            text[pos] === ch &&
            pos + 2 < n &&
            text[pos + 1] === ch &&
            text[pos + 2] === ch
          ) {
            closePos = pos;
            pos += 3;
            break;
          }
          pos++;
        }

        const contentEnd = closePos !== -1 ? closePos : n;
        const content = text.slice(contentStart, contentEnd);

        if (this.isSqlContent(content, text, openPos, enableSmartHeuristic, quote)) {
          blocks.push({
            text: content,
            startOffset: contentStart,
            endOffset: contentEnd,
            quoteType: quote
          });
        }
        continue;
      }

      // Check for single quotes (" or ')
      if (ch === '"' || ch === "'") {
        const quote = ch;
        const openPos = pos;
        pos++;
        const contentStart = pos;
        let closePos = -1;

        while (pos < n) {
          if (text[pos] === '\\') {
            if (pos + 2 < n && text[pos + 1] === '\r' && text[pos + 2] === '\n') {
              pos += 3;
            } else {
              pos += 2;
            }
            continue;
          }
          if (text[pos] === quote) {
            closePos = pos;
            pos++;
            break;
          }
          if (text[pos] === '\n') {
            closePos = pos;
            break;
          }
          pos++;
        }

        const contentEnd = closePos !== -1 ? closePos : n;
        const content = text.slice(contentStart, contentEnd);

        if (this.isSqlContent(content, text, openPos, enableSmartHeuristic, quote)) {
          blocks.push({
            text: content,
            startOffset: contentStart,
            endOffset: contentEnd,
            quoteType: quote
          });
        }
        continue;
      }

      pos++;
    }

    return blocks;
  }

  private static isSqlContent(
    content: string,
    text: string,
    openPos: number,
    enableSmartHeuristic: boolean,
    quoteType: string
  ): boolean {
    // A Python function/class/module docstring is documentation, even when smart detection is disabled.
    // SQL blocks are normally assigned or passed to a database method; treating every
    // triple-quoted string as SQL makes ordinary docstrings produce schema warnings.
    if (quoteType.length === 3 && this.isDocstring(text, openPos, content)) {
      return false;
    }

    if (!enableSmartHeuristic) {
      return true;
    }

    const searchStart = Math.max(0, openPos - 300);
    const prefixBeforeQuote = text.slice(searchStart, openPos);
    const trimmedPrefix = prefixBeforeQuote.trimEnd();

    // 1. Explicit comment --sql or /*sql*/
    if (this.SQL_COMMENT_REGEX.test(content)) {
      return true;
    }

    // 2. Preceded by database call: con.sql("""...""") or duckdb.query("""...""")
    if (/(?:con|conn|db|duckdb|session|cursor|engine|spark)\s*\.\s*(?:sql|query|execute|read_sql|write_sql)\s*\(\s*(?:f?r?|r?f?)$/i.test(trimmedPrefix)) {
      return true;
    }

    // 3. Preceded by query variable assignment: query = """...""" or sql = """..."""
    if (/(?:sql|query|stmt|command)\s*=\s*(?:f?r?|r?f?)$/i.test(trimmedPrefix)) {
      return true;
    }

    // 4. Starts with common SQL verbs
    if (this.SQL_VERBS_REGEX.test(content)) {
      return true;
    }

    // 5. Any multiline triple quote containing SQL keywords
    if (quoteType.length === 3) {
      if (/\b(?:SELECT|WITH|FROM|WHERE|INSERT|CREATE|UPDATE|DELETE|ATTACH|PRAGMA|DESCRIBE|SHOW|JOIN)\b/i.test(content)) {
        return true;
      }
    }

    // 6. Contains SELECT ... FROM
    if (/\bSELECT\b[\s\S]+\bFROM\b/i.test(content)) {
      return true;
    }

    return false;
  }

  private static stripStringPrefix(s: string): string {
    return s.replace(/(^|[^A-Za-z0-9_\u0E00-\u0E7F])(?:fr|rf|br|rb|r|u|f|b)$/i, '$1');
  }

  private static stripPythonStringsAndComment(line: string): string {
    let result = '';
    const n = line.length;
    let i = 0;

    while (i < n) {
      const ch = line[i];
      if (ch === '#') {
        break;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        result += ' ';
        i++;
        while (i < n) {
          if (line[i] === '\\') {
            i += 2;
            continue;
          }
          if (line[i] === quote) {
            i++;
            break;
          }
          result += ' ';
          i++;
        }
        continue;
      }
      result += ch;
      i++;
    }

    return result;
  }

  private static isDocstring(text: string, openPos: number, content: string): boolean {
    const defOrClassRegex = /^(?:(?:async\s+)?def|class)\s+[\w\u0E00-\u0E7F]+/;
    const lineStart = text.lastIndexOf('\n', openPos - 1) + 1;
    const beforeOnLine = this.stripStringPrefix(text.slice(lineStart, openPos));

    // Case A: single-line def/class + docstring on same line (e.g. def foo() -> int: """...""")
    if (beforeOnLine.trim().length > 0) {
      const cleaned = this.stripPythonStringsAndComment(beforeOnLine).trim();
      return cleaned.endsWith(':') && defOrClassRegex.test(cleaned);
    }

    // Case B: docstring starts on its own line — scan backwards up to 120 lines
    const precedingLines: string[] = [];
    let scanEnd = lineStart;
    if (scanEnd > 0 && text[scanEnd - 1] === '\n') {
      scanEnd--;
    }
    if (scanEnd > 0 && text[scanEnd - 1] === '\r') {
      scanEnd--;
    }

    let hitDocumentStart = lineStart === 0;
    while (precedingLines.length < 120 && !hitDocumentStart) {
      const prevNewline = text.lastIndexOf('\n', scanEnd - 1);
      const curStart = prevNewline + 1;
      let lineText = text.slice(curStart, scanEnd);
      if (lineText.endsWith('\r')) {
        lineText = lineText.slice(0, -1);
      }
      precedingLines.push(lineText);
      if (prevNewline === -1) {
        hitDocumentStart = true;
      } else {
        scanEnd = prevNewline;
      }
    }

    // Skip blank lines and pure comment lines immediately above the docstring
    let idx = 0;
    while (idx < precedingLines.length) {
      const trimmed = precedingLines[idx].trim();
      if (!trimmed || trimmed.startsWith('#')) {
        idx++;
        continue;
      }
      break;
    }

    // Module docstring: only blank lines / comments above
    if (idx >= precedingLines.length) {
      if (!hitDocumentStart) {
        return false;
      }
      return !this.SQL_COMMENT_REGEX.test(content) && !this.SQL_VERBS_REGEX.test(content);
    }

    // Function / class docstring (single-line or multi-line signature)
    const headerEndCleaned = this.stripPythonStringsAndComment(precedingLines[idx]).trim();
    if (!headerEndCleaned.endsWith(':')) {
      return false;
    }

    let depth = 0;
    const maxIdx = Math.min(precedingLines.length, idx + 100);
    for (let k = idx; k < maxIdx; k++) {
      const rawLine = precedingLines[k];
      const trimmedRaw = rawLine.trim();
      if (!trimmedRaw || trimmedRaw.startsWith('#')) {
        continue;
      }

      const cleanedLine = this.stripPythonStringsAndComment(rawLine);
      for (let c = cleanedLine.length - 1; c >= 0; c--) {
        const ch = cleanedLine[c];
        if (ch === ')' || ch === ']' || ch === '}') {
          depth++;
        } else if (ch === '(' || ch === '[' || ch === '{') {
          depth--;
        }
      }

      if (depth <= 0) {
        // Check if the previous non-empty non-comment line ends with '\' continuation
        let prevIdx = k + 1;
        while (prevIdx < precedingLines.length) {
          const prevTrimmed = precedingLines[prevIdx].trim();
          if (!prevTrimmed || prevTrimmed.startsWith('#')) {
            prevIdx++;
            continue;
          }
          break;
        }
        const continuedFromPrev =
          prevIdx < precedingLines.length &&
          precedingLines[prevIdx].trimEnd().endsWith('\\');
        if (continuedFromPrev) {
          continue;
        }

        return defOrClassRegex.test(cleanedLine.trim());
      }
    }

    return false;
  }

  private static findEnclosingString(
    text: string,
    offset: number
  ): { start: number; end: number; quoteType: string; openPos: number } | null {
    if (offset < 0 || offset > text.length) {
      return null;
    }

    const n = text.length;
    let pos = 0;

    while (pos < n) {
      const ch = text[pos];

      // Skip Python comments (# ...)
      if (ch === '#') {
        pos++;
        while (pos < n && text[pos] !== '\n') {
          pos++;
        }
        if (pos < n && text[pos] === '\n') {
          pos++;
        }
        continue;
      }

      // Check for triple quotes (""" or ''')
      if (
        (ch === '"' || ch === "'") &&
        pos + 2 < n &&
        text[pos + 1] === ch &&
        text[pos + 2] === ch
      ) {
        const quote = text.slice(pos, pos + 3);
        const openPos = pos;
        pos += 3;
        const contentStart = pos;
        let closePos = -1;

        while (pos < n) {
          if (text[pos] === '\\') {
            if (pos + 2 < n && text[pos + 1] === '\r' && text[pos + 2] === '\n') {
              pos += 3;
            } else {
              pos += 2;
            }
            continue;
          }
          if (
            text[pos] === ch &&
            pos + 2 < n &&
            text[pos + 1] === ch &&
            text[pos + 2] === ch
          ) {
            closePos = pos;
            pos += 3;
            break;
          }
          pos++;
        }

        const contentEnd = closePos !== -1 ? closePos : n;

        if (offset >= contentStart && offset <= contentEnd) {
          return {
            start: contentStart,
            end: contentEnd,
            quoteType: quote,
            openPos
          };
        }

        if (openPos > offset) {
          return null;
        }

        continue;
      }

      // Check for single quotes (" or ')
      if (ch === '"' || ch === "'") {
        const quote = ch;
        const openPos = pos;
        pos++;
        const contentStart = pos;
        let closePos = -1;

        while (pos < n) {
          if (text[pos] === '\\') {
            if (pos + 2 < n && text[pos + 1] === '\r' && text[pos + 2] === '\n') {
              pos += 3;
            } else {
              pos += 2;
            }
            continue;
          }
          if (text[pos] === quote) {
            closePos = pos;
            pos++;
            break;
          }
          if (text[pos] === '\n') {
            closePos = pos;
            break;
          }
          pos++;
        }

        const contentEnd = closePos !== -1 ? closePos : n;

        if (offset >= contentStart && offset <= contentEnd) {
          return {
            start: contentStart,
            end: contentEnd,
            quoteType: quote,
            openPos
          };
        }

        if (openPos > offset) {
          return null;
        }

        continue;
      }

      pos++;
    }

    return null;
  }
}
