// Editing operations on a Component Builder definition.
//
// Every operation is pure: it takes a definition (and, where it needs the current geometry, its evaluation) and returns
// a new definition, which the builder keeps in an undo history. Operations that can be refused return { error } instead
// of a definition. Lengths are micrometers and angles degrees.
import polygonClipping from 'polygon-clipping'
import { BOOLEAN_OPS, SITE_FIELDS, attachPinNames, bindingFormulas, bindingTargets, evaluate, withDefaults } from './model.js'
import { bridgePoints } from './corners.js'
import { fmt } from './expr.js'

const NUMBER = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/
// A name of a parameter, pin, side or option: letters, digits and underscores, starting with a letter.
const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/

/**
 * Check whether a formula is a plain number.
 *
 * @param {string | number} t The formula.
 * @returns {boolean} True for a number such as 40, -2.5 or 1e3.
 */
export const isNumberText = (t) => NUMBER.test(String(t))

/** The number after the highest `<prefix><number>` id in `ids`, so a new id never repeats one. */
function nextNumber(prefix, ids) {
  let max = 0
  for (const id of ids) {
    const m = new RegExp(`^${prefix}(\\d+)$`).exec(id)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return max + 1
}

const allPointIds = (d) => d.shapes.flatMap((s) => (s.points ?? []).map((p) => p.id))

/**
 * An id for a new corner.
 *
 * @param {object} d The sketch definition.
 * @param {number} [offset] How many new ids are already handed out, for making several at once.
 * @returns {string} p<number>, after every corner id in use.
 */
export const newPointId = (d, offset = 0) => `p${nextNumber('p', allPointIds(d)) + offset}`
const newShapeId = (d) => `s${nextNumber('s', d.shapes.map((s) => s.id))}`
const newConstraintId = (d) => `k${nextNumber('k', d.constraints.map((c) => c.id))}`

/** `base` followed by the first number from 1 that makes a name not in `existing`. */
function uniqueName(existing, base) {
  const taken = new Set(existing)
  for (let i = 1; ; i++) {
    const name = `${base}${i}`
    if (!taken.has(name)) return name
  }
}

// A name for a new shape: `base` and the first number no shape has yet (shape1, shape2...).
const newShapeName = (d, base) => uniqueName(d.shapes.map((s) => s.name), base)

/**
 * Round a number to a number of decimals.
 *
 * @param {number} v The number.
 * @param {number} [digits] The decimals to keep.
 * @returns {number} The rounded number.
 */
export const round = (v, digits = 4) => Math.round(v * 10 ** digits) / 10 ** digits

/** Twice the signed area of a ring of points ([[x, y], ...], the shoelace sum): positive when it runs counter-clockwise. */
export function twiceArea(pts) {
  let area = 0
  pts.forEach((p, i) => {
    const q = pts[(i + 1) % pts.length]
    area += p[0] * q[1] - q[0] * p[1]
  })
  return area
}

/**
 * Find a corner and the shape it belongs to.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The corner's id.
 * @returns {{ shape: object, index: number, point: object } | null} The shape, the corner's index in it and the corner;
 *   null when there is no such corner.
 */
export function findPoint(d, pid) {
  for (const s of d.shapes) {
    const i = (s.points ?? []).findIndex((p) => p.id === pid)
    if (i >= 0) return { shape: s, index: i, point: s.points[i] }
  }
  return null
}

function mapShape(d, sid, fn) {
  return { ...d, shapes: d.shapes.map((s) => (s.id === sid ? fn(s) : s)) }
}

function mapPoint(d, pid, fn) {
  const mapShapePoints = (s) => {
    if (!s.points?.some((p) => p.id === pid)) return s
    return { ...s, points: s.points.map((p) => (p.id === pid ? fn(p) : p)) }
  }
  return { ...d, shapes: d.shapes.map(mapShapePoints) }
}

// --- adding shapes -----------------------------------------------------------------------------------------------

/**
 * Add a polygon.
 *
 * @param {object} d The sketch definition.
 * @param {number[][]} pts Its corners, [[x, y], ...] in um.
 * @param {string} [layer] Its layer.
 * @returns {{ defn: object, shapeId: string }} The new definition and the polygon's id.
 */
export function addPolygon(d, pts, layer = 'metal') {
  const id = newShapeId(d)
  const base = nextNumber('p', allPointIds(d))
  const shape = {
    id,
    name: newShapeName(d, 'shape'),
    kind: 'polygon',
    layer,
    points: pts.map(([x, y], i) => ({ id: `p${base + i}`, x: fmt(round(x)), y: fmt(round(y)), fillet: '0', chamfer: '0' })),
  }
  return { defn: { ...d, shapes: [...d.shapes, shape] }, shapeId: id }
}

/**
 * Add a rectangle: a polygon whose sides are kept horizontal and vertical by constraints, so dragging a side resizes it.
 *
 * @param {object} d The sketch definition.
 * @param {number} x0 One corner's x (um).
 * @param {number} y0 One corner's y (um).
 * @param {number} x1 The opposite corner's x (um).
 * @param {number} y1 The opposite corner's y (um).
 * @param {string} [layer] Its layer.
 * @returns {{ defn: object, shapeId: string }} The new definition and the rectangle's id.
 */
export function addRect(d, x0, y0, x1, y1, layer = 'metal') {
  const { defn, shapeId } = addPolygon(d, [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], layer)
  const ids = defn.shapes.find((s) => s.id === shapeId).points.map((p) => p.id)
  let out = defn
  const constrain = (type, a, b) => {
    out = { ...out, constraints: [...out.constraints, { id: newConstraintId(out), type, a, b }] }
  }
  constrain('horizontal', ids[0], ids[1])
  constrain('vertical', ids[1], ids[2])
  constrain('horizontal', ids[2], ids[3])
  constrain('vertical', ids[0], ids[3])
  return { defn: out, shapeId }
}

/**
 * Add a circle.
 *
 * @param {object} d The sketch definition.
 * @param {number} cx The center's x (um).
 * @param {number} cy The center's y (um).
 * @param {number} r The radius (um).
 * @param {string} [layer] Its layer.
 * @returns {{ defn: object, shapeId: string }} The new definition and the circle's id.
 */
export function addCircle(d, cx, cy, r, layer = 'metal') {
  const id = newShapeId(d)
  const shape = {
    id,
    name: newShapeName(d, 'circle'),
    kind: 'circle',
    layer,
    cx: fmt(round(cx)),
    cy: fmt(round(cy)),
    r: fmt(round(r)),
  }
  return { defn: { ...d, shapes: [...d.shapes, shape] }, shapeId: id }
}

/** The circle ids a connection joins, as a pair (or null for any other shape). */
export const bridgeEnds = (s) => (s.kind === 'bridge' ? [s.a, s.b] : null)

// The connection that already joins circles a and b (either way round), or undefined.
const joinedBy = (d, a, b) => d.shapes.find((s) => s.kind === 'bridge' && ((s.a === a && s.b === b) || (s.a === b && s.b === a)))

/**
 * Add a tangent connection between two circles.
 *
 * It starts as the straight outer tangents. The style, arc radius or spline angles are changed afterwards with setShape.
 *
 * @param {object} d The sketch definition.
 * @param {string} a The first circle's id.
 * @param {string} b The second circle's id.
 * @param {object} ev The evaluated sketch, for a suggested arc radius.
 * @param {string} [layer] The layer when the two circles are on different ones.
 * @returns {{ defn: object, shapeId: string } | { error: string }} The new definition and the connection's id.
 */
export function addBridge(d, a, b, ev, layer = 'metal') {
  const [ca, cb] = [a, b].map((id) => d.shapes.find((s) => s.id === id))
  if (!ca || !cb || ca.kind !== 'circle' || cb.kind !== 'circle') return { error: 'A connection joins two circles' }
  if (a === b) return { error: 'Pick two different circles' }
  const taken = joinedBy(d, a, b)
  if (taken) return { error: `${ca.name} and ${cb.name} are already joined (${taken.name})` }
  const id = newShapeId(d)
  const shape = {
    id,
    name: newShapeName(d, 'connection'),
    kind: 'bridge',
    layer: ca.layer === cb.layer ? ca.layer : layer,
    a,
    b,
    style: 'straight',
    curve: 'concave',
    radius: fmt(suggestRadius(ev, a, b)),
    angle: '60',
    angle_b: '60',
    tension: '1',
  }
  return { defn: { ...d, shapes: [...d.shapes, shape] }, shapeId: id }
}

/**
 * Check whether a selection can be joined with addBridge.
 *
 * @param {object} d The sketch definition.
 * @param {Set<string>} ids The selected shape ids.
 * @returns {{ ok: boolean, a?: string, b?: string, reason?: string, existing?: string }} { ok, a, b } for two circles
 *   that are not joined yet; otherwise { ok: false, reason } (no reason when the selection is not two shapes at all),
 *   with `existing` the connection when they are joined already.
 */
export function connectable(d, ids) {
  if (ids.size !== 2) return { ok: false }
  const [a, b] = [...ids]
  const shapes = [a, b].map((id) => d.shapes.find((s) => s.id === id))
  if (shapes.some((s) => s?.kind !== 'circle')) return { ok: false, reason: 'Only two circles can be connected' }
  const taken = joinedBy(d, a, b)
  if (taken) return { ok: false, reason: `Already joined by ${taken.name}`, existing: taken.id }
  return { ok: true, a, b }
}

/**
 * Add copies of a shape, each one step on from the last.
 *
 * Count and step are formulas, so the number of fingers of an interdigital capacitor can be a parameter.
 *
 * @param {object} d The sketch definition.
 * @param {string} of The shape to copy: a polygon, path, circle or connection.
 * @param {object} [options]
 * @param {string} [options.count] How many in all; the shape itself is the first.
 * @param {string | null} [options.dx] The step in x (um); null for one that clears the shape.
 * @param {string} [options.dy] The step in y (um).
 * @param {object | null} [ev] The evaluated sketch, for the step that clears the shape.
 * @returns {{ defn: object, shapeId: string } | { error: string }} The new definition and the repeat's id.
 */
export function addRepeat(d, of, { count = '3', dx = null, dy = '0' } = {}, ev = null) {
  const src = d.shapes.find((s) => s.id === of)
  if (!src) return { error: 'Pick the shape to repeat' }
  if (src.kind === 'repeat') return { error: 'A repeat repeats a shape, not another repeat' }
  // Without a step given, use one that clears the shape: twice its width, or 20 um for a shape with no width.
  let step = dx
  if (step === null) {
    const e = ev?.shapes.find((s) => s.id === of)
    const pts = e?.polygon ?? e?.outline ?? []
    const xs = pts.map((p) => p[0])
    step = xs.length ? fmt(round((Math.max(...xs) - Math.min(...xs)) * 2 || 20)) : '20'
  }
  const id = newShapeId(d)
  const shape = { id, name: newShapeName(d, `${src.name}_copies`), kind: 'repeat', layer: src.layer, of, count, dx: step, dy }
  return { defn: { ...d, shapes: [...d.shapes, shape] }, shapeId: id }
}

/**
 * Suggest an arc radius that works for two circles: the smallest one that does not close the neck, with some room.
 *
 * Radii are tried from half the smaller circle up in steps of 25 %, and the first that works is given 30 % more.
 *
 * @param {object} ev The evaluated sketch.
 * @param {string} a The first circle's id.
 * @param {string} b The second circle's id.
 * @returns {number} The radius (um); 30 when there is none.
 */
export function suggestRadius(ev, a, b) {
  const [ca, cb] = [a, b].map((id) => ev?.shapes.find((s) => s.id === id))
  if (!ca || !cb) return 30
  const ends = [[ca.cx, ca.cy, ca.r], [cb.cx, cb.cy, cb.r]]
  for (let r = Math.max(5, Math.min(ca.r, cb.r) / 2); r < 1e6; r *= 1.25) {
    try {
      bridgePoints(ends[0], ends[1], { style: 'arc', radius: r })
      return round(r * 1.3, 2)
    } catch {
      // too small: try a larger one
    }
  }
  return 30
}

/**
 * Add a path: a centerline with a width.
 *
 * @param {object} d The sketch definition.
 * @param {number[][]} pts The centerline's points, [[x, y], ...] in um.
 * @param {number} [width] The width (um).
 * @param {string} [layer] Its layer.
 * @returns {{ defn: object, shapeId: string }} The new definition and the path's id.
 */
export function addPath(d, pts, width = 10, layer = 'metal') {
  const { defn, shapeId } = addPolygon(d, pts, layer)
  return {
    defn: mapShape(defn, shapeId, (s) => ({ ...s, kind: 'path', width: fmt(width), name: newShapeName(d, 'path') })),
    shapeId,
  }
}

// --- editing shapes ----------------------------------------------------------------------------------------------

/**
 * Change fields of a shape.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The shape's id.
 * @param {object} patch The fields to set.
 * @returns {object} The new definition.
 */
export function setShape(d, sid, patch) {
  return mapShape(d, sid, (s) => ({ ...s, ...patch }))
}

/**
 * Set one field of a corner, such as its x formula.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The corner's id.
 * @param {string} field The field: x, y, fillet or chamfer.
 * @param {string} text The new formula.
 * @returns {object} The new definition.
 */
export function setPointField(d, pid, field, text) {
  return mapPoint(d, pid, (p) => ({ ...p, [field]: text }))
}

/**
 * Round or cut one corner.
 *
 * A corner has a fillet or a chamfer, not both, so setting one to a size clears the other.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The corner's id.
 * @param {'fillet' | 'chamfer'} kind Which to set.
 * @param {string | number} size The size as a number or formula (um); '' or 0 clears it.
 * @returns {object} The new definition.
 */
export function setCorner(d, pid, kind, size) {
  const text = size === '' || size === null || size === undefined ? '0' : String(size)
  const other = kind === 'fillet' ? 'chamfer' : 'fillet'
  const clearing = isNumberText(text) && Number(text) === 0
  return mapPoint(d, pid, (p) => ({ ...p, [kind]: text, [other]: clearing ? p[other] : '0' }))
}

/**
 * Check whether a corner is rounded or cut.
 *
 * @param {object} p The corner.
 * @returns {boolean} True for a fillet or chamfer that is not a plain 0; a formula counts, whatever it gives now.
 */
export function isRounded(p) {
  const on = (t) => !(isNumberText(String(t ?? '0')) && Number(t ?? 0) === 0)
  return on(p.fillet) || on(p.chamfer)
}

/**
 * Make corners sharp again: no fillet and no chamfer.
 *
 * A parameter that drove them stays, driving nothing there.
 *
 * @param {object} d The sketch definition.
 * @param {string[]} pids The corners' ids.
 * @returns {object} The new definition.
 */
export function clearCorners(d, pids) {
  const ids = new Set(pids)
  let out = d
  for (const s of d.shapes) {
    for (const p of s.points ?? []) {
      if (ids.has(p.id) && isRounded(p)) out = mapPoint(out, p.id, (q) => ({ ...q, fillet: '0', chamfer: '0' }))
    }
  }
  return out
}

/**
 * Round or cut every corner of a shape alike.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The shape's id.
 * @param {'fillet' | 'chamfer'} kind Which to set.
 * @param {string | number} size The size as a number or formula (um).
 * @returns {object} The new definition.
 */
export function setAllCorners(d, sid, kind, size) {
  let out = d
  for (const p of d.shapes.find((s) => s.id === sid)?.points ?? []) out = setCorner(out, p.id, kind, size)
  return out
}

/**
 * Split an edge with a new corner.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The shape's id.
 * @param {number} index The edge runs from corner `index` to the next.
 * @param {number} x The new corner's x (um).
 * @param {number} y The new corner's y (um).
 * @returns {{ defn: object, pointId: string }} The new definition and the corner's id.
 */
export function insertPoint(d, sid, index, x, y) {
  const id = newPointId(d)
  return {
    defn: mapShape(d, sid, (s) => {
      const pts = [...s.points]
      pts.splice(index + 1, 0, { id, x: fmt(round(x)), y: fmt(round(y)), fillet: '0', chamfer: '0' })
      return { ...s, points: pts }
    }),
    pointId: id,
  }
}

/**
 * Remove a corner. A polygon keeps at least three, a path two. Constraints on it go, freezing what they drove.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {string} pid The corner's id.
 * @returns {{ defn: object } | { error: string }} The new definition, or why the corner cannot go.
 */
export function deletePoint(d, ev, pid) {
  const found = findPoint(d, pid)
  if (!found) return { error: `No point ${pid}` }
  const min = found.shape.kind === 'polygon' ? 3 : 2
  if (found.shape.points.length <= min) return { error: `A ${found.shape.kind} needs at least ${min} points` }
  const { defn } = dropConstraints(d, ev, (c) => c.a === pid || c.b === pid)
  return { defn: keepRounds(mapShape(defn, found.shape.id, (s) => ({ ...s, points: s.points.filter((p) => p.id !== pid) }))) }
}

/**
 * Remove a shape with what is built on it.
 *
 * An attachment or a boolean goes on its own: its shapes (and an attachment's pins) stay and are drawn as they are.
 * A circle takes the connections that join it, and any shape its repeats. An attachment loses the shape, and goes with
 * its last one.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch, for freezing what the shape's constraints drove.
 * @param {string} sid The shape's id.
 * @returns {object} The new definition.
 */
export function deleteShape(d, ev, sid) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s) return d
  if (s.kind === 'attach' || s.kind === 'boolean') return prune(d, new Set([sid]))
  const ids = new Set((s.points ?? []).map((p) => p.id))
  const { defn } = dropConstraints(d, ev, (c) => ids.has(c.a) || ids.has(c.b))
  const builtOn = (x) => (x.kind === 'bridge' && (x.a === sid || x.b === sid)) || (x.kind === 'repeat' && x.of === sid)
  const gone = new Set([sid, ...defn.shapes.filter(builtOn).map((x) => x.id)])
  return prune(defn, gone)
}

