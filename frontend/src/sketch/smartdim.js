// The Smart dimension tool of the Component Builder, like a CAD sketch's smart dimension.
//
// Pick a corner, a side or the origin (or two of them) and it measures what the picks have between them: a side's
// length, the distance between two corners and its x and y parts, a corner's distance from a side, the angle between two
// sides, or a corner's position from the origin. A measurement can then be set to a new value in one of two ways:
//
//   - constrain: as a driving dimension, the distance or length constraint that the Dimension tool and the Constraints
//     tab make (or the existing one changed), so the value holds when other sizes change. A formula or a parameter
//     name works too.
//   - move: the geometry is moved once, through what places it as dragging does, and nothing new holds it there.
//
// As with the Design tab's Smart measure, you choose what moves to get there (the movers): either picked corner or side,
// the whole shape of either, or a parameter that changes the measurement.
//
// Picks are { kind: 'vertex', pid } | { kind: 'edge', sid, index } | { kind: 'origin' }. Lengths are micrometers and
// angles degrees.
import { evaluate } from './model.js'
import { fmt } from './expr.js'
import { addConstraint, findPoint, isNumberText, round, translateShape } from './ops.js'
import { addLength, gapDim, sideOf } from './bind.js'
import { dragAxis, dragPoint } from './solve.js'

const TOL = 1e-6
const DEG = 180 / Math.PI
const samePair = (c, a, b) => (c.a === a && c.b === b) || (c.a === b && c.b === a)
const sub = (p, q) => [p[0] - q[0], p[1] - q[1]]
const len = (v) => Math.hypot(v[0], v[1])
// The angle from direction u to direction v, in (-180, 180] degrees.
const turn = (u, v) => Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1]) * DEG

// The secant search in solve(): at most this many rounds; done when within SOLVE_STOP of the target (relative, at least
// 1 um or degree), accepted after the last round when within SOLVE_ACCEPT; a change below FLAT counts as none.
const SOLVE_ROUNDS = 30
const SOLVE_STOP = 1e-7
const SOLVE_ACCEPT = 1e-5
const FLAT = 1e-12
// A mover whose probe changes the measurement by less than this does not change it.
const MOVER_EFFECT = 1e-9
// A parameter's probe step: this fraction of its value, at least PARAM_MIN_STEP.
const PARAM_STEP_FRACTION = 0.05
const PARAM_MIN_STEP = 0.5
// Two sides are parallel when the sine of the angle between them is below this.
const PARALLEL_SINE = 1e-9

const NO_LABEL = { key: '', label: '', suggest: '' }
const NOT_MOVED = 'Nothing places it that can be changed (it is fixed, or set by a formula of other corners)'
const NO_EFFECT = 'Moving it does not change this measurement (it is fixed, or placed by something else)'

/** Whether two picks are the same part of the drawing. */
export const samePick = (p, q) => {
  if (!p || !q || p.kind !== q.kind) return false
  if (p.kind === 'origin') return true
  if (p.kind === 'vertex') return p.pid === q.pid
  return p.sid === q.sid && p.index === q.index
}

/**
 * A pick as what it is on the drawing now.
 *
 * @returns {object | null} { kind, at (a point) or ends ([a, b] for a side), ids, label }; null when the pick is gone.
 */
function partOf(d, ev, p) {
  if (p?.kind === 'origin') return { kind: 'origin', at: [0, 0], ids: [], label: 'the origin' }
  if (p?.kind === 'vertex') {
    const at = ev.points[p.pid]
    if (!at || !findPoint(d, p.pid)) return null
    return { kind: 'vertex', at, ids: [p.pid], label: p.pid }
  }
  if (p?.kind === 'edge') {
    const side = sideOf(d, ev, p.sid, p.index)
    if (!side) return null
    return { kind: 'edge', ends: side.at, ids: side.ids, run: side.run, label: `side ${side.ids[0]}–${side.ids[1]}` }
  }
  return null
}

const numberOf = (text) => (isNumberText(String(text).trim()) ? Number(String(text).trim()) : null)
const moved = (d0, d) => (d === d0 ? { error: NOT_MOVED } : { defn: d })

/** The axis a distance square to a side runs along: x for a vertical side, y for a horizontal one, null if slanted. */
function axisAcross(run) {
  if (run === 'v') return 'x'
  if (run === 'h') return 'y'
  return null
}

