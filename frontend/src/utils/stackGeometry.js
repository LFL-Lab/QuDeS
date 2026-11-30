// What the 3D view of a chip stack draws, worked out from the build result.
//
// There is no three.js here, so this can be tested without WebGL. All lengths are in mm, z up, in the frame the chips
// share. The patterned face of a chip is a thin film at `face`. For a flipped chip it is the lower face and the film
// hangs below it.
import { BRIDGE_COLORS, CHIP_COLORS, toShared } from './stackDoc.js'

// Thicknesses the view draws films with. They are drawing sizes only, not any process's values, and the view
// stretches z anyway.
// Base metal thickness (mm).
const FILM = 0.0002
// Thickness (mm) of the underbump metal (UBM) square on top of the base metal.
const UBM = 0.0001
// Height (mm) of an airbridge's top over the middle of its span, above the top of the base metal.
export const BRIDGE_TOP = 0.002
// Thickness (mm) of the airbridge's own metal.
export const BRIDGE_FILM = 0.0005

// mm per unit of a Qiskit Metal length option.
const UNIT_MM = { nm: 1e-6, um: 1e-3, mm: 1, m: 1e3 }

const isAirbridge = (name) => /air.?bridge/i.test(String(name ?? ''))

// A length option as Qiskit Metal writes it ('20um', '0.02mm', '0.02'), in mm. A bare number is mm. Null when unreadable.
function lengthMm(v) {
  const match = /^\s*(-?[\d.eE+-]+)\s*(nm|um|mm|m)?\s*$/.exec(String(v ?? ''))
  if (!match || !Number.isFinite(Number(match[1]))) return null
  return Number(match[1]) * UNIT_MM[match[2] ?? 'mm']
}

// A ring clipped to the half-plane s * x >= edge (Sutherland-Hodgman), or null when less than a triangle is left.
function clipRing(ring, edge, s) {
  const inside = (p) => s * p[0] >= s * edge - 1e-12
  const clipped = []
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % ring.length]
    if (inside(a)) clipped.push(a)
    if (inside(a) !== inside(b)) {
      const t = (edge - a[0]) / (b[0] - a[0])
      clipped.push([edge, a[1] + (b[1] - a[1]) * t])
    }
  }
  return clipped.length >= 3 ? clipped : null
}

// The y values where the outer rings of some polygons cross x = 0.
function crossingsOfMiddle(polygons) {
  return polygons.flatMap((poly) =>
    poly[0].flatMap((a, i, ring) => {
      const b = ring[(i + 1) % ring.length]
      if ((a[0] <= 0) === (b[0] <= 0)) return []
      return [a[1] + ((b[1] - a[1]) * (0 - a[0])) / (b[0] - a[0])]
    }),
  )
}

/**
 * An airbridge component of the build as the 3D view models it.
 *
 * The model is in the airbridge's own frame, with x along the span and the middle at 0, placed at { x, y, angle } on
 * its chip. Its bridge layer is the layer that crosses the middle. Its other layers (the landing pads) are base metal,
 * drawn with the chip's.
 *
 * @param {object} comp Its entry in design.components.
 * @param {object[]} shapes Its drawn shapes.
 * @returns {object|null} { id, layer, x, y, angle, span, width, feet }: `span` is the free length between its feet
 *   (crossover_length, or the pads' inner edges), `width` the bridge's width at the middle, and `feet` the bridge
 *   layer's polygons beyond the span, lying on the base metal. Null when no bridge crosses its middle.
 */
