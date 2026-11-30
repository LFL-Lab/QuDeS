// Airbridges over a route, as placed by the Design tab's Airbridges tool.
//
// Each airbridge is a plain instance of an airbridge component class. The tool puts them down along the route's
// centerline as the build drew it, meanders and fillets included, and turns each one across the route. Afterwards an
// airbridge is an ordinary instance that can be moved, edited or removed on its own. It remembers the route it was put
// on in `on_route`, so a route's airbridges can be selected, placed again or removed together. Lengths are in mm.

// Segments shorter than this (mm) have no direction and are skipped.
const MIN_SEGMENT_MM = 1e-12

// Number of trial offsets on each side when sliding the whole row to dodge bends.
const SLIDE_STEPS = 200

// Smallest capture radius (mm) when looking for stray airbridges on a very narrow route.
const MIN_STRAY_REACH_MM = 0.002

const routeName = (id) => `${id}_route`

const segmentLength = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1])

/** Whether a library component is an airbridge class, judged by its name. */
export const isAirbridgeClass = (name) => /air.?bridge/i.test(String(name ?? ''))

/**
 * The route `connId` as built in the design the canvas shows (that chip's frame).
 *
 * @param {object} design The build result with its `shapes`.
 * @param {string} connId The route's connection id.
 * @returns {{line: number[][], width: number, span: number} | null} `line` is the longest centerline piece, `width` the
 *   trace width (mm) and `span` the width of the trace and its gaps (mm), which is what a bridge crosses. Null when the
 *   route has no centerline.
 */
export function routeLine(design, connId) {
  const shapes = (design?.shapes ?? []).filter(
    (shape) => shape.component === routeName(connId) && !shape.helper && shape.centerlines?.length,
  )
  const metal = shapes.filter((shape) => !shape.subtract)
  const pool = metal.length ? metal : shapes
  const lines = pool.flatMap((shape) => shape.centerlines)
  if (!lines.length) return null

  const line = lines.reduce((longest, candidate) => (lengthOf(candidate) > lengthOf(longest) ? candidate : longest))
  const widestPath = (list) => Math.max(0, ...list.map((shape) => shape.path_width ?? 0))
  const width = widestPath(metal)
  const span = widestPath(shapes.filter((shape) => shape.subtract)) || width
  return { line, width, span }
}

/**
 * The length of a polyline.
 *
 * @param {number[][]} line Points [x, y] in mm.
 * @returns {number} Length in mm.
 */
export function lengthOf(line) {
  let length = 0
  for (let i = 1; i < line.length; i += 1) length += segmentLength(line[i - 1], line[i])
  return length
}

/**
 * The point `s` mm along a polyline and the line's direction there.
 *
 * @param {number[][]} line Points [x, y] in mm.
 * @param {number} s Distance along the line in mm. Values past the end clamp to the last point.
 * @returns {{point: number[], angle: number}} The point and the direction in degrees.
 */