// --- what a constraint sets ------------------------------------------------------------------------------------------

/**
 * Constrain the length between corners a and b.
 *
 * The length constraint already there is changed. Otherwise a side held level or upright gets a distance along its axis,
 * and any other pair a new length constraint.
 */
function constrainLength(dd, a, b, text) {
  const existing = dd.constraints.find((c) => c.type === 'length' && samePair(c, a, b))
  if (existing) {
    return { defn: { ...dd, constraints: dd.constraints.map((c) => (c.id === existing.id ? { ...c, value: text } : c)) } }
  }
  const level = dd.constraints.find((c) => (c.type === 'horizontal' || c.type === 'vertical') && samePair(c, a, b))
  if (level) {
    const axis = level.type === 'horizontal' ? 'x' : 'y'
    return gapDim(dd, evaluate(dd), [a], [b], axis, NO_LABEL).apply(dd, text)
  }
  return addLength(dd, evaluate(dd), a, b, text)
}

/** Constrain the distance along `axis` between corners A and corners B (the corners that place each part). */
const constrainGap = (A, B, axis) => (dd, text) => gapDim(dd, evaluate(dd), A, B, axis, NO_LABEL).apply(dd, text)

// --- the measurements ----------------------------------------------------------------------------------------------

function dim(key, label, value, a, b, extra) {
  return { key, label, value, unit: 'µm', a, b, axis: null, constrain: null, why: null, ...extra }
}

/** A straight distance from point pa (which moves) to pb (which stays), then its x and y parts. */
function pointDims(pa, pb, { key, moveTo, moveAxis, constrainLen, constrainAxis, why }) {
  const v = sub(pb, pa)
  const L = len(v)
  const moveAlong = (dd, value) => {
    if (L < TOL) return { error: 'The two are at the same place: no direction to move along' }
    return moveTo(dd, [pa[0] + (v[0] / L) * value, pa[1] + (v[1] / L) * value])
  }
  const dims = [
    dim(`${key}:len`, 'Distance', L, pa, pb, {
      move: moveAlong,
      constrain: constrainLen,
      why: constrainLen ? null : why,
    }),
  ]
  for (const [axis, k, label] of [['x', 0, 'Horizontal (dx)'], ['y', 1, 'Vertical (dy)']]) {
    const sign = v[k] < 0 ? -1 : 1
    dims.push(dim(`${key}:${axis}`, label, Math.abs(v[k]), pa, pb, {
      axis,
      move: (dd, value) => moveAxis(dd, axis, pa[k] + sign * value),
      constrain: constrainAxis ? (dd, text) => constrainAxis(dd, text, axis) : null,
      why: constrainAxis ? null : why,
    }))
  }
  return dims
}

/**
 * Measure what one or two picks have between them.
 *
 * Each measurement is { key, label, value, unit, a, b, axis, angle, constrain, move, why }. `a` and `b` are where to draw
 * it (um). `axis` is 'x' or 'y' for a part along one axis. `angle` is { at, from, to } for an angle. `constrain(d, text)`
 * and `move(d, value)` return { defn } or { error }; `constrain` is null when the measurement cannot be a constraint, with
 * `why` saying so.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {object[]} picks One or two picks.
 * @returns {{ dims: object[], reason: string | null }} The measurements, the one the picks are most likely about first;
 *   or none and the reason.
 */
export function smartDims(d, ev, picks) {
  const parts = picks.map((p) => partOf(d, ev, p))
  if (!parts.length || parts.some((p) => !p)) return { dims: [], reason: 'Pick a corner, a side or the origin' }
  if (parts.length === 2 && samePick(picks[0], picks[1])) return { dims: [], reason: 'Both picks are the same part' }

  if (parts.length === 1) {
    const [P] = parts
    if (P.kind === 'origin') return { dims: [], reason: 'Now pick a corner or a side to measure from the origin' }
    if (P.kind === 'vertex') return { dims: positionDims(d, P), reason: null }
    return { dims: sideDims(d, P), reason: null }
  }

  // The origin with another pick measures that pick's position. A corner first and a side or the origin second is the
  // same measurement as the other way round.
  let [A, B] = parts
  let other = null
  if (A.kind === 'origin') other = B
  else if (B.kind === 'origin') other = A
  if (other) {
    const dims = other.kind === 'vertex' ? positionDims(d, other) : edgeFromOrigin(d, other)
    return { dims, reason: null }
  }
  if (A.kind === 'edge' && B.kind === 'vertex') [A, B] = [B, A]

  if (A.kind === 'vertex' && B.kind === 'vertex') return { dims: twoCorners(d, A, B), reason: null }
  if (A.kind === 'vertex') return { dims: cornerToSide(d, A, B), reason: null }
  return twoSides(d, A, B)
}

