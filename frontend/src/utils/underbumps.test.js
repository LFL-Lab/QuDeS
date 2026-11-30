import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addInstance, buildKey, emptyDoc } from './layoutDoc.js'
import { scenePlan } from './stackGeometry.js'
import { BUMP_GAP_OUTLINE, BUMP_LAYERS, BUMP_PADS, BUMP_ZONE_OUTLINE, padsOf, setBumpRules, tidyGroups, underbumpRects } from './bumpRules.js'
import { bumpRulesOf, setFoundries } from './foundry.js'
import {
  applyPreset, bumpProblemsOf, bumpShapesIn, chipView, groupOfBump, mergeUnderbumps, moveBumps, removeMarkers, setBumpPads, setGroupMargins, unmergeUnderbumps, updateFixture,
  updateFixtureChecked,
} from './stackDoc.js'

// A bump is two shapes centered on it: its circle on its UBM square (the design's own size in doc.bump_pads.middle - none
// built in; 30 µm in these designs), each on its layer (71, 72 by default; there is no outer square). The underbumps
// of several bumps on one chip can be merged (doc.bump_groups): one rectangle around the members' squares, each bump keeping its
// circle. The gap rule is measured between the circles (neighbors' squares may overlap); the corner zones on the UBM square /
// merged UBM rectangle. The rules are a made-up foundry's: a 25 µm gap and 250 µm corner zones.
const EXAMPLE = { id: 'example', label: 'Example', chip: { size_x: 6, size_y: 6 }, bump_rules: { min_gap_um: 25, corner_zone_um: 250 } }
beforeEach(() => {
  setFoundries([EXAMPLE])
  setBumpRules(bumpRulesOf('example'))
})
afterEach(() => {
  setFoundries([])
  setBumpRules({})
})

const flip = () => applyPreset(addInstance(emptyDoc('metal', 'demo', 'none'), 'TransmonPocket').doc, 'flip') // 5 x 3 under 4 x 2.4
const bump = (id, x, y, extra = {}) => ({ id, kind: 'bump', shape: 'round', x, y, size: 0.015, chip: 'chip1', ...extra })
const withBumps = (list, extra = {}) => ({ ...flip(), bump_pads: { middle: 0.03 }, fixtures: list, ...extra })
const rounded = (r) => r.map((v) => Math.round(v * 1e9) / 1e9)

describe('the shapes of a bump', () => {
  it('are a 64-vertex circle on its UBM square, on their layers, with the design\'s square size', () => {
    expect(BUMP_PADS).toEqual({ middle: null }) // no IndiumBump drawn: no UBM square but the design's
    expect(BUMP_LAYERS).toEqual({ bump: 71, underbump: 72 })
    expect([BUMP_GAP_OUTLINE, BUMP_ZONE_OUTLINE]).toEqual(['circle', 'outer'])
    const doc = withBumps([bump('B1', 0.1, 0.2)])
    const shapes = bumpShapesIn(doc, 'chip1')
    expect(shapes.map((s) => [s.id, s.layer])).toEqual([['B1:underbump', 72], ['B1:bump', 71]])
    expect(shapes[1].polygons[0][0]).toHaveLength(64)
    expect(rounded(shapes[0].polygons[0][0].flat())).toEqual([0.085, 0.185, 0.115, 0.185, 0.115, 0.215, 0.085, 0.215])
    // an unknown `outer` key in bump_pads is ignored: the corner zones are measured on the UBM square itself
    const bigger = { ...doc, bump_pads: { middle: 0.036, outer: 0.05 } }
    expect(padsOf(bigger)).toEqual({ middle: 0.036, outer: 0.036 })
    expect(rounded(bumpShapesIn(bigger, 'chip1')[0].polygons[0][0][0])).toEqual([0.082, 0.182])
    // a design with no UBM square set yet draws the bump circles alone
    const bare = { ...doc, bump_pads: undefined }
    expect(padsOf(bare).middle).toBeNull()
    expect(bumpShapesIn(bare, 'chip1').map((s) => s.id)).toEqual(['B1:bump'])
  })

  it('are given in the frame of the chip shown (the flipped chip: mirrored), and the canvas gets them with the build', () => {
    const doc = withBumps([bump('B1', 0.1, 0.2)])
    const top = bumpShapesIn(doc, 'chip2')
    expect(rounded(top[1].polygons[0][0][0])).toEqual([-0.1 + 0.0075, 0.2]) // x_chip = dx - x
    const design = { chips: [], shapes: [{ id: 'built', component: 'B1', fixture: 'B1', chip: 'chip1', polygons: [] }, { id: 1, component: 'Q', chip: 'chip1', polygons: [] }] }
    const view = chipView(doc, design, 'chip1')
    expect(view.design.shapes.map((s) => s.id)).toEqual([1, 'B1:underbump', 'B1:bump']) // the build's own replaced by the document's
    expect(view.fixtures[0].pads).toEqual(padsOf(doc))
    expect(view.underbumps).toEqual([expect.objectContaining({ owner: 'B1', members: ['B1'] })])
    expect(rounded(view.underbumps[0].middle)).toEqual([0.085, 0.185, 0.115, 0.215])
    expect(view.underbumps[0].outer).toEqual(view.underbumps[0].middle)
  })

  it('the square size is set for the design, refused where the UBM square would reach into a corner zone', () => {
    const doc = withBumps([bump('B1', -2.25, 0)]) // 250 µm from the chip's left edge, in the middle: no zone near
    expect(setBumpPads(doc, { middle: 0.06 }).doc.bump_pads).toEqual({ middle: 0.06 })
    expect(setBumpPads({ ...doc, bump_pads: { middle: 0.03, outer: 0.05 } }, { middle: 0.036 }).doc.bump_pads).toEqual({ middle: 0.036 }) // an unknown `outer` key is dropped on the next set
    const corner = withBumps([bump('B1', -2.235, -1.235)]) // its 30 µm square touches the corner zone, corner to corner
    expect(bumpProblemsOf(corner).size).toBe(0)
    expect(setBumpPads(corner, { middle: 0.036 }).error).toMatch(/corner zones/)
    expect(setBumpPads(corner, { middle: 0 }).error).toMatch(/positive/)
    expect(buildKey(setBumpPads(doc, { middle: 0.06 }).doc)).not.toBe(buildKey(doc)) // a new build
  })

  it('the gap is between the circles: neighbors 40 µm apart are fine though their 50 µm squares overlap', () => {
    expect(bumpProblemsOf(withBumps([bump('B1', 0, 0), bump('B2', 0.04, 0)], { bump_pads: { middle: 0.05 } })).size).toBe(0)
  })
})

