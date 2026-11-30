import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ComponentBuilder from './ComponentBuilder.jsx'
import { evaluate } from '../sketch/model.js'

// Component builder page: draw with the tools, drag corners / sides / fillet grips, tie sides to parameters, constrain, add
// pins and dimensions, undo / redo, and save (which writes the Qiskit Metal class). The backend is faked at fetch level; the
// canvas is driven with real mouse events at positions computed from the camera it publishes (data-cam / data-size).

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function Probe() {
  return <p>layout page</p>
}

describe('Component builder', () => {
  let calls
  let overrides

  beforeEach(() => {
    localStorage.clear()
    calls = []
    overrides = {}
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.spyOn(window, 'prompt').mockReturnValue('span')
    globalThis.fetch = vi.fn(async (url, opts) => {
      const path = String(url).replace(/^\/api/, '')
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ path, method: opts?.method ?? 'GET', body })
      if (overrides[path]) return overrides[path](body)
      if (path === '/sketch/codegen') return json({ source: '# GENERATED\nclass X: pass\n' })
      if (path === '/sketch/save') return json({ name: body.definition.name, definition_path: 'D:/c/x.sketch.json', module_path: 'D:/c/x.py', warnings: body.definition.pins.length ? [] : ['The component has no pins, so nothing can be connected to it.'] })
      if (path === '/sketch/list') return json({ directory: 'D:/c', components: [{ name: 'Old', description: '', params: 2, shapes: 1, pins: 1, modified: 1, path: 'x' }] })
      if (path === '/sketch/Old') {
        return json({ version: 1, name: 'Old', description: '', params: [{ name: 'w', value: 50, unit: 'um', exposed: true }], pins: [], constraints: [],
          shapes: [{ id: 's1', name: 'body', kind: 'polygon', layer: 'metal', points: [
            { id: 'p1', x: '-w/2', y: '-10', fillet: '0', chamfer: '0' }, { id: 'p2', x: 'w/2', y: '-10', fillet: '0', chamfer: '0' }, { id: 'p3', x: 'w/2', y: '10', fillet: '0', chamfer: '0' }, { id: 'p4', x: '-w/2', y: '10', fillet: '0', chamfer: '0' }] }] })
      }
      return json({ detail: `unexpected ${path}` }, 404)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/design/builder']}>
        <Routes>
          <Route path="/design/builder" element={<ComponentBuilder />} />
          <Route path="/design" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

  // --- canvas helpers ---
  const wrap = () => document.querySelector('.builder-canvas')
  const camera = () => {
    const [cx, cy, scale] = wrap().dataset.cam.split(',').map(Number)
    const [w, h] = wrap().dataset.size.split(',').map(Number)
    return { cx, cy, scale, w, h }
  }
  const at = (x, y) => {
    const c = camera()
    return { clientX: (x - c.cx) * c.scale + c.w / 2, clientY: c.h / 2 - (y - c.cy) * c.scale, button: 0 }
  }
  const svg = () => screen.getByRole('img', { name: 'Component sketch' })
  const tool = (name) => fireEvent.click(within(screen.getByLabelText('Tools')).getByRole('button', { name: new RegExp(`^${name}`) }))
  // a corner's position on the drawing, in micrometers, read from where its handle is drawn
  const worldOfVertex = (pid) => {
    const c = camera()
    const v = vertexAt(pid)
    return [(v.clientX - c.w / 2) / c.scale + c.cx, (c.h / 2 - v.clientY) / c.scale + c.cy]
  }
  const drag = (from, to) => {
    fireEvent.mouseDown(svg(), at(...from))
    fireEvent.mouseMove(window, at(...to))
    fireEvent.mouseUp(window, at(...to))
  }
  const click = (p, extra = {}) => {
    fireEvent.mouseDown(svg(), { ...at(...p), ...extra })
    fireEvent.mouseUp(window, { ...at(...p), ...extra })
  }
  const vertexAt = (pid) => {
    const el = document.querySelector(`[data-vertex="${pid}"]`)
    return { clientX: Number(el.getAttribute('x')) + 5, clientY: Number(el.getAttribute('y')) + 5, button: 0 }
  }
  const field = (name) => screen.getByLabelText(name)
  // the sizes a parameter drives are checked in a dropdown list: open it, check each (by the start of its label)
  const pickSizes = (name, ...labels) => {
    fireEvent.click(screen.getByRole('button', { name }))
    const list = screen.getByRole('listbox', { name })
    for (const l of labels) fireEvent.click(within(list).getByRole('checkbox', { name: l }))
    return list
  }
  const draw = (x0 = -40, y0 = -20, x1 = 40, y1 = 20) => {
    tool('Rectangle')
    drag([x0, y0], [x1, y1])
  }
  const shapePoints = () => ['p1', 'p2', 'p3', 'p4'].map((p) => [Number(field(`${p} x`).value), Number(field(`${p} y`).value)])

  // --- the page ---

  it('has the drawing tools, a grid and a hint, and starts a component named MyComponent', () => {
    renderPage()
    for (const t of ['Select', 'Rectangle', 'Polygon', 'Circle', 'Path', 'Pin', 'Dimension', 'Fillet', 'Delete']) {
      expect(within(screen.getByLabelText('Tools')).getByRole('button', { name: new RegExp(`^${t}`) })).toBeInTheDocument()
    }
    expect(screen.getByLabelText('Component name')).toHaveValue('MyComponent')
    expect(screen.getByText('Pick a drawing tool on the left, then draw on the grid.')).toBeInTheDocument()
    expect(screen.getByText(/^grid \d+ µm$/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  it('draws a rectangle by dragging, snapped to the grid, and selects it', () => {
    renderPage()
    draw(-41, -19, 38, 22)
    expect(shapePoints()).toEqual([[-40, -20], [40, -20], [40, 20], [-40, 20]]) // 5 um grid
    expect(screen.getByRole('region', { name: 'Shape shape1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Select/ })).toHaveAttribute('aria-pressed', 'true') // back to Select
    expect(screen.queryByText('Pick a drawing tool on the left, then draw on the grid.')).toBeNull()
  })

  it('a rectangle too small to be on purpose is not made', () => {
    renderPage()
    tool('Rectangle')
    fireEvent.mouseDown(svg(), at(0, 0))
    fireEvent.mouseUp(window, at(0.5, 0.5))
    expect(screen.queryByRole('region', { name: /Shape shape1/ })).toBeNull()
  })

  it('draws a polygon by clicking and closes it with Enter; Escape cancels one in progress', () => {
    renderPage()
    tool('Polygon')
    click([0, 0])
    click([60, 0])
    click([60, 40])
    expect(document.querySelector('.bc-hint')).toHaveTextContent('Enter or double-click to finish')
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(screen.getByRole('region', { name: 'Shape shape1' })).toBeInTheDocument()
    expect(field('p3 x')).toHaveValue('60')
    tool('Polygon')
    click([0, 0])
    click([10, 0])
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelector('.bc-hint')).toBeNull()
  })

  it('Backspace and Enter typed in a field are left to the field while a polygon is being drawn', () => {
    renderPage()
    tool('Polygon')
    click([0, 0])
    click([60, 0])
    click([60, 40])
    const name = screen.getByLabelText('Component name')
    fireEvent.keyDown(name, { key: 'Backspace' }) // deleting a character, not a point
    fireEvent.keyDown(name, { key: 'Enter' }) // not finishing the shape
    expect(document.querySelector('.bc-hint')).toHaveTextContent('Enter or double-click to finish')
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(field('p3 x')).toHaveValue('60') // all three corners are still there
  })

  it('a polygon with two points is refused', () => {
    renderPage()
    tool('Polygon')
    click([0, 0])
    click([10, 10])
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(screen.getByRole('status')).toHaveTextContent('needs at least 3 points')
  })

  it('draws a circle and a path', () => {
    renderPage()
    tool('Circle')
    drag([0, 0], [25, 0])
    expect(screen.getByRole('region', { name: 'Shape circle1' })).toBeInTheDocument()
    expect(field('Circle r')).toHaveValue('25')
    tool('Path')
    click([-60, -40])
    click([60, -40])
    click([60, 40])
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(screen.getByRole('region', { name: 'Shape path1' })).toBeInTheDocument()
    expect(field('Path width')).toHaveValue('10')
  })

  it('the Tangent tool joins two circles, and the style, radius and spline angles are edited in the shape panel', () => {
    renderPage()
    tool('Circle')
    drag([-100, 50], [-60, 50])
    tool('Circle')
    drag([0, 0], [60, 0])
    tool('Tangent')
    click([0, 0]) // the big circle
    expect(document.querySelector('.bc-hint')).toHaveTextContent('Now click the circle')
    click([-100, 50]) // the other one
    expect(screen.getByRole('region', { name: 'Shape connection1' })).toBeInTheDocument()
    expect(document.querySelectorAll('[data-shape]')).toHaveLength(3)
    expect(screen.queryByLabelText('Arc radius')).toBeNull()
    fireEvent.change(screen.getByLabelText('Connection style'), { target: { value: 'arc' } })
    expect(field('Arc radius')).toBeInTheDocument()
    expect(field('Arc curve')).toHaveValue('concave')
    fireEvent.change(screen.getByLabelText('Connection style'), { target: { value: 'spline' } })
    expect(field('Spline angle at the first circle')).toHaveValue('60')
    expect(field('Spline tension')).toHaveValue('1')
    // an arc too small to reach both circles is reported, not drawn
    fireEvent.change(screen.getByLabelText('Connection style'), { target: { value: 'arc' } })
    fireEvent.change(field('Arc radius'), { target: { value: '2' } })
    fireEvent.blur(field('Arc radius'))
    expect(screen.getByText(/too small to reach both circles/)).toBeInTheDocument()
  })

  it('Shift-selecting two circles offers Connect, which joins them and opens the connection to edit its style', () => {
    renderPage()
    tool('Circle')
    drag([-100, 50], [-60, 50])
    tool('Circle')
    drag([0, 0], [60, 0])
    tool('Select')
    click([-100, 50])
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull()
    click([0, 0], { shiftKey: true })
    expect(screen.getByRole('region', { name: 'Selected shapes' })).toHaveTextContent('2 shapes')
    // one on the canvas, one in the shape panel
    expect(screen.getAllByRole('button', { name: 'Connect' })).toHaveLength(2)
    fireEvent.click(within(screen.getByRole('region', { name: 'Selected shapes' })).getByRole('button', { name: 'Connect' }))
    expect(screen.getByRole('region', { name: 'Shape connection1' })).toBeInTheDocument()
    expect(screen.getByLabelText('Connection style')).toHaveValue('straight')
    fireEvent.change(screen.getByLabelText('Connection style'), { target: { value: 'arc' } })
    expect(field('Arc curve')).toHaveValue('concave')
    // the same pair again: already joined, no second connection
    click([-100, 50])
    click([0, 0], { shiftKey: true })
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull()
    expect(screen.getByRole('region', { name: 'Selected shapes' })).toHaveTextContent('Already joined by connection1')
  })

  it('a selected connection shows where it leaves its circles, and dragging that point around the rim makes it arcs', () => {
    renderPage()
    tool('Circle')
    drag([-100, 50], [-60, 50])
    tool('Circle')
    drag([0, 0], [60, 0])
    tool('Select')
    click([-100, 50])
    click([0, 0], { shiftKey: true })
    fireEvent.click(within(screen.getByRole('region', { name: 'Selected shapes' })).getByRole('button', { name: 'Connect' }))
    expect(document.querySelectorAll('.bc-handle.touch')).toHaveLength(4)
    const from = vertexAt(document.querySelector('.bc-handle.touch').getAttribute('data-vertex'))
    // towards the other circle, along the small circle's rim
    const to = at(-100 + 40 * Math.cos(0.2), 50 + 40 * Math.sin(0.2))
    fireEvent.mouseDown(svg(), from)
    fireEvent.mouseMove(window, to)
    fireEvent.mouseUp(window, to)
    expect(screen.getByLabelText('Connection style')).toHaveValue('arc')
    expect(field('Arc curve')).toHaveValue('concave')
    expect(Number(field('Arc radius').value)).toBeGreaterThan(0)
  })

  it('Connect is not offered for shapes other than two circles', () => {
    renderPage()
    draw()
    tool('Circle')
    drag([100, 0], [130, 0])
    tool('Select')
    click([0, 0])
    click([100, 0], { shiftKey: true })
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull()
    expect(screen.getByRole('region', { name: 'Selected shapes' })).toHaveTextContent('Only two circles can be connected')
  })

  it('new shapes go on the layer chosen', () => {
    renderPage()
    fireEvent.change(screen.getByLabelText('Layer for new shapes'), { target: { value: 'gap' } })
    draw()
    expect(field('Shape layer')).toHaveValue('gap')
  })

  it('a component sits on one chip: metal, gap and helper only, and no chip filter', () => {
    renderPage()
    expect(screen.getByLabelText('Component spans')).toHaveValue('one')
    const select = screen.getByLabelText('Layer for new shapes')
    expect([...select.options].map((o) => o.value)).toEqual(['metal', 'gap', 'helper'])
    expect(select.querySelectorAll('optgroup')).toHaveLength(0)
    expect(screen.queryByLabelText('Chips shown')).toBeNull()
  })

  it('spanning both chips: metal and gap of the placed chip and of the facing chip, each its own layer', () => {
    renderPage()
    fireEvent.change(screen.getByLabelText('Component spans'), { target: { value: 'both' } })
    const groups = [...screen.getByLabelText('Layer for new shapes').querySelectorAll('optgroup')]
    expect(groups.map((g) => [g.label, [...g.querySelectorAll('option')].map((o) => o.textContent)])).toEqual([
      ['Chip it is placed on', ['Metal (placed)', 'Gap (placed)']],
      ['Facing chip', ['Metal (facing)', 'Gap (facing)']],
    ])
    draw(-40, -20, 40, 20)
    fireEvent.change(screen.getByLabelText('Layer for new shapes'), { target: { value: 'facing_gap' } })
    draw(60, -20, 100, 20)
    expect(field('Shape layer')).toHaveValue('facing_gap')
    expect(document.querySelector('[data-shape="s2"]')).toHaveClass('layer-facing_gap')
    // back to one chip: refused while a shape is on the facing chip
    fireEvent.change(screen.getByLabelText('Component spans'), { target: { value: 'one' } })
    expect(screen.getByRole('status')).toHaveTextContent('shape2 is on the facing chip')
    expect(screen.getByLabelText('Component spans')).toHaveValue('both')
    fireEvent.change(field('Shape layer'), { target: { value: 'metal' } })
    fireEvent.change(screen.getByLabelText('Component spans'), { target: { value: 'one' } })
    expect(screen.getByLabelText('Component spans')).toHaveValue('one')
    expect(screen.getByLabelText('Layer for new shapes')).toHaveValue('metal') // a facing layer is not offered
  })

  it('Show, for a part on both chips: the other chip\'s shapes are faded and not picked', () => {
    renderPage()
    fireEvent.change(screen.getByLabelText('Component spans'), { target: { value: 'both' } })
    draw(-40, -20, 40, 20)
    fireEvent.change(screen.getByLabelText('Layer for new shapes'), { target: { value: 'facing_metal' } })
    draw(60, -20, 100, 20)
    fireEvent.change(screen.getByLabelText('Chips shown'), { target: { value: 'own' } })
    expect(document.querySelector('[data-shape="s2"]')).toHaveClass('bc-other-face')
    expect(document.querySelector('[data-shape="s1"]')).not.toHaveClass('bc-other-face')
    tool('Select')
    click([80, 0]) // on the facing chip's shape: nothing is picked
    expect(screen.queryByRole('region', { name: /^Shape shape2/ })).toBeNull()
    click([0, 0])
    expect(screen.getByRole('region', { name: /^Shape shape1/ })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Layer for new shapes'), { target: { value: 'facing_gap' } })
    expect(screen.getByLabelText('Chips shown')).toHaveValue('both')
  })

  it('Bring to front / Send to back change only what is drawn on top, kept for the component in this browser', () => {
    renderPage()
    draw(-40, -20, 40, 20)
    draw(-10, -10, 10, 10)
    const drawn = () => [...document.querySelectorAll('svg [data-shape]')].map((g) => g.dataset.shape)
    expect(drawn()).toEqual(['s1', 's2'])
    click([30, 0]) // the big one
    const before = JSON.stringify(draft())
    fireEvent.click(screen.getByRole('button', { name: 'Bring to front' }))
    expect(drawn()).toEqual(['s2', 's1'])
    expect(JSON.stringify(draft())).toBe(before) // the definition is not changed
    expect(JSON.parse(localStorage.getItem('qudes.builder.order.MyComponent'))).toEqual(['s2', 's1'])
    fireEvent.keyDown(window, { key: '[', ctrlKey: true })
    expect(drawn()).toEqual(['s1', 's2'])
  })

  it('shapes on a GDS layer of their own are drawn in that layer\'s color, with a legend', () => {
    renderPage()
    draw(-40, -20, 40, 20)
    expect(screen.queryByRole('list', { name: 'GDS layers' })).toBeNull()
    const gds = screen.getByLabelText('Shape GDS layer')
    fireEvent.focus(gds)
    fireEvent.change(gds, { target: { value: '20' } })
    fireEvent.blur(gds)
    const tinted = document.querySelector('.bc-gds[data-gds="20/0"]')
    expect(tinted.style.getPropertyValue('--bc-metal')).toBe('#e8743b')
    expect(within(screen.getByRole('list', { name: 'GDS layers' })).getByText(/GDS 20\/0/)).toBeInTheDocument()
  })

  const cornersOf = (...ids) => ids.map((p) => [Number(field(`${p} x`).value), Number(field(`${p} y`).value)])

  it('Duplicate (button or Ctrl+D) makes a copy beside the shape and selects it; Ctrl+Z takes it back', () => {
    renderPage()
    draw(-40, -20, 40, 20)
    fireEvent.click(screen.getByRole('button', { name: /Duplicate/ }))
    expect(screen.getByRole('region', { name: 'Shape shape1_copy1' })).toBeInTheDocument()
    expect(cornersOf('p5', 'p6', 'p7', 'p8')).toEqual([[-30, -30], [50, -30], [50, 10], [-30, 10]]) // two 5 um grid steps right and down
    expect(screen.getByRole('status')).toHaveTextContent('Duplicated 1 shape')
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
    expect(screen.getByRole('region', { name: 'Shape shape1_copy1_copy1' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(document.querySelectorAll('[data-shape]')).toHaveLength(1)
  })

  it('Ctrl+C / Ctrl+V: each paste a step further on, also after the original is deleted', () => {
    renderPage()
    draw(-40, -20, 40, 20)
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
    expect(screen.getByRole('status')).toHaveTextContent('Nothing copied')
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
    expect(screen.getByRole('status')).toHaveTextContent('Copied 1 shape')
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(document.querySelectorAll('[data-shape]')).toHaveLength(0)
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
    expect(cornersOf('p1', 'p2', 'p3', 'p4')).toEqual([[-30, -30], [50, -30], [50, 10], [-30, 10]]) // the original's ids are free again
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
    expect(cornersOf('p5', 'p6', 'p7', 'p8')).toEqual([[-20, -40], [60, -40], [60, 0], [-20, 0]])
    expect(document.querySelectorAll('[data-shape]')).toHaveLength(2)
  })

  // --- dragging ---

  it('dragging a corner resizes a rectangle and keeps it rectangular', () => {
    renderPage()
    draw()
    const corner = vertexAt('p3')
    fireEvent.mouseDown(svg(), corner)
    fireEvent.mouseMove(window, { ...corner, clientX: corner.clientX + 28.3, clientY: corner.clientY - 28.3 }) // ~10 um up and right
    fireEvent.mouseUp(window, { ...corner, clientX: corner.clientX + 28.3, clientY: corner.clientY - 28.3 })
    const [p1, p2, p3, p4] = shapePoints()
    expect(p3[0]).toBeGreaterThan(48)
    expect(p3[1]).toBeGreaterThan(28)
    expect(p2[0]).toBe(p3[0]) // the right side stays vertical
    expect(p4[1]).toBe(p3[1]) // the top stays horizontal
    expect(p1).toEqual([-40, -20])
  })

  it('a whole drag is one undo step, and Redo brings it back', () => {
    renderPage()
    draw()
    const before = shapePoints()
    const corner = vertexAt('p3')
    fireEvent.mouseDown(svg(), corner)
    for (const k of [10, 20, 30]) fireEvent.mouseMove(window, { ...corner, clientX: corner.clientX + k, clientY: corner.clientY })
    fireEvent.mouseUp(window, { ...corner, clientX: corner.clientX + 30, clientY: corner.clientY })
    const after = shapePoints()
    expect(after).not.toEqual(before)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(shapePoints()).toEqual(before) // not an intermediate position
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(shapePoints()).toEqual(after)
  })

  it('Ctrl+Z and Ctrl+Y work from the keyboard', () => {
    renderPage()
    draw()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.queryByRole('region', { name: /Shape shape1/ })).toBeNull()
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(screen.getByRole('region', { name: 'Shape shape1' })).toBeInTheDocument()
  })

  it('dragging a side moves it along its normal', () => {
    renderPage()
    draw()
    // the right side runs from (40, -20) to (40, 20): grab its middle
    fireEvent.mouseDown(svg(), at(40, 0))
    fireEvent.mouseMove(window, at(60, 7))
    fireEvent.mouseUp(window, at(60, 7))
    const [, p2, p3] = shapePoints()
    expect(p2[0]).toBe(60)
    expect(p3[0]).toBe(60)
    expect(p2[1]).toBe(-20) // the side only moved sideways
  })

  it('dragging the body of a shape moves all of it', () => {
    renderPage()
    draw()
    drag([0, 0], [20, 10])
    expect(shapePoints()[0]).toEqual([-20, -10])
    expect(shapePoints()[2]).toEqual([60, 30])
  })

  it('a click without moving selects but does not edit', () => {
    renderPage()
    draw()
    const before = shapePoints()
    click([0, 0])
    expect(shapePoints()).toEqual(before)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.queryByRole('region', { name: /Shape shape1/ })).toBeNull() // the only undo step was the drawing
  })

  it('clicking the empty background clears the selection', () => {
    renderPage()
    draw()
    click([200, 150])
    expect(screen.queryByRole('region', { name: /Shape shape1/ })).toBeNull()
    expect(screen.getByText('Click a shape on the canvas, or pick one:')).toBeInTheDocument()
  })

  it('double-clicking a side adds a corner', () => {
    renderPage()
    draw()
    fireEvent.doubleClick(svg(), at(0, -20))
    expect(field('p5 x')).toBeInTheDocument()
    expect(Number(field('p5 y').value)).toBe(-20)
  })

  // --- parameters ---

  async function addParam(name, value) {
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    fireEvent.change(screen.getByLabelText('New parameter name'), { target: { value: name } })
    fireEvent.change(screen.getByLabelText('New parameter value'), { target: { value } })
    fireEvent.click(screen.getByRole('button', { name: /Add/ }))
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
  }

  it('adds parameters, refusing bad or duplicate names', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(screen.getByText(/No parameters yet/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('New parameter name'), { target: { value: 'pad_width' } })
    fireEvent.click(screen.getByRole('button', { name: /Add/ }))
    expect(screen.getByLabelText('Value of pad_width')).toHaveValue('10')
    expect(screen.getByLabelText('pad_width is an option')).toBeChecked()
    fireEvent.change(screen.getByLabelText('New parameter name'), { target: { value: 'pad_width' } })
    fireEvent.click(screen.getByRole('button', { name: /Add/ }))
    expect(screen.getByRole('status')).toHaveTextContent('already a parameter')
  })

  it('a side tied to a parameter changes the parameter when dragged', async () => {
    renderPage()
    draw()
    await addParam('w', '80')
    fireEvent.change(field('p1 x'), { target: { value: '-w/2' } })
    fireEvent.blur(field('p1 x'))
    fireEvent.change(field('p2 x'), { target: { value: 'w/2' } })
    fireEvent.blur(field('p2 x'))
    fireEvent.change(field('p3 x'), { target: { value: 'w/2' } })
    fireEvent.blur(field('p3 x'))
    fireEvent.change(field('p4 x'), { target: { value: '-w/2' } })
    fireEvent.blur(field('p4 x'))
    expect(worldOfVertex('p2')[0]).toBeCloseTo(40)
    // drag the right side outwards by 10 um: w/2 = 50, so w = 100
    fireEvent.mouseDown(svg(), at(40, 0))
    fireEvent.mouseMove(window, at(50, 0))
    fireEvent.mouseUp(window, at(50, 0))
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(Number(screen.getByLabelText('Value of w').value)).toBeCloseTo(100)
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    expect(field('p2 x')).toHaveValue('w/2') // the formula is unchanged
    expect(worldOfVertex('p1')[0]).toBeCloseTo(-50) // the other side followed
  })

  it('a formula with a problem is listed, and clicking it selects what it is on', () => {
    renderPage()
    draw()
    fireEvent.change(field('p1 x'), { target: { value: 'ghost' } })
    fireEvent.blur(field('p1 x'))
    const list = screen.getByRole('alert', { name: 'Problems in the sketch' })
    expect(list).toHaveTextContent('Unknown name "ghost"')
    expect(screen.getByText(/problem/)).toBeInTheDocument()
    expect(within(list).getByRole('button', { name: 'point p1' })).toBeInTheDocument()
  })

  it('a size of the selection is turned into a parameter in the Shape tab, and the parameter lists what it drives', () => {
    window.prompt.mockReturnValue('pad_w')
    renderPage()
    draw() // 80 x 40, selected
    const sizes = screen.getByRole('group', { name: 'Sizes' })
    expect(within(sizes).getByText('shape1 width')).toBeInTheDocument()
    fireEvent.change(field('Parameter for shape1 width'), { target: { value: '\u0000new' } })
    expect(window.prompt).toHaveBeenLastCalledWith('Name of the parameter for shape1 width', 'shape1_width')
    expect(field('Parameter for shape1 width')).toHaveValue('pad_w')
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(field('Value of pad_w')).toHaveValue('80')
    expect(screen.getByRole('button', { name: 'shape1 p1–p2 width' })).toBeInTheDocument()
    // changing the parameter changes the drawing
    fireEvent.change(field('Value of pad_w'), { target: { value: '120' } })
    fireEvent.blur(field('Value of pad_w'))
    expect(worldOfVertex('p2')[0] - worldOfVertex('p1')[0]).toBeCloseTo(120)
    // the dimension on the canvas is named after it
    expect(screen.getByText('pad_w = 120')).toBeInTheDocument()
  })

  it('pointing at a parameter shows on the canvas what it stands for', () => {
    window.prompt.mockReturnValue('pad_w')
    renderPage()
    draw() // 80 x 40, selected
    fireEvent.change(field('Parameter for shape1 width'), { target: { value: '\u0000new' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(document.querySelector('.bc-cue')).toBeNull()
    const row = document.querySelector('tr[data-param="pad_w"]')
    fireEvent.mouseEnter(row)
    // an arrow across the width it sets, the rectangle outlined
    expect([...document.querySelectorAll('[data-cue-dim]')].map((g) => g.dataset.cueDim)).toEqual(['pad_w = 80'])
    expect(document.querySelectorAll('.bc-cue-shape')).toHaveLength(1)
    fireEvent.mouseLeave(row)
    expect(document.querySelector('.bc-cue')).toBeNull()
    // clicked, it stays shown when the pointer leaves; clicked again, it goes
    fireEvent.mouseEnter(row)
    fireEvent.click(row.querySelector('td'))
    fireEvent.mouseLeave(row)
    expect(row.getAttribute('aria-selected')).toBe('true')
    expect(document.querySelector('[data-cue-dim]').dataset.cueDim).toBe('pad_w = 80')
    fireEvent.click(row.querySelector('td'))
    expect(document.querySelector('.bc-cue')).toBeNull()
    // editing its value keeps it shown, following the value
    fireEvent.focus(field('Value of pad_w'))
    fireEvent.change(field('Value of pad_w'), { target: { value: '120' } })
    fireEvent.blur(field('Value of pad_w'))
    expect(document.querySelector('[data-cue-dim]').dataset.cueDim).toBe('pad_w = 120')
  })

  it('the corners of the selected shape are named on the canvas as the panels name them, outside the shape', () => {
    renderPage()
    draw() // selected after drawing
    const names = () => [...document.querySelectorAll('.bc-point-name')].map((t) => t.textContent)
    expect(names()).toEqual(['p1', 'p2', 'p3', 'p4'])
    // p1 is the bottom-left corner: its name sits left of and below it
    const p1 = document.querySelector('[data-vertex="p1"]')
    const name = document.querySelectorAll('.bc-point-name')[0]
    expect(Number(name.getAttribute('x'))).toBeLessThan(Number(p1.getAttribute('x')))
    expect(Number(name.getAttribute('y'))).toBeGreaterThan(Number(p1.getAttribute('y')) + 5)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(names()).toEqual([])
    tool('Dimension') // picking corners: every corner is named
    expect(names()).toEqual(['p1', 'p2', 'p3', 'p4'])
  })

  it('a new parameter is tied to a size of the selection when it is added, and an unused one says so', () => {
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    pickSizes('New parameter drives', /height/)
    expect(field('New parameter name')).toHaveValue('shape1_height')
    expect(field('New parameter value')).toHaveValue('40')
    fireEvent.change(field('New parameter value'), { target: { value: '25' } })
    fireEvent.click(screen.getByRole('button', { name: /Add/ }))
    expect(worldOfVertex('p3')[1] - worldOfVertex('p2')[1]).toBeCloseTo(25)
    expect(screen.getByRole('button', { name: 'shape1 p2–p3 height' })).toBeInTheDocument()
    // a parameter that drives nothing is flagged, and can be tied to the selection from its row
    fireEvent.change(field('New parameter name'), { target: { value: 'r' } })
    fireEvent.change(field('New parameter value'), { target: { value: '4' } })
    fireEvent.click(screen.getByRole('button', { name: /Add/ }))
    expect(screen.getByText('Drives nothing yet')).toBeInTheDocument()
    const list = pickSizes('Drive a size with r', /width/)
    fireEvent.click(within(list).getByRole('button', { name: 'Drive with r' }))
    expect(screen.queryByText('Drives nothing yet')).toBeNull()
    expect(worldOfVertex('p2')[0] - worldOfVertex('p1')[0]).toBeCloseTo(4)
  })

  it('a height a parameter drives can keep its bottom, its middle or its top where it is', () => {
    renderPage()
    draw() // 80 x 40
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    pickSizes('New parameter drives', /height/)
    fireEvent.click(screen.getByRole('button', { name: /Add, driving/ }))
    const middle = (worldOfVertex('p2')[1] + worldOfVertex('p3')[1]) / 2
    const keep = screen.getByLabelText(/What stays when .*height changes/)
    expect(keep).toHaveDisplayValue('grows both ways') // drawn centered on the origin: its middle stays
    fireEvent.change(keep, { target: { value: 'mid' } })
    fireEvent.change(field('Value of shape1_height'), { target: { value: '60' } })
    fireEvent.blur(field('Value of shape1_height'))
    expect(worldOfVertex('p3')[1] - worldOfVertex('p2')[1]).toBeCloseTo(60)
    expect((worldOfVertex('p2')[1] + worldOfVertex('p3')[1]) / 2).toBeCloseTo(middle)
    // the same choice on the dimension in the Constraints tab
    fireEvent.click(screen.getByRole('tab', { name: 'Constraints' }))
    expect(screen.getByLabelText(/What stays when k[0-9]+ changes/)).toHaveDisplayValue('grows both ways')
  })

  it('one new parameter can drive several sizes at once, checked in the list', () => {
    renderPage()
    draw() // 80 x 40
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    const list = pickSizes('New parameter drives', /width/, /height/)
    expect(within(list).getAllByRole('checkbox', { checked: true })).toHaveLength(2)
    fireEvent.change(field('New parameter name'), { target: { value: 'side' } })
    fireEvent.change(field('New parameter value'), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add, driving 2 sizes' }))
    expect(worldOfVertex('p2')[0] - worldOfVertex('p1')[0]).toBeCloseTo(30)
    expect(worldOfVertex('p3')[1] - worldOfVertex('p2')[1]).toBeCloseTo(30)
  })

  it('the x next to what a parameter drives lets go of it; the size stays where it is', () => {
    window.prompt.mockReturnValue('pad_w')
    renderPage()
    draw() // 80 x 40, selected
    fireEvent.change(field('Parameter for shape1 width'), { target: { value: '\u0000new' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    const width = worldOfVertex('p2')[0] - worldOfVertex('p1')[0]
    fireEvent.click(screen.getByRole('button', { name: 'Stop pad_w driving shape1 p1–p2 width' }))
    expect(screen.getByText('Drives nothing yet')).toBeInTheDocument()
    expect(worldOfVertex('p2')[0] - worldOfVertex('p1')[0]).toBeCloseTo(width)
    // and it can be deleted now
    fireEvent.click(screen.getByRole('button', { name: 'Delete pad_w' }))
    expect(screen.queryByLabelText('Value of pad_w')).toBeNull()
  })

  it('the new-parameter form says what it will drive: nothing until something is selected, then a size of it', () => {
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    const form = screen.getByRole('form', { name: 'New parameter' })
    expect(within(form).getByText(/select a side, corner or circle on the canvas/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    pickSizes('New parameter drives', /width/)
    expect(field('New parameter name')).toHaveValue('shape1_width')
    expect(within(screen.getByRole('form', { name: 'New parameter' })).getByRole('button', { name: /Add, driving shape1 width/ })).toBeInTheDocument()
  })

  it('Repeat copies a shape in a row; the number of copies becomes a parameter (the fingers of an interdigital capacitor)', () => {
    window.prompt.mockReturnValue('n_fingers')
    renderPage()
    draw(0, 0, 4, 40) // one finger
    fireEvent.click(screen.getByRole('button', { name: /Repeat/ }))
    const rep = screen.getByRole('region', { name: /Shape shape1_copies1/ })
    expect(rep).toHaveTextContent('Copies of shape1')
    expect(field('Repeat count')).toHaveValue('3')
    expect(document.querySelectorAll('[data-shape="s2"] path')).toHaveLength(2) // the shape itself is the first of 3
    fireEvent.change(field('Repeat step x'), { target: { value: '12' } })
    fireEvent.blur(field('Repeat step x'))
    fireEvent.change(field('Parameter for shape1_copies1 number in all'), { target: { value: '\u0000new' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    fireEvent.change(field('Value of n_fingers'), { target: { value: '6' } })
    fireEvent.blur(field('Value of n_fingers'))
    expect(document.querySelectorAll('[data-shape="s2"] path')).toHaveLength(5)
    expect(document.querySelectorAll('[data-shape="s2"] path')[4].getAttribute('transform')).toBe('translate(60 0)')
  })

  it('corners picked together share one fillet parameter, or get one each', () => {
    window.prompt.mockReturnValue('r_all')
    renderPage()
    draw()
    fireEvent.change(field('Parameter for Fillet of every corner of shape1'), { target: { value: '\u0000new' } })
    expect(['p1', 'p2', 'p3', 'p4'].map((p) => field(`${p} fillet`).value)).toEqual(['r_all', 'r_all', 'r_all', 'r_all'])
    fireEvent.change(field('Parameter for Fillet of every corner of shape1'), { target: { value: '\u0000each' } })
    expect(['p1', 'p2', 'p3', 'p4'].map((p) => field(`${p} fillet`).value)).toEqual(['shape1_p1_fillet', 'shape1_p2_fillet', 'shape1_p3_fillet', 'shape1_p4_fillet'])
  })

  it('deleting a parameter in use asks, then puts its value in the formulas so the drawing stays', () => {
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    fireEvent.change(screen.getByLabelText('New parameter name'), { target: { value: 'w' } })
    fireEvent.click(screen.getByRole('button', { name: /Add/ }))
    fireEvent.change(field('Value of w'), { target: { value: '40' } })
    fireEvent.blur(field('Value of w'))
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    fireEvent.change(field('p1 x'), { target: { value: '-w' } })
    fireEvent.blur(field('p1 x'))
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: 'Delete w' }))
    expect(window.confirm).toHaveBeenLastCalledWith('w is used in 1 formula. Remove it and put its value (40) in them? The drawing stays as it is.')
    expect(field('Value of w')).toBeInTheDocument() // kept
    fireEvent.click(screen.getByRole('button', { name: 'Delete w' }))
    expect(screen.queryByLabelText('Value of w')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    expect(field('p1 x')).toHaveValue('-40')
  })

  // --- corners ---

  it('Fillet selected rounds the selected corners; typing in the corner table works too', () => {
    renderPage()
    draw()
    fireEvent.mouseDown(svg(), vertexAt('p3'))
    fireEvent.mouseUp(window, vertexAt('p3'))
    fireEvent.change(field('Corner size'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: 'Fillet selected' }))
    expect(field('p3 fillet')).toHaveValue('8')
    expect(field('p1 fillet')).toHaveValue('0')
    fireEvent.change(field('p1 chamfer'), { target: { value: '6' } })
    fireEvent.blur(field('p1 chamfer'))
    expect(field('p1 chamfer')).toHaveValue('6')
    fireEvent.click(screen.getByRole('button', { name: 'All corners' }))
    expect(field('p2 fillet')).toHaveValue('8')
  })

  it('Remove fillet / chamfer makes the selected rounded corners sharp again, and only those', () => {
    renderPage()
    draw()
    fireEvent.change(field('Corner size'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: 'All corners' }))
    fireEvent.change(field('p1 chamfer'), { target: { value: '6' } })
    fireEvent.blur(field('p1 chamfer'))
    // nothing selected, or only a sharp corner: nothing to remove
    expect(screen.getByRole('button', { name: /^Remove fillet . chamfer/ })).toBeDisabled()
    fireEvent.mouseDown(svg(), vertexAt('p1'))
    fireEvent.mouseUp(window, vertexAt('p1'))
    fireEvent.mouseDown(svg(), { ...vertexAt('p3'), shiftKey: true })
    fireEvent.mouseUp(window, { ...vertexAt('p3'), shiftKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Remove fillet / chamfer (2)' }))
    expect(['p1', 'p2', 'p3', 'p4'].map((p) => [field(`${p} fillet`).value, field(`${p} chamfer`).value])).toEqual([['0', '0'], ['8', '0'], ['0', '0'], ['8', '0']])
    expect(screen.getByRole('button', { name: /^Remove fillet . chamfer/ })).toBeDisabled() // both sharp now
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(field('p3 fillet')).toHaveValue('8')
  })

  it('an attachment: a claw made once, on the sides its option names - the other arms are quarter turns', async () => {
    window.prompt.mockReturnValue('claw')
    renderPage()
    draw() // the body
    draw(60, -10, 80, 10) // the claw, on the east side, selected
    fireEvent.click(screen.getByRole('button', { name: 'Make attachment' }))
    expect(window.prompt).toHaveBeenLastCalledWith('Name of the attachment (its option is <name>_sides: the sides that have it)', 'claw')
    const group = screen.getByRole('group', { name: 'Attachment' })
    expect(within(group).getByLabelText('Attachment option')).toHaveValue('claw_sides')
    expect(within(group).getByText(/claw_sides = 'east'/)).toBeInTheDocument()
    fireEvent.click(within(group).getByRole('button', { name: 'The other quarter turns' }))
    const rows = () => [...screen.getByRole('group', { name: 'Attachment' }).querySelectorAll('tbody tr')].map((tr) => tr.querySelector('input[aria-label$="name"]').value)
    expect(rows()).toEqual(['east', 'north', 'west', 'south'])
    // the other sides are drawn as ghosts until they are on
    expect(document.querySelector('[data-site="north"]')).toHaveClass('bc-site-off')
    fireEvent.click(screen.getByRole('checkbox', { name: 'north on by default' }))
    expect(document.querySelector('[data-site="north"]')).toHaveClass('bc-site-on')
    expect(screen.getByText(/claw_sides = 'east,north'/)).toBeInTheDocument()
    expect([...document.querySelectorAll('[data-site-label]')].map((t) => t.textContent)).toEqual(['east (as drawn)', 'north', 'west - off', 'south - off'])
    // the sides that are off can be left out of the drawing (remembered)
    fireEvent.click(screen.getByLabelText('Show sides that are off'))
    expect(document.querySelector('[data-site="west"]')).toBeNull()
    expect([...document.querySelectorAll('[data-site-label]')].map((t) => t.textContent)).toEqual(['east (as drawn)', 'north'])
    expect(localStorage.getItem('qudes.builder.showOffSides')).toBe('false')
    fireEvent.click(screen.getByLabelText('Show sides that are off'))
    expect(document.querySelector('[data-site="west"]')).toHaveClass('bc-site-off')
    // the claw itself says where it belongs
    fireEvent.click(within(screen.getByRole('group', { name: 'Attachment' })).getByRole('button', { name: 'shape2' }))
    expect(screen.getByText(/Part of the attachment/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Make attachment' })).toBeNull()
    // saved with it
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    await screen.findByText(/it is in the Design tab/)
    const saved = calls.find((c) => c.path === '/sketch/save').body.definition.shapes.find((s) => s.kind === 'attach')
    expect(saved).toMatchObject({ name: 'claw', of: ['s2'], option: 'claw_sides' })
    expect(saved.sites.map((x) => [x.name, x.on])).toEqual([['east', true], ['north', true], ['west', false], ['south', false]])
    // the Parameters tab lists the option with the parameters: its sides, the defaults ticked, a way to the attachment
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    const options = screen.getByRole('group', { name: 'Options that choose sides' })
    expect(within(options).getByText('claw_sides')).toBeInTheDocument()
    expect(within(options).getAllByRole('checkbox').map((c) => [c.getAttribute('aria-label'), c.checked])).toEqual([
      ['claw_sides: east on by default', true], ['claw_sides: north on by default', true], ['claw_sides: west on by default', false], ['claw_sides: south on by default', false],
    ])
    fireEvent.click(within(options).getByRole('checkbox', { name: 'claw_sides: west on by default' }))
    expect(within(screen.getByRole('group', { name: 'Options that choose sides' })).getByRole('checkbox', { name: 'claw_sides: west on by default' })).toBeChecked()
    fireEvent.click(within(screen.getByRole('group', { name: 'Options that choose sides' })).getByRole('button', { name: 'edit claw' }))
    expect(screen.getByRole('tab', { name: 'Shape' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('group', { name: 'Attachment' })).toHaveTextContent("claw_sides = 'east,north,west'")
  })

  it('a pin of an attachment is named on the canvas and in the Pins tab as the component will name it', () => {
    window.prompt.mockReturnValue('claw')
    renderPage()
    draw(60, -10, 80, 10) // the claw, on the east side
    tool('Pin')
    click([80, 0]) // its pin, on the right side
    expect(document.querySelector('[data-pin="pin1"]')).toHaveAttribute('data-pin-name', 'pin1')
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    fireEvent.click(screen.getByRole('button', { name: 'shape1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Make attachment' }))
    fireEvent.click(within(screen.getByRole('group', { name: 'Attachment' })).getByRole('button', { name: 'The other quarter turns' }))
    // drawn as pin1; in the component it is "east" where it is drawn - and in the attachment, what each side calls it
    expect(document.querySelector('[data-pin="pin1"] text')).toHaveTextContent('east')
    expect(within(screen.getByRole('group', { name: 'Attachment' })).getByRole('checkbox', { name: 'Pin pin1 goes with the attachment' }).parentElement).toHaveTextContent('east, north, west, south')
    fireEvent.click(screen.getByRole('tab', { name: 'Pins' }))
    expect(screen.getByLabelText('Pin pin1 in the component')).toHaveTextContent('In the component: east, north, west, south')
  })

  it('each side of an attachment has its own value of what only its drawing uses: set on one side, the others stay', async () => {
    const claw = () => [{ id: 'p5', x: 'arm + 10', y: '-claw_w/2', fillet: '0', chamfer: '0' }, { id: 'p6', x: 'arm + 20', y: '-claw_w/2', fillet: '0', chamfer: '0' },
      { id: 'p7', x: 'arm + 20', y: 'claw_w/2', fillet: '0', chamfer: '0' }, { id: 'p8', x: 'arm + 10', y: 'claw_w/2', fillet: '0', chamfer: '0' }]
    localStorage.setItem('qudes.builder.draft.v1', JSON.stringify({ definition: {
      name: 'Cross', params: [{ name: 'arm', value: 100, exposed: true }, { name: 'claw_w', value: 60, exposed: true }], pins: [], constraints: [],
      shapes: [
        { id: 's1', name: 'bar', kind: 'polygon', layer: 'metal', points: [{ id: 'p1', x: '-10', y: '-10', fillet: '0', chamfer: '0' }, { id: 'p2', x: 'arm', y: '-10', fillet: '0', chamfer: '0' }, { id: 'p3', x: 'arm', y: '10', fillet: '0', chamfer: '0' }, { id: 'p4', x: '-10', y: '10', fillet: '0', chamfer: '0' }] },
        { id: 's2', name: 'clawshape', kind: 'polygon', layer: 'metal', points: claw() },
        { id: 's3', name: 'claw', kind: 'attach', of: ['s2'], pins: [], option: 'claw_sides', own: ['claw_w'], sites: [{ name: 'east', on: true }, { name: 'north', angle: '90', cx: '0', cy: '0', dx: '0', dy: '0', mirror: 'none', on: true, values: { claw_w: 60 } }] },
      ] } }))
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'claw' }))
    const group = screen.getByRole('group', { name: 'Attachment' })
    // claw_w is each side's own; arm, which the bar uses too (where the claw sits), is behind a toggle
    expect(within(group).getByRole('checkbox', { name: 'claw_w separate on each side' })).toBeChecked()
    expect(within(group).queryByRole('checkbox', { name: 'arm separate on each side' })).toBeNull()
    fireEvent.click(within(group).getByRole('button', { name: '+ 1 shared with the rest' }))
    expect(within(group).getByRole('checkbox', { name: 'arm separate on each side' })).not.toBeChecked()
    expect(within(group).getByLabelText('claw_w on north')).toHaveValue('60')
    fireEvent.change(within(group).getByLabelText('claw_w on north'), { target: { value: '30' } })
    fireEvent.blur(within(group).getByLabelText('claw_w on north'))
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(screen.getByLabelText('claw_w on each side')).toHaveTextContent('On the side east of claw; the other sides have their own: north 30.')
  })

  it('dragging the grip of a selected corner sets its fillet radius', () => {
    renderPage()
    draw()
    fireEvent.mouseDown(svg(), vertexAt('p3'))
    fireEvent.mouseUp(window, vertexAt('p3'))
    const grip = document.querySelector('[data-grip="p3"]')
    const g = { clientX: Number(grip.getAttribute('cx')), clientY: Number(grip.getAttribute('cy')), button: 0 }
    fireEvent.mouseDown(svg(), g)
    // pull the grip towards the middle of the shape along the bisector: about 14 um from the corner
    fireEvent.mouseMove(window, { ...g, clientX: g.clientX - 28, clientY: g.clientY + 28 })
    fireEvent.mouseUp(window, { ...g, clientX: g.clientX - 28, clientY: g.clientY + 28 })
    expect(Number(field('p3 fillet').value)).toBeGreaterThan(5)
  })

  it('the Fillet tool rounds the corner clicked with a sensible default', () => {
    renderPage()
    draw()
    tool('Fillet')
    fireEvent.mouseDown(svg(), vertexAt('p2'))
    fireEvent.mouseUp(window, vertexAt('p2'))
    expect(Number(field('p2 fillet').value)).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /^Select/ })).toHaveAttribute('aria-pressed', 'true')
  })

  // --- constraints, dimensions, pins ---

  it('constraints from two selected corners: the second follows the first', () => {
    renderPage()
    tool('Polygon')
    for (const p of [[0, 0], [60, 5], [60, 40], [0, 40]]) click(p)
    fireEvent.keyDown(window, { key: 'Enter' })
    fireEvent.click(screen.getByRole('tab', { name: 'Constraints' }))
    expect(screen.getByRole('button', { name: 'Horizontal' })).toBeDisabled() // nothing selected
    fireEvent.mouseDown(svg(), vertexAt('p1'))
    fireEvent.mouseUp(window, vertexAt('p1'))
    fireEvent.mouseDown(svg(), { ...vertexAt('p2'), shiftKey: true })
    fireEvent.mouseUp(window, { ...vertexAt('p2'), shiftKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Horizontal' }))
    // listed under Horizontal, as a chip under the shape: p1 -> p2
    const group = document.querySelector('[data-group="horizontal"]')
    expect(group.querySelector('summary')).toHaveTextContent('Horizontal (1)')
    expect(group).toHaveTextContent('shape1p1 → p2')
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    expect(field('p2 y')).toBeDisabled() // driven now
    expect(field('p2 y')).toHaveValue('0') // and it shows where it is now: level with p1, not the 5 it was drawn at
    fireEvent.click(screen.getByRole('tab', { name: 'Constraints' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove k1' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    expect(field('p2 y')).not.toBeDisabled()
  })

  it('Fix locks a corner against dragging', () => {
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Constraints' }))
    fireEvent.mouseDown(svg(), vertexAt('p1'))
    fireEvent.mouseUp(window, vertexAt('p1'))
    fireEvent.click(screen.getByRole('button', { name: 'Fix' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    const v = vertexAt('p1')
    fireEvent.mouseDown(svg(), v)
    fireEvent.mouseMove(window, { ...v, clientX: v.clientX + 40 })
    fireEvent.mouseUp(window, { ...v, clientX: v.clientX + 40 })
    expect(shapePoints()[0]).toEqual([-40, -20])
  })

  it('the Dimension tool measures two corners and fixes the distance you choose', () => {
    renderPage()
    draw()
    tool('Dimension')
    click([-40, -20])
    click([40, -20])
    expect(screen.getByRole('group', { name: 'Choose the dimension' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Horizontal' }))
    expect(screen.getByRole('tab', { name: 'Constraints', selected: true })).toBeInTheDocument()
    expect(screen.getByLabelText('Value of k5')).toHaveValue('80') // k1-k4 are the rectangle's own
    fireEvent.click(screen.getByRole('button', { name: 'Name it' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(screen.getByLabelText('Value of span')).toHaveValue('80')
  })

  it('the Pin tool puts a pin on the clicked edge facing outwards, as wide as the edge', () => {
    renderPage()
    draw()
    tool('Pin')
    click([40, 0]) // the right edge
    fireEvent.click(screen.getByRole('tab', { name: 'Pins' }))
    expect(field('Pin pin1 x')).toHaveValue('(p2x + p3x)/2')
    expect(screen.queryByText(/problem in its formulas/)).toBeNull()
    expect(screen.getByText(/1 pins/)).toBeInTheDocument()
  })

  it('pins can be added by hand, renamed and deleted', () => {
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Pins' }))
    fireEvent.click(screen.getByRole('button', { name: /Add pin/ }))
    expect(field('Pin pin1 angle')).toHaveValue('0')
    fireEvent.change(field('Name of pin pin1'), { target: { value: 'tie' } })
    fireEvent.blur(field('Name of pin pin1'))
    expect(field('Pin tie width')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete pin tie' }))
    expect(screen.queryByLabelText('Pin tie width')).toBeNull()
  })

  // --- deleting ---

  it('Delete removes the selected shape; the Delete tool removes what is clicked', () => {
    renderPage()
    draw()
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(screen.queryByRole('region', { name: /Shape shape1/ })).toBeNull()
    expect(screen.getByText('Pick a drawing tool on the left, then draw on the grid.')).toBeInTheDocument()
    draw()
    tool('Delete')
    fireEvent.mouseDown(svg(), at(0, 0))
    fireEvent.mouseUp(window, at(0, 0))
    expect(screen.getByText('Pick a drawing tool on the left, then draw on the grid.')).toBeInTheDocument()
  })

  it('a polygon keeps its three corners', () => {
    renderPage()
    tool('Polygon')
    for (const p of [[0, 0], [60, 0], [30, 40]]) click(p)
    fireEvent.keyDown(window, { key: 'Enter' })
    tool('Delete')
    fireEvent.mouseDown(svg(), vertexAt('p1'))
    fireEvent.mouseUp(window, vertexAt('p1'))
    expect(screen.getByRole('status')).toHaveTextContent('needs at least 3 points')
  })

  // --- saving, opening, drafts ---

  it('Save writes the component and says where it will appear', async () => {
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    expect(await screen.findByText(/it is in the Design tab's Qiskit Metal library under/)).toBeInTheDocument()
    const save = calls.find((c) => c.path === '/sketch/save')
    expect(save.body.definition.name).toBe('MyComponent')
    expect(save.body.definition.shapes).toHaveLength(1)
    expect(save.body.previous_name).toBeNull()
    expect(screen.getByText(/no pins/)).toBeInTheDocument() // the backend's warning
    expect(screen.getByRole('button', { name: /^Save( \*)?$/ })).not.toHaveTextContent('*') // clean after saving
    fireEvent.click(screen.getByRole('button', { name: 'Open the layout' }))
    expect(await screen.findByText('layout page')).toBeInTheDocument()
  })

  it('an edit after saving marks the component as changed', async () => {
    renderPage()
    draw()
    expect(screen.getByRole('button', { name: /^Save( \*)?$/ })).toHaveTextContent('*')
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    await screen.findByText(/it is in the Design tab/)
    fireEvent.mouseDown(svg(), at(0, 0))
    fireEvent.mouseMove(window, at(10, 0))
    fireEvent.mouseUp(window, at(10, 0))
    expect(screen.getByRole('button', { name: /^Save( \*)?$/ })).toHaveTextContent('*')
  })

  it('a backend refusal is shown and nothing is marked saved', async () => {
    overrides['/sketch/save'] = () => json({ detail: 'shape s1: Unknown name "ghost"' }, 400)
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    expect(await screen.findByText('shape s1: Unknown name "ghost"')).toBeInTheDocument()
    expect(screen.queryByText(/it is in the Design tab/)).toBeNull()
  })

  it('Close closes the component, after asking when it has unsaved changes, and goes back to the Design tab', async () => {
    renderPage()
    draw()
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: /Close/ }))
    expect(window.confirm).toHaveBeenLastCalledWith('Close MyComponent? Changes since the last save are lost.')
    expect(document.querySelectorAll('[data-shape]').length).toBeGreaterThan(0) // still open
    fireEvent.click(screen.getByRole('button', { name: /Close/ }))
    expect(await screen.findByText('layout page')).toBeInTheDocument()
    // nothing left of it: coming back starts blank
    expect(JSON.parse(localStorage.getItem('qudes.builder.draft.v1')).definition.shapes).toEqual([])
  })

  it('Delete deletes the saved component that is open, after asking, and leaves the builder blank', async () => {
    overrides['/sketch/Old'] = () => (calls.at(-1).method === 'DELETE' ? json({ deleted: true }) : json({ version: 1, name: 'Old', description: '', params: [], pins: [], constraints: [], shapes: [] }))
    renderPage()
    expect(screen.getByRole('button', { name: 'Delete this component' })).toBeDisabled() // not saved: nothing to delete
    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Old' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete this component' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Delete this component' }))
    expect(window.confirm).toHaveBeenLastCalledWith(expect.stringMatching(/^Delete the saved component Old\?/))
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/sketch/Old')).toBe(true))
    expect(await screen.findByText('Deleted Old.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText('Component name')).toHaveValue('MyComponent'))
    expect(screen.getByRole('button', { name: 'Delete this component' })).toBeDisabled()
  })

  it('Save is disabled while the name is not a valid class name', () => {
    renderPage()
    const name = screen.getByLabelText('Component name')
    fireEvent.change(name, { target: { value: 'not valid!' } })
    fireEvent.blur(name)
    expect(screen.getByRole('button', { name: /^Save( \*)?$/ })).toBeDisabled()
    fireEvent.change(name, { target: { value: 'Good_Name2' } })
    fireEvent.blur(name)
    expect(screen.getByRole('button', { name: /^Save( \*)?$/ })).toBeEnabled()
  })

  it('saving an opened component under another name makes a new one: the old one stays', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Old' }))
    await waitFor(() => expect(screen.getByLabelText('Component name')).toHaveValue('Old'))
    const name = screen.getByLabelText('Component name')
    fireEvent.change(name, { target: { value: 'Newer' } })
    fireEvent.blur(name)
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    expect(await screen.findByText(/it is in the Design tab/)).toHaveTextContent('Old is still saved as it was.')
    const save = calls.find((c) => c.path === '/sketch/save')
    expect(save.body.definition.name).toBe('Newer')
    expect(save.body.previous_name).toBeNull() // nothing is renamed or deleted
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
  })

  it('Save as asks for a new name and saves a new component; a name already saved is only replaced when you say so', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Old' }))
    await waitFor(() => expect(screen.getByLabelText('Component name')).toHaveValue('Old'))
    window.prompt.mockReturnValue('OldVariant')
    fireEvent.click(screen.getByRole('button', { name: 'Save as…' }))
    expect(window.prompt).toHaveBeenLastCalledWith('Name of the new component', 'Old_2')
    expect(await screen.findByText(/it is in the Design tab/)).toHaveTextContent('Saved OldVariant')
    expect(screen.getByLabelText('Component name')).toHaveValue('OldVariant')
    expect(screen.getByRole('button', { name: /^Save( \*)?$/ })).not.toHaveTextContent('*')
    expect(calls.filter((c) => c.path === '/sketch/save').at(-1).body.definition.name).toBe('OldVariant')
    // saving as Old, which is saved already: asked first, and nothing written when the answer is no
    window.confirm.mockReturnValue(false)
    window.prompt.mockReturnValue('Old')
    const before = calls.filter((c) => c.path === '/sketch/save').length
    fireEvent.click(screen.getByRole('button', { name: 'Save as…' }))
    await waitFor(() => expect(window.confirm).toHaveBeenLastCalledWith('A component named Old is already saved. Replace it with this one?'))
    expect(calls.filter((c) => c.path === '/sketch/save')).toHaveLength(before)
    // a name that cannot be a class name is refused
    window.prompt.mockReturnValue('no good')
    fireEvent.click(screen.getByRole('button', { name: 'Save as…' }))
    expect(await screen.findByText(/no good cannot be a component name/)).toBeInTheDocument()
  })

  it('a saved component can be deleted from the Open list, after asking', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Saved components' })
    window.confirm.mockReturnValue(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Old' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/sketch/Old')).toBe(true))
  })

  it('Open lists the saved components and loads one with its parameters', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Saved components' })
    expect(dialog).toHaveTextContent('1 shapes, 2 parameters, 1 pins')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Old' }))
    await waitFor(() => expect(screen.getByLabelText('Component name')).toHaveValue('Old'))
    expect(screen.queryByRole('dialog', { name: 'Saved components' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(screen.getByLabelText('Value of w')).toHaveValue('50')
    expect(screen.getByRole('button', { name: /^Save( \*)?$/ })).not.toHaveTextContent('*') // freshly opened is clean
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled() // and has no history
  })

  it('Code for picks the tool Save writes for; Qiskit Metal by default; the list of saved components shows it', async () => {
    overrides['/sketch/save'] = (body) => json({ name: body.definition.name, target: body.definition.target, library_name: 'my_component', module_path: 'x', warnings: [] })
    renderPage()
    draw()
    const target = screen.getByRole('combobox', { name: 'Code for' })
    expect(target).toHaveValue('metal')
    expect([...target.options].map((o) => o.textContent)).toEqual(['Qiskit Metal', 'gdsfactory', 'gdswell'])
    fireEvent.change(target, { target: { value: 'gdswell' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
    expect(screen.getByText(/The gdswell cell that Save writes/)).toBeInTheDocument()
    await waitFor(() => expect(calls.filter((c) => c.path === '/sketch/codegen').at(-1).body.definition.target).toBe('gdswell'))
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    expect(await screen.findByRole('status')).toHaveTextContent("Saved MyComponent - it is in the Design tab's gdswell library under Custom as my_component.")
    expect(calls.find((c) => c.path === '/sketch/save').body.definition.target).toBe('gdswell')
    // undo takes the choice back too
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByRole('combobox', { name: 'Code for' })).toHaveValue('metal')
    overrides['/sketch/list'] = () => json({ directory: 'D:/c', components: [{ name: 'Old', target: 'gdsfactory', params: 2, shapes: 1, pins: 1 }] })
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByRole('dialog', { name: 'Saved components' })).toHaveTextContent('gdsfactory · 1 shapes')
  })

  it('a new component starts from a library one: pick the tool and the component, set a parameter, and its drawing comes in', async () => {
    const lib = {
      metal: [{ name: 'TransmonPocket', category: 'Qubits', doc: 'A pocket transmon.', params: [{ name: 'pad_gap', type: 'string', default: '30um' }, { name: 'flip', type: 'boolean', default: false }] }],
      gdswell: [{ name: 'launcher', category: 'Launchers', doc: '', params: [{ name: 'width', type: 'number', default: 10 }] }, { name: 'straight', category: 'Waveguides', doc: '', params: [] }],
    }
    overrides['/layout/library/metal'] = () => json({ components: lib.metal, route_params: [], warnings: [] })
    overrides['/layout/library/gdswell'] = () => json({ components: lib.gdswell, route_params: [], warnings: [] })
    overrides['/sketch/from-library'] = (body) => json({
      definition: { version: 1, name: 'LauncherCustom', description: 'Started from gdswell launcher (width=12).', target: body.tool, params: [], constraints: [],
        settings: { arc_resolution: 8, circle_segments: 64 },
        shapes: [{ id: 's1', name: 'metal1', kind: 'polygon', layer: 'metal', points: [['p1', 0, 0], ['p2', 60, 0], ['p3', 60, 30], ['p4', 0, 30]].map(([id, x, y]) => ({ id, x: String(x), y: String(y), fillet: '0', chamfer: '0' })) }],
        pins: [{ name: 'o1', x: '60', y: '15', angle: '0', width: '12' }] },
      warnings: ['Inherited 1 parameter of launcher: width.', 'Not inherited: taper (changes which corners the drawing has).',
        'Parts that are not simulated as metal (junctions, labels...) came in on the helper layer.'],
    })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /From library/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Start from a library component' })
    expect(within(dialog).getByRole('combobox', { name: 'Library' })).toHaveValue('metal') // the builder's tool
    expect(await within(dialog).findByRole('button', { name: 'TransmonPocket' })).toBeInTheDocument()
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Library' }), { target: { value: 'gdswell' } })
    await within(dialog).findByRole('button', { name: 'launcher' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Search the library' }), { target: { value: 'launch' } })
    expect(within(dialog).queryByRole('button', { name: 'straight' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: /Start from/ })).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'launcher' }))
    const params = within(dialog).getByRole('group', { name: 'Parameters of launcher' })
    expect(within(params).getByRole('textbox', { name: 'width' })).toHaveValue('10')
    fireEvent.change(within(params).getByRole('textbox', { name: 'width' }), { target: { value: '12' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start from launcher' }))
    await waitFor(() => expect(screen.getByLabelText('Component name')).toHaveValue('LauncherCustom'))
    expect(calls.find((c) => c.path === '/sketch/from-library').body).toEqual({ tool: 'gdswell', component: 'launcher', params: { width: 12 } })
    expect(screen.queryByRole('dialog', { name: 'Start from a library component' })).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Code for' })).toHaveValue('gdswell')
    expect(screen.getByText(/came in on the helper layer/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Save( \*)?$/ })).toHaveTextContent('*') // not saved yet
    // the Parameters tab opens with what came of the library component's parameters, and keeps it
    const note = screen.getByRole('note', { name: 'Parameters from the library' })
    expect(note).toHaveTextContent('From gdswell launcher')
    expect(note).toHaveTextContent('Inherited 1 parameter of launcher: width.')
    expect(note).toHaveTextContent('Not inherited: taper')
    expect(note).not.toHaveTextContent('helper layer')
    expect(JSON.parse(localStorage.getItem('qudes.builder.draft.v1')).origin).toMatchObject({ tool: 'gdswell', component: 'launcher' })
    fireEvent.click(screen.getByRole('tab', { name: 'Pins' }))
    expect(screen.getByDisplayValue('o1')).toBeInTheDocument()
  })

  it('a component started from the library without its parameters says how to have them', () => {
    localStorage.setItem('qudes.builder.draft.v1', JSON.stringify({ definition: { name: 'TransmonCrossCustom', description: 'Started from Qiskit Metal TransmonCross.', params: [], shapes: [], pins: [], constraints: [] } }))
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(screen.getByText(/start from it again \(From library\) to have them/)).toBeInTheDocument()
    expect(screen.queryByRole('note', { name: 'Parameters from the library' })).toBeNull()
  })

  it('a library component that cannot be built says why and keeps the dialog open', async () => {
    overrides['/layout/library/metal'] = () => json({ components: [{ name: 'Broken', category: 'Other', doc: '', params: [] }] })
    overrides['/sketch/from-library'] = () => json({ detail: 'Broken could not be built: boom' }, 400)
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /From library/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Start from a library component' })
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Broken' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start from Broken' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Broken could not be built: boom')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Start from a library component' })).toBeNull()
  })

  it('New asks first when there are unsaved changes', () => {
    renderPage()
    draw()
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: /New/ }))
    expect(screen.getByRole('region', { name: 'Shape shape1' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /New/ }))
    expect(screen.queryByRole('region', { name: /Shape shape1/ })).toBeNull()
    expect(screen.getByLabelText('Component name')).toHaveValue('MyComponent')
  })

  it('unsaved changes are still unsaved after leaving the page and coming back: New still asks', () => {
    const first = renderPage()
    draw()
    first.unmount()
    renderPage()
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: /New/ }))
    expect(window.confirm).toHaveBeenLastCalledWith('Start a new component? Changes since the last save are lost.')
    expect(screen.getByRole('button', { name: /Shape shape1|shape1/ })).toBeInTheDocument()
  })

  it('the draft survives leaving the page', () => {
    const first = renderPage()
    draw()
    first.unmount()
    renderPage()
    fireEvent.mouseDown(svg(), at(0, 0))
    fireEvent.mouseUp(window, at(0, 0))
    expect(screen.getByRole('region', { name: 'Shape shape1' })).toBeInTheDocument()
  })

  it('the Code tab shows the class the backend generates for the saved state of the sketch', async () => {
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
    await waitFor(() => expect(screen.getByLabelText('Qiskit Metal class')).toHaveTextContent('class X: pass'))
    expect(calls.filter((c) => c.path === '/sketch/codegen').at(-1).body.definition.shapes).toHaveLength(1)
    // highlighted: the keyword and the class name are marked
    const code = screen.getByLabelText('Qiskit Metal class')
    expect(code.querySelector('.tok-keyword')).toHaveTextContent('class')
    expect(code.querySelector('.tok-class')).toHaveTextContent('X')
    expect(code.querySelector('.tok-comment')).toHaveTextContent('# GENERATED')
  })

  it('the Code tab shows the JSON too; Edit makes it editable and Apply puts it in the drawing (undoable)', async () => {
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }))
    const view = screen.getByLabelText('MyComponent.sketch.json')
    expect(view).toHaveTextContent('"name": "MyComponent"')
    expect(view.tagName).toBe('PRE') // read-only until Edit
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const box = screen.getByLabelText('Edit MyComponent.sketch.json')
    const original = box.value
    fireEvent.change(box, { target: { value: '{ nope' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Not valid JSON')
    fireEvent.change(box, { target: { value: original.replace('"name": "MyComponent"', '"name": "Edited"') } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(screen.getByLabelText('Component name')).toHaveValue('Edited')
    expect(screen.getByLabelText('Edited.sketch.json').tagName).toBe('PRE') // read-only again
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByLabelText('Component name')).toHaveValue('MyComponent')
  })

  it('the saved Python can be edited after Edit: saved as yours, and the generated code can come back', async () => {
    let file = { source: '# GENERATED by the QuDeS Component Builder (MyComponent.sketch.json).\nclass MyComponent: pass\n', path: 'D:/c/my_component.py', exists: true, edited: false }
    overrides['/sketch/MyComponent/code?target=metal'] = () => json(file)
    overrides['/sketch/MyComponent/code'] = (body) => {
      file = body.source === null ? { ...file, edited: false } : { ...file, source: `# Started from the QuDeS Component Builder\n${body.source}`, edited: true }
      return json(file)
    }
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled() // not saved yet: there is no file to edit
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    await screen.findByText(/it is in the Design tab/)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const box = await screen.findByLabelText('Edit Qiskit Metal class')
    fireEvent.change(box, { target: { value: 'class MyComponent:\n    size = 3\n' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save code' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.body.source === 'class MyComponent:\n    size = 3\n')).toBe(true))
    expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/The file then counts as yours/))
    expect(await screen.findByRole('note')).toHaveTextContent('edited by hand')
    await waitFor(() => expect(screen.getByLabelText('Qiskit Metal class')).toHaveTextContent('size = 3'))
    fireEvent.click(screen.getByRole('button', { name: 'Go back to the generated code' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.body.source === null)).toBe(true))
  })

  it('an edit in the Code tab is still there after a visit to another tab', async () => {
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Code shown' })).getByRole('tab', { name: 'JSON' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const box = await screen.findByLabelText(/^Edit .*sketch.json/)
    fireEvent.change(box, { target: { value: '{"name": "Half typed"' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
    expect(await screen.findByLabelText(/^Edit .*sketch.json/)).toHaveValue('{"name": "Half typed"')
  })

  it('code being typed in the Code tab survives Save as under a new name; opening another component drops it', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Old' }))
    await waitFor(() => expect(screen.getByLabelText('Component name')).toHaveValue('Old'))
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Code shown' })).getByRole('tab', { name: 'JSON' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(await screen.findByLabelText(/^Edit .*sketch.json/), { target: { value: '{"name": "Half typed"' } })
    window.prompt.mockReturnValue('OldVariant')
    fireEvent.click(screen.getByRole('button', { name: 'Save as…' }))
    await screen.findByText(/it is in the Design tab/)
    expect(await screen.findByLabelText(/^Edit .*sketch.json/)).toHaveValue('{"name": "Half typed"')
    fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0]) // the toolbar's (the saved notice has one too)
    fireEvent.click(await screen.findByRole('button', { name: 'Old' }))
    await waitFor(() => expect(screen.getByLabelText('Component name')).toHaveValue('Old'))
    expect(screen.queryByLabelText(/^Edit .*sketch.json/)).toBeNull()
  })

  it('shows why the code cannot be generated', async () => {
    overrides['/sketch/codegen'] = () => json({ detail: 'point p1: Unknown name "ghost"' }, 400)
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
    expect(await screen.findByText('point p1: Unknown name "ghost"')).toBeInTheDocument()
  })

  it('Escape returns to the Select tool and clears the selection', () => {
    renderPage()
    draw()
    tool('Pin')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('button', { name: /^Select/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('region', { name: /Shape shape1/ })).toBeNull()
  })

  it('shortcuts are ignored while typing in a field', () => {
    renderPage()
    draw()
    const name = screen.getByLabelText('Component name')
    name.focus()
    fireEvent.keyDown(name, { key: 'Delete' })
    expect(screen.getByRole('region', { name: 'Shape shape1' })).toBeInTheDocument()
  })

  it('Fit and the wheel change the view', () => {
    renderPage()
    const before = wrap().dataset.cam
    fireEvent.wheel(wrap(), { deltaY: -300, clientX: 300, clientY: 200 })
    expect(wrap().dataset.cam).not.toBe(before)
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Fit' })))
    expect(wrap().dataset.cam).toBe(before)
  })

  // --- measuring ---

  const labels = () => [...document.querySelectorAll('.bc-measure text')].map((t) => t.textContent)

  it('the Measure tool reads the distance between two corners, in micrometers', () => {
    renderPage()
    draw()
    tool('Measure')
    click([-40, -20])
    click([40, -20])
    expect(labels()).toEqual(['80 µm   Δx 80 µm   Δy 0 µm   ∠0°'])
  })

  it('a diagonal gives its length, both parts and the angle', () => {
    renderPage()
    draw()
    tool('Measure')
    click([-40, -20])
    click([40, 20])
    expect(labels()).toEqual(['89.4 µm   Δx 80 µm   Δy 40 µm   ∠26.57°'])
  })

  it('corners are snapped to, even when the click is a little off', () => {
    renderPage()
    draw()
    tool('Measure')
    click([-39, -19])
    click([41, 21])
    expect(labels()).toEqual(['89.4 µm   Δx 80 µm   Δy 40 µm   ∠26.57°'])
  })

  it('points on empty canvas are measured where they are, not on the grid', () => {
    renderPage()
    draw()
    tool('Measure')
    click([-100, 60])
    click([-60, 90])
    expect(labels()).toEqual(['50 µm   Δx 40 µm   Δy 30 µm   ∠36.87°'])
  })

  it('pins and circle centers can be measured to', () => {
    renderPage()
    tool('Circle')
    drag([0, 0], [25, 0])
    tool('Pin')
    click([60, 40])
    tool('Measure')
    click([0.5, 0.5]) // the center of the circle
    const pin = document.querySelector('[data-pin="pin1"] circle')
    fireEvent.mouseDown(svg(), { clientX: Number(pin.getAttribute('cx')), clientY: Number(pin.getAttribute('cy')), button: 0 })
    fireEvent.mouseUp(window, { clientX: Number(pin.getAttribute('cx')), clientY: Number(pin.getAttribute('cy')), button: 0 })
    expect(labels()).toEqual(['72.1 µm   Δx 60 µm   Δy 40 µm   ∠33.69°'])
  })

  it('Shift locks the line to the nearer axis', () => {
    renderPage()
    draw()
    tool('Measure')
    click([-40, -20])
    click([30, -15], { shiftKey: true })
    expect(labels()).toEqual(['70 µm   Δx 70 µm   Δy 0 µm   ∠0°'])
  })

  it('shows the line to the cursor while the second point is pending', () => {
    renderPage()
    draw()
    tool('Measure')
    click([-40, -20])
    fireEvent.mouseMove(svg(), at(0, -20))
    expect(document.querySelector('[data-measure="live"]')).toBeInTheDocument()
    expect(labels()).toEqual(['40 µm   Δx 40 µm   Δy 0 µm   ∠0°'])
  })

  it('measuring does not change the sketch or its history', () => {
    renderPage()
    draw()
    const before = shapePoints()
    tool('Measure')
    click([-40, -20])
    click([40, 20])
    expect(shapePoints()).toEqual(before)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.queryByRole('region', { name: /Shape shape1/ })).toBeNull() // the only step was the drawing
  })

  it('Clear removes the measurements and the tool keeps working', () => {
    renderPage()
    draw()
    tool('Measure')
    click([-40, -20])
    click([40, -20])
    fireEvent.click(screen.getByRole('button', { name: 'Clear measurements' }))
    expect(labels()).toEqual([])
    click([-40, 20])
    click([40, 20])
    expect(labels()).toHaveLength(1)
  })

  it('leaving the tool, or pressing Escape, forgets the measurements', () => {
    renderPage()
    draw()
    tool('Measure')
    click([-40, -20])
    click([40, -20])
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(labels()).toEqual([])
    tool('Measure')
    click([-40, -20])
    click([40, -20])
    tool('Select')
    tool('Measure')
    expect(labels()).toEqual([])
  })

  it('a measurement between two sides is made a parameter, a different one for each side', () => {
    renderPage()
    draw() // the island: -40..40 x -20..20
    draw(-50, -35, 60, 25) // the etch around it
    tool('Measure')
    click([-40, 0]) // the island's left side
    fireEvent.mouseMove(svg(), at(-50, 5))
    expect(document.querySelector('[data-hover-side="s2:3"]')).toBeInTheDocument()
    click([-50, 5]) // the etch's: the measurement is square to them
    expect(labels()).toEqual(['10 µm   Δx -10 µm   Δy 0 µm   ∠180°'])
    const panel = screen.getByRole('group', { name: 'Measured distance' })
    expect(within(panel).getByText('Gap (x): shape1 side p4–p1 → shape2 side p8–p5')).toBeInTheDocument()
    window.prompt.mockReturnValue('gap_left')
    fireEvent.change(within(panel).getByRole('combobox'), { target: { value: '\u0000new' } })
    expect(window.prompt).toHaveBeenLastCalledWith('Name of the parameter for Gap (x): shape1 side p4–p1 → shape2 side p8–p5', 'gap')
    expect(within(panel).getByRole('combobox')).toHaveValue('gap_left')
    // the top: its own parameter
    click([0, 20])
    click([0, 25])
    window.prompt.mockReturnValue('gap_top')
    fireEvent.change(within(screen.getByRole('group', { name: 'Measured distance' })).getByLabelText(/Parameter for Gap \(y\)/), { target: { value: '\u0000new' } })
    expect(screen.getByText('gap_left = 10')).toBeInTheDocument()
    expect(screen.getByText('gap_top = 5')).toBeInTheDocument()
    // the etch follows the parameters
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    fireEvent.change(field('Value of gap_left'), { target: { value: '3' } })
    fireEvent.blur(field('Value of gap_left'))
    expect(screen.getByText('gap_left = 3')).toBeInTheDocument()
    expect(screen.getByText('gap_top = 5')).toBeInTheDocument()
  })

  it('several measurements are made one parameter together: the same gap all round', () => {
    renderPage()
    draw() // the island: -40..40 x -20..20
    draw(-50, -35, 60, 25) // the etch around it
    tool('Measure')
    for (const [a, b] of [[[-40, 0], [-50, 5]], [[40, 0], [60, 5]], [[0, -20], [5, -35]], [[0, 20], [5, 25]]]) {
      click(a)
      click(b)
    }
    const panel = screen.getByRole('group', { name: 'Measured distance' })
    expect(within(panel).getByText('All 4 measured distances')).toBeInTheDocument()
    window.prompt.mockReturnValue('cap_stub_gap')
    fireEvent.change(within(panel).getByLabelText('Parameter for All 4 measured distances'), { target: { value: '\u0000new' } })
    expect(within(panel).getByLabelText('Parameter for All 4 measured distances')).toHaveValue('cap_stub_gap')
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    fireEvent.change(field('Value of cap_stub_gap'), { target: { value: '12' } })
    fireEvent.blur(field('Value of cap_stub_gap'))
    // the etch is 12 out from the island on every side
    expect(worldOfVertex('p5')).toEqual([expect.closeTo(-52, 6), expect.closeTo(-32, 6)])
    expect(worldOfVertex('p7')).toEqual([expect.closeTo(52, 6), expect.closeTo(32, 6)])
  })

  it('the constraint labels can be shown for all shapes, only the selected ones, or none (L switches)', () => {
    renderPage()
    draw() // selected, with its H and V marks
    draw(100, 0, 140, 20)
    const marks = () => document.querySelectorAll('.bc-badge, .bc-dim').length
    expect(marks()).toBe(8)
    fireEvent.change(field('Constraint labels shown'), { target: { value: 'selected' } })
    expect(marks()).toBe(4) // the second rectangle, selected after drawing
    fireEvent.change(field('Constraint labels shown'), { target: { value: 'none' } })
    expect(marks()).toBe(0)
    expect(localStorage.getItem('qudes.builder.labels')).toBe('none')
    fireEvent.keyDown(window, { key: 'l' })
    expect(field('Constraint labels shown')).toHaveValue('all')
    expect(marks()).toBe(8)
    fireEvent.keyDown(window, { key: 'L' })
    expect(field('Constraint labels shown')).toHaveValue('selected')
    localStorage.removeItem('qudes.builder.labels')
  })

  it('a measurement that cannot be a parameter says why', () => {
    renderPage()
    draw()
    tool('Measure')
    click([0, -20]) // the bottom side
    click([40, 0]) // the right side
    expect(screen.getByRole('group', { name: 'Measured distance' })).toHaveTextContent('not parallel')
    click([100, 100])
    click([120, 100])
    expect(screen.getByRole('group', { name: 'Measured distance' })).toHaveTextContent('measure from a corner or a side')
    fireEvent.click(screen.getByRole('button', { name: 'Close the measured distance' }))
    expect(screen.queryByRole('group', { name: 'Measured distance' })).toBeNull()
  })

  it('two selected shapes offer the gap on each side between them', () => {
    window.prompt.mockReturnValue('gap')
    renderPage()
    draw()
    draw(-50, -35, 60, 25)
    tool('Select')
    click([-30, 0], { shiftKey: true }) // the island, with the etch still selected
    const gaps = screen.getByRole('group', { name: 'Gaps between them' })
    expect([...gaps.querySelectorAll('.bp-size-label')].map((x) => x.textContent)).toEqual(['Gap on every side', 'Gap on the left', 'Gap on the right', 'Gap at the bottom', 'Gap at the top'])
    expect(within(gaps).getByRole('combobox', { name: 'Parameter for Gap on every side' })).toHaveTextContent('different for each')
    fireEvent.change(within(gaps).getByRole('combobox', { name: 'Parameter for Gap on every side' }), { target: { value: '\u0000new' } })
    expect(screen.getAllByText(/^gap = \d+/)).toHaveLength(4)
    // all four sides now 10 um from the island
    expect(screen.getAllByText('gap = 10')).toHaveLength(4)
  })

  it('one parameter each for the gaps keeps the one a side has already', () => {
    window.prompt.mockReturnValue('etch_left')
    renderPage()
    draw()
    draw(-50, -35, 60, 25)
    tool('Select')
    click([-30, 0], { shiftKey: true })
    const gaps = () => screen.getByRole('group', { name: 'Gaps between them' })
    fireEvent.change(within(gaps()).getByRole('combobox', { name: 'Parameter for Gap on the left' }), { target: { value: '\u0000new' } })
    fireEvent.change(within(gaps()).getByRole('combobox', { name: 'Parameter for Gap on every side' }), { target: { value: '\u0000each' } })
    expect([...gaps().querySelectorAll('select')].map((s) => s.value)).toEqual(['', 'etch_left', 'gap_right', 'gap_bottom', 'gap_top'])
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    expect(screen.queryByLabelText('Value of gap_left')).toBeNull()
  })

  it('a click with the Measure tool does not select or drag the shape', () => {
    renderPage()
    draw()
    tool('Measure')
    fireEvent.mouseDown(svg(), at(0, 0))
    fireEvent.mouseMove(window, at(30, 30))
    fireEvent.mouseUp(window, at(30, 30))
    expect(shapePoints()[0]).toEqual([-40, -20])
  })

  it('booleans: an island cut out of the etch around it, its shapes still there to edit', async () => {
    renderPage()
    draw() // the island
    draw(-50, -35, 60, 25) // the etch around it, selected
    tool('Select')
    click([-30, 0], { shiftKey: true }) // the island too
    const combine = screen.getByRole('group', { name: 'Combine' })
    expect(within(combine).getByRole('combobox', { name: 'Shape A' })).toHaveDisplayValue('shape2') // the bigger one is kept
    expect(combine).toHaveTextContent('B: shape1')
    fireEvent.click(within(combine).getByRole('button', { name: 'A − B' }))
    // the boolean is selected: its operation and its shapes
    const group = screen.getByRole('group', { name: 'Boolean' })
    expect(within(group).getByRole('combobox', { name: 'Boolean operation' })).toHaveValue('subtract')
    expect(within(group).getByRole('combobox', { name: 'shape2 side' })).toHaveValue('a')
    expect(within(group).getByRole('combobox', { name: 'shape1 side' })).toHaveValue('b')
    // drawn: the etch under a mask that hides the island; the two shapes as outlines over it
    const b = document.querySelector('.bc-boolean')
    expect(b).toHaveAttribute('data-op', 'subtract')
    expect(b.querySelectorAll('mask .bc-mask-cut path')).toHaveLength(1)
    expect(document.querySelectorAll('.bc-operand')).toHaveLength(2)
    fireEvent.click(within(group).getByRole('button', { name: 'Swap A and B' }))
    expect(within(group).getByRole('combobox', { name: 'shape1 side' })).toHaveValue('a')
    fireEvent.change(within(group).getByRole('combobox', { name: 'Boolean operation' }), { target: { value: 'intersect' } })
    expect(document.querySelector('.bc-boolean')).toHaveAttribute('data-op', 'intersect')
    // a shape of it says so, and can be taken out
    fireEvent.click(within(group).getByRole('button', { name: 'shape1' }))
    expect(screen.getByText(/of the boolean/)).toHaveTextContent('A of the boolean cut1')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    await screen.findByText(/it is in the Design tab/)
    const saved = calls.find((c) => c.path === '/sketch/save').body.definition.shapes.find((s) => s.kind === 'boolean')
    expect(saved).toMatchObject({ name: 'cut1', op: 'subtract', a: ['s1'], b: ['s2'] })
  })

  it('shift on a selected corner or shape takes it out of the selection', () => {
    renderPage()
    draw()
    const pick = (pid, shiftKey = true) => {
      const at = { ...vertexAt(pid), shiftKey }
      fireEvent.mouseDown(svg(), at)
      fireEvent.mouseUp(window, at)
    }
    pick('p1', false)
    pick('p3')
    const selected = () => [...document.querySelectorAll('.bc-handle.selected')].map((h) => h.dataset.vertex)
    expect(selected()).toEqual(['p1', 'p3'])
    pick('p3')
    expect(selected()).toEqual(['p1'])
    pick('p1') // the last corner of the shape: the shape goes too
    expect(selected()).toEqual([])
    expect(document.querySelector('.bc-shape.selected')).toBeNull()
    click([0, 0])
    expect(document.querySelector('.bc-shape.selected')).not.toBeNull()
    click([0, 0], { shiftKey: true })
    expect(document.querySelector('.bc-shape.selected')).toBeNull()
  })

  it('unite makes two rectangles one polygon, whose junction corners fillet like any other', async () => {
    renderPage()
    draw() // a pad
    draw(-100, -10, -40, 10) // a lead ending on its left side, selected
    tool('Select')
    click([0, 0], { shiftKey: true })
    fireEvent.click(within(screen.getByRole('group', { name: 'Combine' })).getByRole('button', { name: 'Unite' }))
    // one shape now, its outline the two together
    expect(screen.getByRole('region', { name: 'Shape shape1' })).toBeInTheDocument()
    expect(document.querySelectorAll('.bc-shape[data-shape]')).toHaveLength(1)
    expect(document.querySelector('.bc-boolean')).toBeNull()
    // the lead's corners on the pad's side are corners of it: where the two meet
    fireEvent.mouseDown(svg(), vertexAt('p6'))
    fireEvent.mouseUp(window, vertexAt('p6'))
    fireEvent.mouseDown(svg(), { ...vertexAt('p7'), shiftKey: true })
    fireEvent.mouseUp(window, { ...vertexAt('p7'), shiftKey: true })
    fireEvent.change(field('Corner size'), { target: { value: '5' } })
    fireEvent.blur(field('Corner size'))
    fireEvent.click(screen.getByRole('button', { name: 'Fillet selected' }))
    expect([field('p6 fillet').value, field('p7 fillet').value]).toEqual(['5', '5'])
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    await screen.findByText(/it is in the Design tab/)
    const shapes = calls.find((c) => c.path === '/sketch/save').body.definition.shapes
    expect(shapes.map((x) => x.kind)).toEqual(['polygon'])
    expect(shapes[0].points).toHaveLength(8)
  })

  it('unite keeps a circle and a rectangle as shapes, united, and their junction is rounded from a corner of one', async () => {
    renderPage()
    draw() // a pad
    tool('Circle')
    drag([60, 0], [80, 0]) // a disc overlapping its right side
    tool('Select')
    click([0, 0], { shiftKey: true })
    fireEvent.click(within(screen.getByRole('group', { name: 'Combine' })).getByRole('button', { name: 'Unite' }))
    expect(screen.getByText(/Kept as separate shapes, united: circle1 is a circle/)).toBeInTheDocument()
    expect(document.querySelector('.bc-boolean')).toHaveAttribute('data-op', 'union')
    // the pad's corners show with the union selected; a corner of it rounds the result there
    fireEvent.mouseDown(svg(), vertexAt('p1'))
    fireEvent.mouseUp(window, vertexAt('p1'))
    const group = screen.getByRole('group', { name: 'Corners of the combined shape' })
    fireEvent.click(within(group).getByRole('button', { name: 'Round union1 here' }))
    fireEvent.click(screen.getByRole('button', { name: /^Save( \*)?$/ }))
    await screen.findByText(/it is in the Design tab/)
    const saved = calls.find((c) => c.path === '/sketch/save').body.definition.shapes.find((x) => x.kind === 'boolean')
    expect(saved).toMatchObject({ op: 'union', rounds: [{ at: 'p1', r: '10' }] })
  })

  // --- Smart dimension ---
  const draft = () => JSON.parse(localStorage.getItem('qudes.builder.draft.v1')).definition
  const smartDimLabels = () => [...document.querySelectorAll('[data-smart-dim]')].map((g) => g.textContent).filter(Boolean)

  it('Smart dim: pointing at a side previews its length; picked, its value is typed and held by a constraint', () => {
    renderPage()
    draw()
    tool('Smart dim')
    fireEvent.mouseMove(svg(), at(0, -20))
    expect(smartDimLabels()).toEqual(['length 80 µm'])
    click([0, -20])
    fireEvent.click(screen.getByTitle(/^Length: click to type a new value/))
    fireEvent.change(screen.getByLabelText('New length'), { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: 'Constrain' }))
    expect(screen.getByTitle(/^Length: click/)).toHaveTextContent('100 µm')
    const d = draft()
    expect(d.constraints.find((c) => c.type === 'distance')).toMatchObject({ axis: 'x', value: '100' })
  })

  it('Smart dim: two corners offer distance, dx and dy; Move once moves the corner and adds no constraint; Esc cancels', () => {
    renderPage()
    draw()
    tool('Polygon')
    for (const p of [[60, 0], [100, 0], [80, 30]]) click(p)
    fireEvent.keyDown(window, { key: 'Enter' })
    tool('Smart dim')
    click([40, 20])
    click([80, 30])
    const group = screen.getByRole('group', { name: 'Smart dimension' })
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual([`${Math.round(Math.hypot(40, 10) * 1000) / 1000} µm`, 'distance', 'dx', 'dy'])
    fireEvent.click(within(group).getByRole('button', { name: 'dy' }))
    fireEvent.click(within(group).getByTitle(/click to type a new value/))
    const before = draft().constraints.length
    fireEvent.change(screen.getByLabelText('New vertical (dy)'), { target: { value: '25' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move once' }))
    const tip = draft().shapes[1].points[2]
    expect([Number(tip.x), Number(tip.y)]).toEqual([80, 45])
    expect(draft().constraints.length).toBe(before)
    // Esc: first the picks go, then the tool
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('group', { name: 'Smart dimension' })).toBeNull()
    expect(screen.getByRole('button', { name: /^Smart dim/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('button', { name: /^Select/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('Smart dim: like Smart measure, you choose what moves - here the whole other shape', () => {
    renderPage()
    draw()
    draw(60, -20, 100, 20)
    tool('Smart dim')
    click([40, 0]) // the first rectangle's right side
    click([60, 0]) // the second's left side
    fireEvent.click(screen.getByTitle(/^Distance between the sides: click/))
    const choices = within(screen.getByRole('group', { name: 'What moves or changes' }))
    expect(choices.getAllByRole('radio').map((r) => r.parentElement.textContent)).toEqual([
      'side p8–p5', 'side p2–p3', 'the whole shape shape2', 'the whole shape shape1',
    ])
    expect(choices.getByLabelText('side p8–p5')).toBeChecked() // the second pick first
    fireEvent.click(choices.getByLabelText('the whole shape shape2'))
    fireEvent.change(screen.getByLabelText('New distance between the sides'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move once' }))
    const at = evaluate(draft()).points
    expect(['p5', 'p6', 'p7', 'p8'].map((p) => at[p])).toEqual([[90, -20], [130, -20], [130, 20], [90, 20]]) // moved whole, 40 wide still
  })

  it('Smart dim: a measurement that cannot be a constraint says why and offers only Move once', () => {
    renderPage()
    draw()
    tool('Smart dim')
    click([40, 20]) // a corner alone: its position from the origin
    fireEvent.click(screen.getByTitle(/^x from the origin: click/))
    expect(screen.getByRole('button', { name: 'Constrain' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Constrain' })).toHaveAttribute('title', expect.stringMatching(/own coordinate/))
    fireEvent.keyDown(window, { key: 'Escape' }) // stops editing, keeps the pick
    expect(screen.getByTitle(/^x from the origin: click/)).toHaveTextContent('40 µm')
  })
})
