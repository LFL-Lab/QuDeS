import { describe, expect, it } from 'vitest'
import {
  PRESETS, axisRange, boundsOfLayers, axisStep, colorOf, decodeF32, decodeU32, defaultVisible, groupTree, lighten, namesOf,
  opacityOf, presetNames,
} from './meshData.js'

const g = (name, kind, extra = {}) => ({ name, kind, dim: kind === 'volume' ? 3 : 2, count: 10, label: name, parent: null, ...extra })
const GROUPS = [
  g('substrate', 'volume'),
  g('vacuum', 'volume'),
  g('conductor_Q1', 'conductor', { label: 'Q1' }),
  g('conductor_ground', 'conductor', { label: 'ground' }),
  g('conductor_ground@refine_band_1_0', 'refine', { parent: 'conductor_ground', label: 'ground - band 1' }),
  g('conductor_ground@refine_band_1_1', 'refine', { parent: 'conductor_ground', label: 'ground - band 2' }),
  g('refine_gap_1_0', 'gap', { label: 'gap 1' }),
  g('substrate___vacuum', 'interface'),
  g('vacuum___None', 'interface'),
]

const b64 = (typed) => btoa(String.fromCharCode(...new Uint8Array(typed.buffer)))

describe('decoding', () => {
  it('reads little-endian float32 and uint32 arrays', () => {
    expect(Array.from(decodeF32(b64(new Float32Array([1.5, -2, 0.25]))))).toEqual([1.5, -2, 0.25])
    expect(Array.from(decodeU32(b64(new Uint32Array([0, 7, 4294967295]))))).toEqual([0, 7, 4294967295])
  })
})

describe('groupTree', () => {
  it('orders the kinds and hangs refinement pieces under their conductor', () => {
    const tree = groupTree(GROUPS)
    expect(tree.map((k) => k.kind)).toEqual(['volume', 'conductor', 'gap', 'interface'])
    const conductors = tree[1].items
    expect(conductors.map((c) => c.name)).toEqual(['conductor_Q1', 'conductor_ground'])
    expect(conductors[1].pieces.map((p) => p.label)).toEqual(['ground - band 1', 'ground - band 2'])
    expect(conductors[0].pieces).toEqual([])
  })

  it('lists the ports and junctions under their own heading, after the gaps, in their own colors', () => {
    const port = g('port_L1', 'port', { label: 'port L1' })
    const jj = g('junction_jj_J', 'port', { label: 'junction jj_J' })
    const tree = groupTree([...GROUPS, port, jj])
    expect(tree.map((k) => k.kind)).toEqual(['volume', 'conductor', 'gap', 'port', 'interface'])
    expect(tree[3].title).toBe('Ports and junctions')
    expect(tree[3].items.map((i) => i.name)).toEqual(['port_L1', 'junction_jj_J'])
    expect(colorOf(port, GROUPS)).toBe('#e0533d')
    expect(colorOf(jj, GROUPS)).toBe('#c05bd6')
    expect(presetNames([...GROUPS, port], 'metal-layer')).toContain('port_L1')
  })

  it('lists a refinement piece whose conductor is missing among the conductors', () => {
    const tree = groupTree([g('conductor_X@refine_band_1_0', 'refine', { parent: 'conductor_X' })])
    expect(tree).toHaveLength(1)
    expect(tree[0].kind).toBe('conductor')
  })

  it('leaves out kinds without groups; namesOf has the item and its pieces', () => {
    expect(groupTree([g('substrate', 'volume')]).map((k) => k.kind)).toEqual(['volume'])
    const ground = groupTree(GROUPS)[1].items[1]
    expect(namesOf(ground)).toEqual(['conductor_ground', 'conductor_ground@refine_band_1_0', 'conductor_ground@refine_band_1_1'])
  })
})