/** A shape with the shapes `gone` taken out of what it combines or places. */
function withoutMembers(x, gone) {
  if (x.kind === 'attach') return { ...x, of: x.of.filter((o) => !gone.has(o)) }
  if (x.kind === 'boolean') return { ...x, a: x.a.filter((o) => !gone.has(o)), b: x.b.filter((o) => !gone.has(o)) }
  return x
}

/**
 * The definition without the shapes `gone`.
 *
 * Attachments and booleans lose them. An attachment with no shape left goes, and so does a boolean with nothing left
 * in A (what was in its B is drawn on its own again), and so on up. `gone` grows with what goes.
 */
function prune(d, gone) {
  let shapes = d.shapes
  for (let n = -1; n !== gone.size; ) {
    n = gone.size
    shapes = shapes.filter((x) => !gone.has(x.id)).map((x) => withoutMembers(x, gone))
    for (const x of shapes) {
      if ((x.kind === 'attach' && !x.of.length) || (x.kind === 'boolean' && !x.a.length)) gone.add(x.id)
    }
  }
  return keepRounds({ ...d, shapes })
}

/** A formula moved by `delta` (um): a number shifts, a formula gets the offset added. */
function shiftedText(text, delta) {
  if (!delta) return text
  if (isNumberText(text)) return fmt(round(Number(text) + delta))
  return `(${text}) ${delta < 0 ? '-' : '+'} ${fmt(round(Math.abs(delta)))}`
}

/**
 * Move a whole shape. Numbers shift and formulas get the offset added.
 *
 * Coordinates a constraint drives follow what drives them. Connections, repeats, attachments and booleans follow their
 * circles or shapes, so they are left as they are.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The shape's id.
 * @param {number} dx The move in x (um).
 * @param {number} dy The move in y (um).
 * @returns {object} The new definition.
 */
export function translateShape(d, sid, dx, dy) {
  const shift = shiftedText
  const driven = drivenSet(d)
  // A dimension that keeps its middle, with both ends in this shape: the middle moves with it.
  const own = new Set((d.shapes.find((s) => s.id === sid)?.points ?? []).map((p) => p.id))
  const keepsMiddleInShape = (c) => c.type === 'distance' && c.mid !== undefined && c.mid !== null && own.has(c.a) && own.has(c.b)
  d = {
    ...d,
    constraints: d.constraints.map((c) => (keepsMiddleInShape(c) ? { ...c, mid: shift(c.mid, c.axis === 'x' ? dx : dy) } : c)),
  }
  return mapShape(d, sid, (s) => {
    if (s.kind === 'circle') return { ...s, cx: shift(s.cx, dx), cy: shift(s.cy, dy) }
    if (s.kind === 'bridge' || s.kind === 'repeat' || s.kind === 'attach' || s.kind === 'boolean') return s
    return {
      ...s,
      points: s.points.map((p) => ({
        ...p,
        x: driven.has(`${p.id}:x`) ? p.x : shift(p.x, dx),
        y: driven.has(`${p.id}:y`) ? p.y : shift(p.y, dy),
      })),
    }
  })
}

// --- copies ------------------------------------------------------------------------------------------------------

/** The shapes a shape is built from: what a boolean combines, an attachment places, a connection joins or a repeat copies. */
function membersOf(s) {
  if (s.kind === 'boolean') return [...s.a, ...s.b]
  if (s.kind === 'attach') return s.of
  if (s.kind === 'bridge') return [s.a, s.b]
  if (s.kind === 'repeat') return [s.of]
  return []
}

