import { describe, expect, it } from 'vitest'
import { constrainAxis, describe as describeMeasure, formatAngle, formatLength, measure, nearestCandidate } from './measure.js'

// Measuring on the Design canvases (utils/measure.js): the distance between two points with its horizontal and vertical parts and its
// angle; lengths are shown in micrometers below a millimeter and in millimeters above.

describe('measure', () => {
  it('gives the distance, its parts and the angle counter-clockwise from +x', () => {
    const m = measure([0, 0], [3, 4])
    expect(m.dist).toBeCloseTo(5)
    expect([m.dx, m.dy]).toEqual([3, 4])
    expect(m.angle).toBeCloseTo(53.1301, 3)
  })

  it('signs follow the direction from the first point to the second', () => {
    expect(measure([5, 5], [2, 9])).toMatchObject({ dx: -3, dy: 4 })
    expect(measure([0, 0], [-1, 0]).angle).toBeCloseTo(180)
    expect(measure([0, 0], [0, -1]).angle).toBeCloseTo(-90)
  })

  it('two identical points are a distance of zero at angle zero', () => {
    expect(measure([2, 2], [2, 2])).toEqual({ dx: 0, dy: 0, dist: 0, angle: 0 })
  })
})

describe('formatting', () => {
  it.each([
    [0, '0 µm'],
    [0.0005, '0.5 µm'],
    [0.01, '10 µm'],
    [0.1234567, '123.5 µm'],
    [0.999, '999 µm'],
    [1, '1 mm'],
    [1.23456789, '1.2346 mm'],
    [-0.25, '-250 µm'],
    [-2, '-2 mm'],
  ])('%s mm is %s', (mm, text) => {
    expect(formatLength(mm)).toBe(text)
  })

  it('angles are shown between 0 and 360 degrees', () => {
    expect(formatAngle(35.2)).toBe('35.2°')
    expect(formatAngle(-90)).toBe('270°')
    expect(formatAngle(450)).toBe('90°')
    expect(formatAngle(0)).toBe('0°')
  })

  it('a description has the distance, both parts and the angle, converted to millimeters', () => {
    expect(describeMeasure([0, 0], [300, 400], 0.001)).toBe('500 µm   Δx 300 µm   Δy 400 µm   ∠53.13°') // micrometer input
    expect(describeMeasure([0, 0], [3, 4])).toBe('5 mm   Δx 3 mm   Δy 4 mm   ∠53.13°')
  })
})

describe('constrainAxis', () => {
  it('keeps the longer of the two parts', () => {
    expect(constrainAxis([0, 0], [10, 3])).toEqual([10, 0])
    expect(constrainAxis([0, 0], [2, -9])).toEqual([0, -9])
    expect(constrainAxis([1, 1], [4, 4])).toEqual([4, 1]) // a tie is horizontal
  })
})

describe('nearestCandidate', () => {
  const c = [{ at: [0, 0], id: 'a' }, { at: [10, 0], id: 'b' }, { at: [5, 5], id: 'c' }]

  it('is the nearest one within tolerance', () => {
    expect(nearestCandidate([9, 1], c, 3).id).toBe('b')
    expect(nearestCandidate([4, 4], c, 3).id).toBe('c')
  })

  it('is null when nothing is near, or there is nothing', () => {
    expect(nearestCandidate([100, 100], c, 3)).toBeNull()
    expect(nearestCandidate([0, 0], [], 3)).toBeNull()
  })
})