/** The unit direction a measurement is taken along: its axis for an x or y part, else from a to b. */
function directionOf(m) {
  if (m.axis === 'x' && /:x$/.test(m.key)) return [1, 0]
  if (m.axis === 'y' && /:y$/.test(m.key)) return [0, 1]
  const v = sub(m.b, m.a)
  const L = len(v)
  return L > TOL ? [v[0] / L, v[1] / L] : [1, 0]
}

/**
 * Measure picks as smartDims does, with what movers() needs added.
 *
 * Each measurement also holds its `picks` and either `dir` (the unit vector it is measured along) or, for an angle,
 * `pivot` (the point it turns about).
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {object[]} picks One or two picks.
 * @returns {{ dims: object[], reason: string | null }} As smartDims.
 */
export function smartDimsOf(d, ev, picks) {
  const result = smartDims(d, ev, picks)
  return {
    ...result,
    dims: result.dims.map((m) => {
      if (m.angle) return { ...m, picks, pivot: m.angle.at }
      return { ...m, picks, dir: directionOf(m) }
    }),
  }
}

// --- what moves --------------------------------------------------------------------------------------------------------

/** The value of measurement `key` of `picks` in definition dd, or null when it is gone. */
function measure(dd, picks, key) {
  const m = smartDims(dd, evaluate(dd), picks).dims.find((x) => x.key === key)
  return m ? m.value : null
}

const rotated = (p, c, deg) => {
  const a = deg / DEG
  const [x, y] = [p[0] - c[0], p[1] - c[1]]
  return [c[0] + x * Math.cos(a) - y * Math.sin(a), c[1] + x * Math.sin(a) + y * Math.cos(a)]
}

/**
 * Find t with measure(family(t)) = target by the secant method from t = 0, with `h` the first step.
 *
 * The measurements are linear in a move along their direction, so this takes a step or two.
 *
 * @returns {{ defn: object } | { error: string }} The definition at the solution, or why there is none.
 */
function solve(d, family, picks, key, target, h) {
  let t0 = 0
  let t1 = h
  const residual = (t) => {
    const dd = family(t)
    const value = dd ? measure(dd, picks, key) : null
    return value === null ? null : { dd, r: value - target }
  }
  let a = residual(t0)
  let b = residual(t1)
  if (!a || !b) return { error: 'The measurement is lost along the way' }
  if (Math.abs(b.r - a.r) < FLAT) return { error: NO_EFFECT }
  const scale = Math.max(1, Math.abs(target))
  for (let i = 0; i < SOLVE_ROUNDS; i++) {
    if (Math.abs(b.r) <= SOLVE_STOP * scale) return { defn: b.dd }
    const slope = (b.r - a.r) / (t1 - t0)
    if (Math.abs(slope) < FLAT) break
    const t2 = t1 - b.r / slope
    const c = residual(t2)
    if (!c) break
    t0 = t1
    a = b
    t1 = t2
    b = c
  }
  if (Math.abs(b.r) <= SOLVE_ACCEPT * scale) return { defn: b.dd }
  return { error: 'It cannot reach that value by moving this' }
}

/** The id of the shape a pick belongs to, or null for the origin. */
function shapeIdOf(d, pick) {
  if (pick.kind === 'vertex') return findPoint(d, pick.pid)?.shape.id
  if (pick.kind === 'edge') return pick.sid
  return null
}

