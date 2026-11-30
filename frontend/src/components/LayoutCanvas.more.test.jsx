import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LayoutCanvas from './LayoutCanvas.jsx'

// Junctions, Pins and the grid are in the tool bar's View panel: open it (when it is not open yet).
function openView() {
  const view = screen.getByRole('button', { name: 'View' })
  if (view.getAttribute('aria-expanded') !== 'true') fireEvent.click(view)
}

// The Design tab's canvas (components/LayoutCanvas.jsx) - pointer and display rules that LayoutCanvas.test.jsx leaves out.
//   - the canvas measures its box (ResizeObserver) and frames the chip again when the pane is resized, until the
//     user pans or zooms;
//   - "Pins" and "Junctions" are display switches remembered in localStorage; with storage blocked both start on;
//   - only the left button selects, drags and pans;
//   - while bumps / holes are being put down (`placing`), a press on a component or a bump is the start of a click
//     on the chip - it puts one down there - not a selection;
//   - Ctrl / Shift click on a bump adds it to the marker selection; a plain click picks it alone;
//   - a pin shows its name while the pointer is over it;
//   - a box drawn with the Select tool that is only a click clears the selection (with Ctrl / Shift held it keeps it);
//   - a dropped component is held where it was put until the build that moves it arrives - for at most 30 s.

const SQUARE = [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]
const design = {
  bounds: [-1, -1, 5, 3],
  chips: [{ name: 'main', bounds: [-1, -1, 5, 3] }],
  ground: [],
  shapes: [
    { id: 0, component: 'A', element: '1/0', subtract: false, helper: false, polygons: [SQUARE] },
    { id: 2, component: 'B', element: '1/0', subtract: false, helper: false, polygons: [SQUARE] },
  ],
}
const instances = {
  A: { x: 0, y: 0, ports: [{ name: 'o1', x: 1, y: 0.5, angle: 0 }], placed_by: null },
  B: { x: 2, y: 0, ports: [{ name: 'o1', x: 2, y: 0.5, angle: 180 }], placed_by: null },
}
const doc = {
  tool: 'gdsfactory', name: 'd', chip: { size_x: 6, size_y: 4 },
  instances: [
    { id: 'A', component: 'a', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
    { id: 'B', component: 'b', params: {}, x: 2, y: 0, rotation: 0, mirror: false },
  ],
  connections: [],
}

function renderCanvas(props = {}) {
  const handlers = { onSelect: vi.fn(), onPinClick: vi.fn(), onMove: vi.fn(), onPlaceFixture: vi.fn(), onSelectFixture: vi.fn() }
  const utils = render(<LayoutCanvas design={design} instances={instances} doc={doc} selected={null} pending={null} {...handlers} {...props} />)
  return { ...utils, ...handlers }
}
const wrap = (c) => c.querySelector('.layout-canvas')
const svg = () => screen.getByRole('img', { name: 'Layout preview' })

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('the size of the canvas', () => {
  it('is measured from its box and followed when the pane is resized; the chip is framed again', () => {
    let observed
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) {
        observed = cb
      }
      observe() {}
      disconnect() {}
    })
    const { container } = renderCanvas()
    const el = wrap(container)
    const cam0 = el.dataset.cam
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 1200 })
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 600 })
    act(() => observed())
    expect(el.dataset.size).toBe('1200,600')
    expect(el.dataset.cam).not.toBe(cam0)
  })

  it('a box of no size (hidden pane) keeps the size it had', () => {
    let observed
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) {
        observed = cb
      }
      observe() {}
      disconnect() {}
    })
    const { container } = renderCanvas()
    const before = wrap(container).dataset.size
    Object.defineProperty(wrap(container), 'clientWidth', { configurable: true, value: 0 })
    act(() => observed())
    expect(wrap(container).dataset.size).toBe(before)
  })
})

describe('display switches with storage blocked', () => {
  it('Pins and Junctions start on and can still be switched (just not remembered)', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    renderCanvas()
    openView()
    const pins = screen.getByRole('button', { name: 'Pins' })
    const jj = screen.getByRole('button', { name: 'Junctions' })
    expect(pins).toHaveAttribute('aria-pressed', 'true')
    expect(jj).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(pins)
    fireEvent.click(jj)
    expect(pins).toHaveAttribute('aria-pressed', 'false')
    expect(jj).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('button', { name: 'Pin A.o1' })).toBeNull()
  })
})

