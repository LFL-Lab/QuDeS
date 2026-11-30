// The Design tab's document, mirroring backend/services/layout/document.py: placed instances plus pin-to-pin
// connections.
//
// Everything here is pure. The page and the canvas call these functions and keep the result as the new document, so
// the rules are testable without a browser.
//
//   { tool, name, chip: { size_x, size_y },   (mm)
//     instances:   [{ id, component, params, x, y, rotation, mirror, locked?, chip? }]
//     connections: [{ id, a: { instance, port }, b: { instance, port }, kind: 'snap' | 'route', params }] }
//
// `etch_bias` (um, present only when above 0) takes every metal edge back this far, perpendicular to itself, in the
// build and in the script sent to Simulate. `gds_grid_um` (present only when it is not the default single 1 nm) is the
// design's GDS grid: one database unit, or a coarse and a fine step every coordinate is snapped to in turn
// (utils/gdsGrid.js). An assembly of several chips adds `stack` and `fixtures`, and any design may have `flux_holes`
// (see stackDoc.js).
//
// A snap connection moves its `b` instance onto `a`, so b's own x, y and rotation become outputs of the build. A route
// connection leaves both where they are and draws a waveguide between them.

import { edgePort } from './edgeAnchor.js'
import { DEFAULT_FOUNDRY, chipOf } from './foundry.js'
import { syncPadNames } from './padNames.js'
import { round4 } from './round.js'

/**
 * Sets the etch bias.
 *
 * @param {object} doc The document.
 * @param {number|string} value The bias (um). Zero or an unusable value removes it.
 * @returns {object} The new document.
 */
export function setEtchBias(doc, value) {
  const { etch_bias: _old, ...rest } = doc
  const bias = Number(value)
  return Number.isFinite(bias) && bias > 0 ? { ...rest, etch_bias: bias } : rest
}

export const TOOLS = [
  { id: 'gdsfactory', label: 'gdsfactory', hint: 'gdsfactory with the qpdk quantum PDK' },
  { id: 'gdswell', label: 'gdswell', hint: "gdswell's own waveguides, pads and shapes" },
  { id: 'metal', label: 'Qiskit Metal', hint: 'Qiskit Metal component library' },
  { id: 'devicelayout', label: 'DeviceLayout.jl', hint: "AWS's DeviceLayout.jl (needs Julia 1.10+)" },
]

/**
 * An empty design on its foundry's standard chip (with no foundry, 5 x 3 mm).
 *
 * A new design has no name. It gets one when it is saved, from the file the user picks.
 *
 * @param {string} [tool='gdsfactory'] The builder tool.
 * @param {string} [name=''] The design name.
 * @param {string} [foundry=DEFAULT_FOUNDRY] The foundry (utils/foundry.js).
 * @returns {object} The document.
 */
export function emptyDoc(tool = 'gdsfactory', name = '', foundry = DEFAULT_FOUNDRY) {
  return { tool, name, foundry, chip: chipOf(foundry), instances: [], connections: [] }
}

// Instance ids become variable names in the generated script.
const ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
export const isValidId = (id) => ID_RE.test(id)

/**
 * The id prefix for a component: the initials of its words, at most four.
 *
 * @param {string} component The component class name.
 * @returns {string} E.g. 'DPT' for 'double_pad_transmon', 'TP' for 'TransmonPocket', 'L' for 'launcher'. A 'C' is
 *   put in front when the initials do not start with a letter.
 */
export function idPrefix(component) {
  const words = component
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
  const initials = words.map((word) => word[0].toUpperCase()).join('').slice(0, 4)
  return /^[A-Za-z]/.test(initials) ? initials : `C${initials}`
}

/** The first free id <prefix>1, <prefix>2 ... for a new instance of `component`. */
export function newInstanceId(doc, component) {
  const prefix = idPrefix(component)
  const taken = new Set(doc.instances.map((i) => i.id))
  let n = 1
  while (taken.has(`${prefix}${n}`)) n += 1
  return `${prefix}${n}`
}

// Spacing (mm) of the grid new instances fan out on, four to a row.
const FAN_OUT_STEP_MM = 0.8
const FAN_OUT_COLUMNS = 4

/**
 * Where the next new instance goes, so new instances do not sit on top of each other.
 *
 * @param {object} doc The document.
 * @returns {{x: number, y: number}} The position (mm).
 */
