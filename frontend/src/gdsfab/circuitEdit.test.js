import { describe, expect, it } from 'vitest'
import {
  addJunction, addPad, addWire, deletePart, flipJunction, handlesOf, moveHandle, nearestOnWire, partOf, setPart,
} from './circuitEdit.js'

// Editing a junction circuit's spec by hand: handles, moving them (junctions stay on their wires), adding wires,
// junctions and pads, deleting (a wire takes its junctions with it), flipping and setting one field.

const SPEC = {
  pads: [{ id: 'island', at: [0, 0], dir: 0 }],
  wires: [{ id: 'lead', points: [[0, 0], [10, 0]], width: 2 }, { id: 'bar', points: [[10, -5], [10, 5]], width: 3 }],
  junctions: [{ id: 'jj', name: 'jj', wire: 'lead', at: [5, 0], angle: 0, width: 0.3 }],
}

describe('junction circuit editing', () => {
  it('lists a handle for every pad, wire point and junction', () => {
    const h = handlesOf(SPEC, 'jj:jj')
    expect(h.map((x) => x.key)).toEqual(['pad:island', 'pt:lead:0', 'pt:lead:1', 'pt:bar:0', 'pt:bar:1', 'jj:jj'])
    expect(h.find((x) => x.selected).key).toBe('jj:jj')
  })

  it('finds the nearest point on a wire and its direction', () => {
    expect(nearestOnWire(SPEC, [4, 1])).toMatchObject({ wire: 'lead', at: [4, 0], angle: 0, dist: 1 })
    expect(nearestOnWire(SPEC, [11, 3])).toMatchObject({ wire: 'bar', at: [10, 3], angle: 90 })
  })

  it('moves a pad, a wire point, and a junction along its wire only', () => {
    expect(moveHandle(SPEC, 'pad:island', [1, 2]).pads[0].at).toEqual([1, 2])
    const s = moveHandle(SPEC, 'jj:jj', [7, 4])
    expect(s.junctions[0]).toMatchObject({ at: [7, 0], wire: 'lead' })
    // the wire turned upright: its junction follows onto it and keeps pointing along it
    const t = moveHandle(SPEC, 'pt:lead:1', [0, 10])
    expect(t.junctions[0].at).toEqual([0, 5])
    expect(t.junctions[0].angle).toBe(90)
    expect(SPEC.junctions[0].at).toEqual([5, 0]) // the spec given is never changed
  })

  it('adds a wire, a junction on the nearest wire, and a pad', () => {
    const s = addWire(SPEC, [[0, 5], [0, 5], [6, 5]], 1.5)
    expect(s.wires.at(-1)).toEqual({ id: 'wire1', points: [[0, 5], [6, 5]], width: 1.5 })
    const sizes = { width: 0.3, finger_length: 1, taper_length: 0.5, gap: 0.2 }
    const j = addJunction(s, [3, 5.4], sizes)
    expect(j.junctions.at(-1)).toEqual({ id: 'jj1', name: 'jj1', wire: 'wire1', at: [3, 5], angle: 0, ...sizes })
    expect(addJunction(SPEC, [50, 50], sizes)).toBeNull() // no wire near
    expect(addJunction(s, [3, 5.4], { width: 0.3 })).toBeNull() // its sizes not all set: nothing is filled in
    expect(addJunction(s, [3, 5.4])).toBeNull()
    const ring = [[0, -0.8], [-2, -0.8], [-2, 0.8], [0, 0.8]]
    const pad = { inset: 1, back: 3, side: 3, shift: 0, cutout: ring, triangle: null }
    expect(addPad(SPEC, [20, 0], 180, pad).pads.at(-1)).toEqual({ id: 'pad1', at: [20, 0], dir: 180, ...pad })
  })

  it('deletes parts: a wire with its junctions, a point unless it would leave one', () => {
    expect(deletePart(SPEC, 'pt:lead').junctions).toEqual([])
    expect(deletePart(SPEC, 'jj:jj').junctions).toEqual([])
    expect(deletePart(SPEC, 'pad:island').pads).toEqual([])
    const three = addWire(SPEC, [[0, 9], [3, 9], [6, 9]], 1)
    expect(deletePart(three, 'pt:wire1:1').wires.at(-1).points).toEqual([[0, 9], [6, 9]])
    expect(deletePart(SPEC, 'pt:lead:0').wires.map((w) => w.id)).toEqual(['bar']) // two points: the wire goes
  })

  it('flips a junction and sets one field', () => {
    expect(flipJunction(SPEC, 'jj').junctions[0].angle).toBe(180)
    expect(setPart(SPEC, 'wire', 'bar', 'width', '2.5').wires[1].width).toBe(2.5)
    const ring = [[0, -1], [-2, -1], [-2, 1], [0, 1]]
    expect(setPart(SPEC, 'pad', 'island', 'cutout', ring).pads[0].cutout).toEqual(ring) // a cut-out is set as it is
    expect(setPart(SPEC, 'pad', 'island', 'triangle', null).pads[0].triangle).toBeNull()
    expect(partOf(SPEC, 'pt:bar:1')).toMatchObject({ kind: 'wire', id: 'bar' })
    expect(partOf(SPEC, 'jj:jj').part.width).toBe(0.3)
  })
})

describe('sizes that have to be above 0', () => {
  it('addWire leaves the spec alone for a width of 0, a negative width or no width', () => {
    for (const width of [0, -3, '', 'x']) expect(addWire(SPEC, [[0, 5], [6, 5]], width)).toEqual(SPEC)
  })

  it('setPart ignores an emptied box and a wire or junction size that is not above 0', () => {
    const s = addWire(SPEC, [[0, 5], [6, 5]], 2)
    const id = s.wires.at(-1).id
    expect(setPart(s, 'wire', id, 'width', '')).toEqual(s)
    expect(setPart(s, 'wire', id, 'width', '0')).toEqual(s)
    expect(setPart(s, 'wire', id, 'width', '-1')).toEqual(s)
    expect(setPart(s, 'wire', id, 'width', '4').wires.at(-1).width).toBe(4)
  })

  it('addJunction refuses a size of 0', () => {
    const s = addWire(SPEC, [[0, 5], [6, 5]], 2)
    const sizes = { width: 0.2, finger_length: 5, taper_length: 3, gap: 0.1 }
    expect(addJunction(s, [3, 5], sizes)).not.toBeNull()
    expect(addJunction(s, [3, 5], { ...sizes, gap: 0 })).toBeNull()
  })
})