/**
 * List what can be moved or changed to set a measurement, as the Design tab's Smart measure offers.
 *
 * The candidates are each picked corner or side, the whole shape of each pick, and every parameter with a number. The
 * second pick comes first, since it is what a measurement usually sets. Parameters that do not change the measurement
 * are left out, because there are often many.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {object} m A measurement from smartDimsOf.
 * @returns {{ id: string, label: string, ok: boolean, why: string | null, apply: function(object, number): object }[]}
 *   The movers. `ok` is false, with `why`, for one that does not change the measurement: a fixed corner, a corner placed
 *   by another, a parameter it does not use. `apply(dd, value)` returns { defn } or { error }.
 */
export function movers(d, ev, m) {
  const found = []
  const seen = new Set()
  const picks = m.picks ?? []
  const angle = Boolean(m.angle)
  const h = angle ? 1 : Math.max(1, m.value * 0.05)
  // A move by t along the measurement, or a turn by t degrees about its pivot.
  const at = (p0, t) => (angle ? rotated(p0, m.pivot, t) : [p0[0] + t * m.dir[0], p0[1] + t * m.dir[1]])
  const add = (id, label, family, step = h) => {
    if (seen.has(id)) return
    seen.add(id)
    const probe = family(step)
    const before = m.value
    const after = probe ? measure(probe, picks, m.key) : null
    const ok = after !== null && Math.abs(after - before) > MOVER_EFFECT
    found.push({
      id,
      label,
      ok,
      why: ok ? null : NO_EFFECT,
      apply: (dd, value) => solve(dd, family, picks, m.key, value, step),
    })
  }
  const picksSecondFirst = [...picks].reverse()
  for (const p of picksSecondFirst) {
    if (p.kind === 'vertex') {
      const p0 = ev.points[p.pid]
      if (p0) add(`corner:${p.pid}`, `corner ${p.pid}`, (t) => dragPoint(d, p.pid, at(p0, t)))
    } else if (p.kind === 'edge') {
      const side = sideOf(d, ev, p.sid, p.index)
      if (side) {
        const moveSide = (t) => side.ids.reduce((dd, pid, i) => dragPoint(dd, pid, at(side.at[i], t)), d)
        add(`side:${side.ids.join(':')}`, `side ${side.ids[0]}–${side.ids[1]}`, moveSide)
      }
    }
  }
  if (!angle) {
    for (const p of [...picks].reverse()) {
      const sid = shapeIdOf(d, p)
      const s = sid && d.shapes.find((x) => x.id === sid)
      if (!s) continue
      add(`shape:${sid}`, `the whole shape ${s.name}`, (t) => translateShape(d, sid, round(t * m.dir[0], 6), round(t * m.dir[1], 6)))
    }
  }
  for (const param of d.params) {
    if (typeof param.value !== 'number') continue
    const step = Math.max(Math.abs(param.value) * PARAM_STEP_FRACTION, PARAM_MIN_STEP)
    const withParam = (t) => ({
      ...d,
      params: d.params.map((q) => (q.name === param.name ? { ...q, value: round(param.value + t, 6) } : q)),
    })
    add(`param:${param.name}`, `parameter ${param.name} (now ${fmt(round(param.value, 4))})`, withParam, step)
  }
  return found.filter((x) => x.ok || !x.id.startsWith('param:'))
}

/**
 * A corner from the origin: its x, y and straight distance.
 *
 * These can only be moved. A position from the origin is the corner's own coordinate, not a constraint between two
 * corners.
 */
function positionDims(d, P) {
  const pid = P.ids[0]
  const why = `A position from the origin is the corner's own coordinate: Move sets it. To hold it by a dimension, measure from another corner.`
  const dims = pointDims([0, 0], P.at, {
    key: `pos:${pid}`,
    moveTo: (dd, target) => moved(dd, dragPoint(dd, pid, target)),
    moveAxis: (dd, axis, value) => moved(dd, dragAxis(dd, pid, axis, value)),
    why,
  })
  dims[0].label = 'Distance from the origin'
  dims[1].label = 'x from the origin'
  dims[2].label = 'y from the origin'
  return [dims[1], dims[2], dims[0]]
}

/** A side: its length, and for a slanted side its x and y parts too. */
function sideDims(d, P) {
  const [a, b] = P.ids
  const [pa, pb] = P.ends
  const dims = pointDims(pa, pb, {
    key: `side:${a}:${b}`,
    moveTo: (dd, target) => moved(dd, dragPoint(dd, b, target)),
    moveAxis: (dd, axis, value) => moved(dd, dragAxis(dd, b, axis, value)),
    constrainLen: (dd, text) => constrainLength(dd, a, b, text),
    constrainAxis: (dd, text, axis) => constrainGap([a], [b], axis)(dd, text),
  })
  dims[0].label = 'Length'
  return P.run ? [dims[0]] : dims
}

