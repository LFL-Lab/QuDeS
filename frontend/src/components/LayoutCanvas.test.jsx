import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LayoutCanvas from './LayoutCanvas.jsx'
import { chipRect, componentPaths, dashedPieces, fitCamera, mergedPath, polygonsPath, unionBounds, viewRect } from '../utils/layoutGeometry.js'

// Junctions, Pins and the grid are in the tool bar's View panel: open it (when it is not open yet).
function openView() {
  const view = screen.getByRole('button', { name: 'View' })
  if (view.getAttribute('aria-expanded') !== 'true') fireEvent.click(view)
}

// Layout preview: draws the built design (metal, cut-outs, ground) and puts a pin on every port.
// Pins are the connection handles (click / keyboard); instances not positioned by a snap can be
// dragged; the wheel zooms and a drag on the background pans.

const SQUARE = [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]
const HOLE = [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]], [[1, 1], [1, 3], [3, 3], [3, 1], [1, 1]]]

const design = {
  bounds: [-1, -1, 5, 3],
  chips: [{ name: 'main', bounds: [-1, -1, 5, 3] }],
  ground: [{ chip: 'main', layer: 1, polygons: [HOLE] }],
  shapes: [
    { id: 0, component: 'A', element: '1/0', subtract: false, helper: false, polygons: [SQUARE] },
    { id: 1, component: 'A', element: '1/1', subtract: true, helper: false, polygons: [HOLE] },
    { id: 2, component: 'B', element: '1/0', subtract: false, helper: false, polygons: [SQUARE] },
    { id: 3, component: 'B', element: 'jj', subtract: false, helper: true, polygons: [SQUARE] },
  ],
}
const instances = {
  A: { x: 0, y: 0, ports: [{ name: 'o1', x: 1, y: 0.5, angle: 0 }], placed_by: null },
  B: { x: 2, y: 0, ports: [{ name: 'o1', x: 2, y: 0.5, angle: 180 }], placed_by: 'c1' },
}
const doc = (connections = []) => ({
  tool: 'gdsfactory',
  name: 'd',
  chip: { size_x: 6, size_y: 4 },
  instances: [
    { id: 'A', component: 'a', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
    { id: 'B', component: 'b', params: {}, x: 2, y: 0, rotation: 0, mirror: false },
  ],
  connections,
})

function renderCanvas(props = {}) {
  const handlers = { onSelect: vi.fn(), onPinClick: vi.fn(), onMove: vi.fn() }
  const utils = render(<LayoutCanvas design={design} instances={instances} doc={doc()} selected={null} pending={null} {...handlers} {...props} />)
  return { ...utils, ...handlers }
}

describe('path helpers', () => {
  it('writes every ring of every polygon, holes included', () => {
    expect(polygonsPath([[SQUARE[0]]])).toBe('M0 0L1 0L1 1L0 1L0 0Z')
    expect(polygonsPath([HOLE]).match(/M/g)).toHaveLength(2)
    expect(polygonsPath(undefined)).toBe('')
  })

  it('splits shapes into metal and cut-outs per component and ignores helpers', () => {
    const paths = componentPaths(design.shapes)
    expect([...paths.keys()]).toEqual(['A', 'B'])
    expect(paths.get('A').metal).not.toBe('')
    expect(paths.get('A').cut).not.toBe('')
    expect(paths.get('B').cut).toBe('')
    expect(paths.get('B').metal).toBe(polygonsPath([SQUARE])) // the helper square is not added
  })

  it('dashedPieces keeps only what the view shows of an outline, each piece with its length along it', () => {
    // a 10 x 10 square seen through a window over the middle of its bottom edge
    const pieces = dashedPieces([[0, 0], [10, 0], [10, 10], [0, 10]], [4, -1, 6, 1], true)
    expect(pieces).toEqual([{ a: [4, 0], b: [6, 0], offset: 4 }])
    // the closing edge, from (0, 10) back to (0, 0): 30 along the outline before it
    expect(dashedPieces([[0, 0], [10, 0], [10, 10], [0, 10]], [-1, 4, 1, 6], true)).toEqual([{ a: [0, 6], b: [0, 4], offset: 34 }])
    expect(dashedPieces([[0, 0], [10, 0]], [20, 20, 30, 30])).toEqual([])
  })

  it('viewRect is the part of the design in the view, a margin wider', () => {
    expect(viewRect({ cx: 1, cy: 2, scale: 100 }, { w: 200, h: 100 }, 1, 0)).toEqual([0, 1.5, 2, 2.5])
    expect(viewRect({ cx: 1, cy: 2, scale: 100 }, { w: 200, h: 100 }, -1, 0)).toEqual([-2, 1.5, 0, 2.5]) // mirrored
  })

  it('mergedPath joins overlapping polygons into one outline (no empty overlap under the even-odd rule)', () => {
    const a = [[[0, 0], [2, 0], [2, 1], [0, 1], [0, 0]]]
    const b = [[[1, 0], [3, 0], [3, 1], [1, 1], [1, 0]]]
    const d = mergedPath([[a], [b]])
    expect(d.match(/M/g)).toHaveLength(1) // one ring: the two became one
    expect(mergedPath([])).toBe('')
  })

  it('a junction\'s device (its taper, fingers and gaps traced) is kept apart from the junction metal', () => {
    const p = componentPaths([
      { component: 'J', kind: 'junction', element: 'taper', polygons: [SQUARE] },
      { component: 'J', kind: 'junction', element: 'device', polygons: [SQUARE] },
    ]).get('J')
    expect(p.parts.junction).toHaveLength(1)
    expect(p.parts.device).toHaveLength(1)
  })

  it('a cut-out that goes through the metal (a junction cut-out) is kept apart, to be drawn over the metal', () => {
    const p = componentPaths([{ component: 'J', kind: 'poly', subtract: true, cuts_metal: true, polygons: [SQUARE] }]).get('J')
    expect(p.parts.over).toHaveLength(1)
    expect(p.cut).toBe('')
  })
})

describe('fitCamera', () => {
  it('centers the bounds and scales them into the viewport with a margin', () => {
    const cam = fitCamera([0, 0, 10, 5], { w: 1000, h: 1000 })
    expect(cam).toEqual({ cx: 5, cy: 2.5, scale: 92 })
    expect(fitCamera([0, 0, 1, 10], { w: 1000, h: 500 }).scale).toBeCloseTo(46)
  })

  it('survives zero-size bounds', () => {
    expect(Number.isFinite(fitCamera([1, 1, 1, 1], { w: 100, h: 100 }).scale)).toBe(true)
  })
})

describe('LayoutCanvas', () => {
  it('draws the chip, the ground, and each component with its metal and cut-outs', () => {
    const { container } = renderCanvas()
    expect(container.querySelector('.lc-chip')).toBeInTheDocument()
    expect(container.querySelector('.lc-ground')).toBeInTheDocument()
    expect(container.querySelectorAll('[data-component]')).toHaveLength(2)
    expect(container.querySelector('[data-cut-of="A"]')).toBeInTheDocument()
    expect(container.querySelector('[data-cut-of="B"]')).toBeNull()
  })

  it('draws every cut-out under all the metal, so a trace in the pocket of another component is not covered by it', () => {
    const { container } = renderCanvas()
    const order = [...container.querySelectorAll('.lc-cuts, [data-component]')]
    expect(order[0]).toHaveClass('lc-cuts') // before every component, whichever one the cut belongs to
    expect(order.slice(1).map((e) => e.dataset.component)).toEqual(['A', 'B'])
    expect(container.querySelector('[data-component="A"] .lc-cut')).toBeNull()
  })

  it('draws the cut-outs only where the built ground has no metal: a corner filled back stays ground, as in the x-ray', () => {
    const { container } = renderCanvas()
    const cuts = container.querySelector('.lc-cuts')
    expect(cuts.getAttribute('clip-path')).toBe('url(#lc-not-ground)')
    const clip = container.querySelector('clipPath#lc-not-ground path')
    expect(clip.getAttribute('clip-rule')).toBe('evenodd')
    // the far-off square, then the ground's own rings: inside it, not inside the ground
    expect(clip.getAttribute('d')).toBe(`M-1e5 -1e5H1e5V1e5H-1e5Z${container.querySelector('.lc-ground').getAttribute('d')}`)
  })

  it('a click on a pocket still picks its component', () => {
    const { container, onSelect } = renderCanvas()
    fireEvent.mouseDown(container.querySelector('[data-cut-of="A"]'), { button: 0 })
    expect(onSelect).toHaveBeenCalledWith('A')
  })

  it('says how to start when there is no design yet', () => {
    renderCanvas({ design: null, instances: null, doc: { ...doc(), instances: [] } })
    expect(screen.getByText('Add a component from the library to start.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Fit' })).toBeEnabled() // there is still a chip to frame
  })

  describe('chip outline', () => {
    const outline = () => screen.getByTestId('chip-outline')
    const emptyDoc = (chip) => ({ ...doc(), chip, instances: [] })

    it('is drawn from the chip size before anything is built, centered on the origin', () => {
      renderCanvas({ design: null, instances: null, doc: emptyDoc({ size_x: 6, size_y: 4 }) })
      expect(outline()).toHaveAttribute('x', '-3')
      expect(outline()).toHaveAttribute('y', '-2')
      expect(outline()).toHaveAttribute('width', '6')
      expect(outline()).toHaveAttribute('height', '4')
    })

    it('follows the size as it is edited, and is labeled with it', () => {
      const { rerender } = renderCanvas({ design: null, instances: null, doc: emptyDoc({ size_x: 6, size_y: 4 }) })
      expect(screen.getByText('6 × 4 mm')).toBeInTheDocument()
      rerender(<LayoutCanvas design={null} instances={null} doc={emptyDoc({ size_x: 10, size_y: 2.5 })} selected={null} pending={null} />)
      expect(outline()).toHaveAttribute('width', '10')
      expect(outline()).toHaveAttribute('height', '2.5')
      expect(screen.getByText('10 × 2.5 mm')).toBeInTheDocument()
    })

    it('is left out while the size is not a positive number', () => {
      renderCanvas({ design: null, instances: null, doc: emptyDoc({ size_x: '', size_y: 4 }) })
      expect(screen.queryByTestId('chip-outline')).toBeNull()
      expect(screen.queryByText(/\d mm$/)).toBeNull() // no chip size label (the grid's unit list says mm too)
    })

    it('a new size reframes the view so the whole chip is visible', () => {
      const { container, rerender } = renderCanvas({ design: null, instances: null, doc: emptyDoc({ size_x: 6, size_y: 4 }) })
      const world = () => container.querySelector('svg > g').getAttribute('transform')
      const before = world()
      rerender(<LayoutCanvas design={null} instances={null} doc={emptyDoc({ size_x: 60, size_y: 40 })} selected={null} pending={null} />)
      expect(world()).not.toBe(before)
    })
  })

  it('has one pin per port, named instance.port, marking the connected ones', () => {
    const connected = doc([{ id: 'c1', a: { instance: 'A', port: 'o1' }, b: { instance: 'B', port: 'o1' }, kind: 'snap', params: {} }])
    renderCanvas({ doc: connected })
    expect(screen.getAllByRole('button', { name: /^Pin / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Pin A.o1', 'Pin B.o1'])
    expect(screen.getByRole('button', { name: 'Pin A.o1' })).toHaveClass('connected')
  })

  it('reports a pin click, by mouse and by keyboard, without selecting or panning', () => {
    const { onPinClick, onSelect } = renderCanvas()
    fireEvent.click(screen.getByRole('button', { name: 'Pin A.o1' }))
    expect(onPinClick).toHaveBeenCalledWith('A', 'o1', expect.anything())
    fireEvent.keyDown(screen.getByRole('button', { name: 'Pin B.o1' }), { key: 'Enter' })
    expect(onPinClick).toHaveBeenLastCalledWith('B', 'o1', expect.anything())
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Pin A.o1' }))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('shows the pending pin and how to finish the connection', () => {
    renderCanvas({ pending: { instance: 'A', port: 'o1' } })
    expect(screen.getByRole('button', { name: 'Pin A.o1' })).toHaveClass('pending')
    expect(screen.getByRole('button', { name: 'Pin A.o1' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/to connect to A\.o1/)).toBeInTheDocument()
  })

  it('labels the pins of the selected component', () => {
    const { container } = renderCanvas({ selected: 'A' })
    expect(container.querySelectorAll('.lc-pin text').length).toBeGreaterThan(0)
    expect(container.querySelector('[data-component="A"]')).toHaveClass('selected')
  })

  it('selects a component when it is pressed and clears the selection on a background click', () => {
    const { container, onSelect } = renderCanvas()
    fireEvent.mouseDown(container.querySelector('[data-component="A"]'), { button: 0 })
    expect(onSelect).toHaveBeenCalledWith('A')
    fireEvent.mouseUp(window)
    fireEvent.mouseDown(screen.getByRole('img', { name: 'Layout preview' }), { button: 0 })
    fireEvent.mouseUp(window)
    expect(onSelect).toHaveBeenLastCalledWith(null)
  })

  it('drags a free component and reports its new position in mm', () => {
    const { container, onMove } = renderCanvas()
    fireEvent.mouseDown(container.querySelector('[data-component="A"]'), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 160, clientY: 100 })
    fireEvent.mouseUp(window)
    expect(onMove).toHaveBeenCalledTimes(1)
    const [id, x, y] = onMove.mock.calls[0]
    expect(id).toBe('A')
    expect(x).toBeGreaterThan(0)
    expect(y).toBe(0)
  })

  describe('the grid', () => {
    afterEach(() => localStorage.clear())
    const scale = (container) => Number(container.querySelector('.layout-canvas').dataset.cam.split(',')[2])

    it('with Snap on, a dragged component lands on a grid point - any spacing, down to nanometers', () => {
      const { container, onMove } = renderCanvas()
      openView()
      fireEvent.change(screen.getByRole('textbox', { name: 'Grid spacing' }), { target: { value: '5' } })
      fireEvent.change(screen.getByRole('combobox', { name: 'Grid unit' }), { target: { value: 'nm' } }) // 5, then nm: 5 nm
      expect(screen.getByRole('textbox', { name: 'Grid spacing' })).toHaveValue('5')
      fireEvent.click(screen.getByRole('checkbox', { name: 'Snap to grid' }))
      const s = scale(container)
      fireEvent.mouseDown(container.querySelector('[data-component="A"]'), { button: 0, clientX: 100, clientY: 100 })
      fireEvent.mouseMove(window, { clientX: 100 + 0.12345678 * s, clientY: 100 - 0.0300013 * s })
      fireEvent.mouseUp(window)
      const [, x, y] = onMove.mock.calls[0]
      expect(Math.abs(x / 5e-6 - Math.round(x / 5e-6))).toBeLessThan(1e-6)
      expect(Math.abs(y / 5e-6 - Math.round(y / 5e-6))).toBeLessThan(1e-6)
      expect(x).toBeCloseTo(0.123455, 6)
    })

    it('with Snap on at 0.5 mm, a drag that ends between points goes to the nearest one', () => {
      const { container, onMove } = renderCanvas()
      openView()
      fireEvent.change(screen.getByRole('combobox', { name: 'Grid unit' }), { target: { value: 'mm' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'Grid spacing' }), { target: { value: '0.5' } })
      fireEvent.blur(screen.getByRole('textbox', { name: 'Grid spacing' })) // applied when the box is left
      fireEvent.click(screen.getByRole('checkbox', { name: 'Snap to grid' }))
      const s = scale(container)
      fireEvent.mouseDown(container.querySelector('[data-component="A"]'), { button: 0, clientX: 100, clientY: 100 })
      fireEvent.mouseMove(window, { clientX: 100 + 0.7 * s, clientY: 100 - 0.2 * s })
      fireEvent.mouseUp(window)
      expect(onMove).toHaveBeenCalledWith('A', 0.5, 0)
    })

    it('is drawn when shown; too fine to see, it is drawn at a coarser multiple and says so', () => {
      renderCanvas()
      expect(screen.queryByTestId('grid-lines')).toBeNull()
      openView()
      fireEvent.click(screen.getByRole('checkbox', { name: 'Show grid' }))
      expect(screen.getByTestId('grid-lines')).toBeInTheDocument()
      fireEvent.change(screen.getByRole('combobox', { name: 'Grid unit' }), { target: { value: 'nm' } })
      expect(screen.getByText(/lines every/)).toBeInTheDocument()
    })
  })

  it('a dropped component stays where it was put until the build that moves it arrives (it does not jump back)', () => {
    const { container, onMove, rerender } = renderCanvas()
    const comp = () => container.querySelector('[data-component="A"]')
    fireEvent.mouseDown(comp(), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 160, clientY: 100 })
    fireEvent.mouseUp(window)
    const [, x, y] = onMove.mock.calls[0]
    expect(comp().getAttribute('transform')).toMatch(/^translate\(/) // held at the drop, not back at the built position
    const props = { design, doc: doc(), selected: null, pending: null, onSelect: vi.fn(), onPinClick: vi.fn(), onMove }
    // an answer for the old document (the build that was already running) does not move it back
    rerender(<LayoutCanvas {...props} design={{ ...design }} instances={{ ...instances }} />)
    expect(comp().getAttribute('transform')).toMatch(/^translate\(/)
    // the build of the new position arrives: the component is drawn where the build says
    rerender(<LayoutCanvas {...props} design={{ ...design }} instances={{ ...instances, A: { ...instances.A, x, y } }} />)
    expect(comp().getAttribute('transform')).toBeNull()
  })

  it('does not drag a component that a snap connection positions', () => {
    const { container, onMove, onSelect } = renderCanvas()
    fireEvent.mouseDown(container.querySelector('[data-component="B"]'), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 200, clientY: 100 })
    fireEvent.mouseUp(window)
    expect(onSelect).toHaveBeenCalledWith('B')
    expect(onMove).not.toHaveBeenCalled()
  })

  it('a click without movement is not a drag', () => {
    const { container, onMove } = renderCanvas()
    fireEvent.mouseDown(container.querySelector('[data-component="A"]'), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseUp(window)
    expect(onMove).not.toHaveBeenCalled()
  })

  it('a click on a junction between two pins opens its connection', () => {
    const onSelectJunction = vi.fn()
    const withJJ = { ...design, shapes: [...design.shapes, { id: 9, component: 'c3_jj', element: 'wire', kind: 'junction', subtract: false, helper: false, polygons: [SQUARE] }] }
    const { container } = renderCanvas({ design: withJJ, junctionComponents: new Map([['c3_jj', 'c3']]), onSelectJunction })
    const part = container.querySelector('[data-component="c3_jj"] .lc-junction')
    expect(part).toHaveClass('pick') // clickable, unlike a qubit's own junction
    fireEvent.mouseDown(part, { button: 0, clientX: 5, clientY: 5 })
    expect(onSelectJunction).toHaveBeenCalledWith('c3')
  })

  it('a junction whose connection is open is drawn selected', () => {
    const withJJ = { ...design, shapes: [...design.shapes, { id: 9, component: 'c3_jj', element: 'wire', kind: 'junction', subtract: false, helper: false, polygons: [SQUARE] }] }
    const { container, rerender } = renderCanvas({ design: withJJ, junctionComponents: new Map([['c3_jj', 'c3']]) })
    expect(container.querySelector('[data-component="c3_jj"]')).not.toHaveClass('selected')
    rerender(<LayoutCanvas design={withJJ} instances={instances} doc={doc()} selected={null} pending={null} junctionComponents={new Map([['c3_jj', 'c3']])} openConnection="c3" />)
    expect(container.querySelector('[data-component="c3_jj"]')).toHaveClass('selected')
  })

  it('pans with a drag on the background and zooms with the wheel', async () => {
    const { container } = renderCanvas()
    const world = () => container.querySelector('svg > g').getAttribute('transform')
    const before = world()
    fireEvent.mouseDown(screen.getByRole('img', { name: 'Layout preview' }), { button: 0, clientX: 50, clientY: 50 })
    fireEvent.mouseMove(window, { clientX: 90, clientY: 70 })
    fireEvent.mouseUp(window)
    const panned = world()
    expect(panned).not.toBe(before)
    fireEvent.wheel(container.querySelector('.layout-canvas'), { deltaY: -200, clientX: 10, clientY: 10 })
    await waitFor(() => expect(world()).not.toBe(panned)) // on the next frame (the wheel events of a frame are one zoom)
  })

  it('Fit frames the geometry again', async () => {
    const { container } = renderCanvas()
    const world = () => container.querySelector('svg > g').getAttribute('transform')
    const fitted = world()
    fireEvent.wheel(container.querySelector('.layout-canvas'), { deltaY: -400, clientX: 0, clientY: 0 })
    await waitFor(() => expect(world()).not.toBe(fitted))
    fireEvent.click(screen.getByRole('button', { name: 'Fit' }))
    expect(world()).toBe(fitted)
  })
})

describe('chip helpers', () => {
  it('chipRect centers the outline on the origin and refuses a size that is not positive', () => {
    expect(chipRect({ size_x: 5, size_y: 3 })).toEqual([-2.5, -1.5, 2.5, 1.5])
    expect(chipRect({ size_x: '4', size_y: '2' })).toEqual([-2, -1, 2, 1])
    for (const bad of [{ size_x: 0, size_y: 3 }, { size_x: -1, size_y: 3 }, { size_x: '', size_y: 3 }, { size_x: NaN, size_y: 3 }, { size_x: Infinity, size_y: 3 }, undefined]) {
      expect(chipRect(bad)).toBeNull()
    }
  })

  it('unionBounds covers both boxes and tolerates a missing one', () => {
    expect(unionBounds([0, 0, 1, 1], [-2, 0.5, 0.5, 4])).toEqual([-2, 0, 1, 4])
    expect(unionBounds(null, [1, 2, 3, 4])).toEqual([1, 2, 3, 4])
    expect(unionBounds([1, 2, 3, 4], null)).toEqual([1, 2, 3, 4])
    expect(unionBounds(null, null)).toBeNull()
  })
})

describe('the junction tool', () => {
  const at = (x, y, extra = {}) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
  }
  const svg = () => screen.getByRole('img', { name: 'Layout preview' })
  const click = (x, y) => {
    fireEvent.mouseDown(svg(), at(x, y))
    fireEvent.mouseUp(window, at(x, y))
  }
  // the junction at (2, 0.5) mm, turned 90 degrees: its x runs up the design
  const draw = (mode, paths = [], junctions = []) => ({ id: 'j1', mode, pose: { x: 2, y: 0.5, rotation: 90 }, paths, junctions })

  it('draws a path point by point, in the junction\'s own frame (um), and the same point again ends it', () => {
    const onJunctionDraw = vi.fn()
    renderCanvas({ junctionDraw: draw('path'), onJunctionDraw })
    expect(screen.getByText(/Junction paths: click the points of a path/)).toBeInTheDocument()
    click(2.2, 0.3)
    click(2.2, 0.9)
    click(2.2, 0.9)
    expect(onJunctionDraw).toHaveBeenCalledTimes(1)
    const [id, { paths, junctions }] = onJunctionDraw.mock.calls[0]
    expect(id).toBe('j1')
    expect(junctions).toEqual([])
    // 0.2 mm right of the junction is -200 um in its turned frame; 0.2 mm below it is -200 um along it
    expect(paths).toHaveLength(1)
    paths[0].forEach((p, i) => {
      expect(p[0]).toBeCloseTo([-200, 400][i], 0)
      expect(p[1]).toBeCloseTo(-200, 0)
    })
  })

  it('a click on a path puts a junction there, pointing the way the path was drawn; a click on it takes it away', () => {
    const onJunctionDraw = vi.fn()
    const path = [[-200, -200], [400, -200]]
    const { rerender } = renderCanvas({ junctionDraw: draw('junction', [path]), onJunctionDraw })
    expect(screen.getAllByTestId('junction-path')).toHaveLength(1)
    click(2.2, 0.6)
    const [, added] = onJunctionDraw.mock.calls[0]
    expect(added.junctions).toHaveLength(1)
    expect(added.junctions[0].x).toBeCloseTo(100, 0)
    expect(added.junctions[0].y).toBeCloseTo(-200, 0)
    expect(added.junctions[0].angle).toBe(0) // along the path, as drawn
    rerender(<LayoutCanvas design={design} instances={instances} doc={doc()} selected={null} pending={null} onSelect={vi.fn()} onPinClick={vi.fn()} onMove={vi.fn()} junctionDraw={draw('junction', [path], added.junctions)} onJunctionDraw={onJunctionDraw} />)
    expect(screen.getAllByTestId('junction-spot')).toHaveLength(1)
    click(2.2, 0.6)
    expect(onJunctionDraw.mock.calls[1][1].junctions).toEqual([])
  })
})

describe('the junction circuit editor', () => {
  const at = (x, y, extra = {}) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
  }
  const svg = () => screen.getByRole('img', { name: 'Layout preview' })
  const click = (x, y) => {
    fireEvent.mouseDown(svg(), at(x, y))
    fireEvent.mouseUp(window, at(x, y))
  }
  const SIZES = { width: 0.5, finger_length: 1, taper_length: 0.5, gap: 0.2 }
  const PAD = { inset: 1, back: 3, side: 3, shift: 0, cutout: [[0, -0.6], [-1.5, -0.6], [-1.5, 0.6], [0, 0.6]], triangle: null }
  // a JunctionCircuit J at (2, 0.5) mm, turned 90 degrees: its x runs up the design
  const draw = (mode, spec = {}, picked = null) => ({ id: 'J', circuit: true, mode, picked, pose: { x: 2, y: 0.5, rotation: 90, mirror: false }, spec, wireWidth: 1.5, junction: SIZES, pad: PAD })
  const props = (jd, onJunctionDraw) => ({ design, instances, doc: doc(), selected: null, pending: null, onSelect: vi.fn(), onPinClick: vi.fn(), onMove: vi.fn(), junctionDraw: jd, onJunctionDraw })
  const WIRE = { id: 'wire1', points: [[-200, -200], [400, -200]], width: 2 }

  it('a click on a metal edge adds a pad there, in the circuit\'s frame (um), pointing out of the metal into the gap', () => {
    const onJunctionDraw = vi.fn()
    render(<LayoutCanvas {...props(draw('pad'), onJunctionDraw)} />)
    expect(screen.getByText(/Pads: click a metal edge/)).toBeInTheDocument()
    click(1, 0.52) // A's right edge (x = 1 mm), near its middle: the middle
    const [id, { spec, picked }] = onJunctionDraw.mock.calls[0]
    expect(id).toBe('J')
    // 1 mm left of the circuit is +1000 um up its turned frame; the edge faces +x, which is -90 degrees in that frame
    expect(spec.pads).toEqual([{ id: 'pad1', at: [0, 1000], dir: 270, ...PAD }]) // with the sizes set for new pads
    expect(picked).toEqual({ type: 'pad', id: 'pad1' })
    cleanup()
    // the pad picked: a click on another edge moves it there
    const moved = vi.fn()
    render(<LayoutCanvas {...props(draw('pad', spec, picked), moved)} />)
    expect(screen.getAllByTestId('circuit-pad')).toHaveLength(1)
    click(0.5, 1) // A's top edge, facing +y
    expect(moved.mock.calls[0][1].spec.pads).toEqual([{ id: 'pad1', at: [500, 1500], dir: 0, ...PAD }])
    cleanup()
    // no sizes set for new pads (the panel asks for them): a click on an edge adds none
    const none = vi.fn()
    render(<LayoutCanvas {...props({ ...draw('pad'), pad: null }, none)} />)
    click(1, 0.52)
    expect(none.mock.calls.every(([, p]) => !p.spec.pads?.length)).toBe(true)
  })

  it('draws a wire point by point with the width set for new wires; the same point again ends it', () => {
    const onJunctionDraw = vi.fn()
    render(<LayoutCanvas {...props(draw('wire'), onJunctionDraw)} />)
    click(2.2, 0.3)
    click(2.2, 0.9)
    click(2.2, 0.9)
    expect(onJunctionDraw).toHaveBeenCalledTimes(1)
    const [, { spec, picked }] = onJunctionDraw.mock.calls[0]
    expect(spec.wires).toHaveLength(1)
    expect(spec.wires[0]).toMatchObject({ id: 'wire1', width: 1.5 })
    spec.wires[0].points.forEach((p, i) => {
      expect(p[0]).toBeCloseTo([-200, 400][i], 0)
      expect(p[1]).toBeCloseTo(-200, 0)
    })
    expect(picked).toEqual({ type: 'wire', id: 'wire1' }) // its width can be set in the panel
  })

  it('a click on a wire puts a junction there with the sizes set, along the wire; a right-click turns it round; Delete removes the picked one', () => {
    const onJunctionDraw = vi.fn()
    const { rerender } = render(<LayoutCanvas {...props(draw('junction', { wires: [WIRE] }), onJunctionDraw)} />)
    click(2.2, 0.6)
    const [, { spec, picked }] = onJunctionDraw.mock.calls[0]
    expect(spec.junctions).toHaveLength(1)
    const j = spec.junctions[0]
    expect(j).toMatchObject({ id: 'jj1', wire: 'wire1', angle: 0, ...SIZES })
    expect(j.at[0]).toBeCloseTo(100, 0)
    expect(j.at[1]).toBe(-200) // on the wire's line
    expect(picked).toEqual({ type: 'junction', id: 'jj1' })
    rerender(<LayoutCanvas {...props(draw('junction', spec, picked), onJunctionDraw)} />)
    fireEvent.contextMenu(svg(), at(2.2, 0.6))
    expect(onJunctionDraw.mock.calls[1][1].spec.junctions[0].angle).toBe(180)
    rerender(<LayoutCanvas {...props(draw('select', spec, null), onJunctionDraw)} />)
    click(2.2, 0.6) // picked
    expect(onJunctionDraw.mock.calls[2][1].picked).toEqual({ type: 'junction', id: 'jj1' })
    rerender(<LayoutCanvas {...props(draw('select', spec, { type: 'junction', id: 'jj1' }), onJunctionDraw)} />)
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(onJunctionDraw.mock.calls[3][1]).toEqual({ spec: { ...spec, junctions: [] }, picked: null })
  })

  it('a wire picked and deleted takes its junctions with it', () => {
    const onJunctionDraw = vi.fn()
    const spec = { pads: [], wires: [WIRE], junctions: [{ id: 'jj1', wire: 'wire1', at: [100, -200], angle: 0 }] }
    render(<LayoutCanvas {...props(draw('select', spec, null), onJunctionDraw)} />)
    click(2.2, 0.85) // on the wire, away from the junction
    expect(onJunctionDraw.mock.calls[0][1].picked).toEqual({ type: 'wire', id: 'wire1' })
    cleanup()
    render(<LayoutCanvas {...props(draw('select', spec, { type: 'wire', id: 'wire1' }), onJunctionDraw)} />)
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(onJunctionDraw.mock.calls[1][1].spec).toMatchObject({ wires: [], junctions: [] })
  })

  it('Backspace right after a wire is finished (it is picked) does not delete it', () => {
    const onJunctionDraw = vi.fn()
    const spec = { pads: [], wires: [WIRE], junctions: [] }
    render(<LayoutCanvas {...props(draw('wire', spec, { type: 'wire', id: 'wire1' }), onJunctionDraw)} />)
    fireEvent.keyDown(window, { key: 'Backspace' })
    expect(onJunctionDraw).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(onJunctionDraw.mock.calls[0][1].spec).toMatchObject({ wires: [] })
  })
})

describe('measuring', () => {
  // screen position of a world point (mm), from the camera the canvas publishes
  const at = (x, y, extra = {}) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
  }
  const svg = () => screen.getByRole('img', { name: 'Layout preview' })
  const click = (x, y, extra) => {
    fireEvent.mouseDown(svg(), at(x, y, extra))
    fireEvent.mouseUp(window, at(x, y, extra))
  }
  const measureButton = () => screen.getByRole('button', { name: 'Measure' })
  const labels = () => [...document.querySelectorAll('.lc-ruler-label:not(.live) strong')].map((t) => t.textContent)
  const details = () => [...document.querySelectorAll('.lc-ruler-label:not(.live) span')].map((t) => t.textContent)
  const marker = () => document.querySelector('.lc-marker')?.dataset.marker
  const on = (props) => {
    const utils = renderCanvas(props)
    fireEvent.click(measureButton())
    return utils
  }

  it('the Measure button switches measuring on and off and says what to click', () => {
    renderCanvas()
    expect(measureButton()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(measureButton())
    expect(measureButton()).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelector('.lc-hint')).toHaveTextContent('click the first point')
    fireEvent.click(measureButton())
    expect(measureButton()).toHaveAttribute('aria-pressed', 'false')
    expect(document.querySelector('.lc-hint')).toBeNull()
  })

  it('M switches the ruler on and off, but not while typing', () => {
    renderCanvas()
    fireEvent.keyDown(window, { key: 'm' })
    expect(measureButton()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(window, { key: 'm' })
    expect(measureButton()).toHaveAttribute('aria-pressed', 'false')
    const input = document.createElement('input')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: 'm' })
    expect(measureButton()).toHaveAttribute('aria-pressed', 'false')
    input.remove()
  })

  it('two clicks give the length; corners snap, and dx / dy appear only for a slanted ruler', () => {
    on()
    click(0.02, 0.02) // near the corner (0, 0)
    expect(document.querySelector('.lc-hint')).toHaveTextContent('second point')
    click(0.98, -0.02) // near the corner (1, 0)
    expect(labels()).toEqual(['1 mm'])
    expect(details()).toEqual([])
  })

  it('points that are not near anything are measured where they are, with dx and dy', () => {
    on()
    click(2, 1)
    click(4, 1.5)
    expect(labels()).toEqual(['2.0616 mm'])
    expect(details()).toEqual(['dx 2 mm · dy 500 µm'])
  })

  it('a pin is a snap point too, and clicking it measures instead of connecting', () => {
    const { onPinClick } = on()
    click(0, 0)
    // a real click on the pin: pressed, let go, clicked - one measured point (not two, which would end the ruler)
    const pin = screen.getByRole('button', { name: 'Pin A.o1' })
    fireEvent.mouseDown(pin, { ...at(1, 0.5), button: 0 })
    fireEvent.mouseUp(window, at(1, 0.5))
    fireEvent.click(pin, at(1, 0.5))
    expect(onPinClick).not.toHaveBeenCalled()
    expect(labels()).toEqual(['1.118 mm'])
  })

  it("the chip's corners snap", () => {
    on()
    click(2.95, 1.97)
    click(-2.97, -1.96)
    expect(labels()).toEqual(['7.2111 mm'])
    expect(details()).toEqual(['dx -6 mm · dy -4 mm'])
  })

  it('Shift locks the second point to the nearer axis', () => {
    on()
    click(0, 0)
    click(3, 0.4, { shiftKey: true })
    expect(labels()).toEqual(['3 mm'])
    expect(details()).toEqual([])
  })

  it('the cursor marker says what it snapped to: corner, edge midpoint, edge or nothing', () => {
    on()
    fireEvent.mouseMove(svg(), at(0.01, 0.01))
    expect(marker()).toBe('corner')
    fireEvent.mouseMove(svg(), at(0.5, 0.01))
    expect(marker()).toBe('midpoint')
    fireEvent.mouseMove(svg(), at(0.2, 0.01))
    expect(marker()).toBe('edge')
    fireEvent.mouseMove(svg(), at(2, 1.5))
    expect(marker()).toBe('free')
  })

  it('snaps to a junction\'s corners and edges, on this chip and seen through it from another', () => {
    const pad = [[[2, 1], [2.4, 1], [2.4, 1.4], [2, 1.4], [2, 1]]]
    const withJJ = { ...design, shapes: [...design.shapes, { id: 9, component: 'c3_jj', element: 'pad_island', kind: 'junction', subtract: false, helper: false, polygons: [pad], lines: [] }] }
    on({ design: withJJ, junctionComponents: new Map([['c3_jj', 'c3']]) })
    fireEvent.mouseMove(svg(), at(2.01, 1.01))
    expect(marker()).toBe('corner')
    cleanup()
    // a junction on the other chip of a stack, in X-ray: its metal kept apart from the rest is snapped to as well
    on({ snapOthers: [{ chip: 'chip2', metal: [], junctions: [[pad]], ground: [], outline: [[-1, -1], [5, -1], [5, 3], [-1, 3]] }] })
    fireEvent.mouseMove(svg(), at(2.01, 1.01))
    expect(marker()).toBe('corner')
  })

  it('shows the line to the cursor while the second point is pending', () => {
    on()
    click(2, 1.5)
    fireEvent.mouseMove(svg(), at(3.5, 1.5))
    expect(document.querySelector('[data-measure="live"]')).toBeInTheDocument()
    expect(document.querySelector('.lc-ruler-label.live strong')).toHaveTextContent('1.5 mm')
  })

  it('keeps every ruler until they are cleared', () => {
    on()
    click(2, 1.5)
    click(3, 1.5)
    click(2, 0.5)
    click(2, -0.5)
    expect(labels()).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(labels()).toEqual([])
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
    expect(measureButton()).toHaveAttribute('aria-pressed', 'true') // still measuring
  })

  it('Escape clears the rulers, and a second Escape leaves measuring', () => {
    on()
    click(2, 1.5)
    click(3, 1.5)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(labels()).toEqual([])
    expect(measureButton()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(measureButton()).toHaveAttribute('aria-pressed', 'false')
  })

  it('a right click drops a half-made ruler', () => {
    on()
    click(2, 1.5)
    fireEvent.contextMenu(svg())
    expect(document.querySelector('.lc-hint')).toHaveTextContent('click the first point')
  })

  it('switching measuring off forgets the rulers', () => {
    on()
    click(2, 1.5)
    click(3, 1.5)
    fireEvent.click(measureButton())
    fireEvent.click(measureButton())
    expect(labels()).toEqual([])
  })

  it('dragging the background still pans and does not place a point', () => {
    on()
    const before = document.querySelector('.layout-canvas').dataset.cam
    fireEvent.mouseDown(svg(), at(2, 1))
    fireEvent.mouseMove(window, { ...at(2, 1), clientX: at(2, 1).clientX + 60 })
    fireEvent.mouseUp(window, { ...at(2, 1), clientX: at(2, 1).clientX + 60 })
    expect(document.querySelector('.layout-canvas').dataset.cam).not.toBe(before)
    expect(document.querySelector('.lc-hint')).toHaveTextContent('click the first point')
  })

  it('a click on a component measures; it does not select or drag it', () => {
    const { onSelect, onMove, container } = on()
    fireEvent.mouseDown(container.querySelector('[data-component="A"]'), at(0.5, 0.5))
    fireEvent.mouseUp(window, at(0.5, 0.5))
    expect(onSelect).not.toHaveBeenCalled()
    expect(onMove).not.toHaveBeenCalled()
    expect(document.querySelector('.lc-hint')).toHaveTextContent('second point')
  })

  it('parameter handles are hidden while measuring', () => {
    const handles = [{ key: 'w[]#0', param: 'w', index: null, value: 10, unit: '', step: 1, x: 1, y: 1, vx: 1e-3, vy: 0, kind: 'edge', points: 2 }]
    renderCanvas({ paramHandles: handles })
    expect(screen.getByRole('button', { name: 'Handle w' })).toBeInTheDocument()
    fireEvent.click(measureButton())
    expect(screen.queryByRole('button', { name: 'Handle w' })).toBeNull()
    fireEvent.click(measureButton())
    expect(screen.getByRole('button', { name: 'Handle w' })).toBeInTheDocument()
  })

  it('without measuring a pin click still connects', () => {
    const { onPinClick } = renderCanvas()
    fireEvent.click(screen.getByRole('button', { name: 'Pin A.o1' }))
    expect(onPinClick).toHaveBeenCalled()
  })
})

// Smart measure: a ruler between two components whose length can be set by moving one of them - the user chooses which.
describe('smart measure', () => {
  const sq = (x) => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]]
  const smartDesign = {
    bounds: [-1, -1, 5, 3],
    chips: [{ name: 'main', bounds: [-1, -1, 5, 3] }],
    ground: [],
    shapes: [
      { id: 0, component: 'A', element: '1/0', subtract: false, helper: false, polygons: [sq(0)] },
      { id: 1, component: 'B', element: '1/0', subtract: false, helper: false, polygons: [sq(3)] },
    ],
  }
  const smartInstances = { A: { x: 0, y: 0, ports: [], placed_by: null }, B: { x: 3, y: 0, ports: [], placed_by: null } }
  const smartDoc = (patchB = {}, patchA = {}) => ({
    tool: 'gdsfactory',
    name: 'd',
    chip: { size_x: 6, size_y: 4 },
    instances: [
      { id: 'A', component: 'a', params: {}, x: 0, y: 0, rotation: 0, mirror: false, ...patchA },
      { id: 'B', component: 'b', params: {}, x: 3, y: 0, rotation: 0, mirror: false, ...patchB },
    ],
    connections: [],
  })
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const svg = () => screen.getByRole('img', { name: 'Layout preview' })
  const click = (x, y) => {
    fireEvent.mouseDown(svg(), at(x, y))
    fireEvent.mouseUp(window, at(x, y))
  }
  const smart = (props = {}) => {
    const utils = renderCanvas({ design: smartDesign, instances: smartInstances, doc: smartDoc(), ...props })
    fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
    return utils
  }
  const ruler = (from = [1, 0], to = [3, 0]) => {
    click(...from)
    click(...to)
  }
  const edit = () => {
    fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
    return screen.getByRole('form', { name: 'Set measured length' })
  }
  const pick = (name) => fireEvent.click(screen.getByRole('radio', { name }))
  const apply = () => fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  const type = (v) => fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: v } })

  it('is a ruler: it measures, and says to double-click the length', () => {
    smart()
    expect(document.querySelector('.lc-hint')).toHaveTextContent('double-click the length')
    ruler()
    expect(document.querySelector('.lc-ruler-label strong')).toHaveTextContent('2 mm')
  })

  it('double-clicking the length opens a box with the current length in micrometers and both components to choose from', () => {
    smart()
    ruler()
    edit()
    expect(screen.getByRole('textbox', { name: 'Length' })).toHaveValue('2000')
    expect(screen.getByRole('radio', { name: 'A' })).toBeEnabled()
    expect(screen.getByRole('radio', { name: 'B' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled() // nothing is moved until the user chooses
  })

  it('moving the second component towards the first', () => {
    const { onMove } = smart()
    ruler()
    edit()
    pick('B')
    type('1500')
    apply()
    expect(onMove).toHaveBeenCalledWith('B', 2.5, 0)
    expect(screen.queryByRole('form', { name: 'Set measured length' })).toBeNull()
  })

  describe('cross measure', () => {
    const cross = (props = {}) => {
      const utils = renderCanvas({ design: smartDesign, instances: smartInstances, doc: smartDoc(), ...props })
      fireEvent.click(screen.getByRole('button', { name: 'Cross measure' }))
      return utils
    }
    const diagonal = () => {
      click(1, 1) // the top right corner of A
      click(3, 0) // the bottom left corner of B: 2 across, 1 down
    }
    const label = (key) => document.querySelector(`[data-ruler-label="${key}"]`)
    const edit = (key) => {
      fireEvent.doubleClick(label(key))
      return screen.getByRole('form', { name: key.endsWith('x') ? 'Set measured x distance' : key.endsWith('y') ? 'Set measured y distance' : 'Set measured length' })
    }

    it('shows the straight, x and y distances of two diagonal points, with the legs drawn', () => {
      cross()
      expect(document.querySelector('.lc-hint')).toHaveTextContent('Cross measure')
      diagonal()
      expect(label('0')).toHaveTextContent('2.2361 mm')
      expect(label('0x')).toHaveTextContent('x 2 mm')
      expect(label('0y')).toHaveTextContent('y 1 mm')
      expect(document.querySelector('.lc-cross-legs')).toBeInTheDocument()
    })

    it('an x distance with both ends on one component changes the parameter that sets it (the length of a taper)', async () => {
      const w = { name: 'w', index: null, value: 1000, unit: 'um', rate: 1e-3, d0: [0, 0], d1: [1e-3, 0] }
      const onRulerParams = vi.fn(async () => [w])
      const onSmartParam = vi.fn()
      cross({ onRulerParams, onSmartParam })
      click(0, 1) // A's top left corner
      click(1, 0) // its bottom right corner: 1 across, 1 down - both on A
      edit('0x')
      // A cannot be moved against itself, but its parameters are asked for this x part only
      fireEvent.click(await screen.findByRole('radio', { name: /A: w/ }))
      expect(onRulerParams.mock.calls[0][3]).toBe('x')
      type('1500')
      expect(screen.getByText('1000 → 1500 um')).toBeInTheDocument()
      apply()
      expect(onSmartParam).toHaveBeenCalledWith('A', { name: 'w', index: null, unit: 'um', path: undefined }, 1500)
    })

    it('setting the x distance moves a component along x only', () => {
      const { onMove } = cross()
      diagonal()
      edit('0x')
      expect(screen.getByRole('textbox', { name: 'Length' })).toHaveValue('2000')
      pick('B')
      type('1500')
      apply()
      expect(onMove).toHaveBeenCalledWith('B', 2.5, 0) // 0.5 nearer in x, the same height
    })

    it('setting the y distance moves along y only, and from the other end the other way', () => {
      const first = cross()
      diagonal()
      edit('0y')
      pick('B')
      type('2000')
      apply()
      expect(first.onMove).toHaveBeenCalledWith('B', 3, -1) // B is below A: further down
      cleanup()
      const second = cross()
      diagonal()
      edit('0y')
      pick('A')
      type('2000')
      apply()
      expect(second.onMove).toHaveBeenCalledWith('A', 0, 1)
    })

    it('the straight distance is set as in Smart measure, along the line', () => {
      const { onMove } = cross()
      diagonal()
      edit('0')
      pick('B')
      type('1118')
      apply()
      const [id, x, y] = onMove.mock.calls[0]
      expect([id, Math.round(x * 100) / 100, Math.round(y * 100) / 100]).toEqual(['B', 2, 0.5]) // half as far along the same line (towards A)
    })

    it('what was set stays as a dimension along its axis, and the cross stays to set its other part', () => {
      cross()
      diagonal()
      edit('0x')
      pick('B')
      type('1500')
      apply()
      expect(document.querySelectorAll('.lc-ruler-label.fixed')).toHaveLength(1) // a length that stays (its value follows the component when it really moves)
      expect(label('0y')).toBeInTheDocument() // the y part can be set next
    })

    it('points one above the other have no x and y parts: the one length, as in Smart measure', () => {
      cross()
      click(0.5, 1)
      click(0.5, 3)
      expect(label('0')).toBeInTheDocument()
      expect(label('0x')).toBeNull()
    })
  })

  describe('on a selection', () => {
    const selected = (parts, roots = ['A']) => ({
      selection: { parts: new Set(parts), size: parts.length },
      moving: { names: new Set(['A']), roots },
      onGroupMove: vi.fn(),
    })

    it('a ruler end on a selected part can move the whole selection: they all move by what the length asks', () => {
      const props = selected(['A', 'X'])
      const { onMove } = smart(props)
      ruler()
      edit()
      expect(screen.getByRole('radio', { name: 'The whole selection (2 parts)' })).toBeEnabled()
      expect(screen.getByRole('radio', { name: 'B' })).toBeEnabled() // the other end is still a component of its own
      pick('The whole selection (2 parts)')
      type('1500')
      apply()
      expect(props.onGroupMove).toHaveBeenCalledWith(0.5, 0)
      expect(onMove).not.toHaveBeenCalled()
    })

    it('the end that is not on the selection moves that component alone', () => {
      const props = selected(['A', 'X'])
      const { onMove } = smart(props)
      ruler()
      edit()
      pick('B')
      type('1500')
      apply()
      expect(onMove).toHaveBeenCalledWith('B', 2.5, 0)
      expect(props.onGroupMove).not.toHaveBeenCalled()
    })

    it('is refused when both ends are on the selection (nothing would change), or nothing of it can move', () => {
      const both = { ...selected(['A', 'B']), moving: { names: new Set(['A', 'B']), roots: ['A', 'B'] } }
      smart(both)
      ruler()
      edit()
      expect(screen.getAllByRole('radio').every((r) => r.disabled)).toBe(true)
      expect(screen.getAllByText('both ends are in the selection').length).toBe(2)
      cleanup()
      smart(selected(['A', 'X'], []))
      ruler()
      edit()
      expect(screen.getByRole('radio', { name: /^The whole selection/ })).toBeDisabled()
      expect(screen.getByText(/locked or placed by a connection/)).toBeInTheDocument()
    })

    it('a single selected component is not "a selection": the ruler offers it by name', () => {
      smart({ selection: { parts: new Set(['A']), size: 1 } })
      ruler()
      edit()
      expect(screen.getByRole('radio', { name: 'A' })).toBeEnabled()
    })
  })

  it('moving the first component instead gives the same length from the other side', () => {
    const { onMove } = smart()
    ruler()
    edit()
    pick('A')
    type('1500')
    apply()
    expect(onMove).toHaveBeenCalledWith('A', 0.5, 0)
  })

  it('making the distance longer moves the chosen component away', () => {
    const { onMove } = smart()
    ruler()
    edit()
    pick('B')
    type('2.5 mm')
    apply()
    expect(onMove).toHaveBeenCalledWith('B', 3.5, 0)
  })

  it('works along a slanted ruler too', () => {
    const { onMove } = smart()
    ruler([1, 1], [3, 0]) // A's top-right corner to B's bottom-left corner
    edit()
    pick('B')
    type(String(Math.hypot(2, 1) * 1000 + 1000))
    apply()
    const [, x, y] = onMove.mock.calls[0]
    expect(x).toBeGreaterThan(3)
    expect(y).toBeLessThan(0) // along the ruler: away from A, down and to the right
  })

  it('a locked component cannot be chosen; the other is picked for you', () => {
    const { onMove } = smart({ doc: smartDoc({ locked: true }) })
    ruler()
    edit()
    expect(screen.getByRole('radio', { name: /^B/ })).toBeDisabled()
    expect(screen.getByText('locked')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'A' })).toBeChecked()
    type('1500')
    apply()
    expect(onMove).toHaveBeenCalledWith('A', 0.5, 0)
  })

  it('a component positioned by a connection cannot be moved either', () => {
    smart({ instances: { ...smartInstances, B: { ...smartInstances.B, placed_by: 'c1' } } })
    ruler()
    edit()
    expect(screen.getByRole('radio', { name: /^B/ })).toBeDisabled()
    expect(screen.getByText('positioned by its connection')).toBeInTheDocument()
  })

  it('a ruler inside one component has nothing to move', () => {
    smart()
    ruler([0, 0], [1, 1])
    edit()
    expect(screen.getAllByText('both ends are on the same component')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  })

  it('an end that is not on a component cannot be moved', () => {
    smart()
    ruler([1, 0], [2, 2])
    edit()
    expect(screen.getByText('not on a component')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'A' })).toBeChecked()
  })

  it('an unusable length keeps Apply disabled', () => {
    smart()
    ruler()
    edit()
    pick('B')
    type('abc')
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'Length' })).toHaveAttribute('aria-invalid', 'true')
    type('-5')
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  })

  it('Cancel and Escape close the box without moving anything', () => {
    const { onMove } = smart()
    ruler()
    edit()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('form', { name: 'Set measured length' })).toBeNull()
    edit()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('form', { name: 'Set measured length' })).toBeNull()
    expect(onMove).not.toHaveBeenCalled()
  })

  it('the plain Measure tool does not offer to move anything', () => {
    renderCanvas({ design: smartDesign, instances: smartInstances, doc: smartDoc() })
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }))
    ruler()
    fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
    expect(screen.queryByRole('form', { name: 'Set measured length' })).toBeNull()
  })

  it('the ruler follows a component that has been moved', () => {
    const { rerender } = smart()
    ruler()
    expect(document.querySelector('.lc-ruler-label strong')).toHaveTextContent('2 mm')
    rerender(<LayoutCanvas design={smartDesign} instances={smartInstances} doc={smartDoc({ x: 2.5 })} selected={null} pending={null} onSelect={vi.fn()} onPinClick={vi.fn()} onMove={vi.fn()} />)
    expect(document.querySelector('.lc-ruler-label strong')).toHaveTextContent('1.5 mm')
  })
})

