import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addInstance, emptyDoc } from './layoutDoc.js'
import {
  BUMP_CORNER_ZONE, BUMP_MIN_GAP, BUMP_VERTICES, bumpChecker, bumpGap, bumpIssueText, bumpPolygon, bumpProblems, cornerZones, minBumpPitch, padsOf,
  setBumpRules, toRect,
} from './bumpRules.js'
import { bumpRulesOf, setFoundries } from './foundry.js'
import * as bumpRules from './bumpRules.js'
import {
  FIXTURE_SIZE, addFixture, addFixtures, applyPreset, applyStackParts, bumpProblemsOf, bumpRefusal, bumpZonesIn, chipView, fillGrid, placeDefaults, updateFixtureChecked,
} from './stackDoc.js'

// The indium bump rules (utils/bumpRules.js, as backend/services/layout/stack.py): a round bump is a 64-vertex polygon; its size
// is the user's (no built-in one). The rules are the foundry's (utils/foundry.js): here a made-up profile with no part of a bump in the
// 250 µm square in a corner of any chip of the stack and at least 25 µm between two bumps on the same chip, edge to edge.
// Placing (one, a grid), moving and resizing are refused where they would break them; bumps that break a rule are reported, never
// changed. With no foundry there are no rules: bumps only may not overlap.
const EXAMPLE = { id: 'example', label: 'Example', chip: { size_x: 6, size_y: 6 }, bump_rules: { min_gap_um: 25, corner_zone_um: 250 } }
beforeEach(() => {
  setFoundries([EXAMPLE])
  setBumpRules(bumpRulesOf('example'))
  applyStackParts({ bump: {}, hardstop: {} }) // no IndiumBump / HardStop drawn: the sizes are the design's
})
afterEach(() => {
  setFoundries([])
  setBumpRules({})
})

// a 5 x 3 mm carrier (chip1) under a 4 x 2.4 mm flip chip (chip2), both centered; its UBM squares 34 µm, its hardstop
// clearance 120 µm (illustrative sizes: the user's)
const UBM = 0.034
const PADS = padsOf({ bump_pads: { middle: UBM } })
const flip = () => ({ ...applyPreset(addInstance(emptyDoc('metal', 'demo', 'none'), 'TransmonPocket').doc, 'flip'), bump_pads: { middle: UBM }, hardstop_clearance: 0.12 })
const ROUND = { size: 0.015, shape: 'round' }
const bump = (id, x, y, size = 0.015, extra = {}) => ({ id, kind: 'bump', shape: 'round', x, y, size, chip: 'chip1', ...extra })
const withBumps = (doc, list) => ({ ...doc, fixtures: list })
const noBuild = { shapes: [] }

describe('the numbers and the outline', () => {
  it('are in one place, with no built-in bump size', () => {
    expect([BUMP_MIN_GAP, BUMP_CORNER_ZONE, BUMP_VERTICES]).toEqual([0.025, 0.25, 64])
    expect('BUMP_DIAMETER' in bumpRules).toBe(false)
    expect(FIXTURE_SIZE.bump).toBeNull()
    expect(bumpRules.BUMP_PADS.middle).toBeNull()
    expect(placeDefaults('bump').size).toBeNull()
    expect(minBumpPitch(0.015)).toBeCloseTo(0.04, 12)
  })

  it('a round bump is a regular 64-gon with its vertices on its circle', () => {
    const pts = bumpPolygon(1, 2, 0.015)
    expect(pts).toHaveLength(64)
    for (const [x, y] of pts) expect(Math.hypot(x - 1, y - 2)).toBeCloseTo(0.0075, 12)
    expect(new Set(pts.map((p) => p.join())).size).toBe(64)
  })

  it('a new bump has the size and shape given (none: refused); a bump already in the design keeps its size', () => {
    const none = addFixture(flip(), 'bump', 0, 0, 'chip1')
    expect(none.error).toBe("Set the indium bump's size and shape first.")
    expect(none.doc.fixtures).toBeUndefined()
    const r = addFixture(flip(), 'bump', 0, 0, 'chip1', { size: 0.025, shape: 'round' })
    expect(r.doc.fixtures[0]).toMatchObject({ size: 0.025, shape: 'round' })
    const old = withBumps(flip(), [bump('B1', 1, 0, 0.028)])
    expect(addFixture(old, 'bump', -1, 0, 'chip1', { size: 0.025, shape: 'round' }).doc.fixtures.map((f) => f.size)).toEqual([0.028, 0.025])
  })
})

