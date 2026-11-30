// The Component Builder's definition and its evaluation to geometry.
//
// This is the same model as backend/services/sketch/model.py, whose docstring describes the definition format. The
// builder evaluates here on every edit and drag, so what it draws is what the generated Metal class computes. The golden
// file shared with the Python tests pins the two together. Lengths are micrometers. The one addition here is the `blocked`
// flag on a blocked side in an attachment's sites, a convenience for drawing that the Python model does not emit.
import { bridgePoints, circlePoints, roundCorners } from './corners.js'
import { ExprError, POINT_VAR, parse } from './expr.js'

/** The settings a definition gets when it does not set them: arc points per quarter turn, points per circle. */
export const DEFAULT_SETTINGS = { arc_resolution: 8, circle_segments: 64 }
/** Every layer a shape can be on. */
export const LAYERS = ['metal', 'gap', 'helper', 'facing_metal', 'facing_gap']

/**
 * The layers as the builder offers them.
 *
 * A component sits on one chip (which one is the Design tab's business). Set so with `flip_chip`, it spans both chips
 * of a flip-chip stack, as an alignment mark does: shapes on the chip it is placed on, and shapes on the chip facing it
 * across the gap (facing_), drawn where they are opposite as seen through the flip chip. In a stack the facing ones are
 * built on that chip (backend layout/facing.py).
 */
export const LAYER_CHOICES = [
  { id: 'metal', label: 'Metal', flipLabel: 'Metal (placed)', title: 'Metal (on the chip the component is placed on)', face: 'own' },
  { id: 'gap', label: 'Gap', flipLabel: 'Gap (placed)', title: 'Cut out of the ground (of the chip the component is placed on)', face: 'own' },
  { id: 'facing_metal', label: 'Metal (facing)', title: 'Metal on the chip facing it across the gap, drawn where it is opposite', face: 'facing' },
  { id: 'facing_gap', label: 'Gap (facing)', title: 'Cut out of the ground of the chip facing it across the gap, drawn where it is opposite', face: 'facing' },
  { id: 'helper', label: 'Helper', title: 'Not simulated (labels, construction lines)', face: 'own' },
]

/**
 * Which chip a layer is on.
 *
 * @param {string} layer The layer.
 * @returns {'own' | 'facing'} 'own' for the chip the component is placed on, 'facing' for the chip facing it.
 */
export const faceOf = (layer) => (String(layer ?? '').startsWith('facing_') ? 'facing' : 'own')

/**
 * The layers a component offers: the facing chip's only when it spans both chips.
 *
 * @param {object} d The sketch definition.
 * @returns {object[]} Entries of LAYER_CHOICES.
 */
export const layersOf = (d) => LAYER_CHOICES.filter((l) => l.face === 'own' || isFlipChip(d))

/**
 * Whether a component spans both chips of a flip-chip stack: set so, or with shapes on the facing chip already.
 *
 * @param {object} d The sketch definition.
 * @returns {boolean} True for a flip-chip component.
 */
export const isFlipChip = (d) => Boolean(d?.flip_chip) || (d?.shapes ?? []).some((s) => faceOf(s.layer) === 'facing')

/**
 * The label of a layer.
 *
 * @param {string} layer The layer.
 * @param {boolean} [flip] Use the flip-chip label, which says the chip, where there is one.
 * @returns {string} The label; the layer itself when it is not one of LAYER_CHOICES.
 */
export const layerLabel = (layer, flip = true) => {
  const choice = LAYER_CHOICES.find((x) => x.id === layer)
  if (!choice) return String(layer ?? '')
  if (flip && choice.flipLabel) return choice.flipLabel
  return choice.label
}

/** The tools a component can be generated for (backend/services/sketch/model.py TARGETS), Qiskit Metal by default. */
export const TARGETS = [
  { id: 'metal', label: 'Qiskit Metal' },
  { id: 'gdsfactory', label: 'gdsfactory' },
  { id: 'gdswell', label: 'gdswell' },
]
/** What Save writes for each tool; the Save button's tooltip and the generated-code panel's title name it. */
export const TARGET_CODE = { metal: 'Qiskit Metal class', gdsfactory: 'gdsfactory cell', gdswell: 'gdswell cell' }
export const BRIDGE_STYLES = ['straight', 'arc', 'spline']
/** A tangent connection's formulas: radius (um), angle and angle_b (degrees), tension (plain number). */
export const BRIDGE_FIELDS = ['radius', 'angle', 'angle_b', 'tension']
/** A repeat's formulas: how many in all (the shape itself is the first), and the step (um). */
export const REPEAT_FIELDS = ['count', 'dx', 'dy']
export const MAX_COPIES = 1000
/**
 * A side's formulas in an attachment: the turn (degrees) about (cx, cy), then the move (um).
 *
 * An attachment ('attach') is a part each placed copy of the component can have on any of several sides, such as the
 * claw of a cross on one or more of its arms; backend/services/sketch/model.py has the full description. The first side
 * is the drawing itself.
 */
