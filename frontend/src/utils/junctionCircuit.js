// Edits of a junction circuit spec, for the Design tab's junction circuit editor (the JunctionCircuit component,
// template 'custom'). The spec is what the backend's jj_circuit.py reads.
//
// The spec is in um in the component's own frame: its origin at the component's position, turned by its rotation,
// and mirrored across its own x axis when the instance is.
//
//   pads:      [{ id, at: [x, y], dir, inset, back, side, shift, cutout: [[u, v], ...] | null,
//                 triangle: { base, height, overlap, shift } | null }]
//              `at` lies on a metal edge; `dir` (degrees) points from the metal out into the gap; the cut-out is a
//              polygon in the pad's frame. The triangle is one optional contact shape the user draws, pointing into
//              the gap, or null for none.
//   wires:     [{ id, points: [[x, y], ...], width }]
//   junctions: [{ id, name, wire, at: [x, y], angle, width, finger_length, taper_length, gap }]
//
// No size is built in. Every size is the user's: the panels start empty and say what is still to be set.
// Every function returns a new spec and leaves the one given as it was.

// The sizes the user sets for a new junction, a new pad and a pad's triangle (um).
export const JUNCTION_FIELDS = ['width', 'finger_length', 'taper_length', 'gap']
export const PAD_FIELDS = ['inset', 'back', 'side', 'shift']
export const TRIANGLE_FIELDS = ['base', 'height', 'overlap', 'shift']
// A template's settings found from the click where it is placed (Simulate, GDS 4 Fab), so they are not asked for there.
export const MEASURED = ['metal_gap']
const TRIANGLE_SETTINGS = ['triangle_base', 'triangle_height', 'triangle_overlap']

/** Whether the user has set a number here (not empty). */
export const isSet = (v) => v !== undefined && v !== null && String(v).trim() !== '' && Number.isFinite(Number(v))

/** The keys of `obj` among `keys` that are not set yet. */
export const missingOf = (obj, keys) => keys.filter((k) => !isSet(obj?.[k]))

/**
 * A template's settings still to be set, as the backend's jj_circuit.missing finds them.
 *
 * Every empty setting counts, except that the triangle's sizes count only when the pads have a triangle, and the
 * `measured` ones (found from a click) are left out.
 *
 * @param {object} settings { name: value } with every setting of the template as a key; the value is undefined, null
 *   or '' when not set.
 * @param {string[]} [measured=[]] Settings found from the click.
 * @returns {string[]} The names of the settings still to be set.
 */
export function missingSettings(settings, measured = []) {
  const given = settings ?? {}
  const hasTriangle = Boolean(given.triangle_sides) && given.triangle_sides !== 'none'
  return Object.keys(given).filter((key) => {
    if (measured.includes(key)) return false
    if (TRIANGLE_SETTINGS.includes(key) && !hasTriangle) return false
    if (key === 'cutout') return !(given[key] === 'none' || (Array.isArray(given[key]) && given[key].length >= 3))
    if (key === 'triangle_sides') return !given[key]
    return !isSet(given[key])
  })
}

/**
 * A template's settings still to be set, as missingSettings finds them.
 *
 * @param {string[]} keys The template's setting names.
 * @param {object} [given={}] What the user gave; the cut-out may still be the text typed.
 * @param {string[]} [measured=[]] Settings found from the click.
 * @returns {string[]} The names of the settings still to be set.
 */
export function templateMissing(keys, given = {}, measured = []) {
  const all = Object.fromEntries(keys.map((k) => [k, given[k] ?? null]))
  if ('cutout' in all && typeof all.cutout === 'string') all.cutout = parseCutout(all.cutout).value
  return missingSettings(all, measured)
}

/**
 * A pad's cut-out typed as text.
 *
 * @param {string} text 'none', nothing (not set yet), or the points u,v separated by spaces or ';'. The points are in
 *   um in the pad's frame: u out of the metal into the gap, v along the edge.
 * @returns {{value: number[][]|string|null, error: string|null}} The ring, 'none', or null when not set or invalid.
 */
export function parseCutout(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return { value: null, error: null }
  if (trimmed.toLowerCase() === 'none') return { value: 'none', error: null }
  const numbers = trimmed.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g)?.map(Number) ?? []
  if (numbers.length % 2) return { value: null, error: 'The points are pairs u,v: one number is alone.' }
  const ring = []
  for (let k = 0; k < numbers.length; k += 2) ring.push([numbers[k], numbers[k + 1]])
  if (ring.length < 3) return { value: null, error: 'A cut-out needs three points at least (or none).' }
  return { value: ring, error: null }
}

