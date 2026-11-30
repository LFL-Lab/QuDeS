// DesignViewer: the Junction tool (J) and its three sub-tools.
//
//  - 'wire'  : click vertices of a lead wire; double-click / Enter finishes
//              -> onAddWire([[x, y], ...]) (the page POSTs /design/junctions).
//              Backspace removes the last vertex, Esc / right-click cancel.
//  - 'point' : click on a drawn wire -> onAddPoint(wireId, [x, y]); the point
//              snaps to a wire vertex, a segment midpoint, or onto the wire.
//  - 'line'  : a junction's integration line, two clicks
//              -> onAddJjLine(a, b) (entered from the Junctions table's Draw).
// Plus how wires / junctions / their backend previews (jj_preview) are drawn.
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POINT, WIRE, makeDesign, rect } from '../test-utils/designFixtures.js'
import { closePts, installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

const coords = (c) => c.querySelector('.viewer-coords').textContent
const draftPoints = (c) => c.querySelector('.jj-draft')?.getAttribute('points').split(' ').length ?? 0

describe('junction toolbar', () => {
  it('shows Draw wire / Place junction point / Snap only in junction mode', () => {
    const v = renderViewer(makeDesign(), { mode: 'component' })
    expect(screen.queryByRole('button', { name: 'Draw wire' })).toBeNull()
    v.rerender({ mode: 'junction', jjTool: 'wire' })
    expect(screen.getByRole('button', { name: 'Draw wire' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Place junction point' }))
    expect(v.onJjToolChange).toHaveBeenCalledWith('point')
  })
})

describe("junction 'wire' tool", () => {
  it('click vertices, Enter finishes: onAddWire gets the vertices', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    v.pointer.click(0.6, 0.8)
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.7, 0.9)
    // The draft polyline: 3 vertices + the live point under the cursor.
    expect(draftPoints(v.container)).toBe(4)
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(v.onAddWire).toHaveBeenCalledWith(closePts([[0.6, 0.8], [0.7, 0.8], [0.7, 0.9]]))
    expect(v.container.querySelector('.jj-draft')).toBeNull()
  })

  it('double-click finishes; the duplicate vertex from the double-click is dropped', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    v.pointer.click(0.6, 0.8)
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.7, 0.8) // second click of the double-click
    fireEvent.doubleClick(v.svg)
    expect(v.onAddWire).toHaveBeenCalledWith(closePts([[0.6, 0.8], [0.7, 0.8]]))
  })

  it('a single vertex is not a wire: Enter does nothing', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    v.pointer.click(0.6, 0.8)
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(v.onAddWire).not.toHaveBeenCalled()
  })

  it('Backspace removes the last vertex', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    v.pointer.click(0.6, 0.8)
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.7, 0.9)
    fireEvent.keyDown(window, { key: 'Backspace' })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(v.onAddWire).toHaveBeenCalledWith(closePts([[0.6, 0.8], [0.7, 0.8]]))
  })

  it('Esc cancels the draft without reaching the page; with no draft, Esc goes to the page', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    v.pointer.click(0.6, 0.8)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(v.container.querySelector('.jj-draft')).toBeNull()
    expect(v.onEscape).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(v.onEscape).toHaveBeenCalledTimes(1)
  })

  it('right-click cancels the draft', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    v.pointer.click(0.6, 0.8)
    fireEvent.contextMenu(v.svg)
    expect(v.container.querySelector('.jj-draft')).toBeNull()
  })

  it('switching the sub-tool or the mode drops the draft', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    v.pointer.click(0.6, 0.8)
    v.rerender({ jjTool: 'point' })
    expect(v.container.querySelector('.jj-draft')).toBeNull()
    v.rerender({ jjTool: 'wire' })
    v.pointer.click(0.6, 0.8)
    expect(v.container.querySelector('.jj-draft')).not.toBeNull()
    v.rerender({ mode: 'component' })
    expect(v.container.querySelector('.jj-draft')).toBeNull()
  })

  it('vertices snap like the ruler (pad corner) and Shift makes a segment horizontal / vertical', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    v.pointer.click(0.203, 0.597) // -> pad corner (0.2, 0.6)
    v.pointer.click(0.25, 0.83, { shiftKey: true }) // mostly vertical -> x stays 0.2
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(v.onAddWire).toHaveBeenCalledWith(closePts([[0.2, 0.6], [0.2, 0.83]]))
  })

  it('footer: "click to start a wire", then how to finish', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'wire' })
    expect(coords(v.container)).toBe('Click points to draw a junction wire · Shift = horizontal/vertical')
    v.pointer.move(0.6, 0.8)
    expect(coords(v.container)).toMatch(/click to start a wire$/)
    v.pointer.click(0.6, 0.8)
    expect(coords(v.container)).toMatch(/double-click \/ Enter finishes · Backspace undoes a point · Esc cancels$/)
  })

  it('hovering in junction mode does not report component hover', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction' })
    v.pointer.move(0.3, 0.5, {}, v.container.querySelector('[data-shape="0"]'))
    expect(v.onHover).not.toHaveBeenCalled()
  })
})