/**
 * List the shapes some shapes need to be drawn on their own.
 *
 * These are the shapes themselves, what a boolean combines and an attachment places, the circles a connection joins and
 * the shape a repeat repeats, all the way down.
 *
 * @param {object} d The sketch definition.
 * @param {string[]} sids The shapes' ids.
 * @returns {string[]} The ids, in the order of the definition.
 */
export function copySet(d, sids) {
  const byId = new Map(d.shapes.map((s) => [s.id, s]))
  const needed = new Set()
  const add = (id) => {
    const s = byId.get(id)
    if (!s || needed.has(id)) return
    needed.add(id)
    for (const member of membersOf(s)) add(member)
  }
  for (const id of sids) add(id)
  return d.shapes.filter((s) => needed.has(s.id)).map((s) => s.id)
}

/**
 * Add copies of shapes from one definition to another, moved by an offset.
 *
 * The target is the same definition to duplicate, or another to paste into. Each copy gets ids and a name of its own
 * (<name>_copy1...), and what the shapes need comes along (copySet). The constraints among their corners are copied, and
 * formulas that use a copied corner (p3x) use the copy's. A corner placed by a corner that is not copied keeps where it
 * is now, then moves by the offset. Parameters the copies use that `d` does not have are added. An attachment's copy
 * gets an option of its own and no pins, since pins are not copied.
 *
 * @param {object} d The definition the copies go into.
 * @param {object} src The definition they come from.
 * @param {object} srcEv The evaluation of `src`.
 * @param {string[]} sids The shapes to copy.
 * @param {number} [dx] The move in x (um).
 * @param {number} [dy] The move in y (um).
 * @returns {{ defn: object, shapeIds: string[], all: string[] } | { error: string }} The new definition, the copies of
 *   `sids` and every copy made.
 */
export function copyShapes(d, src, srcEv, sids, dx = 0, dy = 0) {
  const ids = copySet(src, sids)
  if (!ids.length) return { error: 'Select the shapes to copy' }
  const shapes = src.shapes.filter((s) => ids.includes(s.id))
  // New ids for the shapes, corners and constraints.
  const sidMap = new Map()
  const pidMap = new Map()
  let work = d
  for (const s of shapes) {
    const nid = newShapeId(work)
    sidMap.set(s.id, nid)
    // A placeholder shape holds the id while the next ones are numbered.
    work = { ...work, shapes: [...work.shapes, { id: nid, name: '', kind: 'polygon', points: [] }] }
  }
  const firstPoint = nextNumber('p', allPointIds(d))
  shapes.flatMap((s) => s.points ?? []).forEach((p, i) => pidMap.set(p.id, `p${firstPoint + i}`))
  const ref = (re) => (text) => String(text).replace(re, (m, pid, axis) => (pidMap.has(pid) ? `${pidMap.get(pid)}${axis}` : m))
  const remap = ref(/(?<![A-Za-z0-9_])(p\d+)([xy])(?![A-Za-z0-9_])/g)
  // The constraints that stay inside the copies. A corner placed from outside them keeps its value.
  const inside = (c) => pidMap.has(c.a) && (c.b === undefined || c.b === null || pidMap.has(c.b))
  const kept = src.constraints.filter(inside)
  const frozen = new Map() // "pid:axis" -> number, for a coordinate set by a constraint from a corner not copied
  for (const c of src.constraints) {
    if (inside(c)) continue
    for (const [p, axis] of bindingTargets(c)) {
      const xy = srcEv?.points?.[p]
      if (pidMap.has(p) && xy) frozen.set(`${p}:${axis}`, fmt(round(xy[axis === 'x' ? 0 : 1])))
    }
  }
  const names = new Set(d.shapes.map((s) => s.name))
  const nameOf = (s) => {
    const n = uniqueName([...names], `${s.name}_copy`)
    names.add(n)
    return n
  }
  const options = new Set(d.shapes.filter((s) => s.kind === 'attach').map((s) => s.option))
  const copies = shapes.map((s) => {
    const c = { ...s, id: sidMap.get(s.id), name: nameOf(s) }
    if (s.points) {
      c.points = s.points.map((p) => ({
        ...p,
        id: pidMap.get(p.id),
        x: frozen.get(`${p.id}:x`) ?? p.x,
        y: frozen.get(`${p.id}:y`) ?? p.y,
      }))
    }
    if (s.kind === 'boolean') {
      Object.assign(c, { a: s.a.map((o) => sidMap.get(o)), b: s.b.map((o) => sidMap.get(o)) })
      if (s.rounds) c.rounds = s.rounds.map((r) => ({ ...r, at: pidMap.get(r.at) ?? r.at }))
    }
    if (s.kind === 'attach') {
      const option = options.has(`${c.name}_sides`) ? uniqueName([...options], `${c.name}_sides`) : `${c.name}_sides`
      options.add(option)
      Object.assign(c, { of: s.of.map((o) => sidMap.get(o)), pins: [], option })
    }
    if (s.kind === 'bridge') Object.assign(c, { a: sidMap.get(s.a), b: sidMap.get(s.b) })
    if (s.kind === 'repeat') c.of = sidMap.get(s.of)
    return c
  })
  const constraints = []
  let next = nextNumber('k', d.constraints.map((k) => k.id))
  for (const k of kept) {
    const n = { ...k, id: `k${next++}`, a: pidMap.get(k.a) }
    if (k.b !== undefined && k.b !== null) n.b = pidMap.get(k.b)
    // A dimension that keeps its middle moves its middle with it.
    if (n.type === 'distance' && n.mid !== undefined && n.mid !== null) {
      const delta = n.axis === 'x' ? dx : dy
      if (delta) n.mid = shiftedText(n.mid, delta)
    }
    constraints.push(n)
  }
  const mini = eachFormula({ params: [], pins: [], shapes: copies, constraints }, remap)
  let out = { ...d, shapes: [...d.shapes, ...mini.shapes] }
  // Moved by the offset: the coordinates of their own. Those the copied constraints drive follow what drives them.
  for (const s of mini.shapes) out = translateShape(out, s.id, dx, dy)
  out = { ...out, constraints: [...out.constraints, ...mini.constraints] }
  // The parameters they use, from where they were copied, including those used only through other added parameters.
  const have = new Set(out.params.map((p) => p.name))
  const used = (p) => paramUses({ ...out, params: [] }, p.name) > 0
  const needed = src.params.filter((p) => !have.has(p.name))
  const more = []
  for (let added = true; added; ) {
    added = false
    for (const p of needed) {
      if (more.includes(p)) continue
      const viaParams = more.some((q) => typeof q.value === 'string' && nameRe(p.name).test(q.value))
      if (used(p) || viaParams) {
        more.push(p)
        added = true
      }
    }
  }
  if (more.length) out = { ...out, params: [...out.params, ...src.params.filter((p) => more.includes(p))] }
  return { defn: out, shapeIds: sids.filter((id) => sidMap.has(id)).map((id) => sidMap.get(id)), all: [...sidMap.values()] }
}

/**
 * Duplicate shapes in the same definition, moved by an offset (see copyShapes).
 *
 * @param {object} d The sketch definition.
 * @param {object} ev Its evaluation.
 * @param {string[]} sids The shapes to copy.
 * @param {number} [dx] The move in x (um).
 * @param {number} [dy] The move in y (um).
 * @returns {{ defn: object, shapeIds: string[], all: string[] } | { error: string }} As copyShapes.
 */
export function duplicateShapes(d, ev, sids, dx = 10, dy = -10) {
  return copyShapes(d, d, ev, sids, dx, dy)
}

// --- parameters --------------------------------------------------------------------------------------------------

/**
 * Add a parameter.
 *
 * @param {object} d The sketch definition.
 * @param {string} name Its name: letters, digits and underscores, starting with a letter.
 * @param {number | string} value Its value or formula.
 * @param {object} [extra] More fields, which override the defaults (unit 'um', exposed).
 * @returns {{ defn: object } | { error: string }} The new definition, or why the name cannot be used.
 */
export function addParam(d, name, value, extra = {}) {
  if (!IDENT.test(name)) return { error: 'A parameter name uses letters, digits and underscores and starts with a letter' }
  if (d.params.some((p) => p.name === name)) return { error: `There is already a parameter named ${name}` }
  return { defn: { ...d, params: [...d.params, { name, value, unit: 'um', exposed: true, label: '', metal_default: null, ...extra }] } }
}

/**
 * Change fields of a parameter.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The parameter.
 * @param {object} patch The fields to set.
 * @returns {object} The new definition.
 */
export function setParam(d, name, patch) {
  return { ...d, params: d.params.map((p) => (p.name === name ? { ...p, ...patch } : p)) }
}

/**
 * A regular expression for a name as a whole word of a formula, not part of a longer name.
 *
 * It finds pad_w in "pad_w/2" but not in "pad_width".
 *
 * @param {string} name The name.
 * @param {string} [flags] Regular expression flags.
 * @returns {RegExp} The expression.
 */
export const nameRe = (name, flags = '') => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, flags)
const wordRe = (name) => nameRe(name, 'g')

/** A shape with each of its formulas put through `apply`. */
function shapeFormulas(s, apply) {
  if (s.kind === 'bridge') {
    return { ...s, radius: apply(s.radius), angle: apply(s.angle), angle_b: apply(s.angle_b), tension: apply(s.tension) }
  }
  if (s.kind === 'repeat') return { ...s, count: apply(s.count), dx: apply(s.dx), dy: apply(s.dy) }
  if (s.kind === 'attach') {
    const siteFormulas = (x) => ({ ...x, ...Object.fromEntries(SITE_FIELDS.map((f) => [f, apply(x[f] ?? '0')])) })
    // The first side is the drawing itself and has no formulas.
    return { ...s, sites: s.sites.map((x, i) => (i === 0 ? x : siteFormulas(x))) }
  }
  if (s.kind === 'circle') return { ...s, cx: apply(s.cx), cy: apply(s.cy), r: apply(s.r) }
  if (s.kind === 'boolean') {
    if (!s.rounds) return { ...s }
    return { ...s, rounds: s.rounds.map((r) => ({ ...r, r: apply(r.r) })) }
  }
  const width = s.kind === 'path' ? { width: apply(s.width) } : {}
  return {
    ...s,
    ...width,
    points: s.points.map((p) => ({ ...p, x: apply(p.x), y: apply(p.y), fillet: apply(p.fillet), chamfer: apply(p.chamfer) })),
  }
}

