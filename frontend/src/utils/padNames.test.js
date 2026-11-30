// Connection pad names from where the pad is on the chip.
//
// Rules:
// - TransmonPocket: a pad at a corner of the pocket is TL / TR / BL / BR as seen on the chip, i.e. its own corner turned by
//   the qubit's rotation (counter-clockwise, like Metal's orientation)
// - TransmonCross: N / E / S / W when the cross is square to the chip (rotation 0, 90, 180, 270) - and they are the chip's
//   directions, so the arm that is West at 0 is South at 90 - and TL / TR / BL / BR when it stands on a corner (45 ...)
// - a name that is not one of these is the user's and is left alone; two pads in one place get _2
// - the document operations rename pads when the rotation or the pads change, and the connections follow
import { describe, expect, it } from 'vitest'
import { addConnection, addInstance, emptyDoc, setParam, updateInstance } from './layoutDoc.js'
import { autoRename, chipAngle, freeName, isAutoName, kindOfComponent, labelOfAngle, padLabel, syncPadNames } from './padNames.js'

const CORNERS = { TR: [1, 1], TL: [-1, 1], BL: [-1, -1], BR: [1, -1] }
const pocketPad = (w, h) => ({ loc_W: w, loc_H: h })
const crossPad = (angle) => ({ connector_location: String(angle) })

describe('which components', () => {
  it.each([['TransmonPocket', 'pocket'], ['TransmonPocket6', 'pocket'], ['TransmonCross', 'cross'], ['TransmonCrossFL', 'cross'], ['straight', null], [undefined, null]])('%s', (c, kind) => {
    expect(kindOfComponent(c)).toBe(kind)
  })
})

describe('TransmonPocket', () => {
  it('names the corners TL, TR, BL, BR at rotation 0', () => {
    for (const [name, [w, h]] of Object.entries(CORNERS)) expect(padLabel('pocket', pocketPad(w, h), 0)).toBe(name)
  })

  it('a pad with no location is the class default, top right', () => {
    expect(padLabel('pocket', {}, 0)).toBe('TR')
  })

  it.each([
    // rotation counter-clockwise: the top-right corner goes to top-left at 90, bottom-left at 180, bottom-right at 270
    [90, { TR: 'TL', TL: 'BL', BL: 'BR', BR: 'TR' }],
    [180, { TR: 'BL', TL: 'BR', BL: 'TR', BR: 'TL' }],
    [270, { TR: 'BR', TL: 'TR', BL: 'TL', BR: 'BL' }],
    [-90, { TR: 'BR', TL: 'TR', BL: 'TL', BR: 'BL' }],
    [360, { TR: 'TR', TL: 'TL', BL: 'BL', BR: 'BR' }],
  ])('rotation %s moves the names with the corners', (rot, expected) => {
    for (const [name, [w, h]] of Object.entries(CORNERS)) expect(padLabel('pocket', pocketPad(w, h), rot)).toBe(expected[name])
  })

  it('a middle pad (TransmonPocket6) is the side it is on', () => {
    expect(padLabel('pocket', pocketPad(0, 1), 0)).toBe('N')
    expect(padLabel('pocket', pocketPad(-1, 0), 0)).toBe('W')
    expect(padLabel('pocket', pocketPad(0, 1), 90)).toBe('W')
  })
})

describe('TransmonCross', () => {
  it('has the four arms N, E, S, W at rotation 0 (connector_location 0 is the west arm)', () => {
    expect(padLabel('cross', crossPad(0), 0)).toBe('W')
    expect(padLabel('cross', crossPad(90), 0)).toBe('N')
    expect(padLabel('cross', crossPad(180), 0)).toBe('E')
    expect(padLabel('cross', crossPad(270), 0)).toBe('S')
  })

  it('names are the chip\'s directions: the west arm is south at 90, east at 180, north at 270', () => {
    expect([0, 90, 180, 270].map((r) => padLabel('cross', crossPad(0), r))).toEqual(['W', 'S', 'E', 'N'])
    expect([0, 90, 180, 270].map((r) => padLabel('cross', crossPad(90), r))).toEqual(['N', 'W', 'S', 'E'])
  })

  it('standing on a corner (45, 135, 225, 315) the arms are TL, TR, BL, BR', () => {
    expect([45, 135, 225, 315].map((r) => padLabel('cross', crossPad(0), r))).toEqual(['BL', 'BR', 'TR', 'TL'])
    expect([45, 135, 225, 315].map((r) => padLabel('cross', crossPad(90), r))).toEqual(['TL', 'BL', 'BR', 'TR'])
    // the four arms of one cross at 45 are the four corners, once each
    expect(new Set([0, 90, 180, 270].map((a) => padLabel('cross', crossPad(a), 45)))).toEqual(new Set(['TL', 'TR', 'BL', 'BR']))
    expect(new Set([0, 90, 180, 270].map((a) => padLabel('cross', crossPad(a), 0)))).toEqual(new Set(['N', 'E', 'S', 'W']))
  })

  it('a pad with no location is the class default, connector_location 0', () => {
    expect(padLabel('cross', {}, 0)).toBe('W')
  })
})