describe('no foundry', () => {
  it('has no rules: no corner zones, and bumps only may not overlap', () => {
    setBumpRules(bumpRulesOf('none'))
    expect([BUMP_MIN_GAP, BUMP_CORNER_ZONE]).toEqual([0, 0])
    expect(cornerZones(flip().stack)).toEqual([])
    const doc = withBumps(flip(), [bump('B1', 0, 0)])
    expect(bumpRefusal(doc, bump(null, -2.45, -1.45))).toBeNull() // a chip corner is fine
    expect(bumpRefusal(doc, bump(null, 0.016, 0))).toBeNull() // 1 µm apart is fine
    expect(bumpRefusal(doc, bump(null, 0.005, 0))).toBe('Bumps may not overlap: it would overlap B1.')
    expect(minBumpPitch(0.015)).toBeCloseTo(0.015, 12)
  })
})

describe('the corner zones', () => {
  it('are the 250 µm corner squares of every chip, in the shared frame', () => {
    const zones = cornerZones(flip().stack)
    expect(zones).toHaveLength(8)
    expect(zones[0]).toEqual({ chip: 'chip1', rect: [-2.5, -1.5, -2.25, -1.25] })
    expect(zones[6].chip).toBe('chip2')
    expect(zones[6].rect.map((v) => Math.round(v * 1e9) / 1e9)).toEqual([1.75, 0.95, 2, 1.2])
  })

  it('no part of a bump - its UBM square included - may be in one; just touching its edge is allowed', () => {
    const { check } = bumpChecker(flip().stack, [], { pads: PADS }) // the design's 34 µm UBM squares
    expect(check({ x: 0, y: 0, size: 0.015, chip: 'chip1' })).toBeNull()
    expect(check({ x: -2.4, y: -1.4, size: 0.015, chip: 'chip1' })).toEqual({ kind: 'zone', chip: 'chip1' })
    expect(check({ x: 1.9, y: 1.1, size: 0.015, chip: 'chip1' })).toEqual({ kind: 'zone', chip: 'chip2' }) // the smaller chip's corner
    expect(check({ x: -2.25 + 0.017, y: -1.4, size: 0.015, chip: 'chip1' })).toBeNull() // the UBM square touching
    expect(check({ x: -2.25 + 0.0169, y: -1.4, size: 0.015, chip: 'chip1' })).not.toBeNull() // a hair in
    expect(check({ x: -2.25 + 0.01, y: -1.4, size: 0.015, chip: 'chip1' })).not.toBeNull() // the circle clear, the square not
    expect(check({ x: -2.25 + 0.017, y: -1.25 + 0.017, size: 0.015, chip: 'chip1' })).toBeNull() // corner to corner
    expect(check({ x: -2.25 + 0.0169, y: -1.25 + 0.0169, size: 0.015, chip: 'chip1' })).not.toBeNull()
    // a larger UBM square reaches further; a stored outer square does not count
    expect(bumpChecker(flip().stack, [], { pads: padsOf({ bump_pads: { middle: 0.06 } }) }).check({ x: -2.25 + 0.017, y: -1.4, size: 0.015, chip: 'chip1' })).not.toBeNull()
    expect(bumpChecker(flip().stack, [], { pads: padsOf({ bump_pads: { middle: UBM, outer: 0.06 } }) }).check({ x: -2.25 + 0.017, y: -1.4, size: 0.015, chip: 'chip1' })).toBeNull()
    // no UBM square set yet: the circle itself keeps out
    expect(bumpChecker(flip().stack, [], { pads: padsOf({}) }).check({ x: -2.25 + 0.0076, y: -1.4, size: 0.015, chip: 'chip1' })).toBeNull()
  })

  it('a square bump touching a zone side is allowed when no UBM square is set', () => {
    const { check } = bumpChecker(flip().stack, [], { pads: padsOf({}) })
    expect(check({ x: -2.25 + 0.0075, y: -1.4, size: 0.015, shape: 'square', chip: 'chip1' })).toBeNull()
    expect(check({ x: -2.25 + 0.007, y: -1.4, size: 0.015, shape: 'square', chip: 'chip1' })).toEqual({ kind: 'zone', chip: 'chip1' })
  })

  it('are given in the frame of the chip the canvas shows (mirrored for the flipped chip)', () => {
    const doc = { ...flip(), stack: flip().stack.map((c) => (c.id === 'chip2' ? { ...c, dx: 0.3 } : c)) }
    const z = bumpZonesIn(doc, 'chip2')
    expect(z).toHaveLength(8)
    expect(z[0]).toMatchObject({ chip: 'chip1', label: 'Level 1' })
    expect(z[0].rect.map((v) => Math.round(v * 1e9) / 1e9)).toEqual([2.55, -1.5, 2.8, -1.25]) // x_chip = dx - x_shared
    expect(bumpZonesIn(doc, 'nope')).toEqual([])
  })
})