// A length set with Smart measure stays as a dimension. Moves at right angles to a horizontal / vertical one are allowed (so the
// x and the y distance can both be set); a move that would change it is locked out.
describe('smart measure dimensions', () => {
  const sq = (x, y) => [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]]
  const design3 = {
    bounds: [-1, -1, 5, 4],
    chips: [{ name: 'main', bounds: [-1, -1, 5, 4] }],
    ground: [],
    shapes: [
      { id: 0, component: 'A', element: '1/0', subtract: false, helper: false, polygons: [sq(0, 0)] },
      { id: 1, component: 'B', element: '1/0', subtract: false, helper: false, polygons: [sq(3, 0)] },
      { id: 2, component: 'C', element: '1/0', subtract: false, helper: false, polygons: [sq(3, 2)] },
    ],
  }
  const instances3 = { A: { x: 0, y: 0, ports: [] }, B: { x: 3, y: 0, ports: [] }, C: { x: 3, y: 2, ports: [] } }
  const doc3 = (b = { x: 3, y: 0 }) => ({
    tool: 'gdsfactory',
    name: 'd',
    chip: { size_x: 6, size_y: 5 },
    instances: [
      { id: 'A', component: 'a', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
      { id: 'B', component: 'b', params: {}, x: b.x, y: b.y, rotation: 0, mirror: false },
      { id: 'C', component: 'c', params: {}, x: 3, y: 2, rotation: 0, mirror: false },
    ],
    connections: [],
  })
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const click = (x, y) => {
    const svg = screen.getByRole('img', { name: 'Layout preview' })
    fireEvent.mouseDown(svg, at(x, y))
    fireEvent.mouseUp(window, at(x, y))
  }
  const props = (b) => ({ design: design3, instances: instances3, doc: doc3(b), selected: null, pending: null, onSelect: vi.fn(), onPinClick: vi.fn() })
  const setup = () => {
    const onMove = vi.fn()
    const utils = render(<LayoutCanvas {...props()} onMove={onMove} />)
    fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
    return { ...utils, onMove }
  }
  const redraw = (utils, onMove, b) => utils.rerender(<LayoutCanvas {...props(b)} onMove={onMove} />)
  const setLength = (label, who, value) => {
    fireEvent.doubleClick(label)
    fireEvent.click(screen.getByRole('radio', { name: who }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  }
  const rulerLabel = () => [...document.querySelectorAll('.lc-ruler-label:not(.fixed):not(.live)')].at(-1)
  const fixedLabels = () => [...document.querySelectorAll('.lc-ruler-label.fixed strong')].map((e) => e.textContent.trim())

  // A's right edge to B's left edge, set to 1.5 mm by moving B
  const setX = () => {
    const ctx = setup()
    click(1, 0)
    click(3, 0)
    setLength(rulerLabel(), 'B', '1500')
    expect(ctx.onMove).toHaveBeenLastCalledWith('B', 2.5, 0)
    redraw(ctx, ctx.onMove, { x: 2.5, y: 0 })
    return ctx
  }

  it('the ruler that was set stays, marked as fixed, instead of disappearing', () => {
    setX()
    expect(fixedLabels()).toEqual(['1.5 mm'])
    expect(document.querySelectorAll('.lc-ruler-label:not(.fixed):not(.live)')).toHaveLength(0)
  })

  it('a perpendicular ruler can be set too: B may move up and down, which leaves the x distance alone', () => {
    const ctx = setX()
    click(3, 1) // B's top-left corner
    click(3, 2) // C's bottom-left corner: a vertical ruler
    fireEvent.doubleClick(rulerLabel())
    expect(screen.getByRole('radio', { name: 'B' })).toBeEnabled()
    fireEvent.click(screen.getByRole('radio', { name: 'B' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '500' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(ctx.onMove).toHaveBeenLastCalledWith('B', 2.5, 0.5)
    redraw(ctx, ctx.onMove, { x: 2.5, y: 0.5 })
    expect(fixedLabels()).toEqual(['1.5 mm', '500 µm']) // both dimensions exist together
  })

  it('a vertical ruler set to 0 fixes the y distance only: a move sideways is still free', () => {
    const ctx = setup()
    click(3, 1) // B's top-left corner
    click(3, 2) // C's bottom-left corner: a vertical ruler, 1 mm
    setLength(rulerLabel(), 'C', '0')
    expect(ctx.onMove).toHaveBeenLastCalledWith('C', 3, 1) // C comes down onto B
    ctx.rerender(<LayoutCanvas {...props()} instances={{ ...instances3, C: { x: 3, y: 1, ports: [] } }} doc={{ ...doc3(), instances: doc3().instances.map((i) => (i.id === 'C' ? { ...i, y: 1 } : i)) }} onMove={ctx.onMove} />)
    expect(fixedLabels()).toEqual(['0 µm'])
    // a horizontal ruler from A to B: moving B sideways keeps it level with C - the y distance set - so it is allowed
    click(1, 0.5)
    click(3, 0.5)
    fireEvent.doubleClick(rulerLabel())
    fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '1500' } }) // B 0.5 mm to the left
    expect(screen.getByRole('radio', { name: /^B/ })).toBeEnabled()
    expect(screen.queryByText(/would change the 0/)).toBeNull()
  })

  it('a move that would change the length already set is locked out, with the reason', () => {
    setX()
    click(1, 1) // A's top-right corner
    click(3, 1) // B's top-left corner: horizontal again, parallel to the dimension
    fireEvent.doubleClick(rulerLabel())
    fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '1000' } })
    expect(screen.getByRole('radio', { name: /^B/ })).toBeDisabled()
    expect(screen.getByRole('radio', { name: /^A/ })).toBeDisabled()
    expect(screen.getAllByText('would change the 1.5 mm set between A and B')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  })

  it('a component that has no dimension on it is still free to move', () => {
    const ctx = setX()
    click(4, 1) // B's top-right corner... on B, with C above it
    click(4, 2)
    fireEvent.doubleClick(rulerLabel())
    expect(screen.getByRole('radio', { name: 'C' })).toBeEnabled()
    expect(ctx.onMove).toHaveBeenCalledTimes(1)
  })

  it('Escape clears the rulers that are not fixed, but keeps the dimensions', () => {
    setX()
    click(1, 1)
    click(2, 1)
    expect(document.querySelectorAll('.lc-ruler-label:not(.fixed):not(.live)')).toHaveLength(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelectorAll('.lc-ruler-label:not(.fixed):not(.live)')).toHaveLength(0)
    expect(fixedLabels()).toEqual(['1.5 mm'])
    fireEvent.keyDown(window, { key: 'Escape' }) // leaves smart measure
    fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
    expect(fixedLabels()).toEqual(['1.5 mm']) // still there when measuring again
  })

  it('a dimension can be removed on its own, and Clear removes everything', () => {
    setX()
    fireEvent.click(screen.getByRole('button', { name: 'Remove dimension' }))
    expect(fixedLabels()).toEqual([])
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
  })

  it('Clear also removes the dimensions', () => {
    setX()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(fixedLabels()).toEqual([])
  })

  it('removing a dimension frees the component again', () => {
    setX()
    fireEvent.click(screen.getByRole('button', { name: 'Remove dimension' }))
    click(1, 1)
    click(3, 1)
    fireEvent.doubleClick(rulerLabel())
    fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '1000' } })
    expect(screen.getByRole('radio', { name: /^B/ })).toBeEnabled()
  })
})

