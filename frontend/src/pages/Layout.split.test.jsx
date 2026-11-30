import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout.jsx'
import designState from '../state/designState.js'

// Split body on the Design tab (pages/Layout.jsx with components/LayoutCanvas.jsx): the line drawn with the Split body tool
// goes to POST /api/layout/split_body with the design and the chip shown; the design that comes back replaces the one shown
// (Undo takes it back) and the page says what was split. When the backend splits nothing, or fails, its message is shown on
// the canvas and the design stays as it was. The backend is faked at fetch level, as in Layout.more.test.jsx.

const TOOLS = {
  gdsfactory: { label: 'gdsfactory', available: true, version: 'gdsfactory 9', note: null },
  gdswell: { label: 'gdswell', available: true, version: 'gdswell 1', note: null },
  metal: { label: 'Qiskit Metal', available: true, version: 'qiskit-metal 0.8', note: null },
  devicelayout: { label: 'DeviceLayout.jl', available: false, version: null, note: 'Julia not found.' },
}
const LIBRARY = {
  components: [
    { name: 'straight', category: 'Waveguides', doc: '', params: [{ name: 'length', type: 'number', default: 10 }] },
    { name: 'imported_polygons', category: 'Imported', doc: '', params: [{ name: 'shapes', type: 'string', default: '{}' }] },
  ],
  route_params: [],
}
const SHAPES = JSON.stringify({ shapes: [{ role: '1/0', polygons: [[[[0, 0], [1000, 0], [1000, 1000], [0, 1000]]]] }] })
const body = (id, shapes = SHAPES) => ({ id, component: 'imported_polygons', params: { shapes }, x: 0, y: 0, rotation: 0, mirror: false })
const DOC = { tool: 'gdsfactory', name: 'chip_a', chip: { size_x: 5, size_y: 5 }, instances: [body('body')], connections: [] }

function builtResult(d) {
  const instances = {}
  d.instances.forEach((i) => { instances[i.id] = { x: i.x, y: i.y, rotation: 0, mirror: false, placed_by: null, ports: [] } })
  return {
    ok: true,
    design: { bounds: [-1, -1, 2, 2], chips: [{ name: 'main', bounds: [-2.5, -2.5, 2.5, 2.5] }], ground: [],
      shapes: d.instances.map((i) => ({ id: 0, component: i.id, element: '1/0', subtract: false, helper: false, polygons: [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]] })),
      components: d.instances.map((i) => ({ name: i.id })) },
    instances,
    errors: {},
    connections: [],
    script: '',
  }
}

const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
let calls
let splitAnswer

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('qudes.layout.grid.v1', JSON.stringify({ show: false, snap: false, spacing: 0.01, unit: 'um' }))
  localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(DOC))
  designState.result = null
  calls = []
  splitAnswer = null
  globalThis.fetch = vi.fn(async (url, opts) => {
    const path = String(url).replace(/^\/api/, '')
    const b = opts?.body ? JSON.parse(opts.body) : null
    calls.push({ path, body: b })
    if (path.startsWith('/layout/tools')) return json(TOOLS)
    if (path.startsWith('/layout/library/')) return json({ ...LIBRARY, tool: path.split('/').pop() })
    if (path === '/layout/build') return json(builtResult(b.doc))
    if (path === '/layout/split_body') return splitAnswer(b)
    if (path === '/layout/sensitivity') return json({ instance: b.instance, seconds: 0, partial: false, note: null, params: [] })
    if (path === '/drc/check/design') return json({ markers: [], rules: [], counts: { error: 0, warning: 0 }, truncated: false, layers: [], elapsed_s: 0 })
    return json({ detail: `unexpected ${path}` }, 404)
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/design']}>
      <Routes>
        <Route path="/design" element={<Layout />} />
      </Routes>
    </MemoryRouter>,
  )
}
const stored = () => JSON.parse(localStorage.getItem('qudes.layout.doc.v1'))
async function ready() {
  renderPage()
  await screen.findByRole('button', { name: /^\s*straight$/ }, { timeout: 5000 })
  await waitFor(() => expect(document.querySelector('.layout-canvas [data-component="body"]')).not.toBeNull(), { timeout: 5000 })
}
function at(x, y) {
  const wrap = document.querySelector('.layout-canvas')
  const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
  const [w, h] = wrap.dataset.size.split(',').map(Number)
  return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
}
function click(x, y) {
  const svg = screen.getByRole('img', { name: 'Layout preview' })
  fireEvent.mouseDown(svg, at(x, y))
  fireEvent.mouseUp(window, at(x, y))
}
async function drawLine() {
  fireEvent.click(screen.getByRole('button', { name: 'Split body' }))
  click(0.5, -0.5)
  click(0.5, 1.5)
  await act(async () => { fireEvent.keyDown(window, { key: 'Enter' }) })
}

describe('splitting an imported body', () => {
  it('sends the line, shows the split design, says so, and Undo takes it back', async () => {
    const half = (x0) => JSON.stringify({ shapes: [{ role: '1/0', polygons: [[[[x0, 0], [x0 + 500, 0], [x0 + 500, 1000], [x0, 1000]]]] }] })
    splitAnswer = (b) => json({ doc: { ...b.doc, instances: [body('body', half(0)), body('body_2', half(500))] }, split: ['body'], new: ['body_2'],
      message: 'Split body into 2 components (body, body_2).' })
    await ready()
    await drawLine()
    const sent = calls.find((c) => c.path === '/layout/split_body').body
    expect(sent.doc.instances.map((i) => i.id)).toEqual(['body'])
    expect(sent.chip).toBeNull()
    expect(sent.points).toHaveLength(2)
    expect(sent.points[0][0]).toBeCloseTo(0.5, 6)
    expect(sent.points[0][1]).toBeCloseTo(-0.5, 6)
    expect(sent.points[1][1]).toBeCloseTo(1.5, 6)
    await waitFor(() => expect(stored().instances.map((i) => i.id)).toEqual(['body', 'body_2']))
    expect(await screen.findByText('Split body into 2 components (body, body_2).')).toBeInTheDocument()
    await waitFor(() => expect(document.querySelector('.layout-canvas [data-component="body_2"]')).not.toBeNull(), { timeout: 5000 })
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stored().instances.map((i) => i.id)).toEqual(['body']))
    expect(JSON.parse(stored().instances[0].params.shapes)).toEqual(JSON.parse(SHAPES))
  })

  it('a line that splits nothing leaves the design as it was and shows why', async () => {
    splitAnswer = (b) => json({ doc: b.doc, split: [], new: [], message: 'The line does not separate any imported body. Nothing was changed.' })
    await ready()
    await drawLine()
    expect(await screen.findByText('The line does not separate any imported body. Nothing was changed.')).toBeInTheDocument()
    expect(stored().instances.map((i) => i.id)).toEqual(['body'])
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  it('a refused request is shown with its reason', async () => {
    splitAnswer = () => json({ detail: 'Draw a line of at least two points across the body' }, 400)
    await ready()
    await drawLine()
    expect(await screen.findByText(/Draw a line of at least two points/)).toBeInTheDocument()
    expect(stored().instances.map((i) => i.id)).toEqual(['body'])
  })
})