export function nextPosition(doc) {
  const n = doc.instances.length
  const row = Math.floor(n / FAN_OUT_COLUMNS)
  const x = Math.round((n % FAN_OUT_COLUMNS) * FAN_OUT_STEP_MM * 100) / 100
  const y = row ? -Math.round(row * FAN_OUT_STEP_MM * 100) / 100 : 0
  return { x, y }
}

/**
 * Adds an instance of a component at the next free position.
 *
 * @param {object} doc The document.
 * @param {string} component The component class.
 * @param {string|null} [chip=null] The chip of a multi-chip stack it goes on (see stackDoc.js).
 * @returns {{doc: object, id: string}} The new document and the instance's id.
 */
export function addInstance(doc, component, chip = null) {
  const id = newInstanceId(doc, component)
  const { x, y } = nextPosition(doc)
  const instance = { id, component, params: {}, x, y, rotation: 0, mirror: false, ...(chip && doc.stack ? { chip } : {}) }
  return { doc: { ...doc, instances: [...doc.instances, instance] }, id }
}

// Distance (mm) a copy is put to the side of its original, in x and in -y.
export const DUPLICATE_OFFSET = 0.3

/**
 * A copy of an instance, a little to the side of the original.
 *
 * The copy has the same component, parameters, rotation and mirror, a new id, and is unlocked and unconnected. Its
 * ends are shorted to ground where the original's are.
 *
 * @param {object} doc The document.
 * @param {string} id The instance to copy.
 * @param {number[]|null} [at=null] Where the original is drawn [x, y] (mm), for an original placed by a connection
 *   and so without an x and y of its own.
 * @returns {{doc: object, id: string|null}} The new document and the copy's id, or null when `id` is not found.
 */
export function duplicateInstance(doc, id, at = null) {
  const source = doc.instances.find((i) => i.id === id)
  if (!source) return { doc, id: null }
  const [x, y] = at ?? [source.x, source.y]
  const copy = {
    ...source,
    id: newInstanceId(doc, source.component),
    params: JSON.parse(JSON.stringify(source.params ?? {})),
    x: round4(x + DUPLICATE_OFFSET),
    y: round4(y - DUPLICATE_OFFSET),
  }
  delete copy.locked
  const sourceIndex = doc.instances.indexOf(source)
  const instances = [...doc.instances]
  instances.splice(sourceIndex + 1, 0, copy)
  let next = { ...doc, instances }
  for (const termination of terminationsOf(doc, id)) {
    next = addTermination(next, copy.id, termination.hint, termination.method).doc
  }
  return { doc: next, id: copy.id }
}

// --- Short to ground -------------------------------------------------------------------------------------------------
// A termination joins the end of a component's trace to the ground: { id, instance, hint: [x, y], method }. `hint` is
// a point on the end edge in the component's own frame (mm). Method 'extend' carries the trace across the end gap,
// adding a gap's length of trace. Method 'ground' brings the ground up to the trace and adds none. Open to ground is
// the default and has no termination. The `terminations` key is present only while there are some.

// A click this close (mm) to an existing termination's end is that end.
export const TERMINATION_REACH = 0.05

/** The terminations of one instance. */
export const terminationsOf = (doc, instance) => (doc.terminations ?? []).filter((t) => t.instance === instance)

function nextTerminationId(doc) {
  const taken = new Set((doc.terminations ?? []).map((t) => t.id))
  let n = (doc.terminations ?? []).length + 1
  while (taken.has(`t${n}`)) n += 1
  return `t${n}`
}

// The document with its terminations replaced, the key dropped when the list is empty.
const withTerminations = (doc, list) => {
  const { terminations: _terminations, ...rest } = doc
  return list.length ? { ...rest, terminations: list } : rest
}

/**
 * Shorts an end of an instance to ground. An end that already has a termination just changes method.
 *
 * @param {object} doc The document.
 * @param {string} instance The instance.
 * @param {number[]} hint A point on the end edge [x, y] in the instance's frame (mm), rounded to 1e-5 mm.
 * @param {'extend'|'ground'} [method='extend'] How the end is shorted.
 * @returns {{doc: object, id: string}} The new document and the termination's id.
 */
