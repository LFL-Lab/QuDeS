// The sheet of a Schematic document and the edits made to it, for either engine: components with terminals and the
// wires between them.
//
// Every function is pure and returns a new document, or the same one when the edit does nothing. What a document
// holds besides the sheet (a sweep and substrate for scikit-rf, a harmonic-balance setup for JosephsonCircuits)
// belongs to the engine (utils/skrfDoc.js, utils/jcDoc.js) and is carried along untouched. The shape of the sheet is
// the backend's (services/schematic/common.py):
//
//   { components: [{ id, type, x, y, rotation, mirror, params }], wires: [{ id, a, b, route }] }
//
// Terminals are { component, terminal }. Wires join two of them, and everything joined is one node.
import { GRID, terminalLayout, terminalPoint, worldBounds } from './schematicSymbols.js'

const ID = /^[A-Za-z][A-Za-z0-9_]*$/

// Parameters that name another component of the sheet, such as a mutual inductance's two inductors. They are renamed
// and cleared with it.
const REFERENCES = { mutual: ['l1', 'l2'], ml: ['l1', 'l2'], circuit: ['part'] }

// fitView never zooms in past this scale, nor out past MIN_FIT_ZOOM.
const MAX_FIT_ZOOM = 1.5
const MIN_FIT_ZOOM = 0.2

/** The name of a document read from storage or a file: its own when it has one, else 'schematic'. */
export const docName = (raw) => (typeof raw?.name === 'string' && raw.name ? raw.name : 'schematic')

/**
 * The components and wires of a document read from storage or a file, with anything missing filled in.
 *
 * @param {object} raw The stored document.
 * @returns {object} { components, wires }.
 */
export function normalizeSheet(raw) {
  const components = Array.isArray(raw?.components)
    ? raw.components.map((c) => ({ rotation: 0, mirror: false, params: {}, x: 0, y: 0, ...c }))
    : []
  const wires = Array.isArray(raw?.wires) ? raw.wires.map((w) => ({ route: 'hv', ...w })) : []
  return {
    components,
    wires,
  }
}

/** A sheet coordinate on the grid. */
export const snap = (v) => Math.round(v / GRID) * GRID

/** Whether a component id is usable: a letter, then letters, digits and "_", and not GND. */
export const isValidId = (id) => ID.test(id) && id !== 'GND'

/** A terminal as a string key, e.g. "R1:2". */
export const termKey = (t) => `${t.component}:${t.terminal}`

/** Whether two terminals are the same. */
export const sameTerminal = (a, b) => a.component === b.component && a.terminal === b.terminal

/** The lowest unused id with a type's prefix: R1, R2, ... */
export function nextId(doc, prefix) {
  const used = new Set(doc.components.map((c) => c.id))
  let n = 1
  while (used.has(`${prefix}${n}`)) n++
  return `${prefix}${n}`
}

function nextWireId(doc) {
  const used = new Set(doc.wires.map((w) => w.id))
  let n = doc.wires.length + 1
  while (used.has(`w${n}`)) n++
  return `w${n}`
}

function nextPortNumber(doc) {
  const used = new Set(
    doc.components
      .filter((c) => c.type === 'port')
      .map((c) => Math.round(Number(c.params.num)))
      .filter(Number.isFinite),
  )
  let n = 1
  while (used.has(n)) n++
  return n
}

/** Every parameter of a catalog definition at its default value. */
export const defaultParams = (def) => Object.fromEntries(def.params.map((p) => [p.key, p.default]))

/**
 * Places a component from a catalog definition. A port gets the next free port number unless `params` sets one.
 *
 * @param {object} doc The document.
 * @param {{type: string, prefix: string, params: object[]}} def The catalog definition.
 * @param {number} x Sheet x, snapped to the grid.
 * @param {number} y Sheet y, snapped to the grid.
 * @param {object} [params={}] Overrides of the default parameters.
 * @returns {{doc: object, id: string}} The new document and the component's id.
 */
export function addComponent(doc, def, x, y, params = {}) {
  const component = {
    id: nextId(doc, def.prefix),
    type: def.type,
    x: snap(x),
    y: snap(y),
    rotation: 0,
    mirror: false,
    params: { ...defaultParams(def), ...params },
  }
  if (def.type === 'port' && !component.params.num) component.params.num = String(nextPortNumber(doc))
  return { doc: { ...doc, components: [...doc.components, component] }, id: component.id }
}