describe('only the left button acts', () => {
  it('a right press on a component neither selects nor drags it; on the background it neither pans nor clears', () => {
    const { container, onSelect, onMove } = renderCanvas()
    const world = () => container.querySelector('svg > g').getAttribute('transform')
    const before = world()
    fireEvent.mouseDown(container.querySelector('[data-component="A"]'), { button: 2, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 160, clientY: 100 })
    fireEvent.mouseUp(window)
    fireEvent.mouseDown(svg(), { button: 2, clientX: 50, clientY: 50 })
    fireEvent.mouseMove(window, { clientX: 90, clientY: 70 })
    fireEvent.mouseUp(window)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onMove).not.toHaveBeenCalled()
    expect(world()).toBe(before)
  })
})

describe('while bumps or holes are being put down', () => {
  it('a press on a component is a click on the chip: one is put down there, nothing is selected', () => {
    const { container, onSelect, onPlaceFixture } = renderCanvas({ placing: 'bump', placeMode: 'single' })
    expect(container.querySelector('svg[data-placing="bump"]')).not.toBeNull()
    fireEvent.mouseDown(container.querySelector('[data-component="A"]'), { button: 0, clientX: 400, clientY: 250 })
    fireEvent.mouseUp(window)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onPlaceFixture).toHaveBeenCalledTimes(1)
    const [x, y] = onPlaceFixture.mock.calls[0]
    expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true)
  })

  it('a press on a bump puts another one down instead of picking it', () => {
    const fixtures = [{ id: 'B1', kind: 'bump', shape: 'round', size: 0.1, lx: 0.5, ly: 0.5 }]
    const { onSelectFixture, onPlaceFixture } = renderCanvas({ placing: 'bump', placeMode: 'single', fixtures })
    fireEvent.mouseDown(screen.getByTestId('fixture'), { button: 0, clientX: 300, clientY: 200 })
    fireEvent.mouseUp(window)
    expect(onSelectFixture).not.toHaveBeenCalledWith('B1', expect.anything())
    expect(onPlaceFixture).toHaveBeenCalledTimes(1)
  })
})

describe('picking bumps', () => {
  const fixtures = [{ id: 'B1', kind: 'bump', shape: 'round', size: 0.1, lx: 0.5, ly: 0.5 }, { id: 'H1', kind: 'hardstop', shape: 'square', size: 0.1, lx: 3, ly: 1 }]

  it('Ctrl or Shift click adds a bump to the selection; a plain click picks it alone; a right click does nothing', () => {
    const { onSelectFixture } = renderCanvas({ fixtures })
    const [b1, h1] = screen.getAllByTestId('fixture')
    fireEvent.mouseDown(b1, { button: 0, ctrlKey: true })
    expect(onSelectFixture).toHaveBeenLastCalledWith('B1', true)
    fireEvent.mouseDown(h1, { button: 0, shiftKey: true })
    expect(onSelectFixture).toHaveBeenLastCalledWith('H1', true)
    fireEvent.mouseDown(b1, { button: 0 })
    fireEvent.mouseUp(window)
    expect(onSelectFixture).toHaveBeenLastCalledWith('B1', false)
    onSelectFixture.mockClear()
    fireEvent.mouseDown(b1, { button: 2 })
    expect(onSelectFixture).not.toHaveBeenCalled()
  })

  it('a plain click on a bump already selected keeps the selection (it may be dragged with the others)', () => {
    const { onSelectFixture } = renderCanvas({ fixtures, selectedMarkers: new Set(['B1', 'H1']) })
    fireEvent.mouseDown(screen.getAllByTestId('fixture')[0], { button: 0 })
    fireEvent.mouseUp(window)
    expect(onSelectFixture).not.toHaveBeenCalled()
  })
})

describe('pins', () => {
  it('show their name while the pointer is over them', () => {
    renderCanvas()
    const pin = screen.getByRole('button', { name: 'Pin B.o1' })
    expect(pin.querySelector('text')).toBeNull()
    fireEvent.mouseEnter(pin)
    expect(pin.querySelector('text')).toHaveTextContent('B.o1')
    fireEvent.mouseLeave(pin)
    expect(pin.querySelector('text')).toBeNull()
  })
})

