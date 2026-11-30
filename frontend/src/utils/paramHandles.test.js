import { describe, expect, it } from 'vitest'
import { deltaForDrag, displaced, flattenHandles, handleLabel, newNumber, paramValue, parseTyped, dimensionLines, setIn, storeValue } from './paramHandles.js'

// Turning a drag into a parameter change (utils/paramHandles.js). A handle says where an edge is and how far it moves per unit
// of its parameter (mm); dragging it by (dx, dy) mm changes the parameter by the drag along that direction divided by it.

const edge = { param: 'pad_height', index: null, value: 90, unit: 'um', step: 4.5, x: 0, y: 0.105, vx: 0, vy: 1e-3, kind: 'edge', points: 2 }

describe('flattenHandles', () => {
  it('lists every handle with its parameter, value and unit', () => {
    const data = {
      params: [
        { name: 'pad_height', index: null, value: 90, unit: 'um', step: 4.5, handles: [{ x: 0, y: 1, vx: 0, vy: 1, kind: 'edge', points: 2, shape: 'a' }, { x: 0, y: -1, vx: 0, vy: -1, kind: 'edge', points: 2, shape: 'b' }] },
        { name: 'size', index: 1, value: 400, unit: '', step: 20, handles: [] },
        { name: 'flat', index: null, value: 1, unit: '', step: 1, handles: [{ x: 5, y: 5, vx: 1, vy: 0, kind: 'move', points: 4, shape: 'c' }] },
      ],
    }
    const flat = flattenHandles(data)
    expect(flat.map((h) => [h.param, h.index, h.key])).toEqual([
      ['pad_height', null, 'pad_height[]#0'],
      ['pad_height', null, 'pad_height[]#1'],
      ['flat', null, 'flat[]#0'],
    ])
    expect(flat[0]).toMatchObject({ value: 90, unit: 'um', x: 0, y: 1, vy: 1 })
  })

  it('an answer without parameters, or none at all, has no handles', () => {
    expect(flattenHandles(null)).toEqual([])
    expect(flattenHandles({ params: [] })).toEqual([])
  })
})

describe('deltaForDrag', () => {
  it('is the drag along the direction the edge moves, divided by how far it moves per unit', () => {
    expect(deltaForDrag(edge, 0, 0.01)).toBeCloseTo(10) // 10 um up: pad_height + 10
    expect(deltaForDrag(edge, 0, -0.005)).toBeCloseTo(-5)
  })

  it('ignores the part of the drag across the edge', () => {
    expect(deltaForDrag(edge, 0.5, 0.01)).toBeCloseTo(10)
    expect(deltaForDrag(edge, 0.5, 0)).toBeCloseTo(0)
  })

  it('an edge that moves half a unit per unit needs twice the drag', () => {
    expect(deltaForDrag({ ...edge, vy: 0.5e-3 }, 0, 0.01)).toBeCloseTo(20)
  })

  it('a diagonal handle uses the drag along its diagonal', () => {
    const d = { ...edge, vx: 1e-3, vy: 1e-3 }
    expect(deltaForDrag(d, 0.01, 0.01)).toBeCloseTo(10)
  })

  it('a handle that does not move has no effect', () => {
    expect(deltaForDrag({ ...edge, vx: 0, vy: 0 }, 1, 1)).toBe(0)
  })
})

describe('newNumber', () => {
  it('adds the change and rounds to what a person would type', () => {
    expect(newNumber(edge, 12.34567)).toBe(102.3) // 90 + 12.3: one decimal for lengths over 100
    expect(newNumber({ ...edge, value: 30 }, 0.123456)).toBe(30.12)
    expect(newNumber({ ...edge, value: 4 }, 0.12345)).toBe(4.123)
  })

  it('a length does not go negative', () => {
    expect(newNumber(edge, -500)).toBe(0)
  })

  it('a value that was zero or negative may go either way', () => {
    expect(newNumber({ ...edge, value: 0 }, -3)).toBe(-3)
    expect(newNumber({ ...edge, value: -10 }, -2)).toBe(-12)
  })
})

