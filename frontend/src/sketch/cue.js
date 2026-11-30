// What a parameter stands for in the drawing.
//
// While a parameter is pointed at or picked in the Parameters tab, the canvas shows one dimension arrow where the
// drawing measures it (the side of a pad it is the width of, the gap it keeps between two shapes, a circle's radius) and
// outlines the shapes it moves. It shows one arrow, not one per place it is used: a cross arm length that moves all four
// arms is shown on one of them.
import { evaluate } from './model.js'
import { nameRe } from './ops.js'

const TOL = 1e-4 // um: two coordinates this close are the same
const shown = (v) => +Number(v).toPrecision(6)

// Relative size of the probe step used to see how each corner moves as the parameter grows, and its floor (um).
const PROBE_STEP_RELATIVE = 1e-3
const PROBE_STEP_MIN = 1e-3
// How close a rate of change must be to 1 to count as "grows one to one with the parameter".
const UNIT_RATE_TOL = 1e-3
// A corner whose rate of change is below this does not move with the parameter.
const MOVING_RATE = 1e-6
// Relative tolerance for a shape size to equal the parameter's value.
const SIZE_MATCH_RELATIVE = 1e-6
// Candidate kinds, in the order they are preferred. Kinds below SIZE_OF_OTHER measure the parameter itself.
const RANK_SIZE = 0
const RANK_SAME_SHAPE_ADJACENT = 1
const RANK_SAME_SHAPE = 2
const RANK_TWO_SHAPES = 3
const RANK_FROM_ORIGIN = 4
const RANK_SIZE_OF_OTHER = 5

/** Compare two rank tuples element by element; a missing element counts as 0. */
function compareRanks(p, q) {
  for (let k = 0; k < Math.max(p.length, q.length); k++) {
    if ((p[k] ?? 0) !== (q[k] ?? 0)) return (p[k] ?? 0) - (q[k] ?? 0)
  }
  return 0
}

/** Map each point id to the shape that owns it, its index there, the point count and whether the shape is closed. */
function pointOwners(d) {
  const owner = new Map()
  for (const s of d.shapes) {
    const points = s.points ?? []
    points.forEach((pt, i) => {
      owner.set(pt.id, { sid: s.id, i, n: s.points.length, closed: s.kind === 'polygon' })
    })
  }
  return owner
}

/** The arrow of a repeat shape's step and its label: along x, along y, or the diagonal when both are used. */
function repeatStep(s, offset, uses) {
  const [dx, dy] = offset
  const usesDx = uses(s.dx)
  const usesDy = uses(s.dy)
  if (usesDx && !usesDy) return { axis: 'x', length: dx, text: s.dx }
  if (usesDy && !usesDx) return { axis: 'y', length: dy, text: s.dy }
  return { axis: null, length: Math.hypot(dx, dy), text: `hypot(${s.dx}, ${s.dy})` }
}

/**
 * Work out what a parameter stands for in the drawing.
 *
 * A parameter that is only used through others (w = 2*r) shows what the first of those stands for.
 *
 * @param {object} d The sketch document.
 * @param {object} ev The evaluated sketch (from model.evaluate).
 * @param {string} name The parameter.
 * @param {Set<string>} [seen] Parameters already visited, to stop cycles through other parameters.
 * @returns {{ value: number | null, dims: { a: number[], b: number[], axis: ('x' | 'y' | null), label: string }[],
 *   points: number[][], shapes: string[], label: string }} The cue. `dims` holds one arrow at most (axis null means along
 *   a-b), `points` every corner it rounds (or a pin it places when there is nothing else, in um) and `shapes` the ids of
 *   the shapes to outline. Everything is empty when the parameter drives nothing.
 */
