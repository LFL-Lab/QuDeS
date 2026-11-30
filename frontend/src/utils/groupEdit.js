// Several components and routes selected at once, moved and rotated together (the Design tab's selection tool).
//
// These functions are pure. The page and the canvas call them and keep the result as the new document.
//
// What moves: a selected component that nothing positions (not locked, not placed by a snap connection) is a root and
// goes where the selection goes. A component placed by a snap connection follows its parent. It moves when the parent
// is selected, and stays put when it is not, since it cannot be moved on its own. A route follows its two ends: when
// both move, so do its waypoints. A route selected on its own moves its waypoints while its ends stay where they are.
import { gridUnitUm } from './gdsGrid.js'
import { anchorsOf } from './routeEdit.js'
import { roundNm } from './round.js'
import { addTermination, newInstanceId, nextConnectionId, setConnectionParam, terminationsOf, updateInstance } from './layoutDoc.js'

// Rounds a length (mm) to the document's GDS unit. NaN, -0 and 0 all become 0, so a length set to 0 stays 0 with no
// negative zero.
const roundTo = (doc) => {
  const unitUm = gridUnitUm(doc)
  return (v) => roundNm(v, unitUm)
}

// Maps each child id to its parent id, for every snap connection. The child is the component the snap places.
const snapParents = (doc) => new Map(doc.connections.filter((c) => c.kind === 'snap').map((c) => [c.b.instance, c.a.instance]))

const normalizeDegrees = (deg) => (((deg % 360) + 360) % 360)

/**
 * What a selection moves.
 *
 * @param {object} doc The layout document.
 * @param {{inst?: string[], route?: string[]}} sel The selection.
 * @returns {object} { roots, insts, routes, drawn, skipped }. `roots` are the ids that are moved, `insts` the roots
 *   and the components that follow them (a Set), `routes` the connection ids whose waypoints move, `drawn` the
 *   connection ids whose whole drawing moves, and `skipped` the selected components that stay put because they are
 *   locked or placed by a snap.
 */
export function movingSet(doc, sel) {
  const parentOf = snapParents(doc)
  const byId = new Map(doc.instances.map((i) => [i.id, i]))
  const picked = (sel.inst ?? []).filter((id) => byId.has(id))
  const roots = picked.filter((id) => !byId.get(id).locked && !parentOf.has(id))
  const insts = new Set(roots)
  // What a snap connection places follows its parent, however deep the chain.
  for (let grew = true; grew; ) {
    grew = false
    for (const [child, parent] of parentOf) {
      if (insts.has(parent) && !insts.has(child)) {
        insts.add(child)
        grew = true
      }
    }
  }
  const explicit = new Set(sel.route ?? [])
  const bothEndsMove = (c) => insts.has(c.a.instance) && insts.has(c.b.instance)
  const routes = doc.connections
    .filter((c) => c.kind === 'route' && (explicit.has(c.id) || bothEndsMove(c)))
    .map((c) => c.id)
  const drawn = doc.connections.filter((c) => c.kind === 'route' && bothEndsMove(c)).map((c) => c.id)
  const skipped = picked.filter((id) => !insts.has(id))
  return { roots, insts, routes, drawn, skipped }
}

// The document with `move` applied to every waypoint of the given connections.
const withAnchors = (doc, ids, move) => {
  let next = doc
  for (const id of ids) {
    const connection = next.connections.find((c) => c.id === id)
    const anchors = connection && anchorsOf(connection)
    if (anchors?.length) next = setConnectionParam(next, id, 'anchors', anchors.map(move))
  }
  return next
}

/**
 * Moves the selection.
 *
 * @param {object} doc The layout document.
 * @param {object} moving What moves, from `movingSet`.
 * @param {number} dx Shift in x (mm).
 * @param {number} dy Shift in y (mm).
 * @returns {object} The new document.
 */