/** A side from the origin: how far its line is from it, square to it. It can only be moved. */
function edgeFromOrigin(d, P) {
  const [pa, pb] = P.ends
  const u = sub(pb, pa)
  const L = len(u)
  if (L < TOL) return []
  const n = [-u[1] / L, u[0] / L]
  const off = pa[0] * n[0] + pa[1] * n[1]
  const sign = off < 0 ? -1 : 1
  const foot = [n[0] * off, n[1] * off]
  return [
    dim(`origin:${P.ids.join(':')}`, 'Distance from the origin', Math.abs(off), [0, 0], foot, {
      why: `A side's distance from the origin is where its corners are: Move sets it. To hold it by a dimension, measure from a corner.`,
      move: (dd, value) => shiftCorners(dd, P.ids, P.ends, [n[0] * (sign * value - off), n[1] * (sign * value - off)]),
    }),
  ]
}

/** Move both corners of a side by `delta` from where they are in `ends`, the way dragging the side moves it. */
function shiftCorners(d, ids, ends, delta) {
  let out = d
  ids.forEach((pid, i) => {
    out = dragPoint(out, pid, [ends[i][0] + delta[0], ends[i][1] + delta[1]])
  })
  return moved(d, out)
}

function twoCorners(d, A, B) {
  const [a, b] = [A.ids[0], B.ids[0]]
  return pointDims(A.at, B.at, {
    key: `pts:${a}:${b}`,
    moveTo: (dd, target) => moved(dd, dragPoint(dd, b, target)),
    moveAxis: (dd, axis, value) => moved(dd, dragAxis(dd, b, axis, value)),
    constrainLen: (dd, text) => constrainLength(dd, a, b, text),
    constrainAxis: (dd, text, axis) => constrainGap([a], [b], axis)(dd, text),
  })
}

/** A corner and a side: the distance from the corner to the side's line, square to it. The corner moves. */
function cornerToSide(d, A, S) {
  const [pa, pb] = S.ends
  const u = sub(pb, pa)
  const L = len(u)
  if (L < TOL) return []
  const n = [-u[1] / L, u[0] / L]
  const off = (A.at[0] - pa[0]) * n[0] + (A.at[1] - pa[1]) * n[1]
  const foot = [A.at[0] - n[0] * off, A.at[1] - n[1] * off]
  const sign = off < 0 ? -1 : 1
  const pid = A.ids[0]
  const axis = axisAcross(S.run)
  return [
    dim(`ptside:${pid}:${S.ids.join(':')}`, 'Distance to the side', Math.abs(off), foot, A.at, {
      axis,
      move: (dd, value) => moved(dd, dragPoint(dd, pid, [foot[0] + n[0] * sign * value, foot[1] + n[1] * sign * value])),
      constrain: axis ? (dd, text) => constrainGap(S.ids, [pid], axis)(dd, text) : null,
      why: axis ? null : 'Only the distance to a horizontal or vertical side can be a constraint; this side is slanted. Move sets it once.',
    }),
  ]
}

/** Two parallel sides: the distance between them, drawn across the middle of where they overlap. */
function parallelSides(A, B, ua) {
  const [a0] = A.ends
  const [b0, b1] = B.ends
  const n = [-ua[1] / len(ua), ua[0] / len(ua)]
  const off = (b0[0] - a0[0]) * n[0] + (b0[1] - a0[1]) * n[1]
  const sign = off < 0 ? -1 : 1
  // Where a point projects onto side A, as a fraction of A's length.
  const t = (p) => ((p[0] - a0[0]) * ua[0] + (p[1] - a0[1]) * ua[1]) / len(ua) ** 2
  const lo = Math.max(0, Math.min(t(b0), t(b1)))
  const hi = Math.min(1, Math.max(t(b0), t(b1)))
  const s = lo <= hi ? (lo + hi) / 2 : 0.5
  const from = [a0[0] + ua[0] * s, a0[1] + ua[1] * s]
  const to = [from[0] + n[0] * off, from[1] + n[1] * off]
  const axis = axisAcross(A.run)
  return {
    dims: [
      dim(`sides:${A.ids.join(':')}:${B.ids.join(':')}`, 'Distance between the sides', Math.abs(off), from, to, {
        axis,
        move: (dd, value) => shiftCorners(dd, B.ids, B.ends, [n[0] * (sign * value - off), n[1] * (sign * value - off)]),
        constrain: axis ? (dd, text) => constrainGap(A.ids, B.ids, axis)(dd, text) : null,
        why: axis ? null : 'Only the distance between horizontal or vertical sides can be a constraint; these are slanted. Move sets it once.',
      }),
    ],
    reason: null,
  }
}