const mapComps = (doc, ids, fn) => ({
  ...doc,
  components: doc.components.map((c) => (ids.includes(c.id) ? fn(c) : c)),
})

/** The document with components `ids` moved by (dx, dy) on the sheet, snapped to the grid. */
export const moveComponents = (doc, ids, dx, dy) =>
  mapComps(doc, ids, (c) => ({ ...c, x: snap(c.x + dx), y: snap(c.y + dy) }))

/**
 * Moves components by (dx, dy) from where they were when the drag began, so the snap does not accumulate.
 *
 * @param {object} start The document when the drag began.
 * @param {string[]} ids The components.
 * @param {number} dx Total drag in x.
 * @param {number} dy Total drag in y.
 * @returns {object} The new document.
 */
export const dragComponents = (start, ids, dx, dy) => moveComponents(start, ids, dx, dy)

/** The document with components `ids` turned by 90 degrees. */
export const rotateComponents = (doc, ids) => mapComps(doc, ids, (c) => ({ ...c, rotation: ((c.rotation || 0) + 90) % 360 }))

/** The document with components `ids` mirrored. */
export const mirrorComponents = (doc, ids) => mapComps(doc, ids, (c) => ({ ...c, mirror: !c.mirror }))

/** The document with one parameter of component `id` set. */
export function setParam(doc, id, key, value) {
  return mapComps(doc, [id], (c) => ({ ...c, params: { ...c.params, [key]: value } }))
}

/**
 * Removes wires left over after a component loses terminals, e.g. a Touchstone block with fewer ports.
 *
 * @param {object} doc The document.
 * @returns {object} The new document, or `doc` itself when every wire still has both ends.
 */
export function pruneWires(doc) {
  const terminalsOf = new Map(doc.components.map((c) => [c.id, new Set(terminalLayout(c.type, c.params).map((t) => t.id))]))
  const exists = (t) => terminalsOf.get(t.component)?.has(t.terminal)
  const wires = doc.wires.filter((w) => exists(w.a) && exists(w.b))
  return wires.length === doc.wires.length ? doc : { ...doc, wires }
}

/** The document with parameters of component `id` merged in, and wires to vanished terminals removed. */
export function setParams(doc, id, params) {
  return pruneWires(mapComps(doc, [id], (c) => ({ ...c, params: { ...c.params, ...params } })))
}

/**
 * Renames a component, with its wires and the parameters that name it.
 *
 * @param {object} doc The document.
 * @param {string} id The current id.
 * @param {string} next The new id.
 * @returns {{doc: object} | {error: string}} The new document, or an error (the document is unchanged).
 */
export function renameComponent(doc, id, next) {
  if (next === id) return { doc }
  if (!isValidId(next)) return { error: `"${next}" should start with a letter and use letters, digits and "_"` }
  if (doc.components.some((c) => c.id === next)) return { error: `${next} is already used` }
  const rename = (t) => (t.component === id ? { ...t, component: next } : t)
  return {
    doc: {
      ...doc,
      components: doc.components.map((c) => (c.id === id ? { ...c, id: next } : referencing(c, id, next))),
      wires: doc.wires.map((w) => ({ ...w, a: rename(w.a), b: rename(w.b) })),
    },
  }
}

// Component `c` with the parameters that name component `id` pointed at `to`. An empty `to` clears them.
function referencing(c, id, to) {
  const keys = (REFERENCES[c.type] || []).filter((k) => c.params?.[k] === id)
  if (!keys.length) return c
  return { ...c, params: { ...c.params, ...Object.fromEntries(keys.map((k) => [k, to])) } }
}

/**
 * Removes components and wires. Wires to removed components go too, and references to them are cleared.
 *
 * @param {object} doc The document.
 * @param {string[]} [componentIds=[]] The components.
 * @param {string[]} [wireIds=[]] The wires.
 * @returns {object} The new document.
 */
export function removeItems(doc, componentIds = [], wireIds = []) {
  const removed = new Set(componentIds)
  const wires = doc.wires.filter((w) => !wireIds.includes(w.id) && !removed.has(w.a.component) && !removed.has(w.b.component))
  const kept = doc.components
    .filter((c) => !removed.has(c.id))
    .map((c) => componentIds.reduce((component, id) => referencing(component, id, ''), c))
  return { ...doc, components: kept, wires }
}

