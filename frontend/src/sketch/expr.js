// The Component Builder's formula language, the same grammar as backend/services/sketch/expr.py.
//
// A formula holds numbers, names, + - * / // % **, unary minus, parentheses, comparisons and a fixed list of
// functions. Comparisons (< <= == >= >) chain as in Python (4 <= x < 12) and give 1 when true and 0 when false. They
// are the conditions of when(). Nothing else is accepted, so a formula can neither run code nor loop.
//
// The frontend and the backend are held to the same answers by backend/tests/fixtures/sketch_golden.json.

/** The error thrown for a formula that cannot be read or evaluated; its message is shown to the user. */
export class ExprError extends Error {}

/** Named constants a formula may use. */
export const CONSTANTS = { pi: Math.PI }

const rad = (d) => (d * Math.PI) / 180
const deg = (r) => (r * 180) / Math.PI

/**
 * Pick a value by category of x, as tiers() in the backend's expr.py.
 *
 * tiers(stub_len, 60, 12, 80, 36, 100) is 60 below 12, 80 from 12 and 100 from 36.
 *
 * @param {number} x The driving value.
 * @param {number} otherwise The value below every threshold.
 * @param {...number} steps Threshold, value pairs.
 * @returns {number} The value of the highest threshold x reaches, or `otherwise`.
 * @throws {ExprError} When the thresholds and values do not pair up.
 */
export function tiers(x, otherwise, ...steps) {
  if (steps.length % 2) throw new ExprError('tiers takes the value below every threshold, then threshold, value pairs')
  let value = otherwise
  let reached = null
  for (let i = 0; i < steps.length; i += 2) {
    if (x >= steps[i] && (reached === null || steps[i] >= reached)) {
      value = steps[i + 1]
      reached = steps[i]
    }
  }
  return value
}

/**
 * Pick a value by condition, as when() in the backend's expr.py.
 *
 * when(x < 10, 6, x < 20, 9, 12) is the value of the first condition that holds,
 * else 12.
 *
 * @param {...number} args Condition, value pairs, then the value when none holds.
 * @returns {number} The value of the first true condition, else the last argument.
 * @throws {ExprError} When the arguments are not pairs plus one.
 */
export function when(...args) {
  if (args.length < 3 || args.length % 2 === 0) {
    throw new ExprError('when takes condition, value pairs, then the value when none holds')
  }
  for (let i = 0; i < args.length - 1; i += 2) {
    if (args[i]) return args[i + 1]
  }
  return args[args.length - 1]
}

/** Python's round(): halves go to the even neighbor; `n`, when given, is the number of decimals. */
function pyRound(x, n) {
  if (n === undefined) {
    const floor = Math.floor(x)
    const fraction = x - floor
    if (fraction < 0.5) return floor
    if (fraction > 0.5) return floor + 1
    return floor % 2 === 0 ? floor : floor + 1
  }
  const k = 10 ** n
  return pyRound(x * k) / k
}

/** The functions a formula may call: name -> [function, minimum arguments, maximum arguments]. */
export const FUNCTIONS = {
  sqrt: [Math.sqrt, 1, 1],
  sin: [Math.sin, 1, 1],
  cos: [Math.cos, 1, 1],
  tan: [Math.tan, 1, 1],
  asin: [Math.asin, 1, 1],
  acos: [Math.acos, 1, 1],
  atan: [Math.atan, 1, 1],
  atan2: [Math.atan2, 2, 2],
  radians: [rad, 1, 1],
  degrees: [deg, 1, 1],
  hypot: [Math.hypot, 1, Infinity],
  abs: [Math.abs, 1, 1],
  min: [Math.min, 1, Infinity],
  max: [Math.max, 1, Infinity],
  floor: [Math.floor, 1, 1],
  ceil: [Math.ceil, 1, 1],
  round: [pyRound, 1, 2],
  tiers: [tiers, 2, Infinity],
  when: [when, 3, Infinity],
}

/** Names a parameter may not take: the functions and the constants. */
export const RESERVED = new Set([...Object.keys(FUNCTIONS), ...Object.keys(CONSTANTS)])
/** The name of a point's coordinate in a formula: p12x, p12y. */
export const POINT_VAR = /^p(\d+)([xy])$/

const MAX_LENGTH = 400 // characters in one formula
const MAX_DEPTH = 40 // nesting levels, so a hostile formula cannot overflow the stack