export function addTermination(doc, instance, hint, method = 'extend') {
  const list = doc.terminations ?? []
  const round = (v) => Math.round(v * 1e5) / 1e5
  const at = [round(hint[0]), round(hint[1])]
  const existing = list.find((t) => t.instance === instance && Math.hypot(t.hint[0] - at[0], t.hint[1] - at[1]) < TERMINATION_REACH)
  if (existing) return { doc: withTerminations(doc, list.map((t) => (t === existing ? { ...t, method } : t))), id: existing.id }
  const id = nextTerminationId(doc)
  return { doc: withTerminations(doc, [...list, { id, instance, hint: at, method }]), id }
}

/** The document without termination `id`. */
export function removeTermination(doc, id) {
  return withTerminations(doc, (doc.terminations ?? []).filter((t) => t.id !== id))
}

/** The document with termination `id` set to `method`. */
export function setTerminationMethod(doc, id, method) {
  return withTerminations(doc, (doc.terminations ?? []).map((t) => (t.id === id ? { ...t, method } : t)))
}

/**
 * Applies a patch to an instance.
 *
 * A new rotation renames the connection pads named after their place on the chip (padNames.js), so the arm that was
 * West is South at 90 degrees.
 *
 * @param {object} doc The document.
 * @param {string} id The instance.
 * @param {object} patch The fields to merge in.
 * @returns {object} The new document.
 */
export function updateInstance(doc, id, patch) {
  const next = { ...doc, instances: doc.instances.map((i) => (i.id === id ? { ...i, ...patch } : i)) }
  return 'rotation' in patch ? syncPadNames(next, id) : next
}

/**
 * Renames an instance, rewriting the connections, terminations and opposite cut-outs that name it.
 *
 * @param {object} doc The document.
 * @param {string} id The current id.
 * @param {string} newId The new id.
 * @returns {{doc: object, error?: string}} The new document, or the unchanged document and an error.
 */
export function renameInstance(doc, id, newId) {
  if (newId === id) return { doc }
  if (!isValidId(newId)) return { doc, error: 'Use letters, digits and underscores, not starting with a digit.' }
  if (doc.instances.some((i) => i.id === newId)) return { doc, error: `${newId} is already used.` }
  const swap = (end) => (end.instance === id ? { ...end, instance: newId } : end)
  const renamed = {
    ...doc,
    instances: doc.instances.map((i) => (i.id === id ? { ...i, id: newId } : i)),
    connections: doc.connections.map((c) => ({ ...c, a: swap(c.a), b: swap(c.b) })),
    // A cut-out opposite it in the facing chip and its GDS layer go with the name.
    ...(doc.opposite_cutouts ? { opposite_cutouts: doc.opposite_cutouts.map((c) => (c.id === id ? { ...c, id: newId } : c)) } : {}),
    ...(doc.gds_layers ? { gds_layers: doc.gds_layers.map((e) => (e.id === id ? { ...e, id: newId } : e)) } : {}),
  }
  const terminations = (doc.terminations ?? []).map((t) => (t.instance === id ? { ...t, instance: newId } : t))
  return { doc: withTerminations(renamed, terminations) }
}

// `params` with `name` set to `value`, or removed when `drop` is set or the value is empty ('', null, undefined).
function withParam(params, name, value, drop = false) {
  const out = { ...params }
  if (drop || value === '' || value === null || value === undefined) delete out[name]
  else out[name] = value
  return out
}

/**
 * Sets a parameter of an instance.
 *
 * A value equal to the library default is not stored, so a library update still reaches the design.
 *
 * @param {object} doc The document.
 * @param {string} id The instance.
 * @param {string} name The parameter.
 * @param {*} value The new value.
 * @param {*} defaultValue The library default.
 * @returns {object} The new document.
 */
export function setParam(doc, id, name, value, defaultValue) {
  const isDefault = JSON.stringify(value) === JSON.stringify(defaultValue)
  const next = {
    ...doc,
    instances: doc.instances.map((i) => (i.id === id ? { ...i, params: withParam(i.params, name, value, isDefault) } : i)),
  }
  return name === 'connection_pads' ? syncPadNames(next, id) : next
}