/** Two sides: the distance between them when parallel, else the angle between them. */
function twoSides(d, A, B) {
  const [a0, a1] = A.ends
  const [b0, b1] = B.ends
  const ua = sub(a1, a0)
  const ub = sub(b1, b0)
  if (len(ua) < TOL || len(ub) < TOL) return { dims: [], reason: 'A side has no length' }
  const angle = turn(ua, ub)
  if (Math.abs(Math.sin(angle / DEG)) < PARALLEL_SINE) return parallelSides(A, B, ua)

  // The angle at the corner they share, or where their lines cross.
  const den = ua[0] * ub[1] - ua[1] * ub[0]
  const s = ((b0[0] - a0[0]) * ub[1] - (b0[1] - a0[1]) * ub[0]) / den
  const at = [a0[0] + ua[0] * s, a0[1] + ua[1] * s]
  // Measured between the directions pointing away from the crossing (towards each side's far half), as drawn.
  const away = (p0, p1, u) => {
    const mid = [(p0[0] + p1[0]) / 2 - at[0], (p0[1] + p1[1]) / 2 - at[1]]
    return mid[0] * u[0] + mid[1] * u[1] >= 0 ? u : [-u[0], -u[1]]
  }
  const da = away(a0, a1, ua)
  const db = away(b0, b1, ub)
  const between = turn(da, db) // signed, from A to B
  const b1IsFar = Math.hypot(b1[0] - at[0], b1[1] - at[1]) >= Math.hypot(b0[0] - at[0], b0[1] - at[1])
  const bFar = b1IsFar ? 1 : 0
  const bNear = b1IsFar ? 0 : 1
  const far = B.ids[bFar]
  const near = B.ids[bNear]
  const pNear = B.ends[bNear]
  const pFar = B.ends[bFar]
  const r = len(sub(pFar, pNear))
  const dirA = Math.atan2(da[1], da[0]) * DEG
  const signOf = between < 0 ? -1 : 1
  // B's far corner turns about its near one; B's direction is measured from A's.
  const move = (dd, value) => {
    const th = (dirA + signOf * value) / DEG
    // The side's own direction (near to far) is db or -db.
    const flip = flipOf(pNear, pFar, db) ? Math.PI : 0
    return moved(dd, dragPoint(dd, far, [pNear[0] + r * Math.cos(th + flip), pNear[1] + r * Math.sin(th + flip)]))
  }
  const forward = da[0] * ua[0] + da[1] * ua[1] > 0
  return {
    dims: [
      {
        key: `angle:${A.ids.join(':')}:${B.ids.join(':')}`,
        label: 'Angle between the sides',
        value: Math.abs(between),
        unit: '°',
        a: at,
        b: at,
        axis: null,
        angle: { at, from: da, to: db },
        move,
        constrain: (dd, text) => constrainAngle(dd, A.ids, forward, near, far, signOf, flipOf(pNear, pFar, db), text, r),
        why: null,
      },
    ],
    reason: null,
  }
}

/** Whether side near -> far runs against direction `db`, that is, the crossing lies beyond its near end. */
const flipOf = (pNear, pFar, db) => (pFar[0] - pNear[0]) * db[0] + (pFar[1] - pNear[1]) * db[1] < 0

