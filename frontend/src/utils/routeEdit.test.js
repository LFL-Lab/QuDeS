import { describe, expect, it } from 'vitest'
import { alignPieces, joinPieces, squarePiece, keepLength, projectOnPiece, angleOf, lengthOf, setAngle, setLength, pieceTarget, targetCount, pieceLengths, snapWaypoint, autoPath, dropRepeats, routeThroughLocked, moveLead, dragWaypoint, filletOf, leadMm, leadText, leadTip, makePoint, setFillet, isLocked, nearestPiece, pieceLocked, setAllLocked, setLocked, anchorsOf, chainOf, constrain, insertAt, midpoints, moveAt, pieceAxis, pushPiece, removeAt, roundPoint } from './routeEdit.js'

const A = [0, 0]
const B = [4, 0]

describe('the guide of a route', () => {
  it('is pin A, the waypoints in order, pin B', () => {
    expect(chainOf(A, [], B)).toEqual([A, B])
    expect(chainOf(A, [[1, 1], [3, 1]], B)).toEqual([A, [1, 1], [3, 1], B])
  })

  it('has a break handle in the middle of every straight piece', () => {
    expect(midpoints(chainOf(A, [], B))).toEqual([[2, 0]])
    expect(midpoints(chainOf(A, [[1, 2]], B))).toEqual([[0.5, 1], [2.5, 1]])
  })
})

describe('editing the waypoints', () => {
  const pts = [[1, 1], [3, 1]]

  it('breaks a piece by inserting a point at its position in the order', () => {
    expect(insertAt(pts, 0, [0.5, 2])).toEqual([[0.5, 2], [1, 1], [3, 1]])
    expect(insertAt(pts, 1, [2, 2])).toEqual([[1, 1], [2, 2], [3, 1]])
    expect(insertAt(pts, 2, [4, 2])).toEqual([[1, 1], [3, 1], [4, 2]])
    expect(insertAt([], 0, [2, 0])).toEqual([[2, 0]])
  })

  it('moves one point and leaves the others', () => {
    expect(moveAt(pts, 1, [3, 2])).toEqual([[1, 1], [3, 2]])
  })

  it('removes one point', () => {
    expect(removeAt(pts, 0)).toEqual([[3, 1]])
    expect(removeAt([[1, 1]], 0)).toEqual([])
  })

  it('never changes the list it is given', () => {
    const before = JSON.stringify(pts)
    insertAt(pts, 0, [9, 9])
    moveAt(pts, 0, [9, 9])
    removeAt(pts, 0)
    expect(JSON.stringify(pts)).toBe(before)
  })

  it('rounds coordinates to 0.1 micrometer', () => {
    expect(roundPoint([1.23456789, -0.00004999])).toEqual([1.2346, -0])
    expect(insertAt([], 0, [0.12345678, 1])[0]).toEqual([0.1235, 1])
  })
})

describe('Shift', () => {
  it('keeps a point on the horizontal or vertical line through the previous one, whichever is nearer', () => {
    expect(constrain([1, 1], [5, 1.5])).toEqual([5, 1])
    expect(constrain([1, 1], [1.5, 5])).toEqual([1, 5])
  })
})

describe('anchorsOf', () => {
  it('reads the stored waypoints, nothing for a straight route', () => {
    expect(anchorsOf({ params: { anchors: [[1, 1], [2, 2]] } })).toEqual([[1, 1], [2, 2]])
    expect(anchorsOf({ params: {} })).toEqual([])
    expect(anchorsOf(undefined)).toEqual([])
  })

  it('ignores anything that is not a point', () => {
    expect(anchorsOf({ params: { anchors: [[1, 1], 'x', [2], [NaN, 1]] } })).toEqual([[1, 1]])
    expect(anchorsOf({ params: { anchors: 'nope' } })).toEqual([])
  })
})

describe('pieceAxis', () => {
  it('tells vertical, horizontal and slanted pieces apart', () => {
    expect(pieceAxis([0, 0], [0, 5])).toBe('v')
    expect(pieceAxis([0, 0], [5, 0])).toBe('h')
    expect(pieceAxis([0, 0], [5, 1])).toBeNull()
    expect(pieceAxis([1, 1], [1, 1])).toBeNull()
  })

  it('allows a tenth of a micrometer of slop', () => {
    expect(pieceAxis([0, 0], [0.00005, 5])).toBe('v')
    expect(pieceAxis([0, 0], [0.01, 5])).toBeNull()
  })
})

