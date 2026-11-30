/**
 * Editing a junction circuit's spec by hand (backend/services/jj_circuit.py).
 *
 * A spec has pads on metal edges, wires of their own widths and junctions on the wires, all in um in the layout's
 * frame. Every function is pure and returns a new spec, so the page keeps the last one and the backend draws it
 * (circuit_shapes) or adds it to the layout (circuit_add).
 *
 * Handles are what the canvas lets the user drag or pick:
 *
 * - a pad, 'pad:<id>', at its notch on the edge;
 * - a wire's point, 'pt:<wire id>:<index>';
 * - a junction, 'jj:<id>', at the middle of its taper, finger and gap.
 *
 * No size is built in. A new wire, junction or pad takes the sizes the user set in the panel, and
 * utils/junctionCircuit.js says which are still missing.
 */
import { JUNCTION_FIELDS, missingOf } from '../utils/junctionCircuit.js'

// Positions are rounded to 1e-4 um, well below the fabrication grid.
const ROUNDING = 1e4

const clone = (spec) => JSON.parse(JSON.stringify({ pads: [], wires: [], junctions: [], ...spec }))
const round = (v) => Math.round(v * ROUNDING) / ROUNDING
const pt = (p) => [round(p[0]), round(p[1])]
const degrees = (dy, dx) => (Math.atan2(dy, dx) * 180) / Math.PI

/**
 * Returns the first id `<prefix><n>` that no pad, wire or junction of the spec uses.
 *
 * @param {object} spec The circuit spec.
 * @param {string} prefix The id prefix, such as 'wire'.
 * @returns {string}
 */
export function newId(spec, prefix) {
  const parts = [...(spec.pads || []), ...(spec.wires || []), ...(spec.junctions || [])]
  const used = new Set(parts.map((part) => part.id))
  let n = 1
  while (used.has(`${prefix}${n}`)) n += 1
  return `${prefix}${n}`
}

/**
 * Lists the handles the canvas draws for a spec.
 *
 * @param {object} spec The circuit spec.
 * @param {string|null} [selected] The key of the selected handle.
 * @returns {Array<{key: string, kind: string, at: number[], selected: boolean}>}
 */
export function handlesOf(spec, selected = null) {
  const handles = []
  for (const pad of spec?.pads || []) handles.push({ key: `pad:${pad.id}`, kind: 'pad', at: pad.at })
  for (const wire of spec?.wires || []) {
    wire.points.forEach((point, index) => handles.push({ key: `pt:${wire.id}:${index}`, kind: 'point', at: point }))
  }
  for (const junction of spec?.junctions || []) handles.push({ key: `jj:${junction.id}`, kind: 'junction', at: junction.at })
  return handles.map((handle) => ({ ...handle, selected: handle.key === selected }))
}

/**
 * Finds the nearest point on a wire's center line to `at`.
 *
 * @param {object} spec The circuit spec.
 * @param {number[]} at The point (um).
 * @param {string|null} [onlyWire] Search only this wire.
 * @returns {{wire: string, at: number[], angle: number, dist: number, width: number}|null} The wire, the point on it,
 *   that segment's direction (degrees), the distance (um) and the wire's width; null when there is no wire.
 */
export function nearestOnWire(spec, at, onlyWire = null) {
  let best = null
  for (const wire of spec?.wires || []) {
    if (onlyWire && wire.id !== onlyWire) continue
    for (let k = 0; k + 1 < wire.points.length; k += 1) {
      const [x0, y0] = wire.points[k]
      const [x1, y1] = wire.points[k + 1]
      const dx = x1 - x0
      const dy = y1 - y0
      const lengthSquared = dx * dx + dy * dy
      if (!lengthSquared) continue
      const s = Math.max(0, Math.min(1, ((at[0] - x0) * dx + (at[1] - y0) * dy) / lengthSquared))
      const foot = [x0 + s * dx, y0 + s * dy]
      const dist = Math.hypot(at[0] - foot[0], at[1] - foot[1])
      if (!best || dist < best.dist) {
        best = { wire: wire.id, at: pt(foot), angle: round(degrees(dy, dx)), dist, width: wire.width }
      }
    }
  }
  return best
}

const segs = (points) => points.slice(1).map((b, k) => {
  const a = points[k]
  return { a, b, len: Math.hypot(b[0] - a[0], b[1] - a[1]) }
})

/**
 * Returns how far along a line the point on it nearest `at` is.
 *
 * @param {number[][]} points The line's points.
 * @param {number[]} at The point (um).
 * @returns {number} The fraction of the line's length: 0 at its first point, 1 at its last.
 */
