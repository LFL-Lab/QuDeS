// Syntax highlighting for the Component Builder's Code tab.
//
// It covers the generated Python and the sketch's JSON, as a list of [kind, text] tokens (kind null for plain text)
// that the code view wraps in spans. It is small and line-agnostic on purpose: it only has to tell apart what generated
// code and definitions contain.

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else',
  'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise',
  'return', 'try', 'while', 'with', 'yield', 'match', 'case',
])
const PY_BUILTINS = new Set([
  'self', 'cls', 'super', 'len', 'range', 'min', 'max', 'abs', 'float', 'int', 'str', 'list', 'dict', 'tuple', 'set', 'zip',
  'enumerate', 'print', 'isinstance', 'round', 'sum', 'any', 'all', 'sorted', 'map',
])

// One sticky regular expression per token kind, tried in this order at each position.
const PY = [
  ['comment', /#[^\n]*/y],
  ['string', /(?:[rRbBfFuU]{1,2})?(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?)/y],
  ['decorator', /@[A-Za-z_][\w.]*/y],
  ['number', /(?:0[xXoObB][\da-fA-F_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?j?)/y],
  ['name', /[A-Za-z_]\w*/y],
  ['space', /\s+/y],
  ['punct', /[^\sA-Za-z_\d#'"@]+/y],
]

const JSON_RULES = [
  ['key', /"(?:\\.|[^"\\\n])*"(?=\s*:)/y],
  ['string', /"(?:\\.|[^"\\\n])*"?/y],
  ['number', /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y],
  ['keyword', /\b(?:true|false|null)\b/y],
  ['space', /\s+/y],
  ['punct', /[{}[\]:,]/y],
  ['plain', /[^\s"{}[\]:,]+/y],
]

// Token kinds that are shown as plain text.
const PLAIN_PY_KINDS = new Set(['space', 'punct'])
const PLAIN_JSON_KINDS = new Set(['space', 'punct', 'plain'])

/** The first rule that matches a non-empty token at `position`, as [kind, text], or null. */
function matchAt(text, position, rules) {
  for (const [kind, pattern] of rules) {
    pattern.lastIndex = position
    const match = pattern.exec(text)
    if (match && match[0].length) return [kind, match[0]]
  }
  return null
}

/** Splits `text` into [kind, text] tokens. A character no rule matches becomes a token of kind null. */
function lex(text, rules) {
  const tokens = []
  let position = 0
  while (position < text.length) {
    const token = matchAt(text, position, rules) ?? [null, text[position]]
    tokens.push(token)
    position += token[1].length
  }
  return tokens
}

/** The highlight kind of a Python name, given the keyword just before it (a def or class name is marked as such). */
function nameKind(name, previousKeyword) {
  if (previousKeyword === 'def') return 'function'
  if (previousKeyword === 'class') return 'class'
  if (PY_KEYWORDS.has(name)) return 'keyword'
  if (PY_BUILTINS.has(name)) return 'builtin'
  return null
}

/**
 * Highlights Python source.
 *
 * @param {string} text the source
 * @returns {Array<[string | null, string]>} tokens marking keywords, builtins, strings, comments, numbers, decorators,
 *   and def and class names
 */
export function highlightPython(text) {
  const tokens = []
  let previousKeyword = null
  for (const [kind, token] of lex(String(text ?? ''), PY)) {
    if (kind === 'name') {
      tokens.push([nameKind(token, previousKeyword), token])
      previousKeyword = PY_KEYWORDS.has(token) ? token : null
      continue
    }
    tokens.push([PLAIN_PY_KINDS.has(kind) ? null : kind, token])
    if (kind !== 'space') previousKeyword = null
  }
  return tokens
}

/**
 * Highlights JSON.
 *
 * @param {string} text the JSON
 * @returns {Array<[string | null, string]>} tokens marking keys, strings, numbers, and true, false and null
 */
export function highlightJson(text) {
  return lex(String(text ?? ''), JSON_RULES).map(([kind, token]) => [PLAIN_JSON_KINDS.has(kind) ? null : kind, token])
}

/**
 * Highlights code in the given language.
 *
 * @param {string} text the code
 * @param {string} language 'json', or anything else for Python
 * @returns {Array<[string | null, string]>} the tokens
 */
export const highlight = (text, language) => (language === 'json' ? highlightJson(text) : highlightPython(text))
