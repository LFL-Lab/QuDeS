import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addInstance, buildKey, emptyDoc } from './layoutDoc.js'
import {
  chipLabel, addChip, addFixture, addFixtures, addHoles, applyPreset, bumpProblemsOf, copyMarkers, rotateMarkers, stackOf, chipOfInstance, chipView, colorOfChip, fillGrid, isStacked, latticePoints, moveChip, removeChip, removeFixture, removeMarkers, setInstanceChip, toLocal,
  toShared, updateChip, updateFixture, zLayout, applyStackParts, followStackParts, FIXTURE_SHAPE, FIXTURE_SIZE, fixtureExtrasIn, hardstopGridIn, hardstopPositions, nearestHardstopPosition, placeDefaults,
  PART_CLEARANCE, PART_STATE, chipsMissing, clearanceOf, partShaped, placeMissing, placeOf, setHardstopClearance, ubmOf,
} from './stackDoc.js'
import { BUMP_LAYERS, BUMP_PADS, setBumpRules } from './bumpRules.js'
import { bumpRulesOf, setFoundries } from './foundry.js'

// Every size of a stack is the user's (none built in); these are illustrative: substrates 0.5 / 0.45 mm thick, a 12 µm gap,
// 25 µm round bumps on 34 µm UBM squares, 80 µm square hardstops with a 120 µm clearance, 6 µm square flux holes.
const B = { size: 0.025, shape: 'round' }
const H = { size: 0.08, shape: 'square' }
const HOLE = { size: 0.006, shape: 'square' }
const sized = (doc) => ({
  ...doc,
  stack: doc.stack.map((c, i) => ({ ...c, thickness: i ? 0.45 : 0.5, gap: i ? 0.012 : 0 })),
  bump_pads: { middle: 0.034 },
  hardstop_clearance: 0.12,
})
// no IndiumBump / HardStop drawn (module state: reset before every test)
beforeEach(() => applyStackParts({ bump: {}, hardstop: {} }))

const plain = () => {
  let doc = emptyDoc('metal', 'demo', 'none') // no foundry: a 5 x 3 mm chip, stacks worked out from it
  doc = addInstance(doc, 'TransmonPocket').doc
  return doc
}
const flip = () => {
  const doc = sized(applyPreset(plain(), 'flip'))
  return addInstance(doc, 'LaunchpadWirebond', 'chip2').doc
}