export function fractionAlong(points, at) {
  const segments = segs(points)
  const total = segments.reduce((sum, segment) => sum + segment.len, 0)
  if (!total) return 0
  let best = { dist: Infinity, f: 0 }
  let lengthBefore = 0
  for (const { a, b, len } of segments) {
    if (len) {
      const u = Math.max(0, Math.min(1, ((at[0] - a[0]) * (b[0] - a[0]) + (at[1] - a[1]) * (b[1] - a[1])) / (len * len)))
      const foot = [a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1])]
      const dist = Math.hypot(at[0] - foot[0], at[1] - foot[1])
      if (dist < best.dist) best = { dist, f: (lengthBefore + u * len) / total }
    }
    lengthBefore += len
  }
  return best.f
}

/**
 * Returns the point a fraction `f` of the way along a line, with the direction of the segment it is on.
 *
 * @param {number[][]} points The line's points.
 * @param {number} f The fraction of the line's length, clamped to 0..1.
 * @returns {{at: number[], angle: number}} The point and the direction (degrees).
 */
export function pointAlong(points, f) {
  const segments = segs(points).filter((segment) => segment.len)
  const total = segments.reduce((sum, segment) => sum + segment.len, 0)
  let left = Math.max(0, Math.min(1, f)) * total
  for (const segment of segments) {
    if (left <= segment.len || segment === segments.at(-1)) {
      const { a, b, len } = segment
      const u = len ? Math.min(1, left / len) : 0
      return {
        at: [a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1])],
        angle: round(degrees(b[1] - a[1], b[0] - a[0])),
      }
    }
    left -= segment.len
  }
  return { at: points[0], angle: 0 }
}

// A junction that moves along a segment keeps the way it pointed along its wire, so a flipped one stays flipped.
const along = (oldAngle, segAngle) => {
  const diff = (((oldAngle - segAngle) % 360) + 540) % 360 - 180
  return Math.abs(diff) > 90 ? round((segAngle + 180) % 360) : segAngle
}

/** Moves a wire's point. Junctions on the wire stay the same fraction of its length along it. */
function moveWirePoint(spec, wireId, index, at) {
  const wire = spec.wires.find((x) => x.id === wireId)
  if (!wire || !wire.points[Number(index)]) return
  const placed = spec.junctions.filter((x) => x.wire === wireId).map((junction) => [junction, fractionAlong(wire.points, junction.at)])
  wire.points[Number(index)] = pt(at)
  for (const [junction, fraction] of placed) {
    const target = pointAlong(wire.points, fraction)
    Object.assign(junction, { at: pt(target.at), angle: along(junction.angle, target.angle) })
  }
}

/**
 * Moves the part of a handle to `at`.
 *
 * A junction slides to the nearest point of its own wire.
 *
 * @param {object} spec The circuit spec.
 * @param {string} key The handle's key.
 * @param {number[]} at The new position (um).
 * @returns {object} The new spec.
 */
export function moveHandle(spec, key, at) {
  const next = clone(spec)
  const [kind, id, index] = key.split(':')
  if (kind === 'pad') {
    const pad = next.pads.find((x) => x.id === id)
    if (pad) pad.at = pt(at)
  } else if (kind === 'pt') {
    moveWirePoint(next, id, index, at)
  } else if (kind === 'jj') {
    const junction = next.junctions.find((x) => x.id === id)
    if (!junction) return next
    const nearest = nearestOnWire(next, at, junction.wire)
    if (nearest) Object.assign(junction, { at: nearest.at, angle: along(junction.angle, nearest.angle) })
  }
  return next
}

// Fields of a wire or junction that must be above 0.
const POSITIVE_FIELDS = ['width', ...JUNCTION_FIELDS]

/**
 * Adds a wire. Repeated points are dropped, and a wire needs at least two points.
 *
 * @param {object} spec The circuit spec.
 * @param {number[][]} points The wire's points (um).
 * @param {number|string} width The wire's width (um).
 * @returns {object} The new spec, unchanged when the width is not above 0.
 */
export function addWire(spec, points, width) {
  const next = clone(spec)
  if (!(Number(width) > 0)) return next
  const isRepeat = (p, n, all) => n > 0 && p[0] === all[n - 1][0] && p[1] === all[n - 1][1]
  const kept = points.map(pt).filter((p, n, all) => !isRepeat(p, n, all))
  if (kept.length < 2) return next
  next.wires.push({ id: newId(next, 'wire'), points: kept, width: Number(width) })
  return next
}

// How far from a wire's center line a click may be to put a junction on it (um).
export const JUNCTION_PICK_TOL_UM = 5

/**
 * Adds a junction on the wire nearest `at`, with the user's sizes.
 *
 * @param {object} spec The circuit spec.
 * @param {number[]} at Where the user clicked (um).
 * @param {object} [sizes] The junction's finger width, finger length, taper length and gap (um).
 * @param {number} [tol] How far from the wire's center line the click may be (um).
 * @returns {object|null} The new spec, or null when no wire is that close or a size is not set or not above 0.
 */