export const SITE_FIELDS = ['angle', 'cx', 'cy', 'dx', 'dy']
export const MIRRORS = ['none', 'x', 'y']
/** A boolean's operations: a or b, a not b, a and b, a or b but not both. */
export const BOOLEAN_OPS = ['union', 'subtract', 'intersect', 'xor']

/**
 * Map each shape a boolean combines to that boolean.
 *
 * @param {object} defn The sketch definition.
 * @returns {Map<string, string>} Shape id -> id of the boolean that combines it.
 */
export function booleanOperands(defn) {
  const operands = new Map()
  for (const s of defn.shapes) {
    if (s.kind !== 'boolean') continue
    for (const sid of [...(s.a ?? []), ...(s.b ?? [])]) operands.set(sid, s.id)
  }
  return operands
}

/** cos and sin of an angle in degrees, exact at quarter turns as in the Python implementation. */
function cosSin(deg) {
  const q = deg / 90
  if (q === Math.round(q)) return [[1, 0], [0, 1], [-1, 0], [0, -1]][((Math.round(q) % 4) + 4) % 4]
  const r = (deg * Math.PI) / 180
  return [Math.cos(r), Math.sin(r)]
}

/** The scale and shift of a mirror across the horizontal ('x') or vertical ('y') line through (cx, cy). */
function mirrorParts(mirror, cx, cy) {
  if (mirror === 'x') return { scale: [1, -1], shift: [0, 2 * cy] }
  if (mirror === 'y') return { scale: [-1, 1], shift: [2 * cx, 0] }
  return { scale: [1, 1], shift: [0, 0] }
}

/**
 * The affine map of an attachment side: a flip, then a turn about (cx, cy), then a move.
 *
 * @param {number} angle The turn (degrees).
 * @param {number} cx The x of the turn's center (um).
 * @param {number} cy The y of the turn's center (um).
 * @param {number} dx The move in x (um).
 * @param {number} dy The move in y (um).
 * @param {'none' | 'x' | 'y'} [mirror] A flip across the horizontal ('x') or vertical ('y') line through (cx, cy).
 * @returns {number[]} [a, b, c, d, e, f], mapping (x, y) to (a x + b y + e, c x + d y + f).
 */
export function siteMatrix(angle, cx, cy, dx, dy, mirror = 'none') {
  const { scale: [sx, sy], shift: [tx, ty] } = mirrorParts(mirror, cx, cy)
  const [co, si] = cosSin(angle)
  const e = co * tx - si * ty + cx - (co * cx - si * cy) + dx
  const f = si * tx + co * ty + cy - (si * cx + co * cy) + dy
  // Adding 0 turns -0 into 0, as the Python side writes it.
  return [co * sx, -si * sy, si * sx, co * sy, e, f].map((v) => v + 0)
}

/**
 * Map a point through a side's matrix.
 *
 * @param {number[]} m The matrix from siteMatrix.
 * @param {number} x The point's x (um).
 * @param {number} y The point's y (um).
 * @returns {number[]} The mapped point, [x, y] in um.
 */
export const sitePoint = (m, x, y) => [m[0] * x + m[1] * y + m[4], m[2] * x + m[3] * y + m[5]]

/**
 * A pin's direction after the flip and the turn of a side.
 *
 * @param {number} angleIn The pin's direction on the drawing (degrees).
 * @param {number} angle The side's turn (degrees).
 * @param {'none' | 'x' | 'y'} [mirror] The side's flip.
 * @returns {number} The direction in [0, 360) degrees.
 */
export function siteAngle(angleIn, angle, mirror = 'none') {
  let flipped = angleIn
  if (mirror === 'x') flipped = -angleIn
  else if (mirror === 'y') flipped = 180 - angleIn
  return (((flipped + angle) % 360) + 360) % 360
}

