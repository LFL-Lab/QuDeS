// Smooth connect: tapers between a route and pins of a different CPW.
//
// A route whose CPW (trace width and gap) differs from that of a pin it ends at gets a taper between them. The taper is
// snapped onto the pin, with the pin's size at one end and the route's at the other, and the route runs from the
// taper's far end instead.
//
// The app ships no taper. A taper is a component of the user's that says QUDES_TAPER = True, made in the Component
// builder or written by hand (see custom_components/README.md). Its library entry's `taper` says which of its options
// hold the trace width and gap at each end and the length, and which pins are its start (on the pin) and its end (the
// route's).
import { chipOfInstance } from './stackDoc.js'
import { newInstanceId, nextConnectionId, removeInstance } from './layoutDoc.js'

// The design's cpw_width and cpw_gap (um).
export const CPW_DEFAULT = { width: 10, gap: 6 }
// The options a taper's library entry maps to its own option names.
export const TAPER_ROLES = ['trace_width_start', 'trace_gap_start', 'trace_width_end', 'trace_gap_end', 'length']

/**
 * The usable taper classes of a library.
 *
 * @param {object[]} entries The library entries.
 * @returns {Object<string, {options: object, pins: {start: string, end: string}}>} By class name, the option for each
 *   role and the start and end pins.
 */
export function taperSpecsOf(entries) {
  const specs = {}
  for (const entry of entries ?? []) if (entry.taper?.options && entry.taper?.pins) specs[entry.name] = entry.taper
  return specs
}

/**
 * The library entries that say they are tapers but cannot be used.
 *
 * @param {object[]} entries The library entries.
 * @returns {{name: string, problem: string}[]}
 */
export function taperProblemsOf(entries) {
  return (entries ?? []).filter((e) => e.taper?.problem).map((e) => ({ name: e.name, problem: e.taper.problem }))
}

// The taper spec of a component class; null when it is not a taper.
const specOf = (specs, component) => specs?.[component] ?? null

/**
 * A length such as '8um', '8 µm' or 8, in um.
 *
 * @param {string|number} text The length.
 * @returns {number|null} The length (um), or null when unreadable.
 */
export function umOf(text) {
  const match = /^\s*(-?\d*\.?\d+)\s*(um|µm)?\s*$/i.exec(String(text ?? ''))
  return match ? Number(match[1]) : null
}

// mm to um, rounded to 1e-4 um.
const um = (mm) => Math.round(mm * 1e7) / 1e4

/** A route's CPW { width, gap } in um: what it is set to, else the design's. */
export function routeCpw(conn) {
  return { width: umOf(conn.params?.trace_width) ?? CPW_DEFAULT.width, gap: umOf(conn.params?.trace_gap) ?? CPW_DEFAULT.gap }
}

/**
 * A built pin's CPW.
 *
 * @param {{width: number, gap?: number}} pin The pin, with its width and gap in mm.
 * @param {number} fallbackGap The gap (um) to use when the pin has none, normally the route's.
 * @returns {{width: number, gap: number}|null} The CPW (um), or null when the pin has no width.
 */
export function pinCpw(pin, fallbackGap) {
  if (!(pin?.width > 0)) return null
  return { width: um(pin.width), gap: pin.gap > 0 ? um(pin.gap) : fallbackGap }
}

const same = (p, q) => Math.abs(p.width - q.width) < 1e-6 && Math.abs(p.gap - q.gap) < 1e-6

/**
 * The ends of a route whose pin's CPW differs from the route's.
 *
 * @param {object} conn The route.
 * @param {{a: object, b: object}} pins The built pins at each end.
 * @returns {string[]} A subset of ['a', 'b'].
 */
export function mismatchedEnds(conn, pins) {
  const routeSize = routeCpw(conn)
  return ['a', 'b'].filter((end) => {
    const pinSize = pinCpw(pins[end], routeSize.gap)
    return pinSize && !same(pinSize, routeSize)
  })
}

/**
 * Adds a taper at each end of a route whose pin's CPW differs from the route's.
 *
 * Each taper's start pin is snapped onto the pin, and the route starts or ends at its end pin.
 *
 * @param {object} doc The layout document.
 * @param {string} connId The route.
 * @param {{a: object, b: object}} pins The built pins at each end.
 * @param {number} lengthUm The taper length (um).
 * @param {{name: string, options: object, pins: object}} taper A taper class of the library.
 * @returns {{doc: object, tapers: string[]}} The new document and the new tapers' ids.
 */
