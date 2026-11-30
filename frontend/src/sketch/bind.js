// Tying parameters to the drawing.
//
// A parameter is only a name and a value until a size of the drawing uses it. The builder therefore offers the sizes of
// whatever is selected (an edge's length, a rectangle's width and height, a corner's position and fillet, a circle's
// radius, a path's width, a connection's arc radius) and ties one to a parameter by writing the parameter's name into
// the formula of that size. An edge length becomes a distance or length constraint whose value is the parameter.
//
// The other way round, paramTargets lists what a parameter drives, to show and select it.
import { addConstraint, deleteParam, findPoint, isDriven, isNumberText, nameRe, round, setCorner, setParam, setPin, setPointField, setShape } from './ops.js'
import { fmt } from './expr.js'

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const neg = (formula) => (IDENT.test(formula) || isNumberText(formula) ? `-${formula}`.replace(/^--/, '') : `-(${formula})`)
const samePair = (c, a, b) => (c.a === a && c.b === b) || (c.a === b && c.b === a)
const isLevelOrUpright = (c) => c.type === 'horizontal' || c.type === 'vertical'

/**
 * Make a canvas selection with no pin.
 *
 * @param {string[]} [shapes] The selected shape ids.
 * @param {string[]} [points] The selected corner ids.
 * @param {{ sid: string, index: number } | null} [edge] The selected side, or none.
 * @returns {{ shapes: Set<string>, points: Set<string>, edge: object | null, pin: null }} The selection.
 */
export const selectionOf = (shapes = [], points = [], edge = null) => ({ shapes: new Set(shapes), points: new Set(points), edge, pin: null })

/**
 * Make a canvas selection of one pin and nothing else.
 *
 * @param {string} name The pin's name.
 * @returns {object} The selection.
 */
export const pinSelection = (name) => ({ ...selectionOf(), pin: name })

/**
 * The sides of a selection: those shift-clicked (`edges`), or the one clicked.
 *
 * @param {object | null | undefined} selection The canvas selection.
 * @returns {{ sid: string, index: number }[]} The sides.
 */
export const pickedSides = (selection) => selection?.edges ?? (selection?.edge ? [selection.edge] : [])
const sameSide = (p, q) => p.sid === q.sid && p.index === q.index

/**
 * Add a side to a selection, as a shift-click does, or take it out when it is picked already.
 *
 * The side's shape stays selected either way.
 *
 * @param {object} cur The current selection.
 * @param {{ sid: string, index: number }} side The side.
 * @returns {object} The new selection.
 */
export function toggleSide(cur, side) {
  const had = pickedSides(cur)
  const edges = had.some((x) => sameSide(x, side)) ? had.filter((x) => !sameSide(x, side)) : [...had, side]
  return { ...cur, shapes: new Set([...cur.shapes, side.sid]), edges, edge: edges[edges.length - 1] ?? null }
}

/**
 * Check whether a shape is a polygon drawn with the Rectangle tool.
 *
 * @param {object} d The sketch definition.
 * @param {object} s The shape.
 * @returns {boolean} True for four corners with every side kept horizontal or vertical by a constraint.
 */
export function isRect(d, s) {
  if (s?.kind !== 'polygon' || s.points.length !== 4) return false
  return s.points.every((p, i) => {
    const q = s.points[(i + 1) % 4]
    return d.constraints.some((c) => isLevelOrUpright(c) && samePair(c, p.id, q.id))
  })
}

/**
 * Find the corners that share a coordinate with a corner through level, upright or coincident constraints.
 *
 * These are the corners of a rectangle's side and of the side opposite. A distance between any two of them on either
 * end is the same distance, so it can be set where the corners at hand are already driven.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The corner.
 * @param {'x' | 'y'} axis The shared coordinate.
 * @returns {string[]} The linked corners, `pid` first.
 */
export function linkedCorners(d, pid, axis) {
  const kinds = axis === 'x' ? ['vertical', 'coincident'] : ['horizontal', 'coincident']
  const linked = [pid]
  for (let i = 0; i < linked.length; i++) {
    for (const c of d.constraints) {
      if (!kinds.includes(c.type)) continue
      let other = null
      if (c.a === linked[i]) other = c.b
      else if (c.b === linked[i]) other = c.a
      if (other && !linked.includes(other)) linked.push(other)
    }
  }
  return linked
}

/** The word for a size along an axis: width along x, height along y, length otherwise. */
function sizeWord(axis) {
  if (axis === 'x') return 'width'
  if (axis === 'y') return 'height'
  return 'length'
}