describe('paramValue', () => {
  it('keeps the unit of a Metal option', () => {
    expect(paramValue(edge, 95.5)).toBe('95.5um')
  })

  it('is a plain number for a number parameter', () => {
    expect(paramValue({ ...edge, unit: '' }, 95.5)).toBe(95.5)
  })

  it('replaces one element of a pair and keeps the other', () => {
    const pair = { ...edge, param: 'pad_size', index: 1, unit: '' }
    expect(paramValue(pair, 410, [250, 400])).toEqual([250, 410])
    expect(paramValue({ ...pair, index: 0 }, 260, [250, 400])).toEqual([260, 400])
    expect(paramValue(pair, 410, null)).toEqual([0, 410])
  })

  it('does not change the pair it was given', () => {
    const current = [250, 400]
    paramValue({ ...edge, index: 0, unit: '' }, 1, current)
    expect(current).toEqual([250, 400])
  })
})

describe('feedback while dragging', () => {
  it('labels the parameter with its new value, and the element of a pair', () => {
    expect(handleLabel(edge, 95)).toBe('pad_height 95 um')
    expect(handleLabel({ ...edge, param: 'pad_size', index: 0, unit: '' }, 260)).toBe('pad_size[0] 260')
  })

  it('moves the handle along its direction by the change', () => {
    expect(displaced(edge, 10)).toEqual({ x: 0, y: 0.105 + 0.01 })
  })
})

describe('parseTyped', () => {
  it('reads plain numbers, decimals and a trailing unit', () => {
    expect(parseTyped(edge, '120')).toBe(120)
    expect(parseTyped(edge, ' 12.5 ')).toBe(12.5)
    expect(parseTyped(edge, '120 um')).toBe(120)
    expect(parseTyped(edge, '1e2')).toBe(100)
  })

  it('refuses text, empty input and negative lengths', () => {
    expect(parseTyped(edge, '')).toBeNull()
    expect(parseTyped(edge, 'abc')).toBeNull()
    expect(parseTyped(edge, '12abc')).toBeNull()
    expect(parseTyped(edge, '-5')).toBeNull()
  })

  it('allows a negative number when the parameter is itself negative', () => {
    expect(parseTyped({ ...edge, value: -10 }, '-5')).toBe(-5)
  })
})

describe('dimensionLines', () => {
  it('draws from the edge back along its travel by the parameter\'s length', () => {
    const [d] = dimensionLines([{ ...edge, key: 'k', x: 0, y: 0.2 }], { param: 'pad_height', index: null })
    expect(d.a[0]).toBeCloseTo(0)
    expect(d.a[1]).toBeCloseTo(0.2 - 0.09) // 90 um below the edge
    expect(d.b).toEqual([0, 0.2])
    expect(d.text).toBe('pad_height 90 um')
  })

  it('measures from the metal edge, not the gap cut that moves with it', () => {
    // launchpad: the pocket edge is 58 um beyond the pad edge; the pad is what pad_height sizes, to the start of the taper
    const gap = { ...edge, key: 'g', subtract: true, x: 0, y: 0.2 + 0.058 }
    const pad = { ...edge, key: 'p', subtract: false, x: 0, y: 0.2 }
    const [d] = dimensionLines([gap, pad], { param: 'pad_height', index: null })
    expect(d.b).toEqual([0, 0.2])
    expect(d.a[1]).toBeCloseTo(0.2 - 0.09)
  })

  it('spans the two edges when a parameter moves opposite sides', () => {
    const lo = { ...edge, key: 'a', x: 0, y: -0.045, vy: -0.5e-3 }
    const hi = { ...edge, key: 'b', x: 0, y: 0.045, vy: 0.5e-3 }
    const [d] = dimensionLines([lo, hi], { param: 'pad_height', index: null })
    expect(d.a).toEqual([0, -0.045])
    expect(d.b).toEqual([0, 0.045])
  })

  it('is empty for another parameter or none, and can pick one element of a pair', () => {
    expect(dimensionLines([{ ...edge, key: 'k' }], null)).toEqual([])
    expect(dimensionLines([{ ...edge, key: 'k' }], { param: 'other', index: null })).toEqual([])
    const pair = [{ ...edge, key: 'a', param: 'size', index: 0 }, { ...edge, key: 'b', param: 'size', index: 1 }]
    expect(dimensionLines(pair, { param: 'size', index: 1 })).toHaveLength(1)
    expect(dimensionLines(pair, { param: 'size', index: null })).toHaveLength(2)
  })
})