/**
 * The names of an attachment's pins on one side, or on all of them.
 *
 * @param {object} a The attachment shape.
 * @param {string | null} [site] The side's name, or null for every side.
 * @returns {string[]} The side's name for a single pin, <pin>_<side> for several.
 */
export function attachPinNames(a, site = null) {
  const sites = site ? [site] : a.sites.map((x) => x.name)
  return sites.flatMap((n) => a.pins.map((p) => (a.pins.length === 1 ? n : `${p}_${n}`)))
}

/**
 * The coordinates a constraint drives.
 *
 * @param {object} c The constraint.
 * @returns {Array<[string, string]>} [point id, axis] pairs; none for a fixed point.
 */
export function bindingTargets(c) {
  switch (c.type) {
    case 'horizontal':
      return [[c.b, 'y']]
    case 'vertical':
      return [[c.b, 'x']]
    case 'length':
      return c.axis ? [[c.b, c.axis]] : [[c.b, 'x'], [c.b, 'y']]
    case 'symmetric':
    case 'coincident':
      return [[c.b, 'x'], [c.b, 'y']]
    case 'distance':
      return c.mid !== undefined && c.mid !== null ? [[c.a, c.axis], [c.b, c.axis]] : [[c.b, c.axis]]
    default:
      return [] // fixed
  }
}

/**
 * The formula each coordinate a constraint drives gets.
 *
 * @param {object} c The constraint.
 * @returns {Map<string, string>} "point:axis" -> formula.
 */
export function bindingFormulas(c) {
  const { a, b } = c
  const formulas = new Map()
  switch (c.type) {
    case 'horizontal':
      formulas.set(`${b}:y`, `${a}y`)
      break
    case 'vertical':
      formulas.set(`${b}:x`, `${a}x`)
      break
    case 'coincident':
      formulas.set(`${b}:x`, `${a}x`)
      formulas.set(`${b}:y`, `${a}y`)
      break
    case 'symmetric':
      if (c.axis === 'y') {
        formulas.set(`${b}:x`, `2*(${c.about}) - ${a}x`)
        formulas.set(`${b}:y`, `${a}y`)
      } else {
        formulas.set(`${b}:x`, `${a}x`)
        formulas.set(`${b}:y`, `2*(${c.about}) - ${a}y`)
      }
      break
    case 'distance':
      // b is `value` past a; or, keeping the middle where it is, each end half of it from there.
      if (c.mid !== undefined && c.mid !== null) {
        formulas.set(`${a}:${c.axis}`, `(${c.mid}) - (${c.value})/2`)
        formulas.set(`${b}:${c.axis}`, `(${c.mid}) + (${c.value})/2`)
      } else {
        formulas.set(`${b}:${c.axis}`, `${a}${c.axis} + (${c.value})`)
      }
      break
    case 'length':
      // With the other coordinate of b placed by something else (b upright above a, say), this one is what is left of
      // the length.
      if (c.axis) {
        const o = c.axis === 'x' ? 'y' : 'x'
        formulas.set(`${b}:${c.axis}`, `${a}${c.axis} + (${c.dir ?? '1'})*sqrt(max(0, (${c.value})**2 - (${b}${o} - ${a}${o})**2))`)
        break
      }
      formulas.set(`${b}:x`, `${a}x + (${c.value})*cos(radians(${c.angle}))`)
      formulas.set(`${b}:y`, `${a}y + (${c.value})*sin(radians(${c.angle}))`)
      break
    default:
  }
  return formulas
}

/**
 * Fill in every optional field of a definition; the editor keeps definitions in this shape.
 *
 * @param {object} d The sketch definition.
 * @returns {object} A new definition with defaults filled in.
 */
export function withDefaults(d) {
  return {
    version: 1,
    name: d.name ?? '',
    description: d.description ?? '',
    target: d.target ?? 'metal',
    ...(d.flip_chip ? { flip_chip: true } : {}),
    ...(d.taper ? { taper: d.taper } : {}), // a route taper: which parameters hold its sizes, which pins are its ends
    settings: { ...DEFAULT_SETTINGS, ...(d.settings ?? {}) },
    params: (d.params ?? []).map((p) => ({ unit: 'um', exposed: false, label: '', metal_default: null, ...p })),
    shapes: d.shapes ?? [],
    pins: d.pins ?? [],
    constraints: d.constraints ?? [],
  }
}