/** Side `index` of shape s as a size: a horizontal or vertical side is a distance along x or y, any other a length. */
function edgeDim(d, ev, s, index, label) {
  const n = s.points.length
  const ends = (i) => [s.points[i % n].id, s.points[(i + 1) % n].id]
  const [a, b] = ends(index)
  const level = d.constraints.find((c) => isLevelOrUpright(c) && samePair(c, a, b))
  let axis = null
  if (level) axis = level.type === 'horizontal' ? 'x' : 'y'
  // The opposite side of a rectangle has the same length, so a dimension on either one counts. Along x or y, so does
  // one between any corners linked to the two ends by level or upright constraints, the ends themselves first.
  const pairs = [[a, b], [b, a]]
  if (isRect(d, s)) pairs.push([ends(index + 2)[1], ends(index + 2)[0]], ends(index + 2))
  if (axis) {
    const A = linkedCorners(d, a, axis)
    const B = linkedCorners(d, b, axis)
    for (const p of A) {
      for (const q of B) {
        if (!pairs.some(([x, y]) => x === p && y === q)) pairs.push([p, q], [q, p])
      }
    }
  }
  const matches = (c, p, q) => {
    if (c.a !== p || c.b !== q) return false
    return axis ? c.type === 'distance' && c.axis === axis : c.type === 'length'
  }
  const findDimension = (constraints) => constraints.find((c) => pairs.some(([p, q]) => matches(c, p, q)))
  const existing = findDimension(d.constraints)
  const signed = (p, q) => {
    const pp = ev.points[p]
    const qq = ev.points[q]
    if (!pp || !qq) return 0
    if (!axis) return Math.hypot(qq[0] - pp[0], qq[1] - pp[1])
    const k = axis === 'x' ? 0 : 1
    return qq[k] - pp[k]
  }
  const value = Math.abs(signed(a, b))
  const word = sizeWord(axis)
  return {
    key: `edge:${s.id}:${index}`,
    label: label ?? `Side ${a}–${b} ${word}`,
    text: existing ? String(existing.value) : fmt(round(value)),
    value,
    suggest: `${s.name}_${word}`,
    // 'x' or 'y': a distance, with ends one of which (or the middle) stays when it changes; null: a length.
    axis,
    apply(dd, formula) {
      // Looked up again in `dd`: a side set together with another (the opposite side of a rectangle) finds its
      // dimension.
      const found = findDimension(dd.constraints)
      if (found) {
        const v = signed(found.a, found.b) < 0 ? neg(formula) : formula
        return { defn: { ...dd, constraints: dd.constraints.map((c) => (c.id === found.id ? { ...c, value: v } : c)) } }
      }
      let firstFailure = null
      for (const [p, q] of pairs) {
        const v = signed(p, q) < 0 ? neg(formula) : formula
        const constraint = axis ? { type: 'distance', a: p, b: q, axis, value: v } : { type: 'length', a: p, b: q, value: v }
        const added = addConstraint(dd, ev, constraint)
        if (!added.error) return added
        firstFailure = firstFailure ?? added
      }
      return { error: `This side's length cannot be set: ${firstFailure.error}` }
    },
  }
}

const fieldDim = (key, label, text, value, suggest, write) => ({
  key,
  label,
  text: String(text),
  value,
  suggest,
  apply: (dd, formula) => ({ defn: write(dd, formula) }),
})

/**
 * Group several sizes that are driven together.
 *
 * Picking a parameter for the group sets it on every member, for example one parameter for a few corners. Each member
 * can still get a parameter of its own.
 *
 * @param {string} key The group's key.
 * @param {string} label The group's label.
 * @param {object[]} members The sizes.
 * @param {string} suggest A name for a new parameter.
 * @returns {object} The group size. `mixed` is true when the members do not all have the same formula now.
 */
export function groupDim(key, label, members, suggest) {
  // A gap measured one way and another the other way is gap and -gap: the same parameter.
  const texts = [...new Set(members.map((m) => String(m.text).trim().replace(/^-(?=[A-Za-z_])/, '')))]
  return {
    key,
    label,
    text: texts.length === 1 ? texts[0] : '',
    mixed: texts.length > 1,
    value: members[0]?.value,
    suggest,
    members,
    apply(dd, formula) {
      let current = { defn: dd }
      for (const m of members) {
        const result = m.apply(current.defn, formula)
        if (result.error) return { error: `${m.label}: ${result.error}` }
        current = result
      }
      return current
    },
  }
}

/** The corners of a shape that can be rounded: all but the two ends of a path. */
const roundable = (s) => (s.points ?? []).filter((p, i) => !(s.kind === 'path' && (i === 0 || i === s.points.length - 1)))
const cornerDim = (s, p, kind, ev) =>
  fieldDim(`${p.id}:${kind}`, `${p.id} ${kind}`, p[kind], Number(ev.corner?.[p.id]?.[kind] ?? p[kind]), `${s.name}_${p.id}_${kind}`, (dd, t) => setCorner(dd, p.id, kind, t))

/** A writer that sets one field of shape `sid`. */
const shapeField = (sid, field) => (dd, t) => setShape(dd, sid, { [field]: t })

/** The sizes of a circle: its radius and center. */
function circleDims(s, ev) {
  const c = ev.shapes.find((x) => x.id === s.id)
  const names = { r: 'radius', cx: 'center x', cy: 'center y' }
  return ['r', 'cx', 'cy'].map((f) => fieldDim(`${s.id}:${f}`, `${s.name} ${names[f]}`, s[f], c?.[f], `${s.name}_${f === 'r' ? 'radius' : f}`, shapeField(s.id, f)))
}

/** The sizes of a connection: its arc radius, or its spline angles at each circle. */
function bridgeDims(s) {
  const dims = []
  if (s.style === 'arc') {
    dims.push(fieldDim(`${s.id}:radius`, `${s.name} arc radius`, s.radius, Number(s.radius), `${s.name}_radius`, shapeField(s.id, 'radius')))
  }
  if (s.style === 'spline') {
    dims.push(fieldDim(`${s.id}:angle`, `${s.name} angle at the first circle`, s.angle, Number(s.angle), `${s.name}_angle`, shapeField(s.id, 'angle')))
    dims.push(fieldDim(`${s.id}:angle_b`, `${s.name} angle at the second circle`, s.angle_b, Number(s.angle_b), `${s.name}_angle_b`, shapeField(s.id, 'angle_b')))
  }
  return dims
}

/** The sizes of an attach shape: each site's turn and move. The first site is the drawing itself and has none. */
function attachDims(s, ev) {
  const dims = []
  const e = ev.shapes.find((x) => x.id === s.id)
  s.sites.forEach((site, i) => {
    if (i === 0) return
    const evaluated = e?.sites?.[i]
    for (const [f, what] of [['angle', 'turn'], ['dx', 'move x'], ['dy', 'move y']]) {
      const write = (dd, t) => setShape(dd, s.id, { sites: dd.shapes.find((x) => x.id === s.id).sites.map((x, j) => (j === i ? { ...x, [f]: t } : x)) })
      dims.push(fieldDim(`${s.id}:${i}:${f}`, `${s.name} ${site.name} ${what}`, site[f] ?? '0', evaluated?.[f] ?? Number(site[f] ?? 0), `${s.name}_${site.name}_${f}`, write))
    }
  })
  return dims
}

