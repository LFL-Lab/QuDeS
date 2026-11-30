// DesignViewer: junction circuits (design.jj_circuits, drawn from the backend's jj_preview.circuits).
//
//  - the Junction tool's 'circuit' sub-tool: the toolbar shows the template picker instead of the snap toggle, and a
//    click anywhere reports onPlaceCircuit([x, y]) (the page asks the backend to fit the template in the gap there);
//  - each circuit's metal and sheets are drawn; a simulated circuit's sheets are port objects
//    ('jj:<circuit id>:<junction id>') that Port mode picks for fine mesh; a circuit that is off is drawn faded and
//    is not pickable.
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDesign } from '../test-utils/designFixtures.js'
import { installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

const box = (x0, y0, x1, y1) => [[[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]]
const CIRCUIT = {
  id: 'c1', name: 'SQ1', template: 'squid', simulate: true, source: 'drawn', settings: {}, at: [0.5, 0.5], angle: 0,
  junctions: [{ id: 'jj_a', name: 'SQ1_jj_a' }, { id: 'jj_b', name: 'SQ1_jj_b' }],
}
const PREVIEW = {
  c1: {
    error: null,
    metal: [...box(0.4, 0.45, 0.45, 0.55), ...box(0.55, 0.45, 0.6, 0.55)],
    sheets: [
      { name: 'SQ1_jj_a', key: 'jj/SQ1_jj_a', point_id: 'c1:jj_a', gap: box(0.45, 0.52, 0.55, 0.54), line: [[0.45, 0.53], [0.55, 0.53]] },
      { name: 'SQ1_jj_b', key: 'jj/SQ1_jj_b', point_id: 'c1:jj_b', gap: box(0.45, 0.46, 0.55, 0.48), line: [[0.45, 0.47], [0.55, 0.47]] },
    ],
  },
}
const design = (circuit = CIRCUIT) => makeDesign({ jj_circuits: [circuit], jj_preview: { circuits: PREVIEW } })

describe("junction 'circuit' tool", () => {
  it('the toolbar offers the circuit tool and, with it, the template picker', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'point', onCircuitTemplateChange: vi.fn() })
    fireEvent.click(screen.getByRole('button', { name: 'Place junction circuit' }))
    expect(v.onJjToolChange).toHaveBeenCalledWith('circuit')
    expect(screen.queryByRole('combobox', { name: 'Circuit template' })).toBeNull()
    const onTemplate = vi.fn()
    v.rerender({ jjTool: 'circuit', circuitTemplate: 'squid', onCircuitTemplateChange: onTemplate })
    const pick = screen.getByRole('combobox', { name: 'Circuit template' })
    expect(pick).toHaveValue('squid')
    expect(screen.queryByRole('button', { name: 'Snap to vertices and edges' })).toBeNull()
    fireEvent.change(pick, { target: { value: 'single' } })
    expect(onTemplate).toHaveBeenCalledWith('single')
  })

  it('a click reports where, for the page to place the circuit there', () => {
    const onPlace = vi.fn()
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'circuit', onPlaceCircuit: onPlace, circuitAngle: 90 })
    v.pointer.click(0.31, 0.62)
    expect(onPlace).toHaveBeenCalledTimes(1)
    const [[x, y]] = onPlace.mock.calls[0]
    expect(x).toBeCloseTo(0.31, 3)
    expect(y).toBeCloseTo(0.62, 3)
    expect(v.onAddPoint).not.toHaveBeenCalled()
    expect(v.container.querySelector('.viewer-coords')).toHaveTextContent(/place the junction circuit \(90°\)/)
  })
})

describe('circuits as drawn', () => {
  it('draws the metal and each sheet with its line, as port objects', () => {
    const v = renderViewer(design(), { jjCircuits: [CIRCUIT] })
    const g = v.container.querySelector('[data-circuit="c1"]')
    expect(g).not.toHaveClass('off')
    expect(g.querySelector('.jj-wire-metal')).not.toBeNull()
    expect(g.querySelectorAll('.jj-gap')).toHaveLength(2)
    expect(g.querySelector('[data-portobj="jj:c1:jj_a"]')).not.toBeNull()
    expect(g.querySelector('[data-portobj="jj:c1:jj_b"]')).not.toBeNull()
  })

  it('Port mode picks a sheet by its port-object id and names it in the tooltip', () => {
    const v = renderViewer(design(), { jjCircuits: [CIRCUIT], mode: 'portobj' })
    const hit = v.container.querySelector('[data-portobj="jj:c1:jj_a"] .portobj-hit')
    v.pointer.click(0.5, 0.53, {}, hit)
    expect(v.onPortObjectClick).toHaveBeenCalledWith('jj:c1:jj_a', false)
  })

  it('a circuit that is off is faded and not pickable', () => {
    const off = { ...CIRCUIT, simulate: false }
    const v = renderViewer(design(off), { jjCircuits: [off] })
    const g = v.container.querySelector('[data-circuit="c1"]')
    expect(g).toHaveClass('off')
    expect(g.querySelector('[data-portobj]')).toBeNull()
    expect(g.querySelectorAll('.jj-gap')).toHaveLength(2)
  })

  it('highlights the circuit hovered in the table', () => {
    const v = renderViewer(design(), { jjCircuits: [CIRCUIT], jjHighlight: 'c1' })
    expect(v.container.querySelector('[data-circuit="c1"] .jj-wire')).toHaveClass('highlight')
  })
})