describe('pushing a straight piece sideways', () => {
  // two pins one above the other, 4 mm apart, and a straight route between them
  const top = [0, 4]
  const bottom = [0, 0]

  it('turns a straight vertical route into the U that runs out, along and back', () => {
    expect(pushPiece(top, [], bottom, 0, [1.5, 2])).toEqual([[1.5, 4], [1.5, 0]])
  })

  it('moves a piece that already has waypoints at both ends, without adding points', () => {
    const pts = [[1.5, 4], [1.5, 0]]
    expect(pushPiece(top, pts, bottom, 1, [2.5, 2])).toEqual([[2.5, 4], [2.5, 0]]) // the middle piece, further right
  })

  it('keeps the other pieces: pushing the first piece of a longer route', () => {
    const pts = [[0, 2], [3, 2]]
    expect(pushPiece(top, pts, bottom, 0, [1, 3])).toEqual([[1, 4], [1, 2], [3, 2]]) // pieces: pin -> (0,2) is vertical
  })

  it('a horizontal piece is pushed up or down', () => {
    expect(pushPiece([0, 0], [], [4, 0], 0, [2, 1.5])).toEqual([[0, 1.5], [4, 1.5]])
  })

  it('does not apply to a slanted piece', () => {
    expect(pushPiece([0, 0], [], [4, 1], 0, [2, 2])).toBeNull()
  })

  it('never changes the list it is given', () => {
    const pts = [[1.5, 4], [1.5, 0]]
    const before = JSON.stringify(pts)
    pushPiece(top, pts, bottom, 1, [9, 2])
    expect(JSON.stringify(pts)).toBe(before)
  })
})

describe('locking waypoints', () => {
  const pts = [[1, 1], [3, 1, 1], [3, 3]]

  it('a locked waypoint carries a third number', () => {
    expect(isLocked([3, 1, 1])).toBe(true)
    expect(isLocked([1, 1])).toBe(false)
    expect(setLocked(pts, 0, true)[0]).toEqual([1, 1, 1])
    expect(setLocked(pts, 1, false)[1]).toEqual([3, 1])
  })

  it('locks and unlocks all of them', () => {
    expect(setAllLocked(pts, true).every(isLocked)).toBe(true)
    expect(setAllLocked(pts, false).some(isLocked)).toBe(false)
  })

  it('a piece is locked when a waypoint at either end is; pins never are', () => {
    expect(pieceLocked(pts, 0)).toBe(false) // pin A -> (1, 1)
    expect(pieceLocked(pts, 1)).toBe(true) // (1, 1) -> (3, 1)
    expect(pieceLocked(pts, 2)).toBe(true) // (3, 1) -> (3, 3)
    expect(pieceLocked(pts, 3)).toBe(false) // (3, 3) -> pin B
  })

  it('a locked waypoint keeps its lock when it is read, rounded and moved', () => {
    expect(anchorsOf({ params: { anchors: [[1, 1, 1], [2, 2, 0], [3, 3]] } })).toEqual([[1, 1, 1], [2, 2], [3, 3]])
    expect(roundPoint([1.23456, 2, 1])).toEqual([1.2346, 2, 1])
    expect(moveAt([[1, 1, 1]], 0, [5, 5])).toEqual([[5, 5, 1]])
  })

  it('pushing a piece keeps the locks of the waypoints it moves', () => {
    expect(pushPiece([0, 4], [[1.5, 4, 1], [1.5, 0]], [0, 0], 1, [2.5, 2])).toEqual([[2.5, 4, 1], [2.5, 0]])
  })
})

describe('nearestPiece', () => {
  const chain = [[0, 0], [0, 4], [3, 4]]

  it('finds the piece a point lies on, within a tolerance', () => {
    expect(nearestPiece(chain, [0.01, 2], 0.03)).toBe(0)
    expect(nearestPiece(chain, [2, 3.99], 0.03)).toBe(1)
  })

  it('is null when the point is not near the path', () => {
    expect(nearestPiece(chain, [1, 1], 0.03)).toBeNull()
  })
})