const DEFAULT_BRIDGE = { radius: '30', angle: '60', angle_b: '60', tension: '1' }
const DEFAULT_REPEAT = { count: '3', dx: '20', dy: '0' }
// Python's '%g': how backend/services/sketch/model.py writes a number in a message.
const g = (v) => (Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(6))))

/**
 * Parse every formula of a definition.
 *
 * @returns {{ exprs: Map<string, object>, owners: Map<string, string[]>, errors: object[] }} The parsed formulas by key
 *   (param:name, pt:pid:x, circle:sid:r, ...), the [kind, id] each key belongs to, and the parse errors.
 */
function buildGraph(defn) {
  const exprs = new Map()
  const owners = new Map()
  const errors = []
  const add = (key, text, owner) => {
    owners.set(key, owner)
    try {
      exprs.set(key, parse(text))
    } catch (e) {
      if (!(e instanceof ExprError)) throw e
      errors.push({ kind: owner[0], id: owner[1], message: e.message })
    }
  }
  for (const p of defn.params) add(`param:${p.name}`, p.value, ['param', p.name])
  // A coordinate a constraint drives takes the constraint's formula instead of its own.
  const driven = new Map()
  for (const c of defn.constraints) {
    for (const [key, formula] of bindingFormulas(c)) driven.set(key, formula)
  }
  for (const s of defn.shapes) {
    const owner = ['shape', s.id]
    if (s.kind === 'circle') {
      for (const f of ['cx', 'cy', 'r']) add(`circle:${s.id}:${f}`, s[f], owner)
      continue
    }
    if (s.kind === 'bridge') {
      for (const f of BRIDGE_FIELDS) add(`bridge:${s.id}:${f}`, s[f] ?? DEFAULT_BRIDGE[f], owner)
      continue
    }
    if (s.kind === 'repeat') {
      for (const f of REPEAT_FIELDS) add(`repeat:${s.id}:${f}`, s[f] ?? DEFAULT_REPEAT[f], owner)
      continue
    }
    if (s.kind === 'attach') {
      const sites = s.sites ?? []
      sites.forEach((site, i) => {
        if (i === 0) return
        for (const f of SITE_FIELDS) add(`site:${s.id}:${i}:${f}`, site[f] ?? '0', owner)
      })
      continue
    }
    if (s.kind === 'boolean') {
      const rounds = s.rounds ?? []
      rounds.forEach((r, i) => add(`round:${s.id}:${i}`, r.r ?? '10', owner))
      continue
    }
    if (s.kind === 'path') add(`width:${s.id}`, s.width, owner)
    for (const pt of s.points) {
      const pid = pt.id
      add(`pt:${pid}:x`, driven.get(`${pid}:x`) ?? pt.x, ['point', pid])
      add(`pt:${pid}:y`, driven.get(`${pid}:y`) ?? pt.y, ['point', pid])
      add(`pt:${pid}:f`, pt.fillet ?? '0', ['point', pid])
      add(`pt:${pid}:c`, pt.chamfer ?? '0', ['point', pid])
    }
  }
  for (const pin of defn.pins) {
    for (const f of ['x', 'y', 'angle', 'width']) add(`pin:${pin.name}:${f}`, pin[f], ['pin', pin.name])
  }
  return { exprs, owners, errors }
}

/** The key of what a name in a formula refers to: a parameter or a point coordinate (p12x); null when neither. */
function resolveName(name, paramNames) {
  if (paramNames.has(name)) return `param:${name}`
  const match = POINT_VAR.exec(name)
  return match ? `pt:p${match[1]}:${match[2]}` : null
}

const label = (key) => {
  const [kind, ...rest] = key.split(':')
  return kind === 'pt' ? rest.join('.') : rest.join(':')
}

/**
 * Sort the formulas so each comes after what it depends on.
 *
 * @returns {{ seq: string[], bad: Map<string, string> }} The keys in evaluation order, and the keys that cannot be
 *   evaluated (an unknown name, or a formula that depends on itself) with the reason.
 */