export function moveGroup(doc, moving, dx, dy) {
  const round = roundTo(doc)
  let next = doc
  for (const id of moving.roots) {
    const instance = next.instances.find((i) => i.id === id)
    next = updateInstance(next, id, { x: round(instance.x + dx), y: round(instance.y + dy) })
  }
  return withAnchors(next, moving.routes, (anchor) => {
    const moved = [...anchor]
    moved[0] = round(anchor[0] + dx)
    moved[1] = round(anchor[1] + dy)
    return moved
  })
}

/**
 * The point the selection turns about: the middle of the components that move.
 *
 * @param {object} doc The layout document.
 * @param {object} moving What moves, from `movingSet`.
 * @param {Object<string, {x: number, y: number}>} [poses={}] Positions as built. A component without one uses its
 *   placed position.
 * @returns {number[]} The pivot [x, y] (mm), or [0, 0] when nothing moves.
 */
export function pivotOf(doc, moving, poses = {}) {
  const points = [...moving.insts].map((id) => {
    const pose = poses[id]
    const instance = doc.instances.find((i) => i.id === id)
    return pose && Number.isFinite(pose.x) ? [pose.x, pose.y] : [instance.x, instance.y]
  })
  if (!points.length) return [0, 0]
  return [points.reduce((sum, p) => sum + p[0], 0) / points.length, points.reduce((sum, p) => sum + p[1], 0) / points.length]
}

/**
 * Turns the selection counter-clockwise about a pivot.
 *
 * @param {object} doc The layout document.
 * @param {object} moving What moves, from `movingSet`.
 * @param {number} deg The angle (degrees).
 * @param {number[]} pivot The pivot [x, y] (mm).
 * @returns {object} The new document.
 */
export function rotateGroup(doc, moving, deg, pivot) {
  const round = roundTo(doc)
  const angle = (deg * Math.PI) / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const turn = ([x, y]) => [
    round(pivot[0] + (x - pivot[0]) * cos - (y - pivot[1]) * sin),
    round(pivot[1] + (x - pivot[0]) * sin + (y - pivot[1]) * cos),
  ]
  let next = doc
  for (const id of moving.roots) {
    const instance = next.instances.find((i) => i.id === id)
    const [x, y] = turn([instance.x, instance.y])
    next = updateInstance(next, id, { x, y, rotation: normalizeDegrees(instance.rotation + deg) })
  }
  return withAnchors(next, moving.routes, (anchor) => {
    const turned = [...anchor]
    const [x, y] = turn([anchor[0], anchor[1]])
    turned[0] = x
    turned[1] = y
    // The fifth entry, when present, is the direction the waypoint is passed in (degrees).
    if (turned.length > 4 && Number.isFinite(turned[4])) turned[4] = round(normalizeDegrees(turned[4] + deg))
    return turned
  })
}

/**
 * Everything the selection touches, for a message.
 *
 * @param {{inst?: string[], route?: string[]}} sel The selection.
 * @returns {string} E.g. "3 components and 2 routes", or 'nothing'.
 */
export function describeSelection(sel) {
  const componentCount = (sel.inst ?? []).length
  const routeCount = (sel.route ?? []).length
  const parts = []
  if (componentCount) parts.push(`${componentCount} component${componentCount > 1 ? 's' : ''}`)
  if (routeCount) parts.push(`${routeCount} route${routeCount > 1 ? 's' : ''}`)
  if (!parts.length) return 'nothing'
  return parts.join(' and ')
}

/**
 * The selection after an item is Ctrl-clicked: added, or taken out when it was already in.
 *
 * @param {object} sel The selection.
 * @param {'inst'|'route'} kind The item's kind.
 * @param {string} id The item's id.
 * @returns {object} The new selection.
 */
export function toggled(sel, kind, id) {
  const list = sel[kind] ?? []
  return { ...sel, [kind]: list.includes(id) ? list.filter((x) => x !== id) : [...list, id] }
}

/** The union of two selections, as when a box drawn with Ctrl held adds to what is selected. */
export function united(a, b) {
  return {
    inst: [...new Set([...(a.inst ?? []), ...(b.inst ?? [])])],
    route: [...new Set([...(a.route ?? []), ...(b.route ?? [])])],
  }
}