describe('a stack of chips in the document', () => {
  it('a plain document is not stacked and has none of the keys', () => {
    const doc = plain()
    expect(isStacked(doc)).toBe(false)
    expect('stack' in doc || 'fixtures' in doc).toBe(false)
    expect(chipOfInstance(doc, doc.instances[0])).toBeNull()
  })

  it('the interposer preset takes the sizes and thicknesses of the profile chips, else sizes from the current chip', () => {
    const sizes = [{ size_x: 8, size_y: 6, thickness: 0.4 }, { size_x: 7, size_y: 5, thickness: 0.2 }, { size_x: 4, size_y: 3 }]
    const doc = applyPreset(plain(), 'interposer', sizes)
    expect(doc.stack.map((c) => [c.size_x, c.size_y, c.thickness])).toEqual([[8, 6, 0.4], [7, 5, 0.2], [4, 3, null]])
    expect(applyPreset(plain(), 'interposer').stack.map((c) => [c.size_x, c.size_y])).toEqual([[5, 3], [4.5, 2.7], [3.5, 2.1]])
  })

  it('the flip chip preset puts a face-down chip over the carrier, the components staying on the carrier', () => {
    const doc = applyPreset(plain(), 'flip')
    expect(doc.stack.map((c) => [c.id, c.flipped])).toEqual([['chip1', false], ['chip2', true]])
    // the thickness and the gap (the bump height) are the user's: none filled in
    expect(doc.stack.map((c) => [c.thickness, c.gap])).toEqual([[null, 0], [null, null]])
    expect(applyPreset(plain(), 'interposer').stack.map((c) => [c.thickness, c.gap])).toEqual([[null, 0], [null, null], [null, null]])
    expect(doc.instances.map((i) => i.chip)).toEqual(['chip1'])
    expect(doc.chip).toEqual({ size_x: 5, size_y: 3 })
  })

  it('a chip is called by its level, which follows it when the stack is reordered; a name of its own comes after it', () => {
    let doc = applyPreset(plain(), 'interposer')
    doc = updateChip(doc, 'chip3', { name: 'qubits' })
    expect(['chip1', 'chip2', 'chip3'].map((id) => chipLabel(doc, id))).toEqual(['Level 1', 'Level 2', 'Level 3 · qubits'])
    doc = moveChip(doc, 'chip3', -1)
    expect(['chip1', 'chip2', 'chip3'].map((id) => chipLabel(doc, id))).toEqual(['Level 1', 'Level 3', 'Level 2 · qubits'])
    // a chip named after its id has no name of its own
    expect(chipLabel({ ...doc, stack: doc.stack.map((c) => ({ ...c, name: c.id })) }, 'chip1')).toBe('Level 1')
    // a blank name is no name; any other name is shown after the level
    const named = { stack: [{ id: 'chip1', name: 'Carrier' }, { id: 'chip2', name: 'Flip chip' }] }
    expect(chipLabel(named, 'chip1')).toBe('Level 1 · Carrier')
    expect(chipLabel(named, 'chip2')).toBe('Level 2 · Flip chip')
    expect(chipLabel({ stack: [{ id: 'chip1', name: '  ' }] }, 'chip1')).toBe('Level 1')
  })

  it('the interposer preset has three chips and the single preset takes the stack away again', () => {
    const doc = applyPreset(plain(), 'interposer')
    expect(doc.stack.map((c) => chipLabel(doc, c.id))).toEqual(['Level 1', 'Level 2', 'Level 3']) // by level, no names
    const back = applyPreset(doc, 'single')
    expect('stack' in back || 'fixtures' in back).toBe(false)
    expect(back.instances.every((i) => !('chip' in i))).toBe(true)
  })

  it('adds a chip on top, turning a single chip into a stack of two', () => {
    const { doc, id } = addChip(plain())
    expect(id).toBe('chip2')
    expect(doc.stack.map((c) => c.id)).toEqual(['chip1', 'chip2'])
    expect(doc.stack[1].flipped).toBe(true)
    expect(doc.instances[0].chip).toBe('chip1')
    expect(addChip(doc).doc.stack.map((c) => [c.id, c.flipped])).toEqual([['chip1', false], ['chip2', true], ['chip3', false]])
    expect(doc.stack.map((c) => [c.thickness, c.gap])).toEqual([[null, 0], [null, null]]) // the user's to type
  })

  it('the bottom chip is the document chip', () => {
    const doc = updateChip(flip(), 'chip1', { size_x: 6, size_y: 4 })
    expect(doc.chip).toEqual({ size_x: 6, size_y: 4 })
  })

  it('removing a chip takes its components, their connections and its fixtures; one chip left is no stack', () => {
    let doc = flip()
    doc = addFixture(doc, 'bump', 0, 0, null, B).doc
    const gone = removeChip(doc, 'chip2')
    expect(gone.instances.map((i) => i.id)).toEqual(['TP1'])
    expect('stack' in gone || 'fixtures' in gone).toBe(false)
    const three = sized(applyPreset(plain(), 'interposer'))
    const withB = addFixture(three, 'bump', 0, 0, 'chip2', B).doc
    expect(removeChip(withB, 'chip3').fixtures).toBeUndefined() // chip2 is the top now: nothing stands on it that reaches higher
    expect(removeChip(withB, 'chip1').fixtures).toHaveLength(1) // chip2 still has chip3 above it
  })

  it('moves a chip up and down; the new bottom chip sets the size', () => {
    const doc = moveChip(flip(), 'chip2', -1)
    expect(doc.stack.map((c) => c.id)).toEqual(['chip2', 'chip1'])
    expect(doc.chip).toEqual({ size_x: 4, size_y: 2.4 })
    expect(doc.stack[0].gap).toBe(0)
    expect(moveChip(doc, 'chip2', -1)).toBe(doc)
  })

  it('moves a component to another chip unless it is connected', () => {
    const doc = flip()
    const moved = setInstanceChip(doc, 'TP1', 'chip2')
    const tp = moved.doc.instances.find((i) => i.id === 'TP1')
    expect(tp.chip).toBe('chip2')
    // where it was over the stack: the same place in the shared frame, in the new chip's (mirrored) frame
    const before = doc.instances.find((i) => i.id === 'TP1')
    const c1 = doc.stack.find((c) => c.id === (before.chip ?? doc.stack[0].id))
    const c2 = doc.stack.find((c) => c.id === 'chip2')
    expect(toShared(c2, [tp.x, tp.y]).map((v) => Math.round(v * 1e6) / 1e6)).toEqual(toShared(c1, [before.x, before.y]).map((v) => Math.round(v * 1e6) / 1e6))
    expect(typeof moved.outside).toBe('boolean')
    // onto the face-down chip: mirrored back and turned 180 - its angle, so it looks the same from the top of the stack
    expect([tp.rotation, tp.mirror]).toEqual([(((180 - (before.rotation ?? 0)) % 360) + 360) % 360, !before.mirror])
    const back = setInstanceChip(moved.doc, 'TP1', before.chip ?? doc.stack[0].id).doc.instances.find((i) => i.id === 'TP1')
    expect([back.x, back.y, back.rotation, back.mirror]).toEqual([before.x, before.y, before.rotation ?? 0, Boolean(before.mirror)])
    const joined = { ...doc, connections: [{ id: 'c1', a: { instance: 'TP1', port: 'a' }, b: { instance: 'LW1', port: 'tie' }, kind: 'route', params: {} }] }
    expect(setInstanceChip(joined, 'TP1', 'chip2').error).toMatch(/connected/)
  })

  it('the build key changes with the stack and the fixtures', () => {
    const doc = flip()
    expect(buildKey(doc)).not.toBe(buildKey(plain()))
    expect(buildKey(addFixture(doc, 'bump', 0, 0, null, B).doc)).not.toBe(buildKey(doc))
  })
})

describe('frames and heights', () => {
  const flipped = { flipped: true, dx: 0.5, dy: 0.1 }
  const up = { flipped: false, dx: 0.5, dy: 0.1 }

  it('a flipped chip is the mirror image about y, the others are shifted', () => {
    expect(toShared(up, [1, 2])).toEqual([1.5, 2.1])
    expect(toShared(flipped, [1, 2])).toEqual([-0.5, 2.1])
    for (const c of [up, flipped]) expect(toLocal(c, toShared(c, [0.3, -0.7]))).toEqual([expect.closeTo(0.3), expect.closeTo(-0.7)])
  })

  it('heights: the face of the bottom chip is z = 0, a flipped chip has its face down', () => {
    const z = zLayout(flip().stack)
    expect(z[0]).toEqual({ id: 'chip1', z_bottom: -0.5, z_top: 0, z_face: 0 }) // the thicknesses typed: 0.5 and 0.45 mm
    expect(z[1].z_bottom).toBeCloseTo(0.012)
    expect(z[1].z_face).toBeCloseTo(0.012)
    expect(z[1].z_top).toBeCloseTo(0.462)
    // a chip with no thickness typed yet is drawn flat until it has one
    expect(zLayout(applyPreset(plain(), 'flip').stack).map((c) => c.z_top - c.z_bottom)).toEqual([0, 0])
  })
})