describe('the distance from a square bump to a rectangle', () => {
  const square = { x: 0, y: 0, size: 2, shape: 'square' }
  it('is zero when an edge touches, negative inside, positive apart', () => {
    expect(toRect(square, [1, -1, 3, 1])).toBeCloseTo(0, 12)
    expect(toRect(square, [0.5, -1, 3, 1])).toBeCloseTo(-0.5, 12)
    expect(toRect(square, [2, -1, 3, 1])).toBeCloseTo(1, 12)
  })
})

describe('the gap between bumps', () => {
  it('is edge to edge: the centers (d1 + d2) / 2 + the gap apart', () => {
    expect(bumpGap({ x: 0, y: 0, size: 0.015 }, { x: 0.035, y: 0, size: 0.015 })).toBeCloseTo(0.02, 12)
    expect(bumpGap({ x: 0, y: 0, size: 0.015 }, { x: 0.05, y: 0, size: 0.045 })).toBeCloseTo(0.02, 12)
    expect(bumpGap({ x: 0, y: 0, size: 0.02, shape: 'square' }, { x: 0.05, y: 0.05, size: 0.02, shape: 'square' })).toBeCloseTo(Math.hypot(0.03, 0.03), 12)
    expect(bumpGap({ x: 0, y: 0, size: 0.02 }, { x: 0.05, y: 0, size: 0.02, shape: 'square' })).toBeCloseTo(0.03, 12)
    expect(bumpGap({ x: 0, y: 0, size: 0.02 }, { x: 0.005, y: 0, size: 0.02 })).toBeLessThan(0)
  })

  it('a bump closer than 25 µm to another on the same chip is refused; on another chip, or a hardstop, does not count', () => {
    const doc = withBumps(flip(), [bump('B1', 0, 0), { id: 'H1', kind: 'hardstop', shape: 'square', x: 0.5, y: 0, size: 0.1, chip: 'chip1' }])
    expect(bumpRefusal(doc, bump(null, 0.04, 0))).toBeNull()
    expect(bumpRefusal(doc, bump(null, 0.039, 0))).toBe('Bumps keep at least 25 µm apart, edge to edge: it would be 24 µm from B1.')
    expect(bumpRefusal(doc, bump(null, 0.005, 0))).toBe('Bumps keep at least 25 µm apart, edge to edge: it would overlap B1.')
    expect(bumpRefusal(doc, bump(null, 0.054, 0, 0.045))).toMatch(/24 µm from B1/) // different diameters
    expect(bumpRefusal(doc, bump(null, 0.055, 0, 0.045))).toBeNull()
    expect(bumpRefusal(doc, bump(null, 0.52, 0))).toBeNull() // beside the hardstop
    expect(bumpChecker(flip().stack, [bump('B1', 0, 0)]).check(bump(null, 0.02, 0, 0.015, { chip: 'chip9' }))).toBeNull()
  })

  it('a large bump far from the others in the buckets is still found', () => {
    const c = bumpChecker(flip().stack, [bump('B1', 0, 0)])
    c.add(bump('B2', 1, 0, 0.3))
    expect(c.check(bump(null, 1.17, 0))).toMatchObject({ kind: 'gap', id: 'B2' })
    expect(c.check(bump(null, 1.2, 0))).toBeNull()
  })

  it('a bump without an id still counts as a neighbor when a large bump is checked', () => {
    const c = bumpChecker(flip().stack, [bump(null, 0, 0)])
    expect(c.check(bump(null, 0.17, 0, 0.3))).toMatchObject({ kind: 'gap' })
    expect(c.check(bump(null, 0.17, 0, 0.3), 'B9')).toMatchObject({ kind: 'gap' })
  })

  it('says in words what is wrong', () => {
    expect(bumpIssueText({ kind: 'zone', chip: 'chip2' }, () => 'Level 2')).toBe('No bumps in the 250 µm corner zones of a chip: it would reach into a corner of Level 2.')
    expect(bumpIssueText(null)).toBeNull()
  })
})

