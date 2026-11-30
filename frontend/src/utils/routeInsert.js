// Putting a component into the middle of a route.
//
// The component is snapped onto the route, with its two through-pins on the route's line and turned to run along it.
// The route is divided in two: the first part ends at one of the component's pins, the second starts at the other.
// Everything here is plain arithmetic on points (mm) and on the design document.

import { connectionOf, nextConnectionId } from './layoutDoc.js'
import { nearestOnPiece } from './routeEdit.js'
import { round4 } from './round.js'

// Two pins whose directions differ from opposite by less than this (degrees) face opposite ways.
const OPPOSITE_TOL_DEG = 1

const rad = (d) => (d * Math.PI) / 180
const deg = (r) => (r * 180) / Math.PI
const norm360 = (d) => ((d % 360) + 360) % 360

/**
 * The point of a polyline nearest to p.
 *
 * @param {number[][]} chain The polyline (mm).
 * @param {number[]} p The point (mm).
 * @returns {{point: number[], piece: number, dist: number}|null} The point, the piece it lies on (piece i is between
 *   chain[i] and chain[i + 1]) and the distance. On a tie the earlier piece wins.
 */
export function nearestOnChain(chain, p) {
  let best = null
  for (let i = 0; i < chain.length - 1; i++) {
    const point = nearestOnPiece(chain[i], chain[i + 1], p)
    const dist = Math.hypot(p[0] - point[0], p[1] - point[1])
    if (!best || dist < best.dist) best = { point, piece: i, dist }
  }
  return best
}

/**
 * The two pins a component is put into a route by.
 *
 * @param {{name: string, angle: number}[]} ports The component's pins.
 * @returns {string[]|null} The first pair that faces opposite ways (a line tee's through pins), else the first two
 *   pins. Null with fewer than two pins.
 */
export function throughPins(ports) {
  if (!ports || ports.length < 2) return null
  for (let i = 0; i < ports.length; i++) {
    for (let j = i + 1; j < ports.length; j++) {
      const apart = (((ports[i].angle - ports[j].angle) % 360) + 360) % 360
      if (Math.abs(apart - 180) < OPPOSITE_TOL_DEG) return [ports[i].name, ports[j].name]
    }
  }
  return [ports[0].name, ports[1].name]
}

const rotate = (v, degrees) => [
  v[0] * Math.cos(rad(degrees)) - v[1] * Math.sin(rad(degrees)),
  v[0] * Math.sin(rad(degrees)) + v[1] * Math.cos(rad(degrees)),
]

/**
 * Where a component goes so that its pins run along the route with their middle at a given point.
 *
 * A tool that places at multiples of 90 degrees (`snap90`) turns the component to the nearest right angle, so the
 * pins may then be off the route's line.
 *
 * @param {object} placement
 * @param {{x: number, y: number, rotation: number}} placement.pose Where the component is now.
 * @param {{name: string, x: number, y: number}[]} placement.ports Its pins at that pose (mm).
 * @param {string} placement.pinIn The pin the route comes in at.
 * @param {string} placement.pinOut The pin the route goes out at.
 * @param {number[]} placement.at Where the pins' middle goes (mm).
 * @param {number[]} placement.dir The route's unit direction there.
 * @param {boolean} [placement.snap90=false] Turn only by multiples of 90 degrees.
 * @returns {{x: number, y: number, rotation: number, off: number}} The new pose, and how far (mm) the pins end up
 *   from the route's line.
 */
export function placeOnRoute({ pose, ports, pinIn, pinOut, at, dir, snap90 = false }) {
  const [pinA, pinB] = [pinIn, pinOut].map((name) => {
    const port = ports.find((q) => q.name === name)
    return [port.x, port.y]
  })
  const pinAxis = deg(Math.atan2(pinB[1] - pinA[1], pinB[0] - pinA[0]))
  let turn = deg(Math.atan2(dir[1], dir[0])) - pinAxis
  if (snap90) turn = Math.round(turn / 90) * 90
  const origin = [pose.x, pose.y]
  const middle = [(pinA[0] + pinB[0]) / 2 - origin[0], (pinA[1] + pinB[1]) / 2 - origin[1]]
  const turned = rotate(middle, turn)
  const x = at[0] - turned[0]
  const y = at[1] - turned[1]
  // How far each pin ends up from the route's line through `at`.
  const off = Math.max(
    ...[pinA, pinB].map((p) => {
      const r = rotate([p[0] - origin[0], p[1] - origin[1]], turn)
      const px = x + r[0] - at[0]
      const py = y + r[1] - at[1]
      return Math.abs(px * dir[1] - py * dir[0])
    }),
  )
  return { x: round4(x), y: round4(y), rotation: norm360(Math.round((pose.rotation + turn) * 1e3) / 1e3), off }
}

// `obj` with `key` set to `value` when `isSet`, else `obj` itself.
const withIf = (obj, key, value, isSet) => (isSet ? { ...obj, [key]: value } : obj)

