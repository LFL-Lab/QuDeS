import { describe, expect, it } from 'vitest'
import {
  addTermination,
  removeTermination,
  setTerminationMethod,
  terminationsOf,
  TERMINATION_REACH,
  duplicateInstance,
  addConnection,
  addInstance,
  buildKey,
  connectionOf,
  emptyDoc,
  freePorts,
  idPrefix,
  newInstanceId,
  portsFor,
  removeConnection,
  removeInstance,
  renameInstance,
  setGdsLayer,
  setConnectionKind,
  setConnectionParam,
  setParam,
  updateInstance,
} from './layoutDoc.js'

// Design tab document rules (mirrors backend/services/layout/document.py): instance ids, one
// connection per pin, one snap parent per instance, no snap loops, params stored only when changed.

function docWith(...components) {
  let doc = emptyDoc('gdsfactory')
  for (const c of components) doc = addInstance(doc, c).doc
  return doc
}
const pin = (instance, port) => ({ instance, port })

describe('instance ids', () => {
  it.each([
    ['double_pad_transmon', 'DPT'],
    ['TransmonPocket', 'TP'],
    ['launcher', 'L'],
    ['resonator_quarter_wave_bend_both', 'RQWB'],
    ['3d_thing', 'C3T'],
  ])('%s -> prefix %s', (component, prefix) => {
    expect(idPrefix(component)).toBe(prefix)
  })

  it('numbers new instances and skips ids already taken', () => {
    let doc = docWith('launcher', 'launcher')
    expect(doc.instances.map((i) => i.id)).toEqual(['L1', 'L2'])
    doc = removeInstance(doc, 'L1')
    expect(newInstanceId(doc, 'launcher')).toBe('L1')
    expect(newInstanceId(addInstance(doc, 'launcher').doc, 'launcher')).toBe('L3')
  })

  it('a removed instance leaves no GDS layer or opposite cut-out for a new one with its number', () => {
    let doc = setGdsLayer(docWith('launcher', 'launcher'), 'L1', { layer: 7 })
    doc = { ...doc, opposite_cutouts: [{ id: 'L1', x: 0 }, { id: 'L2', x: 1 }] }
    const next = removeInstance(doc, 'L1')
    expect(next.gds_layers).toBeUndefined()
    expect(next.opposite_cutouts).toEqual([{ id: 'L2', x: 1 }])
  })

  it('adds instances with defaults, spread out so they do not overlap', () => {
    const doc = docWith('straight', 'straight', 'straight')
    expect(doc.instances[0]).toEqual({ id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false })
    expect(new Set(doc.instances.map((i) => `${i.x},${i.y}`)).size).toBe(3)
  })
})

describe('renaming', () => {
  it('rewrites the connections that name the instance', () => {
    let doc = docWith('straight', 'straight')
    doc = addConnection(doc, pin('S1', 'o2'), pin('S2', 'o1')).doc
    const next = renameInstance(doc, 'S1', 'feed')
    expect(next.doc.instances.map((i) => i.id)).toEqual(['feed', 'S2'])
    expect(next.doc.connections[0].a.instance).toBe('feed')
  })

  it('moves the GDS layer and the opposite cut-out of the instance to the new name', () => {
    const doc = { ...setGdsLayer(docWith('straight', 'straight'), 'S1', { layer: 7 }), opposite_cutouts: [{ id: 'S1', x: 0 }] }
    const next = renameInstance(doc, 'S1', 'feed').doc
    expect(next.gds_layers.map((e) => e.id)).toEqual(['feed'])
    expect(next.opposite_cutouts.map((e) => e.id)).toEqual(['feed'])
  })

  it('refuses a name that is taken or not an identifier', () => {
    const doc = docWith('straight', 'straight')
    expect(renameInstance(doc, 'S1', 'S2').error).toMatch(/already used/)
    expect(renameInstance(doc, 'S1', '1abc').error).toMatch(/letters, digits/)
    expect(renameInstance(doc, 'S1', 'S1').doc).toBe(doc)
  })
})