export function airbridgeModel(comp, shapes) {
  const options = comp.options ?? {}
  const x = lengthMm(options.pos_x) ?? 0
  const y = lengthMm(options.pos_y) ?? 0
  const angle = Number(options.orientation) || 0
  const r = (-angle * Math.PI) / 180
  const local = ([px, py]) => [(px - x) * Math.cos(r) - (py - y) * Math.sin(r), (px - x) * Math.sin(r) + (py - y) * Math.cos(r)]
  const byLayer = new Map()
  for (const shape of shapes) {
    const polygons = shape.polygons.map((poly) => poly.map((ring) => ring.map(local)))
    byLayer.set(shape.layer, [...(byLayer.get(shape.layer) ?? []), ...polygons])
  }

  // The bridge is the layer that crosses the middle, and its width is where its outlines cross x = 0.
  let bridge = null
  for (const [layer, polys] of byLayer) {
    const ys = crossingsOfMiddle(polys)
    if (ys.length >= 2 && ys.some((v) => v <= 1e-9) && ys.some((v) => v >= -1e-9)) {
      const width = Math.max(...ys) - Math.min(...ys)
      if (!bridge || width > bridge.width) bridge = { layer, polys, width }
    }
  }
  if (!bridge) return null

  const padDistances = [...byLayer]
    .filter(([layer]) => layer !== bridge.layer)
    .flatMap(([, polys]) => polys)
    .flatMap((poly) => poly[0].map((q) => Math.abs(q[0])))
  const span = lengthMm(options.crossover_length) ?? (padDistances.length ? 2 * Math.min(...padDistances) : null)
  if (!(span > 0)) return null
  const feet = bridge.polys.flatMap((poly) =>
    [-1, 1]
      .map((side) => clipRing(poly[0], (side * span) / 2, side))
      .filter(Boolean)
      .map((ring) => [ring]),
  )
  return { id: comp.name, layer: bridge.layer, x, y, angle, span, width: bridge.width, feet }
}

/**
 * An airbridge's span seen from its side.
 *
 * Its underside rises as a sine arch from the base metal at each foot to BRIDGE_TOP - BRIDGE_FILM over the middle, and
 * its top is BRIDGE_FILM above that.
 *
 * @param {number} span The span (mm).
 * @param {object} [options]
 * @param {number} [options.top=BRIDGE_TOP] Height of the top over the middle (mm).
 * @param {number} [options.film=BRIDGE_FILM] The bridge's metal thickness (mm).
 * @param {number} [options.n=24] Segments along the arch.
 * @returns {number[][]} A closed outline [[x, z]] (mm), z from the base metal's top.
 */
export function archOutline(span, { top = BRIDGE_TOP, film = BRIDGE_FILM, n = 24 } = {}) {
  const lift = (t) => (top - film) * Math.sin(Math.PI * t)
  const under = Array.from({ length: n + 1 }, (_, k) => [-span / 2 + (span * k) / n, lift(k / n)])
  return [...under, ...[...under].reverse().map(([px, z]) => [px, z + film])]
}

/**
 * The scene of a chip stack.
 *
 * `metal` and `ground` are polygon lists ([polygon][ring][point]) in the chip's own frame; the scene mirrors a flipped
 * chip.
 *
 * Notes
 * -----
 * The build's heights put each gap between the substrates, while the Design tab's gap is the vacuum between the two
 * chips' metal, as Simulate builds it. So every chip goes up by the base metal facing each gap below it. Bottom to top
 * that gives: substrate, metal, UBM, bump, UBM, metal, substrate.
 *
 * A bump runs from the UBM on the lower chip's metal to the UBM on the flip chip's metal above it. A hardstop runs
 * from the lower chip's substrate (its metal is etched away around it) to the flip chip's metal. A side whose chip
 * faces away from the gap starts at its substrate.
 *
 * @param {object} design The build result.
 * @returns {object|null} { chips, fixtures, underbumps, bounds }, or null while there is no stack. Chips are
 *   [{ id, label, color, bridgeColor, material, flipped, center, size, z0, z1, face, dir, film, metal, ground,
 *   airbridges }], fixtures [{ id, kind, shape, x, y, size, z0, z1 }], and bounds [[x0, y0, z0], [x1, y1, z1]].
 */