/** The sizes of a repeat: the number of copies and the step in x and y. */
function repeatDims(s, ev) {
  const r = ev.shapes.find((x) => x.id === s.id)
  return [
    fieldDim(`${s.id}:count`, `${s.name} number in all`, s.count, r?.count ?? Number(s.count), `${s.name}_count`, shapeField(s.id, 'count')),
    fieldDim(`${s.id}:dx`, `${s.name} step x`, s.dx, r?.offsets?.[0]?.[0] ?? Number(s.dx), `${s.name}_pitch`, shapeField(s.id, 'dx')),
    fieldDim(`${s.id}:dy`, `${s.name} step y`, s.dy, r?.offsets?.[0]?.[1] ?? Number(s.dy), `${s.name}_step_y`, shapeField(s.id, 'dy')),
  ]
}

/** The corners rounded together: the roundable ones of several selected corners, or every corner when none is selected. */
function cornersTogether(s, corners) {
  if (corners.length >= 2) return corners.filter((p) => roundable(s).includes(p))
  if (corners.length) return []
  return roundable(s)
}

/**
 * List the sizes of a one-shape selection that a parameter can drive.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev evaluateDetailed's result, with `corner`.
 * @param {object} selection The canvas selection.
 * @returns {{ key: string, label: string, text: string, value: number, suggest: string,
 *   apply: function(object, string): object }[]} The sizes: `text` is the formula now, `suggest` a name for a new
 *   parameter, and `apply(defn, formula)` returns { defn } or { error }.
 */
export function selectionDims(d, ev, selection) {
  const out = []
  const sid = [...selection.shapes][0]
  const s = d.shapes.find((x) => x.id === sid)
  if (!s || selection.shapes.size !== 1) return out
  if (s.kind === 'boolean') return out // no sizes of its own: the shapes it combines have them
  if (s.kind === 'circle') return circleDims(s, ev)
  if (s.kind === 'bridge') return bridgeDims(s)
  if (s.kind === 'attach') return attachDims(s, ev)
  if (s.kind === 'repeat') return repeatDims(s, ev)
  if (s.kind === 'path') out.push(fieldDim(`${s.id}:width`, `${s.name} width`, s.width, Number(s.width), `${s.name}_width`, shapeField(s.id, 'width')))

  // The selected corners: where they are and how they are rounded.
  const corners = s.points.filter((p) => selection.points.has(p.id))
  for (const p of corners) {
    const at = ev.points[p.id]
    for (const [axis, i] of [['x', 0], ['y', 1]]) {
      if (isDriven(d, p.id, axis)) continue // set by a constraint: dimension that instead
      out.push(fieldDim(`${p.id}:${axis}`, `${p.id} ${axis}`, p[axis], at?.[i], `${p.id}_${axis}`, (dd, t) => setPointField(dd, p.id, axis, t)))
    }
    const isPathEnd = s.kind === 'path' && (p.id === s.points[0].id || p.id === s.points[s.points.length - 1].id)
    if (isPathEnd) continue
    for (const kind of ['fillet', 'chamfer']) out.push(cornerDim(s, p, kind, ev))
  }
  // Several corners get one size for them together; with no corner selected, every corner of the shape does.
  const together = cornersTogether(s, corners)
  if (together.length >= 2) {
    const which = corners.length ? together.map((p) => p.id).join(', ') : `every corner of ${s.name}`
    const ids = together.map((p) => p.id).join(',')
    for (const kind of ['chamfer', 'fillet']) {
      const label = `${kind[0].toUpperCase()}${kind.slice(1)} of ${which}`
      out.unshift(groupDim(`group:${kind}:${ids}`, label, together.map((p) => cornerDim(s, p, kind, ev)), `${s.name}_${kind}`))
    }
  }

  // The sides: the ones clicked (several get one size together too), or a rectangle's width and height, or every side
  // of a small shape.
  const sides = pickedSides(selection).filter((x) => x.sid === s.id)
  if (sides.length) {
    const each = sides.map((x) => edgeDim(d, ev, s, x.index))
    out.unshift(...each)
    if (each.length >= 2) out.unshift(sidesGroup(each, `${s.name}_side`))
  } else if (isRect(d, s)) {
    const firstIsLevel = d.constraints.some((c) => c.type === 'horizontal' && samePair(c, s.points[0].id, s.points[1].id))
    out.unshift(edgeDim(d, ev, s, firstIsLevel ? 0 : 1, `${s.name} width`), edgeDim(d, ev, s, firstIsLevel ? 1 : 0, `${s.name} height`))
  } else if (!corners.length) {
    const sideCount = s.kind === 'polygon' ? s.points.length : s.points.length - 1
    if (sideCount <= 8) {
      for (let i = 0; i < sideCount; i++) out.push(edgeDim(d, ev, s, i))
    }
  }
  return out
}

/**
 * List every size of a selection a parameter can drive, for one shape or several.
 *
 * For one shape these are its sizes (selectionDims). For several, they are the sizes the shapes have in common, the
 * gaps between two of them and each side picked on them (shift-clicked sides of two islands).
 *
 * @param {object} d The sketch definition.
 * @param {object} ev evaluateDetailed's result, with `corner`.
 * @param {object} selection The canvas selection.
 * @returns {object[]} The sizes, as selectionDims.
 */
export function allSelectionDims(d, ev, selection) {
  if (selection.shapes.size <= 1) return selectionDims(d, ev, selection)
  const groups = [...multiSelectionDims(d, ev, selection), ...pairGapDims(d, ev, selection)]
  const sides = groups.find((g) => g.key.startsWith('group:sides:'))
  return [...groups, ...(sides ? sides.members : [])]
}

