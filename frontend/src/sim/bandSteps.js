// The ground band of a fine-mesh rule as a gradient of concentric divisions.
//
// Each division is `width_um` wide. The first lies next to the gap and each next one starts where the one before
// ends. Every division has its own mesh length, small near the structure and large towards the plane.
//
// The backend (services/mesh_rules.py) is the authority. These helpers let the panel show the result of an edit
// before the answer comes back, and read rules that have a single band (band_um).

// The most divisions a band can have (mesh_rules.MAX_BAND_STEPS).
export const MAX_DIVISIONS = 20
// The smallest automatic mesh length, in um.
const MIN_LEN_UM = 0.5
// Band width of a rule with a single band and no width of its own, in um.
const DEFAULT_BAND_UM = 10
const round3 = (v) => Math.round(v * 1000) / 1000

/**
 * A count of divisions, rounded and clamped to 1 to MAX_DIVISIONS.
 *
 * @param {number} n The requested count.
 * @returns {number}
 */
export const clampDivisions = (n) => Math.max(1, Math.min(MAX_DIVISIONS, Math.round(n)))

/**
 * The automatic mesh length of a division: half the distance from the gap to its far edge, at least 0.5 um.
 *
 * @param {number} farEdgeUm Distance from the gap to the division's far edge, in um.
 * @returns {number} Mesh length in um, rounded to 1 nm.
 */
export const autoMesh = (farEdgeUm) => round3(Math.max(MIN_LEN_UM, farEdgeUm / 2))

/**
 * The divisions with `from_um`, `to_um` and the automatic mesh length of every division not given its own.
 *
 * @param {object[]} steps Divisions ({ width_um, mesh_um, mesh_edited }), next to the gap first.
 * @returns {object[]} The divisions with their ranges in um.
 */
export function withRanges(steps) {
  let far = 0
  return steps.map((step) => {
    const start = far
    far += Number(step.width_um) || 0
    const ownMesh = step.mesh_edited && step.mesh_um != null
    return {
      ...step,
      from_um: round3(start),
      to_um: round3(far),
      mesh_um: ownMesh ? step.mesh_um : autoMesh(far),
      mesh_edited: !!ownMesh,
    }
  })
}

// The profiles an automatic band's mesh length can grow by, from the gap outward.
export const BAND_PROFILES = [
  { value: 'linear', label: 'Linear' },
  { value: 'quadratic', label: 'Quadratic' },
]
// Mesh elements across each strip of an automatic band.
export const DEFAULT_ELEMENTS = 2

/**
 * The divisions of an automatic band, as the backend makes them (mesh_rules.auto_band_steps).
 *
 * The band has `divisions` strips, meshed from `min_um` next to the gap to `max_um` at the outermost strip, growing
 * linearly or quadratically. Each strip is `elements` of its mesh lengths wide. With the default two elements, linear
 * mesh lengths of 1, 2, 3 and 4 um give strips 2, 4, 6 and 8 um wide.
 *
 * @param {object} auto The rule's band_auto: { profile, min_um, max_um, divisions, elements }.
 * @returns {object[]} The divisions, with their ranges and mesh lengths in um.
 */
export function autoSteps(auto) {
  const count = clampDivisions(Number(auto.divisions) || 1)
  const elements = Number(auto.elements) || DEFAULT_ELEMENTS
  const lo = Number(auto.min_um) || 0
  const hi = Number(auto.max_um) || 0
  let far = 0
  return Array.from({ length: count }, (_, k) => {
    const t = count > 1 ? k / (count - 1) : 0
    const growth = auto.profile === 'quadratic' ? t * t : t
    const mesh = lo + (hi - lo) * growth
    const start = far
    far += elements * mesh
    return { width_um: round3(elements * mesh), mesh_um: round3(mesh), mesh_edited: true, from_um: round3(start), to_um: round3(far) }
  })
}