export function smoothConnect(doc, connId, pins, lengthUm, taper) {
  let next = doc
  const tapers = []
  const conn = doc.connections.find((c) => c.id === connId)
  if (!conn || !taper?.name || !taper.options || !taper.pins) return { doc, tapers }
  const routeSize = routeCpw(conn)
  const option = taper.options
  let route = conn
  for (const end of mismatchedEnds(conn, pins)) {
    const pinSize = pinCpw(pins[end], routeSize.gap)
    const id = newInstanceId(next, taper.name)
    const owner = next.instances.find((i) => i.id === conn[end].instance)
    const chip = owner && next.stack ? chipOfInstance(next, owner) : null
    const instance = {
      id,
      component: taper.name,
      x: 0,
      y: 0,
      rotation: 0,
      mirror: false,
      ...(chip ? { chip } : {}),
      params: {
        [option.length]: `${lengthUm}um`,
        [option.trace_width_start]: `${pinSize.width}um`,
        [option.trace_gap_start]: `${pinSize.gap}um`,
        [option.trace_width_end]: `${routeSize.width}um`,
        [option.trace_gap_end]: `${routeSize.gap}um`,
      },
    }
    const snap = { id: nextConnectionId(next), a: conn[end], b: { instance: id, port: taper.pins.start }, kind: 'snap', params: {} }
    route = { ...route, [end]: { instance: id, port: taper.pins.end } }
    next = { ...next, instances: [...next.instances, instance], connections: [...next.connections, snap] }
    tapers.push(id)
  }
  next = { ...next, connections: next.connections.map((c) => (c.id === connId ? route : c)) }
  return { doc: next, tapers }
}

/**
 * The ends of a route that run from a taper Smooth connect put there.
 *
 * @param {object} doc The layout document.
 * @param {object} conn The route.
 * @param {object} specs The library's taper classes (taperSpecsOf).
 * @returns {Object<string, {taper: string, pin: object}>} For each such end, the taper's id and the pin its start pin
 *   is snapped onto. The route itself ends at the taper's end pin.
 */
export function taperedEnds(doc, conn, specs) {
  const ends = {}
  for (const end of ['a', 'b']) {
    const at = conn[end]
    const taper = doc.instances.find((i) => i.id === at?.instance)
    const spec = taper && specOf(specs, taper.component)
    if (!spec || at.port !== spec.pins.end) continue
    const start = spec.pins.start
    const snap = doc.connections.find((c) => c.kind === 'snap' && [c.a, c.b].some((s) => s.instance === taper.id && s.port === start))
    if (!snap) continue
    ends[end] = { taper: taper.id, pin: snap.a.instance === taper.id ? snap.b : snap.a }
  }
  return ends
}

/**
 * Undoes Smooth connect: removes the tapers at the ends of a route and puts the route on their pins again.
 *
 * @param {object} doc The layout document.
 * @param {string} connId The route.
 * @param {object} specs The library's taper classes (taperSpecsOf).
 * @returns {{doc: object, tapers: string[]}} The new document and the removed tapers' ids.
 */
export function unsmoothConnect(doc, connId, specs) {
  const conn = doc.connections.find((c) => c.id === connId)
  if (!conn) return { doc, tapers: [] }
  const ends = taperedEnds(doc, conn, specs)
  let route = conn
  for (const [end, { pin }] of Object.entries(ends)) route = { ...route, [end]: pin }
  let next = { ...doc, connections: doc.connections.map((c) => (c.id === connId ? route : c)) }
  const tapers = Object.values(ends).map((e) => e.taper)
  for (const id of tapers) next = removeInstance(next, id)
  return { doc: next, tapers }
}

/**
 * The document without a component.
 *
 * A taper goes without taking its route along: a route that runs from one of its pins is joined to what its other pin
 * is snapped onto, so the route is on the pin again as before Smooth connect. Anything else goes by removeInstance.
 *
 * @param {object} doc The layout document.
 * @param {string} id The component.
 * @param {object} specs The library's taper classes (taperSpecsOf).
 * @returns {object} The new document.
 */
export function removePart(doc, id, specs) {
  const spec = specOf(specs, doc.instances.find((i) => i.id === id)?.component)
  if (!spec) return removeInstance(doc, id)
  const { start, end: stop } = spec.pins
  const isTaperPin = (end, port) => end.instance === id && end.port === port
  // The pin that the taper's `port` is snapped onto, or null.
  const snappedTo = (port) => {
    const snap = doc.connections.find((c) => c.kind === 'snap' && (isTaperPin(c.a, port) || isTaperPin(c.b, port)))
    if (!snap) return null
    return isTaperPin(snap.a, port) ? snap.b : snap.a
  }
  const connections = doc.connections.map((c) => {
    if (c.kind === 'snap') return c
    let joined = c
    for (const end of ['a', 'b']) {
      if (c[end].instance !== id) continue
      let otherPort = null
      if (c[end].port === start) otherPort = stop
      else if (c[end].port === stop) otherPort = start
      const pin = otherPort && snappedTo(otherPort)
      if (pin && pin.instance !== id) joined = { ...joined, [end]: pin }
    }
    return joined
  })
  return removeInstance({ ...doc, connections }, id)
}