/**
 * Divides a route in two at a component.
 *
 * The route now ends at the component's pin `pinIn`, and a new route from its pin `pinOut` carries on to where the
 * old one ended. A path route's waypoints are shared out: those before the piece the component sits on stay with the
 * first route. Its start lead stays with the first route and its end lead goes to the second.
 *
 * @param {object} doc The layout document.
 * @param {string} connId The route.
 * @param {string} instance The component.
 * @param {string} pinIn The component's pin the first route ends at.
 * @param {string} pinOut The component's pin the second route starts at.
 * @param {number} [piece=0] The piece of the route's guide the component sits on.
 * @returns {{doc: object, id?: string, error?: string}} The new document and the new route's id, or an error.
 */
export function splitRoute(doc, connId, instance, pinIn, pinOut, piece = 0) {
  const conn = doc.connections.find((c) => c.id === connId)
  if (!conn || conn.kind !== 'route') return { doc, error: 'Pick a route to put the component into.' }
  if (!doc.instances.some((i) => i.id === instance)) return { doc, error: 'Pick a component to put into the route.' }
  if (instance === conn.a.instance || instance === conn.b.instance) return { doc, error: 'The component is already an end of this route.' }
  if (!pinIn || !pinOut || pinIn === pinOut) return { doc, error: 'Pick two different pins of the component.' }
  for (const pin of [pinIn, pinOut]) {
    const used = connectionOf(doc, instance, pin)
    if (used) return { doc, error: `${instance}.${pin} is already connected (${used.id}).` }
  }

  const { anchors = [], start_lead: startLead, end_lead: endLead, ...shared } = conn.params ?? {}
  const cut = Math.max(0, Math.min(piece, anchors.length))
  const firstAnchors = withIf({ ...shared }, 'anchors', anchors.slice(0, cut), cut > 0)
  const first = {
    ...conn,
    b: { instance, port: pinIn },
    params: withIf(firstAnchors, 'start_lead', startLead, Boolean(startLead)),
  }
  const id = nextConnectionId(doc)
  const secondAnchors = withIf({ ...shared }, 'anchors', anchors.slice(cut), anchors.length - cut > 0)
  const second = {
    id,
    kind: 'route',
    a: { instance, port: pinOut },
    b: { ...conn.b },
    params: withIf(secondAnchors, 'end_lead', endLead, Boolean(endLead)),
  }
  const index = doc.connections.indexOf(conn)
  const connections = [...doc.connections]
  connections.splice(index, 1, first, second)
  return { doc: { ...doc, connections }, id }
}

/**
 * The two route pieces a component sits in after `splitRoute`.
 *
 * @param {object} doc The layout document.
 * @param {string} instance The component.
 * @returns {{into: object, out: object}|null} The route ending at one of its pins and the route starting at another,
 *   or null.
 */
export function routePiecesOf(doc, instance) {
  const into = doc.connections.find((c) => c.kind === 'route' && c.b.instance === instance)
  const out = doc.connections.find((c) => c.kind === 'route' && c.a.instance === instance && c !== into)
  return into && out ? { into, out } : null
}

/**
 * Slides a component along the route it sits in.
 *
 * The route's path stays as it is. The component goes to the point of that path nearest to `here`, turned to run
 * along it (`placeOnRoute`), and the waypoints are shared out again between the two pieces.
 *
 * @param {object} slide
 * @param {number[][]} slide.chainIn The first piece's points, both ends included (mm).
 * @param {number[][]} slide.chainOut The second piece's points, both ends included (mm).
 * @param {number[]} slide.here The pointer (mm).
 * @param {object} slide.pose The component's current pose.
 * @param {object[]} slide.ports Its pins at that pose.
 * @param {string} slide.pinIn The pin the first piece ends at.
 * @param {string} slide.pinOut The pin the second piece starts at.
 * @param {boolean} [slide.snap90=false] Turn only by multiples of 90 degrees.
 * @returns {object|null} The `placeOnRoute` result plus `anchorsIn` and `anchorsOut`, the waypoints of each piece
 *   without their ends. Null without a path to slide along.
 */
export function slideAlongRoute({ chainIn, chainOut, here, pose, ports, pinIn, pinOut, snap90 = false }) {
  if (!chainIn?.length || !chainOut?.length) return null
  // The route as one path. The component's own stretch between the pieces is part of it.
  const path = [...chainIn, ...chainOut]
  // The waypoints (not the ends of a piece), with their index in the path.
  const waypoints = [
    ...chainIn.slice(1, -1).map((p, k) => ({ p, at: k + 1 })),
    ...chainOut.slice(1, -1).map((p, k) => ({ p, at: chainIn.length + k + 1 })),
  ]
  const near = nearestOnChain(path, here)
  if (!near) return null
  const [a, b] = [path[near.piece], path[near.piece + 1]]
  const length = Math.hypot(b[0] - a[0], b[1] - a[1])
  if (length < 1e-12) return null
  const direction = [(b[0] - a[0]) / length, (b[1] - a[1]) / length]
  const placed = placeOnRoute({ pose, ports, pinIn, pinOut, at: near.point, dir: direction, snap90 })
  return {
    ...placed,
    anchorsIn: waypoints.filter((w) => w.at <= near.piece).map((w) => w.p),
    anchorsOut: waypoints.filter((w) => w.at > near.piece).map((w) => w.p),
  }
}