describe('locked components', () => {
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const lockedDoc = (locked) => ({ ...doc(), instances: doc().instances.map((i) => (i.id === 'A' ? { ...i, locked } : i)) })

  it('cannot be dragged, but can still be selected', () => {
    const { container, onMove, onSelect } = renderCanvas({ doc: lockedDoc(true) })
    const a = container.querySelector('[data-component="A"]')
    expect(a).toHaveClass('locked')
    fireEvent.mouseDown(a, at(0.5, 0.5))
    fireEvent.mouseMove(window, at(1.5, 1.5))
    fireEvent.mouseUp(window, at(1.5, 1.5))
    expect(onSelect).toHaveBeenCalledWith('A')
    expect(onMove).not.toHaveBeenCalled()
  })

  it('can be dragged again once unlocked', () => {
    const { container, onMove } = renderCanvas({ doc: lockedDoc(false) })
    const a = container.querySelector('[data-component="A"]')
    fireEvent.mouseDown(a, at(0.5, 0.5))
    fireEvent.mouseMove(window, at(1.5, 1.5))
    fireEvent.mouseUp(window, at(1.5, 1.5))
    expect(onMove).toHaveBeenCalled()
  })
})

describe('typing a handle value', () => {
  const handles = [{ key: 'w[]#0', param: 'w', index: null, value: 10, unit: 'um', step: 1, x: 1, y: 1, vx: 1e-3, vy: 0, kind: 'edge', points: 2 }]
  const open = () => {
    const onParamType = vi.fn()
    renderCanvas({ paramHandles: handles, onParamType })
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Handle w' }))
    return { onParamType }
  }

  it('double-clicking a handle opens a box holding the current value', () => {
    open()
    expect(screen.getByRole('textbox', { name: 'Value of w' })).toHaveValue('10')
  })

  it('Enter applies exactly what was typed', () => {
    const { onParamType } = open()
    const box = screen.getByRole('textbox', { name: 'Value of w' })
    fireEvent.change(box, { target: { value: '123.456' } })
    fireEvent.submit(box.closest('form'))
    expect(onParamType).toHaveBeenCalledWith(expect.objectContaining({ param: 'w' }), 123.456)
    expect(screen.queryByRole('textbox', { name: 'Value of w' })).toBeNull()
  })

  it('an unusable value is not applied and the box stays', () => {
    const { onParamType } = open()
    const box = screen.getByRole('textbox', { name: 'Value of w' })
    fireEvent.change(box, { target: { value: 'abc' } })
    fireEvent.submit(box.closest('form'))
    expect(onParamType).not.toHaveBeenCalled()
    expect(box).toHaveAttribute('aria-invalid', 'true')
  })

  it('Escape and clicking away cancel', () => {
    const { onParamType } = open()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Value of w' }), { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Value of w' })).toBeNull()
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Handle w' }))
    fireEvent.blur(screen.getByRole('textbox', { name: 'Value of w' }))
    expect(screen.queryByRole('textbox', { name: 'Value of w' })).toBeNull()
    expect(onParamType).not.toHaveBeenCalled()
  })
})