/** A cut-out as text for its field: 'none', its points 'u,v u,v ...', or '' when not set. */
export function cutoutText(value) {
  if (value === 'none') return 'none'
  if (Array.isArray(value)) return value.map(([u, v]) => `${u},${v}`).join(' ')
  return value ? String(value) : ''
}

/**
 * A new pad's sizes from the panel's fields.
 *
 * The cut-out must be given, as 'none' or its points. A triangle with none of its fields is no triangle; one with some
 * of them asks for the rest.
 *
 * @param {object} [fields={}] { inset, back, side, shift, cutout (text), triangle: { base, height, overlap, shift } }.
 * @returns {{sizes: object, missing: string[]}} The sizes as numbers, and what is not set yet.
 */
export function padSizesOf(fields = {}) {
  const missing = missingOf(fields, PAD_FIELDS)
  const cutout = parseCutout(fields.cutout)
  if (cutout.value === null) missing.push('cutout')
  const triangle = fields.triangle ?? {}
  const anyTriangleField = TRIANGLE_FIELDS.some((k) => isSet(triangle[k]))
  if (anyTriangleField) missing.push(...missingOf(triangle, TRIANGLE_FIELDS).map((k) => `triangle ${k}`))
  const sizes = Object.fromEntries(PAD_FIELDS.map((k) => [k, Number(fields[k])]))
  sizes.cutout = Array.isArray(cutout.value) ? cutout.value : null
  sizes.triangle = anyTriangleField ? Object.fromEntries(TRIANGLE_FIELDS.map((k) => [k, Number(triangle[k])])) : null
  return { sizes, missing }
}

// Spec list key for each picked item type.
const LIST_OF_TYPE = { pad: 'pads', wire: 'wires', junction: 'junctions' }

const rad = (deg) => (deg * Math.PI) / 180
const round = (v, step = 1e-4) => Math.round(v / step) * step
const roundPt = ([x, y]) => [Number(round(x).toFixed(4)), Number(round(y).toFixed(4))]
const angle360 = (a) => Number((((a % 360) + 360) % 360).toFixed(6))

/**
 * The spec with its three lists present. A fresh component has {}.
 *
 * @param {object} raw The stored spec.
 * @returns {object} The spec with `pads`, `wires` and `junctions` arrays.
 */
export function specOf(raw) {
  const stored = raw && typeof raw === 'object' ? raw : {}
  return {
    ...stored,
    pads: Array.isArray(stored.pads) ? stored.pads : [],
    wires: Array.isArray(stored.wires) ? stored.wires : [],
    junctions: Array.isArray(stored.junctions) ? stored.junctions : [],
  }
}

/**
 * A design point in the component's frame.
 *
 * @param {{x: number, y: number, rotation?: number, mirror?: boolean}} pose The placement (mm, degrees).
 * @param {number[]} point [x, y] in the design (mm).
 * @returns {number[]} [x, y] in the component's frame (um), rounded to 1e-4 um.
 */
export function toLocalUm(pose, [wx, wy]) {
  const angle = rad(pose.rotation ?? 0)
  const dx = wx - pose.x
  const dy = wy - pose.y
  const localX = (dx * Math.cos(angle) + dy * Math.sin(angle)) * 1e3
  const localY = (-dx * Math.sin(angle) + dy * Math.cos(angle)) * 1e3
  return roundPt([localX, pose.mirror ? -localY : localY])
}

/**
 * A point of the component's frame in the design, the inverse of `toLocalUm`.
 *
 * @param {{x: number, y: number, rotation?: number, mirror?: boolean}} pose The placement (mm, degrees).
 * @param {number[]} point [x, y] in the component's frame (um).
 * @returns {number[]} [x, y] in the design (mm).
 */
export function toWorldMm(pose, [lx, ly]) {
  const unmirroredY = pose.mirror ? -ly : ly
  const angle = rad(pose.rotation ?? 0)
  return [
    pose.x + (lx * Math.cos(angle) - unmirroredY * Math.sin(angle)) * 1e-3,
    pose.y + (lx * Math.sin(angle) + unmirroredY * Math.cos(angle)) * 1e-3,
  ]
}

/** A direction (degrees) of the component's frame, as a direction on the design. */
export const toWorldAngle = (pose, a) => angle360((pose.rotation ?? 0) + (pose.mirror ? -a : a))

/** A direction (degrees) on the design, as a direction of the component's frame. */
export const toLocalAngle = (pose, a) => angle360(pose.mirror ? (pose.rotation ?? 0) - a : a - (pose.rotation ?? 0))

/**
 * A name not used yet in the spec.
 *
 * @param {object} spec The spec, as from `specOf`.
 * @param {string} prefix The name prefix.
 * @returns {string} The first free <prefix>1, <prefix>2, ...
 */