/** Every formula in the definition put through fn (text -> text), for rewriting names. */
function eachFormula(d, fn) {
  let out = d
  const apply = (text) => fn(String(text))
  out = { ...out, params: out.params.map((p) => (typeof p.value === 'string' ? { ...p, value: apply(p.value) } : p)) }
  out = {
    ...out,
    shapes: out.shapes.map((s) => shapeFormulas(s, apply)),
    pins: out.pins.map((p) => ({ ...p, x: apply(p.x), y: apply(p.y), angle: apply(p.angle), width: apply(p.width) })),
    constraints: out.constraints.map((c) => {
      const n = { ...c }
      for (const f of ['value', 'angle', 'about', 'mid']) {
        if (f in n && n[f] !== null && n[f] !== undefined) n[f] = apply(n[f])
      }
      return n
    }),
  }
  return out
}

/** An attachment with parameter `from` renamed `to` in its own parameters and in the values on its sides. */
function renameOwn(s, from, to) {
  const renameKey = ([k, v]) => [k === from ? to : k, v]
  const renameValues = (x) => {
    if (!x.values || !(from in x.values)) return x
    return { ...x, values: Object.fromEntries(Object.entries(x.values).map(renameKey)) }
  }
  return { ...s, own: s.own.map((q) => (q === from ? to : q)), sites: s.sites.map(renameValues) }
}

/**
 * Rename a parameter everywhere it is used.
 *
 * @param {object} d The sketch definition.
 * @param {string} from The current name.
 * @param {string} to The new name.
 * @returns {{ defn: object } | { error: string }} The new definition, or why the name cannot be used.
 */
export function renameParam(d, from, to) {
  if (from === to) return { defn: d }
  if (!IDENT.test(to)) return { error: 'A parameter name uses letters, digits and underscores and starts with a letter' }
  if (d.params.some((p) => p.name === to)) return { error: `There is already a parameter named ${to}` }
  const re = wordRe(from)
  const renamed = eachFormula(d, (t) => t.replace(re, to))
  // An attachment's parameter of each side's own, and its values on the sides, follow the new name.
  const shapes = renamed.shapes.map((s) => (s.kind === 'attach' && (s.own ?? []).includes(from) ? renameOwn(s, from, to) : s))
  const params = renamed.params.map((p) => (p.name === from ? { ...p, name: to } : p))
  return { defn: withTaperName({ ...renamed, shapes, params }, TAPER_PARAM_ROLES, from, to) }
}

// A route taper's `taper` says which parameter holds each size and which pin is each end. It follows a parameter or
// pin that is renamed, and forgets one that is deleted.
export const TAPER_PARAM_ROLES = ['trace_width_start', 'trace_gap_start', 'trace_width_end', 'trace_gap_end', 'length']
export const TAPER_PIN_ROLES = ['pin_start', 'pin_end']

/** A definition whose taper roles in `roles` that named `from` now name `to` ('' to forget it). */
function withTaperName(d, roles, from, to) {
  if (!d.taper || !roles.some((r) => d.taper[r] === from)) return d
  return { ...d, taper: Object.fromEntries(Object.entries(d.taper).map(([r, v]) => [r, roles.includes(r) && v === from ? to : v])) }
}

/**
 * Count the formulas that use a parameter.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The parameter.
 * @returns {number} How many formulas name it.
 */
export function paramUses(d, name) {
  const re = wordRe(name)
  let count = 0
  eachFormula(d, (t) => {
    if (re.test(t)) count += 1
    // A global expression keeps its position between test() calls.
    re.lastIndex = 0
    return t
  })
  return count
}

/**
 * Delete a parameter no formula uses.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The parameter.
 * @returns {{ defn: object } | { error: string }} The new definition, or how many formulas still use it.
 */
export function deleteParam(d, name) {
  const uses = paramUses(d, name)
  if (uses) return { error: `${name} is used in ${uses} formula${uses > 1 ? 's' : ''}; change those first` }
  // The attachments drop it from their own values too.
  const shapes = d.shapes.map((s) => (s.kind === 'attach' && (s.own ?? []).includes(name) ? withoutOwn(s, name) : s))
  return { defn: withTaperName({ ...d, shapes, params: d.params.filter((p) => p.name !== name) }, TAPER_PARAM_ROLES, name, '') }
}

const withoutOwn = (a, q) => ({
  ...a,
  own: (a.own ?? []).filter((x) => x !== q),
  sites: a.sites.map((x) => {
    if (!x.values || !(q in x.values)) return x
    const { [q]: _gone, ...rest } = x.values
    return { ...x, values: rest }
  }),
})

// --- constraints -------------------------------------------------------------------------------------------------

/**
 * Every coordinate a constraint drives.
 *
 * @param {object} d The sketch definition.
 * @returns {Set<string>} "point:axis" entries.
 */
export const drivenSet = (d) => new Set(d.constraints.flatMap((c) => bindingTargets(c).map(([p, a]) => `${p}:${a}`)))

/**
 * Check whether a constraint drives a corner's coordinate.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The corner's id.
 * @param {'x' | 'y'} axis The coordinate.
 * @returns {boolean} True when a constraint sets it.
 */
export function isDriven(d, pid, axis) {
  return drivenSet(d).has(`${pid}:${axis}`)
}

/**
 * Check whether a corner is fixed, so nothing moves it.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The corner's id.
 * @returns {boolean} True for a fixed corner.
 */
export function isFixed(d, pid) {
  return d.constraints.some((c) => c.type === 'fixed' && c.a === pid)
}

const samePair = (c, a, b) => (c.a === a && c.b === b) || (c.a === b && c.b === a)
const sameKind = (c, k) => c.type === k.type && (c.type !== 'distance' || c.axis === k.axis)

// The sign of b - a along `axis`, as a length's dir ('1' when they are level).
const dirOf = (ev, a, b, axis) => {
  const i = axis === 'x' ? 0 : 1
  return (ev.points[b]?.[i] ?? 0) - (ev.points[a]?.[i] ?? 0) < -1e-12 ? '-1' : '1'
}

/**
 * Whether a new constraint on a and b must be turned round to drive a, as the pair's existing constraints do.
 *
 * That is the case for a length on a pair tied already the other way round (b drives a), or an upright or level
 * constraint on a pair with a length that way round. Otherwise the two would go round in a circle.
 */
function mustTurn(d, type, a, b) {
  if (d.constraints.some((k) => samePair(k, a, b) && k.b === b)) return false
  const drivesA = d.constraints.filter((k) => samePair(k, a, b) && k.b === a)
  if (type === 'length') return drivesA.length > 0
  return (type === 'horizontal' || type === 'vertical') && drivesA.some((k) => k.type === 'length')
}

/**
 * Add a constraint.
 *
 * Each constraint drives coordinates of its second point, and a coordinate is driven once. Constraints that do not fight
 * stack. A length between two points already held upright (or level, or a distance apart along one axis) drives only the
 * coordinate left free, with what is left of the length. An upright, level or distance constraint added to a pair with a
 * length makes that length give up the coordinate. The same constraint twice, or one that would set a coordinate already
 * set, is refused.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The current evaluation; distance and length constraints start from the current geometry.
 * @param {object} spec The constraint: { type, a, b, axis, value, angle, about } as the type needs.
 * @returns {{ defn: object, id: string } | { error: string }} The new definition and the constraint's id, or why it is
 *   refused.
 */
export function addConstraint(d, ev, spec) {
  const { type } = spec
  let { a, b } = spec
  if (!findPoint(d, a) || (type !== 'fixed' && !findPoint(d, b))) return { error: 'Pick existing points' }
  if (type !== 'fixed' && a === b) return { error: 'Pick two different points' }
  if (type !== 'fixed') {
    const twin = d.constraints.find((k) => samePair(k, a, b) && sameKind(k, { type, axis: spec.axis ?? 'x' }))
    if (twin) return { error: `${a} and ${b} already have a ${type}${type === 'distance' ? ` along ${twin.axis}` : ''} constraint (${twin.id})` }
  }
  if (mustTurn(d, type, a, b)) {
    const turnedFrom = a
    a = b
    b = turnedFrom
    if (spec.angle !== undefined) {
      const angle = isNumberText(spec.angle) ? fmt(round(Number(spec.angle) + 180)) : `(${spec.angle}) + 180`
      spec = { ...spec, angle }
    }
  }
  const c = { id: newConstraintId(d), type, a }
  if (type !== 'fixed') c.b = b
  const pa = ev.points[a]
  const pb = ev.points[b]
  if (type === 'symmetric') Object.assign(c, { axis: spec.axis ?? 'y', about: spec.about ?? '0' })
  if (type === 'distance') {
    c.axis = spec.axis ?? 'x'
    const k = c.axis === 'x' ? 0 : 1
    c.value = spec.value ?? fmt(round(pa && pb ? pb[k] - pa[k] : 0))
  }
  if (type === 'length') {
    c.value = spec.value ?? fmt(round(pa && pb ? Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) : 0))
    c.angle = spec.angle ?? fmt(round(pa && pb ? (Math.atan2(pb[1] - pa[1], pb[0] - pa[0]) * 180) / Math.PI : 0))
  }
  if (type === 'fixed' && d.constraints.some((k) => k.type === 'fixed' && k.a === a)) return { error: `${a} is already fixed` }
  const by = (p, ax) => d.constraints.find((k) => bindingTargets(k).some(([q, x]) => q === p && x === ax))
  let base = d
  if (type === 'length') {
    // With b's x or y set by something else, the length sets the other one.
    const held = ['x', 'y'].filter((ax) => by(b, ax))
    if (held.length === 1) {
      c.axis = held[0] === 'x' ? 'y' : 'x'
      c.dir = dirOf(ev, a, b, c.axis)
      delete c.angle
    }
  } else {
    // A full length on the point this one drives gives up the coordinate it wants, so each sets one coordinate.
    const wants = bindingTargets(c)
    if (wants.length === 1) {
      const [[p, ax]] = wants
      const k = by(p, ax)
      if (k && k.type === 'length' && !k.axis) {
        const axis = ax === 'x' ? 'y' : 'x'
        const { angle: _angle, ...rest } = k
        base = { ...d, constraints: d.constraints.map((x) => (x.id === k.id ? { ...rest, axis, dir: dirOf(ev, k.a, k.b, axis) } : x)) }
      }
    }
  }
  const owner = (p, ax) => base.constraints.find((k) => bindingTargets(k).some(([q, x]) => q === p && x === ax))
  const clash = bindingTargets(c).find(([p, ax]) => owner(p, ax))
  if (clash) {
    const k = owner(...clash)
    return { error: `${clash[0]}.${clash[1]} is already driven by another constraint (${k.type} ${k.id}${k.b !== clash[0] ? '' : ` from ${k.a}`})` }
  }
  const loop = wouldLoop(base, c)
  if (loop) return { error: `That would make the points depend on each other in a circle (${loop})` }
  return { defn: { ...base, constraints: [...base.constraints, c] }, id: c.id }
}