describe('dimension of a parameter', () => {
  const handles = [{ key: 'w[]#0', param: 'w', index: null, value: 10, unit: 'um', step: 1, x: 1, y: 1, vx: 0, vy: 1e-3, kind: 'edge', points: 2 }]

  it('is drawn for the active parameter, with its value', () => {
    renderCanvas({ paramHandles: handles, activeParam: { param: 'w', index: null } })
    const d = document.querySelector('[data-dimension]')
    expect(d).toBeInTheDocument()
    expect(d).toHaveTextContent('w 10 um')
  })

  it('is not drawn without an active parameter, and clicking a handle makes it active', () => {
    const onActiveParam = vi.fn()
    renderCanvas({ paramHandles: handles, onActiveParam })
    expect(document.querySelector('[data-dimension]')).toBeNull()
    const h = screen.getByRole('button', { name: 'Handle w' })
    fireEvent.mouseDown(h, { button: 0, clientX: 10, clientY: 10 })
    fireEvent.mouseUp(window, { clientX: 10, clientY: 10 })
    expect(onActiveParam).toHaveBeenCalledWith({ param: 'w', index: null })
  })
})

describe('handles that would cover a pin', () => {
  it('slide clear of the pin so both can be picked', () => {
    const { container } = renderCanvas()
    const pin = container.querySelector('[aria-label^="Pin "] circle')
    const [px, py] = [Number(pin.getAttribute('cx')), Number(pin.getAttribute('cy'))]
    // a handle exactly on that pin: world coordinates from the camera
    const [cx, cy, scale] = document.querySelector('.layout-canvas').dataset.cam.split(',').map(Number)
    const [w, h] = document.querySelector('.layout-canvas').dataset.size.split(',').map(Number)
    const handle = { key: 'w[]#0', param: 'w', index: null, value: 10, unit: 'um', step: 1, x: (px - w / 2) / scale + cx, y: cy - (py - h / 2) / scale, vx: 1e-3, vy: 0, kind: 'edge', points: 2 }
    cleanup()
    renderCanvas({ paramHandles: [handle] })
    const diamond = document.querySelector('[data-handle] rect')
    const [hx, hy] = [Number(diamond.getAttribute('x')) + 5, Number(diamond.getAttribute('y')) + 5]
    expect(Math.hypot(hx - px, hy - py)).toBeGreaterThanOrEqual(12)
  })

  it('pins are drawn over the parameter handles and the handle stub takes no clicks, so a pin under a handle stays clickable', () => {
    const { container } = renderCanvas()
    const pin = container.querySelector('[aria-label^="Pin "] circle')
    const [px, py] = [Number(pin.getAttribute('cx')), Number(pin.getAttribute('cy'))]
    const [cx, cy, scale] = document.querySelector('.layout-canvas').dataset.cam.split(',').map(Number)
    const [w, h] = document.querySelector('.layout-canvas').dataset.size.split(',').map(Number)
    const handle = { key: 'w[]#0', param: 'w', index: null, value: 10, unit: 'um', step: 1, x: (px - w / 2) / scale + cx, y: cy - (py - h / 2) / scale, vx: 1e-3, vy: 0, kind: 'edge', points: 2 }
    cleanup()
    const { onPinClick } = renderCanvas({ paramHandles: [handle] })
    const handleEl = document.querySelector('[data-handle]')
    const pinEl = screen.getByRole('button', { name: 'Pin A.o1' })
    // later in the SVG = on top for the browser's hit-testing
    expect(handleEl.compareDocumentPosition(pinEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(handleEl.querySelector('line').getAttribute('pointer-events')).toBe('none')
    fireEvent.click(pinEl)
    expect(onPinClick).toHaveBeenCalled()
  })
})


// A route through waypoints: its guide is edited on the canvas.
describe('editing the path of a route', () => {
  const at = (x, y, extra = {}) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
  }
  const edit = (points = []) => ({ id: 'c1', a: [0, 0.5], b: [4, 0.5], points })
  const setup = (points = [], extra = {}) => {
    const onRouteChange = vi.fn()
    const onSelectRoute = vi.fn()
    const withRoute = { ...design, shapes: [...design.shapes, { id: 9, component: 'c1_route', element: 'trace', subtract: false, helper: false, polygons: [SQUARE] }] }
    const utils = renderCanvas({ design: withRoute, routeEdit: edit(points), onRouteChange, onSelectRoute, routeComponents: new Map([['c1_route', 'c1']]), ...extra })
    return { ...utils, onRouteChange, onSelectRoute }
  }
  const mid = (i = 0) => document.querySelector(`[data-route-mid="${i}"]`)
  const waypoint = (i = 0) => document.querySelector(`[data-waypoint="${i}"]`)

  it('draws a guide from pin to pin with a break handle in the middle of a straight route', () => {
    setup()
    expect(document.querySelector('.guide')).toBeInTheDocument()
    expect(document.querySelectorAll('[data-route-mid]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-waypoint]')).toHaveLength(0)
  })

  it('has a square on every waypoint and a break handle on every piece between them', () => {
    setup([[1, 2], [3, 2]])
    expect(document.querySelectorAll('[data-waypoint]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-route-mid]')).toHaveLength(3)
  })

  it('dragging the break handle of a straight horizontal piece pushes the whole piece, live and then final', () => {
    const { onRouteChange } = setup() // pins at (0, 0.5) and (4, 0.5)
    fireEvent.mouseDown(mid(), at(2, 0.5))
    fireEvent.mouseMove(window, at(2, 1.5))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[0, 1.5], [4, 1.5]], false)
    fireEvent.mouseUp(window, at(2, 1.5))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[0, 1.5], [4, 1.5]], true)
  })

  it('pushing a vertical piece out to the right extends the route with CPW from each pin', () => {
    const onRouteChange = vi.fn()
    renderCanvas({ routeEdit: { id: 'c1', a: [1, 2], b: [1, 0], points: [] }, onRouteChange })
    const m = document.querySelector('[data-route-mid="0"]')
    fireEvent.mouseDown(m, at(1, 1))
    fireEvent.mouseMove(window, at(2.5, 1))
    fireEvent.mouseUp(window, at(2.5, 1))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[2.5, 2], [2.5, 0]], true)
  })

  it('dragging the break handle of a slanted piece adds one waypoint where it is dropped', () => {
    const onRouteChange = vi.fn()
    renderCanvas({ routeEdit: { id: 'c1', a: [0, 0], b: [4, 1], points: [] }, onRouteChange })
    fireEvent.mouseDown(document.querySelector('[data-route-mid="0"]'), at(2, 0.5))
    fireEvent.mouseMove(window, at(2, 2))
    fireEvent.mouseUp(window, at(2, 2))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[2, 2]], true)
  })

  it('clicking the break handle breaks the line in the middle', () => {
    const { onRouteChange } = setup()
    fireEvent.mouseDown(mid(), at(2, 0.5))
    fireEvent.mouseUp(window, at(2, 0.5))
    expect(onRouteChange).toHaveBeenCalledTimes(1)
    expect(onRouteChange).toHaveBeenCalledWith('c1', [[2, 0.5]], true)
  })

  it('a second break lands in the right place in the order', () => {
    const { onRouteChange } = setup([[1, 2]])
    fireEvent.mouseDown(mid(1), at(2.5, 1.25)) // the piece from the waypoint to pin B
    fireEvent.mouseMove(window, at(3, 2))
    fireEvent.mouseUp(window, at(3, 2))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1, 2], [3, 2]], true)
  })

  it('with free angles on, dragging a waypoint moves only that one', () => {
    const { onRouteChange } = setup([[1, 2], [3, 2]], { routeFreeAngle: true })
    fireEvent.mouseDown(waypoint(1), at(3, 2))
    fireEvent.mouseMove(window, at(3.5, 3))
    fireEvent.mouseUp(window, at(3.5, 3))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1, 2], [3.5, 3]], true)
  })

  it('by default dragging a waypoint takes the piece it ends with along so that it stays level', () => {
    const { onRouteChange } = setup([[1, 2], [3, 2]])
    fireEvent.mouseDown(waypoint(1), at(3, 2))
    fireEvent.mouseMove(window, at(3.5, 3))
    fireEvent.mouseUp(window, at(3.5, 3))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1, 3], [3.5, 3]], true)
  })

  it('Shift moves a dragged waypoint only horizontally or only vertically from where it was', () => {
    const free = setup([[1, 2]], { routeFreeAngle: true })
    fireEvent.mouseDown(waypoint(0), at(1, 2))
    fireEvent.mouseMove(window, at(3, 2.3, { shiftKey: true }))
    fireEvent.mouseUp(window, at(3, 2.3, { shiftKey: true }))
    expect(free.onRouteChange).toHaveBeenLastCalledWith('c1', [[3, 2]], true) // gone further across: across only
    cleanup()
    const square = setup([[1, 2], [3, 2]])
    fireEvent.mouseDown(waypoint(1), at(3, 2))
    fireEvent.mouseMove(window, at(3.2, 3, { shiftKey: true }))
    fireEvent.mouseUp(window, at(3.2, 3, { shiftKey: true }))
    expect(square.onRouteChange).toHaveBeenLastCalledWith('c1', [[1, 3], [3, 3]], true) // up only; the corner before keeps the piece level
  })

  it('double-clicking a waypoint removes it', () => {
    const { onRouteChange } = setup([[1, 2], [3, 2]])
    fireEvent.doubleClick(waypoint(0))
    expect(onRouteChange).toHaveBeenCalledWith('c1', [[3, 2]], true)
  })

  it('a click on a waypoint changes nothing', () => {
    const { onRouteChange } = setup([[1, 2]])
    fireEvent.mouseDown(waypoint(0), at(1, 2))
    fireEvent.mouseUp(window, at(1, 2))
    expect(onRouteChange).not.toHaveBeenCalled()
  })

  it('is not drawn when no route is being edited, nor while measuring', () => {
    renderCanvas()
    expect(document.querySelector('.lc-route-edit')).toBeNull()
    cleanup()
    setup([[1, 2]])
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }))
    expect(document.querySelector('.lc-route-edit')).toBeNull()
  })

  it("clicking a route's drawing selects that route", () => {
    const { container, onSelectRoute, onSelect } = setup()
    fireEvent.mouseDown(container.querySelector('[data-component="c1_route"]'), at(0.5, 0.5))
    expect(onSelectRoute).toHaveBeenCalledWith('c1')
    expect(onSelect).not.toHaveBeenCalled()
  })
})

