// Energies of the scqubits engine's parts, as the properties panel shows them.
//
// A part's energy is in GHz, or a physical value with a suffix that scqubits' circuit grammar converts
// (services/schematic/scq/values.py): 10fF for a capacitance behind an EC, 2nH behind an EL, 30nA behind an EJ. This
// mirrors that conversion, with the same formulas as scqubits' convert_value_to_GHz, so the panel can show the energy
// a typed value stands for.

// Planck constant (J s).
const H = 6.62607015e-34
// Elementary charge (C).
const E = 1.602176634e-19
// Superconducting flux quantum h / 2e (Wb).
const PHI0 = H / (2 * E)
const PREFIX = { T: 1e12, G: 1e9, M: 1e6, k: 1e3, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 }
// The units each energy kind accepts.
const UNITS = { EC: ['Hz', 'J', 'eV', 'F'], EL: ['Hz', 'J', 'eV', 'H'], EJ: ['Hz', 'J', 'eV', 'A'] }
const NUMBER = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([A-Za-z]*)\s*$/

// A value in SI units of `unit` as an energy in GHz.
function ghzOf(value, unit) {
  if (unit === 'Hz') return value * 1e-9
  if (unit === 'J') return (value / H) * 1e-9
  if (unit === 'eV') return ((value * E) / H) * 1e-9
  // EC = e^2 / 2C.
  if (unit === 'F') return (E ** 2 / (2 * value * H)) * 1e-9
  // EL = Phi0^2 / (4 pi^2 L).
  if (unit === 'H') return (PHI0 ** 2 / (value * H * (2 * Math.PI) ** 2)) * 1e-9
  // EJ = Phi0 Ic / 2 pi.
  return ((value * PHI0) / (2 * Math.PI * H)) * 1e-9
}

/**
 * A typed value as an energy in GHz.
 *
 * @param {string|number} text The typed value. A bare number is already GHz.
 * @param {'EC'|'EL'|'EJ'} quant The energy kind, which decides the accepted units.
 * @returns {{ghz: number, typed: boolean}|null} The energy, and whether a unit suffix was used. Null when it cannot be
 *   read.
 */
export function toGhz(text, quant) {
  const match = NUMBER.exec(String(text ?? ''))
  if (!match) return null
  const value = Number(match[1])
  let suffix = match[2]
  if (!suffix) return { ghz: value, typed: false }
  const allowed = UNITS[quant] || []
  let prefix = 1
  if (!allowed.includes(suffix) && suffix.length > 1 && suffix[0] in PREFIX && allowed.includes(suffix.slice(1))) {
    prefix = PREFIX[suffix[0]]
    suffix = suffix.slice(1)
  }
  if (!allowed.includes(suffix)) return null
  const ghz = ghzOf(value * prefix, suffix)
  return Number.isFinite(ghz) ? { ghz, typed: true } : null
}

/**
 * Read-outs for the properties panel: the GHz energy of each part parameter typed with a physical suffix.
 *
 * @param {object} def The part's catalog definition.
 * @param {object} comp The part.
 * @returns {{label: string, value: number, unit: string}[]} The read-outs.
 */
export function energyReadouts(def, comp) {
  const readouts = []
  for (const spec of def?.params ?? []) {
    if (!spec.quant) continue
    const energy = toGhz(comp.params[spec.key], spec.quant)
    if (energy?.typed) readouts.push({ label: `${spec.label} in GHz`, value: energy.ghz, unit: 'GHz' })
  }
  return readouts
}