/** The number of components and routes in a selection. */
export const sizeOf = (sel) => (sel.inst ?? []).length + (sel.route ?? []).length

/**
 * The drawn parts whose box meets a rectangle.
 *
 * @param {Iterable<[string, number[]]>} boxes Each part's name (a component, or `<connection>_route`) and its box
 *   [x0, y0, x1, y1].
 * @param {number[]} rect The rectangle [x0, y0, x1, y1], corners in any order.
 * @returns {string[]} The names.
 */
export function inBox(boxes, rect) {
  const x0 = Math.min(rect[0], rect[2])
  const y0 = Math.min(rect[1], rect[3])
  const x1 = Math.max(rect[0], rect[2])
  const y1 = Math.max(rect[1], rect[3])
  return [...boxes].filter(([, box]) => box[0] <= x1 && box[2] >= x0 && box[1] <= y1 && box[3] >= y0).map(([name]) => name)
}

/**
 * Copies of the selected components, each a little to the side.
 *
 * Routes and snap connections between copied components are copied too, with their waypoints and parameters, and a
 * short to ground is copied with its component. A copy of a component placed by a snap whose parent is not copied is
 * left free, standing where the original is drawn.
 *
 * @param {object} doc The layout document.
 * @param {{inst?: string[]}} sel The selection.
 * @param {Object<string, {x: number, y: number, rotation: number}>} [poses={}] The built poses.
 * @param {number[]} [offset=[0.3, -0.3]] Shift of the copies [dx, dy] (mm).
 * @returns {{doc: object, sel: {inst: string[], route: string[]}}} The new document and the copies as a selection.
 */
export function duplicateGroup(doc, sel, poses = {}, offset = [0.3, -0.3]) {
  const round = roundTo(doc)
  const wanted = new Set((sel.inst ?? []).filter((id) => doc.instances.some((i) => i.id === id)))
  if (!wanted.size) return { doc, sel: { inst: [], route: [] } }
  const parentOf = snapParents(doc)
  const [dx, dy] = offset
  const copyIdOf = new Map()
  let next = doc
  const instances = [...doc.instances]
  for (const source of doc.instances.filter((i) => wanted.has(i.id))) {
    const id = newInstanceId({ ...next, instances }, source.component)
    // Placed by a parent that is copied too: the copy is placed by the parent's copy.
    const followsCopiedParent = parentOf.has(source.id) && wanted.has(parentOf.get(source.id))
    // Placed by a parent that is not copied: the copy is free, where the original is drawn.
    const built = !followsCopiedParent && parentOf.has(source.id) ? poses[source.id] : null
    const copy = {
      ...source,
      id,
      params: JSON.parse(JSON.stringify(source.params ?? {})),
      x: round((built?.x ?? source.x) + dx),
      y: round((built?.y ?? source.y) + dy),
      ...(built && Number.isFinite(built.rotation) ? { rotation: built.rotation } : {}),
    }
    delete copy.locked
    instances.push(copy)
    copyIdOf.set(source.id, id)
  }
  next = { ...next, instances }

  const routes = []
  for (const connection of doc.connections) {
    if (!copyIdOf.has(connection.a.instance) || !copyIdOf.has(connection.b.instance)) continue
    const id = nextConnectionId(next)
    const params = JSON.parse(JSON.stringify(connection.params ?? {}))
    if (Array.isArray(params.anchors)) {
      params.anchors = params.anchors.map((p) => [round(p[0] + dx), round(p[1] + dy), ...p.slice(2)])
    }
    const copy = {
      ...connection,
      id,
      a: { ...connection.a, instance: copyIdOf.get(connection.a.instance) },
      b: { ...connection.b, instance: copyIdOf.get(connection.b.instance) },
      params,
    }
    next = { ...next, connections: [...next.connections, copy] }
    if (connection.kind === 'route') routes.push(id)
  }
  for (const [from, to] of copyIdOf) {
    for (const termination of terminationsOf(doc, from)) next = addTermination(next, to, termination.hint, termination.method).doc
  }
  return { doc: next, sel: { inst: [...copyIdOf.values()], route: routes } }
}