/**
 * Whether constraint `c` would make a coordinate depend on itself.
 *
 * It is checked coordinate by coordinate (a corner's x following another's while that one's y follows the first is no
 * loop) and through the formulas the corners are placed by too. Returns the chain that goes round, or null.
 */
function wouldLoop(d, c) {
  if (c.type === 'fixed') return null
  const loops = (dd) => evaluate(dd).errors.map((e) => String(e.message ?? e)).filter((m) => /depends on itself/.test(m))
  const before = new Set(loops(d))
  const added = loops({ ...d, constraints: [...d.constraints, c] }).find((m) => !before.has(m))
  return added ? added.replace(/^This formula depends on itself [(]through (.*)[)]$/, '$1') : null
}

/**
 * Remove constraints. The coordinates they drove keep the values they had.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch, for those values.
 * @param {function(object): boolean} test Picks the constraints to remove.
 * @returns {{ defn: object, dropped: object[] }} The new definition and the removed constraints.
 */
export function dropConstraints(d, ev, test) {
  const dropped = d.constraints.filter(test)
  if (!dropped.length) return { defn: d, dropped }
  let out = { ...d, constraints: d.constraints.filter((c) => !test(c)) }
  for (const c of dropped) {
    for (const [pid, axis] of bindingTargets(c)) {
      const xy = ev.points[pid]
      if (xy && findPoint(out, pid)) out = setPointField(out, pid, axis, fmt(round(xy[axis === 'x' ? 0 : 1])))
    }
  }
  return { defn: out, dropped }
}

/**
 * Which end of a distance dimension stays put when its value changes.
 *
 * @param {object} c The distance constraint.
 * @returns {string} One of its points, or 'mid' when the middle stays and both ends move by half.
 */
export const distanceKeep = (c) => (c.mid !== undefined && c.mid !== null ? 'mid' : c.a)

const negText = (t) => (IDENT.test(String(t)) || isNumberText(t) ? `-${t}`.replace(/^--/, '') : `-(${t})`)

/**
 * Make a corner's coordinate its own to set.
 *
 * A coordinate copied from another point (the other end of a level or upright side) is turned around, so this point is
 * the one that sets it and can be moved. Returns { defn } or { error }.
 */
function freeAxis(d, pid, axis) {
  if (isFixed(d, pid)) return { error: `${pid} is fixed` }
  const k = d.constraints.find((c) => bindingTargets(c).some(([p, a]) => p === pid && a === axis))
  if (!k) return { defn: d }
  const copies = (axis === 'y' && k.type === 'horizontal') || (axis === 'x' && k.type === 'vertical')
  if (!copies || isDriven(d, k.a, axis)) return { error: `${pid} ${axis} is set by another constraint (${k.id})` }
  const from = findPoint(d, k.a).point[axis]
  const out = { ...d, constraints: d.constraints.map((c) => (c.id === k.id ? { ...c, a: pid, b: k.a } : c)) }
  return { defn: setPointField(out, pid, axis, from) }
}

/**
 * Set which end of a distance dimension stays put when its value changes.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {string} id The distance constraint's id.
 * @param {string} keep One of its two points (the other moves), or 'mid' (the middle stays and both ends move by half).
 * @returns {{ defn: object } | { error: string }} The new definition, or why that end cannot be kept.
 */
export function setDistanceKeep(d, ev, id, keep) {
  const c = d.constraints.find((k) => k.id === id)
  if (!c || c.type !== 'distance') return { error: 'Only a distance dimension has ends to keep' }
  if (keep !== 'mid' && keep !== c.a && keep !== c.b) return { error: `${keep} is not an end of ${id}` }
  if (keep === distanceKeep(c)) return { defn: d }
  const i = c.axis === 'x' ? 0 : 1
  const pa = ev.points[c.a]
  const pb = ev.points[c.b]
  if (!pa || !pb) return { error: 'This dimension has no position yet' }
  // Let go of it (its ends keep where they are), free the ends that will move, then put it back the new way.
  let out = dropConstraints(d, ev, (k) => k.id === id).defn
  const what = keep === 'mid' ? 'middle' : 'other end'
  let moving = [keep === c.a ? c.b : c.a]
  if (keep === 'mid') moving = [c.a, c.b]
  for (const pid of moving) {
    const freed = freeAxis(out, pid, c.axis)
    if (freed.error) return { error: `The ${what} cannot be kept: ${freed.error}` }
    out = freed.defn
    // A formula placing it (w/2) would be overridden: say so rather than take the end from it.
    const text = findPoint(out, pid).point[c.axis]
    if (!isNumberText(text)) return { error: `The ${what} cannot be kept: ${pid} ${c.axis} is placed by its formula ${text}` }
  }
  const base = { id, type: 'distance', axis: c.axis }
  let next = { ...base, a: c.b, b: c.a, value: negText(c.value) }
  if (keep === 'mid') next = { ...base, a: c.a, b: c.b, value: c.value, mid: fmt(round((pa[i] + pb[i]) / 2)) }
  else if (keep === c.a) next = { ...base, a: c.a, b: c.b, value: c.value }
  const at = d.constraints.findIndex((k) => k.id === id)
  const constraints = [...out.constraints]
  constraints.splice(at, 0, next)
  out = { ...out, constraints }
  const seen = new Set()
  for (const [p, a] of out.constraints.flatMap((k) => bindingTargets(k))) {
    if (seen.has(`${p}:${a}`)) return { error: `${p} ${a} would be set twice` }
    seen.add(`${p}:${a}`)
  }
  return { defn: out }
}

/**
 * Remove one constraint. The coordinates it drove keep the values they had.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {string} id The constraint's id.
 * @returns {object} The new definition.
 */
export function removeConstraint(d, ev, id) {
  return dropConstraints(d, ev, (c) => c.id === id).defn
}

/**
 * Give a dimension a named parameter, made from the constraint's current value, and point the constraint at it.
 *
 * @param {object} d The sketch definition.
 * @param {string} id The distance or length constraint's id.
 * @param {string} name The new parameter's name.
 * @returns {{ defn: object } | { error: string }} The new definition, or why it cannot be done.
 */
export function promoteDimension(d, id, name) {
  const c = d.constraints.find((k) => k.id === id)
  if (!c || !('value' in c)) return { error: 'Only distance and length constraints have a value to name' }
  if (!isNumberText(c.value)) return { error: 'This dimension already uses a formula' }
  const added = addParam(d, name, Number(c.value), { exposed: true })
  if (added.error) return added
  return { defn: { ...added.defn, constraints: added.defn.constraints.map((k) => (k.id === id ? { ...k, value: name } : k)) } }
}

// --- pins --------------------------------------------------------------------------------------------------------

/**
 * Add a pin.
 *
 * @param {object} d The sketch definition.
 * @param {{ name?: string, x?: string, y?: string, angle?: string, width?: string }} [spec] Its name and formulas; a
 *   free name pin1, pin2... when no name is given.
 * @returns {{ defn: object, name: string } | { error: string }} The new definition and the pin's name.
 */
export function addPin(d, spec = {}) {
  const name = spec.name ?? uniqueName(d.pins.map((p) => p.name), 'pin')
  if (d.pins.some((p) => p.name === name)) return { error: `There is already a pin named ${name}` }
  const pin = { name, x: String(spec.x ?? 0), y: String(spec.y ?? 0), angle: String(spec.angle ?? 0), width: String(spec.width ?? 10) }
  return { defn: { ...d, pins: [...d.pins, pin] }, name }
}

/**
 * Change fields of a pin.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The pin.
 * @param {object} patch The fields to set.
 * @returns {object} The new definition.
 */
export function setPin(d, name, patch) {
  return { ...d, pins: d.pins.map((p) => (p.name === name ? { ...p, ...patch } : p)) }
}

/**
 * Rename a pin, in the attachments that carry it too.
 *
 * @param {object} d The sketch definition.
 * @param {string} from The current name.
 * @param {string} to The new name.
 * @returns {{ defn: object } | { error: string }} The new definition, or why the name cannot be used.
 */
export function renamePin(d, from, to) {
  if (!IDENT.test(to)) return { error: 'A pin name uses letters, digits and underscores and starts with a letter' }
  if (d.pins.some((p) => p.name === to)) return { error: `There is already a pin named ${to}` }
  const shapes = d.shapes.map((s) => (s.kind === 'attach' && s.pins?.includes(from) ? { ...s, pins: s.pins.map((n) => (n === from ? to : n)) } : s))
  return { defn: withTaperName({ ...d, shapes, pins: d.pins.map((p) => (p.name === from ? { ...p, name: to } : p)) }, TAPER_PIN_ROLES, from, to) }
}

/**
 * Delete a pin, from the attachments that carry it too.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The pin.
 * @returns {object} The new definition.
 */
export function deletePin(d, name) {
  const shapes = d.shapes.map((s) => (s.kind === 'attach' && s.pins?.includes(name) ? { ...s, pins: s.pins.filter((n) => n !== name) } : s))
  return withTaperName({ ...d, shapes, pins: d.pins.filter((p) => p.name !== name) }, TAPER_PIN_ROLES, name, '')
}

// --- attachments: a part on any of several sides, which sides an option of the component ---------------------------

/** The compass names of the sides, a quarter turn apart counterclockwise from east. */
export const COMPASS = ['east', 'north', 'west', 'south']

/**
 * The attachment a shape belongs to.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The shape's id.
 * @returns {string | null} The attachment's id, or null.
 */
export const attachmentOf = (d, sid) => d.shapes.find((s) => s.kind === 'attach' && s.of.includes(sid))?.id ?? null

/** The side a drawing sits on as seen from the component's origin: east, north, west or south ('side1' at the origin). */
function compassOf(pts) {
  if (!pts.length) return 'side1'
  const cx = pts.reduce((a, p) => a + p[0], 0) / pts.length
  const cy = pts.reduce((a, p) => a + p[1], 0) / pts.length
  if (Math.hypot(cx, cy) < 1e-9) return 'side1'
  return COMPASS[((Math.round(Math.atan2(cy, cx) / (Math.PI / 2)) % 4) + 4) % 4]
}

/**
 * Make shapes an attachment, with the pins on them.
 *
 * The shapes are drawn where they are, as the first side, named after where they sit (east, north...). The connections,
 * repeats and booleans among them bring their circles and shapes along. The parameters only its own drawing uses become
 * values of each side's own.
 *
 * @param {object} d The sketch definition.
 * @param {string[]} ids The shapes' ids.
 * @param {object} ev The evaluated sketch, for where the shapes and pins are.
 * @param {string | null} [name] The attachment's name; attachment1, attachment2... when none is given.
 * @returns {{ defn: object, shapeId: string } | { error: string }} The new definition and the attachment's id.
 */