/** Several picked sides as one size: one parameter sets the length of each (the four sides of a square). */
const sidesGroup = (each, suggest) =>
  groupDim(`group:sides:${each.map((x) => x.key).join(',')}`, `Length of the ${each.length} selected sides`, each, suggest)

/**
 * List the sizes several selected shapes have in common, each as a group.
 *
 * These are the radius of circles, the width of paths, the fillet and chamfer of every corner of polygons and paths,
 * the number of copies of repeats, and the length of the sides picked on them.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev evaluateDetailed's result, with `corner`.
 * @param {object} selection The canvas selection.
 * @returns {object[]} The group sizes.
 */
export function multiSelectionDims(d, ev, selection) {
  const picked = d.shapes.filter((s) => selection.shapes.has(s.id))
  if (picked.length < 2) return []
  const names = (list) => list.map((s) => s.name).join(', ')
  const out = []
  const sideLabel = (s, index) => `${s.name} side ${s.points[index].id}–${s.points[(index + 1) % s.points.length].id}`
  const sides = pickedSides(selection)
    .map((x) => ({ x, s: picked.find((s) => s.id === x.sid) }))
    .filter(({ s }) => s?.points && s.kind !== 'circle')
    .map(({ x, s }) => edgeDim(d, ev, s, x.index, sideLabel(s, x.index)))
  if (sides.length >= 2) out.push(sidesGroup(sides, 'side'))
  const circles = picked.filter((s) => s.kind === 'circle')
  if (circles.length >= 2) {
    const members = circles.map((s) => fieldDim(`${s.id}:r`, `${s.name} radius`, s.r, ev.shapes.find((x) => x.id === s.id)?.r, `${s.name}_radius`, shapeField(s.id, 'r')))
    out.push(groupDim('group:radius', `Radius of ${names(circles)}`, members, 'radius'))
  }
  const paths = picked.filter((s) => s.kind === 'path')
  if (paths.length >= 2) {
    const members = paths.map((s) => fieldDim(`${s.id}:width`, `${s.name} width`, s.width, Number(s.width), `${s.name}_width`, shapeField(s.id, 'width')))
    out.push(groupDim('group:width', `Width of ${names(paths)}`, members, 'width'))
  }
  const cornered = picked.filter((s) => roundable(s).length)
  if (cornered.length >= 2) {
    for (const kind of ['fillet', 'chamfer']) {
      const members = cornered.flatMap((s) => roundable(s).map((p) => cornerDim(s, p, kind, ev)))
      out.push(groupDim(`group:all-${kind}`, `${kind[0].toUpperCase()}${kind.slice(1)} of every corner of ${names(cornered)}`, members, kind))
    }
  }
  const repeats = picked.filter((s) => s.kind === 'repeat')
  if (repeats.length >= 2) {
    const members = repeats.map((s) => {
      const count = ev.shapes.find((x) => x.id === s.id)?.count ?? Number(s.count)
      return fieldDim(`${s.id}:count`, `${s.name} number in all`, s.count, count, `${s.name}_count`, shapeField(s.id, 'count'))
    })
    out.push(groupDim('group:count', `Number of copies of ${names(repeats)}`, members, 'n'))
  }
  return out
}

// --- distances between parts of the drawing: a corner or a side to another (the gap between an inner rectangle and the
// etch around it, say) ---------------------------------------------------------------------------------------------------

const TOL = 1e-6 // um: a side this close to horizontal / vertical is one

/** Which way a side runs: 'v' when x is constant, 'h' when y is constant, else null. */
function runOf(pa, pb) {
  if (Math.abs(pa[0] - pb[0]) < TOL) return 'v'
  if (Math.abs(pa[1] - pb[1]) < TOL) return 'h'
  return null
}

/**
 * Describe one side of a polygon or path.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {string} sid The shape's id.
 * @param {number} index The side runs from corner `index` to the next.
 * @returns {{ shape: object, index: number, ids: string[], at: number[][], run: ('v' | 'h' | null) } | null} The side's
 *   shape, its two corners (ids and positions in um) and which way it runs ('v' for x constant, 'h' for y constant);
 *   null when there is no such side.
 */
export function sideOf(d, ev, sid, index) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s?.points) return null
  const n = s.points.length
  const sideCount = s.kind === 'polygon' ? n : n - 1
  if (index < 0 || index >= sideCount) return null
  const a = s.points[index]
  const b = s.points[(index + 1) % n]
  const pa = ev.points[a.id]
  const pb = ev.points[b.id]
  if (!pa || !pb) return null
  return { shape: s, index, ids: [a.id, b.id], at: [pa, pb], run: runOf(pa, pb) }
}

/**
 * Describe a part picked on the canvas.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {{ kind: 'vertex', pid: string } | { kind: 'edge', sid: string, index: number }} f The pick.
 * @returns {{ kind: string, ids: string[], run: ('v' | 'h' | null), shape: object, label: string } | null} The corners
 *   that place it, which way it runs and a name for it; null when it is not a corner or side.
 */
export function featureOf(d, ev, f) {
  if (f?.kind === 'vertex') {
    const found = findPoint(d, f.pid)
    if (!found || !ev.points[f.pid]) return null
    return { kind: 'vertex', ids: [f.pid], run: null, shape: found.shape, label: `${found.shape.name} corner ${f.pid}` }
  }
  if (f?.kind === 'edge') {
    const side = sideOf(d, ev, f.sid, f.index)
    if (!side) return null
    return { kind: 'edge', ids: side.ids, run: side.run, shape: side.shape, label: `${side.shape.name} side ${side.ids[0]}–${side.ids[1]}` }
  }
  return null
}

const pairsOf = (A, B) => A.flatMap((p) => B.map((q) => [p, q]))