export function pointAt(line, s) {
  let remaining = s
  let last = null
  for (let i = 1; i < line.length; i += 1) {
    const [a, b] = [line[i - 1], line[i]]
    const length = segmentLength(a, b)
    if (length < MIN_SEGMENT_MM) continue
    last = [a, b]
    if (remaining <= length || i === line.length - 1) {
      const t = Math.min(1, Math.max(0, remaining / length))
      return {
        point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
        angle: (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI,
      }
    }
    remaining -= length
  }
  // Past a final segment too short to count: the end of the last one that does.
  if (last) return { point: last[1], angle: (Math.atan2(last[1][1] - last[0][1], last[1][0] - last[0][0]) * 180) / Math.PI }
  return { point: line[0], angle: 0 }
}

/**
 * The straight stretches of a polyline.
 *
 * A stretch is a run of segments that turn by less than `turnDeg` where they meet. A filleted bend is many short
 * segments that each turn a little, so it does not count as straight. A slanted straight does.
 *
 * @param {number[][]} line Points [x, y] in mm.
 * @param {number} [turnDeg=0.5] Largest turn (degrees) between segments of one stretch.
 * @returns {{s0: number, s1: number}[]} Start and end of each stretch, in mm along the line.
 */
export function straightRuns(line, turnDeg = 0.5) {
  const runs = []
  let s = 0
  let start = 0
  let direction = null
  for (let i = 1; i < line.length; i += 1) {
    const [a, b] = [line[i - 1], line[i]]
    const length = segmentLength(a, b)
    if (length < MIN_SEGMENT_MM) continue
    const heading = Math.atan2(b[1] - a[1], b[0] - a[0])
    if (direction != null) {
      const turn = Math.abs(((heading - direction + 3 * Math.PI) % (2 * Math.PI)) - Math.PI)
      if (turn > (turnDeg * Math.PI) / 180) {
        runs.push({ s0: start, s1: s })
        start = s
      }
    }
    direction = heading
    s += length
  }
  if (s > start) runs.push({ s0: start, s1: s })
  return runs
}

/**
 * Where the airbridges go along a route.
 *
 * They sit `spacing` mm apart, none closer than `margin` mm to either end, with the row centered so both ends keep the
 * same leftover.
 *
 * With `straight` on (the default) the row then avoids bends in three steps. First the whole row slides along the
 * route, by at most half the spacing and with the spacing kept, to the offset that leaves the fewest on a bend. Next,
 * each one still on a bend moves to the nearest straight stretch at least `minRun` mm long, `clear` mm in from that
 * stretch's ends, by at most `maxShift` mm. The short flat between the two quarter turns of a meander's U counts as
 * part of the bend. With no straight that near, it stays on the bend. Finally, when two would come closer than
 * `minGap` mm, the second moves on along its stretch if it can, and otherwise is pushed on to keep the gap, even onto a
 * bend; it is dropped when that takes it past the end margin.
 *
 * `minRun` and `clear` are the user's and have no default. Without them nothing is placed while `straight` is on.
 *
 * @param {number[][]} line The route centerline, points [x, y] in mm.
 * @param {object} options
 * @param {number} options.spacing Distance between airbridges (mm).
 * @param {number} [options.margin=0] Smallest distance from either end (mm).
 * @param {boolean} [options.straight=true] Move airbridges off bends.
 * @param {number|null} [options.clear=null] Distance kept from the ends of a straight stretch (mm).
 * @param {number|null} [options.minRun=null] Shortest straight stretch an airbridge may stand on (mm).
 * @param {number|null} [options.maxShift=null] Farthest an airbridge may move to reach a straight (mm). Half the
 *   spacing when null.
 * @param {number|null} [options.minGap=null] Closest two airbridges may come (mm). The larger of a third of the spacing
 *   and twice `clear` when null.
 * @returns {{s: number, point: number[], angle: number}[]} Each station's distance along the line (mm), its point and
 *   the route's direction there (degrees).
 */
export function stations(line, { spacing, margin = 0, straight = true, clear = null, minRun = null, maxShift = null, minGap = null }) {
  const total = lengthOf(line)
  const room = total - 2 * margin
  if (!(spacing > 0) || !(margin >= 0) || room < 0) return []
  if (straight && !(clear != null && clear >= 0 && minRun != null && minRun >= 0)) return []

  const count = Math.floor(room / spacing + 1e-9) + 1
  const start = (total - (count - 1) * spacing) / 2
  let positions = Array.from({ length: count }, (_, k) => start + k * spacing)
  if (straight) {
    const reach = maxShift ?? spacing / 2
    const gap = minGap ?? Math.max(spacing / 3, 2 * clear)
    const spots = standingSpots(line, total, { margin, clear, minRun })
    positions = slideOffBends(positions, spots, { spacing, margin, total })
    positions = moveOntoStraights(positions, spots, { reach, gap })
    positions = positions.filter((s) => s <= total - margin + 1e-9)
  }
  return positions.map((s) => ({ s, ...pointAt(line, s) }))
}

/** The intervals [a, b] (mm along the line) an airbridge may stand on: straights, `clear` in, inside the margins. */
function standingSpots(line, total, { margin, clear, minRun }) {
  return straightRuns(line)
    .filter((run) => run.s1 - run.s0 >= minRun - 1e-12)
    .map((run) => [Math.max(run.s0 + clear, margin), Math.min(run.s1 - clear, total - margin)])
    .filter(([a, b]) => b >= a)
}

/**
 * Slides the whole row, spacing kept and inside the end margins, to the smallest offset that puts the fewest
 * positions off a straight.
 */
function slideOffBends(positions, spots, { spacing, margin, total }) {
  const isOnSpot = (s) => spots.some(([a, b]) => s >= a - 1e-12 && s <= b + 1e-12)
  const lowest = margin - positions[0]
  const highest = total - margin - positions.at(-1)
  let best = { offset: 0, misses: positions.filter((s) => !isOnSpot(s)).length }
  for (let k = 0; k <= SLIDE_STEPS && best.misses > 0; k += 1) {
    for (const sign of [1, -1]) {
      const offset = sign * ((spacing / 2) * k) / SLIDE_STEPS
      if (offset < lowest - 1e-12 || offset > highest + 1e-12) continue
      const misses = positions.filter((s) => !isOnSpot(s + offset)).length
      if (misses < best.misses) best = { offset, misses }
    }
  }
  return positions.map((s) => s + best.offset)
}

/** The nearest point of any spot to `s`, with the end `b` of the spot it lies in, or null with no spots. */
function nearestSpot(spots, s) {
  let best = null
  for (const [a, b] of spots) {
    const p = Math.min(Math.max(s, a), b)
    if (!best || Math.abs(p - s) < Math.abs(best.p - s)) best = { p, b }
  }
  return best
}

/** Moves each position onto its nearest straight within `reach`, keeping neighbors at least `gap` apart. */
function moveOntoStraights(positions, spots, { reach, gap }) {
  const placed = []
  for (const s of positions) {
    const near = nearestOnStretch(nearestSpot(spots, s), s, reach)
    let p = near ? near.p : s
    const previous = placed.at(-1)
    if (previous != null && p - previous < gap) {
      // Push it on along its stretch, as long as it stays on the stretch and near where it was.
      const pushed = previous + gap
      if (near && pushed <= near.b && Math.abs(pushed - s) <= reach) p = pushed
      else p = s
      // Failing that, keep the gap even if it ends up on the bend.
      if (p - previous < gap) p = Math.max(s, previous + gap)
    }
    placed.push(p)
  }
  return placed
}

// The nearest point of a straight stretch, when it is no farther than `reach` from `s`.
const nearestOnStretch = (best, s, reach) => (best && Math.abs(best.p - s) <= reach + 1e-12 ? best : null)

// Airbridges are named AB1, AB2... whatever their class, since a class's own initials could clash, e.g. a launcher's L.
function nextId(doc) {
  const taken = new Set(doc.instances.map((instance) => instance.id))
  let n = 1
  while (taken.has(`AB${n}`)) n += 1
  return `AB${n}`
}

const round = (v, nd = 7) => Math.round(v * 10 ** nd) / 10 ** nd

/**
 * The airbridges put on a route.
 *
 * @param {object} doc The layout document.
 * @param {string|null} [connId=null] The route. Null selects every airbridge put on any route.
 * @returns {object[]} The matching instances.
 */
export const airbridgesOf = (doc, connId = null) => doc.instances.filter((i) => i.on_route && (connId == null || i.on_route === connId))

/**
 * The bridge length that spans the trace and its gaps with some overhang, as a length option.
 *
 * @param {number} span Width of the trace and its gaps (mm).
 * @param {number} overhang Extra length on each side (mm).
 * @returns {string} The length in um, e.g. '30um'.
 */
export const spanOption = (span, overhang) => `${round((span + 2 * overhang) * 1000, 4)}um`

/**
 * Puts airbridges of class `component` along route `connId`, replacing any it had.
 *
 * One goes at each station, turned across the route, since an airbridge class's bridge runs along its own x.
 *
 * @param {object} doc The layout document.
 * @param {string} connId The route.
 * @param {string} component The airbridge class.
 * @param {{point: number[], angle: number}[]} places The stations from `stations`.
 * @param {object} [options]
 * @param {object} [options.params={}] Options set on every airbridge.
 * @param {string|null} [options.chip=null] The chip they go on, in a chip stack.
 * @returns {{doc: object, ids: string[]} | {error: string}} The new document and the new ids, or an error message.
 */
export function placeAirbridges(doc, connId, component, places, { params = {}, chip = null } = {}) {
  if (!component) return { error: 'Pick the airbridge class to put down' }
  if (!places.length) return { error: 'No room on the route for an airbridge with that spacing and end margin' }
  let next = { ...doc, instances: doc.instances.filter((i) => i.on_route !== connId) }
  const ids = []
  for (const place of places) {
    const id = nextId(next)
    const instance = {
      id,
      component,
      params: { ...params },
      x: round(place.point[0]),
      y: round(place.point[1]),
      rotation: round(((place.angle + 90) % 360 + 360) % 360, 4),
      mirror: false,
      on_route: connId,
      ...(chip && doc.stack ? { chip } : {}),
    }
    next = { ...next, instances: [...next.instances, instance] }
    ids.push(id)
  }
  return { doc: next, ids }
}

/**
 * The document without a route's airbridges.
 *
 * @param {object} doc The layout document.
 * @param {string|null} [connId=null] The route. Null removes every airbridge put on any route.
 * @returns {object} The new document.
 */
export function removeAirbridges(doc, connId = null) {
  const removed = new Set(airbridgesOf(doc, connId).map((i) => i.id))
  return { ...doc, instances: doc.instances.filter((i) => !removed.has(i.id)) }
}

/**
 * Sets one option on each of `ids`.
 *
 * Setting the default, an empty string or null removes the option, so the class's own default applies.
 *
 * @param {object} doc The layout document.
 * @param {string[]} ids The instances to change.
 * @param {string} name The option name.
 * @param {*} value The new value.
 * @param {*} defaultValue The class's default for the option.
 * @returns {object} The new document.
 */
export function setParamOn(doc, ids, name, value, defaultValue) {
  const selected = new Set(ids)
  const isDefault = JSON.stringify(value) === JSON.stringify(defaultValue)
  return {
    ...doc,
    instances: doc.instances.map((instance) => {
      if (!selected.has(instance.id)) return instance
      const params = { ...instance.params }
      if (isDefault || value === '' || value == null) delete params[name]
      else params[name] = value
      return { ...instance, params }
    }),
  }
}

// The shortest distance (mm) from a point to a polyline.
function distanceTo(line, [px, py]) {
  let best = Infinity
  for (let i = 1; i < line.length; i += 1) {
    const [a, b] = [line[i - 1], line[i]]
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]]
    const lengthSquared = dx * dx + dy * dy
    let t = 0
    if (lengthSquared > 0) t = Math.min(1, Math.max(0, ((px - a[0]) * dx + (py - a[1]) * dy) / lengthSquared))
    best = Math.min(best, Math.hypot(px - (a[0] + dx * t), py - (a[1] + dy * t)))
  }
  return best
}