describe('angles', () => {
  it('chipAngle is counter-clockwise from east in 0 - 360', () => {
    expect(chipAngle('cross', crossPad(180), 0)).toBe(0)
    expect(chipAngle('cross', crossPad(90), 0)).toBe(90)
    expect(chipAngle('cross', crossPad(90), 360)).toBe(90)
    expect(chipAngle('cross', crossPad(0), -90)).toBe(90)
  })

  it('other rotations take the nearest of the eight names', () => {
    expect(labelOfAngle(10)).toBe('E')
    expect(labelOfAngle(30)).toBe('TR')
    expect(labelOfAngle(80)).toBe('N')
    expect(labelOfAngle(-10)).toBe('E')
    expect(labelOfAngle(359)).toBe('E')
  })
})

describe('autoRename', () => {
  it('renames the automatic names and keeps the typed ones', () => {
    const pads = { TR: pocketPad(1, 1), readout: pocketPad(-1, -1) }
    const r = autoRename(pads, 'pocket', 90)
    expect(Object.keys(r.pads)).toEqual(['TL', 'readout'])
    expect(r.renames).toEqual({ TR: 'TL' })
  })

  it('is a swap, not a clash, when two pads trade places', () => {
    const pads = { TR: pocketPad(1, 1), TL: pocketPad(-1, 1) }
    const r = autoRename(pads, 'pocket', 90)
    expect(r.pads).toEqual({ TL: pocketPad(1, 1), BL: pocketPad(-1, 1) })
    expect(r.renames).toEqual({ TR: 'TL', TL: 'BL' })
  })

  it('numbers pads that share a place and does not take a name the user typed', () => {
    const r = autoRename({ TR: pocketPad(1, 1), TR_2: pocketPad(1, 1), BR: pocketPad(1, 1), a: pocketPad(1, -1) }, 'pocket', 0)
    expect(Object.keys(r.pads)).toEqual(['TR', 'TR_2', 'TR_3', 'a'])
    expect(autoRename({ TL: pocketPad(1, 1), TR: pocketPad(-1, 1) }, 'pocket', 0).pads).toEqual({ TR: pocketPad(1, 1), TL: pocketPad(-1, 1) })
    expect(Object.keys(autoRename({ N: crossPad(90) }, 'cross', 0).pads)).toEqual(['N'])
  })

  it('is stable: renaming again changes nothing', () => {
    const once = autoRename({ TR: pocketPad(1, 1), BL: pocketPad(1, 1) }, 'pocket', 90).pads
    const twice = autoRename(once, 'pocket', 90)
    expect(twice.pads).toBe(once)
    expect(twice.renames).toEqual({})
  })

  it('leaves plain components and no pads alone', () => {
    const pads = { TR: {} }
    expect(autoRename(pads, null, 0).pads).toBe(pads)
    expect(autoRename(undefined, 'pocket', 0).pads).toBeUndefined()
  })

  it('knows its own names', () => {
    for (const n of ['TL', 'BR_2', 'N', 'W_10']) expect(isAutoName(n)).toBe(true)
    for (const n of ['a', 'readout', 'TLX', 'tl', 'N2', 'Q1']) expect(isAutoName(n)).toBe(false)
    expect(freeName('N', new Set(['N', 'N_2']))).toBe('N_3')
  })
})

describe('the document', () => {
  const docWith = (component, pads, rotation = 0) => {
    let doc = emptyDoc('metal')
    doc = addInstance(doc, component).doc
    const id = doc.instances[0].id
    doc = updateInstance(doc, id, { rotation })
    return { doc: setParam(doc, id, 'connection_pads', pads, {}), id }
  }

  it('rotating a qubit renames its pads', () => {
    const { doc, id } = docWith('TransmonPocket', { TR: pocketPad(1, 1), BL: pocketPad(-1, -1) })
    const turned = updateInstance(doc, id, { rotation: 90 })
    expect(Object.keys(turned.instances[0].params.connection_pads)).toEqual(['TL', 'BR'])
  })

  it('setting the pads names them after their place at the current rotation', () => {
    const { doc, id } = docWith('TransmonCross', {}, 90)
    const next = setParam(doc, id, 'connection_pads', { N: crossPad(0), X: crossPad(90) }, {})
    expect(Object.keys(next.instances[0].params.connection_pads)).toEqual(['S', 'X']) // west is south at 90; X is typed
  })

  it('a connection to a renamed pin follows it, on either end', () => {
    let { doc, id } = docWith('TransmonPocket', { TR: pocketPad(1, 1) })
    doc = addInstance(doc, 'straight').doc
    const other = doc.instances[1].id
    doc = addConnection(doc, { instance: other, port: 'o1' }, { instance: id, port: 'TR' }, 'route').doc
    const turned = updateInstance(doc, id, { rotation: 180 })
    expect(turned.connections[0].b).toEqual({ instance: id, port: 'BL' })
    expect(turned.connections[0].a).toEqual({ instance: other, port: 'o1' })
    expect(updateInstance(turned, id, { x: 3 }).connections).toBe(turned.connections) // no rotation, no rename
  })

  it('other components and moves are untouched', () => {
    const { doc, id } = docWith('straight', { TR: pocketPad(1, 1) })
    expect(syncPadNames(doc, id)).toBe(doc)
    // At rotation 90 the corner of the pad TR is called TL, so a rename would change the name.
    const built = docWith('TransmonPocket', { TR: pocketPad(1, 1) })
    const turned = { ...built.doc, instances: [{ ...built.doc.instances[0], rotation: 90 }] }
    expect(Object.keys(syncPadNames(turned, built.id).instances[0].params.connection_pads)).not.toEqual(['TR'])
    const moved = updateInstance(turned, turned.instances[0].id, { x: 2 })
    expect(Object.keys(moved.instances[0].params.connection_pads)).toEqual(['TR'])
  })
})
