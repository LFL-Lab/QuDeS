import { describe, expect, it } from 'vitest'
import { BRIDGE_FILM, BRIDGE_TOP, VIEWS, airbridgeModel, archOutline, framing, scenePlan, sharedPoint, stretchZ, stretchedBounds } from './stackGeometry.js'

const square = (x0, y0, x1, y1) => [[[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]]
const design = {
  chips: [
    { name: 'a', label: 'Carrier', size: [5, 3], offset: [0, 0], flipped: false, material: 'silicon', z_bottom: -0.5, z_top: 0, z_face: 0 },
    { name: 'b', label: 'Flip', size: [4, 2], offset: [0.5, 0.1], flipped: true, material: 'sapphire', z_bottom: 0.012, z_top: 0.512, z_face: 0.012 },
  ],
  shapes: [
    { chip: 'a', polygons: square(0, 0, 1, 1) },
    { chip: 'a', subtract: true, polygons: square(0, 0, 2, 2) },
    { chip: 'a', helper: true, polygons: square(0, 0, 3, 3) },
    { chip: 'b', polygons: square(1, 1, 2, 2) },
  ],
  ground: [{ chip: 'a', polygons: square(-2, -1, 2, 1) }],
  fixtures: [
    { id: 'B1', kind: 'bump', shape: 'round', x: 1, y: 0, size: 0.025, chip: 'a', z_bottom: 0, z_top: 0.012 },
    { id: 'H1', kind: 'hardstop', shape: 'square', x: 2, y: 0, size: 0.08, chip: 'a', z_bottom: 0, z_top: 0.012 },
  ],
}

describe('the plan of the 3D view', () => {
  it('has no plan until the build has the heights of a stack', () => {
    expect(scenePlan(null)).toBeNull()
    expect(scenePlan({ chips: [{ name: 'main', bounds: [0, 0, 1, 1] }] })).toBeNull() // a single chip has no z of its own
  })

  it('has each chip with its slab, its patterned face and its metal (not the cut-outs or the helpers)', () => {
    const plan = scenePlan(design)
    const [a, b] = plan.chips
    expect(a).toMatchObject({ id: 'a', label: 'Carrier', flipped: false, dir: 1, face: 0, z0: -0.5, z1: 0, size: [5, 3] })
    expect(a.metal).toHaveLength(1)
    expect(a.ground).toHaveLength(1)
    // the 12 um gap is the vacuum between the two metals (drawn 200 nm each): the flip chip's face 0.4 um higher than the build has it
    expect(b).toMatchObject({ id: 'b', flipped: true, dir: -1, center: [0.5, 0.1], material: 'sapphire' })
    expect([b.face, b.z0, b.z1]).toEqual([0.0124, 0.0124, 0.5124].map((v) => expect.closeTo(v, 9)))
    expect(b.metal).toHaveLength(1)
    expect(b.ground).toHaveLength(0)
    expect(a.color).not.toBe(b.color)
  })

  it('has the bumps (UBM to UBM), the hardstops (substrate to metal) and the box that holds everything', () => {
    const plan = scenePlan(design)
    const [bump, stop] = plan.fixtures
    expect(bump).toMatchObject({ id: 'B1', kind: 'bump', shape: 'round', x: 1, y: 0, size: 0.025 })
    expect([bump.z0, bump.z1]).toEqual([expect.closeTo(0.0003, 9), expect.closeTo(0.0121, 9)]) // metal to metal, less a UBM at each end (drawn 100 nm)
    expect([stop.z0, stop.z1]).toEqual([0, expect.closeTo(0.0122, 9)]) // from the substrate (metal cleared) to the flip chip's metal
    expect(plan.bounds[0]).toEqual([-2.5, -1.5, -0.5])
    expect(plan.bounds[1][2]).toBeCloseTo(0.5124, 9)
  })

  it('puts a point of a flipped chip where the mirror image says', () => {
    const [a, b] = scenePlan(design).chips
    expect(sharedPoint(a, [1, 2])).toEqual([1, 2])
    expect(sharedPoint(b, [1, 2])).toEqual([-0.5, 2.1])
  })

  it('frames the stack, with its height stretched', () => {
    const { bounds } = scenePlan(design)
    const flat = framing(bounds, 1)
    const tall = framing(bounds, 10)
    expect(flat.center[0]).toBe(0)
    expect(flat.center[2]).toBeCloseTo(0.0062)
    expect(tall.radius).toBeGreaterThan(flat.radius)
    expect(tall.center[2]).toBeCloseTo(0.062)
  })

  it('knows the sides it can be looked at from', () => {
    expect(Object.keys(VIEWS)).toEqual(['iso', 'top', 'bottom', 'front', 'back', 'left', 'right'])
    expect(VIEWS.bottom.dir).toEqual([0, 0, -1])
  })
})

describe('the underbump plates of the 3D view', () => {
  it('are on the metal of both chips: grown up from the lower face, down from the flip chip\'s', () => {
    const r = [0, 0, 0.03, 0.03]
    const plan = scenePlan({
      ...design,
      underbumps: [
        { owner: 'B1', members: ['B1'], chip: 'a', middle: r, outer: r, z: 0, dir: 1 },
        { owner: 'B1', members: ['B1'], chip: 'b', middle: r, outer: r, z: 0.012, dir: -1 },
      ],
    })
    expect(plan.underbumps.map((u) => [u.chip, u.z, u.dir])).toEqual([['a', 0, 1], ['b', expect.closeTo(0.0124, 9), -1]])
    // a build without the flip chip's plates: they are made too
    const old = scenePlan({ ...design, underbumps: [{ owner: 'B1', members: ['B1'], chip: 'a', middle: r, outer: r, z: 0 }] })
    expect(old.underbumps.map((u) => [u.chip, u.dir])).toEqual([['a', 1], ['b', -1]])
  })
})

describe('the height stretch', () => {
  const plan = { chips: [{ z0: -0.5, z1: 0 }, { z0: 0.012, z1: 0.512 }], bounds: [[0, 0, -0.5], [1, 1, 0.512]] }
  it('stretches all but the substrates, the bottom of the lowest one staying put', () => {
    const m = stretchZ(plan, 10)
    expect(m(-0.5)).toBeCloseTo(-0.5, 9)
    expect(m(0)).toBeCloseTo(0, 9) // the bottom substrate: as thick as it is
    expect(m(0.006)).toBeCloseTo(0.06, 9) // half the gap
    expect(m(0.012)).toBeCloseTo(0.12, 9)
    expect(m(0.512)).toBeCloseTo(0.62, 9) // the upper substrate: moved up, not stretched
    expect(m(0.522)).toBeCloseTo(0.72, 9) // above the stack: stretched
    expect(m(-0.51)).toBeCloseTo(-0.6, 9)
    expect(stretchZ(plan, 1)(0.3)).toBe(0.3)
    expect(stretchedBounds(plan, 10)).toEqual([[0, 0, -0.5], [1, 1, expect.closeTo(0.62, 9)]])
  })
})

describe('the height stretch with the metal kept as it is', () => {
  it('stretches the gap only, the metal on each patterned face keeping its thickness', () => {
    const plan = {
      chips: [{ z0: -0.5, z1: 0, dir: 1, film: 0.0002 }, { z0: 0.0124, z1: 0.5124, dir: -1, film: 0.0002 }],
      bounds: [[0, 0, -0.5], [1, 1, 0.5124]],
    }
    const m = stretchZ(plan, 10, { metal: false })
    expect(m(0.0002)).toBeCloseTo(0.0002, 9) // the top of the lower metal: not stretched
    expect(m(0.0122)).toBeCloseTo(0.0002 + 0.12, 9) // the 12 um of vacuum, 10 times
    expect(m(0.0124)).toBeCloseTo(0.0004 + 0.12, 9) // the flip chip's face: its metal as thick as it is
    expect(stretchZ(plan, 10)(0.0124)).toBeCloseTo(0.124, 9) // the default: the metal stretched too
  })
})

describe('the airbridges of the 3D view', () => {
  // an airbridge (a mocked class 'Airbridge'; illustrative sizes) at (1, 0.5) turned 90 degrees: crossover 20 um, landing pads (layer 21) 10 um squares
  // 1.5 um past the span, the bridge layer (22) the bridge 7.5 um wide over 20 um and its pads 13 um tall, 1.5 um round the pads
  const turn = ([x, y]) => [1 - y / 1000, 0.5 + x / 1000] // um in its own frame -> mm, turned 90 degrees
  const rect = (x0, y0, x1, y1) => [[[[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(turn)]]
  const br = [[[[-23, 6.5], [-10, 6.5], [-10, 3.75], [10, 3.75], [10, 6.5], [23, 6.5], [23, -6.5], [10, -6.5], [10, -3.75], [-10, -3.75], [-10, -6.5], [-23, -6.5]].map(turn)]]
  const withBridge = {
    ...design,
    components: [{ name: 'AB1', class_name: 'Airbridge', chip: 'a', options: { pos_x: '1mm', pos_y: '0.5mm', orientation: '90', crossover_length: '20um' } }],
    shapes: [
      ...design.shapes,
      { chip: 'a', component: 'AB1', element: 'pad_left', layer: 21, polygons: rect(-21.5, -5, -11.5, 5) },
      { chip: 'a', component: 'AB1', element: 'pad_right', layer: 21, polygons: rect(11.5, -5, 21.5, 5) },
      { chip: 'a', component: 'AB1', element: 'bridge', layer: 22, polygons: br },
    ],
  }

  it('an airbridge is modeled across its span, its bridge layer lifted off the chip\'s metal, its pads kept as base metal', () => {
    const [a] = scenePlan(withBridge).chips
    expect(a.metal).toHaveLength(3) // the chip's own and the two landing pads; not the bridge
    expect(a.airbridges).toHaveLength(1)
    const ab = a.airbridges[0]
    expect(ab).toMatchObject({ id: 'AB1', layer: 22, x: 1, y: 0.5, angle: 90 })
    expect(ab.span).toBeCloseTo(0.02, 9)
    expect(ab.width).toBeCloseTo(0.0075, 9)
    // the feet: the bridge layer beyond the span, in its own frame
    const xs = ab.feet.map((poly) => poly[0].map((p) => +(p[0] * 1000).toFixed(6)))
    expect(xs.map((list) => [Math.min(...list), Math.max(...list)])).toEqual([[-23, -10], [10, 23]])
  })

  it('without a crossover_length, the span is between the pads\' inner edges; without a bridge across its middle, no model', () => {
    const comp = { name: 'AB1', class_name: 'Airbridge', options: { pos_x: '1mm', pos_y: '0.5mm', orientation: '90' } }
    const shapes = withBridge.shapes.filter((s) => s.component === 'AB1')
    expect(airbridgeModel(comp, shapes).span).toBeCloseTo(0.023, 9) // 2 x 11.5 um
    expect(airbridgeModel(comp, shapes.filter((s) => s.layer === 21))).toBeNull()
  })

  it('its span is an arch: from the base metal at each foot to the drawn top over the middle, a drawn film thick', () => {
    expect([BRIDGE_TOP, BRIDGE_FILM]).toEqual([0.002, 0.0005]) // drawing sizes, not a process's
    const outline = archOutline(0.02, { n: 4 })
    const under = outline.slice(0, 5)
    const over = outline.slice(5)
    expect(under[0]).toEqual([-0.01, 0])
    expect(under[2][0]).toBeCloseTo(0, 12)
    expect(under[2][1]).toBeCloseTo(BRIDGE_TOP - BRIDGE_FILM, 12) // underside: a film below the top in the middle
    expect(Math.max(...over.map((p) => p[1]))).toBeCloseTo(BRIDGE_TOP, 12) // top
    expect(over.at(-1)).toEqual([-0.01, BRIDGE_FILM]) // back at the first foot, a film's thickness up
  })
})