/**
 * Make the distance along an axis between two groups of corners a size a parameter can drive.
 *
 * Each group is a list of corners that share that coordinate, as the two ends of a vertical side share x. Setting the
 * size changes the distance constraint already there, or makes one from a corner of A to a corner of B. B follows A
 * where it can, else the other way round.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {string[]} A0 The first group of corners.
 * @param {string[]} B0 The second group.
 * @param {'x' | 'y'} axis The axis the distance runs along.
 * @param {{ key: string, label: string, suggest: string }} naming The size's key, label and suggested parameter name.
 * @returns {object} The size, with `apply(dd, formula)` returning { defn } or { error }.
 */
export function gapDim(d, ev, A0, B0, axis, { key, label, suggest }) {
  // Also the corners linked to them along this axis (the far end of a side of the same x): any pair is the same gap.
  const A = [...new Set(A0.flatMap((p) => linkedCorners(d, p, axis)))]
  const B = [...new Set(B0.flatMap((p) => linkedCorners(d, p, axis)))]
  const k = axis === 'x' ? 0 : 1
  const signed = (p, q) => (ev.points[q]?.[k] ?? 0) - (ev.points[p]?.[k] ?? 0)
  const between = (c) => {
    if (c.type !== 'distance' || c.axis !== axis) return false
    return (A.includes(c.a) && B.includes(c.b)) || (B.includes(c.a) && A.includes(c.b))
  }
  const existing = d.constraints.find(between)
  const value = Math.abs(signed(A[0], B[0]))
  return {
    key,
    label,
    text: existing ? String(existing.value) : fmt(round(value)),
    value,
    suggest,
    apply(dd, formula) {
      const found = dd.constraints.find(between)
      if (found) {
        const v = signed(found.a, found.b) < 0 ? neg(formula) : formula
        return { defn: { ...dd, constraints: dd.constraints.map((c) => (c.id === found.id ? { ...c, value: v } : c)) } }
      }
      let firstFailure = null
      for (const [p, q] of [...pairsOf(A, B), ...pairsOf(B, A)]) {
        const v = signed(p, q) < 0 ? neg(formula) : formula
        const added = addConstraint(dd, ev, { type: 'distance', a: p, b: q, axis, value: v })
        if (!added.error) return { defn: holdRect(levelSides(added.defn, q), q, p) }
        firstFailure = firstFailure ?? added
      }
      return { error: `This distance cannot be set: both ends are already placed by other sizes (${firstFailure.error}). Free one end first - unlink the size that places it, or delete its constraint on the Constraints tab.` }
    },
  }

  // The side the distance is measured from moves as a whole. The corner the distance moves takes the other corner of its side along when
  // nothing links them along this axis yet; otherwise a side that is level but not held level would turn slanted. It is
  // left as it is when the other corner is placed by something else.
  function levelSides(dd, moved) {
    const side = [A0, B0].find((ids) => ids.length === 2 && ids.includes(moved))
    if (!side) return dd
    const other = side.find((p) => p !== moved)
    if (linkedCorners(dd, moved, axis).includes(other)) return dd
    const added = addConstraint(dd, ev, { type: axis === 'y' ? 'horizontal' : 'vertical', a: moved, b: other })
    return added.error ? dd : added.defn
  }

  // A rectangle a gap moves a side of moves whole: its far side follows at the size it has now, unless something places
  // that side already (its width set by a parameter, or a gap on the other side). Without this the far side stays where
  // it was, and the rectangle is squeezed or turned inside out when the gap's other end moves (an island inside a pad
  // after a bridge whose length changes). A rectangle around what it is measured from (the etch around an island) grows
  // instead, since a gap on each side sets it.
  function holdRect(dd, moved, from) {
    const found = findPoint(dd, moved)
    if (!found || !isRect(dd, found.shape)) return dd
    const box = found.shape.points.map((x) => ev.points[x.id]).filter(Boolean)
    const origin = ev.points[from]
    const insideBox = (i) => {
      const lo = Math.min(...box.map((corner) => corner[i])) - TOL
      const hi = Math.max(...box.map((corner) => corner[i])) + TOL
      return origin[i] >= lo && origin[i] <= hi
    }
    if (origin && box.length && [0, 1].every(insideBox)) return dd
    const near = linkedCorners(dd, moved, axis)
    const far = found.shape.points.map((x) => x.id).filter((id) => !near.includes(id))
    const at = (id) => ev.points[id]?.[k]
    if (!far.length || far.some((id) => at(id) === undefined)) return dd
    // The far side as it is now: any of its corners can follow, the first that is free.
    for (const f of far) {
      const size = at(f) - at(moved)
      const added = addConstraint(dd, ev, { type: 'distance', a: moved, b: f, axis, value: fmt(round(size)) })
      if (!added.error) return added.defn
    }
    return dd
  }
}

/**
 * Add a length constraint between two corners.
 *
 * When both coordinates of the far corner are placed already (the side of a rectangle) but the two are held upright or
 * level, the length is the distance along that line, set as such between any corners linked to the two.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {string} a The first corner.
 * @param {string} b The second corner.
 * @param {string} [value] The length as a formula; the current length when omitted.
 * @returns {{ defn: object } | { error: string }} The new definition, or why it cannot be added.
 */
export function addLength(d, ev, a, b, value) {
  const constraint = { type: 'length', a, b }
  if (value !== undefined) constraint.value = value
  const added = addConstraint(d, ev, constraint)
  if (!added.error) return added
  const level = d.constraints.find((c) => isLevelOrUpright(c) && samePair(c, a, b))
  if (!level) return added
  const axis = level.type === 'horizontal' ? 'x' : 'y'
  const pa = ev.points[a]
  const pb = ev.points[b]
  const k = axis === 'x' ? 0 : 1
  const now = pa && pb ? Math.abs(pb[k] - pa[k]) : 0
  const span = gapDim(d, ev, [a], [b], axis, { key: 'length', label: 'length', suggest: 'length' })
  const spanned = span.apply(d, value ?? fmt(round(now)))
  return spanned.error ? added : spanned
}