export function paramCue(d, ev, name, seen = new Set()) {
  const value = ev.params?.[name] ?? null
  const label = `${name} = ${shown(value)}`
  const out = { value, dims: [], points: [], shapes: [], label }
  if (value === null || value === undefined || !Number.isFinite(Number(value)) || seen.has(name)) return out
  seen.add(name)
  const uses = (text) => text !== undefined && text !== null && nameRe(name).test(String(text))
  const pointAt = (pid) => ev.points?.[pid]

  // How each corner moves as the parameter grows. What it measures is a distance that grows one to one with it.
  const step = Math.max(PROBE_STEP_MIN, Math.abs(value) * PROBE_STEP_RELATIVE)
  let moved = null
  try {
    moved = evaluate(d, { [name]: Number(value) + step })
  } catch {
    moved = null
  }
  const rate = (pid, i) => {
    const after = moved?.points?.[pid]
    const before = pointAt(pid)
    return after && before ? (after[i] - before[i]) / step : 0
  }
  const owner = pointOwners(d)
  const pids = Object.keys(ev.points ?? {}).filter((pid) => owner.has(pid) && pointAt(pid))

  // Candidate arrows, best first by `rank`: [kind, how far apart sideways, ...].
  const candidates = []
  const add = (rank, dim) => candidates.push({ rank, dim })
  const isOne = (x) => Math.abs(x - 1) < UNIT_RATE_TOL

  if (Math.abs(value) > TOL) {
    for (const [axis, i] of [['x', 0], ['y', 1]]) {
      // Points bucketed by their coordinate on this axis, so a lookup only scans neighboring buckets.
      const buckets = new Map()
      for (const pid of pids) {
        const key = Math.round(pointAt(pid)[i] / TOL)
        if (!buckets.has(key)) buckets.set(key, [])
        buckets.get(key).push(pid)
      }
      const near = (v) => {
        const key = Math.round(v / TOL)
        return [key - 1, key, key + 1]
          .flatMap((j) => buckets.get(j) ?? [])
          .filter((pid) => Math.abs(pointAt(pid)[i] - v) <= TOL * 1.5)
      }
      const length = Math.abs(value)
      for (const pa of pids) {
        const a = pointAt(pa)
        // A pair `length` apart whose distance grows with the parameter.
        for (const pb of near(a[i] + length)) {
          if (!isOne((rate(pb, i) - rate(pa, i)) * Math.sign(value))) continue
          const ownerA = owner.get(pa)
          const ownerB = owner.get(pb)
          const sameShape = ownerA.sid === ownerB.sid
          const wrapsAround = ownerA.closed && Math.abs(ownerA.i - ownerB.i) === ownerA.n - 1
          const adjacent = sameShape && (Math.abs(ownerA.i - ownerB.i) === 1 || wrapsAround)
          let kind = RANK_TWO_SHAPES
          if (sameShape) kind = adjacent ? RANK_SAME_SHAPE_ADJACENT : RANK_SAME_SHAPE
          add([kind, Math.abs(a[1 - i] - pointAt(pb)[1 - i])], { a, b: pointAt(pb), axis, label })
        }
        // Or a corner that far from the origin, moving away from it.
        const atLength = Math.abs(Math.abs(a[i]) - length) <= TOL * 1.5
        if (atLength && isOne(rate(pa, i) * Math.sign(a[i]) * Math.sign(value))) {
          const foot = i === 0 ? [0, a[1]] : [a[0], 0]
          add([RANK_FROM_ORIGIN, a[i] < 0 ? 1 : 0, i, Math.abs(a[1 - i])], { a: foot, b: a, axis, label })
        }
      }
    }
  }

  // Sizes of whole shapes and pins.
  const sized = (length, a, b, axis, text) => {
    const tolerance = SIZE_MATCH_RELATIVE * Math.max(1, Math.abs(value))
    if (Math.abs(Math.abs(length) - Math.abs(value)) <= tolerance) {
      add([RANK_SIZE, 0], { a, b, axis, label })
    } else {
      add([RANK_SIZE_OF_OTHER, 0], { a, b, axis, label: `${String(text).replace(/\s+/g, '')} = ${shown(length)}` })
    }
  }
  for (const s of d.shapes) {
    const e = ev.shapes?.find((x) => x.id === s.id)
    if (!e) continue
    if (s.kind === 'circle') {
      if (uses(s.r)) sized(e.r, [e.cx, e.cy], [e.cx + e.r, e.cy], null, s.r)
      if (uses(s.cx)) sized(e.cx, [0, e.cy], [e.cx, e.cy], 'x', s.cx)
      if (uses(s.cy)) sized(e.cy, [e.cx, 0], [e.cx, e.cy], 'y', s.cy)
      if (['r', 'cx', 'cy'].some((field) => uses(s[field]))) out.shapes.push(s.id)
    } else if (s.kind === 'path' && uses(s.width) && e.outline?.length > 1) {
      // Across the first segment, at its middle.
      const [a, b] = e.outline
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
      const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
      const normal = [(-(b[1] - a[1]) / length) * (e.width / 2), ((b[0] - a[0]) / length) * (e.width / 2)]
      sized(
        e.width,
        [middle[0] - normal[0], middle[1] - normal[1]],
        [middle[0] + normal[0], middle[1] + normal[1]],
        null,
        s.width,
      )
      out.shapes.push(s.id)
    } else if (s.kind === 'repeat') {
      const source = ev.shapes.find((x) => x.id === s.of)
      const p0 = source?.polygon?.[0] ?? source?.outline?.[0]
      if (p0 && e.offsets?.length && (uses(s.dx) || uses(s.dy))) {
        const [dx, dy] = e.offsets[0]
        const repeat = repeatStep(s, e.offsets[0], uses)
        sized(repeat.length, p0, [p0[0] + dx, p0[1] + dy], repeat.axis, repeat.text)
      }
      if (['dx', 'dy', 'count'].some((field) => uses(s[field]))) out.shapes.push(s.id)
    } else if (s.kind === 'bridge') {
      if (['radius', 'angle', 'angle_b', 'tension'].some((field) => uses(s[field]))) out.shapes.push(s.id)
    } else if (s.kind === 'attach') {
      const usedBySite = (site) => ['angle', 'cx', 'cy', 'dx', 'dy'].some((field) => uses(site[field]))
      if (s.sites.some(usedBySite)) out.shapes.push(s.id)
    }
  }
  for (const pin of d.pins) {
    const e = ev.pins?.find((x) => x.name === pin.name)
    if (!e || !uses(pin.width)) continue
    const rad = (e.angle * Math.PI) / 180
    const half = [(Math.sin(rad) * e.width) / 2, (-Math.cos(rad) * e.width) / 2]
    sized(e.width, [e.x - half[0], e.y - half[1]], [e.x + half[0], e.y + half[1]], null, pin.width)
  }

  candidates.sort((p, q) => compareRanks(p.rank, q.rank))
  const best = candidates[0]
  if (best && best.rank[0] < RANK_SIZE_OF_OTHER) out.dims.push(best.dim)

  // Every corner it rounds (fillet, chamfer, a rounded corner of a combined shape), marked.
  for (const s of d.shapes) {
    for (const pt of s.points ?? []) {
      if ((uses(pt.fillet) || uses(pt.chamfer)) && pointAt(pt.id)) out.points.push(pointAt(pt.id))
    }
    if (s.kind !== 'boolean') continue
    for (const round of ev.shapes?.find((x) => x.id === s.id)?.rounds ?? []) {
      if (uses(s.rounds?.find((x) => x.at === round.at)?.r)) out.points.push([round.x, round.y])
    }
  }
  // Nothing else to show: a pin it places, else a size it enters into (r = L/4).
  if (!out.dims.length && !out.points.length) {
    const pin = d.pins.find(
      (x) => ['x', 'y', 'angle'].some((field) => uses(x[field])) && ev.pins?.some((e) => e.name === x.name),
    )
    if (pin) {
      const e = ev.pins.find((x) => x.name === pin.name)
      out.points.push([e.x, e.y])
    } else if (best) {
      out.dims.push(best.dim)
    }
  }

  // The shapes it moves, outlined.
  const outlined = new Set(out.shapes)
  for (const pid of pids) {
    if (Math.abs(rate(pid, 0)) > MOVING_RATE || Math.abs(rate(pid, 1)) > MOVING_RATE) outlined.add(owner.get(pid).sid)
  }
  for (const s of d.shapes) {
    for (const pt of s.points ?? []) {
      if (uses(pt.fillet) || uses(pt.chamfer)) outlined.add(s.id)
    }
  }
  out.shapes = [...outlined]

  // Only used through other parameters: what the first of those stands for.
  if (!out.dims.length && !out.points.length) {
    for (const p of d.params) {
      if (p.name === name || !uses(p.value)) continue
      const more = paramCue(d, ev, p.name, seen)
      if (more.dims.length || more.points.length) {
        out.dims = more.dims
        out.points = more.points
        out.shapes = [...new Set([...out.shapes, ...more.shapes])]
        break
      }
    }
  }
  return out
}
