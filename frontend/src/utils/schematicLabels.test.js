import { describe, expect, it } from 'vitest'
import { placeLabels } from './schematicLabels.js'

const part = (id, x, y, rotation = 0, type = 'capacitor') => ({ id, type, x, y, rotation, mirror: false, params: {} })
const wire = (id, a, b) => ({ id, route: 'hv', a: { component: a[0], terminal: a[1] }, b: { component: b[0], terminal: b[1] } })
const doc = (components, wires = []) => ({ components, wires })
const label = (id, text = `${id} 100 fF`) => ({ id, text })

describe('label placement', () => {
  it('puts a horizontal part\'s label above it, centered', () => {
    const at = placeLabels(doc([part('C1', 100, 100)]), [label('C1')]).get('C1')
    expect(at.anchor).toBe('middle')
    expect(at.x).toBe(100)
    expect(at.y).toBeLessThan(100)
  })

  it('puts a vertical part\'s label to its right, starting just beside it', () => {
    const at = placeLabels(doc([part('C1', 100, 100, 90)]), [label('C1')]).get('C1')
    expect(at.anchor).toBe('start')
    expect(at.x).toBeGreaterThan(100)
    expect(at.x).toBeLessThan(140)
    expect(Math.abs(at.y - 104)).toBeLessThan(2) // level with the part
  })

  it('goes to the other side when the preferred one is taken by a part', () => {
    const parts = [part('C1', 100, 100, 90), part('R1', 160, 100, 90, 'resistor')]
    const at = placeLabels(doc(parts), [label('C1')]).get('C1')
    expect(at.anchor).toBe('end')
    expect(at.x).toBeLessThan(100)
  })

  it('goes to the other side when a wire runs through the preferred one', () => {
    const parts = [part('C1', 100, 100, 90), part('C2', 140, -40, 90), part('C3', 140, 240, 90)]
    const wires = [wire('w1', ['C2', '2'], ['C3', '1'])] // a vertical wire at x = 140 from y = 0 to 200, right of C1
    expect(placeLabels(doc(parts), [label('C1')]).get('C1').anchor).toBe('start') // the right side is free without it
    const at = placeLabels(doc(parts, wires), [label('C1')]).get('C1')
    expect(at.anchor).toBe('end')
  })

  it('keeps the preferred side when both are taken, instead of wandering off', () => {
    const parts = [part('C1', 100, 100, 90), part('A', 160, 100, 90), part('B', 40, 100, 90)]
    const at = placeLabels(doc(parts), [label('C1')]).get('C1')
    expect(at.anchor).toBe('start')
  })

  it('does not put two labels on top of each other', () => {
    // two horizontal parts side by side, closer than their long labels are wide
    const parts = [part('C1', 100, 100), part('C2', 190, 100)]
    const at = placeLabels(doc(parts), [label('C1', 'C1 a long value text'), label('C2', 'C2 a long value text')])
    const box = (id) => {
      const { x, y } = at.get(id)
      const width = 'C1 a long value text'.length * 6.3 // the estimate placeLabels uses
      return { x0: x - width / 2, x1: x + width / 2, y0: y - 9, y1: y + 3 }
    }
    const [a, b] = [box('C1'), box('C2')]
    expect(a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0).toBe(false)
  })

  it('skips parts that are not on the sheet', () => {
    expect(placeLabels(doc([]), [label('X')]).size).toBe(0)
  })
})