describe('params', () => {
  it('stores a param only when it differs from the library default', () => {
    let doc = docWith('straight')
    doc = setParam(doc, 'S1', 'length', 500, 10)
    expect(doc.instances[0].params).toEqual({ length: 500 })
    doc = setParam(doc, 'S1', 'length', 10, 10)
    expect(doc.instances[0].params).toEqual({})
  })

  it('an emptied field drops the param', () => {
    let doc = setParam(docWith('straight'), 'S1', 'length', 500, 10)
    doc = setParam(doc, 'S1', 'length', '', 10)
    expect(doc.instances[0].params).toEqual({})
  })

  it('compares list params by value', () => {
    const doc = setParam(docWith('x'), 'X1', 'size', [1, 2], [1, 2])
    expect(doc.instances[0].params).toEqual({})
  })
})

describe('connections', () => {
  const two = () => docWith('straight', 'straight')

  it('adds a snap connection with a fresh id', () => {
    const next = addConnection(two(), pin('S1', 'o2'), pin('S2', 'o1'))
    expect(next.error).toBeUndefined()
    expect(next.doc.connections).toEqual([{ id: 'c1', a: pin('S1', 'o2'), b: pin('S2', 'o1'), kind: 'snap', params: {} }])
  })

  it('refuses a missing pin, the same component twice, and a pin that is already connected', () => {
    const doc = two()
    expect(addConnection(doc, pin('S1', 'o2'), pin('S2', '')).error).toMatch(/both ends/)
    expect(addConnection(doc, pin('S1', 'o1'), pin('S1', 'o2')).error).toMatch(/two different/)
    const joined = addConnection(doc, pin('S1', 'o2'), pin('S2', 'o1')).doc
    expect(addConnection(joined, pin('S1', 'o2'), pin('S2', 'o2')).error).toMatch(/S1\.o2 is already connected/)
  })

  it('an instance is positioned by one snap only; a route may still reach it', () => {
    let doc = docWith('a', 'b', 'c')
    doc = addConnection(doc, pin('A1', 'p'), pin('C1', 'p')).doc
    expect(addConnection(doc, pin('B1', 'p'), pin('C1', 'q')).error).toMatch(/already positioned/)
    expect(addConnection(doc, pin('B1', 'p'), pin('C1', 'q'), 'route').error).toBeUndefined()
  })

  it('refuses a snap loop but allows the same loop as a route', () => {
    let doc = docWith('a', 'b', 'c')
    doc = addConnection(doc, pin('A1', 'x'), pin('B1', 'x')).doc
    doc = addConnection(doc, pin('B1', 'y'), pin('C1', 'x')).doc
    expect(addConnection(doc, pin('C1', 'y'), pin('A1', 'y')).error).toMatch(/loop/)
    expect(addConnection(doc, pin('C1', 'y'), pin('A1', 'y'), 'route').error).toBeUndefined()
  })

  it('removing an instance removes its connections', () => {
    const doc = addConnection(two(), pin('S1', 'o2'), pin('S2', 'o1')).doc
    expect(removeInstance(doc, 'S2').connections).toEqual([])
  })

  it('switching a connection to snap re-checks the rules; to route clears the params', () => {
    let doc = docWith('a', 'b', 'c')
    doc = addConnection(doc, pin('A1', 'x'), pin('C1', 'x')).doc
    doc = addConnection(doc, pin('B1', 'x'), pin('C1', 'y'), 'route').doc
    expect(setConnectionKind(doc, 'c2', 'snap').error).toMatch(/already positioned/)
    const routed = setConnectionKind(doc, 'c1', 'route').doc
    expect(routed.connections[0].kind).toBe('route')
    expect(setConnectionParam(routed, 'c1', 'radius', 80).connections[0].params).toEqual({ radius: 80 })
    expect(setConnectionKind(setConnectionParam(routed, 'c1', 'radius', 80), 'c1', 'snap').doc.connections[0].params).toEqual({})
  })

  it('removes a connection and finds the one using a pin', () => {
    const doc = addConnection(two(), pin('S1', 'o2'), pin('S2', 'o1')).doc
    expect(connectionOf(doc, 'S2', 'o1').id).toBe('c1')
    expect(connectionOf(doc, 'S2', 'o2')).toBeUndefined()
    expect(removeConnection(doc, 'c1').connections).toEqual([])
  })

  it('never gives a new connection the id of one that exists', () => {
    let doc = docWith('a', 'b', 'c', 'd')
    doc = addConnection(doc, pin('A1', 'x'), pin('B1', 'x')).doc
    doc = addConnection(doc, pin('C1', 'x'), pin('D1', 'x')).doc
    doc = removeConnection(doc, 'c1') // only c2 is left
    expect(addConnection(doc, pin('A1', 'x'), pin('B1', 'x')).id).toBe('c3')
  })
})