describe('the Select tool', () => {
  it('a click without a box clears the selection; with Ctrl held it keeps it', () => {
    const { onSelect, onSelectFixture } = renderCanvas({ selected: 'A' })
    fireEvent.click(screen.getByRole('button', { name: /^Select/ }))
    fireEvent.mouseDown(svg(), { button: 0, clientX: 30, clientY: 30 })
    fireEvent.mouseUp(window)
    expect(onSelect).toHaveBeenCalledWith(null)
    expect(onSelectFixture).toHaveBeenCalledWith(null)
    onSelect.mockClear()
    fireEvent.mouseDown(svg(), { button: 0, clientX: 30, clientY: 30, ctrlKey: true })
    fireEvent.mouseUp(window)
    expect(onSelect).not.toHaveBeenCalled()
  })
})

describe('a dropped component', () => {
  it('is held where it was dropped for at most 30 s when no build moves it', () => {
    vi.useFakeTimers()
    const { container, onMove } = renderCanvas()
    const comp = () => container.querySelector('[data-component="A"]')
    fireEvent.mouseDown(comp(), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 160, clientY: 100 })
    fireEvent.mouseUp(window)
    expect(onMove).toHaveBeenCalledTimes(1)
    expect(comp().getAttribute('transform')).toMatch(/^translate\(/)
    act(() => vi.advanceTimersByTime(29000))
    expect(comp().getAttribute('transform')).toMatch(/^translate\(/)
    act(() => vi.advanceTimersByTime(1500))
    expect(comp().getAttribute('transform')).toBeNull() // back where the last build put it
  })
})

describe('carrying', () => {
  it('an id that is not in the design carries nothing', () => {
    const { container, onMove } = renderCanvas({ carrying: 'Z9', onCarryEnd: vi.fn() })
    const r = wrap(container)
    r.getBoundingClientRect = () => ({ left: 0, top: 0, right: 2000, bottom: 2000, width: 2000, height: 2000, x: 0, y: 0 })
    fireEvent.mouseMove(window, { clientX: 100, clientY: 100 })
    fireEvent.mouseDown(window, { button: 0, clientX: 100, clientY: 100 })
    expect(onMove).not.toHaveBeenCalled()
  })
})

describe('the grid spacing box', () => {
  it('keeps a half-typed value while typing and shows the stored spacing again when left', () => {
    renderCanvas()
    openView()
    const box = screen.getByRole('textbox', { name: 'Grid spacing' })
    const stored = box.value
    fireEvent.change(box, { target: { value: '0.' } })
    expect(box).toHaveValue('0.')
    fireEvent.blur(box)
    expect(box).toHaveValue(stored)
  })

  // With Snap on, a spacing that the old one is not a whole multiple of (10 -> 7 um, 10 -> 20 um) moves the grid points:
  // the user confirms first; dividing it (10 -> 5 um, 5 um -> 500 nm) keeps every old point and is not asked about.
  const setup = () => {
    localStorage.setItem('qudes.layout.grid.v1', JSON.stringify({ show: true, snap: true, spacing: 0.01, unit: 'um' }))
    renderCanvas()
    openView()
    return screen.getByRole('textbox', { name: 'Grid spacing' })
  }
  const type = (box, v) => {
    fireEvent.change(box, { target: { value: v } })
    fireEvent.keyDown(box, { key: 'Enter' })
  }

  it('asks before a spacing that moves the grid points, and keeps the old one when the user says no', () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const box = setup()
    type(box, '7')
    expect(ask).toHaveBeenCalledWith(expect.stringMatching(/from 10 µm to 7 µm/))
    fireEvent.blur(box)
    expect(box).toHaveValue('10')
    ask.mockReturnValue(true)
    type(box, '7')
    fireEvent.blur(box)
    expect(box).toHaveValue('7')
    ask.mockRestore()
    localStorage.clear()
  })

  it('does not ask when the new spacing divides the old one, or when snapping is off', () => {
    const ask = vi.spyOn(window, 'confirm')
    const box = setup()
    type(box, '5') // 10 -> 5 um
    fireEvent.change(screen.getByRole('combobox', { name: 'Grid unit' }), { target: { value: 'nm' } }) // 5 um -> 5 nm: 1000x
    expect(ask).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Snap to grid' }))
    type(box, '7')
    expect(ask).not.toHaveBeenCalled()
    ask.mockRestore()
    localStorage.clear()
  })

  it('a lock keeps the spacing and its unit from being changed', () => {
    const box = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Lock the grid spacing' }))
    expect(box).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Grid unit' })).toBeDisabled()
    expect(JSON.parse(localStorage.getItem('qudes.layout.grid.v1')).locked).toBe(true) // remembered with the grid
    fireEvent.click(screen.getByRole('button', { name: 'Unlock the grid spacing' }))
    expect(box).not.toBeDisabled()
    localStorage.clear()
  })
})