// A U route: pin A at the top, pin B at the bottom, the route out to the right and back, with a waypoint in the middle
// of the vertical run:  tipA -> W1 -> W2 -> W3 -> tipB
describe('the U with a middle waypoint', () => {
  const tipA = [0, 4]
  const tipB = [0, 0]
  const U = [[1.5, 4], [1.5, 2], [1.5, 0]]

  it('pushing the top vertical piece right keeps the bottom one where it is and adds a section across', () => {
    // the piece between W1 and W2 is piece 1
    expect(pushPiece(tipA, U, tipB, 1, [2.5, 3])).toEqual([[2.5, 4], [2.5, 2], [1.5, 2], [1.5, 0]])
  })

  it('pushing the bottom vertical piece does the same at the other end', () => {
    expect(pushPiece(tipA, U, tipB, 2, [2.5, 1])).toEqual([[1.5, 4], [1.5, 2], [2.5, 2], [2.5, 0]])
  })

  it('pushing the top piece again moves the points it already added, with no more points', () => {
    const pushed = [[2.5, 4], [2.5, 2], [1.5, 2], [1.5, 0]]
    expect(pushPiece(tipA, pushed, tipB, 1, [3.5, 3])).toEqual([[3.5, 4], [3.5, 2], [1.5, 2], [1.5, 0]])
  })

  it('pushing a piece at a lead tip adds a point straight out of the tip', () => {
    expect(pushPiece([0, 4], [], [0, 0], 0, [1, 2])).toEqual([[1, 4], [1, 0]])
  })
})

describe('dragging a waypoint keeps the right angles', () => {
  const tipA = [0, 4]
  const tipB = [0, 0]
  const U = [[1.5, 4], [1.5, 2], [1.5, 0]]

  it('the middle waypoint of a straight run only slides up and down', () => {
    expect(dragWaypoint(tipA, U, tipB, 1, [3, 3])).toEqual([[1.5, 4], [1.5, 3], [1.5, 0]])
    expect(dragWaypoint(tipA, U, tipB, 1, [3, 1])).toEqual([[1.5, 4], [1.5, 1], [1.5, 0]])
  })

  it('a corner next to a lead tip moves along the piece that leaves the tip, and its neighbor gets a jog instead of turning diagonal', () => {
    // W1 dragged right: the piece tip -> W1 stays horizontal (so y stays 4); the piece W1 -> W2 stays vertical, so a point
    // is added at W2's height and W2 itself, whose own piece continues down, stays
    expect(dragWaypoint(tipA, U, tipB, 0, [2.5, 3.9])).toEqual([[2.5, 4], [2.5, 2], [1.5, 2], [1.5, 0]])
  })

  it('a corner whose neighbor turns at a right angle takes that neighbor along', () => {
    // tip(0,4) -> (1,4) -> (1,1) -> (3,1) -> tip(3, 0): dragging the corner (1,1) to (2,2) takes the vertical piece to x = 2
    // (its upper end follows) and the horizontal piece up to y = 2 (its right end follows)
    const pts = [[1, 4], [1, 1], [3, 1]]
    expect(dragWaypoint([0, 4], pts, [3, 0], 1, [2, 2])).toEqual([[2, 4], [2, 2], [3, 2]])
  })

  it('a corner that cannot move on either axis stays put', () => {
    expect(dragWaypoint([0, 4], [[1, 4]], [1, 0], 0, [5, 5])).toEqual([[1, 4]]) // between two lead tips: nothing can follow
  })

  it('with free set the waypoint goes where the cursor is, so pieces turn diagonal', () => {
    expect(dragWaypoint(tipA, U, tipB, 1, [3, 3], { free: true })).toEqual([[1.5, 4], [3, 3], [1.5, 0]])
  })

  it('a waypoint between slanted pieces is moved freely', () => {
    expect(dragWaypoint([0, 0], [[2, 1]], [4, 3], 0, [2, 2])).toEqual([[2, 2]])
  })

  it('a locked neighbor is not taken along', () => {
    const pts = [[1, 4], [1, 1, 1], [3, 1]]
    expect(dragWaypoint([0, 4], pts, [3, 0], 0, [2, 4])).toEqual([[1, 4], [1, 1, 1], [3, 1]]) // x pinned to the locked point's
  })

  it('never changes the list it is given', () => {
    const before = JSON.stringify(U)
    dragWaypoint(tipA, U, tipB, 0, [2.5, 3.9])
    expect(JSON.stringify(U)).toBe(before)
  })
})

