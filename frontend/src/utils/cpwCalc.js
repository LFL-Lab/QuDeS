// Coplanar waveguide on a dielectric substrate, by conformal mapping.
//
// Gives the effective permittivity, the impedance, and the length a resonator needs for a given frequency. Lengths
// are in um unless a name says otherwise.

// Speed of light in vacuum (m/s).
const C0 = 299792458

// Iteration cap for the arithmetic-geometric mean; it converges quadratically, so this is never reached in practice.
const AGM_MAX_ITERATIONS = 40

// Impedance prefactor 30 pi (ohm) of the conformal-mapping CPW formula Z0 = 30 pi / sqrt(eps_eff) * K'(k) / K(k).
const CPW_IMPEDANCE_PREFACTOR = 30 * Math.PI

/**
 * The complete elliptic integral of the first kind, by the arithmetic-geometric mean.
 *
 * @param {number} k The modulus.
 * @returns {number} K(k).
 */
export function ellipK(k) {
  let a = 1
  let b = Math.sqrt(1 - k * k)
  for (let i = 0; i < AGM_MAX_ITERATIONS && Math.abs(a - b) > 1e-15; i++) [a, b] = [(a + b) / 2, Math.sqrt(a * b)]
  return Math.PI / (2 * a)
}

// K(k) / K'(k), where K'(k) = K(sqrt(1 - k^2)).
const ratio = (k) => ellipK(k) / ellipK(Math.sqrt(1 - k * k))

/**
 * The line made by a center trace with a gap on each side, on a dielectric substrate.
 *
 * @param {object} line
 * @param {number} line.width Center trace width (um).
 * @param {number} line.gap Gap on each side (um).
 * @param {number} line.epsR Substrate relative permittivity.
 * @param {number|null} [line.thickness=null] Substrate thickness (um). Left out, the substrate is infinitely thick and
 *   epsEff = (1 + epsR) / 2.
 * @returns {{epsEff: number, z0: number, vph: number, filling: number}} Effective permittivity, impedance (ohm), phase
 *   velocity (m/s) and filling factor, the share of the electric energy in the substrate.
 */
export function cpwLine({ width, gap, epsR, thickness = null }) {
  const k = width / (width + 2 * gap)
  let fillingRatio = 1
  if (thickness > 0) {
    const kFinite = Math.sinh((Math.PI * width) / (4 * thickness)) / Math.sinh((Math.PI * (width + 2 * gap)) / (4 * thickness))
    fillingRatio = ratio(kFinite) / ratio(k)
  }
  const epsEff = 1 + ((epsR - 1) / 2) * fillingRatio
  return {
    epsEff,
    z0: (CPW_IMPEDANCE_PREFACTOR / Math.sqrt(epsEff)) / ratio(k),
    vph: C0 / Math.sqrt(epsEff),
    filling: epsR > 1 ? (epsEff - 1) / (epsR - 1) : 0,
  }
}

/**
 * The length of a resonator of this line that resonates at a given frequency.
 *
 * @param {object} resonator
 * @param {number} resonator.freqGHz Resonance frequency (GHz).
 * @param {number} resonator.width Center trace width (um).
 * @param {number} resonator.gap Gap on each side (um).
 * @param {number} [resonator.epsR=11.45] Substrate relative permittivity.
 * @param {number} [resonator.tanDelta=1e-7] Substrate loss tangent.
 * @param {string} [resonator.mode='quarter'] 'quarter' for a quarter wave (one end open, one shorted), 'half' for half
 *   a wave (both ends open).
 * @param {number|null} [resonator.thickness=null] Substrate thickness (um), infinite when left out.
 * @returns {object|null} The `cpwLine` data plus `lengthMm`, `wavelengthMm` and `qDielectric`, the quality factor the
 *   dielectric loss alone allows. Null when an input is not usable.
 */
export function resonatorLength({ freqGHz, width, gap, epsR = 11.45, tanDelta = 1e-7, mode = 'quarter', thickness = null }) {
  if (![freqGHz, width, gap, epsR].every((v) => Number.isFinite(v) && v > 0) || epsR < 1) return null
  const line = cpwLine({ width, gap, epsR, thickness })
  const wavelengthM = line.vph / (freqGHz * 1e9)
  const waveFraction = mode === 'half' ? 0.5 : 0.25
  const lengthMm = (wavelengthM * waveFraction) * 1e3
  let qDielectric = null
  if (tanDelta > 0 && line.filling > 0) qDielectric = 1 / (line.filling * tanDelta)
  return {
    ...line,
    lengthMm,
    wavelengthMm: wavelengthM * 1e3,
    qDielectric,
  }
}