/** The straight-line distance between two corners as a size. */
function lengthDim(d, ev, a, b, { key, label, suggest }) {
  const between = (c) => c.type === 'length' && samePair(c, a, b)
  const existing = d.constraints.find(between)
  const pa = ev.points[a]
  const pb = ev.points[b]
  const value = pa && pb ? Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) : 0
  return {
    key,
    label,
    text: existing ? String(existing.value) : fmt(round(value)),
    value,
    suggest,
    apply(dd, formula) {
      const found = dd.constraints.find(between)
      if (found) return { defn: { ...dd, constraints: dd.constraints.map((c) => (c.id === found.id ? { ...c, value: formula } : c)) } }
      const forward = addConstraint(dd, ev, { type: 'length', a, b, value: formula })
      if (!forward.error) return forward
      const back = addConstraint(dd, ev, { type: 'length', a: b, b: a, value: formula })
      return back.error ? { error: `This distance cannot be set: ${forward.error}` } : back
    },
  }
}

/** The word for a distance between two parallel sides: a width or gap of the shape itself, or a gap between shapes. */
function sidesWord(ev, A, B, axis) {
  if (!acrossShape(ev, A, B, axis)) return 'Gap'
  return A.shape.layer === 'gap' ? 'Gap' : 'Width'
}

/**
 * List what a measurement between two picked parts can make a parameter of.
 *
 * Two corners give the distance across, up and straight. A corner and a horizontal or vertical side, or two parallel
 * sides, give the distance between them square to the sides.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {object} fa The first pick (see featureOf).
 * @param {object} fb The second pick.
 * @returns {{ dims: object[], reason: string | null }} The sizes, or none and why (a slanted side, sides that are not
 *   parallel, a point that is not a corner).
 */
export function measureDims(d, ev, fa, fb) {
  const A = featureOf(d, ev, fa)
  const B = featureOf(d, ev, fb)
  if (!A || !B) return { dims: [], reason: 'To make a distance a parameter, measure from a corner or a side of a shape to another corner or side.' }
  if (A.ids.length === B.ids.length && A.ids.every((p) => B.ids.includes(p))) return { dims: [], reason: 'Both ends are the same part.' }
  const what = `${A.label} → ${B.label}`
  const key = `measure:${A.ids.join(',')}:${B.ids.join(',')}`
  if (A.kind === 'vertex' && B.kind === 'vertex') {
    return {
      dims: [
        gapDim(d, ev, A.ids, B.ids, 'x', { key: `${key}:x`, label: `Across (x): ${what}`, suggest: 'dx' }),
        gapDim(d, ev, A.ids, B.ids, 'y', { key: `${key}:y`, label: `Up (y): ${what}`, suggest: 'dy' }),
        lengthDim(d, ev, A.ids[0], B.ids[0], { key: `${key}:len`, label: `Straight: ${what}`, suggest: 'distance' }),
      ],
      reason: null,
    }
  }
  const runs = [A, B].filter((f) => f.kind === 'edge').map((f) => f.run)
  if (runs.some((r) => !r)) return { dims: [], reason: 'Only the distance to a horizontal or vertical side can be a parameter; this side is slanted.' }
  if (new Set(runs).size > 1) return { dims: [], reason: 'These two sides are not parallel, so there is no one distance between them.' }
  const axis = runs[0] === 'v' ? 'x' : 'y'
  // Two sides are a width when the ruler runs across a shape's own metal (or a gap shape's own gap), and a gap when it
  // crosses empty space or runs from one shape to another.
  const bothSides = A.kind === 'edge' && B.kind === 'edge'
  const word = bothSides ? sidesWord(ev, A, B, axis) : 'Distance'
  return { dims: [gapDim(d, ev, A.ids, B.ids, axis, { key: `${key}:${axis}`, label: `${word} (${axis}): ${what}`, suggest: word.toLowerCase() })], reason: null }
}

/**
 * Whether two parallel sides of one polygon face each other across its inside.
 *
 * They do when the point halfway between them, where they overlap along their run, is inside the polygon.
 */
function acrossShape(ev, A, B, axis) {
  if (A.shape.id !== B.shape.id || A.shape.kind !== 'polygon') return false
  const k = axis === 'x' ? 0 : 1 // across the sides
  const r = 1 - k // along them
  const [a0, a1] = A.ids.map((id) => ev.points[id])
  const [b0, b1] = B.ids.map((id) => ev.points[id])
  if (!a0 || !a1 || !b0 || !b1) return false
  const lo = Math.max(Math.min(a0[r], a1[r]), Math.min(b0[r], b1[r]))
  const hi = Math.min(Math.max(a0[r], a1[r]), Math.max(b0[r], b1[r]))
  const along = lo <= hi ? (lo + hi) / 2 : (a0[r] + a1[r] + b0[r] + b1[r]) / 4
  const p = []
  p[k] = (a0[k] + b0[k]) / 2
  p[r] = along
  const ring = A.shape.points.map((q) => ev.points[q.id]).filter(Boolean)
  // Even-odd ray casting.
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/** A polygon's bounding box and its horizontal and vertical sides at each end of that box. */
function sidesOf(d, ev, s) {
  if (s.kind !== 'polygon') return null
  const sides = s.points.map((_, i) => sideOf(d, ev, s.id, i)).filter((x) => x?.run)
  const pts = s.points.map((p) => ev.points[p.id]).filter(Boolean)
  if (!pts.length) return null
  const box = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))]
  const len = (x) => Math.hypot(x.at[1][0] - x.at[0][0], x.at[1][1] - x.at[0][1])
  // Left is the vertical side furthest left, and so on; the longest wins a tie.
  const end = (run, k, high) => {
    const edge = box[high ? k + 2 : k]
    const atEdge = sides.filter((x) => x.run === run && Math.abs(x.at[0][k] - edge) < TOL)
    return atEdge.sort((p, q) => len(q) - len(p))[0] ?? null
  }
  return { box, left: end('v', 0, false), right: end('v', 0, true), bottom: end('h', 1, false), top: end('h', 1, true) }
}