describe('fixtures', () => {
  it('bumps and hardstops stand on a chip below another, and are edited and removed', () => {
    let doc = flip()
    const b = addFixture(doc, 'bump', 1, 0.5, null, B)
    doc = b.doc
    expect(doc.fixtures[0]).toMatchObject({ id: 'B1', kind: 'bump', shape: 'round', x: 1, y: 0.5, size: 0.025, chip: 'chip1' })
    const h = addFixture(doc, 'hardstop', -1, 0.5, null, H)
    expect(h.doc.fixtures[1]).toMatchObject({ id: 'H1', shape: 'square', size: 0.08 })
    expect(addFixture(doc, 'hardstop', -1, 0.5).error).toBe("Set the hardstop's size and shape first.")
    doc = updateFixture(h.doc, 'B1', { size: 0.05 })
    expect(doc.fixtures[0].size).toBe(0.05)
    expect(removeFixture(removeFixture(doc, 'B1'), 'H1').fixtures).toBeUndefined()
  })

  it('there is nothing to join in a single chip', () => {
    const r = addFixture(plain(), 'bump', 0, 0)
    expect(r.id).toBeUndefined()
    expect('fixtures' in r.doc).toBe(false)
  })
})

describe('what the canvas shows of one chip', () => {
  const square = (x0, y0, x1, y1) => [[[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]]
  const design = {
    bounds: [-9, -9, 9, 9],
    chips: [{ name: 'chip1', bounds: [-2.5, -1.5, 2.5, 1.5] }, { name: 'chip2', bounds: [-2, -1.2, 2, 1.2] }],
    shapes: [
      { id: 's1', component: 'TP1', chip: 'chip1', polygons: square(0, 0, 1, 1) },
      { id: 's2', component: 'LW1', chip: 'chip2', polygons: square(0, 0, 1, 1) },
      { id: 's3', component: 'LW1', chip: 'chip2', subtract: true, polygons: square(0, 0, 2, 2) },
    ],
    ground: [{ chip: 'chip1', layer: 1, polygons: [] }, { chip: 'chip2', layer: 1, polygons: [] }],
  }

  it('is the document as it was for a single chip', () => {
    const doc = plain()
    expect(chipView(doc, design, 'x')).toEqual({ doc, design, xray: [], fixtures: [], mirrored: false, color: null })
  })

  it('has the chip\'s components, its drawing and its own bounds', () => {
    const doc = flip()
    const v = chipView(doc, design, 'chip2')
    expect(v.doc.instances.map((i) => i.id)).toEqual(['LW1'])
    expect(v.doc.chip).toEqual({ size_x: 4, size_y: 2.4 })
    expect(v.design.shapes.map((s) => s.id)).toEqual(['s2', 's3'])
    expect(v.design.ground).toHaveLength(1)
    expect(v.design.bounds).toEqual([-2, -1.2, 2, 1.2])
  })

  it('shows the metal of the other chips mirrored into this chip\'s frame (x-ray)', () => {
    const doc = flip() // chip2 is flipped, no offset: its x runs the other way
    const v = chipView(doc, design, 'chip2')
    expect(v.xray).toHaveLength(1)
    expect(v.xray[0]).toMatchObject({ chip: 'chip1', label: 'Level 1' })
    expect(v.xray[0].metal).toHaveLength(1) // metal only, not the cut-outs
    const xs = v.xray[0].metal[0][0][0].map((p) => p[0])
    expect(xs).toEqual([0, -1, -1, 0]) // chip1's x in 0..1 is -1..0 seen from the flipped chip
    expect(v.xray[0].outline[0]).toEqual([2.5, -1.5])
    const other = chipView(doc, design, 'chip1')
    expect(other.xray[0].metal[0][0][0].map((p) => p[0])).toEqual([0, -1, -1, 0]) // and the same the other way round
  })

  it('a chip\'s own view and the x-ray of it draw one ground: the built one, fillets and patches in', () => {
    const ring = [[0, 0], [0.4, 0], [0.4, 0.1], [0.1, 0.1], [0.1, 0.4], [0, 0.4]] // a step, as a fillet fill leaves it
    const built = { ...design, ground: [{ chip: 'chip1', layer: 1, polygons: [] }, { chip: 'chip2', layer: 1, polygons: [[ring]] }] }
    const own = chipView(flip(), built, 'chip2').design.ground
    const seen = chipView(flip(), built, 'chip1').xray[0].ground
    expect(own.map((g) => g.polygons)).toHaveLength(1)
    // chip2 is flipped with no offset: its (x, y) is (-x, y) in chip1's frame
    expect(seen).toEqual(own.map((g) => g.polygons.map((poly) => poly.map((r) => r.map(([x, y]) => [-x + 0, y])))))
  })

  it('keeps the other chip\'s junction metal apart from its base metal', () => {
    const square = [[[0, 0], [1, 0], [1, 1], [0, 1]]]
    const withJJ = { ...design, shapes: [...design.shapes, { id: 'j', component: 'JC1', chip: 'chip1', kind: 'junction', polygons: [square] }] }
    const v = chipView(flip(), withJJ, 'chip2')
    expect(v.xray[0].metal).toHaveLength(1)
    expect(v.xray[0].junctions).toHaveLength(1)
  })

  it('has the fixtures in this chip\'s frame', () => {
    const doc = addFixture(flip(), 'bump', 1, 0.5, null, B).doc
    expect(chipView(doc, design, 'chip1').fixtures[0]).toMatchObject({ id: 'B1', lx: 1, ly: 0.5 })
    expect(chipView(doc, design, 'chip2').fixtures[0]).toMatchObject({ id: 'B1', lx: -1, ly: 0.5 })
  })
})

describe('grids of bumps, hardstops and flux holes', () => {
  // the flip chip (4 x 2.4 mm, face down) over the carrier (5 x 3 mm), both centered
  const stackDoc = () => sized(applyPreset(plain(), 'flip'))
  const noBuild = { shapes: [] }
  const grid = { pitchX: 0.5, pitchY: 0.5, margin: 0.2, clearance: 0 }

  it('bumps fill where the two chips overlap, inside the edge margin, and a second fill adds nothing', () => {
    const doc = stackDoc()
    const r = fillGrid(doc, noBuild, { kind: 'bump', on: 'chip1', ...grid, ...B })
    expect(r.error).toBeUndefined()
    // overlap 4 x 2.4 mm, less 0.2 at the edges: 3.6 x 2.0 -> 8 x 5 points
    expect(r.ids).toHaveLength(40)
    expect(r.doc.fixtures.every((f) => f.kind === 'bump' && f.chip === 'chip1' && Math.abs(f.x) <= 1.8 && Math.abs(f.y) <= 1.0)).toBe(true)
    expect(fillGrid(r.doc, noBuild, { kind: 'bump', on: 'chip1', ...grid, ...B }).ids).toHaveLength(0)
    // every size is the user's: one missing is said, nothing placed
    expect(fillGrid(doc, noBuild, { kind: 'bump', on: 'chip1', ...grid })).toEqual({ error: 'Set the size, shape first.' })
    expect(fillGrid(doc, noBuild, { kind: 'bump', on: 'chip1', ...B, pitchX: 0.5 }).error).toBe('Set the center spacing, distance from edge, gap to structures first.')
    expect(fillGrid({ ...doc, bump_pads: undefined }, noBuild, { kind: 'bump', on: 'chip1', ...grid, ...B }).error).toBe('Set the UBM square first.')
  })

  it('in a drawn area of the flipped chip (its own, mirrored frame), keeping clear of its structures', () => {
    const doc = stackDoc()
    // a pad on the flip chip at x 0.2..0.6 of its own frame = -0.6..-0.2 in the shared one
    const design = { shapes: [{ chip: 'chip2', polygons: [[[[0.2, -0.2], [0.6, -0.2], [0.6, 0.2], [0.2, 0.2]]]] }] }
    const r = fillGrid(doc, design, { kind: 'bump', on: 'chip1', area: [0, -0.5, 1, 0.5], frame: 'chip2', pitchX: 0.2, pitchY: 0.2, margin: 0, clearance: 0, ...B })
    const xs = [...new Set(r.doc.fixtures.map((f) => f.x))].sort((a, b) => a - b)
    expect(xs.every((x) => x <= 0 && x >= -1)).toBe(true) // the area is on the other side in the shared frame
    expect(r.doc.fixtures.some((f) => f.x < -0.2 && f.x > -0.6 && Math.abs(f.y) < 0.2)).toBe(false) // not on the pad
    expect(r.skipped).toBeGreaterThan(0)
  })

  it('flux holes go in a chip\'s ground in its own frame - also on a single chip - and are removed with the others', () => {
    let doc = plain()
    const holes = { pitchX: 0.05, pitchY: 0.05, margin: 0, clearance: 0, ...HOLE }
    let r = fillGrid(doc, noBuild, { kind: 'hole', on: null, area: [-0.1, -0.1, 0.1, 0.1], ...holes })
    expect(r.ids).toHaveLength(25)
    expect(r.doc.flux_holes[0]).toMatchObject({ id: 'F1', chip: null, size: 0.006, shape: 'square' })
    expect(fillGrid(doc, noBuild, { kind: 'hole', on: null, ...holes, shape: null }).error).toBe('Set the shape first.')
    doc = r.doc
    // stacking keeps them on the bottom chip; the flip chip gets its own
    doc = applyPreset(doc, 'flip')
    expect(doc.flux_holes.every((h) => h.chip === 'chip1')).toBe(true)
    r = fillGrid(doc, noBuild, { kind: 'hole', on: 'chip2', area: [0, 0, 0.1, 0.1], ...holes })
    expect(r.ids[0]).toBe('F26')
    doc = r.doc
    expect(chipView(doc, null, 'chip2').fixtures.filter((m) => m.kind === 'hole')).toHaveLength(r.ids.length)
    doc = addFixtures(doc, 'hardstop', [[0, 0]], 'chip1', H).doc
    doc = removeMarkers(doc, ['F1', 'F26', 'H1'])
    expect(doc.flux_holes.map((h) => h.id)).not.toContain('F1')
    expect(doc.fixtures).toBeUndefined()
    // removing the flip chip takes its holes
    expect(removeChip(doc, 'chip2').flux_holes.every((h) => h.chip === null)).toBe(true)
  })

  it('seen from the top, a face-down chip is mirrored; its metal is drawn in its color', () => {
    const doc = stackDoc()
    expect(chipView(doc, null, 'chip2', { topDown: true })).toMatchObject({ mirrored: true, color: colorOfChip(doc, 'chip2') })
    expect(chipView(doc, null, 'chip2').mirrored).toBe(false)
    expect(chipView(doc, null, 'chip1', { topDown: true }).mirrored).toBe(false)
  })
})

describe('copyMarkers (Ctrl+C / Ctrl+V of bumps, hardstops and flux holes)', () => {
  it('copies each moved by the offset on its own chip with its size and shape, bumps under the bump rules', () => {
    let doc = applyPreset(emptyDoc('metal'), 'flip')
    const chip = stackOf(doc)[0].id
    doc = addFixtures(doc, 'bump', [[0, 0], [0.1, 0]], chip, B).doc
    doc = addFixtures(doc, 'hardstop', [[0.5, 0.5]], chip, H).doc
    doc = addHoles(doc, chip, [[1, 1]], HOLE).doc
    const ids = [...doc.fixtures.map((f) => f.id), ...doc.flux_holes.map((h) => h.id)]
    const r = copyMarkers(doc, ids, [0.2, -0.2])
    expect(r.ids).toHaveLength(4)
    const byId = (id) => [...r.doc.fixtures, ...r.doc.flux_holes].find((m) => m.id === id)
    const copies = r.ids.map(byId)
    expect(copies.map((m) => [m.x, m.y])).toEqual(expect.arrayContaining([[0.2, -0.2], [0.3, -0.2], [0.7, 0.3], [1.2, 0.8]]))
    expect(copies.every((m) => m.chip === chip)).toBe(true)
    // a copy right on top of its original breaks the bump gap: it is kept all the same, and flagged
    const same = copyMarkers(doc, [doc.fixtures[0].id], [0, 0])
    expect(same.ids).toHaveLength(1)
    expect(bumpProblemsOf(same.doc).has(same.ids[0])).toBe(true)
  })

  it('bumps copied from a merged group are merged again, as a new group with the same margins', () => {
    let doc = applyPreset(emptyDoc('metal'), 'flip')
    const chip = stackOf(doc)[0].id
    doc = addFixtures(doc, 'bump', [[0, 0], [0.1, 0], [0.3, 0]], chip, B).doc
    const [a, b, c] = doc.fixtures.map((f) => f.id)
    doc = { ...doc, bump_groups: [{ id: 'G1', members: [a, b], margin_x: 0.01 }] }
    const r = copyMarkers(doc, [a, b, c], [0, 0.2])
    const [ca, cb, cc] = r.ids
    expect(r.doc.bump_groups).toEqual([{ id: 'G1', members: [a, b], margin_x: 0.01 }, expect.objectContaining({ id: 'G2', members: [ca, cb], margin_x: 0.01 })])
    expect(r.doc.bump_groups.some((g) => g.members.includes(cc))).toBe(false) // it was not merged: its copy is not either
    // one member alone is not a group
    expect(copyMarkers(doc, [a], [0, 0.2]).doc.bump_groups).toHaveLength(1)
  })
})

describe('rotateMarkers (R / Shift+R on bumps, hardstops and flux holes)', () => {
  it('turns them a quarter turn about their middle; a merged group turns whole, its margins swapped', () => {
    let doc = applyPreset(emptyDoc('metal'), 'flip')
    const chip = stackOf(doc)[0].id
    doc = addFixtures(doc, 'bump', [[0, 0], [0, 0.1], [0.4, 0]], chip, B).doc
    const [a, b, c] = doc.fixtures.map((f) => f.id)
    doc = { ...doc, bump_groups: [{ id: 'G1', members: [a, b], margin_x: 0.01 }] }
    // only `a` picked: its group comes along; the middle of a, b is (0, 0.05)
    const r = rotateMarkers(doc, [a], 90)
    const at = (id) => { const f = r.doc.fixtures.find((x) => x.id === id); return [f.x, f.y] }
    expect(at(a)).toEqual([0.05, 0.05])
    expect(at(b)).toEqual([-0.05, 0.05])
    expect(at(c)).toEqual([0.4, 0]) // not picked, not in the group
    expect(r.doc.bump_groups[0]).toEqual({ id: 'G1', members: [a, b], margin_y: 0.01 })
    expect(rotateMarkers(r.doc, [a], -90).doc.fixtures.find((x) => x.id === a)).toMatchObject({ x: 0, y: 0 })
  })
})

describe('a pin on the facing chip', () => {
  it('goes right under a component seen from the top: the same place of the stack, in the other chip\'s (mirrored) frame', async () => {
    const { addPinAt, PIN_COMPONENT } = await import('./stackDoc.js')
    const c = (id, flipped, dx = 0) => ({ id, name: id, size_x: 5, size_y: 5, thickness: 0.5, material: 'silicon', flipped, dx, dy: 0, gap: 0.012 })
    const doc = { tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 5 }, stack: [c('c1', false), c('c2', true, 0.2)], instances: [], connections: [] }
    const r = addPinAt(doc, 'c1', [0.5, 0.3], 'c2', { width: '12um', gap: '7um' })
    const pin = r.doc.instances.find((i) => i.id === r.id)
    expect(pin).toMatchObject({ component: PIN_COMPONENT, chip: 'c2', x: -0.3, y: 0.3 }) // x_c2 = dx - x_shared = 0.2 - 0.5
    expect(pin.params).toEqual({ width: '12um', gap: '7um' }) // the pin's CPW: the user's
  })
})

