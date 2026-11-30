// Sizes by category in the Component Builder.
//
// A parameter can follow another parameter by category: from this length on, use that value. It is written as the
// formula tiers(by, otherwise, from1, value1, from2, value2, ...), which sketch/expr.js evaluates. The Parameters tab
// edits it as a table; the functions here read the table from the formula and write it back.

const NUMBER = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/
const CALL = /^\s*tiers\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,(.*)\)\s*$/s

const byThreshold = (a, b) => a.from - b.from

/**
 * Read the categories of a formula.
 *
 * Only a tiers() call of a parameter with plain numbers is a table. Any other formula (a number, an equation, a tiers()
 * with formulas inside) is edited as text.
 *
 * @param {string} text The formula.
 * @returns {{ by: string, otherwise: number, rows: { from: number, value: number }[] } | null} The driving parameter, the
 *   value below every threshold and the rows from the lowest threshold up; null for any other formula.
 */
export function readTiers(text) {
  const match = CALL.exec(String(text ?? ''))
  if (!match) return null
  const args = match[2].split(',')
  if (args.length < 1 || args.length % 2 !== 1) return null
  if (!args.every((arg) => NUMBER.test(arg))) return null
  const [otherwise, ...steps] = args.map(Number)
  const rows = []
  for (let i = 0; i < steps.length; i += 2) rows.push({ from: steps[i], value: steps[i + 1] })
  return { by: match[1], otherwise, rows: rows.sort(byThreshold) }
}

/**
 * Write categories back as a formula, thresholds from the lowest up.
 *
 * @param {{ by: string, otherwise: number, rows: { from: number, value: number }[] }} t The categories.
 * @returns {string} The tiers() formula.
 */
export function writeTiers(t) {
  const rows = [...t.rows].sort(byThreshold)
  const args = [t.by, t.otherwise, ...rows.flatMap((row) => [row.from, row.value])]
  return `tiers(${args.join(', ')})`
}

/**
 * Find the category a value of the driving parameter falls in.
 *
 * @param {{ rows: { from: number, value: number }[] }} t The categories.
 * @param {number} x The driving parameter's value.
 * @returns {{ from: number, value: number } | null} The row with the highest threshold `x` reaches, or null when `x` is
 *   below them all.
 */
export function categoryOf(t, x) {
  let reached = null
  for (const row of [...t.rows].sort(byThreshold)) {
    if (x >= row.from) reached = row
  }
  return reached
}