/** Split a formula into number, name and operator tokens. */
function tokenize(text) {
  const tokens = []
  const re = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(\*\*|\/\/|<=|>=|==|[-+*/%(),<>]))/y
  let pos = 0
  while (pos < text.length) {
    if (/^\s*$/.test(text.slice(pos))) break
    re.lastIndex = pos
    const match = re.exec(text)
    if (!match) throw new ExprError(`Cannot read "${text}": unexpected "${text.slice(pos).trim()[0]}"`)
    pos = re.lastIndex
    if (match[1] !== undefined) tokens.push({ t: 'num', v: Number(match[1]) })
    else if (match[2] !== undefined) tokens.push({ t: 'name', v: match[2] })
    else tokens.push({ t: 'op', v: match[3] })
  }
  return tokens
}

// Binary precedence, higher binds tighter. ** is right-associative and binds tighter than a unary minus on its left.
const BIN = { '+': 1, '-': 1, '*': 2, '/': 2, '//': 2, '%': 2, '**': 4 }
const UNARY = 3
const CMP = ['<', '<=', '==', '>=', '>']

/** Parse tokens into a tree by precedence climbing, with comparisons below every arithmetic operator. */
function parseTokens(tokens, text) {
  let i = 0
  const peek = () => tokens[i]
  const nextIsOp = (op) => peek()?.t === 'op' && peek().v === op
  const fail = (msg) => {
    throw new ExprError(`Cannot read "${text}": ${msg}`)
  }

  function call(name, depth) {
    if (!(name in FUNCTIONS)) {
      throw new ExprError(`${name} is not a function here (use ${Object.keys(FUNCTIONS).sort().join(', ')})`)
    }
    i++
    const args = []
    if (!nextIsOp(')')) {
      for (;;) {
        args.push(comparison(depth + 1))
        if (!nextIsOp(',')) break
        i++
      }
    }
    if (!nextIsOp(')')) fail('a ) is missing')
    i++
    return { t: 'call', f: name, args }
  }

  function primary(depth) {
    if (depth > MAX_DEPTH) throw new ExprError('Expression is nested too deeply')
    const tok = tokens[i++]
    if (!tok) fail('it ends too early')
    if (tok.t === 'num') return { t: 'num', v: tok.v }
    if (tok.t === 'name') {
      if (nextIsOp('(')) return call(tok.v, depth)
      return { t: 'name', n: tok.v }
    }
    if (tok.t === 'op' && (tok.v === '-' || tok.v === '+')) {
      return { t: tok.v === '-' ? 'neg' : 'pos', a: expr(UNARY, depth + 1) }
    }
    if (tok.t === 'op' && tok.v === '(') {
      const inner = comparison(depth + 1)
      if (!nextIsOp(')')) fail('a ) is missing')
      i++
      return inner
    }
    return fail(`"${tok.v}" is not allowed here`)
  }

  function expr(minPrec, depth) {
    let left = primary(depth)
    for (;;) {
      const tok = peek()
      if (!tok || tok.t !== 'op' || !(tok.v in BIN)) break
      const prec = BIN[tok.v]
      if (prec < minPrec) break
      i++
      // Left-associative operators parse their right side one level tighter. ** is right-associative and allows a
      // unary minus on its right.
      const right = tok.v === '**' ? expr(UNARY, depth + 1) : expr(prec + 1, depth + 1)
      left = { t: 'bin', op: tok.v, l: left, r: right }
    }
    return left
  }

  // A chain of comparisons (4 <= x < 12), below every arithmetic operator.
  function comparison(depth) {
    const terms = [expr(0, depth)]
    const ops = []
    while (peek()?.t === 'op' && CMP.includes(peek().v)) {
      ops.push(tokens[i++].v)
      terms.push(expr(0, depth))
    }
    return ops.length ? { t: 'cmp', ops, terms } : terms[0]
  }

  const tree = comparison(0)
  if (i < tokens.length) fail(`unexpected "${tokens[i].v}"`)
  return tree
}

