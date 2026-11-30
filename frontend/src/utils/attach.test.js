import { describe, expect, it } from 'vitest'
import { addAttachment, setAttachment } from './layoutDoc.js'
import { alignShift, heldAlong, junctionGapChange, parallel, rulerGap } from './attach.js'

const inst = (id) => ({ id, component: 'Rectangle', params: {}, x: 0, y: 0, rotation: 0, mirror: false })
const doc = { tool: 'metal', name: 'a', chip: { size_x: 2, size_y: 2 }, instances: [inst('R1'), inst('R2'), inst('R3')], connections: [] }
const edge = (angle, element = 'rectangle') => ({ element, angle, level: 0, piece: 0, along: 0 })

describe('lining up and attaching', () => {
  it('a shift puts the first edge on the second edge\'s line, a gap off it along its facing', () => {
    const first = { point: [0.1, 0.5], normal: [-1, 0] }
    const second = { point: [0.3, 0.2], normal: [-1, 0] }
    expect(alignShift(first, second)[0]).toBeCloseTo(0.2, 9)
    expect(alignShift(first, second, 0.002)[0]).toBeCloseTo(0.198, 9) // 2 um further out, towards -x
    expect(parallel([1, 0], [-1, 0])).toBe(true)
    expect(parallel([1, 0], [0, 1])).toBe(false)
  })

  it('attaching keeps the component where it is along the edge: held by its middle at the point of the other edge it is at', () => {
    // a -x facing edge's along runs -y: clicked 20 um below its middle (y 1.31); the other edge clicked at its y 1.31, 5 um along
    const first = { point: [0, 1.29], normal: [-1, 0], edge: { along: 0.02 } }
    const second = { point: [0.01, 1.31], normal: [-1, 0], edge: { along: 0.005 } } // so its middle is at y 1.315
    expect(heldAlong(first, second)).toBeCloseTo(0.005, 9) // y 1.31 is 5 um along (-y) from y 1.315
  })

  it('a junction\'s metal gap: a free ground side moves along the junction, a held one changes its snap\'s gap', () => {
    const r = junctionGapChange([0, 0], [-0.04, 0], 40, 34)
    expect(r.shift[0]).toBeCloseTo(0.006, 9)
    expect(junctionGapChange([0, 0], [-0.04, 0], 40, 34, { angle: 180, gap: 0.001 }).gap).toBeCloseTo(-0.005, 9)
    expect(junctionGapChange([0, 0], [-0.04, 0], 40, 34, { angle: 90, gap: 0 }).error).toMatch(/across/)
  })

  it('the ruler sets the gap that makes it the length typed', () => {
    expect(rulerGap([0, 0], [0.01, 0], 0.016, { angle: 0, gap: 0.002 }).gap).toBeCloseTo(0.008, 9)
    expect(rulerGap([0, 0], [0.01, 0], 0.016, { angle: 90, gap: 0 }).error).toMatch(/across/)
  })

  it('an attachment is a snap by the child\'s edge; one parent, no loop; its gap and facing can be changed', () => {
    const a = addAttachment(doc, 'R1', edge(0), 'R2', edge(180), { gap: 0.002, face: 'flush' })
    expect(a.doc.connections[0]).toEqual({ id: 'c1', kind: 'snap', a: { instance: 'R1', port: 'edge:rectangle' }, b: { instance: 'R2', port: 'edge:rectangle' },
      params: { edge: edge(0), child_edge: edge(180), gap: 0.002, face: 'flush' } })
    expect(addAttachment(a.doc, 'R3', edge(0), 'R2', edge(180)).error).toMatch(/already positioned by c1/)
    expect(addAttachment(a.doc, 'R2', edge(0), 'R1', edge(180)).error).toMatch(/loop/)
    const t = setAttachment(a.doc, 'c1', { gap: 0, face: 'touch' })
    expect(t.connections[0].params).toEqual({ edge: edge(0), child_edge: edge(180) })
  })
})