describe('the predetermined bump grid (doc.bump_grid)', () => {
  // the flip chip (4 x 2.4 mm) over the carrier (5 x 3 mm), both centered; a 120 um grid through (0.03, 0.03) (the user's)
  const gridDoc = () => ({ ...sized(applyPreset(plain(), 'flip')), bump_grid: { pitch: 0.12, x: 0.03, y: 0.03 } })
  const noBuild = { shapes: [] }
  const onGrid = (v) => Math.abs((v - 0.03) / 0.12 - Math.round((v - 0.03) / 0.12)) < 1e-6

  it('latticePoints are the grid points in a rectangle, whatever its corner', () => {
    expect(latticePoints([0.01, 0.01, 0.26, 0.16], { pitch: 0.12, x: 0.03, y: 0.03 })).toEqual([[0.03, 0.03], [0.15, 0.03], [0.03, 0.15], [0.15, 0.15]])
    expect(latticePoints([0.04, 0.04, 0.14, 0.14], { pitch: 0.12, x: 0.03, y: 0.03 })).toEqual([])
  })

  it('an area gets bumps on the grid points only - the spacing fields are not used', () => {
    const r = fillGrid(gridDoc(), noBuild, { kind: 'bump', on: 'chip1', area: [0.01, 0.01, 0.49, 0.29], useGrid: true, pitchX: 0.5, margin: 0, clearance: 0, ...B })
    expect(r.error).toBeUndefined()
    expect(r.ids).toHaveLength(12) // x 0.03 .. 0.39, y 0.03 .. 0.27
    expect(r.doc.fixtures.every((f) => onGrid(f.x) && onGrid(f.y))).toBe(true)
  })

  it('the conflict regions still hold: no bump in a corner zone, near a structure or near a bump already there', () => {
    // a made-up foundry's bump rules: a 25 um gap and 250 um corner zones
    setFoundries([{ id: 'example', label: 'Example', chip: { size_x: 6, size_y: 6 }, bump_rules: { min_gap_um: 25, corner_zone_um: 250 } }])
    setBumpRules(bumpRulesOf('example'))
    // a structure over the grid point (0.27, 0.15), and a bump already near (0.03, 0.03)
    const design = { shapes: [{ chip: 'chip1', polygons: [[[[0.24, 0.12], [0.3, 0.12], [0.3, 0.18], [0.24, 0.18]]]] }] }
    const doc = { ...gridDoc(), fixtures: [{ id: 'B1', kind: 'bump', shape: 'round', size: 0.015, x: 0.0302, y: 0.0298, chip: 'chip1' }] }
    const r = fillGrid(doc, design, { kind: 'bump', on: 'chip1', area: [0.01, 0.01, 0.29, 0.19], useGrid: true, margin: 0, clearance: 0.01, ...B })
    const at = r.doc.fixtures.filter((f) => f.id !== 'B1').map((f) => [f.x, f.y])
    expect(at).not.toContainEqual([0.27, 0.15])
    expect(at.some(([x, y]) => Math.hypot(x - 0.03, y - 0.03) < 0.01)).toBe(false)
    expect(at).toContainEqual([0.15, 0.03])
    // the whole overlap: nothing in the corner zones of either chip
    const all = fillGrid(gridDoc(), noBuild, { kind: 'bump', on: 'chip1', useGrid: true, margin: 0, clearance: 0, ...B })
    expect(all.ids.length).toBeGreaterThan(0)
    expect(all.refused.zone).toBeGreaterThan(0)
    expect(all.doc.fixtures.every((f) => onGrid(f.x) && onGrid(f.y))).toBe(true)
  })

  afterEach(() => {
    setFoundries([])
    setBumpRules({})
  })

  it('without a grid in the design it says so', () => {
    expect(fillGrid(sized(applyPreset(plain(), 'flip')), noBuild, { kind: 'bump', on: 'chip1', useGrid: true, margin: 0, clearance: 0, ...B }).error).toBe('Set the predetermined grid first.')
  })
})