function order(exprs, paramNames) {
  const deps = new Map()
  const bad = new Map()
  for (const [key, e] of exprs) {
    const keyDeps = []
    for (const n of [...e.names].sort()) {
      const target = resolveName(n, paramNames)
      if (target === null || !exprs.has(target)) bad.set(key, `Unknown name "${n}"`)
      else keyDeps.push(target)
    }
    deps.set(key, keyDeps)
  }
  // Depth-first topological sort. State 1 is on the current path, 2 is done; meeting a state 1 key is a cycle.
  const result = []
  const state = new Map()
  const visit = (key, stack) => {
    if (state.get(key) === 2) return
    if (state.get(key) === 1) {
      const loop = stack.slice(stack.indexOf(key))
      for (const k of loop) {
        if (!bad.has(k)) bad.set(k, `This formula depends on itself (through ${[...loop, key].map(label).join(' -> ')})`)
      }
      return
    }
    state.set(key, 1)
    for (const dep of deps.get(key) ?? []) visit(dep, [...stack, key])
    state.set(key, 2)
    result.push(key)
  }
  for (const key of exprs.keys()) visit(key, [])
  return { seq: result, bad }
}

/**
 * Evaluate a definition's geometry (um).
 *
 * It never throws: problems are listed in `errors` and the items they affect are left out.
 *
 * @param {object} input The sketch definition.
 * @param {Object<string, number> | null} [overrides] Parameter values that replace the definition's.
 * @returns {{ ok: boolean, errors: object[], params: object, points: object, shapes: object[], pins: object[] }} The
 *   evaluated sketch.
 */
export function evaluate(input, overrides = null) {
  return evaluateDetailed(input, overrides).result
}

/** Evaluate every formula in order. Returns the values by key and the keys that failed with the reason. */
function evaluateFormulas(exprs, paramNames, overrides) {
  const { seq, bad } = order(exprs, paramNames)
  const values = new Map()
  const failed = new Map(bad)

  const envFor = (key) => {
    const env = {}
    for (const n of exprs.get(key).names) {
      const target = resolveName(n, paramNames)
      if (failed.has(target) || !values.has(target)) return null
      env[n] = values.get(target)
    }
    return env
  }

  for (const key of seq) {
    if (failed.has(key) || !exprs.has(key)) continue
    if (overrides && key.startsWith('param:') && key.slice(6) in overrides) {
      values.set(key, Number(overrides[key.slice(6)]))
      continue
    }
    const env = envFor(key)
    if (env === null) {
      failed.set(key, 'Depends on something that has an error')
      continue
    }
    try {
      values.set(key, exprs.get(key).evaluate(env))
    } catch (e) {
      if (!(e instanceof ExprError)) throw e
      failed.set(key, e.message)
    }
  }
  return { values, failed }
}

/**
 * A boolean's entry: the shapes it combines (drawn before it) and its rounded corners, on the layer of its first A
 * shape. Null when a shape of it, or a rounding, has an error.
 */
function booleanShape(ctx, s, entry) {
  const { values, errors, points, shapes } = ctx
  const ids = [...(s.a ?? []), ...(s.b ?? [])]
  if (!ids.every((sid) => shapes.some((o) => o.id === sid))) return null // a shape of it has an error (reported there)
  // Its rounded corners sit where a corner of one of its shapes is.
  const rounds = []
  for (const [i, r] of (s.rounds ?? []).entries()) {
    const radius = values.get(`round:${s.id}:${i}`)
    const at = points[r.at]
    if (radius === undefined || at === undefined) return null
    if (radius < 0) {
      errors.push({ kind: 'shape', id: s.id, message: `The rounding at ${r.at} needs a radius of 0 or more` })
      return null
    }
    rounds.push({ at: r.at, x: at[0], y: at[1], r: radius })
  }
  const first = shapes.find((o) => o.id === s.a?.[0])
  return { ...entry, layer: first?.layer ?? s.layer ?? 'metal', op: s.op ?? 'union', a: [...(s.a ?? [])], b: [...(s.b ?? [])], rounds }
}

/** The evaluated sides of an attachment, or null when a side's formula has an error. The first side is the drawing. */
function attachSites(ctx, s) {
  const { values } = ctx
  const sites = []
  const defined = s.sites ?? []
  for (const [i, site] of defined.entries()) {
    const nums = Object.fromEntries(SITE_FIELDS.map((f) => [f, i === 0 ? 0 : values.get(`site:${s.id}:${i}:${f}`)]))
    if (Object.values(nums).some((v) => v === undefined)) return null
    const mirror = i === 0 ? 'none' : site.mirror ?? 'none'
    sites.push({
      name: site.name,
      on: Boolean(site.on ?? i === 0) && !site.blocked,
      ...(site.blocked && i > 0 ? { blocked: true } : {}),
      mirror,
      ...nums,
      matrix: siteMatrix(nums.angle, nums.cx, nums.cy, nums.dx, nums.dy, mirror),
    })
  }
  return sites
}