// Locking the points of a path, and Smart measure moving a piece of a path.
describe('locked waypoints', () => {
  const at = (x, y, extra = {}) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
  }
  const setup = (points) => {
    const onRouteChange = vi.fn()
    renderCanvas({ routeEdit: { id: 'c1', a: [0, 0.5], b: [4, 0.5], points }, onRouteChange })
    return { onRouteChange }
  }
  const waypoint = (i = 0) => document.querySelector(`[data-waypoint="${i}"]`)

  it('right-click locks a waypoint and unlocks it again', () => {
    const { onRouteChange } = setup([[1, 2], [3, 2]])
    fireEvent.contextMenu(waypoint(1))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1, 2], [3, 2, 1]], true)
    cleanup()
    const again = setup([[1, 2], [3, 2, 1]])
    expect(waypoint(1)).toHaveAttribute('data-locked', 'true')
    fireEvent.contextMenu(waypoint(1))
    expect(again.onRouteChange).toHaveBeenLastCalledWith('c1', [[1, 2], [3, 2]], true)
  })

  it('a locked waypoint cannot be dragged or removed', () => {
    const { onRouteChange } = setup([[1, 2, 1]])
    fireEvent.mouseDown(waypoint(0), at(1, 2))
    fireEvent.mouseMove(window, at(2, 3))
    fireEvent.mouseUp(window, at(2, 3))
    fireEvent.doubleClick(waypoint(0))
    expect(onRouteChange).not.toHaveBeenCalled()
  })

  it('a straight piece with a locked end is not pushed sideways', () => {
    // pins (0, 0.5) and (4, 0.5); waypoints (1, 0.5) locked and (3, 0.5): the middle piece is horizontal
    const { onRouteChange } = setup([[1, 0.5, 1], [3, 0.5]])
    fireEvent.mouseDown(document.querySelector('[data-route-mid="1"]'), at(2, 0.5))
    fireEvent.mouseMove(window, at(2, 1.5))
    fireEvent.mouseUp(window, at(2, 1.5))
    expect(onRouteChange).not.toHaveBeenCalled()
  })

  it('a piece whose waypoints are free is still pushed', () => {
    const { onRouteChange } = setup([[1, 0.5], [3, 0.5]])
    fireEvent.mouseDown(document.querySelector('[data-route-mid="1"]'), at(2, 0.5))
    fireEvent.mouseMove(window, at(2, 1.5))
    fireEvent.mouseUp(window, at(2, 1.5))
    // the pieces at its ends continue in line with it, so those waypoints stay and a section across is added at each
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1, 0.5], [1, 1.5], [3, 1.5], [3, 0.5]], true)
  })
})

describe('smart measure on a path', () => {
  const sq = (x, y) => [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]]
  // a vertical piece of a route at x = 2 from y = 0 to y = 3 (a thin box), and the chip's left edge at x = -3
  const routeShape = { id: 5, component: 'c1_route', element: 'trace', subtract: false, helper: false, polygons: [[[[1.995, 0], [2.005, 0], [2.005, 3], [1.995, 3], [1.995, 0]]]] }
  const design3 = { bounds: [-3, -1, 3, 4], chips: [{ name: 'main', bounds: [-3, -1, 3, 4] }], ground: [], shapes: [routeShape, { id: 6, component: 'A', element: '1/0', subtract: false, helper: false, polygons: [sq(-1, 0)] }] }
  const guides = (g = { id: 'c1', a: [2, 0], b: [2, 3], points: [] }) => new Map([['c1_route', g]])
  const doc = () => ({ tool: 'metal', name: 'd', chip: { size_x: 6, size_y: 5 }, instances: [{ id: 'A', component: 'a', params: {}, x: -1, y: 0, rotation: 0, mirror: false }], connections: [] })
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const click = (x, y, shift = false) => {
    const svg = screen.getByRole('img', { name: 'Layout preview' })
    const ev = { ...at(x, y), shiftKey: shift }
    fireEvent.mouseDown(svg, ev)
    fireEvent.mouseUp(window, ev)
  }
  const setup = (g) => {
    const onRouteChange = vi.fn()
    const onMove = vi.fn()
    // the chip is the one in doc(): 6 x 5 mm, so its left edge is x = -3
    render(<LayoutCanvas design={design3} instances={{ A: { x: -1, y: 0, ports: [], placed_by: null } }} doc={doc()} selected={null} pending={null} onSelect={vi.fn()} onPinClick={vi.fn()} onMove={onMove} onRouteChange={onRouteChange} routeGuides={guides(g)} routeComponents={new Map([['c1_route', 'c1']])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
    return { onRouteChange, onMove }
  }
  const ruler = () => {
    click(-3, 1.5) // the chip's left edge
    click(1.995, 1.5, true) // the route's left side, Shift: horizontal
  }
  const open = () => fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))

  it('offers the path piece as the thing to move, and no component for a point on the chip edge', () => {
    setup()
    ruler()
    open()
    expect(screen.getByRole('radio', { name: /c1_route \(this piece\)/ })).toBeEnabled()
    expect(screen.getByText('not on a component')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /c1_route/ })).toBeChecked() // the only choice is preselected
  })

  it('moves the vertical piece sideways to make the distance the typed length', () => {
    const { onRouteChange, onMove } = setup()
    ruler()
    open()
    fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '5500' } }) // from 4.995 mm to 5.5 mm
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onMove).not.toHaveBeenCalled()
    const [id, points, final] = onRouteChange.mock.calls.at(-1)
    expect(id).toBe('c1')
    expect(final).toBe(true)
    expect(points).toHaveLength(2)
    expect(points[0][0]).toBeCloseTo(2.505) // pushed out by 0.505 mm: x = 2 + (5.5 - 4.995)
    expect(points[1][0]).toBeCloseTo(2.505)
  })

  it('the new distance stays as a fixed dimension', () => {
    setup()
    ruler()
    open()
    fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '5500' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(document.querySelector('.lc-ruler-label.fixed strong')).toHaveTextContent('5.5 mm')
  })

  it('a piece with a locked waypoint is not offered', () => {
    setup({ id: 'c1', a: [2, 0], b: [2, 3], points: [[2, 1, 1], [2, 2]] })
    ruler()
    open()
    expect(screen.getByRole('radio', { name: /c1_route/ })).toBeDisabled()
    expect(screen.getByText('locked')).toBeInTheDocument()
  })

  it('a ruler that is not square to the piece is refused', () => {
    setup()
    click(-3, 1)
    click(1.995, 2) // slanted
    open()
    expect(screen.getByRole('radio', { name: /c1_route/ })).toBeDisabled()
    expect(screen.getByText('the ruler is not square to this piece')).toBeInTheDocument()
  })

  it('a slanted piece cannot be moved this way', () => {
    setup({ id: 'c1', a: [1.9, 0], b: [2.1, 3], points: [] })
    ruler()
    open()
    expect(screen.getByText('this piece is not straight vertical / horizontal')).toBeInTheDocument()
  })
})