export function scenePlan(design) {
  const chips = design?.chips ?? []
  if (!chips.length || !chips.every((c) => Number.isFinite(c.z_bottom))) return null

  const lift = []
  chips.forEach((chip, i) => {
    if (!i) {
      lift.push(0)
      return
    }
    const metalBelowGap = chips[i - 1].flipped ? 0 : FILM
    const metalAboveGap = chip.flipped ? FILM : 0
    lift.push(lift[i - 1] + metalBelowGap + metalAboveGap)
  })

  const planned = chips.map((chip, i) => planChip(design, chip, i, lift[i]))

  const indexOf = new Map(planned.map((c, i) => [c.id, i]))
  const fixtures = (design.fixtures ?? []).map((f) => {
    const [z0, z1] = fixtureEnds(f, planned, indexOf)
    return { id: f.id, kind: f.kind, shape: f.shape, x: f.x, y: f.y, size: f.size, z0, z1 }
  })

  const xs = planned.flatMap((c) => [c.center[0] - c.size[0] / 2, c.center[0] + c.size[0] / 2])
  const ys = planned.flatMap((c) => [c.center[1] - c.size[1] / 2, c.center[1] + c.size[1] / 2])
  const zs = planned.flatMap((c) => [c.z0, c.z1])

  // The underbump squares and merged rectangles, in the shared frame. They sit on the metal of the chip the bumps stand
  // on and of the flip chip above, where they land. `z` is that chip's face and `dir` the way the metal and the plate
  // grow from it (1 up, -1 down). Both are made here from the lower chip's, since a build may have only those.
  const underbumps = []
  for (const u of (design.underbumps ?? []).filter((x) => (x.dir ?? 1) > 0)) {
    const i = indexOf.get(u.chip)
    const plate = { owner: u.owner, members: u.members, middle: u.middle, outer: u.outer, film: FILM, ubm: UBM }
    if (planned[i]) underbumps.push({ ...plate, chip: u.chip, z: planned[i].face, dir: 1 })
    if (planned[i + 1]?.flipped) underbumps.push({ ...plate, chip: planned[i + 1].id, z: planned[i + 1].face, dir: -1 })
  }
  const bounds = [[Math.min(...xs), Math.min(...ys), Math.min(...zs)], [Math.max(...xs), Math.max(...ys), Math.max(...zs)]]
  return { chips: planned, fixtures, underbumps, bounds }
}

/** One chip of the scene, raised by `lift` (mm). */
function planChip(design, chip, i, lift) {
  // The bumps' own shapes are drawn as the bumps and the underbump plates, not as the chip's metal.
  const drawn = (design.shapes ?? []).filter((s) => s.chip === chip.name && !s.fixture && !s.helper && !s.subtract && s.polygons?.length)
  const ground = (design.ground ?? []).filter((g) => g.chip === chip.name && g.polygons?.length)
  // An airbridge's bridge is drawn as its arch and feet (airbridgeModel), its landing pads as the chip's base metal.
  const airbridges = (design.components ?? [])
    .filter((comp) => isAirbridge(comp.class_name) && (!comp.chip || comp.chip === chip.name))
    .map((comp) => airbridgeModel(comp, drawn.filter((s) => s.component === comp.name)))
    .filter(Boolean)
  const bridgeLayerOf = new Map(airbridges.map((a) => [a.id, a.layer]))
  const metalShapes = drawn.filter((s) => !bridgeLayerOf.has(s.component) || bridgeLayerOf.get(s.component) !== s.layer)
  return {
    id: chip.name,
    label: chip.label || chip.name,
    color: CHIP_COLORS[i % CHIP_COLORS.length],
    bridgeColor: BRIDGE_COLORS[i % BRIDGE_COLORS.length],
    material: chip.material,
    flipped: Boolean(chip.flipped),
    center: chip.offset ?? [0, 0],
    size: chip.size,
    z0: chip.z_bottom + lift,
    z1: chip.z_top + lift,
    face: chip.z_face + lift,
    dir: chip.flipped ? -1 : 1,
    film: FILM,
    metal: metalShapes.flatMap((s) => s.polygons),
    ground: ground.flatMap((g) => g.polygons),
    airbridges,
  }
}

/** The bottom and top (mm) of a bump or hardstop between its chip and the next one up. */
function fixtureEnds(fixture, planned, indexOf) {
  const i = indexOf.get(fixture.chip)
  const lower = planned[i]
  const upper = planned[i + 1]
  if (!lower || !upper) return [fixture.z_bottom, fixture.z_top]
  const isBump = fixture.kind === 'bump'
  let bottom = lower.z1
  if (lower.dir > 0) bottom = lower.face + (isBump ? FILM + UBM : 0)
  let top = upper.z0
  if (upper.dir < 0) top = upper.face - (isBump ? FILM + UBM : FILM)
  return [bottom, top]
}