/**
 * Give each side with parameter values of its own the drawing made with them: its shapes and pins, before the turn.
 */
function drawOwnSites(ctx, s, sites, own) {
  const { defn, values, overrides } = ctx
  sites.forEach((site, i) => {
    if (i === 0) return
    const siteOverrides = { ...(overrides ?? {}) }
    for (const q of own) {
      const v = s.sites[i].values?.[q] ?? values.get(`param:${q}`)
      if (v !== undefined && v !== null) siteOverrides[q] = Number(v)
    }
    const drawn = evaluateDetailed(defn, siteOverrides, false).result
    site.values = Object.fromEntries(own.map((q) => [q, siteOverrides[q] ?? null]))
    site.shapes = drawn.shapes.filter((e) => (s.of ?? []).includes(e.id))
    site.pins = drawn.pins.filter((q) => (s.pins ?? []).includes(q.name))
  })
}

/** An attachment's entry, or null when a side's formula has an error. */
function attachShape(ctx, s, entry) {
  const sites = attachSites(ctx, s)
  if (!sites) return null
  const first = ctx.defn.shapes.find((o) => o.id === s.of?.[0])
  const own = [...(s.own ?? [])]
  if (own.length && ctx.sides) drawOwnSites(ctx, s, sites, own)
  return { ...entry, layer: first?.layer ?? s.layer ?? 'metal', of: [...(s.of ?? [])], pins: [...(s.pins ?? [])], option: s.option ?? `${s.name}_sides`, own, sites }
}

/** A repeat's entry: copies of a shape drawn before it, each one step on from the last, on that shape's layer. */
function repeatShape(ctx, s, entry) {
  const { values, errors, shapes } = ctx
  const [count, dx, dy] = REPEAT_FIELDS.map((f) => values.get(`repeat:${s.id}:${f}`))
  if ([count, dx, dy].some((v) => v === undefined)) return null
  const n = Math.round(count)
  if (Math.abs(count - n) > 1e-9 || n < 1 || n > MAX_COPIES) {
    errors.push({ kind: 'shape', id: s.id, message: `The number of copies must be a whole number from 1 to ${MAX_COPIES} (it is ${g(count)})` })
    return null
  }
  const source = shapes.find((o) => o.id === s.of)
  if (!source) return null // the shape it repeats has an error (reported there), or is not drawn before it
  const offsets = []
  for (let i = 1; i < n; i++) offsets.push([i * dx, i * dy])
  return { ...entry, layer: source.layer, of: s.of, count: n, offsets }
}

/** A circle's entry, or null when a formula has an error or the radius is not positive. */
function circleShape(ctx, s, entry) {
  const { values, errors, defn } = ctx
  const [cx, cy, r] = ['cx', 'cy', 'r'].map((f) => values.get(`circle:${s.id}:${f}`))
  if (cx === undefined || cy === undefined || r === undefined) return null
  if (r <= 0) {
    errors.push({ kind: 'shape', id: s.id, message: 'A circle needs a positive radius' })
    return null
  }
  return { ...entry, cx, cy, r, polygon: circlePoints(cx, cy, r, defn.settings.circle_segments) }
}

/** A connection's entry, or null when its circles or formulas have an error or the circles cannot be joined. */
function bridgeShape(ctx, s, entry) {
  const { values, errors, res } = ctx
  const ends = [s.a, s.b].map((c) => ['cx', 'cy', 'r'].map((f) => values.get(`circle:${c}:${f}`)))
  const [radius, angle, angleB, tension] = BRIDGE_FIELDS.map((f) => values.get(`bridge:${s.id}:${f}`))
  const badEnd = ends.some((e) => e.some((v) => v === undefined) || e[2] <= 0)
  if (badEnd || [radius, angle, angleB, tension].some((v) => v === undefined)) return null
  try {
    const polygon = bridgePoints(ends[0], ends[1], { style: s.style ?? 'straight', radius, convex: s.curve === 'convex', angleA: angle, angleB, tension, res })
    return { ...entry, polygon }
  } catch (e) {
    errors.push({ kind: 'shape', id: s.id, message: e.message })
    return null
  }
}