export function addAttach(d, ids, ev, name = null) {
  const want = new Set(ids)
  for (const sid of ids) {
    const s = d.shapes.find((x) => x.id === sid)
    if (!s) return { error: 'Pick the shapes the attachment is made of' }
    if (s.kind === 'attach') return { error: `${s.name} is an attachment already` }
    if (s.kind === 'bridge') [s.a, s.b].forEach((c) => want.add(c))
    if (s.kind === 'repeat') want.add(s.of)
    if (s.kind === 'boolean') {
      // with everything it combines, all the way down
      const down = (b) =>
        [...b.a, ...b.b].forEach((o) => {
          want.add(o)
          const inner = d.shapes.find((x) => x.id === o)
          if (inner?.kind === 'boolean') down(inner)
          if (inner?.kind === 'repeat') want.add(inner.of)
        })
      down(s)
    }
  }
  const of = d.shapes.filter((s) => want.has(s.id)).map((s) => s.id)
  const taken = of.find((sid) => attachmentOf(d, sid))
  if (taken) return { error: `${d.shapes.find((s) => s.id === taken).name} is in an attachment already` }
  const usesWanted = (s) => {
    if (want.has(s.id)) return false
    if (s.kind === 'bridge') return want.has(s.a) || want.has(s.b)
    if (s.kind === 'repeat') return want.has(s.of)
    if (s.kind === 'boolean') return [...s.a, ...s.b].some((o) => want.has(o))
    return false
  }
  const users = d.shapes.find(usesWanted)
  if (users) return { error: `${users.name} is built on these shapes: select it too` }
  // Where they are drawn, and the pins on them.
  const pts = of.flatMap((sid) => {
    const e = ev?.shapes.find((x) => x.id === sid)
    return e?.polygon ?? e?.outline ?? []
  })
  let box = null
  if (pts.length) {
    box = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))]
  }
  const near = 2 // um: a pin this far outside the shapes' bounding box still goes with them
  const inOther = new Set(d.shapes.filter((s) => s.kind === 'attach').flatMap((s) => s.pins))
  let pins = []
  if (box) {
    const nearBox = (p) => p.x >= box[0] - near && p.x <= box[2] + near && p.y >= box[1] - near && p.y <= box[3] + near
    pins = (ev?.pins ?? []).filter((p) => !inOther.has(p.name) && nearBox(p)).map((p) => p.name)
  }
  const id = newShapeId(d)
  const sname = name ?? newShapeName(d, 'attachment')
  const options = new Set([...d.params.map((p) => p.name), ...d.shapes.filter((s) => s.kind === 'attach').map((s) => s.option)])
  let option = `${sname}_sides`
  for (let i = 2; options.has(option); i++) option = `${sname}_sides${i}`
  const shape = { id, name: sname, kind: 'attach', layer: d.shapes.find((s) => s.id === of[0]).layer, of, pins, option, own: [], sites: [{ name: compassOf(pts), on: true }] }
  const made = { ...d, shapes: [...d.shapes, shape] }
  // The parameters only its own drawing uses: each side has its own value of them (the claw's sizes on each arm).
  const own = attachParams(made, id).alone
  return { defn: own.length ? mapAttach(made, id, (x) => ({ ...x, own })) : made, shapeId: id }
}

const mapAttach = (d, sid, fn) => ({ ...d, shapes: d.shapes.map((s) => (s.id === sid && s.kind === 'attach' ? fn(s) : s)) })

/** `base`, or `base` followed by the first number from 2 that no side of the attachment has. */
function freeSiteName(a, base) {
  const names = new Set(a.sites.map((x) => x.name))
  if (!names.has(base)) return base
  for (let i = 2; ; i++) {
    if (!names.has(`${base}${i}`)) return `${base}${i}`
  }
}

/**
 * Give every side but the first a number for each of the attachment's own parameters.
 *
 * Missing values are filled with the parameter's value now, so changing the parameter (the first side's) leaves the
 * other sides as they are.
 */
function fillOwnValues(d, sid) {
  const a = d.shapes.find((s) => s.id === sid && s.kind === 'attach')
  if (!a?.own?.length) return d
  const now = evaluate(d).params
  return mapAttach(d, sid, (x) => ({
    ...x,
    sites: x.sites.map((site, i) => {
      if (i === 0) return site
      const missing = x.own.filter((q) => !(q in (site.values ?? {})) && Number.isFinite(now[q]))
      if (!missing.length) return site
      return { ...site, values: { ...(site.values ?? {}), ...Object.fromEntries(missing.map((q) => [q, now[q]])) } }
    }),
  }))
}

/**
 * Add one more side to an attachment.
 *
 * The new side is the drawing turned a further quarter turn about the center of the last side (about the origin for the
 * first). When the first side has a compass name, it is named after the compass point it then faces.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The attachment's id.
 * @returns {object} The new definition.
 */
export function addSite(d, sid) {
  return fillOwnValues(addSiteOnly(d, sid), sid)
}

/** The next quarter turn after the last side (degrees), or null when the last side's angle is a formula. */
function nextTurn(a) {
  if (a.sites.length === 1) return 90
  const last = a.sites[a.sites.length - 1]
  return isNumberText(last.angle ?? '0') ? Number(last.angle) + 90 : null
}

function addSiteOnly(d, sid) {
  return mapAttach(d, sid, (a) => {
    const last = a.sites[a.sites.length - 1]
    const turn = nextTurn(a)
    const k = COMPASS.indexOf(a.sites[0].name)
    const facesCompass = k >= 0 && turn !== null && turn % 90 === 0
    const base = facesCompass ? COMPASS[(k + turn / 90) % 4] : `side${a.sites.length + 1}`
    const angle = turn === null ? `(${last.angle}) + 90` : fmt(turn % 360)
    const site = { name: freeSiteName(a, base), angle, cx: last.cx ?? '0', cy: last.cy ?? '0', dx: '0', dy: '0', mirror: 'none', on: false }
    return { ...a, sites: [...a.sites, site] }
  })
}

/**
 * Add the other three quarter turns about the origin (the arms of a cross), those not there already.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The attachment's id.
 * @returns {object} The new definition.
 */
export function addQuarterTurns(d, sid) {
  return fillOwnValues(addQuarterTurnsOnly(d, sid), sid)
}

/** Whether a side is a plain turn about the origin: no center, move or mirror. */
const isPlainTurn = (x) =>
  (x.cx ?? '0') === '0' && (x.cy ?? '0') === '0' && (x.dx ?? '0') === '0' && (x.dy ?? '0') === '0' && (x.mirror ?? 'none') === 'none'

function addQuarterTurnsOnly(d, sid) {
  return mapAttach(d, sid, (a) => {
    const k = COMPASS.indexOf(a.sites[0].name)
    const have = new Set(a.sites.slice(1).filter(isPlainTurn).map((x) => String(Number(x.angle) % 360)))
    const sites = [...a.sites]
    for (const turn of [90, 180, 270]) {
      if (have.has(String(turn))) continue
      const base = k >= 0 ? COMPASS[(k + turn / 90) % 4] : `turn${turn}`
      sites.push({ name: freeSiteName({ sites }, base), angle: String(turn), cx: '0', cy: '0', dx: '0', dy: '0', mirror: 'none', on: false })
    }
    return { ...a, sites }
  })
}

/**
 * Change one side of an attachment.
 *
 * The first side keeps its place: only its name and whether it is on by default change.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The attachment's id.
 * @param {number} i The side's index.
 * @param {object} patch The fields to set.
 * @returns {{ defn: object } | { error: string }} The new definition, or why the change is refused.
 */
export function setSite(d, sid, i, patch) {
  const a = d.shapes.find((s) => s.id === sid)
  if (!a?.sites?.[i]) return { error: 'No such side' }
  if ('name' in patch) {
    if (!IDENT.test(patch.name)) return { error: 'A side is named with letters, digits and underscores, starting with a letter' }
    if (a.sites.some((x, j) => j !== i && x.name === patch.name)) return { error: `There is already a side named ${patch.name}` }
    const clash = attachPinNames({ ...a, sites: [{ name: patch.name }] }).find((n) => d.pins.some((p) => p.name === n && !a.pins.includes(p.name)))
    if (clash) return { error: `Its pin would be named ${clash}, the name of another pin` }
  }
  const keep = i === 0 ? Object.fromEntries(Object.entries(patch).filter(([k]) => k === 'name' || k === 'on')) : patch
  return { defn: mapAttach(d, sid, (x) => ({ ...x, sites: x.sites.map((s, j) => (j === i ? { ...s, ...keep } : s)) })) }
}

/**
 * Remove one side of an attachment; the first side, the drawing itself, stays.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The attachment's id.
 * @param {number} i The side's index.
 * @returns {object} The new definition.
 */
export function removeSite(d, sid, i) {
  if (i === 0) return d
  return mapAttach(d, sid, (a) => ({ ...a, sites: a.sites.filter((_, j) => j !== i) }))
}

/**
 * The parameters an attachment's own drawing uses - its shapes, their corners, its pins, constraints among its corners -
 * as { inside: [name], alone: [name] }: alone are those nothing else uses, which each side has its own value of when the
 * attachment is made.
 */
export function attachParams(d, sid) {
  const a = d.shapes.find((s) => s.id === sid && s.kind === 'attach')
  if (!a) return { inside: [], alone: [] }
  const members = new Set(a.of ?? [])
  const memberPoints = new Set(d.shapes.filter((s) => members.has(s.id)).flatMap((s) => (s.points ?? []).map((p) => p.id)))
  const pins = new Set(a.pins ?? [])
  const consIn = (c) => memberPoints.has(c.a) && (c.b === undefined || memberPoints.has(c.b))
  const texts = (part) => {
    const out = []
    eachFormula({ ...part, params: [] }, (t) => {
      out.push(t)
      return t
    })
    return out
  }
  const inside = texts({ shapes: d.shapes.filter((s) => members.has(s.id)), pins: d.pins.filter((p) => pins.has(p.name)), constraints: d.constraints.filter(consIn) })
  const outside = texts({
    shapes: d.shapes.filter((s) => !members.has(s.id) && s.kind !== 'attach'),
    pins: d.pins.filter((p) => !pins.has(p.name)),
    constraints: d.constraints.filter((c) => !consIn(c)),
  })
  outside.push(...d.params.filter((p) => typeof p.value === 'string').map((p) => p.value))
  const uses = (list, name) => {
    const re = nameRe(name)
    return list.some((t) => re.test(t))
  }
  const names = d.params.map((p) => p.name).filter((n) => uses(inside, n))
  return { inside: names, alone: names.filter((n) => !uses(outside, n)) }
}