/**
 * Joins two terminals with a wire.
 *
 * @param {object} doc The document.
 * @param {object} a The first terminal.
 * @param {object} b The second terminal.
 * @returns {object} The new document, or `doc` itself when the wire exists (in either direction) or both ends are the
 *   same terminal.
 */
export function addWire(doc, a, b) {
  if (sameTerminal(a, b)) return doc
  const exists = doc.wires.some((w) => (sameTerminal(w.a, a) && sameTerminal(w.b, b)) || (sameTerminal(w.a, b) && sameTerminal(w.b, a)))
  if (exists) return doc
  return { ...doc, wires: [...doc.wires, { id: nextWireId(doc), a: { ...a }, b: { ...b }, route: 'hv' }] }
}

/**
 * The two ends of a wire on the sheet.
 *
 * @param {Map<string, object>} parts The document's components by id.
 * @param {object} w The wire.
 * @returns {Array|null} [p, q], or null when a part or terminal it joins is not there.
 */
export function wireEnds(parts, w) {
  const a = parts.get(w.a.component)
  const b = parts.get(w.b.component)
  if (!a || !b) return null
  const p = terminalPoint(a, w.a.terminal)
  const q = terminalPoint(b, w.b.terminal)
  return p && q ? [p, q] : null
}

/** The ids of the wires whose path passes through a sheet point, not counting a wire that merely ends there. */
export function wiresThrough(doc, point) {
  const parts = new Map(doc.components.map((c) => [c.id, c]))
  const inside = (p, q) =>
    point.x >= Math.min(p.x, q.x) && point.x <= Math.max(p.x, q.x) && point.y >= Math.min(p.y, q.y) && point.y <= Math.max(p.y, q.y)
  return doc.wires
    .filter((w) => {
      const ends = wireEnds(parts, w)
      if (!ends) return false
      const [p, q] = ends
      if ((p.x === point.x && p.y === point.y) || (q.x === point.x && q.y === point.y)) return false
      const path = wirePoints(p, q, w.route)
      return path.slice(1).some((r, i) => inside(path[i], r))
    })
    .map((w) => w.id)
}

/**
 * Puts a junction node on the sheet.
 *
 * Every wire that runs through its point is cut in two and joined to the node, so a node on a line connects to it,
 * and a node where two lines cross connects both.
 *
 * @param {object} doc The document.
 * @param {object} def The node's catalog definition.
 * @param {number} x Sheet x.
 * @param {number} y Sheet y.
 * @returns {{doc: object, id: string, split: number}} The new document, the node's id and how many wires were cut.
 */
export function addNode(doc, def, x, y) {
  const at = { x: snap(x), y: snap(y) }
  const through = wiresThrough(doc, at)
  const placed = addComponent(doc, def, at.x, at.y)
  const node = { component: placed.id, terminal: def.terminals?.[0] ?? 'n' }
  let next = placed.doc
  for (const id of through) {
    const wire = next.wires.find((u) => u.id === id)
    next = { ...next, wires: next.wires.filter((u) => u.id !== id) }
    next = { ...next, wires: [...next.wires, { id: nextWireId(next), a: wire.a, b: { ...node }, route: wire.route }] }
    next = { ...next, wires: [...next.wires, { id: nextWireId(next), a: { ...node }, b: wire.b, route: wire.route }] }
  }
  return { doc: next, id: placed.id, split: through.length }
}

/** The document with wire `wireId` drawn the other way round, 'hv' to 'vh' or back. */
export const toggleRoute = (doc, wireId) => ({
  ...doc,
  wires: doc.wires.map((w) => (w.id === wireId ? { ...w, route: w.route === 'vh' ? 'hv' : 'vh' } : w)),
})

/**
 * What Ctrl+C keeps: the chosen components and the wires that run between them, as plain data.
 *
 * @param {object} doc The document.
 * @param {string[]} ids The components.
 * @returns {{components: object[], wires: object[]}} Copies of them.
 */
export function copyComponents(doc, ids) {
  const components = doc.components.filter((c) => ids.includes(c.id)).map((c) => ({ ...c, params: { ...c.params } }))
  const kept = new Set(components.map((c) => c.id))
  const wires = doc.wires
    .filter((w) => kept.has(w.a.component) && kept.has(w.b.component))
    .map((w) => ({ ...w, a: { ...w.a }, b: { ...w.b } }))
  return { components, wires }
}