/** The document without instance `id`, its connections, terminations, opposite cut-outs and GDS layer. */
export function removeInstance(doc, id) {
  const { opposite_cutouts: cutouts, gds_layers: layers, ...rest } = doc
  const kept = (list) => list.filter((e) => e.id !== id)
  return withTerminations(
    {
      ...rest,
      instances: doc.instances.filter((i) => i.id !== id),
      connections: doc.connections.filter((c) => c.a.instance !== id && c.b.instance !== id),
      ...(cutouts ? { opposite_cutouts: kept(cutouts) } : {}),
      ...(layers && kept(layers).length ? { gds_layers: kept(layers) } : {}),
    },
    (doc.terminations ?? []).filter((t) => t.instance !== id),
  )
}

/** The connection at a port of an instance, or undefined. */
export function connectionOf(doc, instance, port) {
  return doc.connections.find(
    (c) => (c.a.instance === instance && c.a.port === port) || (c.b.instance === instance && c.b.port === port),
  )
}

export const portKey = (instance, port) => `${instance}.${port}`

/** The first free connection id c<n>, starting from the number of connections plus one. */
export function nextConnectionId(doc) {
  const taken = new Set(doc.connections.map((c) => c.id))
  let n = doc.connections.length + 1
  while (taken.has(`c${n}`)) n += 1
  return `c${n}`
}

/**
 * The chip of a stack an instance is on, as stackDoc.chipOfInstance.
 *
 * @param {object} doc The document.
 * @param {string} id The instance.
 * @returns {string|null} The chip id. An instance not on a chip of the stack is on the bottom one. Null for a design of
 *   one chip.
 */
export function chipIdOf(doc, id) {
  const stack = doc.stack ?? []
  if (stack.length < 2) return null
  const chip = doc.instances.find((i) => i.id === id)?.chip
  if (stack.some((c) => c.id === chip)) return chip
  return stack[0]?.id ?? null
}

// An error message when two instances are on different chips, else null.
const acrossChips = (doc, a, b) => {
  if (chipIdOf(doc, a) === chipIdOf(doc, b)) return null
  return `${a} and ${b} are on different chips: a connection stays on one chip (join chips with bumps).`
}

const SNAP_LOOP_ERROR = 'Snap connections cannot form a loop; make one of them a route.'

/**
 * Connects two pins, with the same checks the backend makes, so a bad connection is refused before a round trip.
 *
 * @param {object} doc The document.
 * @param {{instance: string, port: string}} a The first pin.
 * @param {{instance: string, port: string}} b The second pin. A snap moves b's instance onto a.
 * @param {'snap'|'route'} [kind='snap'] The connection kind.
 * @returns {{doc: object, id?: string, error?: string}} The new document and the connection's id, or the unchanged
 *   document and an error.
 */
export function addConnection(doc, a, b, kind = 'snap') {
  if (!a?.instance || !a?.port || !b?.instance || !b?.port) return { doc, error: 'Pick a port on both ends.' }
  if (a.instance === b.instance) return { doc, error: 'A connection joins two different components.' }
  const across = acrossChips(doc, a.instance, b.instance)
  if (across) return { doc, error: across }
  for (const end of [a, b]) {
    if (connectionOf(doc, end.instance, end.port)) {
      return { doc, error: `${portKey(end.instance, end.port)} is already connected.` }
    }
  }
  if (kind === 'snap') {
    if (doc.connections.some((c) => c.kind === 'snap' && c.b.instance === b.instance)) {
      return { doc, error: `${b.instance} is already positioned by another snap connection.` }
    }
    if (snapReaches(doc, b.instance, a.instance)) return { doc, error: SNAP_LOOP_ERROR }
  }
  const connection = { id: nextConnectionId(doc), a: { ...a }, b: { ...b }, kind, params: {} }
  return { doc: { ...doc, connections: [...doc.connections, connection] }, id: connection.id }
}

/**
 * Holds pin `b` on an edge of another component (an edge snap, see utils/edgeAnchor.js).
 *
 * The pin may already be in a route or junction, but its component must not be positioned by another snap.
 *
 * @param {object} doc The document.
 * @param {string} parent The component whose edge holds the pin.
 * @param {object} edge The edge spec (params.edge).
 * @param {{instance: string, port: string}} b The pin.
 * @returns {{doc: object, id?: string, error?: string}} The new document and the connection's id, or an error.
 */