/** Parameter `q` a value of each side's own (`on`), starting from its value now (`value`), or one for all sides again. */
export function setAttachOwn(d, sid, q, on, value = null) {
  const a = d.shapes.find((s) => s.id === sid && s.kind === 'attach')
  if (!a) return { error: 'No such attachment' }
  if (!d.params.some((p) => p.name === q)) return { error: `There is no parameter ${q}` }
  const taken = d.shapes.find((s) => s.kind === 'attach' && s.id !== sid && (s.own ?? []).includes(q))
  if (on && taken) return { error: `${q} is already a value of each side's own in ${taken.name}` }
  if (!on) return { defn: mapAttach(d, sid, (x) => withoutOwn(x, q)) }
  if ((a.own ?? []).includes(q)) return { defn: d }
  const start = value === null || value === undefined ? null : Number(value)
  const out = mapAttach(d, sid, (x) => ({
    ...x,
    own: [...(x.own ?? []), q],
    sites: x.sites.map((site, i) => (i === 0 || start === null ? site : { ...site, values: { ...(site.values ?? {}), [q]: start } })),
  }))
  return { defn: fillOwnValues(out, sid) }
}

/** The value of parameter `q` on side `i` (not the first: that is the parameter itself). { defn } | { error } */
export function setSiteValue(d, sid, i, q, value) {
  const v = Number(value)
  if (String(value).trim() === '' || !Number.isFinite(v)) return { error: `The value of ${q} on a side is a number` }
  const a = d.shapes.find((s) => s.id === sid && s.kind === 'attach')
  if (!a?.sites?.[i] || i === 0) return { error: 'No such side' }
  if (!(a.own ?? []).includes(q)) return { error: `${q} is not a value of each side's own` }
  return { defn: mapAttach(d, sid, (x) => ({ ...x, sites: x.sites.map((site, j) => (j === i ? { ...site, values: { ...(site.values ?? {}), [q]: v } } : site)) })) }
}

/** The option's name: a parameter-like name of the generated component. { defn } | { error } */
export function setAttachOption(d, sid, option) {
  if (!IDENT.test(option)) return { error: 'The option is named with letters, digits and underscores, starting with a letter' }
  if (d.params.some((p) => p.name === option) || d.shapes.some((s) => s.kind === 'attach' && s.id !== sid && s.option === option)) {
    return { error: `${option} is the name of a parameter or another option` }
  }
  return { defn: mapAttach(d, sid, (a) => ({ ...a, option })) }
}

/** Whether a pin goes with the attachment (copied to each of its sides). */
export function setAttachPin(d, sid, pin, on) {
  return mapAttach(d, sid, (a) => ({ ...a, pins: on ? [...new Set([...a.pins, pin])] : a.pins.filter((n) => n !== pin) }))
}

// --- booleans: shapes combined into one -------------------------------------------------------------------------------

/** The boolean that combines a shape (its id), or null. */
export const booleanOf = (d, sid) => d.shapes.find((s) => s.kind === 'boolean' && (s.a.includes(sid) || s.b.includes(sid)))?.id ?? null

/** The outermost boolean a shape ends up in (the shape itself when it is combined in none). */
export function combinedAs(d, sid) {
  let at = sid
  for (let b = booleanOf(d, at); b; b = booleanOf(d, at)) at = b
  return at
}

// What a shape is built from: the shapes that must come before it in the definition.
const dependsOn = (s) => membersOf(s)

/** The shapes in an order where each comes after what it is built from (otherwise as they were). */
function inOrder(d) {
  const byId = new Map(d.shapes.map((s) => [s.id, s]))
  const out = []
  const placed = new Set()
  const place = (s) => {
    if (!s || placed.has(s.id)) return
    placed.add(s.id)
    for (const dep of dependsOn(s)) place(byId.get(dep))
    out.push(s)
  }
  d.shapes.forEach(place)
  return { ...d, shapes: out }
}

/** The shapes `ids` with their repeats and the shapes they repeat: either one brings the other. */
function withRepeats(d, ids) {
  const want = new Set(ids)
  for (const s of d.shapes) {
    if (s.kind !== 'repeat') continue
    if (want.has(s.id)) want.add(s.of)
    if (want.has(s.of)) want.add(s.id)
  }
  return want
}

/** The base name of a new boolean for each operation. */
export const BOOLEAN_NAMES = { union: 'union', subtract: 'cut', intersect: 'overlap', xor: 'either' }

/**
 * Combine shapes into one.
 *
 * The result is A and B united (union), A not B (subtract), where they overlap (intersect) or A or B but not both
 * (xor). A shape already combined in a boolean stands for that boolean (picking the pad of a pocket picks the pocket),
 * and a repeat brings the shape it repeats. The shapes stay, editable, drawn only as part of the result.
 *
 * @param {object} d The sketch definition.
 * @param {string[]} aIds The A shapes.
 * @param {string[]} bIds The B shapes.
 * @param {string} [op] One of BOOLEAN_OPS.
 * @param {string | null} [name] The boolean's name; named after the operation when none is given.
 * @returns {{ defn: object, shapeId: string } | { error: string }} The new definition and the boolean's id.
 */
export function addBoolean(d, aIds, bIds, op = 'union', name = null) {
  if (!BOOLEAN_OPS.includes(op)) return { error: `Unknown operation ${op}` }
  const top = (ids) => [...new Set(ids.map((sid) => combinedAs(d, sid)))]
  let a = top(aIds)
  let b = top(bIds).filter((x) => !a.includes(x))
  for (const sid of [...a, ...b]) {
    const s = d.shapes.find((x) => x.id === sid)
    if (!s) return { error: 'Pick the shapes to combine' }
    if (s.kind === 'attach') return { error: `${s.name} is an attachment: combine its shapes inside it instead` }
  }
  const wa = withRepeats(d, a)
  const wb = withRepeats(d, b)
  a = d.shapes.filter((s) => wa.has(s.id)).map((s) => s.id)
  b = d.shapes.filter((s) => wb.has(s.id) && !wa.has(s.id)).map((s) => s.id)
  if (!a.length || a.length + b.length < 2) return { error: 'Pick at least two shapes to combine (a shape that is part of a boolean stands for that boolean)' }
  if (op !== 'union' && !b.length) return { error: 'Pick at least two shapes: one to keep (A) and one to cut, overlap or compare (B)' }
  // In an attachment, all of them must be in the same one, and the result goes in it too.
  const homes = new Set([...a, ...b].map((sid) => attachmentOf(d, sid)))
  if (homes.size > 1) return { error: 'These shapes are not all in the same attachment (or all outside one)' }
  const home = [...homes][0]
  const id = newShapeId(d)
  const sname = name ?? newShapeName(d, BOOLEAN_NAMES[op])
  const shape = { id, name: sname, kind: 'boolean', layer: d.shapes.find((s) => s.id === a[0]).layer, op, a, b }
  let shapes = [...d.shapes, shape]
  if (home) shapes = shapes.map((s) => (s.id === home ? { ...s, of: [...s.of, id] } : s))
  return { defn: inOrder({ ...d, shapes }), shapeId: id }
}

const mapBoolean = (d, sid, fn) => ({ ...d, shapes: d.shapes.map((s) => (s.id === sid && s.kind === 'boolean' ? fn(s) : s)) })

/** Changes the operation (union, subtract, intersect, xor). */
export function setBooleanOp(d, sid, op) {
  if (!BOOLEAN_OPS.includes(op)) return { error: `Unknown operation ${op}` }
  return { defn: mapBoolean(d, sid, (s) => ({ ...s, op })) }
}

/** A and B change places: A not B becomes B not A. */
export function swapBoolean(d, sid) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s?.b?.length) return { error: 'B is empty: there is nothing to swap A with' }
  return { defn: mapBoolean(d, sid, (x) => ({ ...x, a: x.b, b: x.a })) }
}

/** Moves one of the shapes to the other side (A or B); a repeat and the shape it repeats move together. */
export function setOperandSide(d, sid, operand, side) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s) return { error: 'No such boolean' }
  const moving = withRepeats(d, [operand])
  const a = side === 'a' ? [...s.a, ...s.b.filter((x) => moving.has(x))] : s.a.filter((x) => !moving.has(x))
  const b = side === 'b' ? [...s.b, ...s.a.filter((x) => moving.has(x))] : s.b.filter((x) => !moving.has(x))
  if (!a.length) return { error: 'A needs at least one shape' }
  const order = d.shapes.map((x) => x.id)
  const sorted = (ids) => [...ids].sort((p, q) => order.indexOf(p) - order.indexOf(q))
  return { defn: mapBoolean(d, sid, (x) => ({ ...x, a: sorted(a), b: sorted(b) })) }
}

/** The corners (point ids) of the shapes a boolean combines, through the booleans inside it. */
export function booleanPoints(d, sid) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s) return new Set()
  if (s.kind !== 'boolean') return new Set((s.points ?? []).map((p) => p.id))
  return new Set([...s.a, ...s.b].flatMap((o) => [...booleanPoints(d, o)]))
}

// Each boolean keeps only the rounded corners that are still corners of what it combines.
const keepRounds = (d) => ({
  ...d,
  shapes: d.shapes.map((s) => {
    if (s.kind !== 'boolean' || !s.rounds?.length) return s
    const pts = booleanPoints(d, s.id)
    const rounds = s.rounds.filter((r) => pts.has(r.at))
    return rounds.length === s.rounds.length ? s : { ...s, rounds }
  }),
})

/**
 * Rounds the combined shapes at the corners `pids` (corners of the shapes they combine): radius `r` (a formula) for each,
 * on the outermost boolean each corner is in - a junction where two shapes meet is filled in, a corner pointing out cut.
 * { defn, count } | { error }
 */
export function roundBooleanCorners(d, pids, r) {
  let out = d
  let count = 0
  for (const pid of pids) {
    const f = findPoint(out, pid)
    if (!f) continue
    const top = combinedAs(out, f.shape.id)
    if (top === f.shape.id) continue // not combined in a boolean
    out = mapBoolean(out, top, (s) => {
      const rounds = s.rounds ?? []
      const i = rounds.findIndex((x) => x.at === pid)
      if (i < 0) return { ...s, rounds: [...rounds, { at: pid, r: String(r) }] }
      return { ...s, rounds: rounds.map((x, j) => (j === i ? { ...x, r: String(r) } : x)) }
    })
    count++
  }
  if (!count) return { error: 'Select corners of shapes that are combined in a boolean' }
  return { defn: out, count }
}