/**
 * List the gaps between two selected polygons.
 *
 * When one sits inside the other (an island in an etch), there is a gap on each of the four sides, each its own size,
 * and all four together. When they stand apart, there is the gap between the sides that face each other. The smaller
 * shape places the bigger one.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {object} selection The canvas selection.
 * @returns {object[]} The gap sizes.
 */
export function pairGapDims(d, ev, selection) {
  const picked = d.shapes.filter((s) => selection.shapes.has(s.id))
  if (picked.length !== 2) return []
  let [P, Q] = picked.map((s) => ({ s, sides: sidesOf(d, ev, s) }))
  if (!P.sides || !Q.sides) return []
  const area = (x) => (x.sides.box[2] - x.sides.box[0]) * (x.sides.box[3] - x.sides.box[1])
  if (area(Q) < area(P)) [P, Q] = [Q, P]
  const out = []
  const around = [] // the gaps of an island inside the other shape, which can share one parameter
  const add = (sa, sb, axis, label, suggest, inside = false) => {
    if (!sa || !sb) return
    const gap = gapDim(d, ev, sa.ids, sb.ids, axis, { key: `pair:${sa.ids.join(',')}:${sb.ids.join(',')}`, label, suggest })
    out.push(gap)
    if (inside) around.push(gap)
  }
  const [pb, qb] = [P.sides.box, Q.sides.box]
  const island = qb[0] <= pb[0] + TOL && qb[1] <= pb[1] + TOL && pb[2] <= qb[2] + TOL && pb[3] <= qb[3] + TOL
  // For shapes apart, the gap moves the other shape whole: its near side follows the gap and, unless something else
  // sets its size, its far side keeps the size it has now.
  const apart = (axis, near, far) => {
    const gap = out[out.length - 1]
    if (!gap || !near || !far) return
    const apply = gap.apply
    gap.apply = (dd, formula) => {
      const sized = dd.constraints.some((c) => (
        c.type === 'distance'
        && c.axis === axis
        && [c.a, c.b].every((p) => near.ids.includes(p) || far.ids.includes(p))
        && near.ids.includes(c.a) !== near.ids.includes(c.b)
      ))
      const k = axis === 'x' ? 0 : 1
      let keep = null
      if (!sized) {
        const width = fmt(round(Math.abs(far.at[0][k] - near.at[0][k])))
        keep = gapDim(dd, ev, near.ids, far.ids, axis, { key: '', label: '', suggest: '' }).apply(dd, width)
      }
      return apply(keep && !keep.error ? keep.defn : dd, formula)
    }
  }
  const axes = [['x', 0, 'left', 'right', 'on the left', 'on the right'], ['y', 1, 'bottom', 'top', 'at the bottom', 'at the top']]
  for (const [axis, k, lo, hi, loName, hiName] of axes) {
    const [p0, p1, q0, q1] = [pb[k], pb[k + 2], qb[k], qb[k + 2]]
    if (p1 <= q0 + TOL) {
      add(P.sides[hi], Q.sides[lo], axis, `Gap between them (${axis})`, `gap_${axis}`)
      apart(axis, Q.sides[lo], Q.sides[hi])
    } else if (q1 <= p0 + TOL) {
      add(P.sides[lo], Q.sides[hi], axis, `Gap between them (${axis})`, `gap_${axis}`)
      apart(axis, Q.sides[hi], Q.sides[lo])
    } else if (island) {
      add(P.sides[lo], Q.sides[lo], axis, `Gap ${loName}`, `gap_${lo}`, true)
      add(P.sides[hi], Q.sides[hi], axis, `Gap ${hiName}`, `gap_${hi}`, true)
    } else {
      // Side by side or overlapping: how far their ends are apart.
      add(P.sides[lo], Q.sides[lo], axis, `Offset of the ${lo} sides`, `offset_${lo}`)
      add(P.sides[hi], Q.sides[hi], axis, `Offset of the ${hi} sides`, `offset_${hi}`)
    }
  }
  if (around.length >= 2) {
    out.unshift(groupDim('pair:all', around.length === 4 ? 'Gap on every side' : 'Every gap around it', around, 'gap'))
  }
  return out
}

/**
 * Find the parameter a size's formula is, when it is just a parameter or its negative.
 *
 * @param {object} d The sketch definition.
 * @param {string | number} text The formula.
 * @returns {string | null} The parameter's name, or null.
 */
export function boundParam(d, text) {
  const t = String(text).trim().replace(/^-/, '')
  return d.params.some((p) => p.name === t) ? t : null
}

/** The word for what a constraint sets, as listed by paramTargets. */
function constraintWord(c) {
  if (c.type === 'distance') return c.axis === 'x' ? 'width' : 'height'
  if (c.type === 'length') return 'length'
  return c.type
}

/** The side of a shape a constraint between two neighboring corners is, or null. */
function sideBetween(f, g) {
  if (!f || !g || f.shape.id !== g.shape.id) return null
  const n = f.shape.points.length
  if ((f.index + 1) % n === g.index) return { sid: f.shape.id, index: f.index }
  if ((g.index + 1) % n === f.index) return { sid: f.shape.id, index: g.index }
  return null
}

/**
 * List what a parameter drives: every formula of the drawing that uses it.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The parameter.
 * @returns {{ label: string, selection: object | null, edit: function(object, function(string): string): object }[]}
 *   The targets. `edit(d, fn)` rewrites that one formula in a definition, with `fn` mapping its text to new text.
 *   Distance constraints also carry `constraint`, their id, since which end stays can be chosen.
 */
