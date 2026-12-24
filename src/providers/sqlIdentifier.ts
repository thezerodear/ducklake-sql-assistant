const UNQUOTED_IDENTIFIER_REGEX = /^[\p{L}_][\p{L}\p{M}\p{N}_$]*$/u;

const RESERVED_SQL_WORDS = new Set([
  'select', 'from', 'where', 'group', 'order', 'by', 'limit', 'join', 'on',
  'table', 'user', 'case', 'when', 'end', 'as', 'and', 'or', 'not', 'in', 'is',
  'null', 'union', 'all', 'distinct', 'having', 'offset', 'desc', 'asc',
  'default', 'check', 'primary', 'references'
]);

/**
 * Quotes a single SQL identifier if it uses an explicit preferred quote,
 * is not a plain identifier (including Unicode letters and combining marks such
 * as Thai vowels/tone marks), or matches a SQL reserved word.
 */
export function quoteIdentifierIfNeeded(
  name: string,
  preferredQuote?: '"' | '`' | ''
): string {
  if (preferredQuote) {
    return `${preferredQuote}${name.replaceAll(preferredQuote, preferredQuote + preferredQuote)}${preferredQuote}`;
  }
  if (UNQUOTED_IDENTIFIER_REGEX.test(name) && !RESERVED_SQL_WORDS.has(name.toLowerCase())) {
    return name;
  }
  return `"${name.replaceAll('"', '""')}"`;
}