describe('ports', () => {
  it('uses the built ports, else the library list', () => {
    const result = { instances: { S1: { ports: [{ name: 'o1' }, { name: 'o2' }] } } }
    expect(portsFor(result, { ports: ['a'] }, 'S1')).toEqual(['o1', 'o2'])
    expect(portsFor(null, { ports: ['a', 'b'] }, 'S1')).toEqual(['a', 'b'])
    expect(portsFor(null, undefined, 'S1')).toEqual([])
  })

  it('offers only the pins that are still free', () => {
    const doc = addConnection(docWith('straight', 'straight'), pin('S1', 'o2'), pin('S2', 'o1')).doc
    expect(freePorts(doc, ['o1', 'o2'], 'S1')).toEqual(['o1'])
  })
})

describe('buildKey', () => {
  it('changes with the design and not with anything else', () => {
    const doc = docWith('straight')
    expect(buildKey(doc)).toBe(buildKey({ ...doc }))
    expect(buildKey(updateInstance(doc, 'S1', { x: 1 }))).not.toBe(buildKey(doc))
    expect(buildKey({ ...doc, chip: { size_x: 9, size_y: 3 } })).not.toBe(buildKey(doc))
  })
})

describe('duplicateInstance', () => {
  const base = {
    tool: 'gdsfactory',
    name: 'd',
    chip: { size_x: 5, size_y: 3 },
    instances: [
      { id: 'T1', component: 'transmon', params: { pad: [250, 400] }, x: 1, y: 0.5, rotation: 90, mirror: true, locked: true },
      { id: 'R1', component: 'resonator', params: {}, x: 2, y: 0, rotation: 0, mirror: false },
    ],
    connections: [{ id: 'c1', kind: 'snap', a: { instance: 'T1', port: 'o1' }, b: { instance: 'R1', port: 'o1' } }],
  }

  it('adds a copy with a new id, beside the original and right after it', () => {
    const { doc, id } = duplicateInstance(base, 'T1')
    expect(id).toBe('T2')
    expect(doc.instances.map((i) => i.id)).toEqual(['T1', 'T2', 'R1'])
    expect(doc.instances[1]).toMatchObject({ component: 'transmon', rotation: 90, mirror: true, x: 1.3, y: 0.2 })
  })

  it('copies the parameters rather than sharing them, and is neither locked nor connected', () => {
    const { doc } = duplicateInstance(base, 'T1')
    expect(doc.instances[1].params).toEqual({ pad: [250, 400] })
    expect(doc.instances[1].params).not.toBe(base.instances[0].params)
    expect(doc.instances[1].params.pad).not.toBe(base.instances[0].params.pad)
    expect(doc.instances[1].locked).toBeUndefined()
    expect(doc.connections).toEqual(base.connections)
  })

  it('can start from a given position, for a component placed by a connection', () => {
    const { doc } = duplicateInstance(base, 'R1', [4, 1])
    expect(doc.instances[2]).toMatchObject({ id: 'R2', x: 4.3, y: 0.7 })
  })

  it('does nothing for an unknown id', () => {
    expect(duplicateInstance(base, 'nope')).toEqual({ doc: base, id: null })
  })
})