// The z range of a chip that is not stretched: the substrate, plus the metal film on its face when metal is unstretched.
function unstretchedSlab(chip, stretchMetal) {
  if (stretchMetal || !chip.film) return [chip.z0, chip.z1]
  if (chip.dir > 0) return [chip.z0, chip.z1 + chip.film]
  return [chip.z0 - chip.film, chip.z1]
}

/**
 * The heights as the view draws them when it stretches z by `k`.
 *
 * The substrates keep their thickness. Everything else (the gaps and what is in them, the metal, the underbumps, the
 * bumps) is `k` times as tall. The bottom of the lowest substrate stays where it is.
 *
 * @param {object|null} plan The scene from `scenePlan`.
 * @param {number} [k=1] The stretch factor.
 * @param {object} [options]
 * @param {boolean} [options.metal=true] Stretch the chips' metal too. False keeps its thickness.
 * @returns {function(number): number} Maps a true z to the drawn z (mm).
 */
export function stretchZ(plan, k = 1, { metal = true } = {}) {
  const slabs = (plan?.chips ?? []).map((chip) => unstretchedSlab(chip, metal)).sort((a, b) => a[0] - b[0])
  if (k === 1 || !slabs.length) return (z) => z
  const base = slabs[0][0]
  return (z) => {
    if (z <= base) return base + (z - base) * k
    let drawn = base
    let at = base
    for (const [lo, hi] of slabs) {
      if (z <= lo) break
      if (lo > at) {
        // The gap below this substrate, stretched.
        drawn += (lo - at) * k
        at = lo
      }
      const top = Math.min(z, hi)
      if (top > at) {
        // The substrate itself, as it is.
        drawn += top - at
        at = top
      }
      if (z <= hi) return drawn
    }
    return drawn + (z - at) * k
  }
}

/** The plan's bounds as drawn when stretched by `k` (see `stretchZ`). */
export function stretchedBounds(plan, k = 1, options = {}) {
  const drawnZ = stretchZ(plan, k, options)
  const [lo, hi] = plan.bounds
  return [[lo[0], lo[1], drawnZ(lo[2])], [hi[0], hi[1], drawnZ(hi[2])]]
}

/** A point of a chip's own frame in the shared one, as the scene does to every vertex of a chip. */
export const sharedPoint = (chip, [x, y]) => toShared({ flipped: chip.flipped, dx: chip.center[0], dy: chip.center[1] }, [x, y])

// The camera for each named view: the direction it looks from and which way is up on the screen.
export const VIEWS = {
  iso: { label: 'Isometric', dir: [1.1, -1.9, 1.3], up: [0, 0, 1] },
  top: { label: 'Top', dir: [0, 0, 1], up: [0, 1, 0] },
  bottom: { label: 'Bottom', dir: [0, 0, -1], up: [0, 1, 0] },
  front: { label: 'Front', dir: [0, -1, 0], up: [0, 0, 1] },
  back: { label: 'Back', dir: [0, 1, 0], up: [0, 0, 1] },
  left: { label: 'Left', dir: [-1, 0, 0], up: [0, 0, 1] },
  right: { label: 'Right', dir: [1, 0, 0], up: [0, 0, 1] },
}

/**
 * The sphere a camera frames for some bounds.
 *
 * @param {number[][]} bounds [[x0, y0, z0], [x1, y1, z1]] (mm).
 * @param {number} [zScale=1] The z stretch of the view.
 * @returns {{center: number[], radius: number}} The center and radius (mm), the radius at least 1e-3.
 */
export function framing(bounds, zScale = 1) {
  const [lo, hi] = bounds
  const center = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, ((lo[2] + hi[2]) / 2) * zScale]
  const radius = Math.max(Math.hypot(hi[0] - lo[0], hi[1] - lo[1], (hi[2] - lo[2]) * zScale) / 2, 1e-3)
  return { center, radius }
}
