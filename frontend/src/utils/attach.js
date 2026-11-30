// Vector arithmetic for lining up and attaching shapes.
//
// Used by the Design tab's Align edges tool, a junction's metal gap and the ruler's gap. All vectors are plain
// [x, y] arrays in mm. An edge is { point, normal, edge? } as the canvas picks it: a point on the edge, the unit
// normal pointing out of its shape and, on a component, its edge spec. The spec's `along` is the distance (mm) from
// the middle of the stretch, measured along the edge's direction.

// Cross products below this magnitude count as parallel normals.
const PARALLEL_TOLERANCE = 1e-4

// A junction gap cannot be held by a snap whose direction is this close to perpendicular (|cos| below it).
const MIN_JUNCTION_ALIGNMENT = 0.3

// A ruler gap cannot be set by a snap whose direction is this close to perpendicular (|cos| below it).
const MIN_RULER_ALIGNMENT = 0.2

const dot = (a, b) => a[0] * b[0] + a[1] * b[1]

const unitVectorAt = (angleDeg) => [Math.cos((angleDeg * Math.PI) / 180), Math.sin((angleDeg * Math.PI) / 180)]

/** Whether two edge normals are parallel, facing the same way or opposite ways. */
export const parallel = (n1, n2) => Math.abs(n1[0] * n2[1] - n1[1] * n2[0]) < PARALLEL_TOLERANCE

/**
 * The shift that puts the first edge's line on the second's.
 *
 * @param {object} first The edge to move.
 * @param {object} second The edge to line up with.
 * @param {number} [gap=0] Distance (mm) to leave off the second edge, along its normal.
 * @returns {number[]} The shift [dx, dy] in mm.
 */
export function alignShift(first, second, gap = 0) {
  const normal = second.normal
  const distance = dot([second.point[0] - first.point[0], second.point[1] - first.point[1]], normal) + gap
  return [normal[0] * distance, normal[1] * distance]
}

/**
 * An edge spec's +along direction in the design.
 *
 * It is the normal turned +90 degrees in the component's frame, or the other way round for a mirrored component.
 *
 * @param {number[]} normal The edge's outward unit normal.
 * @param {boolean} [mirror=false] Whether the component is mirrored.
 * @returns {number[]} The unit direction.
 */
export const edgeDirection = (normal, mirror = false) => (mirror ? [normal[1], -normal[0]] : [-normal[1], normal[0]])

/**
 * The `along` that attaches the first edge's component to the second edge without sliding it along that edge.
 *
 * The first edge is held by its middle, at the point of the second edge it is at now.
 *
 * @param {object} first The edge of the component being attached.
 * @param {object} second The edge it attaches to.
 * @param {object} [mirrors]
 * @param {boolean} [mirrors.mirror1=false] Whether the first component is mirrored.
 * @param {boolean} [mirrors.mirror2=false] Whether the second component is mirrored.
 * @returns {number} The second edge spec's `along` (mm).
 */
export function heldAlong(first, second, { mirror1 = false, mirror2 = false } = {}) {
  const [direction1, direction2] = [edgeDirection(first.normal, mirror1), edgeDirection(second.normal, mirror2)]
  const along1 = first.edge?.along ?? 0
  const along2 = second.edge?.along ?? 0
  const middle1 = [first.point[0] - direction1[0] * along1, first.point[1] - direction1[1] * along1]
  const middle2 = [second.point[0] - direction2[0] * along2, second.point[1] - direction2[1] * along2]
  return dot([middle1[0] - middle2[0], middle1[1] - middle2[1]], direction2)
}

/**
 * How a junction's ground side moves when its metal gap changes.
 *
 * @param {number[]} pa The island-side pin [x, y] (mm).
 * @param {number[]} pb The ground-side pin [x, y] (mm).
 * @param {number} fromUm The old gap (um).
 * @param {number} toUm The new gap (um).
 * @param {{angle: number, gap: number}|null} [hold=null] The snap holding the ground side, as the build reports it.
 * @returns {{shift: number[]} | {gap: number} | {error: string}} For a free junction, the shift [dx, dy] (mm). For a
 *   held one, the snap's new gap (mm), or an error when the snap holds it across the junction.
 */
export function junctionGapChange(pa, pb, fromUm, toUm, hold = null) {
  const length = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) || 1
  const direction = [(pb[0] - pa[0]) / length, (pb[1] - pa[1]) / length]
  const delta = (toUm - fromUm) / 1000
  if (!hold) return { shift: [direction[0] * delta, direction[1] * delta] }
  const snapDirection = unitVectorAt(hold.angle)
  const alignment = dot(direction, snapDirection)
  if (Math.abs(alignment) < MIN_JUNCTION_ALIGNMENT) return { error: 'held across the junction' }
  return { gap: (hold.gap ?? 0) + delta / alignment }
}

/**
 * The snap gap that makes the ruler between two points read `target`.
 *
 * End `a` stays put. End `b` belongs to the component held by the snap.
 *
 * @param {number[]} a The fixed end [x, y] (mm).
 * @param {number[]} b The moving end [x, y] (mm).
 * @param {number} target The wanted distance (mm).
 * @param {{angle: number, gap: number}} hold The snap holding the component at `b`.
 * @returns {{gap: number} | {error: string}} The snap's new gap (mm), or an error when the gap does not change the
 *   distance.
 */
export function rulerGap(a, b, target, hold) {
  const distance = Math.hypot(b[0] - a[0], b[1] - a[1])
  if (distance < 1e-12) return { error: 'the two ends are on one point' }
  // Moving b by s along this unit vector lengthens the ruler by s.
  const rulerDirection = [(b[0] - a[0]) / distance, (b[1] - a[1]) / distance]
  const snapDirection = unitVectorAt(hold.angle)
  const alignment = dot(snapDirection, rulerDirection)
  if (Math.abs(alignment) < MIN_RULER_ALIGNMENT) return { error: 'the gap moves it across the ruler' }
  return { gap: (hold.gap ?? 0) + (target - distance) / alignment }
}