describe("junction 'point' tool", () => {
  const props = { mode: 'junction', jjTool: 'point', jjWires: [WIRE] }

  it('snaps to the segment midpoint of a wire and places the junction there', () => {
    const v = renderViewer(makeDesign(), props)
    v.pointer.move(0.302, 0.752)
    expect(coords(v.container)).toMatch(/^on wire1 \(segment midpoint\): x 300\.00 µm {3}y 750\.00 µm/)
    v.pointer.click(0.302, 0.752)
    expect(v.onAddPoint).toHaveBeenCalledWith('w1', closePts([[0.3, 0.75]])[0])
  })

  it('snaps to a wire vertex ("vertex"), or lands anywhere on the wire ("wire")', () => {
    const v = renderViewer(makeDesign(), props)
    v.pointer.move(0.302, 0.897)
    expect(coords(v.container)).toMatch(/^on wire1 \(vertex\): x 300\.00 µm {3}y 900\.00 µm/)
    v.pointer.click(0.305, 0.82)
    expect(v.onAddPoint).toHaveBeenLastCalledWith('w1', closePts([[0.3, 0.82]])[0])
  })

  it('off any wire: "move onto a wire" and a click places nothing', () => {
    const v = renderViewer(makeDesign(), props)
    v.pointer.move(0.8, 0.3)
    expect(coords(v.container)).toMatch(/move onto a wire$/)
    v.pointer.click(0.8, 0.3)
    expect(v.onAddPoint).not.toHaveBeenCalled()
  })

  it('without snapping the point is the closest point on the wire', () => {
    const v = renderViewer(makeDesign(), props)
    fireEvent.click(screen.getByRole('button', { name: 'Snap to vertices and edges' }))
    v.pointer.click(0.302, 0.752)
    expect(v.onAddPoint).toHaveBeenCalledWith('w1', closePts([[0.3, 0.752]])[0])
  })
})

describe("junction 'line' tool (integration line)", () => {
  it('two clicks report the line (only its direction is used by the backend)', () => {
    const v = renderViewer(makeDesign(), { mode: 'junction', jjTool: 'line', jjWires: [WIRE], jjPoints: [POINT] })
    expect(coords(v.container)).toMatch(/^Click the two ends of the junction integration line/)
    v.pointer.click(0.28, 0.75)
    expect(v.onAddJjLine).not.toHaveBeenCalled()
    expect(coords(v.container)).toMatch(/click the other end of the integration line · Esc cancels/)
    expect(coords(v.container)).not.toMatch(/double-click/)
    v.pointer.click(0.32, 0.75)
    expect(v.onAddJjLine).toHaveBeenCalledWith(...closePts([[0.28, 0.75], [0.32, 0.75]]))
    expect(v.onAddWire).not.toHaveBeenCalled()
  })
})