export function addEdgeSnap(doc, parent, edge, b) {
  if (!parent || !edge?.element || !b?.instance || !b?.port) return { doc, error: 'Pick a pin, then an edge of another component.' }
  if (parent === b.instance) return { doc, error: 'A pin is held on an edge of another component.' }
  const across = acrossChips(doc, parent, b.instance)
  if (across) return { doc, error: across }
  if (doc.connections.some((c) => c.kind === 'snap' && c.b.instance === b.instance)) {
    return { doc, error: `${b.instance} is already positioned by another snap connection.` }
  }
  if (snapReaches(doc, b.instance, parent)) return { doc, error: SNAP_LOOP_ERROR }
  const connection = {
    id: nextConnectionId(doc),
    a: { instance: parent, port: edgePort(edge.element) },
    b: { ...b },
    kind: 'snap',
    params: { edge: { ...edge } },
  }
  return { doc: { ...doc, connections: [...doc.connections, connection] }, id: connection.id }
}

/**
 * Attaches a component by one of its own edges to an edge of another, as backend edge_anchor.check_attachment.
 *
 * The result is a snap that holds the child `gap` mm off the parent's edge, with its edge facing it ('touch') or in
 * line with it ('flush'), so it follows the parent from then on.
 *
 * @param {object} doc The document.
 * @param {string} parent The component attached to.
 * @param {object} edge The parent's edge spec.
 * @param {string} child The component attached.
 * @param {object} childEdge The child's edge spec, in its own frame.
 * @param {object} [options]
 * @param {number} [options.gap=0] Distance off the edge (mm).
 * @param {'touch'|'flush'} [options.face='touch'] How the edges meet.
 * @returns {{doc: object, id?: string, error?: string}} The new document and the connection's id, or an error.
 */
export function addAttachment(doc, parent, edge, child, childEdge, { gap = 0, face = 'touch' } = {}) {
  if (!parent || !edge?.element || !child || !childEdge?.element) {
    return { doc, error: 'Pick an edge of the component to move, then an edge of another component.' }
  }
  if (parent === child) return { doc, error: 'A component is attached to another one.' }
  const across = acrossChips(doc, parent, child)
  if (across) return { doc, error: across }
  const holder = doc.connections.find((c) => c.kind === 'snap' && c.b.instance === child)
  if (holder) return { doc, error: `${child} is already positioned by ${holder.id}: change that one, or remove it first.` }
  if (snapReaches(doc, child, parent)) {
    return { doc, error: `${parent} is positioned through ${child}: attaching ${child} to it would make a loop.` }
  }
  const params = { edge: { ...edge }, child_edge: { ...childEdge }, ...(gap ? { gap } : {}), ...(face === 'flush' ? { face } : {}) }
  const connection = {
    id: nextConnectionId(doc),
    a: { instance: parent, port: edgePort(edge.element) },
    b: { instance: child, port: edgePort(childEdge.element) },
    kind: 'snap',
    params,
  }
  return { doc: { ...doc, connections: [...doc.connections, connection] }, id: connection.id }
}

/**
 * Sets the attachment of snap `id`. A zero gap and the 'touch' face are not stored.
 *
 * @param {object} doc The document.
 * @param {string} id The snap connection.
 * @param {object} attachment
 * @param {number} [attachment.gap] Distance off the edge (mm), 0 for on it. Left out, it stays as it was.
 * @param {'touch'|'flush'} [attachment.face] How the edges meet. Left out, it stays as it was.
 * @returns {object} The new document.
 */
export function setAttachment(doc, id, { gap, face }) {
  return {
    ...doc,
    connections: doc.connections.map((c) => {
      if (c.id !== id) return c
      const { gap: _gap, face: _face, ...rest } = c.params ?? {}
      const newGap = gap === undefined ? c.params?.gap ?? 0 : gap
      const newFace = face === undefined ? c.params?.face ?? 'touch' : face
      return { ...c, params: { ...rest, ...(newGap ? { gap: newGap } : {}), ...(newFace === 'flush' ? { face: newFace } : {}) } }
    }),
  }
}

// True when following snap parents from `target` leads to `from`, so a new snap of `from` onto `target` would loop.
function snapReaches(doc, from, target) {
  let current = target
  const seen = new Set()
  while (current && !seen.has(current)) {
    if (current === from) return true
    seen.add(current)
    current = doc.connections.find((c) => c.kind === 'snap' && c.b.instance === current)?.a.instance
  }
  return false
}