describe('the fillet of a corner', () => {
  it('a waypoint can carry its own radius in micrometers, and keeps it when moved or locked', () => {
    expect(makePoint(1, 2, false, 250)).toEqual([1, 2, 0, 250])
    expect(makePoint(1, 2, true, 250)).toEqual([1, 2, 1, 250])
    expect(makePoint(1, 2, true)).toEqual([1, 2, 1])
    expect(makePoint(1, 2)).toEqual([1, 2])
    expect(filletOf([1, 2, 0, 250])).toBe(250)
    expect(filletOf([1, 2, 1])).toBeNull()
    expect(moveAt([[1, 2, 1, 250]], 0, [5, 6])).toEqual([[5, 6, 1, 250]])
    expect(setLocked([[1, 2, 0, 250]], 0, true)).toEqual([[1, 2, 1, 250]])
    expect(setAllLocked([[1, 2, 0, 250], [3, 4]], true)).toEqual([[1, 2, 1, 250], [3, 4, 1]])
  })

  it('setFillet sets and clears it', () => {
    expect(setFillet([[1, 2], [3, 4, 1]], 1, 120)).toEqual([[1, 2], [3, 4, 1, 120]])
    expect(setFillet([[1, 2, 0, 120]], 0, null)).toEqual([[1, 2]])
    expect(setFillet([[1, 2, 1, 120]], 0, null)).toEqual([[1, 2, 1]])
  })

  it('is read back from the stored waypoints, ignoring a bad one', () => {
    expect(anchorsOf({ params: { anchors: [[1, 1, 0, 100], [2, 2, 1, -5], [3, 3, 0, 'x']] } })).toEqual([[1, 1, 0, 100], [2, 2, 1], [3, 3]])
  })
})

describe('leads', () => {
  it('reads a typed lead in millimeters: micrometers by default', () => {
    expect(leadMm('40um')).toBeCloseTo(0.04)
    expect(leadMm('0.04mm')).toBeCloseTo(0.04)
    expect(leadMm('40')).toBeCloseTo(0.04)
    expect(leadMm('0um')).toBe(0)
    expect(leadMm('')).toBe(0)
    expect(leadMm('abc')).toBe(0)
    expect(leadMm(undefined)).toBe(0)
  })

  it('writes a lead as whole micrometers, never negative', () => {
    expect(leadText(0.0404)).toBe('40um')
    expect(leadText(-1)).toBe('0um')
  })

  it('the tip is out of the pin along its direction, and at least half the trace width away', () => {
    expect(leadTip([1, 2], 0, 0.1)).toEqual([1.1, 2])
    const [x, y] = leadTip([0, 0], 90, 0.1)
    expect(x).toBeCloseTo(0)
    expect(y).toBeCloseTo(0.1)
    expect(leadTip([0, 0], 0, 0, 0.005)).toEqual([0.005, 0])
    expect(leadTip([0, 0], 180, 0.002, 0.005)[0]).toBeCloseTo(-0.005)
  })
})

describe('moveLead', () => {
  const pin = [0, 4]

  it('the vertical piece that leaves the tip goes along with it', () => {
    // pin (0, 4) facing east, lead out to (0.1, 4), then up to (0.1, 5), across to (1.5, 5), down
    const r = moveLead(pin, [0.1, 4], [0.5, 4], [[0.1, 5], [1.5, 5], [1.5, 0]], [0, 0])
    expect(r.tip).toEqual([0.5, 4])
    expect(r.points).toEqual([[0.5, 5], [1.5, 5], [1.5, 0]])
  })

  it('shortening it brings the piece back', () => {
    const r = moveLead(pin, [0.5, 4], [0.1, 4], [[0.5, 5], [1.5, 5], [1.5, 0]], [0, 0])
    expect(r.tip).toEqual([0.1, 4])
    expect(r.points[0]).toEqual([0.1, 5])
  })

  it('the tip only moves along the lead: the sideways part of the pointer does not count', () => {
    const r = moveLead(pin, [0.1, 4], [0.5, 4.8], [[0.1, 5], [1.5, 5], [1.5, 0]], [0, 0])
    expect(r.tip).toEqual([0.5, 4])
  })

  it('when the next piece continues up, a jog is added instead of turning it diagonal', () => {
    const r = moveLead(pin, [0.1, 4], [0.5, 4], [[0.1, 5], [0.1, 7], [1.5, 7]], [1.5, 0])
    expect(r.points[0]).toEqual([0.5, 5])
    expect(r.points).toContainEqual([0.1, 7]) // the far waypoint stays
    expect(r.points).toHaveLength(4) // plus the added corner
  })

  it('works the same at the other end of the route', () => {
    // second pin (0, 0) facing east, its lead tip at (0.1, 0): the piece that arrives there is the last vertical one
    const r = moveLead([0, 0], [0.1, 0], [0.5, 0], [[1.5, 4], [1.5, 1], [0.1, 1]], [0, 4], { reverse: true })
    expect(r.tip).toEqual([0.5, 0])
    expect(r.points[r.points.length - 1]).toEqual([0.5, 1])
  })

  it('a locked waypoint after the tip keeps the tip where it is', () => {
    const r = moveLead(pin, [0.1, 4], [0.5, 4], [[0.1, 5, 1], [1.5, 5]], [1.5, 0])
    expect(r.tip).toEqual([0.1, 4])
    expect(r.points).toEqual([[0.1, 5, 1], [1.5, 5]])
  })
})