describe('the tool bar', () => {
  it('has the tools as icon buttons that say what they are and whether they are on, and Fit', () => {
    renderCanvas()
    const tools = screen.getByRole('group', { name: 'Canvas tools' })
    for (const name of ['Select', 'Measure', 'Smart measure', 'Cross measure', 'Terminate end']) {
      const b = within(tools).getByRole('button', { name })
      expect(b).toHaveAttribute('aria-pressed', 'false')
      expect(b).toHaveTextContent('') // an icon; the name and the tooltip say what it is
      expect(b.getAttribute('title')).toBeTruthy()
    }
    fireEvent.click(within(tools).getByRole('button', { name: 'Measure' }))
    expect(within(tools).getByRole('button', { name: 'Measure' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Fit' })).toHaveAttribute('title', 'Frame the whole chip')
  })

  it('keeps Junctions, Pins and the grid in the View panel: closed at first, open while they are changed, Escape closes it', () => {
    renderCanvas()
    expect(screen.queryByRole('button', { name: 'Pins' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: 'Show grid' })).toBeNull()
    const view = screen.getByRole('button', { name: 'View' })
    fireEvent.click(view)
    const panel = screen.getByRole('dialog', { name: 'View' })
    for (const name of ['Junctions', 'Pins']) expect(within(panel).getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(panel).getByRole('button', { name: 'Pins' }))
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Show grid' }))
    expect(within(panel).getByRole('button', { name: 'Pins' })).toHaveAttribute('aria-pressed', 'false')
    expect(within(panel).getByRole('checkbox', { name: 'Show grid' })).toBeChecked()
    expect(within(panel).getByRole('textbox', { name: 'Grid spacing' })).toBeInTheDocument()
    expect(within(panel).getByRole('combobox', { name: 'Grid unit' })).toBeInTheDocument()
    expect(within(panel).getByRole('checkbox', { name: 'Snap to grid' })).not.toBeChecked()
    expect(screen.queryByRole('button', { name: 'Pin A.o1' })).toBeNull() // what was switched off is off
    fireEvent.keyDown(within(panel).getByRole('checkbox', { name: 'Show grid' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'View' })).toBeNull()
    expect(screen.getByTestId('grid-lines')).toBeInTheDocument() // closing it keeps the settings
    localStorage.clear()
  })
})

// jsdom does no layout, so the rule itself is checked: the tool bar over the canvas must stay inside the canvas (wrap onto more
// rows), so that Select / Measure / Smart measure can always be clicked in a narrow window.
describe('LayoutCanvas tool bar layout', () => {
  it('wraps inside the canvas and lets clicks through between its buttons', async () => {
    const fs = await import('node:fs')
    const css = fs.readFileSync(`${import.meta.dirname}/LayoutCanvas.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rules = [...css.matchAll(/(^|\})\s*\.lc-tools\s*\{([^}]*)\}/g)].map((m) => m[2]).join(';')
    expect(rules).toMatch(/flex-wrap:\s*wrap/)
    expect(rules).toMatch(/left:\s*0\.5rem/)
    expect(rules).toMatch(/right:\s*0\.5rem/)
    expect(rules).toMatch(/pointer-events:\s*none/)
    expect(css).toMatch(/\.lc-tools\s*>\s*\*\s*\{\s*pointer-events:\s*auto/)
  })
})

describe('the Move tool', () => {
  it('a drag anywhere moves the selection: the page gets the drag in mm; off, a drag pans', () => {
    const onMoveSelection = vi.fn()
    renderCanvas({ onMoveSelection })
    const tool = screen.getByRole('button', { name: 'Move tool' })
    expect(tool).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(tool)
    expect(tool).toHaveAttribute('aria-pressed', 'true')
    fireEvent.mouseDown(svg(), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 160, clientY: 100 })
    fireEvent.mouseUp(window, { clientX: 160, clientY: 100 })
    expect(onMoveSelection).toHaveBeenCalledTimes(1)
    const [dx, dy] = onMoveSelection.mock.calls[0]
    expect(dx).toBeGreaterThan(0) // to the right
    expect(Math.abs(dy)).toBeLessThan(1e-9)
    fireEvent.click(tool)
    fireEvent.mouseDown(svg(), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 160, clientY: 100 })
    fireEvent.mouseUp(window, { clientX: 160, clientY: 100 })
    expect(onMoveSelection).toHaveBeenCalledTimes(1)
  })
})
