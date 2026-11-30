// DesignViewer: the Port tool (P, HFSS Driven Modal ports) and the Open-end
// tool (O).
//
// Port sub-tools (buttons after the Ports button):
//  - 'lumped-line' : two clicks -> onAddPortLine(a, b)          (page: POST /design/ports)
//  - 'lumped-edge' : click a metal edge
//                    -> onPickPortEdge('lumped-edge', edge, layer, at, 'metal')
//                                                              (page: POST /design/ports/propose, kind 'edge')
//  - 'wave'        : click a metal edge OR the chip outline
//                    -> onPickPortEdge('wave', edge, layer, at, 'metal' | 'chip')
//  - 'wave-line'   : (entered from the Ports table's Draw) two clicks -> onAddPortLine(a, b)
// Open-end tool: click a metal edge -> onPickEdge(edge, layer) (page: POST /design/open-ends/propose).
//
// Edges are [[x0, y0], [x1, y1]] in the ring's own order: the fixture pad
// ring runs (0.2,0.4) (0.4,0.4) (0.4,0.6) (0.2,0.6), so its top edge is
// [[0.4, 0.6], [0.2, 0.6]]; the chip outline's top edge is [[1, 1], [0, 1]].
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LUMPED_PORT, WAVE_PORT, makeDesign } from '../test-utils/designFixtures.js'
import { closePts, installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

const coords = (c) => c.querySelector('.viewer-coords').textContent
const lineAttrs = (el) => ['x1', 'y1', 'x2', 'y2'].map((a) => Number(el.getAttribute(a)))
const PAD_TOP = [[0.4, 0.6], [0.2, 0.6]]

describe('port toolbar', () => {
  it('shows the three port tools in port mode; the active one is pressed; picking one calls onPortToolChange', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-line' })
    expect(screen.getByRole('button', { name: 'Lumped port' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Lumped port from a metal edge' }))
    expect(v.onPortToolChange).toHaveBeenCalledWith('lumped-edge')
    fireEvent.click(screen.getByRole('button', { name: 'Wave port' }))
    expect(v.onPortToolChange).toHaveBeenLastCalledWith('wave')
  })

  it('the snap toggle is only offered for the drawn lumped port', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-line' })
    expect(screen.getByRole('button', { name: 'Snap to vertices and edges' })).toBeInTheDocument()
    v.rerender({ portTool: 'wave' })
    expect(screen.queryByRole('button', { name: 'Snap to vertices and edges' })).toBeNull()
  })

  it.each([
    ['lumped-line', 'Click the two ends of a lumped port line (signal to ground)'],
    ['lumped-edge', 'Click a metal edge (e.g. a launch pad end) to extend a lumped port from it to ground'],
    ['wave', 'Click a CPW end (or the chip outline) on the chip region edge for a wave port'],
    ['wave-line', "Click the two ends of the port's integration line (x-y plane; wave ports use it along the port edge, lumped ports need it on the port) · Esc cancels"],
  ])('footer hint for %s', (portTool, hint) => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool })
    expect(coords(v.container)).toBe(hint)
  })
})

describe("port 'lumped-line' tool", () => {
  it('the second click finishes the port line: onAddPortLine(a, b)', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-line' })
    v.pointer.click(0.7, 0.8)
    expect(coords(v.container)).toMatch(/click the other end of the port line · Esc cancels$/)
    v.pointer.click(0.7, 0.9)
    expect(v.onAddPortLine).toHaveBeenCalledWith(...closePts([[0.7, 0.8], [0.7, 0.9]]))
    expect(v.container.querySelector('.jj-draft')).toBeNull()
  })

  it('ends snap to geometry (here the pad corner)', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-line' })
    v.pointer.click(0.402, 0.598)
    v.pointer.click(0.45, 0.8)
    expect(v.onAddPortLine).toHaveBeenCalledWith(...closePts([[0.4, 0.6], [0.45, 0.8]]))
  })

  it('Esc after the first click cancels it', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-line' })
    v.pointer.click(0.7, 0.8)
    fireEvent.keyDown(window, { key: 'Escape' })
    v.pointer.click(0.7, 0.9) // now a first click again
    expect(v.onAddPortLine).not.toHaveBeenCalled()
  })

  it('switching the port tool drops a half-drawn line', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-line' })
    v.pointer.click(0.7, 0.8)
    fireEvent.click(screen.getByRole('button', { name: 'Lumped port' }))
    expect(v.container.querySelector('.jj-draft')).toBeNull()
  })
})

describe("port 'wave-line' tool", () => {
  it('two clicks report the integration line like a lumped line (the page routes it to the wave port)', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'wave-line' })
    v.pointer.click(0.95, 0.51)
    v.pointer.click(0.95, 0.53)
    expect(v.onAddPortLine).toHaveBeenCalledWith(...closePts([[0.95, 0.51], [0.95, 0.53]]))
  })
})

