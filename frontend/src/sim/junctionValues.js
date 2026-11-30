// Junction values (Lj, Cj, Rj) as edited in the Model tab, and the calculators that derive them from the junction's
// size and critical current density.
//
// The boxes hold plain numbers in the column's unit, while the stored settings keep Ansys quantities such as "10nH".

/** Each junction column's unit, and the factor that converts a quantity in another unit to it. */
export const UNITS = {
  lj: { unit: 'nH', to: { ph: 1e-3, nh: 1, uh: 1e3, µh: 1e3, mh: 1e6, h: 1e9 } },
  cj: { unit: 'fF', to: { af: 1e-3, ff: 1, pf: 1e3, nf: 1e6, f: 1e15 } },
  // m and M differ only by case, so milli- and megaohm are matched as typed; "mohm" or "MOHM" is ambiguous.
  rj: { unit: 'kOhm', to: { ohm: 1e-3, kohm: 1 }, exact: { mOhm: 1e-6, MOhm: 1e3 } },
}

/**
 * A stored quantity as a plain number in its column's unit.
 *
 * @param {string|number} value A quantity such as "10nH" or "250 pH", or a bare number already in the column's unit.
 * @param {'lj'|'cj'|'rj'} key The column.
 * @returns {string} The number as text, or '' when the value or its unit is not understood.
 */
export function quantityIn(value, key) {
  const match = String(value ?? '').trim().match(/^(-?[\d.]+(?:e[-+]?\d+)?)\s*([a-zA-Zµ]*)$/i)
  if (!match) return ''
  const typed = match[2]
  const factor = typed ? (UNITS[key].exact?.[typed] ?? UNITS[key].to[typed.toLowerCase()]) : 1
  if (!factor) return ''
  return String(Number((Number(match[1]) * factor).toPrecision(12)))
}

/**
 * The settings rows (keys) of a junction point, with their A and B labels.
 *
 * An asymmetric SQUID has a row per junction; any other junction point has one row.
 *
 * @param {{kind: string, name: string}} p The junction point.
 * @returns {Array<[string, string]>} [key, label] pairs.
 */
export function rowKeysOf(p) {
  if (p.kind === 'squid_asym') return [[`jj/${p.name}/a`, 'A'], [`jj/${p.name}/b`, 'B']]
  return [[`jj/${p.name}`, '']]
}

// The calculators work in lengths of um, areas of um^2, currents of uA, Jc in uA/um^2, C in fF and L in nH.

/** The flux quantum h / 2e, in Wb. */
export const PHI0 = 2.067833848e-15
// Phi0 / 2 pi in nH uA, so Lj [nH] = 0.32911 / Ic [uA] (10 nH for Ic = 32.9 nA).
const LJ_NH_UA = (PHI0 / (2 * Math.PI)) * 1e15

const round4 = (v) => Number(v.toFixed(4))

/**
 * The Josephson inductance of a junction from its size and critical current density.
 *
 * Ic = Jc x area and Lj = Phi0 / (2 pi Ic).
 *
 * @param {object} input
 * @param {number|string} input.length Junction length, in um.
 * @param {number|string} input.width Junction width, in um.
 * @param {number|string} input.jc Critical current density, in uA/um^2.
 * @returns {object} { area (um^2), ic (uA), lj (nH) } or { error }.
 */
export function ljFromJc({ length, width, jc }) {
  const [l, w, j] = [length, width, jc].map(Number)
  if (![l, w, j].every((v) => Number.isFinite(v) && v > 0)) {
    return { error: 'Length, width and Jc must be positive numbers.' }
  }
  const ic = j * l * w
  return { area: l * w, ic, lj: round4(LJ_NH_UA / ic) }
}

/**
 * The capacitance of a junction from its size, with the capacitance per area linear in Jc through two measured points.
 *
 * @param {object} input
 * @param {number|string} input.length Junction length, in um.
 * @param {number|string} input.width Junction width, in um.
 * @param {number|string} input.jc Critical current density, in uA/um^2.
 * @param {number|string} input.p1jc Jc of the first measured point, in uA/um^2.
 * @param {number|string} input.p1c Capacitance per area at the first point, in fF/um^2.
 * @param {number|string} input.p2jc Jc of the second measured point, in uA/um^2.
 * @param {number|string} input.p2c Capacitance per area at the second point, in fF/um^2.
 * @returns {object} { area (um^2), perArea (fF/um^2), cj (fF) } or { error }.
 */
export function cjFromJc({ length, width, jc, p1jc, p1c, p2jc, p2c }) {
  const values = [length, width, jc, p1jc, p1c, p2jc, p2c].map(Number)
  if (!values.every(Number.isFinite)) return { error: 'Fill in every field with a number.' }
  const [l, w, j, j1, c1, j2, c2] = values
  if (l <= 0 || w <= 0) return { error: 'Length and width must be positive.' }
  if (j1 === j2) return { error: 'The two points need different Jc values.' }
  const perArea = c1 + ((c2 - c1) * (j - j1)) / (j2 - j1)
  if (perArea < 0) return { error: `That Jc gives a negative capacitance per area (${round4(perArea)} fF/µm²).` }
  return { area: l * w, perArea, cj: round4(perArea * l * w) }
}