/**
 * Airbridges over route `connId` that are not linked to it, e.g. put down by hand or by the assistant.
 *
 * A stray is an instance of an airbridge class on the route's chip whose middle lies on the route's centerline.
 *
 * @param {object} doc The layout document.
 * @param {object} design The build the canvas shows (that chip's frame).
 * @param {string} connId The route.
 * @param {object} [options]
 * @param {string|null} [options.chip=null] The route's chip.
 * @param {function(object): string|null} [options.chipOf] The chip an instance is on.
 * @param {number|null} [options.tolerance=null] Largest distance from the centerline (mm). Half the trace and gaps
 *   when null.
 * @returns {string[]} The ids of the stray airbridges.
 */
export function strayAirbridges(doc, design, connId, { chip = null, chipOf = () => null, tolerance = null } = {}) {
  const built = routeLine(design, connId)
  if (!built) return []
  const reach = tolerance ?? Math.max(built.span / 2, MIN_STRAY_REACH_MM)
  return doc.instances
    .filter((i) => isAirbridgeClass(i.component) && i.on_route !== connId && (!chip || chipOf(i) === chip))
    .filter((i) => distanceTo(built.line, [i.x, i.y]) <= reach)
    .map((i) => i.id)
}

/**
 * Links `ids` to route `connId`, so they are selected, placed again and removed with it.
 *
 * @param {object} doc The layout document.
 * @param {string[]} ids The instances to link.
 * @param {string} connId The route.
 * @returns {object} The new document.
 */
export function linkAirbridges(doc, ids, connId) {
  const selected = new Set(ids)
  return { ...doc, instances: doc.instances.map((i) => (selected.has(i.id) ? { ...i, on_route: connId } : i)) }
}
