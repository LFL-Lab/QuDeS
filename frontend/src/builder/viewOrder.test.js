import { describe, expect, it } from 'vitest'
import { inViewOrder, restacked } from './viewOrder.js'

// The canvas's draw order (builder/viewOrder.js): a view-only list of shape ids, the last drawn on top; shapes it does not
// list (new ones) come after it, in the definition's order; Bring to front / Send to back move the picked shapes.

const shapes = ['s1', 's2', 's3', 's4'].map((id) => ({ id }))
const ids = (list) => list.map((s) => s.id)

describe('the view order', () => {
  it('none: the definition order; a saved one first, then shapes it does not know (and not the gone ones)', () => {
    expect(ids(inViewOrder(shapes, null))).toEqual(['s1', 's2', 's3', 's4'])
    expect(ids(inViewOrder(shapes, ['s3', 's9', 's1']))).toEqual(['s3', 's1', 's2', 's4'])
  })

  it('to the front, to the back, several at once keeping their own order', () => {
    expect(restacked(shapes, null, ['s1'], true)).toEqual(['s2', 's3', 's4', 's1'])
    expect(restacked(shapes, ['s2', 's3', 's4', 's1'], ['s1'], false)).toEqual(['s1', 's2', 's3', 's4'])
    expect(restacked(shapes, null, ['s3', 's1'], true)).toEqual(['s2', 's4', 's1', 's3'])
  })
})