describe('flattenHandles and the gap cut', () => {
  const h = (x, subtract) => ({ x, y: 0, vx: 1e-3, vy: 0, kind: 'edge', points: 2, shape: 's', subtract })

  it('offers only the metal edge when a parameter moves both the metal and its gap cut', () => {
    const flat = flattenHandles({ params: [{ name: 'pad_height', index: null, value: 80, unit: 'um', step: 4, handles: [h(0, false), h(-0.058, true)] }] })
    expect(flat).toHaveLength(1)
    expect(flat[0].x).toBe(0)
  })

  it('keeps the gap handle of a parameter that moves only the gap', () => {
    const flat = flattenHandles({ params: [{ name: 'pad_gap_height', index: null, value: 58, unit: 'um', step: 3, handles: [h(-0.058, true)] }] })
    expect(flat).toHaveLength(1)
  })
})

describe('dimensionLines from the measured dimension', () => {
  const dim = { a: [0, 0.04], va: [0, 0], b: [-0.08, 0.04], vb: [-1e-3, 0] }
  const h = { ...edge, key: 'k', param: 'pad_height', value: 80, dimension: dim }

  it('draws the measured pair, not a line guessed from the handle', () => {
    const [d] = dimensionLines([h], { param: 'pad_height', index: null })
    expect(d.a).toEqual([0, 0.04])
    expect(d.b).toEqual([-0.08, 0.04])
    expect(d.text).toBe('pad_height 80 um')
  })

  it('each end follows its own movement while the parameter is dragged', () => {
    const [d] = dimensionLines([h], { param: 'pad_height', index: null }, (x) => [x.x, x.y], () => 100)
    expect(d.a).toEqual([0, 0.04])
    expect(d.b[0]).toBeCloseTo(-0.1) // the far end moved 20 um further
    expect(d.text).toBe('pad_height 100 um')
  })

  it('draws nothing when the backend found no pair', () => {
    expect(dimensionLines([{ ...h, dimension: null }], { param: 'pad_height', index: null })).toEqual([])
  })

  it('flattenHandles carries the dimension on every handle of the parameter', () => {
    const flat = flattenHandles({ params: [{ name: 'p', index: null, value: 1, unit: 'um', step: 1, dimension: dim, handles: [{ x: 0, y: 0, vx: 1, vy: 0 }] }] })
    expect(flat[0].dimension).toEqual(dim)
  })
})

describe('values nested inside an option (a claw length in connection_pads)', () => {
  const claw = { ...edge, param: 'connection_pads.a.claw_length', path: ['connection_pads', 'a', 'claw_length'], label: 'a: claw_length', value: 30, unit: 'um' }

  it('setIn replaces one entry and leaves the original alone', () => {
    const before = { a: { claw_gap: '6um' } }
    const after = setIn(before, ['a', 'claw_length'], '40um')
    expect(after).toEqual({ a: { claw_gap: '6um', claw_length: '40um' } })
    expect(before).toEqual({ a: { claw_gap: '6um' } })
    expect(setIn(undefined, ['a', 'x'], 1)).toEqual({ a: { x: 1 } })
  })

  it('storeValue names the option and writes the number with its unit inside it', () => {
    expect(storeValue(claw, 42, { a: { connector_location: '0' } })).toEqual({ name: 'connection_pads', value: { a: { connector_location: '0', claw_length: '42um' } } })
  })

  it('storeValue for an ordinary parameter is unchanged', () => {
    expect(storeValue(edge, 95)).toEqual({ name: 'pad_height', value: '95um' })
  })

  it('the label names the pad and the length', () => {
    expect(handleLabel(claw, 30)).toBe('a: claw_length 30 um')
  })

  it('flattenHandles carries the path and label', () => {
    const flat = flattenHandles({ params: [{ name: claw.param, path: claw.path, label: claw.label, index: null, value: 30, unit: 'um', step: 1.5, handles: [{ x: 0, y: 0, vx: 1, vy: 0 }] }] })
    expect(flat[0]).toMatchObject({ path: claw.path, label: 'a: claw_length' })
  })
})