/** Add the names a tree uses, other than the constants, to the set `out`. */
function collectNames(node, out) {
  if (node.t === 'name') {
    if (!(node.n in CONSTANTS)) out.add(node.n)
  } else if (node.t === 'bin') {
    collectNames(node.l, out)
    collectNames(node.r, out)
  } else if (node.t === 'neg' || node.t === 'pos') {
    collectNames(node.a, out)
  } else if (node.t === 'call') {
    node.args.forEach((arg) => collectNames(arg, out))
  } else if (node.t === 'cmp') {
    node.terms.forEach((term) => collectNames(term, out))
  }
}

/** Compare two numbers with one of the CMP operators. */
function compare(op, a, b) {
  switch (op) {
    case '<':
      return a < b
    case '<=':
      return a <= b
    case '==':
      return a === b
    case '>=':
      return a >= b
    default:
      return a > b
  }
}

/** Apply a binary arithmetic operator, with Python's semantics for //, % and **. */
function binary(op, a, b) {
  switch (op) {
    case '+':
      return a + b
    case '-':
      return a - b
    case '*':
      return a * b
    case '/':
      if (b === 0) throw new ExprError('Division by zero')
      return a / b
    case '//':
      if (b === 0) throw new ExprError('Division by zero')
      return Math.floor(a / b)
    case '%':
      if (b === 0) throw new ExprError('Division by zero')
      // Python's % takes the sign of the divisor.
      return ((a % b) + b) % b
    default: {
      // Power. Zero to a negative power divides by zero, as in Python.
      if (a === 0 && b < 0) throw new ExprError('Division by zero')
      const power = a ** b
      if (Number.isNaN(power)) throw new ExprError('Result is not a real number')
      if (!Number.isFinite(power)) throw new ExprError('Number too large')
      return power
    }
  }
}

/** Evaluate a tree with the names bound in `env`. Throws ExprError. */
function ev(node, env) {
  switch (node.t) {
    case 'num':
      return node.v
    case 'name':
      if (node.n in CONSTANTS) return CONSTANTS[node.n]
      if (!(node.n in env)) throw new ExprError(`Unknown name "${node.n}"`)
      return env[node.n]
    case 'neg':
      return -ev(node.a, env)
    case 'pos':
      return ev(node.a, env)
    case 'cmp': {
      // 1 when every comparison of the chain holds, else 0.
      const values = node.terms.map((term) => ev(term, env))
      return node.ops.every((op, k) => compare(op, values[k], values[k + 1])) ? 1 : 0
    }
    case 'bin': {
      const a = ev(node.l, env)
      const b = ev(node.r, env)
      return binary(node.op, a, b)
    }
    default: {
      // a function call
      const [fn, lo, hi] = FUNCTIONS[node.f]
      if (node.args.length < lo || node.args.length > hi) throw new ExprError(`${node.f}: wrong number of arguments`)
      const result = fn(...node.args.map((arg) => ev(arg, env)))
      if (!Number.isFinite(result)) throw new ExprError(`${node.f}: not a finite number`)
      return result
    }
  }
}

/**
 * Parse and check a formula.
 *
 * A number, or a string holding one, is a formula too.
 *
 * @param {string | number} input The formula.
 * @returns {{ text: string, tree: object, names: Set<string>, evaluate: function(Object<string, number>): number }} The
 *   trimmed text, the syntax tree, the names it uses (constants excluded) and a function that evaluates it with given
 *   values for those names.
 * @throws {ExprError} When the input is not a readable formula.
 */
export function parse(input) {
  let text = input
  if (typeof text === 'boolean') throw new ExprError('A number or formula is needed')
  if (typeof text === 'number') {
    if (!Number.isFinite(text)) throw new ExprError('Not a finite number')
    text = String(text)
  }
  if (typeof text !== 'string' || !text.trim()) throw new ExprError('Empty expression')
  text = text.trim()
  if (text.length > MAX_LENGTH) throw new ExprError('Expression is too long')
  const tree = parseTokens(tokenize(text), text)
  const names = new Set()
  collectNames(tree, names)
  return {
    text,
    tree,
    names,
    evaluate(env) {
      const value = ev(tree, env)
      if (!Number.isFinite(value)) throw new ExprError('Number too large')
      return value
    },
  }
}

/**
 * Write a number as short text that reads back exactly, for putting a value into a formula field.
 *
 * @param {number} value The number.
 * @returns {string} An integer as is, else the number rounded to 12 significant digits.
 */
export function fmt(value) {
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value)
  return String(Number(value.toPrecision(12)))
}