// A U-shaped route: leads out of the pins, a waypoint box, corners that keep their right angles.
describe('path editing: leads, corners and the waypoint box', () => {
  const at = (x, y, extra = {}) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
  }
  // both pins face right; their lead tips are 0.1 mm out of them: pins (0, 3) and (0, 0), tips (0.1, 3) and (0.1, 0)
  const lead = (pin, mm = 0.1) => ({ pin, dir: [1, 0], mm })
  const base = (points, extra = {}) => ({
    id: 'c1',
    a: [0.1, 3],
    b: [0.1, 0],
    points,
    fillet: '90um',
    leads: { a: lead([0, 3]), b: lead([0, 0]) },
    ...extra,
  })
  const setup = (points, props = {}, routeExtra = {}) => {
    const onRouteChange = vi.fn()
    const onLeadChange = vi.fn()
    renderCanvas({ routeEdit: base(points, routeExtra), onRouteChange, onLeadChange, ...props })
    return { onRouteChange, onLeadChange }
  }
  const waypoint = (i) => document.querySelector(`[data-waypoint="${i}"]`)
  const U = [[1.5, 3], [1.5, 1.5], [1.5, 0]]

  it('draws a lead out of each pin with a handle at its end', () => {
    setup(U)
    expect(document.querySelectorAll('[data-lead]')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Lead of first pin of c1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Lead of second pin of c1' })).toBeInTheDocument()
  })

  it('dragging a lead handle along the pin\'s direction reports how long the lead is, live and then final', () => {
    const { onLeadChange } = setup(U)
    const handle = document.querySelector('[data-lead="a"]')
    fireEvent.mouseDown(handle, at(0.1, 3))
    fireEvent.mouseMove(window, at(0.4, 3.2)) // 0.4 mm along; the sideways part does not count
    expect(onLeadChange).toHaveBeenLastCalledWith('c1', 'a', 0.4, false)
    fireEvent.mouseUp(window, at(0.4, 3.2))
    expect(onLeadChange).toHaveBeenLastCalledWith('c1', 'a', 0.4, true)
  })

  it('a lead cannot be dragged back into the pin', () => {
    const { onLeadChange } = setup(U)
    fireEvent.mouseDown(document.querySelector('[data-lead="b"]'), at(0.1, 0))
    fireEvent.mouseMove(window, at(-0.5, 0))
    fireEvent.mouseUp(window, at(-0.5, 0))
    expect(onLeadChange).toHaveBeenLastCalledWith('c1', 'b', 0, true)
  })

  it('dragging the middle waypoint only slides it up and down, whatever the pointer does', () => {
    const { onRouteChange } = setup(U)
    fireEvent.mouseDown(waypoint(1), at(1.5, 1.5))
    fireEvent.mouseMove(window, at(3, 2.2))
    fireEvent.mouseUp(window, at(3, 2.2))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [1.5, 2.2], [1.5, 0]], true)
  })

  it('dragging the top corner right adds a section across at the middle waypoint instead of turning the lower run diagonal', () => {
    const { onRouteChange } = setup(U)
    fireEvent.mouseDown(waypoint(0), at(1.5, 3))
    fireEvent.mouseMove(window, at(2.5, 2.9))
    fireEvent.mouseUp(window, at(2.5, 2.9))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[2.5, 3], [2.5, 1.5], [1.5, 1.5], [1.5, 0]], true)
  })

  it('pushing the top vertical piece right does the same', () => {
    const { onRouteChange } = setup(U)
    fireEvent.mouseDown(document.querySelector('[data-route-mid="1"]'), at(1.5, 2.25))
    fireEvent.mouseMove(window, at(2.5, 2.25))
    fireEvent.mouseUp(window, at(2.5, 2.25))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[2.5, 3], [2.5, 1.5], [1.5, 1.5], [1.5, 0]], true)
  })

  it('Alt while dragging lets a piece turn diagonal', () => {
    const { onRouteChange } = setup(U)
    fireEvent.mouseDown(waypoint(1), at(1.5, 1.5))
    fireEvent.mouseMove(window, at(2.5, 1.2, { altKey: true }))
    fireEvent.mouseUp(window, at(2.5, 1.2, { altKey: true }))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [2.5, 1.2], [1.5, 0]], true)
  })

  it('with free angles on, dragging goes where the pointer is, and Shift keeps it horizontal or vertical', () => {
    const { onRouteChange } = setup(U, { routeFreeAngle: true })
    fireEvent.mouseDown(waypoint(1), at(1.5, 1.5))
    fireEvent.mouseMove(window, at(2.5, 1.2))
    fireEvent.mouseUp(window, at(2.5, 1.2))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [2.5, 1.2], [1.5, 0]], true)
  })

  it('clicking a waypoint opens its box, showing its own fillet or the route\'s', () => {
    setup([[1.5, 3], [1.5, 1.5, 0, 250]])
    fireEvent.mouseDown(waypoint(0), at(1.5, 3))
    fireEvent.mouseUp(window, at(1.5, 3))
    const box = screen.getByRole('form', { name: 'Waypoint 1 of c1' })
    expect(within(box).getByRole('textbox', { name: 'Corner fillet' })).toHaveValue('')
    expect(within(box).getByRole('textbox', { name: 'Corner fillet' })).toHaveAttribute('placeholder', '90um')
    expect(within(box).getByText(/the route's fillet \(90um\)/)).toBeInTheDocument()
    cleanup()
    setup([[1.5, 3], [1.5, 1.5, 0, 250]])
    fireEvent.mouseDown(waypoint(1), at(1.5, 1.5))
    fireEvent.mouseUp(window, at(1.5, 1.5))
    expect(screen.getByRole('textbox', { name: 'Corner fillet' })).toHaveValue('250')
    expect(screen.getByText('This corner only')).toBeInTheDocument()
  })

  it('typing a fillet gives that corner its own radius', () => {
    const { onRouteChange } = setup([[1.5, 3], [1.5, 0]])
    fireEvent.mouseDown(waypoint(1), at(1.5, 0))
    fireEvent.mouseUp(window, at(1.5, 0))
    const input = screen.getByRole('textbox', { name: 'Corner fillet' })
    fireEvent.change(input, { target: { value: '300' } })
    fireEvent.submit(input.closest('form'))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [1.5, 0, 0, 300]], true)
  })

  it('an unusable fillet is not applied', () => {
    const { onRouteChange } = setup([[1.5, 3]])
    fireEvent.mouseDown(waypoint(0), at(1.5, 3))
    fireEvent.mouseUp(window, at(1.5, 3))
    const input = screen.getByRole('textbox', { name: 'Corner fillet' })
    fireEvent.change(input, { target: { value: '-5' } })
    fireEvent.submit(input.closest('form'))
    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.submit(input.closest('form'))
    expect(onRouteChange).not.toHaveBeenCalled()
  })

  it('the box can lock and remove the waypoint, and close', () => {
    const { onRouteChange } = setup([[1.5, 3, 0, 250], [1.5, 0]])
    fireEvent.mouseDown(waypoint(0), at(1.5, 3))
    fireEvent.mouseUp(window, at(1.5, 3))
    fireEvent.click(screen.getByRole('button', { name: 'Lock' }))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3, 1, 250], [1.5, 0]], true) // the fillet is kept
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 0]], true)
    expect(screen.queryByRole('form', { name: /Waypoint/ })).toBeNull()
  })

  it('a locked waypoint cannot be removed from its box', () => {
    setup([[1.5, 3, 1]])
    fireEvent.mouseDown(waypoint(0), at(1.5, 3))
    fireEvent.mouseUp(window, at(1.5, 3))
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled()
  })

  it('Escape closes the box', () => {
    setup([[1.5, 3]])
    fireEvent.mouseDown(waypoint(0), at(1.5, 3))
    fireEvent.mouseUp(window, at(1.5, 3))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Corner fillet' }), { key: 'Escape' })
    expect(screen.queryByRole('form', { name: /Waypoint/ })).toBeNull()
  })
})

// Make colinear: pick the piece to keep, then the parallel piece that moves onto its line.
describe('making two pieces colinear on the canvas', () => {
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  // tip A (0, 4) -> (2.5, 4) -> (2.5, 2) -> (1.5, 2) -> (1.5, 0) -> tip B (0, 0): pieces 0 h, 1 v, 2 h, 3 v, 4 h
  const pushed = [[2.5, 4], [2.5, 2], [1.5, 2], [1.5, 0]]
  const setup = (points = pushed, props = {}) => {
    const onRouteChange = vi.fn()
    renderCanvas({ routeEdit: { id: 'c1', a: [0, 4], b: [0, 0], points, fillet: '90um' }, onRouteChange, routeAlign: true, ...props })
    return { onRouteChange }
  }
  const piece = (i) => document.querySelector(`[data-route-mid="${i}"]`)
  const click = (el) => {
    fireEvent.mouseDown(el, at(0, 0))
    fireEvent.mouseUp(window, at(0, 0))
  }

  it('says what to click, then picks the first piece', () => {
    setup()
    expect(document.querySelector('.lc-hint')).toHaveTextContent('click the piece to keep')
    click(piece(1))
    expect(piece(1)).toHaveClass('picked')
    expect(document.querySelector('.lc-hint')).toHaveTextContent('parallel piece')
  })

  it('the second piece is moved onto the first one\'s line and the section across goes', () => {
    const { onRouteChange } = setup()
    click(piece(1))
    click(piece(3))
    expect(onRouteChange).toHaveBeenCalledTimes(1)
    expect(onRouteChange).toHaveBeenCalledWith('c1', [[2.5, 4], [2.5, 2], [2.5, 0]], true)
    expect(piece(1)).not.toHaveClass('picked')
  })

  it('pieces that are not parallel are refused, with the reason, and nothing changes', () => {
    const { onRouteChange } = setup()
    click(piece(1))
    click(piece(2))
    expect(onRouteChange).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(/parallel/)
  })

  it('pieces that run in opposite directions are refused', () => {
    const { onRouteChange } = setup([[1, 4], [1, 0], [3, 0]], { routeEdit: { id: 'c1', a: [0, 4], b: [3, 4], points: [[1, 4], [1, 0], [3, 0]], fillet: '90um' } })
    click(piece(1))
    click(piece(3))
    expect(onRouteChange).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(/opposite directions/)
  })

  it('Escape drops the first pick', () => {
    setup()
    click(piece(1))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(piece(1)).not.toHaveClass('picked')
    expect(document.querySelector('.lc-hint')).toHaveTextContent('click the piece to keep')
  })

  it('without the mode, the + still breaks the line', () => {
    const { onRouteChange } = setup(pushed, { routeAlign: false })
    fireEvent.mouseDown(piece(1), at(2.5, 3))
    fireEvent.mouseUp(window, at(2.5, 3))
    expect(onRouteChange).toHaveBeenCalledTimes(1)
    expect(onRouteChange.mock.calls[0][1]).toHaveLength(5) // a waypoint added in the middle of the piece
  })
})

// Smart measure to the blue dots and the lead tips of a path, moving them in a measured way.
describe('align points of a route', () => {
  const setup = () => {
    const onAlignPoints = vi.fn()
    const lead = (pin) => ({ pin, dir: [1, 0], mm: 0.04 })
    renderCanvas({ routeEdit: { id: 'c1', a: [0, 4], b: [0, 0], points: [[2.5, 4], [2.5, 2]], fillet: '90um', leads: { a: lead([-0.04, 4]), b: lead([-0.04, 0]) } }, routePoints: true, onAlignPoints })
    return { onAlignPoints }
  }
  const press = (el) => fireEvent.mouseDown(el, { button: 0 })

  it('two points picked, then Horizontal: the second gets the first one\'s y', () => {
    const { onAlignPoints } = setup()
    press(document.querySelector('[data-waypoint="1"]'))
    press(document.querySelector('[data-lead="b"]'))
    expect(document.querySelector('[data-waypoint="1"]')).toHaveClass('picked')
    fireEvent.click(screen.getByRole('button', { name: 'Horizontal' }))
    expect(onAlignPoints).toHaveBeenCalledWith('c1', { kind: 'wp', index: 1 }, { kind: 'end', which: 'b' }, 'h')
    expect(document.querySelector('[data-waypoint="1"]')).not.toHaveClass('picked')
  })

  it('a point picked again is let go', () => {
    setup()
    press(document.querySelector('[data-waypoint="0"]'))
    press(document.querySelector('[data-waypoint="0"]'))
    expect(document.querySelector('[data-waypoint="0"]')).not.toHaveClass('picked')
    expect(screen.queryByRole('button', { name: 'Horizontal' })).toBeNull()
  })
})

describe('smart measure on a path\'s points and leads', () => {
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const click = (x, y, shift = false) => {
    const svg = screen.getByRole('img', { name: 'Layout preview' })
    const ev = { ...at(x, y), shiftKey: shift }
    fireEvent.mouseDown(svg, ev)
    fireEvent.mouseUp(window, ev)
  }
  // the path (mm): pin A (0.5, 2) facing right, lead tip (0.6, 2), up the middle dot at (1.5, 2) ... a straight run down at x = 1.5:
  // tip A (0.6, 2) -> (1.5, 2) -> (1.5, 0.5) -> (1.5, -1) -> tip B (0.6, -1) with pin B (0.5, -1)
  const lead = (pin, mm) => ({ pin, dir: [1, 0], mm, half: 0.005, tip: [pin[0] + mm, pin[1]] })
  const guide = (extra = {}) => ({ id: 'c1', a: [0.6, 2], b: [0.6, -1], points: [[1.5, 2], [1.5, 0.5], [1.5, -1]], leads: { a: lead([0.5, 2], 0.1), b: lead([0.5, -1], 0.1) }, ...extra })
  const doc = () => ({ tool: 'metal', name: 'd', chip: { size_x: 8, size_y: 8 }, instances: [], connections: [] })
  const design = { bounds: [-4, -4, 4, 4], chips: [{ name: 'main', bounds: [-4, -4, 4, 4] }], ground: [], shapes: [] }
  const setup = (g = guide()) => {
    const onRouteChange = vi.fn()
    const onLeadChange = vi.fn()
    render(<LayoutCanvas design={design} instances={{}} doc={doc()} selected={null} pending={null} onSelect={vi.fn()} onPinClick={vi.fn()} onMove={vi.fn()} onRouteChange={onRouteChange} onLeadChange={onLeadChange} routeGuides={new Map([['c1_route', g]])} routeComponents={new Map([['c1_route', 'c1']])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
    return { onRouteChange, onLeadChange }
  }
  const open = () => fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
  const type = (v) => fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: v } })
  const apply = () => fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

  it('shows the path\'s points while measuring so they can be measured to', () => {
    setup()
    expect(document.querySelectorAll('.lc-route-dots rect')).toHaveLength(3)
    expect(document.querySelectorAll('.lc-route-dots polygon')).toHaveLength(2)
  })

  it('a ruler to the middle dot offers that point to move, by name', () => {
    setup()
    click(3, 0.5) // empty space level with the middle dot
    click(1.5, 0.5, true)
    open()
    expect(screen.getByRole('radio', { name: 'c1: point 2' })).toBeEnabled()
    expect(screen.getByRole('radio', { name: 'c1: point 2' })).toBeChecked() // the only choice
  })

  it('sets the distance by sliding the middle dot along its straight run', () => {
    const { onRouteChange } = setup()
    click(1.5, 3) // above the run, on its line (x = 1.5)
    click(1.5, 0.5)
    open()
    type('1000') // from 2.5 mm to 1 mm: the dot goes up to y = 2
    apply()
    expect(onRouteChange).toHaveBeenCalledWith('c1', [[1.5, 2], [1.5, 2], [1.5, -1]], true)
  })

  it('a ruler across the directions the dot can move in is refused, with the reason', () => {
    setup()
    click(3, 0.5)
    click(1.5, 0.5, true) // horizontal, but the dot only slides up and down
    open()
    type('2000')
    expect(screen.getByRole('radio', { name: /c1: point 2/ })).toBeDisabled()
    expect(screen.getByText(/only moves along its pieces/)).toBeInTheDocument()
  })

  it('a locked dot cannot be moved', () => {
    setup(guide({ points: [[1.5, 2], [1.5, 0.5, 1], [1.5, -1]] }))
    click(1.5, 3)
    click(1.5, 0.5)
    open()
    expect(screen.getByRole('radio', { name: /c1: point 2/ })).toBeDisabled()
    expect(screen.getByText('locked')).toBeInTheDocument()
  })

  it('a ruler that is not along a lead is refused, with the reason', () => {
    const { onLeadChange } = setup()
    click(0.5, 3)
    click(0.6, 2) // the lead tip of the first pin... from a point 1 mm above the pin: not along the lead
    open()
    expect(screen.getByRole('radio', { name: /c1: lead of the first pin/ })).toBeDisabled()
    expect(screen.getByText('the ruler is not along the lead')).toBeInTheDocument()
    expect(onLeadChange).not.toHaveBeenCalled()
  })

  it('from the pin along the lead: the typed length is where the tip ends up', () => {
    const { onLeadChange } = setup()
    click(-1, 2) // on the pin's line, to its left
    click(0.6, 2, true) // the lead tip: 1.6 mm from there
    open()
    type('1800') // the tip goes out to x = 0.8: the lead becomes 0.3 mm
    apply()
    expect(onLeadChange).toHaveBeenCalledTimes(1)
    const [id, which, mm, final] = onLeadChange.mock.calls[0]
    expect([id, which, final]).toEqual(['c1', 'a', true])
    expect(mm).toBeCloseTo(0.3)
  })

  it('the new distance stays as a fixed dimension', () => {
    setup()
    click(-1, 2)
    click(0.6, 2, true)
    open()
    type('1800')
    apply()
    expect(document.querySelector('.lc-ruler-label.fixed strong')).toHaveTextContent('1.8 mm')
  })
})