describe('the bumps and hardstops follow their Component Builder files (IndiumBump, HardStop)', () => {
  // the files the user drew: a 24 µm square bump on a 44 µm UBM, a 120 µm round hardstop with a 90 µm clearance
  const spec = {
    bump: { size: 0.024, shape: 'square', ubm: 0.044, layers: { bump: 46, underbump: 41 }, exists: true, defined: true },
    hardstop: { size: 0.12, shape: 'round', clearance: 0.09, exists: true, defined: true },
  }
  const layers = { ...BUMP_LAYERS }
  afterEach(() => {
    applyStackParts({ bump: {}, hardstop: {} })
    Object.assign(BUMP_LAYERS, layers)
  })

  it('without the files there is nothing: new ones start with no size or shape, the panel asks for them', () => {
    applyStackParts({ bump: { size: null, shape: null, ubm: null, exists: false, defined: false }, hardstop: { exists: false, defined: false } })
    expect([FIXTURE_SIZE.bump, FIXTURE_SHAPE.bump, BUMP_PADS.middle, PART_CLEARANCE.hardstop]).toEqual([null, null, null, null])
    expect(PART_STATE).toEqual({ bump: { exists: false, defined: false }, hardstop: { exists: false, defined: false } })
    expect(placeDefaults('bump')).toEqual({ size: null, shape: null, pitchX: null, pitchY: null, margin: null, clearance: null })
    expect(placeDefaults('hole')).toEqual({ size: null, shape: null, pitchX: null, pitchY: null, margin: null, clearance: null })
    expect(partShaped('bump')).toBe(false)
    const typed = { kind: 'bump', size: 0.025, shape: 'round' }
    expect(placeOf(typed)).toBe(typed) // what was typed is used
  })

  it('new ones get the files\' size and shape; the UBM square and the layers are the file\'s', () => {
    applyStackParts(spec)
    expect([placeDefaults('bump').size, placeDefaults('bump').shape, placeDefaults('hardstop').size, placeDefaults('hardstop').shape]).toEqual([0.024, 'square', 0.12, 'round'])
    expect(placeDefaults('bump').pitchX).toBeNull() // a grid's spacing is never filled in
    expect([BUMP_PADS.middle, BUMP_LAYERS.bump, BUMP_LAYERS.underbump, PART_CLEARANCE.hardstop]).toEqual([0.044, 46, 41, 0.09])
    expect([partShaped('bump'), partShaped('hardstop'), PART_STATE.bump.exists]).toEqual([true, true, true])
    // the file wins over what was typed
    expect(placeOf({ kind: 'bump', size: 0.03, shape: 'round' })).toMatchObject({ size: 0.024, shape: 'square' })
    const doc = addFixture(flip(), 'bump', 1, 1, 'chip1', placeDefaults('bump')).doc
    expect(doc.fixtures[0]).toMatchObject({ size: 0.024, shape: 'square' })
    // the design's own UBM / clearance win over the file's; without them, the file's
    expect([ubmOf(flip()), clearanceOf(flip())]).toEqual([0.034, 0.12])
    const bare = { ...flip(), bump_pads: undefined, hardstop_clearance: undefined }
    expect([ubmOf(bare), clearanceOf(bare)]).toEqual([0.044, 0.09])
  })

  it('a design\'s bumps and hardstops, its UBM square and its clearance, are made the files\' - said; nothing when they already are', () => {
    let doc = addFixture(flip(), 'bump', 1, 1, 'chip1', B).doc
    doc = addFixture(doc, 'bump', 1.5, 1, 'chip1', B).doc
    doc = addFixture(doc, 'hardstop', 2, 0.5, 'chip1', H).doc
    const r = followStackParts(doc, spec)
    expect(r.doc.fixtures.map((f) => [f.kind, f.size, f.shape])).toEqual([['bump', 0.024, 'square'], ['bump', 0.024, 'square'], ['hardstop', 0.12, 'round']])
    expect(r.doc.bump_pads).toEqual({ middle: 0.044 })
    expect(r.doc.hardstop_clearance).toBe(0.09)
    expect(r.changed).toEqual(['2 indium bumps now square 24 µm', '1 hardstop now round 120 µm', 'UBM squares 44 µm', 'hardstop clearance 90 µm'])
    const again = followStackParts(r.doc, spec)
    expect(again.doc).toBe(r.doc)
    expect(again.changed).toEqual([])
    expect(followStackParts(plain(), spec).changed).toEqual([]) // a single chip has none
  })
})
describe('the extra parts of the bumps and hardstops (shapes of their files with a GDS layer of their own)', () => {
  it('are drawn around every one, on the chip it stands on or the flip chip above, in the frame of the chip shown', () => {
    try {
      applyStackParts({ hardstop: { size: 0.08, shape: 'square', exists: true, defined: true, extras: [
        { name: 'keepout', layer: 25, face: 'own', ring: [[-70, -70], [70, -70], [70, 70], [-70, 70]] },
        { name: 'landing', layer: 7, face: 'facing', ring: [[-10, -10], [10, -10], [10, 10], [-10, 10]] },
      ] } })
      const doc = addFixture(flip(), 'hardstop', 1, 0.5, 'chip1', H).doc
      const inChip1 = fixtureExtrasIn(doc, 'chip1')
      expect(inChip1.map((x) => [x.element, x.layer, x.chip])).toEqual([['keepout', 25, 'chip1'], ['landing', 7, 'chip2']])
      const c1 = doc.stack[0]
      const [x0, y0] = toLocal(c1, [0.93, 0.43])
      expect(inChip1[0].ring[0][0]).toBeCloseTo(x0, 9)
      expect(inChip1[0].ring[0][1]).toBeCloseTo(y0, 9)
      expect(fixtureExtrasIn(doc, 'chip2')).toHaveLength(2) // seen from the other chip too (x-ray)
      expect(fixtureExtrasIn(plain(), null)).toEqual([])
    } finally {
      applyStackParts({ bump: {}, hardstop: {} })
    }
  })
})
describe('the predetermined hardstop positions (doc.hardstop_grid)', () => {
  it('are every crossing of its x and y lines, in the frame of the chip shown, those with a hardstop marked', () => {
    const lines = [-1.5, -0.5, 0.5, 1.5]
    // a 6 x 6 mm chip under a 5 x 5 mm chip
    const base = flip()
    let doc = { ...base, stack: base.stack.map((c, i) => ({ ...c, size_x: i ? 5 : 6, size_y: i ? 5 : 6 })), hardstop_grid: { x: lines, y: lines } }
    doc = addFixture(doc, 'hardstop', 1.5, 1.5, 'chip1', H).doc
    const pts = hardstopGridIn(doc, 'chip1')
    expect(pts).toHaveLength(16)
    expect(pts[0].size).toBeNull() // no hardstop size set: the canvas marks the position only
    expect(hardstopGridIn(doc, 'chip1', 0.08)[0].size).toBe(0.08)
    expect(pts.filter((p) => p.taken).map((p) => p.id)).toEqual(['1.5,1.5'])
    const flipped = hardstopGridIn(doc, 'chip2') // the flip chip's own frame: mirrored
    expect(flipped[0].lx).toBeCloseTo(doc.stack[1].dx + 1.5)
    expect(hardstopGridIn(flip(), 'chip1')).toEqual([]) // none: nothing shown
    expect(doc.fixtures.filter((f) => f.kind === 'hardstop')).toHaveLength(1) // shown only: nothing placed
  })
})
describe('hardstops on the predetermined positions (Use predetermined positions)', () => {
  const lines = [-1.5, -0.5, 0.5, 1.5]
  const withGrid = () => {
    // a 6 x 6 mm chip under a 5 x 5 mm chip
    const base = flip()
    let doc = { ...base, stack: base.stack.map((c, i) => ({ ...c, size_x: i ? 5 : 6, size_y: i ? 5 : 6 })), hardstop_grid: { x: lines, y: lines } }
    for (const [x, y] of [[-1.5, -1.5], [1.5, -1.5], [-1.5, 1.5], [1.5, 1.5]]) doc = addFixture(doc, 'hardstop', x, y, 'chip1', H).doc
    return doc
  }
  const opts = { kind: 'hardstop', on: 'chip1', ...H, pitchX: 1.2, pitchY: 1.2, margin: 0.25, clearance: 0.04, useHardstopGrid: true }

  it('Grid over the chip puts them on the positions not taken yet - also those nearer the edge than the distance from edge', () => {
    const doc = withGrid()
    const r = fillGrid(doc, null, opts)
    expect(r.error).toBeUndefined()
    expect(r.ids).toHaveLength(12) // 16 positions, 4 taken
    const placed = r.doc.fixtures.filter((f) => f.kind === 'hardstop').map((f) => `${f.x},${f.y}`)
    expect(new Set(placed)).toEqual(new Set(hardstopPositions(doc).map(([x, y]) => `${x},${y}`)))
    expect(fillGrid(r.doc, null, opts).ids ?? []).toHaveLength(0) // all taken now
  })

  it('a Grid in an area only those in it; a design without positions says so; the nearest one to a click', () => {
    const doc = withGrid()
    const r = fillGrid(doc, null, { ...opts, area: [-0.7, -0.7, 0.7, 0.7], frame: 'chip1' })
    expect(r.ids).toHaveLength(4) // the middle four
    expect(fillGrid(flip(), null, opts).error).toBe('This design has no predetermined hardstop positions')
    expect(nearestHardstopPosition(doc, [0.4, -0.9])).toEqual([0.5, -0.5])
    expect(nearestHardstopPosition(flip(), [0, 0])).toBeNull()
  })
})
describe('every size is the user\'s: what is still missing', () => {
  it('placeMissing names what must be typed before one can be put down, and before a grid', () => {
    const doc = flip()
    expect(placeMissing(doc, { kind: 'bump' })).toEqual(['size', 'shape'])
    expect(placeMissing(doc, { kind: 'bump', shape: 'round' })).toEqual(['diameter'])
    expect(placeMissing(doc, { kind: 'hardstop', shape: 'square' })).toEqual(['side'])
    expect(placeMissing(doc, { kind: 'bump', ...B })).toEqual([])
    expect(placeMissing({ ...doc, bump_pads: undefined }, { kind: 'bump', ...B })).toEqual(['UBM square'])
    expect(placeMissing({ ...doc, hardstop_clearance: undefined }, { kind: 'hardstop', ...H })).toEqual(['clearance'])
    expect(placeMissing({ ...doc, hardstop_clearance: 0 }, { kind: 'hardstop', ...H })).toEqual([]) // 0: no opening, a size all the same
    expect(placeMissing(doc, { kind: 'hole', ...HOLE })).toEqual([]) // a flux hole needs its size and shape only
    // a grid also needs its spacing, distance from edge and gap to structures
    expect(placeMissing(doc, { kind: 'bump', ...B }, 'grid')).toEqual(['center spacing', 'distance from edge', 'gap to structures'])
    expect(placeMissing(doc, { kind: 'bump', ...B, pitchX: 0.3, pitchY: 0.3, margin: 0, clearance: 0.02 }, 'grid')).toEqual([])
    // on the predetermined grid its own spacing is used; without one in the design, it is the missing piece
    expect(placeMissing({ ...doc, bump_grid: { pitch: 0.12, x: 0, y: 0 } }, { kind: 'bump', ...B, useGrid: true, margin: 0, clearance: 0 }, 'grid')).toEqual([])
    expect(placeMissing(doc, { kind: 'bump', ...B, useGrid: true, margin: 0, clearance: 0 }, 'grid')).toEqual(['predetermined grid'])
    // on the predetermined hardstop positions neither spacing nor edge distance applies
    expect(placeMissing({ ...doc, hardstop_grid: { x: [0], y: [0] } }, { kind: 'hardstop', ...H, useHardstopGrid: true, clearance: 0.04 }, 'grid')).toEqual([])
  })

  it('chipsMissing names the chips without a thickness or a gap; the bottom chip has no gap', () => {
    expect(chipsMissing(plain())).toEqual([])
    const bare = applyPreset(plain(), 'flip')
    expect(chipsMissing(bare)).toEqual([{ id: 'chip1', what: ['thickness'] }, { id: 'chip2', what: ['thickness', 'gap'] }])
    expect(chipsMissing(updateChip(updateChip(bare, 'chip1', { thickness: 0.5 }), 'chip2', { thickness: 0.45, gap: 0 }))).toEqual([]) // a gap of 0 is a size
    expect(chipsMissing(flip())).toEqual([])
  })

  it('bumps, hardstops and flux holes are not put down without a size and a shape', () => {
    const doc = flip()
    expect(addFixtures(doc, 'bump', [[0, 0]], 'chip1')).toMatchObject({ doc, ids: [], reason: "Set the indium bump's size and shape first." })
    expect(addFixtures(doc, 'hardstop', [[0, 0]], 'chip1', { size: 0.08 }).reason).toBe("Set the hardstop's size and shape first.")
    expect(addHoles(doc, 'chip1', [[0, 0]])).toMatchObject({ doc, ids: [], reason: "Set the flux hole's size and shape first." })
    expect(addHoles(doc, 'chip1', [[0, 0]], HOLE).doc.flux_holes[0]).toMatchObject({ size: 0.006, shape: 'square' })
  })

  it('the hardstop clearance is the design\'s, set from the panel', () => {
    const doc = setHardstopClearance(flip(), 0.11)
    expect(doc.hardstop_clearance).toBe(0.11)
    expect(clearanceOf(doc)).toBe(0.11)
    expect(clearanceOf({ ...doc, hardstop_clearance: undefined })).toBeNull()
  })
})