/** A polygon's or path's entry; records its corners in ctx.points. Null when a formula has an error. */
function pointShape(ctx, s, entry) {
  const { values, errors, points, res } = ctx
  const get = (pid, f) => values.get(`pt:${pid}:${f}`)
  if (s.points.some((pt) => ['x', 'y', 'f', 'c'].some((f) => get(pt.id, f) === undefined))) return null
  const pts = s.points.map((pt) => [get(pt.id, 'x'), get(pt.id, 'y')])
  s.points.forEach((pt, i) => {
    points[pt.id] = pts[i]
  })
  const fillets = s.points.map((pt) => get(pt.id, 'f'))
  const chamfers = s.points.map((pt) => get(pt.id, 'c'))
  const outline = roundCorners(pts, fillets, chamfers, s.kind === 'polygon', res)
  if (s.kind !== 'path') return { ...entry, outline, polygon: outline }
  const width = values.get(`width:${s.id}`)
  if (width === undefined) return null
  if (width <= 0) {
    errors.push({ kind: 'shape', id: s.id, message: 'A path needs a positive width' })
    return null
  }
  return { ...entry, outline, width }
}

// How each kind of shape is evaluated; polygons and paths (and any other kind) go through pointShape.
const SHAPE_BUILDERS = new Map([
  ['boolean', booleanShape],
  ['attach', attachShape],
  ['repeat', repeatShape],
  ['circle', circleShape],
  ['bridge', bridgeShape],
])

/**
 * Evaluate a definition, with the value of every corner's fillet and chamfer too.
 *
 * @param {object} input The sketch definition.
 * @param {Object<string, number> | null} [overrides] Parameter values that replace the definition's.
 * @param {boolean} [sides] Draw the attachment sides that have parameter values of their own.
 * @returns {{ result: object, corners: Object<string, { fillet: number, chamfer: number }> }} The evaluated sketch, as
 *   evaluate returns it, and each corner's fillet and chamfer (um), for example { p3: { fillet, chamfer } }.
 */
export function evaluateDetailed(input, overrides = null, sides = true) {
  const defn = withDefaults(input)
  const { exprs, owners, errors: parseErrors } = buildGraph(defn)
  const errors = [...parseErrors]
  const paramNames = new Set(defn.params.map((p) => p.name))
  const { values, failed } = evaluateFormulas(exprs, paramNames, overrides)
  for (const [key, message] of failed) {
    const owner = owners.get(key)
    if (owner && !errors.some((e) => e.id === owner[1] && e.message === message)) {
      errors.push({ kind: owner[0], id: owner[1], message })
    }
  }

  const points = {}
  const shapes = []
  const ctx = { defn, values, errors, points, shapes, overrides, sides, res: defn.settings.arc_resolution }
  const template = new Map()
  for (const s of defn.shapes) {
    if (s.kind !== 'attach') continue
    for (const sid of s.of ?? []) template.set(sid, s.id)
  }
  const operand = booleanOperands(defn)
  for (const s of defn.shapes) {
    const entry = { id: s.id, name: s.name, kind: s.kind, layer: s.layer }
    if (template.has(s.id)) entry.template = template.get(s.id) // drawn through its attachment's sides
    if (operand.has(s.id)) entry.operand = operand.get(s.id) // drawn only as part of its boolean
    const build = SHAPE_BUILDERS.get(s.kind) ?? pointShape
    const shape = build(ctx, s, entry)
    if (shape) shapes.push(shape)
  }

  const pins = []
  for (const pin of defn.pins) {
    const [x, y, angle, width] = ['x', 'y', 'angle', 'width'].map((f) => values.get(`pin:${pin.name}:${f}`))
    if ([x, y, angle, width].some((v) => v === undefined)) continue
    pins.push({ name: pin.name, x, y, angle, width })
  }
  for (const s of defn.shapes) {
    if (s.kind !== 'attach') continue
    for (const pin of pins) {
      if ((s.pins ?? []).includes(pin.name)) pin.template = s.id
    }
  }

  const params = {}
  for (const n of [...paramNames].sort()) params[n] = values.get(`param:${n}`) ?? null
  const corners = {}
  for (const s of defn.shapes) {
    for (const pt of s.points ?? []) {
      corners[pt.id] = { fillet: values.get(`pt:${pt.id}:f`) ?? 0, chamfer: values.get(`pt:${pt.id}:c`) ?? 0 }
    }
  }
  return { result: { ok: errors.length === 0, errors, params, points, shapes, pins }, corners }
}