// Smart measure changing a parameter: a ruler inside a component (a gap, a width) offers the parameters that make it that long.
describe('smart measure sets parameters', () => {
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const click = (x, y, shift = false) => {
    const svg = screen.getByRole('img', { name: 'Layout preview' })
    const ev = { ...at(x, y), shiftKey: shift }
    fireEvent.mouseDown(svg, ev)
    fireEvent.mouseUp(window, ev)
  }
  // a 1 mm wide component A (the unit square); the parameter w (1000 um) is its width: 1 um of w moves its right side by 1 um
  const w = (extra = {}) => ({ name: 'w', index: null, value: 1000, unit: 'um', rate: 1e-3, d0: [0, 0], d1: [1e-3, 0], ...extra })
  const setup = (onRulerParams = vi.fn(async () => [w()])) => {
    const onSmartParam = vi.fn()
    renderCanvas({ onRulerParams, onSmartParam })
    fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
    return { onRulerParams, onSmartParam }
  }
  const ruler = () => {
    click(0, 0.5, false) // the left side of A
    click(1, 0.5, true) // its right side, Shift: horizontal
  }
  const open = () => fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
  const type = (v) => fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: v } })

  it('asks which parameters of the components under the ruler change it, with the ruler\'s ends', async () => {
    const { onRulerParams } = setup()
    ruler()
    open()
    await screen.findByRole('radio', { name: /A: w/ })
    expect(onRulerParams).toHaveBeenCalledTimes(1)
    const [id, a, b] = onRulerParams.mock.calls[0]
    expect(id).toBe('A')
    expect(a).toEqual([0, 0.5])
    expect(b).toEqual([1, 0.5])
  })

  it('shows what the parameter would become for the typed length', async () => {
    setup()
    ruler()
    open()
    await screen.findByRole('radio', { name: /A: w/ })
    type('1500')
    expect(screen.getByText('1000 → 1500 um')).toBeInTheDocument()
  })

  it('setting the length sets the parameter, and the ruler stays as that length', async () => {
    const { onSmartParam } = setup()
    ruler()
    open()
    fireEvent.click(await screen.findByRole('radio', { name: /A: w/ }))
    type('1500')
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onSmartParam).toHaveBeenCalledWith('A', { name: 'w', index: null, unit: 'um', path: undefined }, 1500)
    expect(document.querySelector('.lc-ruler-label.fixed strong')).toHaveTextContent('1.5 mm') // the ruler's end went with the geometry
  })

  it('a shorter length lowers the parameter', async () => {
    const { onSmartParam } = setup()
    ruler()
    open()
    fireEvent.click(await screen.findByRole('radio', { name: /A: w/ }))
    type('800')
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onSmartParam.mock.calls[0][2]).toBe(800)
  })

  it('a length that would make the parameter negative is refused, with the reason', async () => {
    setup(vi.fn(async () => [w({ value: 100 })]))
    ruler()
    open()
    await screen.findByRole('radio', { name: /A: w/ })
    type('0')
    expect(screen.getByRole('radio', { name: /A: w/ })).toBeDisabled()
    expect(screen.getByText('would make it negative')).toBeInTheDocument()
  })

  it('lists several parameters and applies the one chosen; a nested one keeps its path', async () => {
    const list = [w(), w({ name: 'connection_pads.a.claw_length', path: ['connection_pads', 'a', 'claw_length'], label: 'a: claw_length', value: 30, rate: 1e-3 })]
    const { onSmartParam } = setup(vi.fn(async () => list))
    ruler()
    open()
    fireEvent.click(await screen.findByRole('radio', { name: /A: a: claw_length/ }))
    type('1100')
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onSmartParam).toHaveBeenCalledWith('A', { name: 'connection_pads.a.claw_length', index: null, unit: 'um', path: ['connection_pads', 'a', 'claw_length'] }, 130)
  })

  it('says it is looking while the backend answers, and copes with an answer that fails', async () => {
    let fail
    const pending = new Promise((_, reject) => { fail = reject })
    setup(vi.fn(() => pending))
    ruler()
    open()
    expect(screen.getByText('Looking for parameters…')).toBeInTheDocument()
    fail(new Error('engine stopped'))
    await waitFor(() => expect(screen.queryByText('Looking for parameters…')).toBeNull())
    expect(screen.queryByRole('radio', { name: /A: w/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  })

  it('does not ask when neither end is on a component', async () => {
    const { onRulerParams } = setup()
    click(-2, 1.5)
    click(-2, -1, true) // empty chip, away from every component
    open()
    expect(onRulerParams).not.toHaveBeenCalled()
  })

  it('without the backend hook nothing is asked and the moves are plain', () => {
    renderCanvas()
    fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
    ruler()
    open()
    expect(screen.getByRole('form', { name: 'Set measured length' })).toBeInTheDocument()
    expect(screen.queryByText('Looking for parameters…')).toBeNull()
  })
})

// Short to ground: the Terminate end tool.
describe('terminating the end of a trace', () => {
  const at = (x, y, extra = {}) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
  }
  const click = (x, y) => {
    const svg = screen.getByRole('img', { name: 'Layout preview' })
    fireEvent.mouseDown(svg, at(x, y))
    fireEvent.mouseUp(window, at(x, y))
  }
  const tool = () => screen.getByRole('button', { name: 'Terminate end' })
  const setup = (props = {}) => {
    const onTerminate = vi.fn()
    renderCanvas({ onTerminate, ...props })
    fireEvent.click(tool())
    return { onTerminate }
  }
  const form = () => screen.getByRole('form', { name: 'Terminate end' })

  it('is a tool of its own that says what to click', () => {
    renderCanvas()
    expect(tool()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(tool())
    expect(tool()).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelector('.lc-hint')).toHaveTextContent('click the end of a trace')
    fireEvent.click(tool())
    expect(tool()).toHaveAttribute('aria-pressed', 'false')
    expect(document.querySelector('.lc-hint')).toBeNull()
  })

  it('a click on a component opens the box naming it, with the three ways an end can be', () => {
    setup()
    click(1, 0.5) // the right side of A
    expect(within(form()).getByText('End of A')).toBeInTheDocument()
    const radios = within(form()).getAllByRole('radio').map((r) => r.parentElement.querySelector('span').textContent)
    expect(radios).toEqual(['Short: extend the trace', 'Short: bring the ground to the trace', 'Open to ground'])
  })

  it('says what each short changes: the trace gets longer, or it does not', () => {
    setup()
    click(1, 0.5)
    expect(within(form()).getByText(/It gets that much longer: more coupling length/)).toBeInTheDocument()
    expect(within(form()).getByText(/The trace keeps its length: no more coupling length/)).toBeInTheDocument()
  })

  it('nothing is chosen for the user: Apply waits for a choice', () => {
    setup()
    click(1, 0.5)
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  })

  it('applying reports the component, the snapped point and the way', () => {
    const { onTerminate } = setup()
    click(0.98, 0.02) // near the corner (1, 0): it snaps
    fireEvent.click(within(form()).getByRole('radio', { name: /extend the trace/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onTerminate).toHaveBeenCalledTimes(1)
    expect(onTerminate).toHaveBeenCalledWith('A', [1, 0], 'extend')
    expect(screen.queryByRole('form', { name: 'Terminate end' })).toBeNull()
  })

  it('bringing the ground to the trace and leaving it open are reported by their own names', () => {
    const { onTerminate } = setup()
    click(1, 0.5)
    fireEvent.click(within(form()).getByRole('radio', { name: /bring the ground/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onTerminate).toHaveBeenLastCalledWith('A', [1, 0.5], 'ground')
    click(1, 0.5)
    fireEvent.click(within(form()).getByRole('radio', { name: /Open to ground/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onTerminate).toHaveBeenLastCalledWith('A', [1, 0.5], 'open')
  })

  it('a click that is not on a component cannot be terminated', () => {
    const { onTerminate } = setup()
    click(-2, 1.5)
    expect(within(form()).getByText('Not on a component')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
    expect(onTerminate).not.toHaveBeenCalled()
  })

  it('Cancel and Escape close the box without doing anything', () => {
    const { onTerminate } = setup()
    click(1, 0.5)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('form', { name: 'Terminate end' })).toBeNull()
    click(1, 0.5)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('form', { name: 'Terminate end' })).toBeNull()
    expect(tool()).toHaveAttribute('aria-pressed', 'true') // still terminating: Escape only closes the box first
    expect(onTerminate).not.toHaveBeenCalled()
  })

  it('makes no ruler, and leaving the tool closes the box', () => {
    setup()
    click(1, 0.5)
    expect(document.querySelector('.lc-ruler-label')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }))
    expect(screen.queryByRole('form', { name: 'Terminate end' })).toBeNull()
  })

  it('shows the ends that are already shorted, in this tool only', () => {
    const marks = [{ id: 't1', at: [1, 0.5], method: 'extend', ok: true }, { id: 't2', at: [2, 2], method: 'ground', ok: false }]
    renderCanvas({ terminationMarks: marks })
    expect(document.querySelector('[data-termination]')).toBeNull()
    fireEvent.click(tool())
    expect(document.querySelectorAll('[data-termination]')).toHaveLength(2)
    expect(document.querySelector('[data-termination="t1"]')).toHaveTextContent('short (trace)')
    expect(document.querySelector('[data-termination="t2"]')).toHaveTextContent('not done')
    expect(document.querySelector('[data-termination="t2"]')).toHaveClass('bad')
  })

  it('handles are hidden while terminating, as while measuring', () => {
    const handles = [{ key: 'w[]#0', param: 'w', index: null, value: 10, unit: '', step: 1, x: 1, y: 1, vx: 1e-3, vy: 0, kind: 'edge', points: 2 }]
    renderCanvas({ paramHandles: handles })
    fireEvent.click(tool())
    expect(screen.queryByRole('button', { name: 'Handle w' })).toBeNull()
  })
})

describe('a short to ground is drawn as ground with a stipple', () => {
  const ring = [[[0, 0], [1, 0], [1, 1], [0, 1]]]
  const shapes = [
    { component: 'X', element: 'trace', polygons: [[ring[0]]], subtract: false, helper: false },
    { component: 'X', element: 't1_short', polygons: [[ring[0]]], subtract: false, helper: false },
  ]
  it('keeps it out of the trace metal', () => {
    const p = componentPaths(shapes).get('X')
    expect(p.metal).not.toBe('')
    expect(p.short).not.toBe('')
    expect(p.metal).not.toBe(p.short + p.metal)
  })
  it('draws the patch with the ground fill and a dot pattern over it', () => {
    renderCanvas({ design: { shapes, bounds: [0, 0, 1, 1] } })
    expect(document.querySelector('.lc-short')).not.toBeNull()
    expect(document.querySelector('.lc-short-dots')).toHaveAttribute('fill', 'url(#lc-stipple)')
    expect(document.querySelector('#lc-stipple')).not.toBeNull()
  })
})

describe('path editing: piece lengths, typed positions, snapping, double-click and Delete', () => {
  const at = (x, y, extra = {}) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
  }
  const lead = (pin, mm = 0.1) => ({ pin, dir: [1, 0], mm })
  const base = (points, extra = {}) => ({ id: 'c1', a: [0.1, 3], b: [0.1, 0], points, fillet: '90um', leads: { a: lead([0, 3]), b: lead([0, 0]) }, ...extra })
  const U = [[1.5, 3], [1.5, 0]]
  const setup = (points = U, props = {}, routeExtra = {}) => {
    const onRouteChange = vi.fn()
    const onPieceLength = vi.fn()
    renderCanvas({ routeEdit: base(points, routeExtra), onRouteChange, onPieceLength, ...props })
    return { onRouteChange, onPieceLength }
  }
  const waypoint = (i = 0) => document.querySelector(`[data-waypoint="${i}"]`)
  const mid = (i = 0) => document.querySelector(`[data-route-mid="${i}"]`)
  const openWaypoint = (i, x, y) => {
    fireEvent.mouseDown(waypoint(i), at(x, y))
    fireEvent.mouseUp(window, at(x, y))
  }
  const fill = (name, value) => {
    const input = screen.getByRole('textbox', { name })
    fireEvent.change(input, { target: { value } })
    fireEvent.blur(input)
  }

  describe('the length of a piece', () => {
    it("opens from a right-click on the piece's handle and sets the length asked of that piece", () => {
      const { onPieceLength } = setup()
      fireEvent.contextMenu(mid(1))
      const box = screen.getByRole('form', { name: 'Piece 2 of c1' })
      expect(within(box).getByRole('textbox', { name: 'Piece length' })).toHaveAttribute('placeholder', '2.9614') // 3 mm less what its two 90 um corners take off
      fireEvent.change(within(box).getByRole('textbox', { name: 'Piece length' }), { target: { value: '5' } })
      fireEvent.submit(box)
      expect(onPieceLength).toHaveBeenLastCalledWith('c1', 1, 5)
    })

    it('a bad value is not applied, and Clear gives the piece its own length back', () => {
      const { onPieceLength } = setup()
      fireEvent.contextMenu(mid(1))
      const input = screen.getByRole('textbox', { name: 'Piece length' })
      fireEvent.change(input, { target: { value: '-2' } })
      fireEvent.blur(input)
      fireEvent.change(input, { target: { value: 'abc' } })
      fireEvent.blur(input)
      expect(onPieceLength).not.toHaveBeenCalled()
      cleanup()
      const again = setup([[1.5, 3, 0, null, null, 4], [1.5, 0]])
      fireEvent.contextMenu(mid(0))
      expect(screen.getByRole('textbox', { name: 'Piece length' })).toHaveValue('4')
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
      expect(again.onPieceLength).toHaveBeenLastCalledWith('c1', 0, null)
    })

    it('the piece after the last waypoint has its length in routeEdit.last', () => {
      const { onPieceLength } = setup(U, {}, { last: 2.5 })
      fireEvent.contextMenu(mid(2))
      expect(screen.getByRole('textbox', { name: 'Piece length' })).toHaveValue('2.5')
      fill('Piece length', '6')
      expect(onPieceLength).toHaveBeenLastCalledWith('c1', 2, 6)
    })

    it('says when the length is shorter than the piece (no meander can be added)', () => {
      setup([[1.5, 3, 0, null, null, 0.5], [1.5, 0]])
      fireEvent.contextMenu(mid(0))
      expect(screen.getByText(/Shorter than the piece itself/)).toBeInTheDocument()
    })

    it('Add point splits the piece in the middle', () => {
      const { onRouteChange } = setup()
      fireEvent.contextMenu(mid(1))
      fireEvent.click(screen.getByRole('button', { name: 'Add point' }))
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [1.5, 1.5], [1.5, 0]], true)
    })

    it('shows the length asked of a piece next to its handle', () => {
      setup([[1.5, 3, 0, null, null, 4], [1.5, 0]], {}, { last: 7 })
      expect([...document.querySelectorAll('.mid-length')].map((t) => t.textContent)).toEqual(['4 mm', '7 mm'])
    })

    it('the waypoint box also sets the length of the piece before it', () => {
      const { onRouteChange } = setup()
      openWaypoint(1, 1.5, 0)
      fill('Piece length before', '5')
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [1.5, 0, 0, null, null, 5]], true)
    })
  })

  describe('the waypoint box', () => {
    it('shows the position and moves the waypoint to typed coordinates', () => {
      const { onRouteChange } = setup()
      openWaypoint(0, 1.5, 3)
      expect(screen.getByRole('textbox', { name: 'X position' })).toHaveValue('1.5')
      expect(screen.getByRole('textbox', { name: 'Y position' })).toHaveValue('3')
      fill('X position', '2.25')
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[2.25, 3], [1.5, 0]], true)
    })

    it('a locked waypoint cannot be moved by typing', () => {
      setup([[1.5, 3, 1], [1.5, 0]])
      openWaypoint(0, 1.5, 3)
      expect(screen.getByRole('textbox', { name: 'X position' })).toBeDisabled()
    })

    it('sets the direction the route passes the waypoint in, and draws it', () => {
      const { onRouteChange } = setup()
      openWaypoint(0, 1.5, 3)
      fill('Direction', '90')
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3, 0, null, 90], [1.5, 0]], true)
      cleanup()
      setup([[1.5, 3, 0, null, 90], [1.5, 0]])
      expect(waypoint(0).querySelector('.wp-dir')).not.toBeNull()
      expect(waypoint(1).querySelector('.wp-dir')).toBeNull()
    })

    it('refuses a direction or length that is not a number', () => {
      const { onRouteChange } = setup()
      openWaypoint(0, 1.5, 3)
      fill('Direction', 'up')
      fill('Piece length before', '0')
      fill('X position', 'x')
      expect(onRouteChange).not.toHaveBeenCalled()
    })
  })

  describe('snapping a dragged waypoint', () => {
    const pixels = (n) => n / Number(document.querySelector('.layout-canvas').dataset.cam.split(',')[2]) // n screen pixels, in mm

    it('lines it up with the other points of the route', () => {
      const { onRouteChange } = setup(U, { routeFreeAngle: true })
      const [dx, dy] = [pixels(5), pixels(4)] // a few pixels off the line of the first waypoint and of the lead tip
      fireEvent.mouseDown(waypoint(1), at(1.5, 0))
      fireEvent.mouseMove(window, at(1.5 + dx, dy))
      fireEvent.mouseUp(window, at(1.5 + dx, dy))
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [1.5, 0]], true)
    })

    it('does nothing when Snap is switched off', () => {
      const { onRouteChange } = setup(U, { routeFreeAngle: true })
      fireEvent.click(screen.getByRole('button', { name: 'Snap' }))
      const [dx, dy] = [pixels(5), pixels(4)]
      fireEvent.mouseDown(waypoint(1), at(1.5, 0))
      fireEvent.mouseMove(window, at(1.5 + dx, dy))
      fireEvent.mouseUp(window, at(1.5 + dx, dy))
      const [, points] = onRouteChange.mock.calls.at(-1)
      expect(points[1][0]).toBeCloseTo(1.5 + dx, 3)
      expect(points[1][1]).toBeCloseTo(dy, 3)
    })

    it('snaps onto a pin', () => {
      const { onRouteChange } = setup([[0.5, 3], [1.5, 0]], { routeFreeAngle: true })
      fireEvent.mouseDown(waypoint(0), at(0.5, 3))
      fireEvent.mouseMove(window, at(1 + pixels(4), 0.5 + pixels(3))) // pin o1 of A is at (1, 0.5)
      fireEvent.mouseUp(window, at(1 + pixels(4), 0.5 + pixels(3)))
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1, 0.5], [1.5, 0]], true)
    })

    it('rounds to the chosen grid where nothing lines up', () => {
      const { onRouteChange } = setup(U, { routeFreeAngle: true })
      // the canvas's grid, 50 µm, snapped to
      openView()
      fireEvent.change(screen.getByRole('combobox', { name: 'Grid unit' }), { target: { value: 'um' } }) // um, whatever the stored unit
      fireEvent.change(screen.getByRole('textbox', { name: 'Grid spacing' }), { target: { value: '50' } })
      fireEvent.blur(screen.getByRole('textbox', { name: 'Grid spacing' })) // applied when the box is left
      fireEvent.click(screen.getByRole('checkbox', { name: 'Snap to grid' }))
      fireEvent.mouseDown(waypoint(1), at(1.5, 0))
      fireEvent.mouseMove(window, at(1.79, 0.52))
      fireEvent.mouseUp(window, at(1.79, 0.52))
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [1.8, 0.5]], true)
    })

    it('the toolbar offers Snap only while a path is being edited', () => {
      renderCanvas()
      expect(screen.queryByRole('button', { name: 'Snap' })).toBeNull()
    })
  })

  describe('adding and removing points', () => {
    it('a double-click on a piece adds a waypoint on it, where it was clicked', () => {
      const { onRouteChange } = setup()
      fireEvent.doubleClick(document.querySelector('[data-route-piece="1"]'), at(1.55, 1)) // the vertical piece at x = 1.5: the point goes onto it
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 3], [1.5, 1], [1.5, 0]], true)
    })

    it('Delete removes the waypoint that is selected', () => {
      const { onRouteChange } = setup()
      openWaypoint(0, 1.5, 3)
      fireEvent.keyDown(window, { key: 'Delete' })
      expect(onRouteChange).toHaveBeenLastCalledWith('c1', [[1.5, 0]], true)
      expect(screen.queryByRole('form', { name: 'Waypoint 1 of c1' })).toBeNull()
    })

    it('Delete leaves a locked waypoint, and does not act while a value is being typed', () => {
      const { onRouteChange } = setup([[1.5, 3, 1], [1.5, 0]])
      openWaypoint(0, 1.5, 3)
      fireEvent.keyDown(window, { key: 'Delete' })
      expect(onRouteChange).not.toHaveBeenCalled()
      cleanup()
      const again = setup()
      openWaypoint(0, 1.5, 3)
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'X position' }), { key: 'Backspace' })
      expect(again.onRouteChange).not.toHaveBeenCalled()
    })
  })
})