describe("port 'lumped-edge' tool", () => {
  it('hovering near a metal edge highlights it and says how long it is', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-edge' })
    v.pointer.move(0.3, 0.603)
    const hover = v.container.querySelector('line.open-edge-hover.port-edge-hover')
    expect(lineAttrs(hover)).toEqual([0.4, -0.6, 0.2, -0.6])
    expect(coords(v.container)).toBe('edge 200 µm long · click to extend a lumped port from it to ground')
  })

  it('clicking sends the tool, edge, layer, click point and source to onPickPortEdge', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-edge' })
    v.pointer.click(0.3, 0.603)
    expect(v.onPickPortEdge).toHaveBeenCalledWith('lumped-edge', PAD_TOP, 1, closePts([[0.3, 0.603]])[0], 'metal')
  })

  it('the chip outline is not an edge for a lumped port: nothing highlighted, click does nothing', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-edge' })
    v.pointer.click(0.8, 0.998)
    expect(v.container.querySelector('.open-edge-hover')).toBeNull()
    expect(v.onPickPortEdge).not.toHaveBeenCalled()
  })

  it('gap (cutout) edges and Qiskit Metal junction shapes are not metal edges', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-edge' })
    v.pointer.click(0.12, 0.5) // 20 um inside the pocket's left edge x = 0.1: only a cutout edge within reach
    v.pointer.click(0.28, 0.5) // on the rect_jj edge (x = 0.28), 80 um from the pad edges
    expect(v.onPickPortEdge).not.toHaveBeenCalled()
  })
})

describe("port 'wave' tool", () => {
  it('can pick the chip outline itself (source "chip")', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'wave' })
    v.pointer.move(0.8, 0.998)
    expect(coords(v.container)).toBe('chip edge 1 mm long · click to place a wave port here')
    v.pointer.click(0.8, 0.998)
    expect(v.onPickPortEdge).toHaveBeenCalledWith('wave', [[1, 1], [0, 1]], 1, closePts([[0.8, 0.998]])[0], 'chip')
  })

  it('where a CPW trace ends on the chip edge, the metal edge wins over the outline it lies on', () => {
    const v = renderViewer(makeDesign(), { mode: 'port', portTool: 'wave' })
    v.pointer.move(0.999, 0.5)
    expect(coords(v.container)).toBe('edge 20 µm long · click to place a wave port here')
    v.pointer.click(0.999, 0.5)
    expect(v.onPickPortEdge).toHaveBeenCalledWith('wave', [[1, 0.49], [1, 0.51]], 1, closePts([[0.999, 0.5]])[0], 'metal')
  })

  it("the chip outline's layer is the design's first layer", () => {
    const v = renderViewer(makeDesign({ layers: [3, 5] }), { mode: 'port', portTool: 'wave' })
    v.pointer.click(0.8, 0.998)
    expect(v.onPickPortEdge.mock.calls[0][2]).toBe(3)
  })
})