describe('placing bumps', () => {
  it('a single bump in a corner zone or too near another is refused with the reason, a hardstop is not', () => {
    const doc = withBumps(flip(), [bump('B1', 0, 0)])
    const corner = addFixture(doc, 'bump', -2.45, -1.45, 'chip1', ROUND)
    expect(corner.doc).toBe(doc)
    expect(corner.error).toMatch(/corner of Level 1/)
    expect(addFixture(doc, 'bump', 0.02, 0, 'chip1', ROUND).error).toMatch(/25 µm apart/)
    expect(addFixture(doc, 'hardstop', -2.45, -1.45, 'chip1', { size: 0.08, shape: 'square' }).id).toBe('H1')
    const one = addFixtures(doc, 'bump', [[-2.45, -1.45]], 'chip1', { size: 0.015, shape: 'round' })
    expect(one).toMatchObject({ ids: [], refused: { zone: 1, gap: 0 } })
    expect(one.reason).toMatch(/corner zones/)
    expect(one.doc).toBe(doc)
  })

  it('a batch leaves out the points that break the rules, also against the ones of the batch before them', () => {
    const doc = withBumps(flip(), [bump('B1', 0, 0)])
    const r = addFixtures(doc, 'bump', [[0.02, 0], [1, 0], [1.03, 0], [2.45, 1.45], [1.5, 0]], 'chip1', ROUND)
    expect(r.ids).toEqual(['B2', 'B3'])
    expect(r.doc.fixtures.map((f) => [f.x, f.y])).toEqual([[0, 0], [1, 0], [1.5, 0]])
    expect(r.refused).toEqual({ zone: 1, gap: 2 })
  })

  it('a grid fill skips the corner zones and the points too near a bump already there, and counts them', () => {
    // a 1 mm square grid over the whole overlap, 0 margin: its corner points fall in the corner zones
    const doc = withBumps(flip(), [bump('B1', 0.31, 0, 0.6)]) // a large one: (0, 0) is clear of it by the grid's own test, not by the gap
    const r = fillGrid(doc, noBuild, { kind: 'bump', on: 'chip1', pitchX: 1, pitchY: 0.6, margin: 0, clearance: 0, ...ROUND })
    expect(r.error).toBeUndefined()
    expect(r.refused.zone).toBe(4)
    expect(r.refused.gap).toBe(1) // (0, 0), 2.5 µm from B1
    expect(r.skipped).toBe(5)
    const added = r.doc.fixtures.filter((f) => r.ids.includes(f.id))
    expect(added.some((f) => Math.abs(f.x) > 1.9 && Math.abs(f.y) > 1.1)).toBe(false)
    expect(bumpProblemsOf(r.doc).size).toBe(0)
  })

  it("a bump grid's pitch is at least the diameter plus the 25 µm gap", () => {
    const r = fillGrid(flip(), noBuild, { kind: 'bump', on: 'chip1', pitchX: 0.035, pitchY: 0.035, margin: 0.3, clearance: 0, ...ROUND })
    expect(r.error).toBe('Bumps keep 25 µm apart: a grid of 15 µm bumps needs a center spacing of at least 40 µm (the diameter plus the gap).')
    expect(fillGrid(flip(), noBuild, { kind: 'bump', on: 'chip1', pitchX: 0.04, pitchY: 0.04, area: [-0.1, -0.1, 0.1, 0.1], frame: 'chip1', margin: 0, clearance: 0, ...ROUND }).ids.length).toBeGreaterThan(0)
    expect(fillGrid(flip(), noBuild, { kind: 'hardstop', on: 'chip1', pitchX: 0.03, pitchY: 0.03, area: [-0.1, -0.1, 0.1, 0.1], frame: 'chip1', margin: 0, clearance: 0, size: 0.008, shape: 'square' }).error).toBeUndefined()
  })
})

