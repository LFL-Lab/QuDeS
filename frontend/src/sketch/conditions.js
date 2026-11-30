// Sizes by condition in the Component Builder.
//
// Parameters can follow another parameter by conditions on its value, for example 55 when 4 <= span_um <= 12, 85 when
// 12 < span_um <= 24 and 25 otherwise. Each follower holds the formula when(4 <= span_um <= 12, 55, 12 < span_um <= 24,
// 85, 25), which sketch/expr.js evaluates. The Parameters tab edits all the parameters that follow one parameter as one
// table, with a row per condition and a column per parameter. The functions here read that table from the formulas and
// write it back. A tiers() formula (from this length on, that value) reads as conditions too.

import { readTiers } from './tiers.js'

const NUMBER = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/
const CALL = /^\s*when\s*\((.*)\)\s*$/s
const NUM = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?`
const OP = '<=|>=|==|<|>'
/** The comparisons, as written in a formula and as shown. */
export const OPS = [['<', '<'], ['<=', '≤'], ['==', '='], ['>=', '≥'], ['>', '>']]
// The same comparison with its two sides swapped: 5 <= x is x >= 5.
const FLIP = { '<': '>', '<=': '>=', '==': '==', '>=': '<=', '>': '<' }
const LOWER = ['>', '>=']
const UPPER = ['<', '<=']
// Finds the parameter a when() or tiers() formula follows: the first name inside when( (after an optional
// "number op") or the first argument of tiers(.
const LEADER = /^\s*(?:when\s*\(\s*(?:[-+.\d eE]*(?:<=|>=|==|<|>)\s*)?([A-Za-z_][A-Za-z0-9_]*)|tiers\s*\(\s*([A-Za-z_][A-Za-z0-9_]*))/

/** Split the arguments of a call at the commas outside parentheses. */
function args(text) {
  const parts = []
  let depth = 0
  let current = ''
  for (const ch of text) {
    if (ch === '(') depth += 1
    if (ch === ')') depth -= 1
    if (ch === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current.trim())
  return parts
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const activeClauses = (clauses) => clauses.filter((clause) => clause && clause.op)
const lowerLimit = (clauses) => clauses.find((clause) => LOWER.includes(clause.op))
const upperLimit = (clauses) => clauses.find((clause) => UPPER.includes(clause.op))

/**
 * Read a condition on one parameter as clauses on it.
 *
 * @param {string} text The condition as written: `4 <= by <= 12`, `by > 24` or `40 == by`.
 * @param {string} by The parameter's name.
 * @returns {{ op: string, value: number }[] | null} Clauses that each read `by op value`; null when the text is none of
 *   those forms.
 */
export function readCondition(text, by) {
  const name = escapeRegExp(by)
  const condition = text.trim()
  let match = new RegExp(`^(${NUM})\\s*(${OP})\\s*${name}\\s*(${OP})\\s*(${NUM})$`).exec(condition)
  if (match) return [{ op: FLIP[match[2]], value: Number(match[1]) }, { op: match[3], value: Number(match[4]) }]
  match = new RegExp(`^${name}\\s*(${OP})\\s*(${NUM})$`).exec(condition)
  if (match) return [{ op: match[1], value: Number(match[2]) }]
  match = new RegExp(`^(${NUM})\\s*(${OP})\\s*${name}$`).exec(condition)
  if (match) return [{ op: FLIP[match[2]], value: Number(match[1]) }]
  return null
}

/**
 * Write clauses on one parameter as the condition of a formula.
 *
 * One clause is written `by op value`. Two clauses must be a lower and an upper limit, written as a chain
 * (`4 <= by < 12`).
 *
 * @param {{ op: string, value: number }[]} clauses The clauses; entries without an op are ignored.
 * @param {string} by The parameter's name.
 * @returns {{ text: string } | { error: string }} The condition, or why it cannot be written.
 */
export function writeCondition(clauses, by) {
  const active = activeClauses(clauses)
  if (!active.length) return { error: 'A condition needs a comparison' }
  if (active.some((clause) => typeof clause.value !== 'number' || !Number.isFinite(clause.value))) {
    return { error: 'Every limit is a number' }
  }
  if (active.length === 1) return { text: `${by} ${active[0].op} ${active[0].value}` }
  if (active.length > 2) return { error: 'A condition has at most two limits' }
  const lower = lowerLimit(active)
  const upper = upperLimit(active)
  if (!lower || !upper) return { error: 'Two limits are a lower one (> or ≥) and an upper one (< or ≤)' }
  const touchingButOpen = lower.value === upper.value && (lower.op === '>' || upper.op === '<')
  if (lower.value > upper.value || touchingButOpen) return { error: `No value is ${shownCondition(active, by)}` }
  return { text: `${lower.value} ${FLIP[lower.op]} ${by} ${upper.op} ${upper.value}` }
}

/**
 * Show a condition with math symbols: 4 ≤ span_um ≤ 12, span_um > 24, span_um = 40.
 *
 * @param {{ op: string, value: number }[]} clauses The clauses; entries without an op are ignored.
 * @param {string} by The parameter's name.
 * @returns {string} The condition as shown.
 */
export function shownCondition(clauses, by) {
  const symbol = Object.fromEntries(OPS)
  const active = activeClauses(clauses)
  if (active.length === 2) {
    const lower = lowerLimit(active)
    const upper = upperLimit(active)
    if (lower && upper) return `${lower.value} ${symbol[FLIP[lower.op]]} ${by} ${symbol[upper.op]} ${upper.value}`
  }
  return active.map((clause) => `${by} ${symbol[clause.op]} ${clause.value}`).join(' and ')
}

/**
 * Check whether a value meets every clause.
 *
 * @param {{ op: string, value: number }[]} clauses The clauses.
 * @param {number} x The value.
 * @returns {boolean} True when every clause holds.
 */
export function holds(clauses, x) {
  const test = {
    '<': (v) => x < v,
    '<=': (v) => x <= v,
    '==': (v) => x === v,
    '>=': (v) => x >= v,
    '>': (v) => x > v,
  }
  return clauses.every((clause) => test[clause.op](clause.value))
}

/** A tiers() table as conditions: each threshold holds up to the next one. */
function tiersAsFollower(tiers) {
  const rows = tiers.rows.map((row, i) => {
    const next = tiers.rows[i + 1]
    const clauses = [{ op: '>=', value: row.from }]
    if (next) clauses.push({ op: '<', value: next.from })
    return { clauses, value: row.value }
  })
  return { rows, otherwise: tiers.otherwise }
}

/**
 * Read a parameter's formula as conditions on another parameter.
 *
 * The formula is either when(...) with plain numbers and conditions on `by` alone, or tiers(by, ...).
 *
 * @param {string} text The follower's formula.
 * @param {string} by The parameter it follows.
 * @returns {{ rows: { clauses: object[], value: number }[], otherwise: number } | null} The conditions with their values
 *   and the value when none holds; null for any other formula.
 */
export function readFollower(text, by) {
  const tiers = readTiers(text)
  if (tiers) return tiers.by === by ? tiersAsFollower(tiers) : null
  const match = CALL.exec(String(text ?? ''))
  if (!match) return null
  const parts = args(match[1])
  if (parts.length < 3 || parts.length % 2 === 0) return null
  const rows = []
  for (let i = 0; i < parts.length - 1; i += 2) {
    const clauses = readCondition(parts[i], by)
    if (!clauses || !NUMBER.test(parts[i + 1])) return null
    rows.push({ clauses, value: Number(parts[i + 1]) })
  }
  const last = parts[parts.length - 1]
  if (!NUMBER.test(last)) return null
  return { rows, otherwise: Number(last) }
}

const keyOf = (clauses, by) => shownCondition(clauses, by)

/**
 * Read the parameters that follow one parameter by condition as one table.
 *
 * The rows come in the order the first follower has them, then the conditions only later followers have. A row a
 * follower has no value in stays empty for it.
 *
 * @param {{ name: string, value: string | number }[]} params The component's parameters.
 * @param {string} by The parameter they follow.
 * @returns {{ followers: string[], rows: { clauses: object[], values: Object<string, number> }[],
 *   otherwise: Object<string, number> }} The table.
 */
export function readTable(params, by) {
  const followers = []
  const rows = []
  const otherwise = {}
  for (const param of params) {
    if (param.name === by || typeof param.value !== 'string') continue
    const follower = readFollower(param.value, by)
    if (!follower) continue
    followers.push(param.name)
    otherwise[param.name] = follower.otherwise
    for (const followerRow of follower.rows) {
      const key = keyOf(followerRow.clauses, by)
      let row = rows.find((existing) => keyOf(existing.clauses, by) === key)
      if (!row) {
        row = { clauses: followerRow.clauses, values: {} }
        rows.push(row)
      }
      row.values[param.name] = followerRow.value
    }
  }
  return { followers, rows, otherwise }
}

/**
 * Write one follower's formula from a table.
 *
 * @param {{ rows: object[], otherwise: Object<string, number> }} table The table from readTable.
 * @param {string} by The parameter followed.
 * @param {string} name The follower.
 * @returns {{ text: string } | { error: string }} when(condition, value, ..., otherwise) over the rows the follower has a
 *   value in, or its otherwise value alone when it has none; or why it cannot be written.
 */
export function writeFollower(table, by, name) {
  const parts = []
  for (const row of table.rows) {
    const value = row.values[name]
    if (value === undefined || value === null) continue
    const condition = writeCondition(row.clauses, by)
    if (condition.error) return condition
    parts.push(condition.text, String(value))
  }
  const otherwise = table.otherwise[name]
  if (typeof otherwise !== 'number' || !Number.isFinite(otherwise)) {
    return { error: `${name} needs a value when no condition holds` }
  }
  if (!parts.length) return { text: String(otherwise) }
  return { text: `when(${[...parts, String(otherwise)].join(', ')})` }
}

/**
 * Find the row of a table in force for a value: the first whose condition it meets.
 *
 * @param {{ rows: { clauses: object[] }[] }} table The table.
 * @param {number} x The value of the parameter followed.
 * @returns {number} The row's index, or -1 when none holds and the otherwise values apply.
 */
export function rowNow(table, x) {
  if (typeof x !== 'number') return -1
  return table.rows.findIndex((row) => row.clauses.length && holds(row.clauses, x))
}

/**
 * Find the parameter another parameter follows by condition.
 *
 * @param {{ name: string, value: string | number }[]} params The component's parameters.
 * @param {string} name The parameter to look at.
 * @returns {string | null} The parameter its when() or tiers() formula follows, or null.
 */
export function leaderOf(params, name) {
  const param = params.find((candidate) => candidate.name === name)
  if (!param || typeof param.value !== 'string') return null
  const match = LEADER.exec(param.value)
  const by = match?.[1] ?? match?.[2]
  if (!by) return null
  if (!params.some((candidate) => candidate.name === by)) return null
  return readFollower(param.value, by) ? by : null
}
