// DesignViewer: the cross-section line of Q2D / Palace mode analysis (mode 'xsec'): two clicks ->
// onSetCrossSection(a, b) (page: stored in the Model & GDS settings, in mm); the line set is drawn A -> B.
import { fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDesign } from '../test-utils/designFixtures.js'
import { closePts, installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

const coords = (c) => c.querySelector('.viewer-coords').textContent

describe("cross-section 'xsec' tool", () => {
  it('footer hint asks for the first end, then the other', () => {
    const v = renderViewer(makeDesign(), { mode: 'xsec' })
    expect(coords(v.container)).toMatch(/^Click the two ends of the cross-section line, across the conductors/)
    v.pointer.click(0.7, 0.8)
    expect(coords(v.container)).toMatch(/click the other end of the cross-section line · Esc cancels$/)
  })

  it('the second click finishes the line: onSetCrossSection(a, b)', () => {
    const v = renderViewer(makeDesign(), { mode: 'xsec' })
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.7, 0.9)
    expect(v.onSetCrossSection).toHaveBeenCalledWith(...closePts([[0.7, 0.8], [0.7, 0.9]]))
    expect(v.onAddPortLine).not.toHaveBeenCalled()
  })

  it('Esc after the first click cancels it', () => {
    const v = renderViewer(makeDesign(), { mode: 'xsec' })
    v.pointer.click(0.7, 0.8)
    fireEvent.keyDown(window, { key: 'Escape' })
    v.pointer.click(0.7, 0.9)
    expect(v.onSetCrossSection).not.toHaveBeenCalled()
  })

  it('draws the line that is set, with its A and B ends, in any mode', () => {
    const v = renderViewer(makeDesign(), { mode: 'component', crossSection: [[0.1, 0.2], [0.5, 0.2]] })
    const g = v.container.querySelector('[data-testid="xsec-line"]')
    expect(g).not.toBeNull()
    expect([...g.querySelectorAll('text')].map((t) => t.textContent)).toEqual(['A', 'B'])
    v.rerender({ crossSection: null })
    expect(v.container.querySelector('[data-testid="xsec-line"]')).toBeNull()
  })
})