describe('making two pieces colinear', () => {
  const tipA = [0, 4]
  const tipB = [0, 0]
  // the U pushed out: top run at x = 2.5, a section across at y = 2, bottom run back at x = 1.5
  const pushed = [[2.5, 4], [2.5, 2], [1.5, 2], [1.5, 0]]

  it('moves the second piece onto the first and the section across disappears', () => {
    // piece 1 is the top vertical, piece 3 the bottom one
    const r = alignPieces(tipA, pushed, tipB, 1, 3)
    expect(r.points).toEqual([[2.5, 4], [2.5, 2], [2.5, 0]]) // one straight run with a waypoint where they met
  })

  it('works the other way round too: the top run goes onto the bottom one', () => {
    expect(alignPieces(tipA, pushed, tipB, 3, 1).points).toEqual([[1.5, 4], [1.5, 2], [1.5, 0]])
  })

  it('horizontal pieces work the same way', () => {
    // tip(0,0) -> (0,1) -> (2,1) -> (2,2) -> (5,2) -> tip(5,0): the two horizontals at y = 1 and y = 2, both going right
    const r = alignPieces([0, 0], [[0, 1], [2, 1], [2, 2], [5, 2]], [5, 0], 1, 3) // pieces 1 and 3 are the horizontal ones
    expect(r.points).toEqual([[0, 1], [2, 1], [5, 1]])
  })

  it('refuses pieces that are not parallel', () => {
    expect(alignPieces(tipA, pushed, tipB, 1, 2).error).toMatch(/parallel/)
  })

  it('refuses pieces that run in opposite directions', () => {
    // the sides of a U: one goes down, the other up
    const u = [[1, 4], [1, 0], [3, 0]]
    expect(alignPieces([0, 4], u, [3, 4], 1, 3).error).toMatch(/opposite directions/)
  })

  it('refuses a piece with a locked point, and a piece onto itself', () => {
    expect(alignPieces(tipA, [[2.5, 4], [2.5, 2], [1.5, 2, 1], [1.5, 0]], tipB, 1, 3).error).toMatch(/locked/)
    expect(alignPieces(tipA, pushed, tipB, 1, 1).error).toMatch(/second piece/)
  })

  it('never changes the list it is given', () => {
    const before = JSON.stringify(pushed)
    alignPieces(tipA, pushed, tipB, 1, 3)
    expect(JSON.stringify(pushed)).toBe(before)
  })
})

describe('dropRepeats', () => {
  it('removes a waypoint that sits on the one before it or on the end', () => {
    expect(dropRepeats([0, 0], [[1, 1], [1, 1], [2, 2]], [5, 5])).toEqual([[1, 1], [2, 2]])
    expect(dropRepeats([0, 0], [[0, 0], [2, 2]], [5, 5])).toEqual([[2, 2]])
    expect(dropRepeats([0, 0], [[2, 2], [5, 5]], [5, 5])).toEqual([[2, 2]])
    expect(dropRepeats([0, 0], [], [5, 5])).toEqual([])
  })
})

describe('autoPath: a new connection with no sharp corner at a pin', () => {
  const E = (x, y, dx, dy) => ({ pin: [x, y], dir: [dx, dy] })
  it('pins facing each other and in line: leads only, a straight route', () => {
    const r = autoPath(E(0, 0, 1, 0), E(2, 0, -1, 0), 0.05)
    expect(r).toEqual({ leadA: 0.05, leadB: 0.05, points: [] })
  })
  it('pins facing each other but not in line: a Z with its middle piece halfway', () => {
    const r = autoPath(E(0, 0, 1, 0), E(2, 1, -1, 0), 0.05)
    expect(r.points).toEqual([[1, 0], [1, 1]])
  })
  it('the leads are cut back when the pins are close, so they do not cross', () => {
    const r = autoPath(E(0, 0, 1, 0), E(0.06, 0, -1, 0), 0.05)
    expect(r.leadA).toBeCloseTo(0.03, 6)
  })
  it('pins at a right angle: one corner, reached without turning back', () => {
    // the first pin leaves to the right, the second faces down from above-right: the corner is above the first lead tip's line
    const r = autoPath(E(0, 0, 1, 0), E(2, 2, 0, -1), 0.05)
    expect(r.points).toEqual([[2, 0]])
    const q = autoPath(E(0, 0, 0, -1), E(2, 2, 0, 1), 0.05)
    expect(q.points.length).toBeGreaterThan(0) // pins facing away: it goes round
  })
  it('pins facing the same way: a U beyond both', () => {
    const r = autoPath(E(0, 0, 1, 0), E(0, 1, 1, 0), 0.05)
    expect(r.points).toEqual([[0.1, 0], [0.1, 1]])
  })
  it('a pin that does not point along an axis only gets its lead', () => {
    const r = autoPath(E(0, 0, Math.SQRT1_2, Math.SQRT1_2), E(2, 0, -1, 0), 0.05)
    expect(r.points).toEqual([])
    expect(r.leadA).toBe(0.05)
  })
})