describe('terminations (short to ground)', () => {
  const base = () => ({
    tool: 'metal',
    name: 'd',
    chip: { size_x: 5, size_y: 3 },
    instances: [
      { id: 'T1', component: 'CoupledLineTee', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
      { id: 'T2', component: 'CoupledLineTee', params: {}, x: 2, y: 0, rotation: 0, mirror: false },
    ],
    connections: [],
  })

  it('a document has none until one is added', () => {
    expect(base().terminations).toBeUndefined()
    expect(terminationsOf(base(), 'T1')).toEqual([])
  })

  it('adds one with the next id, rounding the hint', () => {
    const r = addTermination(base(), 'T1', [-0.050001234, -0.0250004], 'ground')
    expect(r.id).toBe('t1')
    expect(r.doc.terminations).toEqual([{ id: 't1', instance: 'T1', hint: [-0.05, -0.025], method: 'ground' }])
    expect(addTermination(r.doc, 'T2', [0, 0], 'extend').id).toBe('t2')
  })

  it('an end that is already shorted just changes method, wherever within reach the click was', () => {
    const first = addTermination(base(), 'T1', [-0.05, -0.025], 'extend')
    const again = addTermination(first.doc, 'T1', [-0.05 + TERMINATION_REACH / 2, -0.025], 'ground')
    expect(again.id).toBe('t1')
    expect(again.doc.terminations).toHaveLength(1)
    expect(again.doc.terminations[0].method).toBe('ground')
    expect(addTermination(first.doc, 'T1', [0.3, 0.3], 'extend').doc.terminations).toHaveLength(2) // another end
    expect(addTermination(first.doc, 'T2', [-0.05, -0.025], 'extend').doc.terminations).toHaveLength(2) // another component
  })

  it('removes one, and the key goes with the last', () => {
    const one = addTermination(base(), 'T1', [0, 0], 'extend').doc
    const two = addTermination(one, 'T2', [0, 0], 'extend').doc
    expect(removeTermination(two, 't1').terminations.map((t) => t.id)).toEqual(['t2'])
    expect('terminations' in removeTermination(one, 't1')).toBe(false)
  })

  it('changes the method of one', () => {
    const d = addTermination(base(), 'T1', [0, 0], 'extend').doc
    expect(setTerminationMethod(d, 't1', 'ground').terminations[0].method).toBe('ground')
  })

  it('goes with its component when that is removed, renamed or duplicated', () => {
    const d = addTermination(addTermination(base(), 'T1', [0.1, 0], 'extend').doc, 'T2', [0.2, 0], 'ground').doc
    expect(removeInstance(d, 'T1').terminations.map((t) => t.instance)).toEqual(['T2'])
    expect('terminations' in removeInstance(removeInstance(d, 'T1'), 'T2')).toBe(false)
    expect(renameInstance(d, 'T1', 'Tee').doc.terminations.map((t) => t.instance)).toEqual(['Tee', 'T2'])
    const dup = duplicateInstance(d, 'T1')
    const copies = terminationsOf(dup.doc, dup.id)
    expect(copies).toHaveLength(1)
    expect(copies[0]).toMatchObject({ hint: [0.1, 0], method: 'extend' })
    expect(copies[0].id).not.toBe('t1')
    expect(dup.doc.terminations).toHaveLength(3)
  })

  it('is part of what makes a build different', () => {
    const d = base()
    expect(buildKey(addTermination(d, 'T1', [0, 0], 'extend').doc)).not.toBe(buildKey(d))
  })
})

describe('etch bias', () => {
  it('is kept only above 0 and is part of the build key', async () => {
    const { setEtchBias, emptyDoc, buildKey } = await import('./layoutDoc.js')
    const doc = emptyDoc('metal')
    const biased = setEtchBias(doc, '0.3')
    expect(biased.etch_bias).toBe(0.3)
    expect('etch_bias' in setEtchBias(biased, '')).toBe(false)
    expect('etch_bias' in setEtchBias(biased, 0)).toBe(false)
    expect('etch_bias' in setEtchBias(biased, '-1')).toBe(false)
    expect('etch_bias' in setEtchBias(doc, 'x')).toBe(false)
    expect(buildKey(biased)).not.toBe(buildKey(doc))
  })
})