describe('ports in the SVG', () => {
  it('a lumped port with a drawn line (line_user) has a solid arrow; the default line is faint', () => {
    const v = renderViewer(makeDesign(), { ports: [{ ...LUMPED_PORT, line_user: LUMPED_PORT.line }] })
    expect(v.container.querySelector('.layer-ports .port-intline')).not.toHaveClass('auto')
  })

  it('Driven Terminal (waveLines off): a wave port shows no integration line; a lumped port still does', () => {
    const v = renderViewer(makeDesign(), { ports: [WAVE_PORT, LUMPED_PORT], waveLines: false })
    expect(v.container.querySelector('.port.port-wave .port-intline')).toBeNull()
    expect(v.container.querySelector('.port.port-lumped .port-intline')).not.toBeNull()
  })

  it('a lumped port is its footprint polygon plus its integration line with an arrowhead', () => {
    const v = renderViewer(makeDesign(), { ports: [LUMPED_PORT] })
    const g = v.container.querySelector('.layer-ports .port.port-lumped')
    expect(g.querySelector(':scope > polygon').getAttribute('points')).toBe('0.695,-0.8 0.705,-0.8 0.705,-0.9 0.695,-0.9 0.695,-0.8')
    const arrow = g.querySelector('.port-intline')
    expect(arrow).toHaveClass('auto') // the default (body -> ground) line is drawn faint
    // The shaft stops where the 10 px (= 10 um) arrowhead starts.
    expect(lineAttrs(arrow.querySelector('line'))).toEqual([0.7, -0.8, 0.7, expect.closeTo(-0.89, 6)])
    expect(arrow.querySelector('polygon.port-arrow')).not.toBeNull()
  })

  it('a wave port is a dotted line along the chip edge (first footprint side); its mesh window band comes from portMeshWindows', () => {
    const v = renderViewer(makeDesign(), { ports: [WAVE_PORT], portMeshWindows: { p2: WAVE_PORT.mesh_window } })
    const g = v.container.querySelector('.port.port-wave')
    expect(lineAttrs(g.querySelector('line.port-wave-line'))).toEqual([1, -0.412, 1, -0.588])
    expect(lineAttrs(g.querySelector('line.port-mesh-band'))).toEqual([1, -0.46, 1, -0.54])
    // Its default (not user-drawn) line is drawn faint.
    expect(g.querySelector('.port-intline')).toHaveClass('auto')
  })

  it('no mesh window band unless portMeshWindows has an entry for that port (port.mesh_* fields are ignored)', () => {
    const wave = { ...WAVE_PORT, mesh_um: 5, mesh_local: true, mesh_window: [[1, 0.46], [1, 0.54]] }
    const v = renderViewer(makeDesign(), { ports: [wave, { ...WAVE_PORT, id: 'p3', name: 'Port3' }], portMeshWindows: { p3: [[1, 0.46], [1, 0.54]] } })
    const [g2, g3] = v.container.querySelectorAll('.port.port-wave')
    expect(g2.querySelector('.port-mesh-band')).toBeNull()
    expect(g3.querySelector('.port-mesh-band')).not.toBeNull()
    v.rerender({ portMeshWindows: {} })
    expect(v.container.querySelector('.port-mesh-band')).toBeNull()
  })

  it('a drawn wave-port line (line_user) is solid, not faint', () => {
    const v = renderViewer(makeDesign(), { ports: [{ ...WAVE_PORT, line_user: WAVE_PORT.line }] })
    expect(v.container.querySelector('.port-intline')).not.toHaveClass('auto')
  })

  it('highlighted (hovered / pinned in the Ports table) and error ports get their classes', () => {
    const v = renderViewer(makeDesign(), {
      ports: [LUMPED_PORT, { ...WAVE_PORT, error: 'Not on the edge of the chip region' }],
      portHighlight: 'p1',
    })
    const [lumped, wave] = v.container.querySelectorAll('.layer-ports .port')
    expect(lumped).toHaveClass('highlight')
    expect(wave).toHaveClass('port-error')
    expect(wave).not.toHaveClass('highlight')
  })

  it('a port whose line has zero length draws no arrow', () => {
    const v = renderViewer(makeDesign(), { ports: [{ ...LUMPED_PORT, line: [[0.7, 0.8], [0.7, 0.8]] }] })
    expect(v.container.querySelector('.port-intline')).toBeNull()
  })
})