/**
 * The automatic band to start from when a band is switched to automatic.
 *
 * It keeps the band's finest and coarsest mesh and as many divisions as it has, with two elements across each and a
 * linear profile. A band of one strip, or one that does not grow, takes its mesh as the coarsest and a mesh four
 * times finer next to the gap.
 *
 * @param {object[]} steps The band's divisions.
 * @param {number} [atLeast] The fewest divisions: 4 for the ground band, 2 inside the metal, which has less room.
 * @returns {object} A band_auto setting.
 */
export function autoFrom(steps, atLeast = 4) {
  const width = totalWidth(steps)
  const first = steps[0].mesh_um ?? autoMesh(steps[0].to_um ?? width)
  const last = steps[steps.length - 1].mesh_um ?? autoMesh(width)
  let lo = first
  let hi = last
  if (!(last > first)) {
    lo = round3(Math.max(MIN_LEN_UM, first / 4))
    hi = first
  }
  return { profile: 'linear', min_um: lo, max_um: hi, divisions: Math.max(atLeast, steps.length), elements: DEFAULT_ELEMENTS }
}

/**
 * The divisions of a rule's band inside the metal: strips along the metal's edge, inward.
 *
 * @param {object} rule The fine-mesh rule.
 * @returns {object[]} Its automatic gradient's divisions or those set by hand. The backend gives a new band one strip.
 */
export function metalStepsOf(rule) {
  if (rule.metal_band_auto) return autoSteps(rule.metal_band_auto)
  return rule.metal_band_steps?.length ? rule.metal_band_steps : []
}

/** Whether (x, y) lies inside encoded polygons ([[ring, hole, ...], ...]), by the even-odd rule over every ring. */
function inside(polygons, [x, y]) {
  let crossings = 0
  for (const polygon of polygons || []) {
    for (const ring of polygon) {
      // Each edge from vertex j to vertex i, starting with the closing edge from the last vertex to the first.
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i]
        const [xj, yj] = ring[j]
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) crossings++
      }
    }
  }
  return crossings % 2 === 1
}

/**
 * The band-inside-the-metal setting of a cut region (a pieces_preview entry).
 *
 * It is the rule's region_bands entry whose point lies in the region, found as the backend finds it.
 *
 * @param {object} rule The fine-mesh rule.
 * @param {object} region The region ({ at, polygons }).
 * @returns {{entry: object, index: number}|null} The entry and its index, or null when the region follows the rule.
 */
export function regionBandOf(rule, region) {
  const list = rule.region_bands ?? []
  const i = list.findIndex((e) => (e.at[0] === region.at[0] && e.at[1] === region.at[1]) || inside(region.polygons, e.at))
  return i < 0 ? null : { entry: list[i], index: i }
}

/**
 * A rule's divisions: those of its automatic band, its band_steps or, for a rule with only band_um, its one band.
 *
 * @param {object} rule The fine-mesh rule.
 * @returns {object[]}
 */
export function stepsOf(rule) {
  if (rule.band_auto) return autoSteps(rule.band_auto)
  if (rule.band_steps?.length) return rule.band_steps
  const width = rule.band_um ?? DEFAULT_BAND_UM
  return withRanges([{ width_um: width, mesh_um: rule.band_mesh_um, mesh_edited: !!rule.band_mesh_edited }])
}

/**
 * The band with `n` divisions: the first ones stay, and new ones are as wide as the last, with automatic lengths.
 *
 * @param {object[]} steps The band's divisions.
 * @param {number} n The new count, clamped to 1 to MAX_DIVISIONS.
 * @returns {object[]}
 */
export function resize(steps, n) {
  const count = clampDivisions(n)
  const kept = steps.slice(0, count)
  const last = steps[steps.length - 1]
  while (kept.length < count) kept.push({ width_um: last.width_um, mesh_um: null, mesh_edited: false })
  return withRanges(kept.map((step, k) => (k < steps.length ? step : { ...step, mesh_edited: false })))
}

/**
 * The band's total width.
 *
 * @param {object[]} steps The band's divisions.
 * @returns {number} Width in um, rounded to 1 nm.
 */
export const totalWidth = (steps) => round3(steps.reduce((sum, step) => sum + (Number(step.width_um) || 0), 0))