describe('the 3D view', () => {
  it('draws the underbump plates of the build, and not the bumps\' shapes as the chip\'s metal', () => {
    const design = {
      chips: [{ name: 'chip1', size: [2, 2], offset: [0, 0], z_bottom: -0.5, z_top: 0, z_face: 0, flipped: false }],
      shapes: [
        { chip: 'chip1', component: 'Q', polygons: [[[[0, 0], [1, 0], [1, 1]]]] },
        { chip: 'chip1', component: 'B1', fixture: 'B1', element: 'bump', polygons: [[[[0, 0], [1, 0], [1, 1]]]] },
      ],
      underbumps: [{ owner: 'G1', members: ['B1', 'B2'], chip: 'chip1', middle: [0, 0, 0.1, 0.03], outer: [-0.005, -0.005, 0.105, 0.035], z: 0 }],
    }
    const plan = scenePlan(design)
    expect(plan.chips[0].metal).toHaveLength(1)
    expect(plan.underbumps).toEqual([expect.objectContaining({ owner: 'G1', outer: [-0.005, -0.005, 0.105, 0.035], z: 0 })])
  })
})

describe('merged underbumps', () => {
  const three = () => withBumps([bump('B1', 0, 0), bump('B2', 0.05, 0), bump('B3', 0.05, 0.1), bump('B4', 1, 0)])

  it('a selection of bumps merges into one rectangle around their squares; each keeps its circle', () => {
    const r = mergeUnderbumps(three(), ['B1', 'B2', 'B3'])
    expect(r.id).toBe('G1')
    expect(r.doc.bump_groups).toEqual([{ id: 'G1', members: ['B1', 'B2', 'B3'] }])
    expect(groupOfBump(r.doc, 'B2').id).toBe('G1')
    const shapes = bumpShapesIn(r.doc, 'chip1')
    expect(shapes.map((s) => s.id)).toEqual(['G1:underbump', 'B4:underbump', 'B1:bump', 'B2:bump', 'B3:bump', 'B4:bump'])
    expect(rounded(shapes[0].polygons[0][0].flat())).toEqual([-0.015, -0.015, 0.065, -0.015, 0.065, 0.115, -0.015, 0.115])
    // merging B4 with a member joins it to that group
    const more = mergeUnderbumps(r.doc, ['B3', 'B4'])
    expect(more.doc.bump_groups).toEqual([{ id: 'G1', members: ['B1', 'B2', 'B3', 'B4'] }])
  })

  it('is refused for fewer than two bumps, bumps on different chips, or a rectangle that reaches into a corner zone', () => {
    expect(mergeUnderbumps(three(), ['B1']).error).toMatch(/two bumps/)
    const two = { ...applyPreset(flip(), 'interposer'), fixtures: [bump('B1', 0, 0), bump('B2', 0.1, 0, { chip: 'chip2' })] }
    expect(mergeUnderbumps(two, ['B1', 'B2']).error).toMatch(/same chip/)
    const far = withBumps([bump('B1', -2.25, -1.0), bump('B2', -2.0, -1.25)]) // each clear alone; together they cover the corner
    expect(bumpProblemsOf(far).size).toBe(0)
    const r = mergeUnderbumps(far, ['B1', 'B2'])
    expect(r.error).toMatch(/corner zones/)
    expect(r.doc).toBe(far)
  })

  it('unmerge splits the group again; deleting all but one member dissolves it', () => {
    const merged = mergeUnderbumps(three(), ['B1', 'B2', 'B3']).doc
    expect(unmergeUnderbumps(merged, ['B2']).bump_groups).toBeUndefined()
    expect(removeMarkers(merged, ['B3']).bump_groups).toEqual([{ id: 'G1', members: ['B1', 'B2'] }])
    expect(removeMarkers(merged, ['B2', 'B3']).bump_groups).toBeUndefined()
    // a member put on another chip leaves the group
    const tall = mergeUnderbumps({ ...applyPreset(flip(), 'interposer'), fixtures: [bump('B1', 0, 0), bump('B2', 0.1, 0)] }, ['B1', 'B2']).doc
    expect(updateFixture(tall, 'B2', { chip: 'chip2' }).bump_groups).toBeUndefined()
    expect(tidyGroups([{ id: 'G1', members: ['B1', 'B1', 'X'] }], [bump('B1', 0, 0)])).toEqual([])
  })

  it('a group\'s margins grow its rectangle on each side; never below the squares, never into a corner zone', () => {
    // the flip chip (4 x 2.4 mm) has a corner zone at x -2 .. -1.75, y -1.2 .. -0.95
    const merged = mergeUnderbumps(withBumps([bump('B1', -1.5, -0.8), bump('B2', -1.5, -0.7)]), ['B1', 'B2']).doc
    const wide = setGroupMargins(merged, 'G1', { margin_x: 0.01 })
    expect(wide.doc.bump_groups).toEqual([{ id: 'G1', members: ['B1', 'B2'], margin_x: 0.01 }])
    const [u] = underbumpRects(wide.doc.fixtures, wide.doc.bump_groups, padsOf(wide.doc))
    expect(rounded(u.middle)).toEqual([-1.525, -0.815, -1.475, -0.685])
    expect(u.outer).toEqual(u.middle)
    expect(rounded(chipView(wide.doc, { chips: [], shapes: [] }, 'chip1').underbumps[0].outer)).toEqual([-1.525, -0.815, -1.475, -0.685])
    // the margins stay with the group: a member moved, another bump merged in
    expect(updateFixture(wide.doc, 'B2', { y: -0.65 }).bump_groups[0].margin_x).toBe(0.01)
    expect(mergeUnderbumps({ ...wide.doc, fixtures: [...wide.doc.fixtures, bump('B3', -1.4, -0.7)] }, ['B2', 'B3']).doc.bump_groups)
      .toEqual([{ id: 'G1', members: ['B1', 'B2', 'B3'], margin_x: 0.01 }])
    // back to 0: tight again, and the key is gone
    expect(setGroupMargins(wide.doc, 'G1', { margin_x: 0 }).doc.bump_groups).toEqual([{ id: 'G1', members: ['B1', 'B2'] }])
    expect(setGroupMargins(merged, 'G1', { margin_y: -0.001 }).error).toMatch(/smaller than the squares/)
    const zone = setGroupMargins(merged, 'G1', { margin_x: 0.3, margin_y: 0.19 })
    expect(zone.error).toMatch(/corner zones/)
    expect(zone.doc).toBe(merged)
    expect(setGroupMargins(merged, 'G9', { margin_x: 0.01 }).error).toMatch(/not a merged/)
    expect(tidyGroups([{ id: 'G1', members: ['B1', 'B2'], margin_y: 0.02, margin_x: 0 }], merged.fixtures)).toEqual([{ id: 'G1', members: ['B1', 'B2'], margin_y: 0.02 }])
  })

  it('moving a member moves its rectangle; a move that takes the rectangle into a corner zone is refused', () => {
    // the flip chip (4 x 2.4 mm) has a corner zone at x -2 .. -1.75, y -1.2 .. -0.95
    const merged = mergeUnderbumps(withBumps([bump('B1', -1.5, -0.8), bump('B2', -1.5, -0.7)]), ['B1', 'B2']).doc
    expect(merged.bump_groups).toHaveLength(1)
    const moved = updateFixtureChecked(merged, 'B2', { y: -0.6 })
    expect(rounded(underbumpRects(moved.doc.fixtures, moved.doc.bump_groups, padsOf(moved.doc))[0].outer)).toEqual([-1.515, -0.815, -1.485, -0.585])
    expect(updateFixtureChecked(merged, 'B1', { x: -1.85, y: -1.05 }).error).toMatch(/corner of Level 2/)
    // only B2 moved, but the group's rectangle would reach from B1 into the corner: refused too
    const near = updateFixtureChecked(merged, 'B1', { x: -1.7, y: -1.1 })
    expect(near.error).toBeUndefined()
    expect(updateFixtureChecked(withBumps([bump('B1', -1.7, -1.1), bump('B2', -1.9, -0.9)]), 'B2', { x: -1.9 }).error).toBeUndefined() // alone: clear
    expect(updateFixtureChecked(near.doc, 'B2', { x: -1.9, y: -0.9 }).error).toMatch(/corner zones/)
    // the whole group moved together
    const r = moveBumps(merged, ['B1', 'B2'], 0.1, 0)
    expect(r.doc.fixtures.map((f) => f.x)).toEqual([-1.4, -1.4])
    expect(moveBumps(merged, ['B1', 'B2'], -0.35, -0.25).error).toMatch(/corner zones/)
  })
})