// Port mode (select kind "Port", mode 'portobj'): ports are click targets,
// each port <g data-portobj="port:<id>">; a wave port also has an invisible wide
// line (.portobj-hit) since it is only a thin line. Click selects only that port
// (onPortObjectClick(key, false)); Ctrl/Shift/Meta+click is additive (true); a
// click on empty space is (null, false) (clears). The page owns the selection,
// passed back as selectedPortObjects (class "selected"); hovering gives class
// "hover" and a tooltip (port name + "wave port"/"lumped port"). Other modes
// never call onPortObjectClick.
describe('Port mode (select kind Port)', () => {
  const ports = [LUMPED_PORT, WAVE_PORT]
  const lumpedEl = (v) => v.container.querySelector('[data-portobj="port:p1"] > polygon')
  const waveHit = (v) => v.container.querySelector('[data-portobj="port:p2"] .portobj-hit')
  const tip = (v) => v.container.querySelector('.viewer-tooltip')

  const render = (props = {}) => {
    const onPortObjectClick = vi.fn()
    const v = renderViewer(makeDesign(), { mode: 'portobj', ports, onPortObjectClick, ...props })
    return { v, onPortObjectClick }
  }

  it('clicking a lumped port polygon selects only it: onPortObjectClick("port:p1", false)', () => {
    const { v, onPortObjectClick } = render()
    v.pointer.click(0.7, 0.85, {}, lumpedEl(v))
    expect(onPortObjectClick).toHaveBeenCalledOnce()
    expect(onPortObjectClick).toHaveBeenCalledWith('port:p1', false)
  })

  it("clicking a wave port's invisible hit line calls onPortObjectClick(\"port:p2\", false)", () => {
    const { v, onPortObjectClick } = render()
    expect(waveHit(v)).not.toBeNull()
    v.pointer.click(1, 0.5, {}, waveHit(v))
    expect(onPortObjectClick).toHaveBeenCalledWith('port:p2', false)
  })

  it.each([['ctrlKey'], ['shiftKey'], ['metaKey']])('%s + click is additive (second argument true)', (key) => {
    const { v, onPortObjectClick } = render()
    v.pointer.click(0.7, 0.85, { [key]: true }, lumpedEl(v))
    expect(onPortObjectClick).toHaveBeenCalledWith('port:p1', true)
  })

  it('clicking empty space reports (null, false) so the page clears the selection', () => {
    const { v, onPortObjectClick } = render()
    v.pointer.click(0.8, 0.3)
    expect(onPortObjectClick).toHaveBeenCalledWith(null, false)
  })

  it('selectedPortObjects marks exactly those ports with class "selected"', () => {
    const { v } = render({ selectedPortObjects: ['port:p2'] })
    expect(v.container.querySelector('[data-portobj="port:p2"]')).toHaveClass('selected')
    expect(v.container.querySelector('[data-portobj="port:p1"]')).not.toHaveClass('selected')
  })

  it('hovering a port gives it class "hover" and a tooltip with its name and kind; leaving clears both', () => {
    const { v } = render()
    v.pointer.move(0.7, 0.85, {}, lumpedEl(v))
    expect(v.container.querySelector('[data-portobj="port:p1"]')).toHaveClass('hover')
    expect(tip(v).textContent).toBe('Port1lumped port')
    v.pointer.move(1, 0.5, {}, waveHit(v))
    expect(v.container.querySelector('[data-portobj="port:p1"]')).not.toHaveClass('hover')
    expect(v.container.querySelector('[data-portobj="port:p2"]')).toHaveClass('hover')
    expect(tip(v).textContent).toBe('Port2wave port')
    v.pointer.move(0.8, 0.3)
    expect(v.container.querySelector('.port.hover')).toBeNull()
    expect(tip(v)).toBeNull()
  })

  it('in the other select modes ports are not targets: no hover class, no onPortObjectClick', () => {
    for (const mode of ['component', 'metal', 'gap']) {
      const onPortObjectClick = vi.fn()
      const v = renderViewer(makeDesign(), { mode, ports, onPortObjectClick })
      v.pointer.move(0.7, 0.85, {}, lumpedEl(v))
      v.pointer.click(0.7, 0.85, {}, lumpedEl(v))
      v.pointer.click(0.8, 0.3)
      expect(onPortObjectClick).not.toHaveBeenCalled()
      expect(v.container.querySelector('.port.hover')).toBeNull()
      v.unmount()
    }
  })

  it('footer hint', () => {
    const { v } = render()
    expect(coords(v.container)).toBe('Click a wave port, lumped port or junction (Ctrl/Shift adds) · then press Fine mesh')
  })
})

describe('Open-end tool', () => {
  it('hover: the metal edge is highlighted with an open-end hint', () => {
    const v = renderViewer(makeDesign(), { mode: 'open' })
    v.pointer.move(0.3, 0.603)
    const hover = v.container.querySelector('line.open-edge-hover')
    expect(hover).not.toHaveClass('port-edge-hover')
    expect(coords(v.container)).toBe('edge 200 µm long · click to leave it open to ground')
  })

  it('click: onPickEdge(edge, layer)', () => {
    const v = renderViewer(makeDesign(), { mode: 'open' })
    v.pointer.click(0.3, 0.603)
    expect(v.onPickEdge).toHaveBeenCalledWith(PAD_TOP, 1)
    expect(v.onPickPortEdge).not.toHaveBeenCalled()
  })

  it('the chip outline cannot be opened; nothing near: no call', () => {
    const v = renderViewer(makeDesign(), { mode: 'open' })
    v.pointer.click(0.8, 0.998)
    v.pointer.click(0.8, 0.85)
    expect(v.onPickEdge).not.toHaveBeenCalled()
  })

  it('open ends are drawn as their cutout polygons; the one hovered in the table is highlighted', () => {
    const ends = [
      { id: 'o1', name: 'open1', polygon: [[[0.2, 0.6], [0.4, 0.6], [0.4, 0.62], [0.2, 0.62], [0.2, 0.6]]] },
      { id: 'o2', name: 'open2', polygon: [[[0.2, 0.38], [0.4, 0.38], [0.4, 0.4], [0.2, 0.4], [0.2, 0.38]]] },
    ]
    const v = renderViewer(makeDesign(), { openEnds: ends, openHighlight: 'o2' })
    const polys = v.container.querySelectorAll('.layer-open-ends polygon.open-end')
    expect(polys).toHaveLength(2)
    expect(polys[1]).toHaveClass('highlight')
    expect(polys[0]).not.toHaveClass('highlight')
  })

  it('footer hint', () => {
    const v = renderViewer(makeDesign(), { mode: 'open' })
    expect(coords(v.container)).toBe('Click a metal edge (e.g. a CPW end at the region cut) to leave it open to ground')
  })
})