export function paramTargets(d, name) {
  const re = nameRe(name)
  const uses = (t) => t !== undefined && t !== null && re.test(String(t))
  const out = []
  for (const s of d.shapes) {
    const one = (field, label) => {
      if (!uses(s[field])) return
      out.push({
        label: `${s.name} ${label}`,
        selection: selectionOf([s.id]),
        edit: (dd, fn) => setShape(dd, s.id, { [field]: fn(dd.shapes.find((x) => x.id === s.id)[field]) }),
      })
    }
    if (s.kind === 'circle') {
      one('r', 'radius')
      one('cx', 'center x')
      one('cy', 'center y')
      continue
    }
    if (s.kind === 'bridge') {
      one('radius', 'arc radius')
      one('angle', 'angle at the first circle')
      one('angle_b', 'angle at the second circle')
      one('tension', 'tension')
      continue
    }
    if (s.kind === 'path') one('width', 'width')
    if (s.kind === 'boolean') {
      for (const r of s.rounds ?? []) {
        if (!uses(r.r)) continue
        out.push({
          label: `${s.name} rounded at ${r.at}`,
          selection: selectionOf([s.id]),
          edit: (dd, fn) => setShape(dd, s.id, { rounds: dd.shapes.find((x) => x.id === s.id).rounds.map((x) => (x.at === r.at ? { ...x, r: fn(x.r) } : x)) }),
        })
      }
      continue
    }
    if (s.kind === 'attach') {
      s.sites.forEach((site, i) => {
        for (const f of ['angle', 'cx', 'cy', 'dx', 'dy']) {
          if (i === 0 || !uses(site[f])) continue
          out.push({
            label: `${s.name} ${site.name} ${f === 'angle' ? 'turn' : f}`,
            selection: selectionOf([s.id]),
            edit: (dd, fn) => setShape(dd, s.id, { sites: dd.shapes.find((x) => x.id === s.id).sites.map((x, j) => (j === i ? { ...x, [f]: fn(x[f] ?? '0') } : x)) }),
          })
        }
      })
      continue
    }
    if (s.kind === 'repeat') {
      one('count', 'number of copies')
      one('dx', 'step x')
      one('dy', 'step y')
      continue
    }
    for (const pt of s.points) {
      for (const f of ['x', 'y', 'fillet', 'chamfer']) {
        if (!uses(pt[f])) continue
        out.push({
          label: `${pt.id} ${f}`,
          selection: selectionOf([s.id], [pt.id]),
          edit: (dd, fn) => setPointField(dd, pt.id, f, fn(findPoint(dd, pt.id).point[f])),
        })
      }
    }
  }
  for (const c of d.constraints) {
    const fields = ['value', 'angle', 'about'].filter((f) => uses(c[f]))
    if (!fields.length) continue
    const f = findPoint(d, c.a)
    const g = findPoint(d, c.b)
    // A dimension between neighboring corners is that side of the shape.
    const edge = sideBetween(f, g)
    out.push({
      label: `${f ? `${f.shape.name} ` : ''}${c.a}–${c.b} ${constraintWord(c)}`,
      selection: f ? selectionOf([f.shape.id], edge ? [] : [c.a, c.b], edge) : selectionOf(),
      constraint: c.type === 'distance' ? c.id : null,
      edit: (dd, fn) => ({ ...dd, constraints: dd.constraints.map((k) => (k.id === c.id ? { ...k, ...Object.fromEntries(fields.map((x) => [x, fn(k[x])])) } : k)) }),
    })
  }
  for (const pin of d.pins) {
    for (const f of ['x', 'y', 'angle', 'width']) {
      if (!uses(pin[f])) continue
      out.push({
        label: `pin ${pin.name} ${f}`,
        selection: pinSelection(pin.name),
        edit: (dd, fn) => setPin(dd, pin.name, { [f]: fn(dd.pins.find((x) => x.name === pin.name)[f]) }),
      })
    }
  }
  for (const q of d.params) {
    if (q.name === name || !uses(q.value)) continue
    out.push({
      label: `parameter ${q.name}`,
      selection: null,
      edit: (dd, fn) => setParam(dd, q.name, { value: fn(String(dd.params.find((x) => x.name === q.name).value)) }),
    })
  }
  return out
}

// A whole formula that is minus one number: "-5", "-1.5e-3", or "-(-3)" (a negative value is put in in parentheses).
const NUMBER = String.raw`(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`
const NEGATED_NUMBER = new RegExp(String.raw`^-(?:\((-${NUMBER})\)|(${NUMBER}))$`)

/**
 * Stop a parameter driving one size by putting its value in place of its name, so nothing moves.
 *
 * width becomes 20, and w/10 becomes 20/10.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The parameter.
 * @param {object} target One of paramTargets(d, name).
 * @param {number} value The parameter's current value.
 * @returns {object} The new definition.
 */
export function unlinkParam(d, name, target, value) {
  const re = nameRe(name, 'g')
  const text = fmt(round(value, 6))
  return target.edit(d, (t) => {
    const replaced = String(t).replace(re, value < 0 ? `(${text})` : text).trim()
    // A formula that was only the negated parameter ("-w") becomes one plain number: "-5", or "3" for "-(-3)".
    // Anything longer ("-w-2") stays a formula.
    return replaced.replace(NEGATED_NUMBER, (_, inParens, bare) => fmt(-Number(inParens ?? bare))).replace(/^--/, '')
  })
}

/**
 * Remove a parameter and put its value in every formula that used it, so the drawing stays as it is.
 *
 * This is for an inherited parameter you do not want, say.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The parameter.
 * @param {number} value Its current value.
 * @returns {{ defn: object } | { error: string }} The new definition, or why it cannot be removed.
 */
export function removeParamKeepingValue(d, name, value) {
  let current = d
  for (const target of paramTargets(d, name)) current = unlinkParam(current, name, target, value)
  return deleteParam(current, name)
}
