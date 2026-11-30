import { describe, expect, it } from 'vitest'
import { addPad, detailKeys, locationOf, locations, nextPadName, padAt, padKind, removePad, renamePad, setLocation, setPadOption } from './connectionPads.js'

const POCKET = { pad_gap: '15um', pad_width: '125um', loc_W: '+1', loc_H: '+1' }
const CROSS = { connector_type: '0', claw_length: '30um', ground_spacing_back: null, connector_location: '0' }

describe('connection pads', () => {
  it('knows a pocket, a cross and anything else', () => {
    expect(padKind(POCKET)).toBe('pocket')
    expect(padKind(CROSS)).toBe('cross')
    expect(padKind({ pad_gap: '1um' })).toBe('plain')
    expect(padKind(undefined)).toBe('plain')
  })

  it('reads where a pad is, the class default for what it does not say', () => {
    expect(locationOf({ loc_W: -1, loc_H: '-1' }, 'pocket', POCKET)).toEqual([-1, -1])
    expect(locationOf({}, 'pocket', POCKET)).toEqual([1, 1]) // "+1" is a number too
    expect(locationOf({ connector_location: '90' }, 'cross', CROSS)).toBe(90)
    expect(locationOf({}, 'cross', CROSS)).toBe(0)
  })

  it('sets where a pad is, keeping its sizes', () => {
    expect(setLocation({ pad_gap: '9um' }, 'pocket', [-1, 1])).toEqual({ pad_gap: '9um', loc_W: -1, loc_H: 1 })
    expect(setLocation({ claw_length: '40um' }, 'cross', 270)).toEqual({ claw_length: '40um', connector_location: '270' })
  })

  it('lists the places: four corners, eight around the middle variant, four arms', () => {
    expect(locations('pocket')).toHaveLength(4)
    expect(locations('pocket', true)).toHaveLength(8)
    expect(locations('cross')).toEqual([90, 180, 270, 0])
    expect(locations('plain')).toEqual([])
  })

  it('finds the pad that is already at a place', () => {
    const pads = { a: { loc_W: 1, loc_H: 1 }, b: { loc_W: -1, loc_H: 1 } }
    expect(padAt(pads, 'pocket', POCKET, [-1, 1])).toBe('b')
    expect(padAt(pads, 'pocket', POCKET, [-1, 1], 'b')).toBeNull()
    expect(padAt(pads, 'pocket', POCKET, [-1, -1])).toBeNull()
  })

  it('names a new pad after its place (TR, BR, TL ...) and puts each in a free place; a plain connector gets a, b, c', () => {
    expect(nextPadName({})).toBe('a')
    expect(nextPadName({ a: {}, c: {} })).toBe('b')
    let pads = {}
    for (let i = 0; i < 3; i++) pads = addPad(pads, 'pocket', POCKET).pads
    expect(Object.keys(pads)).toEqual(['TR', 'BR', 'TL'])
    expect(new Set(Object.values(pads).map((p) => `${p.loc_W},${p.loc_H}`)).size).toBe(3)
    const cross = addPad(addPad({}, 'cross', CROSS).pads, 'cross', CROSS).pads
    expect(Object.values(cross).map((p) => p.connector_location)).toEqual(['90', '180'])
    expect(Object.keys(cross)).toEqual(['N', 'E'])
    expect(Object.keys(addPad({}, 'plain', {}).pads)).toEqual(['a'])
  })

  it('removes a pad and renames one in place', () => {
    const pads = { a: { loc_W: 1 }, b: { loc_W: -1 } }
    expect(removePad(pads, 'a')).toEqual({ b: { loc_W: -1 } })
    expect(Object.keys(renamePad(pads, 'a', 'readout').pads)).toEqual(['readout', 'b'])
    expect(renamePad(pads, 'a', 'b').error).toMatch(/already/)
    expect(renamePad(pads, 'a', '1x').error).toMatch(/letters/)
    expect(renamePad(pads, 'a', 'a').pads).toBe(pads)
  })

  it('stores only the sizes that were typed', () => {
    let pads = { a: { loc_W: 1, loc_H: 1 } }
    pads = setPadOption(pads, 'a', 'pad_gap', '20um')
    expect(pads.a).toEqual({ loc_W: 1, loc_H: 1, pad_gap: '20um' })
    expect(setPadOption(pads, 'a', 'pad_gap', '  ').a).toEqual({ loc_W: 1, loc_H: 1 })
  })

  it('the sizes are the defaults that are not a place', () => {
    expect(detailKeys(POCKET)).toEqual(['pad_gap', 'pad_width'])
    expect(detailKeys(CROSS)).toEqual(['claw_length', 'ground_spacing_back'])
  })
})