/**
 * Pastes a copied selection with fresh ids, offset on the sheet, plus the wires that ran between them.
 *
 * Parts whose type the library no longer has are left out. Pasted ports get fresh port numbers.
 *
 * @param {object} doc The document.
 * @param {{components: object[], wires: object[]}} copied From `copyComponents`.
 * @param {function(string): object|null} def The catalog definition of a type.
 * @param {number} [offset=GRID * 2] The shift in x and y.
 * @returns {{doc: object, ids: string[]}} The new document and the pasted components' ids.
 */
export function pasteComponents(doc, copied, def, offset = GRID * 2) {
  const chosen = (copied?.components || []).filter((c) => def(c.type))
  if (!chosen.length) return { doc, ids: [] }
  let next = doc
  const renamed = new Map()
  for (const c of chosen) {
    const id = nextId(next, def(c.type).prefix)
    renamed.set(c.id, id)
    const params = c.type === 'port' ? { ...c.params, num: String(nextPortNumber(next)) } : { ...c.params }
    next = { ...next, components: [...next.components, { ...c, id, x: snap(c.x + offset), y: snap(c.y + offset), params }] }
  }
  for (const w of copied.wires) {
    if (!renamed.has(w.a.component) || !renamed.has(w.b.component)) continue
    next = addWire(next, { ...w.a, component: renamed.get(w.a.component) }, { ...w.b, component: renamed.get(w.b.component) })
    const added = next.wires.at(-1)
    if (w.route === 'vh') next = { ...next, wires: next.wires.map((u) => (u.id === added.id ? { ...u, route: 'vh' } : u)) }
  }
  return { doc: next, ids: [...renamed.values()] }
}

/** Copies of components with fresh ids, offset on the sheet, plus the wires that ran between them. */
export const duplicateComponents = (doc, ids, def, offset = GRID * 2) => pasteComponents(doc, copyComponents(doc, ids), def, offset)

/** Every terminal that has at least one wire, as keys like "R1:2". */
export function connectedTerminals(doc) {
  const keys = new Set()
  for (const w of doc.wires) {
    keys.add(termKey(w.a))
    keys.add(termKey(w.b))
  }
  return keys
}

/**
 * A wire's polyline on the sheet.
 *
 * @param {{x: number, y: number}} p One end.
 * @param {{x: number, y: number}} q The other end.
 * @param {string} [route='hv'] 'hv' for horizontal then vertical, 'vh' for vertical then horizontal.
 * @returns {object[]} Two points when the ends line up, else three.
 */
export function wirePoints(p, q, route = 'hv') {
  if (p.x === q.x || p.y === q.y) return [p, q]
  return route === 'vh' ? [p, { x: p.x, y: q.y }, q] : [p, { x: q.x, y: p.y }, q]
}

/**
 * The box around everything on the sheet, or around some components.
 *
 * @param {object} doc The document.
 * @param {string[]|null} [ids=null] The components, or null for all.
 * @returns {{x0: number, y0: number, x1: number, y1: number}|null} The box, or null when empty.
 */
export function docBounds(doc, ids = null) {
  const components = ids ? doc.components.filter((c) => ids.includes(c.id)) : doc.components
  if (!components.length) return null
  const boxes = components.map(worldBounds)
  return {
    x0: Math.min(...boxes.map((b) => b.x0)),
    y0: Math.min(...boxes.map((b) => b.y0)),
    x1: Math.max(...boxes.map((b) => b.x1)),
    y1: Math.max(...boxes.map((b) => b.y1)),
  }
}

/**
 * The pan and zoom that show a box with a margin, never zoomed in past 1.5 or out past 0.2.
 *
 * @param {object|null} box The box from `docBounds`.
 * @param {number} width The viewport width (px).
 * @param {number} height The viewport height (px).
 * @param {number} [margin=48] The margin (px).
 * @returns {{x: number, y: number, k: number}} The sheet-to-screen translation and scale.
 */
export function fitView(box, width, height, margin = 48) {
  if (!box || width <= 0 || height <= 0) return { x: margin, y: margin, k: 1 }
  const w = Math.max(box.x1 - box.x0, GRID)
  const h = Math.max(box.y1 - box.y0, GRID)
  const fitted = Math.min(MAX_FIT_ZOOM, (width - 2 * margin) / w, (height - 2 * margin) / h)
  const k = Math.max(MIN_FIT_ZOOM, fitted)
  return { k, x: (width - w * k) / 2 - box.x0 * k, y: (height - h * k) / 2 - box.y0 * k }
}