export function addJunction(spec, at, sizes = {}, tol = JUNCTION_PICK_TOL_UM) {
  if (missingOf(sizes, JUNCTION_FIELDS).length || JUNCTION_FIELDS.some((key) => !(Number(sizes[key]) > 0))) return null
  const nearest = nearestOnWire(spec, at)
  if (!nearest || nearest.dist > tol) return null
  const next = clone(spec)
  const id = newId(next, 'jj')
  const junctionSizes = Object.fromEntries(JUNCTION_FIELDS.map((key) => [key, Number(sizes[key])]))
  next.junctions.push({ id, name: id, wire: nearest.wire, at: nearest.at, angle: nearest.angle, ...junctionSizes })
  return next
}

/**
 * Adds a pad with the user's sizes.
 *
 * @param {object} spec The circuit spec.
 * @param {number[]} at The pad's notch on the metal edge (um).
 * @param {number|string} dir The pad's direction (degrees).
 * @param {object} [sizes] The pad's sizes from utils/junctionCircuit.js padSizesOf: inset, back, side, shift, cutout
 *   and triangle (um). They are copied as they are.
 * @returns {object} The new spec.
 */
export function addPad(spec, at, dir, sizes = {}) {
  const next = clone(spec)
  next.pads.push({ id: newId(next, 'pad'), at: pt(at), dir: Number(dir), ...JSON.parse(JSON.stringify(sizes)) })
  return next
}

/** Removes a wire and the junctions on it. */
function removeWire(spec, wireId) {
  spec.wires = spec.wires.filter((x) => x.id !== wireId)
  spec.junctions = spec.junctions.filter((x) => x.wire !== wireId)
}

/**
 * Deletes the part of a handle.
 *
 * Deleting a wire, or a point of a two-point wire, deletes the wire and the junctions on it.
 *
 * @param {object} spec The circuit spec.
 * @param {string} key A handle key, or 'wire:<id>'.
 * @returns {object} The new spec.
 */
export function deletePart(spec, key) {
  const next = clone(spec)
  const [kind, id, index] = key.split(':')
  if (kind === 'pad') {
    next.pads = next.pads.filter((x) => x.id !== id)
  } else if (kind === 'jj') {
    next.junctions = next.junctions.filter((x) => x.id !== id)
  } else if (kind === 'wire' || (kind === 'pt' && index === undefined)) {
    removeWire(next, id)
  } else if (kind === 'pt') {
    const wire = next.wires.find((x) => x.id === id)
    if (wire && wire.points.length > 2) wire.points.splice(Number(index), 1)
    else removeWire(next, id)
  }
  return next
}

/**
 * Turns a junction around by 180 degrees.
 *
 * @param {object} spec The circuit spec.
 * @param {string} id The junction's id.
 * @returns {object} The new spec.
 */
export function flipJunction(spec, id) {
  const next = clone(spec)
  const junction = next.junctions.find((x) => x.id === id)
  if (junction) junction.angle = round(((junction.angle || 0) + 180) % 360)
  return next
}

/**
 * Sets one field of a part, for example setPart(spec, 'wire', 'w1', 'width', 3).
 *
 * A pad's cut-out (a ring of points, or null) and triangle (an object, or null) are set as they are, and so is a
 * field that holds text. Any other field is stored as a number.
 *
 * @param {object} spec The circuit spec.
 * @param {string} kind 'pad', 'wire' or 'junction'.
 * @param {string} id The part's id.
 * @param {string} field The field name.
 * @param {*} value The new value.
 * @returns {object} The new spec.
 */
export function setPart(spec, kind, id, field, value) {
  const next = clone(spec)
  let list = next.junctions
  if (kind === 'pad') list = next.pads
  else if (kind === 'wire') list = next.wires
  const part = list.find((x) => x.id === id)
  if (!part) return next
  const keepAsGiven = value === null || typeof value === 'object' || typeof part[field] === 'string'
  // An emptied box changes nothing, and a size that has to be above 0 stays above 0.
  if (!keepAsGiven && (value === '' || (POSITIVE_FIELDS.includes(field) && kind !== 'pad' && !(Number(value) > 0)))) return next
  part[field] = keepAsGiven ? value : Number(value)
  return next
}

/**
 * Returns what the selected handle belongs to.
 *
 * @param {object} spec The circuit spec.
 * @param {string|null} key The handle's key.
 * @returns {{kind: 'pad'|'wire'|'junction', id: string, part: object|undefined}|null}
 */
export function partOf(spec, key) {
  if (!key || !spec) return null
  const [kind, id] = key.split(':')
  if (kind === 'pad') return { kind: 'pad', id, part: spec.pads?.find((x) => x.id === id) }
  if (kind === 'jj') return { kind: 'junction', id, part: spec.junctions?.find((x) => x.id === id) }
  return { kind: 'wire', id, part: spec.wires?.find((x) => x.id === id) }
}