describe('a waypoint with a direction and a piece length', () => {
  it('keeps what is set and drops what is not', () => {
    expect(makePoint(1, 2)).toEqual([1, 2])
    expect(makePoint(1, 2, true)).toEqual([1, 2, 1])
    expect(makePoint(1, 2, false, 250)).toEqual([1, 2, 0, 250])
    expect(makePoint(1, 2, false, null, 45)).toEqual([1, 2, 0, null, 45])
    expect(makePoint(1, 2, false, null, null, 3)).toEqual([1, 2, 0, null, null, 3])
    expect(makePoint(1, 2, false, null, null, null)).toEqual([1, 2])
  })

  it('reads all six parts from a connection and refuses nonsense', () => {
    const c = { params: { anchors: [[1, 2, 1, 250, 90, 3.5], [3, 4, 0, null, null, -1], [5, 6, 0, null, 'x', 0], [7]] } }
    expect(anchorsOf(c)).toEqual([[1, 2, 1, 250, 90, 3.5], [3, 4], [5, 6]])
    expect(angleOf([1, 2, 0, null, 90])).toBe(90)
    expect(angleOf([1, 2])).toBeNull()
    expect(lengthOf([1, 2, 0, null, null, 3])).toBe(3)
    expect(lengthOf([1, 2, 0, null, null, 0])).toBeNull()
  })

  it('setting one part leaves the others alone, also when the waypoint is moved, locked or given a fillet', () => {
    let pts = [[0, 0], [1, 0]]
    pts = setAngle(setLength(pts, 1, 4), 1, 90)
    expect(pts[1]).toEqual([1, 0, 0, null, 90, 4])
    expect(setLocked(pts, 1, true)[1]).toEqual([1, 0, 1, null, 90, 4])
    expect(setFillet(pts, 1, 120)[1]).toEqual([1, 0, 0, 120, 90, 4])
    expect(moveAt(pts, 1, [2, 2])[1]).toEqual([2, 2, 0, null, 90, 4])
    expect(setLength(pts, 1, null)[1]).toEqual([1, 0, 0, null, 90])
    expect(setAngle(setLength(pts, 1, null), 1, null)[1]).toEqual([1, 0])
  })

  it('a dragged waypoint keeps its direction and length', () => {
    const out = dragWaypoint([0, 0], [[1, 0, 0, null, 90, 4]], [1, 3], 0, [1, 2])
    expect(out[0].slice(2)).toEqual([0, null, 90, 4])
  })

  it('finds the length asked of a piece, the last one included', () => {
    const pts = [[1, 0, 0, null, null, 3], [1, 1]]
    expect(pieceTarget(pts, null, 0)).toBe(3)
    expect(pieceTarget(pts, null, 1)).toBeNull()
    expect(pieceTarget(pts, 5, 2)).toBe(5)
    expect(targetCount(pts, 5)).toBe(2)
    expect(targetCount([], null)).toBe(0)
  })
})

describe('the length of the pieces of a guide as the route will have them', () => {
  it('takes half of what a rounded corner removes off each of its two pieces', () => {
    const chain = [[0, 0], [10, 0], [10, 10]]
    const [p, q] = pieceLengths(chain, [[10, 0]], 1)
    const cut = 2 - Math.PI / 2
    expect(p).toBeCloseTo(10 - cut / 2, 9)
    expect(q).toBeCloseTo(10 - cut / 2, 9)
  })

  it('adds up to the length of the rounded route and uses a corner\'s own fillet', () => {
    const chain = [[0, 0], [10, 0], [10, 6], [4, 6]]
    const own = [[10, 0, 0, 2000], [10, 6]] // 2 mm at the first corner
    const sum = pieceLengths(chain, own, 0.5).reduce((a, b) => a + b, 0)
    const corner = (r) => 2 * r - r * (Math.PI / 2)
    expect(sum).toBeCloseTo(10 + 6 + 6 - corner(2) - corner(0.5), 9)
  })

  it('a straight run and a sharp corner lose nothing', () => {
    expect(pieceLengths([[0, 0], [5, 0], [10, 0]], [[5, 0]], 1)).toEqual([5, 5])
    expect(pieceLengths([[0, 0], [5, 0], [5, 5]], [[5, 0]], 0)).toEqual([5, 5])
  })
})