describe('showing and hiding the pins', () => {
  it('a Pins button hides every pin and shows them again; the choice is remembered', () => {
    localStorage.clear()
    const { container, unmount } = renderCanvas()
    const pinCount = () => container.querySelectorAll('.lc-pin').length
    expect(pinCount()).toBeGreaterThan(0)
    openView()
    const button = screen.getByRole('button', { name: 'Pins' })
    expect(button).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(button)
    expect(pinCount()).toBe(0)
    expect(button).toHaveAttribute('aria-pressed', 'false')
    unmount()
    const again = renderCanvas()
    expect(again.container.querySelectorAll('.lc-pin')).toHaveLength(0) // still hidden
    openView()
    fireEvent.click(screen.getByRole('button', { name: 'Pins' }))
    expect(again.container.querySelectorAll('.lc-pin').length).toBeGreaterThan(0)
  })

  it('the pins show while a connection is being made, even when hidden', () => {
    localStorage.setItem('qudes.layout.showPins', '0')
    const { container } = renderCanvas({ pending: { instance: 'A', port: 'o1' } })
    expect(container.querySelectorAll('.lc-pin').length).toBeGreaterThan(0)
    localStorage.clear()
  })
})

describe('showing and hiding the Josephson junctions', () => {
  const junctionDesign = {
    ...design,
    shapes: [...design.shapes, { id: 9, component: 'A', element: 'rect_jj', kind: 'junction', subtract: false, helper: false, polygons: [SQUARE] }],
  }

  it('the junction is drawn apart from the metal, and a Junctions button hides it (what is drawn, not the geometry)', () => {
    localStorage.clear()
    const { container } = renderCanvas({ design: junctionDesign })
    expect(container.querySelector('[data-component="A"] .lc-junction')).toBeInTheDocument()
    expect(container.querySelector('[data-component="A"] .lc-metal')).toBeInTheDocument() // the metal is still there
    openView()
    const button = screen.getByRole('button', { name: 'Junctions' })
    expect(button).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(button)
    expect(container.querySelector('.lc-junction')).toBeNull()
    expect(button).toHaveAttribute('aria-pressed', 'false')
    localStorage.clear()
  })

  it('the choice is remembered, and a design without junctions has nothing to hide', () => {
    localStorage.setItem('qudes.layout.showJunctions', '0')
    const { container } = renderCanvas({ design: junctionDesign })
    expect(container.querySelector('.lc-junction')).toBeNull()
    localStorage.clear()
    expect(componentPaths(design.shapes).get('A').junction).toBe('')
  })
})

describe('shapes of one component that overlap', () => {
  it('are drawn one polygon at a time, so their overlap stays filled (a route and the socket at its end)', () => {
    const sq = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
    const shapes = [
      { component: 'R', element: 'trace', subtract: false, polygons: [sq(0, 0, 2, 1)] },
      { component: 'R', element: 'socket_end', subtract: false, polygons: [sq(1.5, 0, 3, 1)] },
      { component: 'R', element: 'cut', subtract: true, polygons: [sq(0, -0.5, 2, 1.5)] },
      { component: 'R', element: 'socket_end_gap', subtract: true, polygons: [sq(1.5, -0.5, 3.5, 1.5)] },
    ]
    const p = componentPaths(shapes).get('R')
    expect(p.parts.metal).toHaveLength(2)
    expect(p.parts.cut).toHaveLength(2)
    render(<LayoutCanvas design={{ bounds: [0, 0, 4, 2], chips: [], shapes, ground: [] }} instances={{}} doc={{ tool: 'metal', name: 'd', chip: { size_x: 6, size_y: 4 }, instances: [], connections: [] }} selected={null} pending={null} onSelect={() => {}} onPinClick={() => {}} onMove={() => {}} />)
    expect(document.querySelectorAll('.lc-metal')).toHaveLength(2)
    expect(document.querySelectorAll('[data-cut-of="R"]')).toHaveLength(2)
  })
})

describe('the Route length tool', () => {
  it('a click on a route shows its length along the middle of its trace; a click elsewhere clears it', () => {
    const sq = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
    const shapes = [{ component: 'c1_route', element: 'trace', subtract: false, polygons: [sq(0, 0, 2, 0.01)] }]
    render(
      <LayoutCanvas
        design={{ bounds: [0, 0, 2, 1], chips: [], shapes, ground: [] }}
        instances={{}}
        doc={{ tool: 'metal', name: 'd', chip: { size_x: 6, size_y: 4 }, instances: [], connections: [] }}
        selected={null} pending={null} onSelect={() => {}} onPinClick={() => {}} onMove={() => {}}
        routeComponents={new Map([['c1_route', 'c1']])}
        routeLengths={new Map([['c1', 4.52311]])}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Route length' }))
    fireEvent.mouseDown(document.querySelector('[data-component="c1_route"]'), { button: 0, clientX: 10, clientY: 10 })
    expect(screen.getByRole('status')).toHaveTextContent('c1: 4523.11 µm') // no thousands separator: it could be taken for a decimal point
    fireEvent.click(screen.getByRole('button', { name: 'Route length' }))
    expect(document.querySelector('[data-route-length]')).toBeNull()
  })
})

// A component that draws no metal (ShortToGround, OpenToGround, PinPoint: a pin only) still has something to grab.
describe('a component with no metal', () => {
  const bareDoc = () => ({ ...doc(), instances: [...doc().instances, { id: 'S', component: 'ShortToGround', params: {}, x: 3, y: 1, rotation: 0, mirror: false }] })
  const bareInstances = { ...instances, S: { x: 3, y: 1, rotation: 0, ports: [{ name: 'short', x: 3, y: 1, angle: 0 }], placed_by: null } }

  it('gets a square where it is, and only it does', () => {
    const { container } = renderCanvas({ doc: bareDoc(), instances: bareInstances })
    expect([...container.querySelectorAll('[data-bare]')].map((r) => r.dataset.bare)).toEqual(['S'])
  })

  it('a press on the square selects it, and a drag moves it', () => {
    const { container, onMove, onSelect } = renderCanvas({ doc: bareDoc(), instances: bareInstances })
    const s = Number(container.querySelector('.layout-canvas').dataset.cam.split(',')[2])
    fireEvent.mouseDown(container.querySelector('[data-bare="S"]'), { button: 0, clientX: 100, clientY: 100 })
    expect(onSelect).toHaveBeenCalledWith('S')
    fireEvent.mouseMove(window, { clientX: 100 + 0.5 * s, clientY: 100 })
    fireEvent.mouseUp(window)
    expect(onMove).toHaveBeenCalledWith('S', 3.5, 1)
  })

  it('with Align points, a press on it picks the end of the route it is on, and does not select it', () => {
    const onAlignPoints = vi.fn()
    const routeEdit = { id: 'c1', a: [0, 4], b: [2.96, 1], points: [[2.5, 4]], fillet: '90um', endParts: { a: ['A'], b: ['S'] } }
    const { container, onSelect } = renderCanvas({ doc: bareDoc(), instances: bareInstances, routeEdit, routePoints: true, onAlignPoints })
    fireEvent.mouseDown(container.querySelector('[data-waypoint="0"]'), { button: 0 })
    fireEvent.mouseDown(container.querySelector('[data-bare="S"]'), { button: 0, clientX: 100, clientY: 100 })
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Vertical' }))
    expect(onAlignPoints).toHaveBeenCalledWith('c1', { kind: 'wp', index: 0 }, { kind: 'end', which: 'b' }, 'v')
  })
})

// With a pin picked, a click on an edge of another component holds the pin there (an edge snap).
describe('holding a picked pin on an edge', () => {
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const svg = () => screen.getByRole('img', { name: 'Layout preview' })

  it('shows the edge under the pointer and a click reports it in that component frame, at its middle when near it', () => {
    const onEdgePick = vi.fn()
    renderCanvas({ pending: { instance: 'A', port: 'o1' }, onEdgePick })
    expect(document.querySelector('.lc-hint')).toHaveTextContent('or an edge of one to hold the pin on it')
    fireEvent.mouseMove(svg(), at(0.52, 1))
    // A and B are drawn on the same square; A is the picked pin's own: B's edge
    expect(screen.getByTestId('edge-pick')).toHaveAttribute('data-edge', 'B:1/0')
    fireEvent.mouseDown(svg(), at(0.52, 1))
    fireEvent.mouseUp(window, at(0.52, 1))
    expect(onEdgePick).toHaveBeenCalledWith({ instance: 'B', edge: { element: '1/0', angle: 90, level: 0, piece: 0, along: 0 } })
  })

  it('nothing is shown without a picked pin, or without onEdgePick (not Qiskit Metal)', () => {
    renderCanvas({ pending: { instance: 'A', port: 'o1' } })
    fireEvent.mouseMove(svg(), at(0.5, 1))
    expect(screen.queryByTestId('edge-pick')).toBeNull()
    expect(document.querySelector('.lc-hint')).not.toHaveTextContent('edge')
  })
})

describe('holding a picked pin on an edge, in a stack', () => {
  it('only edges of components on the pin chip are offered: the other chip is there too (X-ray)', () => {
    const onEdgePick = vi.fn()
    const stacked = { ...doc(), stack: [{ id: 'chip1' }, { id: 'chip2' }], instances: doc().instances.map((i) => ({ ...i, chip: i.id === 'A' ? 'chip1' : 'chip2' })) }
    renderCanvas({ doc: stacked, pending: { instance: 'A', port: 'o1' }, onEdgePick })
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    const at = { clientX: (0.52 - cx) * scale + w / 2, clientY: h / 2 - (1 - cy) * scale, button: 0 }
    fireEvent.mouseMove(screen.getByRole('img', { name: 'Layout preview' }), at)
    expect(screen.queryByTestId('edge-pick')).toBeNull() // B is on chip2
  })
})

// Align edges: an edge of a component, then any edge - Align once / Attach, touching or flush, with a gap.
describe('aligning edges', () => {
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const click = (x, y) => {
    const svg = screen.getByRole('img', { name: 'Layout preview' })
    fireEvent.mouseDown(svg, at(x, y))
    fireEvent.mouseUp(window, at(x, y))
  }
  const SQ = (x0) => [[[x0, 0], [x0 + 1, 0], [x0 + 1, 1], [x0, 1], [x0, 0]]]
  const twoSquares = {
    bounds: [-1, -1, 5, 3], chips: [{ name: 'main', bounds: [-1, -1, 5, 3] }], ground: [{ chip: 'main', layer: 1, polygons: [[[[-1, -1], [5, -1], [5, 3], [-1, 3], [-1, -1]]]] }],
    shapes: [
      { id: 0, component: 'A', element: 'pad', subtract: false, helper: false, polygons: [SQ(0)] },
      { id: 1, component: 'B', element: 'pad', subtract: false, helper: false, polygons: [SQ(2)] },
    ],
  }
  const free = { A: { x: 0, y: 0, rotation: 0, ports: [], placed_by: null }, B: { x: 2, y: 0, rotation: 0, ports: [], placed_by: null } }
  const setup = (props = {}) => {
    const onAlignEdges = vi.fn()
    renderCanvas({ design: twoSquares, instances: free, onAlignEdges, ...props })
    fireEvent.click(screen.getByRole('button', { name: 'Align edges' }))
    return { onAlignEdges }
  }

  it('says what to click, then: an edge of a component, then the edge to line it up with - the box names both', () => {
    setup()
    expect(document.querySelector('.lc-hint')).toHaveTextContent('click an edge of the component to move')
    click(1, 0.5) // A's right edge
    expect(document.querySelector('.lc-hint')).toHaveTextContent("Now click the edge to line A's up with")
    click(2, 0.5) // B's left edge
    const form = screen.getByRole('form', { name: 'Align edges' })
    expect(within(form).getByText("A's edge to B's")).toBeInTheDocument()
    expect(within(form).getByRole('radio', { name: 'Touch' })).toBeChecked() // facing each other
  })

  it('Align once sends both edges, the facing and the gap in mm; Attach needs the go-ahead (Qiskit Metal)', () => {
    const { onAlignEdges } = setup()
    click(1, 0.5)
    click(2, 0.5)
    const form = screen.getByRole('form', { name: 'Align edges' })
    expect(within(form).getByRole('button', { name: 'Attach' })).toBeDisabled()
    fireEvent.change(within(form).getByRole('textbox', { name: 'Gap between the edges (µm)' }), { target: { value: '3' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Align once' }))
    const arg = onAlignEdges.mock.calls[0][0]
    expect([arg.first.instance, arg.second.instance, arg.face, arg.keep]).toEqual(['A', 'B', 'touch', false])
    expect(arg.gap).toBeCloseTo(0.003, 9)
    expect(arg.first.normal).toEqual([1, 0])
    expect(arg.first.edge).toMatchObject({ element: 'pad', angle: 0 })
  })

  it('the edge to line up with can be the ground; Attach then is not offered', () => {
    const { onAlignEdges } = setup({ canAttach: true })
    click(1, 0.5)
    click(5, 0.5) // the ground's outer edge
    const form = screen.getByRole('form', { name: 'Align edges' })
    expect(within(form).getByText("A's edge to the ground's")).toBeInTheDocument()
    expect(within(form).getByRole('button', { name: 'Attach' })).toBeDisabled()
    fireEvent.click(within(form).getByRole('button', { name: 'Align once' }))
    expect(onAlignEdges.mock.calls[0][0].second.instance).toBeNull()
  })

  it('with the go-ahead, two components\' edges can be attached', () => {
    const { onAlignEdges } = setup({ canAttach: true })
    click(1, 0.5)
    click(2, 0.5)
    fireEvent.click(within(screen.getByRole('form', { name: 'Align edges' })).getByRole('button', { name: 'Attach' }))
    expect(onAlignEdges.mock.calls[0][0].keep).toBe(true)
  })
})