describe('drawn junctions in the SVG', () => {
  it('a wire is drawn with its width (um -> design units) and a center line; highlighted from the table', () => {
    const v = renderViewer(makeDesign(), { jjWires: [WIRE], jjHighlight: 'w1' })
    const g = v.container.querySelector('.layer-jj .jj-wire')
    expect(g).toHaveClass('highlight')
    expect(g.querySelector('.jj-wire-body').getAttribute('stroke-width')).toBe('0.003') // 3 um in mm
    expect(g.querySelector('.jj-wire-line').getAttribute('points')).toBe('0.3,-0.6 0.3,-0.9')
  })

  it('with a backend preview (jj_preview.wires) the wire is drawn as the built metal instead', () => {
    const d = makeDesign({ jj_preview: { wires: { w1: [rect(0.298, 0.6, 0.302, 0.9)] } } })
    const v = renderViewer(d, { jjWires: [WIRE] })
    expect(v.container.querySelector('.jj-wire-metal')).not.toBeNull()
    expect(v.container.querySelector('.jj-wire-body')).toBeNull()
  })

  it('a junction point: a marker circle and its gap (length along x wire width across)', () => {
    const v = renderViewer(makeDesign(), { jjWires: [WIRE], jjPoints: [POINT] })
    const g = v.container.querySelector('.jj-point')
    const c = g.querySelector('circle')
    expect([c.getAttribute('cx'), c.getAttribute('cy')]).toEqual(['0.3', '-0.75'])
    expect(Number(c.getAttribute('r'))).toBeCloseTo(5 / v.pointer.view.scale, 6) // the marker is 5 px wide on screen
    const gap = g.querySelector('polygon.jj-gap').getAttribute('points').split(' ').map((p) => p.split(',').map(Number))
    const ys = gap.map(([, y]) => -y)
    const xs = gap.map(([x]) => x)
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(0.002, 6) // 2 um gap along the (vertical) wire
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(0.003, 6) // 3 um wire width
  })

  it('Qiskit Metal junction shapes are shown "superseded" once junctions are drawn (only drawn ones are simulated)', () => {
    const v = renderViewer(makeDesign(), { jjWires: [WIRE], jjPoints: [POINT] })
    expect(v.container.querySelector('.layer-junctions')).toHaveClass('superseded')
  })

  it('with jj_preview.points: the built gap(s) and the integration line (auto = faint, drawn = solid)', () => {
    const d = makeDesign({ jj_preview: { points: { p1: [
      { name: 'JJ1a', gap: [rect(0.29, 0.748, 0.295, 0.752)], line: [[0.29, 0.75], [0.295, 0.75]], drawn: false },
      { name: 'JJ1b', gap: [rect(0.305, 0.748, 0.31, 0.752)], line: [[0.305, 0.75], [0.31, 0.75]], drawn: true },
    ] } } })
    const v = renderViewer(d, { jjWires: [WIRE], jjPoints: [{ ...POINT, kind: 'squid_sym' }] })
    expect(v.container.querySelectorAll('.jj-point path.jj-gap')).toHaveLength(2)
    expect(v.container.querySelector('.jj-point polygon.jj-gap')).toBeNull() // no client-side guess
    const lines = v.container.querySelectorAll('.jj-point .port-intline')
    expect(lines[0]).toHaveClass('auto')
    expect(lines[1]).not.toHaveClass('auto')
  })

  it('a junction highlighted from the table gets the highlight class', () => {
    const v = renderViewer(makeDesign(), { jjWires: [WIRE], jjPoints: [POINT], jjHighlight: 'p1' })
    expect(v.container.querySelector('.jj-point')).toHaveClass('highlight')
    expect(v.container.querySelector('.jj-wire')).not.toHaveClass('highlight')
  })
})