describe('presets', () => {
  it('everything: all but the interfaces', () => {
    expect(presetNames(GROUPS, 'everything')).not.toContain('substrate___vacuum')
    expect(presetNames(GROUPS, 'everything')).toHaveLength(7)
    expect(defaultVisible(GROUPS)).toEqual(presetNames(GROUPS, 'everything'))
  })

  it('metal: the conductors and their refinement pieces', () => {
    expect(presetNames(GROUPS, 'metal')).toEqual([
      'conductor_Q1', 'conductor_ground', 'conductor_ground@refine_band_1_0', 'conductor_ground@refine_band_1_1',
    ])
  })

  it('all except substrate and vacuum: no volume and none of their skin', () => {
    const names = presetNames(GROUPS, 'no-volumes')
    expect(names).toEqual(expect.arrayContaining(['conductor_Q1', 'refine_gap_1_0', 'conductor_ground@refine_band_1_0']))
    for (const hidden of ['substrate', 'vacuum', 'substrate___vacuum', 'vacuum___None']) expect(names).not.toContain(hidden)
  })

  it('has the four presets; the metal layer is the metal, its pieces and the gaps, seen from the top', () => {
    expect(PRESETS.map((p) => p.id)).toEqual(['everything', 'metal', 'metal-layer', 'no-volumes'])
    expect(PRESETS.find((p) => p.id === 'metal-layer').view).toBe('top')
    const layer = presetNames(GROUPS, 'metal-layer')
    expect(layer).toEqual(GROUPS.filter((g) => ['conductor', 'refine', 'gap'].includes(g.kind)).map((g) => g.name))
    expect(layer.some((n) => GROUPS.find((g) => g.name === n).kind === 'gap')).toBe(true)
  })
})

describe('colors and opacity', () => {
  it('gives each net its own color, the ground gold, and a piece its conductor lightened', () => {
    const c = (name) => colorOf(GROUPS.find((x) => x.name === name), GROUPS)
    expect(c('conductor_ground')).toBe('#d4a017')
    expect(c('conductor_Q1')).not.toBe(c('conductor_ground'))
    expect(c('conductor_ground@refine_band_1_0')).toBe(lighten('#d4a017', 0.35))
    expect(c('substrate')).not.toBe(c('vacuum'))
  })

  it('a conductor covered all over by fine-mesh rules (pieces only, no group of its own) still has a color', () => {
    const groups = [
      { name: 'conductor_ground', kind: 'conductor', parent: null },
      { name: 'conductor_cpw@refine_region_1_0', kind: 'refine', parent: 'conductor_cpw' },
      { name: 'conductor_cpw@refine_region_1_1', kind: 'refine', parent: 'conductor_cpw' },
    ]
    const color = colorOf(groups[1], groups)
    expect(color).toMatch(/^#[0-9a-f]{6}$/)
    expect(colorOf(groups[2], groups)).toBe(color)
    expect(color).not.toBe(colorOf(groups[0], groups))
    expect(presetNames(groups, 'metal')).toEqual(groups.map((g) => g.name)) // Metal only shows its pieces
  })

  it('lightens towards white', () => {
    expect(lighten('#000000', 1)).toBe('#ffffff')
    expect(lighten('#102030', 0)).toBe('#102030')
  })

  it('volumes are see-through, metal is solid', () => {
    expect(opacityOf(GROUPS[0])).toBeLessThan(1)
    expect(opacityOf(GROUPS[1])).toBeLessThan(opacityOf(GROUPS[0]))
    expect(opacityOf(GROUPS[2])).toBe(1)
  })
})

describe('section range', () => {
  const bounds = [[-100, -50, -300], [100, 50, 400]]
  it('is the mesh bounds along the axis', () => {
    expect(axisRange(bounds, 'x')).toEqual([-100, 100])
    expect(axisRange(bounds, 'z')).toEqual([-300, 400])
  })

  it('has a step of about a five-hundredth of the range', () => {
    expect(axisStep(bounds, 'x')).toBeCloseTo(0.4, 5)
    expect(axisStep(bounds, 'z')).toBe(1)
  })
})

describe('boundsOfLayers', () => {
  const layers = [
    { name: 'a', positions: new Float32Array([0, 0, 0, 10, 5, 2]) },
    { name: 'b', positions: new Float32Array([-100, -100, -300, 100, 100, 500]) },
  ]
  it('is the box around the named layers only', () => {
    expect(boundsOfLayers(layers, new Set(['a']))).toEqual([[0, 0, 0], [10, 5, 2]])
    expect(boundsOfLayers(layers, new Set(['a', 'b']))).toEqual([[-100, -100, -300], [100, 100, 500]])
  })
  it('is null when none of them is loaded', () => {
    expect(boundsOfLayers(layers, new Set(['c']))).toBeNull()
    expect(boundsOfLayers([], new Set(['a']))).toBeNull()
  })
})
