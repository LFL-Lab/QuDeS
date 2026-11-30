import { describe, expect, it } from 'vitest'
import { addChip, addCornerFillets, addGroundFillet, groundFilletsOf, removeChip } from './stackDoc.js'

// Ground fillets on a single chip (no stack): entries carry no chip and their points are in the chip's own frame.
describe('ground fillets of a single chip', () => {
  const single = { tool: 'metal', name: 'd', chip: { size_x: 4, size_y: 4 }, instances: [], connections: [] }

  it('picked corners become entries without a chip, in the chip frame', () => {
    const out = addCornerFillets(single, null, [[0.1, 0.2], [0.3, 0.4]], 0.005)
    expect(out.ids).toEqual(['GF1', 'GF2'])
    expect(out.doc.ground_fillets).toEqual([
      { id: 'GF1', radius: 0.005, at: [0.1, 0.2] },
      { id: 'GF2', radius: 0.005, at: [0.3, 0.4] },
    ])
    // picked again at another radius: the same entry, its radius changed
    const again = addCornerFillets(out.doc, null, [[0.1, 0.2]], 0.01)
    expect(again.doc.ground_fillets[0]).toEqual({ id: 'GF1', radius: 0.01, at: [0.1, 0.2] })
    expect(again.ids).toEqual([])
  })

  it('lists them with their points as they are, and leaves a stack chip\'s entries out', () => {
    const doc = { ...single, ground_fillets: [{ id: 'GF1', radius: 0.005, at: [0.1, 0.2] }, { id: 'GF2', radius: 0.005, within: [[[0, 0], [1, 0], [1, 1]]] }] }
    expect(groundFilletsOf(doc, null)).toEqual([
      { id: 'GF1', radius: 0.005, at: [0.1, 0.2], localAt: [0.1, 0.2] },
      { id: 'GF2', radius: 0.005, within: [[[0, 0], [1, 0], [1, 1]]], local: [[[0, 0], [1, 0], [1, 1]]] },
    ])
  })

  it('go to the bottom chip when a chip is added, and back when the stack is one chip again', () => {
    const doc = { ...single, ground_fillets: [{ id: 'GF1', radius: 0.005, at: [0.1, 0.2] }] }
    const two = addChip(doc).doc
    expect(two.ground_fillets).toEqual([{ id: 'GF1', radius: 0.005, at: [0.1, 0.2], chip: 'chip1' }])
    const withTop = addCornerFillets(two, 'chip2', [[0.5, 0.5]], 0.005).doc
    const back = removeChip(withTop, 'chip2')
    expect(back.stack).toBeUndefined()
    expect(back.ground_fillets).toEqual([{ id: 'GF1', radius: 0.005, at: [0.1, 0.2] }]) // the removed chip's corner went with it
  })

  it('a drawn region has no chip either', () => {
    const out = addGroundFillet(single, null, [0, 0, 1, 2], 0.005)
    expect(out.doc.ground_fillets).toEqual([{ id: 'GF1', radius: 0.005, within: [[[0, 0], [1, 0], [1, 2], [0, 2]]] }])
  })
})