describe('moving and resizing a bump', () => {
  it('is refused where it would break a rule, with the document unchanged', () => {
    const doc = withBumps(flip(), [bump('B1', 0, 0), bump('B2', 0.1, 0)])
    expect(updateFixtureChecked(doc, 'B2', { x: 0.05 }).doc.fixtures[1].x).toBe(0.05)
    const near = updateFixtureChecked(doc, 'B2', { x: 0.03 })
    expect(near.doc).toBe(doc)
    expect(near.error).toMatch(/from B1/)
    expect(updateFixtureChecked(doc, 'B2', { x: -2.45, y: 1.45 }).error).toMatch(/corner/)
    expect(updateFixtureChecked(doc, 'B2', { size: 0.15 }).error).toMatch(/25 µm apart/) // grown into B1
    expect(updateFixtureChecked(doc, 'B2', { size: 0.1 }).error).toBeUndefined()
  })

  it('a bump that already broke a rule can still be changed in ways that do not make it worse', () => {
    const doc = withBumps(flip(), [bump('B1', -2.45, -1.45), bump('B2', 0, 0), bump('B3', 0.02, 0)])
    expect(updateFixtureChecked(doc, 'B1', { size: 0.01 }).error).toBeUndefined() // still in its corner, no worse
    expect(updateFixtureChecked(doc, 'B3', { y: 0.001 }).error).toBeUndefined() // still near B2 only
    expect(updateFixtureChecked(doc, 'B3', { x: 1 }).doc.fixtures[2].x).toBe(1) // moved clear
    expect(updateFixtureChecked(doc, 'B3', { x: 2.45, y: 1.45 }).error).toMatch(/corner/) // a new problem
    const h = withBumps(flip(), [{ id: 'H1', kind: 'hardstop', shape: 'square', x: 0, y: 0, size: 0.1, chip: 'chip1' }])
    expect(updateFixtureChecked(h, 'H1', { x: -2.45, y: -1.45 }).error).toBeUndefined() // hardstops have no such rules
  })
})

describe('bumps that break a rule', () => {
  it('is told which bumps break them, never changed', () => {
    const fixtures = [bump('B1', -2.45, 1.45, 0.03), bump('B2', 0, 0), bump('B3', 0.02, 0), bump('B4', 1, 0)]
    const doc = withBumps(flip(), fixtures)
    const p = bumpProblemsOf(doc)
    expect([...p.keys()]).toEqual(['B1', 'B2', 'B3'])
    expect(p.get('B1')).toBe('in a 250 µm corner zone of Level 1')
    expect(p.get('B2')).toBe('less than 25 µm from B3')
    expect(doc.fixtures).toBe(fixtures)
    const view = chipView(doc, null, 'chip1')
    expect(view.fixtures.filter((f) => f.problem).map((f) => f.id)).toEqual(['B1', 'B2', 'B3'])
    expect(view.fixtures.find((f) => f.id === 'B4').problem).toBeUndefined()
    expect(bumpProblems([], fixtures).size).toBe(0) // no stack, no bumps
  })
})