describe('snapping a dragged waypoint', () => {
  const near = (v, w) => {
    expect(v[0]).toBeCloseTo(w[0], 9)
    expect(v[1]).toBeCloseTo(w[1], 9)
  }

  it('goes onto a point that is close enough, the nearest one', () => {
    near(snapWaypoint([1.04, 2.0], { points: [[1, 2], [1.02, 2]], radius: 0.1 }), [1.02, 2])
  })

  it('lines each coordinate up with another point when no point is close', () => {
    near(snapWaypoint([3.03, 7.98], { align: [[3, 0], [10, 8]], radius: 0.05 }), [3, 8])
    near(snapWaypoint([3.03, 7.5], { align: [[3, 0]], radius: 0.05 }), [3, 7.5])
  })

  it('rounds to the grid only where nothing lines up', () => {
    near(snapWaypoint([3.04, 7.52], { align: [[3, 0]], radius: 0.05, grid: 0.1 }), [3, 7.5])
    near(snapWaypoint([3.04, 7.52], { grid: 0 , radius: 0.05 }), [3.04, 7.52])
  })

  it('leaves a point that is far from everything alone', () => {
    near(snapWaypoint([5, 5], { points: [[1, 1]], align: [[1, 1]], radius: 0.1 }), [5, 5])
  })
})

describe('projecting onto a piece', () => {
  it('gives the nearest point of the piece, and stays within its ends', () => {
    const chain = [[0, 0], [10, 0], [10, 10]]
    expect(projectOnPiece(chain, 0, [4, 3])).toEqual([4, 0])
    expect(projectOnPiece(chain, 0, [14, 3])).toEqual([10, 0])
    expect(projectOnPiece(chain, 1, [12, 6])).toEqual([10, 6])
  })
})

describe('keeping a total length by moving the unlocked U-turns', () => {
  // a meander along x: tips at (0,0) and (10,0); teeth up to y = 1 and down to y = -1
  const A = [0, 0]
  const B = [10, 0]
  const MEANDER = [[2, 0], [2, 1], [3, 1], [3, -1], [4, -1], [4, 1], [5, 1], [5, 0]]
  const len = (pts, fillet = 0) => pieceLengths(chainOf(A, pts, B), pts, fillet).reduce((x, y) => x + y, 0)

  it('does nothing when the route already has the length', () => {
    const r = keepLength(A, MEANDER, B, { fillet: 0, target: len(MEANDER) })
    expect(r.points).toEqual(MEANDER)
    expect(r.reached).toBe(true)
  })

  it('pushes every free U-turn outward by the same amount to make the route longer', () => {
    const r = keepLength(A, MEANDER, B, { fillet: 0, target: len(MEANDER) + 4 })
    expect(r.reached).toBe(true)
    expect(len(r.points)).toBeCloseTo(len(MEANDER) + 4, 3)
    expect(r.adjustable).toBe(3) // the tops and bottoms: (2,1)-(3,1), (3,-1)-(4,-1), (4,1)-(5,1)
    expect(r.points[1][1]).toBeCloseTo(1 + 4 / 6, 3) // 3 U-turns, each pushing 2 pieces: 6 pieces share the 4 mm
    expect(r.points[3][1]).toBeCloseTo(-1 - 4 / 6, 3)
  })

  it('pulls them in to make it shorter, but never below two corner radii', () => {
    expect(keepLength(A, MEANDER, B, { fillet: 0, target: len(MEANDER) - 1.5 }).reached).toBe(true)
    const r = keepLength(A, MEANDER, B, { fillet: 0.1, target: 2 })
    expect(r.reached).toBe(false)
    for (const [i, j] of [[0, 1], [2, 3], [4, 5]]) expect(Math.abs(r.points[i][1] - r.points[j][1])).toBeGreaterThanOrEqual(0.2 - 1e-9)
  })

  it('leaves locked U-turns and the one that was just moved where they are', () => {
    const locked = MEANDER.map((p, i) => (i === 3 || i === 4 ? [p[0], p[1], 1] : p)) // the bottom of the middle tooth
    const r = keepLength(A, locked, B, { fillet: 0, target: len(MEANDER) + 4 })
    expect(r.adjustable).toBe(2)
    expect(r.points[3][1]).toBe(-1)
    expect(r.points[4][1]).toBe(-1)
    expect(r.points[3]).toEqual([3, -1, 1])
    const moved = keepLength(A, MEANDER, B, { fillet: 0, target: len(MEANDER) + 4, touched: new Set([1, 2]) }) // the user moved the first top
    expect(moved.points[1]).toEqual(MEANDER[1])
    expect(moved.points[2]).toEqual(MEANDER[2])
    expect(len(moved.points)).toBeCloseTo(len(MEANDER) + 4, 3)
  })

  it('says so when nothing is free to take the difference up', () => {
    const allLocked = MEANDER.map((p) => [p[0], p[1], 1])
    const r = keepLength(A, allLocked, B, { fillet: 0, target: len(MEANDER) + 1 })
    expect(r.reached).toBe(false)
    expect(r.adjustable).toBe(0)
    expect(r.points).toBe(allLocked)
    expect(keepLength(A, [[5, 0]], B, { fillet: 0, target: 20 }).reached).toBe(false) // a straight run has no U-turn
  })

  it('counts the rounded corners: the route comes out as long as asked', () => {
    const r = keepLength(A, MEANDER, B, { fillet: 0.05, target: len(MEANDER, 0.05) + 3 })
    expect(r.reached).toBe(true)
    expect(len(r.points, 0.05)).toBeCloseTo(len(MEANDER, 0.05) + 3, 3)
  })

  it('keeps each point\'s own fillet', () => {
    const own = MEANDER.map((p, i) => (i === 1 ? [p[0], p[1], 0, 200] : p))
    const r = keepLength(A, own, B, { fillet: 0.05, target: len(own, 0.05) + 1 })
    expect(r.points[1].slice(2)).toEqual([0, 200])
  })
})