/** A rounded corner's radius (`r` a formula), or none (`r` null): the corner of the result is sharp again. */
export function setBooleanRound(d, sid, at, r) {
  return mapBoolean(d, sid, (s) => {
    const rounds = s.rounds ?? []
    if (r === null) return { ...s, rounds: rounds.filter((x) => x.at !== at) }
    return { ...s, rounds: rounds.map((x) => (x.at === at ? { ...x, r: String(r) } : x)) }
  })
}

/** Takes a shape out of the boolean: it is drawn on its own again (with its repeat, or the shape it repeats). */
export function releaseOperand(d, sid, operand) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s) return { error: 'No such boolean' }
  const going = withRepeats(d, [operand])
  if (!s.a.some((x) => !going.has(x))) return { error: 'A needs at least one shape: delete the boolean to take them all out' }
  return { defn: keepRounds(mapBoolean(d, sid, (x) => ({ ...x, a: x.a.filter((o) => !going.has(o)), b: x.b.filter((o) => !going.has(o)) }))) }
}

/**
 * A pin in the middle of an edge, facing out of the shape, as long as the edge. The pin is tied to the edge's end points
 * by formulas, so it follows the edge when the shape is edited.
 */
export function pinOnEdge(d, ev, sid, index, name) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s || s.kind === 'circle') return { error: 'Pick an edge of a polygon or path' }
  const n = s.points.length
  const a = s.points[index]
  const b = s.points[(index + 1) % n]
  if (!b || (s.kind === 'path' && index >= n - 1)) return { error: 'Pick an edge' }
  const pa = ev.points[a.id]
  const pb = ev.points[b.id]
  if (!pa || !pb) return { error: 'The shape has a problem in its formulas' }
  // The winding decides which side is outside: for a counterclockwise polygon, the right of the edge direction.
  const sign = twiceArea(s.points.map((p) => ev.points[p.id]).filter(Boolean)) >= 0 ? 1 : -1
  const dx = `(${b.id}x - ${a.id}x)`
  const dy = `(${b.id}y - ${a.id}y)`
  // The outward normal of a counterclockwise edge is (dy, -dx), at angle atan2(-dx, dy); clockwise, the other way round.
  const angle = sign > 0 ? `degrees(atan2(-${dx}, ${dy}))` : `degrees(atan2(${dx}, -${dy}))`
  return addPin(d, { name, x: `(${a.id}x + ${b.id}x)/2`, y: `(${a.id}y + ${b.id}y)/2`, angle, width: `hypot(${dx}, ${dy})` })
}

// --- uniting polygons into one --------------------------------------------------------------------------------------

const POINT_REF = /(?<![A-Za-z0-9_])p(\d+)([xy])(?![A-Za-z0-9_])/g

function onSegment(p, a, b, tol) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2))
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy)) <= tol
}

/**
 * Unites polygons into one polygon - its outline the outline of them all - in place of the first (its id, name and layer).
 * The formulas carry over: a corner of the outline that was a corner of one of them keeps its point (id, formulas, fillet);
 * a new corner where two sides cross takes its x from the vertical side and its y from the horizontal one (a number when
 * the sides are slanted); a formula, pin or constraint that used a corner now inside the outline gets that corner's formula.
 * Only polygons that touch or overlap and leave no hole. { defn, shapeId } | { error }
 */
export function mergePolygons(d, ev, ids, name = null) {
  const shapes = ids.map((sid) => d.shapes.find((s) => s.id === sid)).filter(Boolean)
  if (shapes.length < 2) return { error: 'Pick at least two shapes to unite' }
  const odd = shapes.find((s) => s.kind !== 'polygon')
  if (odd) return { error: `${odd.name} is a ${odd.kind}; only polygons and rectangles become one outline` }
  const merged = new Set(shapes.map((s) => s.id))
  const user = d.shapes.find(
    (s) => !merged.has(s.id) && ((s.kind === 'repeat' && merged.has(s.of)) || (s.kind === 'boolean' && [...s.a, ...s.b].some((o) => merged.has(o)))),
  )
  if (user) return { error: `${user.name} is built on these shapes` }
  if (new Set(shapes.map((s) => attachmentOf(d, s.id))).size > 1) return { error: 'These shapes are not all in the same attachment (or all outside one)' }
  const at = (pid) => ev.points[pid]
  const rings = shapes.map((s) => s.points.map((p) => at(p.id)))
  if (rings.some((r) => r.some((q) => !q))) return { error: 'A shape has a problem in its formulas' }
  let out
  try {
    out = polygonClipping.union(...rings.map((r) => [[...r, r[0]]]))
  } catch {
    return { error: 'These shapes could not be united' }
  }
  if (out.length !== 1) return { error: 'These shapes do not touch or overlap, so they would stay separate pieces' }
  if (out[0].length !== 1) return { error: 'United, these shapes would enclose a hole' }
  const size = Math.max(1, ...rings.flat().map((q) => Math.max(Math.abs(q[0]), Math.abs(q[1]))))
  const tol = 1e-7 * size
  // the outline's corners, without points in the middle of a straight side
  let ring = out[0][0].slice(0, -1)
  ring = ring.filter((p, i) => {
    const a = ring[(i + ring.length - 1) % ring.length]
    const b = ring[(i + 1) % ring.length]
    return Math.abs((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) > tol * Math.hypot(b[0] - a[0], b[1] - a[1])
  })
  const all = shapes.flatMap((s) => s.points)
  const kept = new Set()
  const coincident = new Map() // a corner that goes -> the kept corner where it was
  const corners = ring.map((v) => {
    const same = all.filter((p) => Math.abs(at(p.id)[0] - v[0]) <= tol && Math.abs(at(p.id)[1] - v[1]) <= tol)
    const keep = same.find((p) => !kept.has(p.id) && isRounded(p)) ?? same.find((p) => !kept.has(p.id))
    if (keep) {
      kept.add(keep.id)
      for (const p of same) if (p.id !== keep.id) coincident.set(p.id, keep.id)
      return { keep }
    }
    // on two sides: x from a vertical one, y from a horizontal one
    let x = null
    let y = null
    for (const s of shapes) {
      s.points.forEach((p, i) => {
        const q = s.points[(i + 1) % s.points.length]
        if (!onSegment(v, at(p.id), at(q.id), tol)) return
        if (x === null && Math.abs(at(p.id)[0] - at(q.id)[0]) <= tol) x = `${p.id}x`
        if (y === null && Math.abs(at(p.id)[1] - at(q.id)[1]) <= tol) y = `${p.id}y`
      })
    }
    return { x: x ?? fmt(round(v[0])), y: y ?? fmt(round(v[1])) }
  })
  const gone = new Set(all.map((p) => p.id).filter((pid) => !kept.has(pid)))
  // a formula in terms of what is left: a corner that goes becomes the kept one in its place, or its own formula
  const driven = new Map()
  for (const c of d.constraints) for (const [k, f] of bindingFormulas(c)) driven.set(k, f)
  const formulaOf = (pid, axis) => driven.get(`${pid}:${axis}`) ?? findPoint(d, pid).point[axis]
  const resolve = (text) =>
    String(text).replace(POINT_REF, (m, n, axis) => {
      const pid = `p${n}`
      if (!gone.has(pid)) return m
      if (coincident.has(pid) && axis) return `${coincident.get(pid)}${axis}`
      return `(${resolve(formulaOf(pid, axis))})`
    })
  // constraints: one that placed a corner that goes is done; one placed by it now gives its point that formula
  const baked = new Map()
  const constraints = []
  for (const c of d.constraints) {
    if (c.b && gone.has(c.b)) {
      // one that kept its middle placed the other end too: that end keeps the formula
      if (distanceKeep(c) === 'mid') for (const [k, f] of bindingFormulas(c)) baked.set(k, resolve(f))
      continue
    }
    if (gone.has(c.a)) {
      for (const [k, f] of bindingFormulas(c)) baked.set(k, resolve(f))
      continue
    }
    constraints.push(c)
  }
  let n = 0
  const nextId = () => newPointId(d, n++)
  const first = shapes[0]
  const polygon = {
    ...first,
    ...(name ? { name } : {}),
    points: corners.map((c) => (c.keep ? { ...c.keep } : { id: nextId(), x: c.x, y: c.y, fillet: '0', chamfer: '0' })),
  }
  const others = new Set(shapes.slice(1).map((s) => s.id))
  const replaced = (s) => {
    if (s.id === first.id) return polygon
    if (s.kind === 'attach') return { ...s, of: s.of.filter((o) => !others.has(o)) }
    return s
  }
  let out2 = {
    ...d,
    constraints,
    shapes: d.shapes.filter((s) => !others.has(s.id)).map(replaced),
  }
  out2 = eachFormula(out2, resolve)
  for (const [k, f] of baked) {
    const [pid, axis] = k.split(':')
    out2 = mapPoint(out2, pid, (p) => ({ ...p, [axis]: f }))
  }
  return { defn: keepRounds(out2), shapeId: first.id }
}

/** A union boolean of polygons made one polygon (see mergePolygons), named as it was; its rounded corners become fillets. */
export function mergeBoolean(d, ev, bid) {
  const b = d.shapes.find((s) => s.id === bid)
  if (b?.kind !== 'boolean' || b.op !== 'union') return { error: 'Only a union becomes one shape' }
  const without = { ...d, shapes: d.shapes.filter((s) => s.id !== bid) }
  const r = mergePolygons(without, ev, [...b.a, ...b.b], b.name)
  if (r.error) return r
  let out = r.defn
  // Where the boolean was used, the shape is.
  const swap = (o) => (o === bid ? r.shapeId : o)
  const usingShape = (s) => {
    if (s.kind === 'boolean') return { ...s, a: s.a.map(swap), b: s.b.map(swap) }
    if (s.kind === 'attach') return { ...s, of: s.of.map(swap) }
    return s
  }
  out = { ...out, shapes: out.shapes.map(usingShape) }
  // Its rounded corners become the fillet of the outline's corner there.
  const shape = out.shapes.find((s) => s.id === r.shapeId)
  for (const round of b.rounds ?? []) {
    const p = ev.points[round.at]
    const ev2 = evaluate(out)
    const isThere = (q) => {
      const at = ev2.points[q.id]
      return at && Math.hypot(at[0] - p[0], at[1] - p[1]) < 1e-6 * Math.max(1, Math.abs(p[0]), Math.abs(p[1]))
    }
    const corner = p && shape.points.find(isThere)
    if (corner) out = mapPoint(out, corner.id, (q) => ({ ...q, fillet: round.r }))
  }
  return { defn: out, shapeId: r.shapeId }
}

export { withDefaults }