export function nextId(spec, prefix) {
  const used = new Set([...spec.pads, ...spec.wires, ...spec.junctions].map((item) => String(item.id)))
  let k = 1
  while (used.has(`${prefix}${k}`)) k += 1
  return `${prefix}${k}`
}

/**
 * Adds a pad.
 *
 * @param {object} raw The spec.
 * @param {number[]} at The pad point [x, y] (um).
 * @param {number} dir The direction into the gap (degrees).
 * @param {object} [sizes={}] The pad's sizes, padSizesOf(...).sizes: inset, back, side, shift, cutout, triangle.
 * @returns {{spec: object, id: string}} The new spec and the pad's id.
 */
export function addPad(raw, at, dir, sizes = {}) {
  const spec = specOf(raw)
  const id = nextId(spec, 'pad')
  return { spec: { ...spec, pads: [...spec.pads, { id, at: roundPt(at), dir: angle360(dir), ...sizes }] }, id }
}

/** The spec with pad `id` moved to `at` (um) and facing `dir` (degrees). */
export function movePad(raw, id, at, dir) {
  const spec = specOf(raw)
  return { ...spec, pads: spec.pads.map((pad) => (pad.id === id ? { ...pad, at: roundPt(at), dir: angle360(dir) } : pad)) }
}

/**
 * Adds a wire of the user's width.
 *
 * @param {object} raw The spec.
 * @param {number[][]} points The wire's points [x, y] (um).
 * @param {number|string} width The wire width (um).
 * @returns {{spec: object, id: string}|null} The new spec and the wire's id, or null when the width is not set or not
 *   above 0.
 */
export function addWire(raw, points, width) {
  if (!(Number(width) > 0)) return null
  const spec = specOf(raw)
  const id = nextId(spec, 'wire')
  return { spec: { ...spec, wires: [...spec.wires, { id, points: points.map(roundPt), width: Number(width) }] }, id }
}

/**
 * The nearest point on any wire to a point.
 *
 * @param {object} raw The spec.
 * @param {number[]} pt The point [x, y] (um).
 * @param {number} tol The largest distance (um).
 * @returns {{d: number, wire: string, at: number[], angle: number}|null} The distance, the wire's id, the point, and
 *   the direction of the segment as drawn (degrees). Null when no wire is that close.
 */
export function nearestOnWire(raw, pt, tol) {
  let best = null
  for (const wire of specOf(raw).wires) {
    const points = wire.points ?? []
    for (let i = 0; i + 1 < points.length; i++) {
      const [a, b] = [points[i], points[i + 1]]
      const dx = b[0] - a[0]
      const dy = b[1] - a[1]
      const lengthSquared = dx * dx + dy * dy
      if (!lengthSquared) continue
      const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lengthSquared))
      const nearest = [a[0] + t * dx, a[1] + t * dy]
      const distance = Math.hypot(nearest[0] - pt[0], nearest[1] - pt[1])
      if (distance <= tol && (!best || distance < best.d)) {
        best = { d: distance, wire: wire.id, at: roundPt(nearest), angle: angle360((Math.atan2(dy, dx) * 180) / Math.PI) }
      }
    }
  }
  return best
}

/**
 * Places a junction on the wire nearest a point, pointing along it.
 *
 * @param {object} raw The spec.
 * @param {number[]} pt The point [x, y] (um).
 * @param {number} tol The largest distance to a wire (um).
 * @param {object} [sizes={}] The user's sizes (um): width (the finger width), finger_length, taper_length, gap.
 * @returns {{spec: object, id: string}|null} The new spec and the junction's id, or null when no wire is that close or
 *   a size is not set.
 */
export function placeJunction(raw, pt, tol, sizes = {}) {
  if (missingOf(sizes, JUNCTION_FIELDS).length) return null
  const spec = specOf(raw)
  const hit = nearestOnWire(spec, pt, tol)
  if (!hit) return null
  const id = nextId(spec, 'jj')
  const sizeFields = Object.fromEntries(JUNCTION_FIELDS.map((k) => [k, Number(sizes[k])]))
  const junction = { id, name: id, wire: hit.wire, at: hit.at, angle: hit.angle, ...sizeFields }
  return { spec: { ...spec, junctions: [...spec.junctions, junction] }, id }
}

/** The spec with junction `id` turned round by 180 degrees. */
export function flipJunction(raw, id) {
  const spec = specOf(raw)
  return { ...spec, junctions: spec.junctions.map((j) => (j.id === id ? { ...j, angle: angle360((j.angle ?? 0) + 180) } : j)) }
}