describe('auto-route that keeps the locked waypoints', () => {
  it('routes around them at right angles: out of lead A along it, across between them, into lead B along it', () => {
    const lockedPt = [2, 3, 1]
    // lead A leaves to the right from (0, 0); lead B is reached running left-right at (5, 1) (its pin faces +x)
    const pts = routeThroughLocked([0, 0], [1, 0], [lockedPt], [5, 1], [1, 0])
    expect(pts).toEqual([[2, 0], lockedPt, [2, 1]])
  })

  it('lined-up ends need no corner; two locked points in a row are joined across first', () => {
    expect(routeThroughLocked([0, 0], [1, 0], [[3, 0, 1]], [6, 0], [-1, 0])).toEqual([[3, 0, 1]])
    expect(routeThroughLocked([0, 0], [0, 1], [[0, 2, 1], [3, 4, 1]], [3, 6], [0, -1])).toEqual([[0, 2, 1], [3, 2], [3, 4, 1]])
  })
})

describe('a diagonal to a corner, and back', () => {
  // as drawn: down out of the top tip, a diagonal down-right, then right into the far tip
  const tipA = [0, 2]
  const tipB = [2, 0]
  const points = [[0, 1], [1, 0]]

  it('a diagonal goes on the way the route came in: down, then right; the waypoints left on straight runs go', () => {
    expect(squarePiece(tipA, points, tipB, 1).points).toEqual([[0, 0]])
  })

  it('Shift takes the other corner', () => {
    expect(squarePiece(tipA, points, tipB, 1, { flip: true }).points).toEqual([[0, 1], [1, 1], [1, 0]])
  })

  it('never the corner that doubles back over the piece before', () => {
    // in from the right, up, then a diagonal down-left: going on up-and-down would run back over the piece before
    expect(squarePiece([2, 0], [[1, 0], [1, 1]], [0, -0.5], 2).points).toEqual([[1, 0], [1, 1], [0, 1]])
  })

  it('a straight piece is not squared', () => {
    expect(squarePiece(tipA, points, tipB, 0).error).toMatch(/already/)
  })

  it('a waypoint with a lock or a length stays even on a straight run', () => {
    expect(squarePiece(tipA, [[0, 1, 1], [1, 0]], tipB, 1).points).toEqual([[0, 1, 1], [0, 0]])
  })

  it('two pieces become one diagonal, either order; pieces between go too', () => {
    expect(joinPieces(tipA, [[0, 0]], tipB, 0, 1).points).toEqual([])
    expect(joinPieces(tipA, [[0, 1], [0, 0], [1, 0]], tipB, 2, 1).points).toEqual([[0, 1], [1, 0]])
    expect(joinPieces(tipA, [[0, 1], [0, 0], [1, 0]], tipB, 0, 3).points).toEqual([])
  })

  it('refuses one piece, or a locked point between', () => {
    expect(joinPieces(tipA, [[0, 0]], tipB, 1, 1).error).toMatch(/second/)
    expect(joinPieces(tipA, [[0, 0, 1]], tipB, 0, 1).error).toMatch(/locked/)
  })
})