/**
 * Constrain the angle between side A and side near -> far as a driving dimension.
 *
 * The dimension is a length constraint near -> far whose angle is A's direction turned by the value. A's direction is a
 * formula of A's corners, so the constraint follows A. The side keeps its length.
 *
 * @param {object} dd The sketch definition.
 * @param {string[]} aIds Side A's corners [a0, a1].
 * @param {boolean} forward Whether A is measured along a0 -> a1 (else a1 -> a0).
 * @param {string} near The corner of the other side nearer the crossing.
 * @param {string} far Its other corner, the one that turns.
 * @param {number} sign Which way round the angle is measured, +1 or -1.
 * @param {boolean} flip Whether the side runs back towards the crossing.
 * @param {string} text The angle (degrees) as a number or formula.
 * @param {number} length The side's length (um).
 * @returns {{ defn: object } | { error: string }} The new definition, or why the angle cannot be a constraint.
 */
function constrainAngle(dd, [a0, a1], forward, near, far, sign, flip, text, length) {
  let base = `degrees(atan2(${a0}y - ${a1}y, ${a0}x - ${a1}x))`
  if (forward) base = `degrees(atan2(${a1}y - ${a0}y, ${a1}x - ${a0}x))`
  let by
  if (isNumberText(text)) {
    by = fmt(round(sign * Number(text) + (flip ? 180 : 0)))
  } else {
    by = `${sign < 0 ? '-' : ''}(${text})${flip ? ' + 180' : ''}`
  }
  const angle = `${base} + ${by}`.replace('+ -', '- ')
  const existing = dd.constraints.find((c) => c.type === 'length' && !c.axis && c.a === near && c.b === far)
  if (existing) {
    return { defn: { ...dd, constraints: dd.constraints.map((c) => (c.id === existing.id ? { ...c, angle } : c)) } }
  }
  const added = addConstraint(dd, evaluate(dd), { type: 'length', a: near, b: far, value: fmt(round(length)), angle })
  if (added.error) return { error: `This angle cannot be a constraint: ${added.error}. Move sets it once.` }
  const made = added.defn.constraints.find((c) => c.id === added.id)
  if (made.axis || made.a !== near) {
    const otherAxis = made.axis === 'x' ? 'y' : 'x'
    return { error: `This angle cannot be a constraint: ${far} is placed in ${otherAxis} by another constraint already. Move sets it once.` }
  }
  return { defn: added.defn }
}

/**
 * Set a measurement to a new value.
 *
 * Without a mover the measurement moves its own way (its second pick). To constrain with a mover, the geometry is first
 * moved to the value that way, then the constraint is added there.
 *
 * @param {object} d The sketch definition.
 * @param {object} dimension A measurement from smartDims or smartDimsOf.
 * @param {'constrain' | 'move'} mode Hold the value by a driving constraint, or move the geometry once.
 * @param {string | number} text The value (um or degrees); constraining also takes a formula.
 * @param {object | null} [mover] One of movers(), what moves to get there.
 * @returns {{ defn: object } | { error: string }} The new definition, or why it cannot be set.
 */
export function applyDim(d, dimension, mode, text, mover = null) {
  const t = String(text ?? '').trim()
  if (!t) return { error: 'Type a value' }
  const v = numberOf(t)
  if (v !== null && v < 0) return { error: 'A distance or an angle is not negative' }
  if (mode === 'move') {
    if (v === null) return { error: 'Moving takes a number' }
    if (!mover) return dimension.move(d, v)
    if (!mover.ok) return { error: `${mover.label}: ${mover.why}` }
    return mover.apply(d, v)
  }
  if (!dimension.constrain) return { error: dimension.why ?? 'This cannot be a constraint' }
  if (!mover || v === null) return dimension.constrain(d, t)
  if (!mover.ok) return { error: `${mover.label}: ${mover.why}` }
  const movedResult = mover.apply(d, v)
  if (movedResult.error) return movedResult
  // The same measurement on the moved drawing, set as a constraint there: it holds the value and nothing moves again.
  let again = null
  if (dimension.picks) {
    const remeasured = smartDims(movedResult.defn, evaluate(movedResult.defn), dimension.picks)
    again = remeasured.dims.find((x) => x.key === dimension.key)
  }
  return (again?.constrain ?? dimension.constrain)(movedResult.defn, t)
}

/**
 * Show a measurement's value as the builder shows sizes.
 *
 * @param {{ value: number, unit: string }} dimension The measurement.
 * @returns {string} The value to three decimals with its unit (µm or °).
 */
export const showDim = (dimension) => `${fmt(round(dimension.value, 3))} ${dimension.unit}`