/** The spec with pad `id` facing the other way. */
export function flipPad(raw, id) {
  const spec = specOf(raw)
  return { ...spec, pads: spec.pads.map((pad) => (pad.id === id ? { ...pad, dir: angle360((pad.dir ?? 0) + 180) } : pad)) }
}

/**
 * Takes out a pad, a junction, or a wire together with the junctions on it.
 *
 * @param {object} raw The spec.
 * @param {{type: 'pad'|'wire'|'junction', id: string}|null} picked The item.
 * @returns {object} The new spec.
 */
export function removeItem(raw, picked) {
  const spec = specOf(raw)
  if (!picked) return spec
  if (picked.type === 'pad') return { ...spec, pads: spec.pads.filter((pad) => pad.id !== picked.id) }
  if (picked.type === 'wire') {
    return {
      ...spec,
      wires: spec.wires.filter((wire) => wire.id !== picked.id),
      junctions: spec.junctions.filter((j) => j.wire !== picked.id),
    }
  }
  if (picked.type === 'junction') return { ...spec, junctions: spec.junctions.filter((j) => j.id !== picked.id) }
  return spec
}

/**
 * Changes fields of the picked item, such as a wire's { width: 3 } or a junction's sizes.
 *
 * @param {object} raw The spec.
 * @param {{type: string, id: string}|null} picked The item.
 * @param {object} fields The fields to merge in.
 * @returns {object} The new spec.
 */
export function updateItem(raw, picked, fields) {
  const spec = specOf(raw)
  const list = LIST_OF_TYPE[picked?.type]
  if (!list) return spec
  return { ...spec, [list]: spec[list].map((item) => (item.id === picked.id ? { ...item, ...fields } : item)) }
}

/** The picked item of the spec, or null. */
export function itemOf(raw, picked) {
  const spec = specOf(raw)
  const list = LIST_OF_TYPE[picked?.type]
  if (!list) return null
  return spec[list].find((item) => item.id === picked.id) ?? null
}

/**
 * What is at a point: a junction first, then a pad (by its edge point), then a wire, unless `types` says otherwise.
 *
 * @param {object} raw The spec.
 * @param {number[]} pt The point [x, y] (um).
 * @param {number} tol The largest distance (um).
 * @param {string[]} [types=['junction', 'pad', 'wire']] The item types to look for, in priority order.
 * @returns {{type: string, id: string}|null} The item, or null.
 */
export function itemAt(raw, pt, tol, types = ['junction', 'pad', 'wire']) {
  const spec = specOf(raw)
  const nearestIn = (list, type) => {
    let best = null
    for (const item of list) {
      const distance = Math.hypot((item.at?.[0] ?? 0) - pt[0], (item.at?.[1] ?? 0) - pt[1])
      if (distance <= tol && (!best || distance < best.d)) best = { d: distance, type, id: item.id }
    }
    return best
  }
  const findOfType = (type) => {
    if (type === 'junction') return nearestIn(spec.junctions, type)
    if (type === 'pad') return nearestIn(spec.pads, type)
    const onWire = nearestOnWire(spec, pt, tol)
    if (!onWire) return null
    return { type: 'wire', id: onWire.wire }
  }
  for (const type of types) {
    const hit = findOfType(type)
    if (hit) return { type: hit.type, id: hit.id }
  }
  return null
}

/**
 * Where a pad goes on a metal edge, in the design's frame.
 *
 * The pad sits at the point of the edge nearest the click, or at the edge's middle when the click is within `magnet`
 * of it. It faces into the gap: out of a metal polygon, or into a cut-out (a gap in the ground).
 *
 * @param {{shape: object, p: number[], q: number[], n: number[]}} faced The edge, from nearestFacedEdge, with its
 *   normal out of the polygon.
 * @param {number[]} world The click [x, y] (mm).
 * @param {number} [magnet=0] Snap distance to the edge's middle (mm).
 * @returns {{at: number[], dir: number}} The pad point (mm) and its direction (degrees).
 */
export function padOnEdge(faced, world, magnet = 0) {
  const { p, q, n, shape } = faced
  const dx = q[0] - p[0]
  const dy = q[1] - p[1]
  const lengthSquared = dx * dx + dy * dy
  const t = lengthSquared ? Math.max(0, Math.min(1, ((world[0] - p[0]) * dx + (world[1] - p[1]) * dy) / lengthSquared)) : 0
  const length = Math.sqrt(lengthSquared)
  const fraction = Math.abs(t - 0.5) * length <= magnet ? 0.5 : t
  const intoGap = shape?.subtract ? [-n[0], -n[1]] : n
  return {
    at: [p[0] + fraction * dx, p[1] + fraction * dy],
    dir: angle360((Math.atan2(intoGap[1], intoGap[0]) * 180) / Math.PI),
  }
}