/** The document with a patch merged into connection `id`. */
export function updateConnection(doc, id, patch) {
  return { ...doc, connections: doc.connections.map((c) => (c.id === id ? { ...c, ...patch } : c)) }
}

/**
 * Changes a connection's kind, clearing its parameters. Turning it into a snap runs the snap checks first.
 *
 * @param {object} doc The document.
 * @param {string} id The connection.
 * @param {'snap'|'route'} kind The new kind.
 * @returns {{doc: object, error?: string}} The new document, or the unchanged document and an error.
 */
export function setConnectionKind(doc, id, kind) {
  const connection = doc.connections.find((c) => c.id === id)
  if (!connection || connection.kind === kind) return { doc }
  if (kind === 'snap') {
    const others = doc.connections.filter((c) => c.id !== id)
    const check = addConnection({ ...doc, connections: others }, connection.a, connection.b, 'snap')
    if (check.error) return { doc, error: check.error }
  }
  return { doc: updateConnection(doc, id, { kind, params: {} }) }
}

/** The document without connection `id`. */
export function removeConnection(doc, id) {
  return { ...doc, connections: doc.connections.filter((c) => c.id !== id) }
}

/** The document with a parameter of connection `id` set, or removed when the value is empty. */
export function setConnectionParam(doc, id, name, value) {
  return { ...doc, connections: doc.connections.map((c) => (c.id === id ? { ...c, params: withParam(c.params, name, value) } : c)) }
}

/**
 * The port names an instance offers: those the last build reported, else the library's static list.
 *
 * @param {object} result The last build result.
 * @param {object} libraryEntry The component's library entry.
 * @param {string} instanceId The instance.
 * @returns {string[]} The port names.
 */
export function portsFor(result, libraryEntry, instanceId) {
  const built = result?.instances?.[instanceId]?.ports
  if (built?.length) return built.map((port) => port.name)
  return libraryEntry?.ports ?? []
}

/** The port names among `names` that have no connection. */
export function freePorts(doc, names, instanceId) {
  return names.filter((name) => !connectionOf(doc, instanceId, name))
}

/**
 * The parts of the document the backend needs, as a key, so build requests do not change when UI-only state does.
 *
 * @param {object} doc The document.
 * @returns {string} A JSON string.
 */
export function buildKey(doc) {
  return JSON.stringify({
    t: doc.tool,
    n: doc.name,
    c: doc.chip,
    i: doc.instances,
    k: doc.connections,
    m: doc.terminations,
    s: doc.stack,
    f: doc.fixtures,
    h: doc.flux_holes,
    e: doc.etch_bias,
    gg: doc.gds_grid_um,
    bp: doc.bump_pads,
    bg: doc.bump_groups,
    bgr: doc.bump_grid,
    hg: doc.hardstop_grid,
    oc: doc.opposite_cutouts,
    gf: doc.ground_fillets,
    gp: doc.ground_patches,
    gl: doc.gds_layers,
  })
}

/** A length (mm) as text rounded to 1e-6 mm, or '' for a missing or non-numeric value. */
export function fmtMm(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return ''
  return String(Math.round(Number(v) * 1e6) / 1e6)
}

// --- GDS layers set for particular structures (backend/services/layout/gds_layers.py) ---------------------------------
// doc.gds_layers is [{ id, layer, datatype, parts? }], where id is an instance or a connection. It is metadata for a
// GDS written for fab.

/** The GDS layer entry of a component or connection, or null. */
export const gdsLayerOf = (doc, id) => (doc.gds_layers ?? []).find((e) => e.id === id) ?? null

/**
 * Sets or clears the GDS layer of a component or connection.
 *
 * @param {object} doc The document.
 * @param {string} id The instance or connection.
 * @param {{layer: number, datatype?: number, parts?: string[]}|null} spec The layer, or null to clear it. Empty or
 *   missing `parts` means all of it.
 * @returns {object} The new document, without the `gds_layers` key when the list is empty.
 */
export function setGdsLayer(doc, id, spec) {
  const others = (doc.gds_layers ?? []).filter((e) => e.id !== id)
  let list = others
  if (spec) {
    const entry = { id, layer: spec.layer, datatype: spec.datatype ?? 0, ...(spec.parts?.length ? { parts: spec.parts } : {}) }
    list = [...others, entry]
  }
  const { gds_layers: _old, ...without } = doc
  return list.length ? { ...without, gds_layers: list } : without
}
