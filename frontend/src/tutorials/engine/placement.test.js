import { describe, expect, it } from 'vitest'
import { placeCard } from './placement.js'

// The coach card goes beside the highlighted element, on a side with room, and never leaves the screen.
const view = { width: 1000, height: 700 }
const card = { width: 300, height: 200 }
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height })

describe('placeCard', () => {
  it('centers the card when there is no target', () => {
    const p = placeCard(null, card, view)
    expect(p.side).toBe('center')
    expect(p.left).toBe(350)
  })
  it('prefers the right side when it fits', () => {
    const p = placeCard(rect(100, 300, 100, 40), card, view)
    expect(p.side).toBe('right')
    expect(p.left).toBeGreaterThan(200)
  })
  it('honors a requested side if it fits', () => {
    expect(placeCard(rect(400, 300, 100, 40), card, view, 'bottom').side).toBe('bottom')
  })
  it('falls back to another side when the requested one has no room', () => {
    const p = placeCard(rect(800, 300, 190, 40), card, view, 'right')
    expect(p.side).not.toBe('right')
  })
  it('keeps the card inside the viewport', () => {
    const p = placeCard(rect(0, 0, 50, 20), card, view, 'left')
    expect(p.left).toBeGreaterThanOrEqual(0)
    expect(p.top).toBeGreaterThanOrEqual(0)
    expect(p.left + card.width).toBeLessThanOrEqual(view.width)
  })
  it('floats inside a target that fills the screen', () => {
    const p = placeCard(rect(0, 0, 1000, 700), card, view)
    expect(p.left + card.width).toBeLessThanOrEqual(view.width)
    expect(p.top + card.height).toBeLessThanOrEqual(view.height)
  })
})
