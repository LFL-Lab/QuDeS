import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout.jsx'
import designState from '../state/designState.js'
import { setFoundries } from '../utils/foundry.js'

// The right column's tabs: Components, Connections, Ground & checks, Chip (stack).
const showTab = (label) => fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${label}`) }))

// The File menu of the top bar holds New, Open, Close, Delete, Save as and the imports: open it (when it is not open yet)
// and return the item.
function fileItem(name) {
  const file = screen.getByRole('button', { name: 'File' })
  if (file.getAttribute('aria-expanded') !== 'true') fireEvent.click(file)
  return screen.getByRole('menuitem', { name })
}

// Design tab: pick a tool, add components from its library, join pins (canvas clicks or the form),
// watch the built layout, and send it to Simulate. The backend is faked at fetch level.
//
// Rules pinned here: unavailable tools are marked and explain why; the document is built shortly
// after it stops changing; a snap connection makes the second component read-only (positioned by
// the connection); a route connection shows route parameters; Shift-click on the second pin makes
// a snap; saving writes the script and Send to Simulate loads it through /design/load.

const TOOLS = {
  gdsfactory: { label: 'gdsfactory', available: true, version: 'gdsfactory 9 / qpdk 0.4', note: null },
  gdswell: { label: 'gdswell', available: true, version: 'gdswell 1', note: null },
  metal: { label: 'Qiskit Metal', available: true, version: 'qiskit-metal 0.8', note: null },
  devicelayout: { label: 'DeviceLayout.jl', available: false, version: null, note: 'Julia not found. Install Julia 1.10.' },
}

const LIBRARY = {
  tool: 'gdsfactory',
  components: [
    { name: 'straight', category: 'Waveguides', doc: 'A straight CPW.', params: [{ name: 'length', type: 'number', default: 10 }, { name: 'npoints', type: 'integer', default: 2 }] },
    { name: 'launcher', category: 'Waveguides', doc: '', params: [] },
    { name: 'double_pad_transmon', category: 'Qubits', doc: 'Two pads and a junction.', params: [{ name: 'pad_size', type: 'pair', default: [250, 400] }] },
    { name: 'claw_cross', category: 'Custom', doc: 'A cross with claws.', params: [{ name: 'claw_sides', type: 'sides', default: 'east,north', choices: ['east', 'north', 'west', 'south'], blocked: ['far'] }] },
  ],
  route_params: [{ name: 'radius', type: 'number', default: null, unit: 'um', label: 'Bend radius (um)' }],
}

const shape = (component, subtract = false) => ({
  id: 0, component, element: '1/0', subtract, helper: false, polygons: [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]],
})

function builtResult(doc, extra = {}) {
  const instances = {}
  doc.instances.forEach((i, n) => {
    const snapped = doc.connections.some((c) => c.kind === 'snap' && c.b.instance === i.id)
    instances[i.id] = {
      x: snapped ? 9 : i.x, y: i.y, rotation: 0, mirror: false, placed_by: snapped ? 'c1' : null,
      ports: [{ name: 'o1', x: n, y: 0, angle: 180, width: 0.01 }, { name: 'o2', x: n + 1, y: 0, angle: 0, width: 0.01 }],
    }
  })
  return {
    ok: true,
    design: { bounds: [-1, -1, 5, 3], chips: [{ name: 'main', bounds: [-1, -1, 5, 3] }], ground: [], shapes: doc.instances.map((i) => shape(i.id)), components: doc.instances.map((i) => ({ name: i.id })) },
    instances,
    errors: {},
    connections: doc.connections.map((c) => ({ id: c.id, kind: c.kind, ok: true, error: null })),
    script: '# qudes: gdsfactory\n',
    ...extra,
  }
}

// What the backend measures for a placed component: `length` moves its right edge (1 um of length = 1 um of edge), `width`
// (a pair element) its top, and `count` changes the shape so it has no handle.
function sensitivityFor(body) {
  return {
    instance: body.instance,
    seconds: 0.1,
    partial: false,
    note: null,
    params: [
      { name: 'length', index: null, value: 10, unit: '', step: 0.5, reason: null, handles: [{ x: 1, y: 0.2, vx: 1e-3, vy: 0, kind: 'edge', points: 2, shape: 'body' }] },
      { name: 'pad_size', index: 1, value: 400, unit: '', step: 20, reason: null, handles: [{ x: 0.3, y: 0.5, vx: 0, vy: 0.5e-3, kind: 'edge', points: 2, shape: 'body' }] },
      { name: 'npoints', index: null, value: 2, unit: '', step: 1, reason: 'changes the shape of the component', handles: [] },
    ],
  }
}

const VIOLATION = { rule: 'MET.W.1', name: 'Metal width', severity: 'error', kind: 'width', message: 'Width 0.5 um is below 2 um', poly: [[0, 0], [1, 0], [1, 1]], edges: [[[0, 0], [1, 0]], [[0, 1], [1, 1]]], bbox: [0, 0, 1, 1] }

function Probe() {
  return <p>simulate page</p>
}

describe('Design page', () => {
  let calls
  let overrides

  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  beforeEach(() => {
    localStorage.clear()
    designState.result = null
    calls = []
    overrides = {}
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    globalThis.fetch = vi.fn(async (url, opts) => {
      const path = String(url).replace(/^\/api/, '')
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ path, body })
      if (overrides[path]) return overrides[path](body)
      if (path.startsWith('/layout/tools')) return json(TOOLS)
      if (path.startsWith('/layout/library/')) return json({ ...LIBRARY, tool: path.split('/').pop() })
      if (path === '/layout/build') return json(builtResult(body.doc))
      if (path === '/layout/sensitivity') return json(sensitivityFor(body))
      if (path === '/drc/check/design') return json(overrides.drcResult ?? { markers: [], rules: [], counts: { error: 0, warning: 0 }, truncated: false, layers: ['1/0'], elapsed_s: 0.01 })
      if (path === '/layout/pick-save') return json(overrides.pick ?? { path: 'C:/q/layouts/design.design.json', directory: 'C:/q/layouts', name: 'design' })
      if (path === '/layout/save') return json({ script_path: 'C:/q/layouts/design.py', document_path: 'C:/q/layouts/design.design.json' })
      if (path === '/layout/documents') return json({ directory: 'C:/q/layouts', documents: [{ name: 'old', path: 'C:/q/layouts/old.design.json', tool: 'metal', modified: 1 }] })
      if (path === '/layout/documents/open') {
        return json({ tool: 'metal', name: 'old', chip: { size_x: 4, size_y: 3 }, instances: [{ id: 'Q1', component: 'TransmonPocket', params: {}, x: 0, y: 0, rotation: 0, mirror: false }], connections: [] })
      }
      if (path === '/design/load') return json({ ok: true, script_path: body.path, design: { components: [] } })
      return json({ detail: `unexpected ${path}` }, 404)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/design']}>
        <Routes>
          <Route path="/design" element={<Layout />} />
          <Route path="/simulate" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )
  const buildCalls = () => calls.filter((c) => c.path === '/layout/build')
  const lastBuild = () => buildCalls().at(-1).body.doc
  const waitBuilt = (n = 1) => waitFor(() => expect(buildCalls().length).toBeGreaterThanOrEqual(n), { timeout: 3000 })

  async function addComponents(...names) {
    await screen.findByRole('button', { name: /straight/ }, { timeout: 5000 }) // tools, then library, then render: slow under a loaded machine
    for (const n of names) fireEvent.click(screen.getByRole('button', { name: new RegExp(`^\\s*${n}$`) }))
  }

  // jsdom has no layout: give the canvas the box its size says it has, so the pointer can be inside it
  const boxOn = () => {
    const wrap = document.querySelector('.layout-canvas')
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    wrap.getBoundingClientRect = () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 })
  }
  const worldPoint = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }

  it('a component taken from the library follows the pointer; a click puts it down', async () => {
    renderPage()
    await addComponents('straight')
    await screen.findByText('1 components, 1 shapes', {}, { timeout: 5000 })
    boxOn()
    fireEvent.mouseMove(window, worldPoint(1, 0.5))
    const el = document.querySelector('[data-component="S1"]')
    expect(el.getAttribute('transform')).toMatch(/^translate\(/)
    fireEvent.mouseDown(window, worldPoint(1, 0.5))
    await waitFor(() => expect(lastBuild().instances[0].x).toBeCloseTo(1, 3), { timeout: 3000 })
    expect(lastBuild().instances[0].y).toBeCloseTo(0.5, 3)
    fireEvent.mouseMove(window, worldPoint(-1, -1)) // put down, not carried
    expect(document.querySelector('[data-component="S1"]').getAttribute('transform')).toBeNull()
  })

  it('Escape while carrying a new component takes it away again', async () => {
    renderPage()
    await addComponents('straight')
    await screen.findByText('1 components, 1 shapes', {}, { timeout: 5000 })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('button', { name: /^S1/ })).toBeNull())
  })

  it('lists the components by class, A-Z and in natural order, each class folding away', async () => {
    const inst = (id, component) => ({ id, component, params: {}, x: 0, y: 0, rotation: 0, mirror: false })
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
      tool: 'gdsfactory', name: 'd', chip: { size_x: 8, size_y: 4 },
      instances: [inst('S10', 'straight'), inst('L1', 'launcher'), inst('S2', 'straight')],
      connections: [],
    }))
    renderPage()
    const list = await screen.findByRole('region', { name: 'Components in the design' }, { timeout: 5000 })
    const groups = [...list.querySelectorAll('details')]
    expect(groups.map((g) => g.querySelector('summary').textContent)).toEqual(['launcher 1', 'straight 2'])
    expect([...groups[1].querySelectorAll('strong')].map((s) => s.textContent)).toEqual(['S2', 'S10'])
    fireEvent.click(groups[1].querySelector('summary'))
    await waitFor(() => expect(groups[1].open).toBe(false))
    fireEvent.click(within(groups[0]).getByRole('button', { name: /^L1$/ })) // another class picked: the folded one stays folded
    expect(groups[1].open).toBe(false)
  })

  it('the right column has tabs: the components, the connections, the ground tools and checks, the chip; picking follows', async () => {
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
      tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 },
      instances: [{ id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
                  { id: 'S2', component: 'straight', params: {}, x: 3, y: 0, rotation: 0, mirror: false }],
      connections: [{ id: 'c1', kind: 'snap', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: {} }],
    }))
    renderPage()
    await waitBuilt()
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Components (2)', 'Connections (1)', 'Ground & checks', 'Chip'])
    expect(screen.getByRole('region', { name: 'Components in the design' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Connections' })).toBeNull()
    showTab('Connections')
    expect(screen.getByRole('region', { name: 'Connections' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Components in the design' })).toBeNull()
    expect(localStorage.getItem('qudes.layout.sideTab')).toBe('connections') // remembered
    fireEvent.mouseDown(document.querySelector('[data-component="S1"]'), { button: 0 }) // a component picked on the canvas
    fireEvent.mouseUp(window)
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Components/ })).toHaveAttribute('aria-selected', 'true'))
  })

  it('offers the four tools, marks the one that is not available and says why', async () => {
    renderPage()
    const group = screen.getByRole('radiogroup', { name: 'Layout tool' })
    expect(within(group).getAllByRole('radio').map((r) => r.textContent.trim())).toEqual(['gdsfactory', 'gdswell', 'Qiskit Metal', 'DeviceLayout.jl'])
    expect(within(group).getByRole('radio', { name: /gdsfactory/ })).toHaveAttribute('aria-checked', 'true')
    await waitFor(() => expect(within(group).getByRole('radio', { name: /DeviceLayout/ })).toHaveAttribute('title', expect.stringContaining('Julia not found')))
  })

  it('shows the selected tool\'s library grouped by category, and filters it', async () => {
    renderPage()
    await screen.findByRole('button', { name: /double_pad_transmon/ })
    expect(screen.getByText('Qubits')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search components' }), { target: { value: 'launch' } })
    expect(screen.queryByRole('button', { name: /double_pad_transmon/ })).toBeNull()
    expect(screen.getByRole('button', { name: /launcher/ })).toBeInTheDocument()
  })

  it('an internal component (the GDS import’s imported_polygons) is not offered in the library', async () => {
    overrides['/layout/library/gdsfactory'] = () => json({ ...LIBRARY, components: [...LIBRARY.components,
      { name: 'imported_polygons', category: 'Imported', doc: '', params: [], internal: true }] })
    renderPage()
    await screen.findByRole('button', { name: /double_pad_transmon/ })
    expect(screen.queryByRole('button', { name: /imported_polygons/ })).toBeNull()
    expect(screen.queryByText('Imported')).toBeNull() // nor its category
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search components' }), { target: { value: 'imported' } })
    expect(screen.queryByRole('button', { name: /imported_polygons/ })).toBeNull()
  })

  it('adds a component, selects it, and builds the document after a pause', async () => {
    renderPage()
    await addComponents('straight')
    expect(screen.getByRole('region', { name: 'Properties of S1' })).toBeInTheDocument()
    // open right under its row in the component list, not below the whole list
    const row = within(screen.getByRole('region', { name: 'Components in the design' })).getByRole('button', { name: /^S1/ }).closest('li')
    expect(row).toContainElement(screen.getByRole('region', { name: 'Properties of S1' }))
    expect(buildCalls()).toHaveLength(0) // not built straight away
    await waitBuilt()
    expect(lastBuild()).toMatchObject({ tool: 'gdsfactory', instances: [{ id: 'S1', component: 'straight', x: 0, y: 0 }] })
    expect(await screen.findByText('1 components, 1 shapes', {}, { timeout: 5000 })).toBeInTheDocument()
  })

  it('does not build an empty design', async () => {
    renderPage()
    await screen.findByRole('button', { name: /straight/ })
    await new Promise((r) => setTimeout(r, 500))
    expect(buildCalls()).toHaveLength(0)
  })

  it('edits a parameter: only a value different from the default is sent', async () => {
    renderPage()
    await addComponents('straight')
    const length = within(screen.getByRole('region', { name: 'Properties of S1' })).getByLabelText('length')
    expect(length).toHaveValue(10) // the library default
    fireEvent.change(length, { target: { value: '500' } })
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.instances[0].params).toEqual({ length: 500 }), { timeout: 3000 })
    fireEvent.change(length, { target: { value: '10' } })
    await waitFor(() => expect(buildCalls().at(-1).body.doc.instances[0].params).toEqual({}), { timeout: 3000 })
  })

  it('edits a pair parameter', async () => {
    renderPage()
    await addComponents('double_pad_transmon')
    fireEvent.change(screen.getByLabelText('pad_size 2'), { target: { value: '300' } })
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.instances[0].params).toEqual({ pad_size: [250, 300] }), { timeout: 3000 })
  })

  it('the sides of the attachment of a custom component are check boxes', async () => {
    renderPage()
    await addComponents('claw_cross')
    const sides = screen.getByRole('group', { name: 'claw_sides' })
    expect(within(sides).getAllByRole('checkbox').map((c) => [c.getAttribute('aria-label'), c.checked])).toEqual([
      ['claw_sides: east', true], ['claw_sides: north', true], ['claw_sides: west', false], ['claw_sides: south', false], ['claw_sides: far (not possible)', false]])
    expect(within(sides).getByRole('checkbox', { name: 'claw_sides: far (not possible)' })).toBeDisabled() // shown, grayed out
    fireEvent.click(within(sides).getByRole('checkbox', { name: 'claw_sides: south' }))
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.instances[0].params).toEqual({ claw_sides: 'east,north,south' }), { timeout: 3000 })
    fireEvent.click(within(sides).getByRole('checkbox', { name: 'claw_sides: east' }))
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.instances[0].params).toEqual({ claw_sides: 'north,south' }), { timeout: 3000 })
    // every one off: 'none' (an empty value would bring the default sides back)
    fireEvent.click(within(sides).getByRole('checkbox', { name: 'claw_sides: north' }))
    fireEvent.click(within(sides).getByRole('checkbox', { name: 'claw_sides: south' }))
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.instances[0].params).toEqual({ claw_sides: 'none' }), { timeout: 3000 })
    expect(within(sides).getAllByRole('checkbox').filter((c) => c.checked)).toEqual([])
  })

  it('the parameters of a component are a folded section; a long name wraps at its underscores and shows whole on hover', async () => {
    renderPage()
    await addComponents('claw_cross')
    const box = screen.getByRole('region', { name: /Properties of/ })
    const section = box.querySelector('details.lp-params')
    expect(section.open).toBe(false)
    expect(within(section).getByText('Parameters (1)')).toBeInTheDocument()
    fireEvent.click(within(section).getByText('Parameters (1)'))
    expect(section.open).toBe(true)
    const name = section.querySelector('.lp-name')
    expect(name).toHaveAttribute('title', 'claw_sides')
    expect(name.querySelectorAll('wbr')).toHaveLength(1) // claw_<wbr>sides
  })

  it('moves and rotates an instance from the properties', async () => {
    renderPage()
    await addComponents('straight')
    const panel = screen.getByRole('region', { name: 'Properties of S1' })
    fireEvent.change(within(panel).getByLabelText('x (mm)'), { target: { value: '1.5' } })
    fireEvent.change(within(panel).getByLabelText('Rotation (°)'), { target: { value: '90' } })
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.instances[0]).toMatchObject({ x: 1.5, rotation: 90 }), { timeout: 3000 })
  })

  it('renames an instance and keeps the document valid', async () => {
    renderPage()
    await addComponents('straight')
    const name = within(screen.getByRole('region', { name: 'Properties of S1' })).getByLabelText('Name')
    fireEvent.change(name, { target: { value: 'feed' } })
    fireEvent.blur(name)
    expect(await screen.findByRole('region', { name: 'Properties of feed' })).toBeInTheDocument()
  })

  it('refuses a rename to an invalid or taken name and says so', async () => {
    renderPage()
    await addComponents('straight', 'launcher')
    const name = () => within(screen.getByRole('region', { name: 'Properties of L1' })).getByLabelText('Name')
    fireEvent.change(name(), { target: { value: 'not valid!' } })
    fireEvent.blur(name())
    expect(screen.getByRole('status')).toHaveTextContent('letters, digits and underscores')
    fireEvent.change(name(), { target: { value: 'S1' } })
    fireEvent.blur(name())
    expect(screen.getByRole('status')).toHaveTextContent('S1 is already used')
    expect(screen.getByRole('region', { name: 'Properties of L1' })).toBeInTheDocument()
  })

  it('removes an instance together with its connections', async () => {
    renderPage()
    await addComponents('straight', 'launcher')
    await screen.findByText('2 components, 2 shapes')
    selectPins('S1', 'o2', 'L1', 'o1')
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(screen.getByRole('button', { name: 'Remove connection c1' })).toBeInTheDocument()
    showTab('Components')
    fireEvent.click(screen.getByRole('button', { name: /^L1/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove L1' }))
    showTab('Connections')
    expect(screen.queryByRole('button', { name: 'Remove connection c1' })).toBeNull()
    showTab('Components')
    expect(screen.queryByRole('button', { name: /^L1/ })).toBeNull()
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.connections).toEqual([]), { timeout: 3000 })
  })

  function selectPins(a, ap, b, bp) {
    if (!screen.queryByLabelText('From component')) showTab('Connections')
    fireEvent.change(screen.getByLabelText('From component'), { target: { value: a } })
    fireEvent.change(screen.getByLabelText('From pin'), { target: { value: ap } })
    fireEvent.change(screen.getByLabelText('To component'), { target: { value: b } })
    fireEvent.change(screen.getByLabelText('To pin'), { target: { value: bp } })
  }

  it('a new route can be made to end in a round socket; its radius and fillet show only then', async () => {
    overrides['/layout/library/gdsfactory'] = () => json({ ...LIBRARY, route_params: [
      { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
      { name: 'socket', type: 'choice', choices: ['none', 'start', 'end', 'both'], default: 'none', label: 'Route ending' },
      { name: 'socket_radius', type: 'string', default: '50um', label: 'Socket radius' },
      { name: 'socket_fillet', type: 'string', default: '10um', label: 'Socket fillet' },
    ] })
    renderPage()
    await addComponents('straight', 'launcher')
    await screen.findByText('2 components, 2 shapes')
    selectPins('S1', 'o2', 'L1', 'o1')
    const ending = screen.getByLabelText('New route ending')
    expect([...ending.options].map((o) => o.textContent)).toEqual(['ends at its pins', 'a socket at the start', 'a socket at the end', 'a socket at both ends'])
    fireEvent.change(ending, { target: { value: 'end' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(lastBuild()?.connections?.[0]?.params?.socket).toBe('end'), { timeout: 3000 })
    expect(screen.getByLabelText('Socket radius')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Route ending'), { target: { value: 'none' } })
    expect(screen.queryByLabelText('Socket radius')).toBeNull()
  })

  it('connects two pins from the form; the second component is then positioned by the connection', async () => {
    renderPage()
    await addComponents('straight', 'launcher')
    await waitBuilt()
    showTab('Connections')
    await waitFor(() => expect(screen.getByLabelText('From component')).toBeInTheDocument())
    await screen.findByText('2 components, 2 shapes')
    selectPins('S1', 'o2', 'L1', 'o1')
    expect(screen.getByLabelText('New connection kind')).toHaveValue('route') // a route unless asked for a snap
    fireEvent.change(screen.getByLabelText('New connection kind'), { target: { value: 'snap' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(screen.getByRole('button', { name: 'Remove connection c1' })).toBeInTheDocument()
    expect(screen.getByText(/L1 moves so its pin meets S1's/)).toBeInTheDocument()
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.connections).toHaveLength(1), { timeout: 3000 })
    expect(lastBuild().connections[0]).toMatchObject({ id: 'c1', kind: 'snap', a: { instance: 'S1', port: 'o2' }, b: { instance: 'L1', port: 'o1' } })
    // the snapped component's own position is an output now
    showTab('Components')
    fireEvent.click(screen.getByRole('button', { name: /^L1/ }))
    const panel = screen.getByRole('region', { name: 'Properties of L1' })
    expect(within(panel).getByText(/Positioned by c1/)).toBeInTheDocument()
    expect(within(panel).queryByLabelText('x (mm)')).toBeNull()
  })

  it('only offers pins that are free', async () => {
    renderPage()
    await addComponents('straight', 'launcher')
    await screen.findByText('2 components, 2 shapes')
    selectPins('S1', 'o2', 'L1', 'o1')
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    fireEvent.change(screen.getByLabelText('From component'), { target: { value: 'S1' } })
    expect(within(screen.getByLabelText('From pin')).getAllByRole('option').map((o) => o.value)).toEqual(['', 'o1'])
  })

  it('connects by clicking two pins on the canvas; Shift on the second makes a snap', async () => {
    renderPage()
    await addComponents('straight', 'launcher', 'straight')
    await screen.findByText('3 components, 3 shapes')
    fireEvent.click(screen.getByRole('button', { name: 'Pin S1.o2' }))
    expect(screen.getByText(/Click a pin on another component to connect to S1\.o2/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pin L1.o1' }), { shiftKey: true })
    expect(screen.getByRole('button', { name: 'Remove connection c1' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pin L1.o2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin S2.o1' }))
    expect(screen.getByLabelText('Kind of c2')).toHaveValue('route') // the new connection opens; a plain click makes a route, Shift a snap
    expect(screen.queryByLabelText('Kind of c1')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Connection S1.o2 to L1.o1/ }))
    expect(screen.getByLabelText('Kind of c1')).toHaveValue('snap')
  })

  it('a junction circuit: its template settings as empty fields to set, Convert to custom, then wires drawn and their widths set on the chip', async () => {
    const built = { pads: [{ id: 'island', at: [0, 0], dir: 0, inset: 1, back: 3, side: 3, shift: 0, cutout: null, triangle: null }],
      wires: [{ id: 'lead', points: [[0, 0], [10, 0]], width: 1.5 }], junctions: [] }
    overrides['/layout/library/metal'] = () => json({ tool: 'metal', route_params: [], warnings: [], components: [
      { name: 'JunctionCircuit', category: 'Custom', doc: '', params: [
        { name: 'template', type: 'choice', choices: ['single', 'squid', 'custom'], default: 'single' },
        { name: 'settings', type: 'json', default: {}, template_defaults: { single: { metal_gap: null, cutout: null }, squid: { loop_width: null, cutout: null, triangle_sides: null } } },
        { name: 'spec', type: 'json', default: {} },
        { name: 'jj_layer', type: 'string', default: '11' }] }] })
    overrides['/layout/build'] = (b) => {
      const r = builtResult(b.doc)
      r.instances.J1 = { ...r.instances.J1, info: { spec: built } } // what the build drew: the template's circuit
      return json(r)
    }
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
      tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 }, connections: [],
      instances: [{ id: 'J1', component: 'JunctionCircuit', params: { template: 'squid' }, x: 2, y: 0.5, rotation: 0, mirror: false }],
    }))
    renderPage()
    await screen.findByText('1 components, 1 shapes', {}, { timeout: 5000 })
    fireEvent.click(screen.getByRole('button', { name: /^J1/ }))
    const panel = screen.getByRole('group', { name: 'Junction circuit J1' })
    expect(within(panel).getByLabelText('Template')).toHaveValue('squid')
    // the template's settings: empty (nothing filled in), each marked and listed until it is set; one set is stored, in um
    expect(within(panel).getByLabelText('loop_width')).toHaveValue('')
    expect(within(panel).getByLabelText('loop_width')).toHaveAttribute('aria-invalid', 'true')
    expect(within(panel).getByRole('status')).toHaveTextContent('Set these first: loop_width, cutout, triangle_sides.')
    fireEvent.change(within(panel).getByLabelText('loop_width'), { target: { value: '12' } })
    await waitFor(() => expect(lastBuild().instances[0].params).toEqual({ template: 'squid', settings: { loop_width: 12 } }), { timeout: 3000 })
    expect(within(panel).getByLabelText('loop_width')).not.toHaveAttribute('aria-invalid')
    // the cut-out: its points typed in (u,v in the pad's frame), stored as a ring; the triangles none
    fireEvent.change(within(panel).getByLabelText('cutout'), { target: { value: '0,-0.8 -2,-0.8 -2,0.8 0,0.8' } })
    fireEvent.change(within(panel).getByLabelText('triangle_sides'), { target: { value: 'none' } })
    await waitFor(() => expect(lastBuild().instances[0].params.settings).toEqual({
      loop_width: 12, cutout: [[0, -0.8], [-2, -0.8], [-2, 0.8], [0, 0.8]], triangle_sides: 'none' }), { timeout: 3000 })
    expect(within(panel).queryByRole('status')).toBeNull() // nothing left to set
    // switched to a template without some of them: those are dropped
    fireEvent.change(within(panel).getByLabelText('Template'), { target: { value: 'single' } })
    await waitFor(() => expect(lastBuild().instances[0].params).toEqual({ template: 'single', settings: { cutout: [[0, -0.8], [-2, -0.8], [-2, 0.8], [0, 0.8]] } }), { timeout: 3000 })
    // Convert to custom: the circuit as built, now the hand-drawn spec
    fireEvent.click(within(panel).getByRole('button', { name: 'Convert to custom' }))
    await waitFor(() => expect(lastBuild().instances[0].params).toEqual({ template: 'custom', spec: built }), { timeout: 3000 })
    // Wires waits for the width of new wires (nothing is filled in); a wire drawn on the chip, 3 um wide; picked, its width set to 2.5 um
    expect(within(panel).getByRole('button', { name: 'Wires' })).toBeDisabled()
    fireEvent.change(within(panel).getByLabelText('New wire width (µm)'), { target: { value: '3' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Wires' }))
    const svg = screen.getByRole('img', { name: 'Layout preview' })
    for (const [x, y] of [[2.5, 0.5], [2.5, 1.2], [2.5, 1.2]]) {
      fireEvent.mouseDown(svg, worldPoint(x, y))
      fireEvent.mouseUp(window, worldPoint(x, y))
    }
    await waitFor(() => expect(lastBuild().instances[0].params.spec.wires).toHaveLength(2), { timeout: 3000 })
    const wire = lastBuild().instances[0].params.spec.wires[1]
    expect(wire).toMatchObject({ id: 'wire1', width: 3 })
    expect(wire.points[0][0]).toBeCloseTo(500, 0) // um, from the circuit's origin
    expect(wire.points[1][1]).toBeCloseTo(700, 0)
    const picked = screen.getByRole('group', { name: 'Picked wire wire1' })
    fireEvent.change(within(picked).getByLabelText('Wire width (µm)'), { target: { value: '2.5' } })
    await waitFor(() => expect(lastBuild().instances[0].params.spec.wires[1].width).toBe(2.5), { timeout: 3000 })
    // the spec's JSON box follows the drawing
    expect(JSON.parse(screen.getByRole('group', { name: 'Junction circuit J1' }).closest('section').querySelector('.lp-json textarea').value).wires).toHaveLength(2)
    // Delete takes the picked wire away, not the component
    fireEvent.keyDown(window, { key: 'Delete' })
    await waitFor(() => expect(lastBuild().instances[0].params.spec.wires).toHaveLength(1), { timeout: 3000 })
    expect(lastBuild().instances).toHaveLength(1)
  })

  // a Metal library with two junction classes and two pads with pins; `cutouts` adds the user's own components
  const junctionLibrary = (cutouts = []) => () => json({ tool: 'metal', route_params: [], warnings: [], components: [
    { name: 'jj_manhattan', category: 'Qubits', doc: '', junction: true, params: [
      { name: 'finger_lower_width', type: 'string', default: '1um' }, { name: 'layer', type: 'string', default: '1' }] },
    { name: 'SQUID_LOOP', category: 'Qubits', doc: '', junction: true, params: [{ name: 'JJ_gap', type: 'string', default: '0.5um' }] },
    { name: 'Pad', category: 'Shapes', doc: '', params: [] },
    ...cutouts,
  ] })
  const twoPads = (connections = []) => JSON.stringify({
    tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 }, connections,
    instances: [
      { id: 'P1', component: 'Pad', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
      { id: 'P2', component: 'Pad', params: {}, x: 3, y: 0, rotation: 180, mirror: false },
    ],
  })

  it('a junction between two pins: a junction class of the tool with its own options, a lead width to set, an offset and a turn', async () => {
    overrides['/layout/library/metal'] = junctionLibrary()
    localStorage.setItem('qudes.layout.doc.v1', twoPads())
    renderPage()
    await screen.findByText('2 components, 2 shapes')
    // a click on two pins makes a route; its kind is then changed to a junction
    fireEvent.click(screen.getByRole('button', { name: 'Pin P1.o2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin P2.o1' }))
    fireEvent.change(screen.getByLabelText('Kind of c1'), { target: { value: 'junction' } })
    expect(screen.getByText(/A junction from P1\.o2 to P2\.o1/)).toBeInTheDocument()
    // the junction classes are the library's junctions only
    const classes = [...screen.getByLabelText('Junction class of c1').querySelectorAll('option')].map((o) => o.value)
    expect(classes).toEqual(['', 'jj_manhattan', 'SQUID_LOOP'])
    fireEvent.change(screen.getByLabelText('Junction class of c1'), { target: { value: 'jj_manhattan' } })
    // its own options, with the library's defaults; one changed is stored in the connection's junction options
    fireEvent.change(screen.getByLabelText('finger_lower_width'), { target: { value: '0.4' } })
    fireEvent.blur(screen.getByLabelText('finger_lower_width'))
    await waitFor(() => expect(lastBuild().connections[0]).toMatchObject({ kind: 'junction', params: { junction_class: 'jj_manhattan', junction: { finger_lower_width: '0.4um' } } }), { timeout: 3000 })
    // the lead width has no default: empty until set
    const width = screen.getByLabelText('Lead width of c1 (µm)')
    expect(width).toHaveValue('')
    expect(lastBuild().connections[0].params.lead_width).toBeUndefined()
    fireEvent.change(width, { target: { value: '1.5' } })
    fireEvent.blur(width)
    fireEvent.change(screen.getByLabelText('Offset of c1 (µm)'), { target: { value: '2' } })
    fireEvent.blur(screen.getByLabelText('Offset of c1 (µm)'))
    fireEvent.change(screen.getByLabelText('Turn of c1'), { target: { value: '90' } })
    await waitFor(() => expect(lastBuild().connections[0].params).toMatchObject({ lead_width: '1.5um', offset: '2um', turn: 90 }), { timeout: 3000 })
    // no leads: no lead width to set
    fireEvent.change(screen.getByLabelText('Leads of c1'), { target: { value: 'none' } })
    expect(screen.queryByLabelText('Lead width of c1 (µm)')).toBeNull()
    // another class: its own options, the first class's set ones dropped
    fireEvent.change(screen.getByLabelText('Junction class of c1'), { target: { value: 'SQUID_LOOP' } })
    await waitFor(() => expect(lastBuild().connections[0].params).toMatchObject({ junction_class: 'SQUID_LOOP', leads: 'none' }), { timeout: 3000 })
    expect(lastBuild().connections[0].params.junction).toBeUndefined()
    expect(screen.getByLabelText('JJ_gap (µm)')).toBeInTheDocument()
  })

  it('the build says to set the lead width until it is set', async () => {
    overrides['/layout/library/metal'] = junctionLibrary()
    overrides['/layout/build'] = (body) => json(builtResult(body.doc, { connections: body.doc.connections.map((c) => ({
      id: c.id, kind: c.kind, ok: Boolean(c.params?.lead_width), error: c.params?.lead_width ? null : 'Set the lead width: the leads from each pin to the junction are drawn once it is set',
      metal_gap_um: 40, frame: { x: 1.5, y: 0, rotation: 0 }, junctions: [`${c.id}_jj`] })) }))
    localStorage.setItem('qudes.layout.doc.v1', twoPads([{ id: 'c1', kind: 'junction', a: { instance: 'P1', port: 'o2' }, b: { instance: 'P2', port: 'o1' }, params: { junction_class: 'jj_manhattan' } }]))
    renderPage()
    await screen.findByText('2 components, 2 shapes')
    showTab('Connections')
    fireEvent.click(screen.getByRole('button', { name: 'Connection P1.o2 to P2.o1' }))
    expect(await screen.findByText(/Set the lead width/)).toBeInTheDocument()
    expect(screen.getByLabelText('Metal gap of c1')).toHaveValue('40')
    fireEvent.change(screen.getByLabelText('Lead width of c1 (µm)'), { target: { value: '2' } })
    fireEvent.blur(screen.getByLabelText('Lead width of c1 (µm)'))
    await waitFor(() => expect(screen.queryByText(/Set the lead width/)).toBeNull(), { timeout: 3000 })
  })

  it('a cut-out is one the user defined: without one the choice is off and says to define it first', async () => {
    overrides['/layout/library/metal'] = junctionLibrary()
    localStorage.setItem('qudes.layout.doc.v1', twoPads([{ id: 'c1', kind: 'junction', a: { instance: 'P1', port: 'o2' }, b: { instance: 'P2', port: 'o1' }, params: { junction_class: 'jj_manhattan' } }]))
    renderPage()
    await screen.findByText('2 components, 2 shapes')
    showTab('Connections')
    fireEvent.click(screen.getByRole('button', { name: 'Connection P1.o2 to P2.o1' }))
    expect(screen.getByLabelText('Cut-out of c1')).toBeDisabled()
    expect(screen.getByTestId('cutout-define-first')).toHaveTextContent(/define it first in the Component Builder: its shape on the gap layer, and a pin where the lead starts/)
  })

  it('with cut-outs of the user own, one is picked (those that say they are cut-outs first) and its options are shown', async () => {
    overrides['/layout/library/metal'] = junctionLibrary([
      { name: 'MyShape', category: 'Custom', doc: '', params: [] },
      { name: 'MyNotch', category: 'Custom', doc: '', cutout: true, params: [{ name: 'depth', type: 'string', default: '3um' }] },
    ])
    localStorage.setItem('qudes.layout.doc.v1', twoPads([{ id: 'c1', kind: 'junction', a: { instance: 'P1', port: 'o2' }, b: { instance: 'P2', port: 'o1' }, params: { junction_class: 'jj_manhattan', lead_width: '1um' } }]))
    renderPage()
    await screen.findByText('2 components, 2 shapes')
    showTab('Connections')
    fireEvent.click(screen.getByRole('button', { name: 'Connection P1.o2 to P2.o1' }))
    const select = screen.getByLabelText('Cut-out of c1')
    expect(select).not.toBeDisabled()
    expect([...select.querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'MyNotch', 'MyShape'])
    expect(screen.queryByTestId('cutout-define-first')).toBeNull()
    fireEvent.change(select, { target: { value: 'MyNotch' } })
    fireEvent.change(screen.getByLabelText('depth'), { target: { value: '5' } })
    fireEvent.blur(screen.getByLabelText('depth'))
    await waitFor(() => expect(lastBuild().connections[0].params).toMatchObject({ cutout_class: 'MyNotch', cutout: { depth: '5um' } }), { timeout: 3000 })
  })

  it('hovering a component or a connection in the side lists lights it on the chip', async () => {
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
      tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 },
      instances: [
        { id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
        { id: 'S2', component: 'straight', params: {}, x: 3, y: 0, rotation: 0, mirror: false },
        { id: 'S3', component: 'straight', params: {}, x: 0, y: 1, rotation: 0, mirror: false },
      ],
      connections: [{ id: 'c1', kind: 'snap', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: {} }],
    }))
    renderPage()
    await waitBuilt()
    const lit = () => [...document.querySelectorAll('.lc-comp.hover')].map((e) => e.dataset.component)
    expect(lit()).toEqual([])
    fireEvent.mouseEnter(screen.getByRole('button', { name: /^S3/ }))
    expect(lit()).toEqual(['S3'])
    fireEvent.mouseLeave(screen.getByRole('button', { name: /^S3/ }))
    expect(lit()).toEqual([])
    showTab('Connections')
    fireEvent.mouseEnter(screen.getByRole('button', { name: /^Connection S1.o2 to S2.o1/ }))
    expect(lit().sort()).toEqual(['S1', 'S2'])
    expect(document.querySelectorAll('.lc-comp.hover-link')).toHaveLength(0) // a snap has no route of its own to light
  })

  it('a new path between two pins leaves each pin straight and turns in right angles, so no corner is sharp at a pin', async () => {
    overrides['/layout/build'] = (b) => {
      const r = builtResult(b.doc)
      const ports = { S1: [{ name: 'o2', x: 0, y: 0, angle: 0, width: 0.01 }], S2: [{ name: 'o1', x: 2, y: 1, angle: 180, width: 0.01 }] }
      for (const i of b.doc.instances) r.instances[i.id] = { ...r.instances[i.id], ports: ports[i.id] ?? [] }
      return json(r)
    }
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
      tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 },
      instances: [
        { id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
        { id: 'S2', component: 'straight', params: {}, x: 2, y: 1, rotation: 0, mirror: false },
      ],
      connections: [],
    }))
    renderPage()
    await waitBuilt()
    fireEvent.click(await screen.findByRole('button', { name: 'Pin S1.o2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin S2.o1' }))
    await waitFor(() => expect(lastBuild().connections).toHaveLength(1), { timeout: 3000 })
    const c = lastBuild().connections[0]
    expect(c.params.start_lead).toBe('40um')
    expect(c.params.end_lead).toBe('40um')
    expect(c.params.anchors).toEqual([[1, 0], [1, 1]]) // a Z: out of the pin, across halfway, into the other pin
  })

  it('Ctrl+C then Ctrl+V copies the selected component; the copy follows the pointer until it is put down', async () => {
    renderPage()
    await addComponents('straight')
    await screen.findByText('1 components, 1 shapes', {}, { timeout: 5000 })
    boxOn()
    fireEvent.mouseDown(window, worldPoint(1, 0.5)) // put the new one down
    fireEvent.click(screen.getByRole('button', { name: /^S1/ }))
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true }) // nothing copied yet
    expect(screen.queryByRole('button', { name: /^S2/ })).toBeNull()
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
    expect(await screen.findByRole('button', { name: /^S2/ })).toBeInTheDocument()
    await waitFor(() => expect(document.querySelector('[data-component="S2"]')).not.toBeNull(), { timeout: 3000 }) // drawn once built
    fireEvent.mouseMove(window, worldPoint(-1, -1))
    expect(document.querySelector('[data-component="S2"]').getAttribute('transform')).toMatch(/translate/)
    fireEvent.mouseDown(window, worldPoint(-1, -1))
    await waitFor(() => expect(lastBuild().instances.find((i) => i.id === 'S2').x).toBeCloseTo(-1, 3), { timeout: 3000 })
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true }) // the copy can be pasted again
    expect(await screen.findByRole('button', { name: /^S3/ })).toBeInTheDocument()
  })

  it('Ctrl+C / Ctrl+V are left to text fields', async () => {
    renderPage()
    await addComponents('straight')
    await screen.findByText('1 components, 1 shapes', {}, { timeout: 5000 })
    const name = document.querySelector('input')
    fireEvent.keyDown(name, { key: 'c', ctrlKey: true })
    fireEvent.keyDown(name, { key: 'v', ctrlKey: true })
    expect(screen.queryByRole('button', { name: /^S2/ })).toBeNull()
  })

  it('a connection is a collapsible row: it opens on a click and closes on the next', async () => {
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
      tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 },
      instances: [
        { id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
        { id: 'S2', component: 'straight', params: {}, x: 3, y: 0, rotation: 0, mirror: false },
      ],
      connections: [{ id: 'c1', kind: 'snap', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: {} }],
    }))
    renderPage()
    await waitBuilt()
    showTab('Connections')
    const head = screen.getByRole('button', { name: /^Connection S1.o2 to S2.o1/ })
    expect(head).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByLabelText('Kind of c1')).toBeNull()
    fireEvent.click(head)
    expect(head).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('Kind of c1')).toBeInTheDocument()
    fireEvent.click(head)
    expect(screen.queryByLabelText('Kind of c1')).toBeNull()
  })

  it('Escape cancels a half-made connection, and a connected pin cannot start another', async () => {
    renderPage()
    await addComponents('straight', 'launcher')
    await screen.findByText('2 components, 2 shapes')
    boxOn()
    fireEvent.mouseDown(window, worldPoint(1, 0.5)) // put the carried component down: Escape would take it away
    fireEvent.click(screen.getByRole('button', { name: 'Pin S1.o1' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByText(/Click a pin on another component/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pin S1.o2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin L1.o1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin S1.o2' }))
    expect(screen.getByRole('status')).toHaveTextContent('S1.o2 is already connected')
  })

  it('refuses a connection the rules forbid, with the reason', async () => {
    renderPage()
    await addComponents('straight')
    await screen.findByText('1 components, 1 shapes', {}, { timeout: 5000 })
    fireEvent.click(screen.getByRole('button', { name: 'Pin S1.o1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin S1.o2' }))
    expect(screen.getByRole('status')).toHaveTextContent('two different components')
    expect(screen.queryByRole('button', { name: /Remove connection/ })).toBeNull()
  })

  it('a route shows its parameters and sends them', async () => {
    renderPage()
    await addComponents('straight', 'launcher')
    await screen.findByText('2 components, 2 shapes')
    selectPins('S1', 'o2', 'L1', 'o1')
    fireEvent.change(screen.getByLabelText('New connection kind'), { target: { value: 'route' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    const radius = await screen.findByLabelText(/Bend radius/)
    fireEvent.change(radius, { target: { value: '80' } })
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc.connections[0]).toMatchObject({ kind: 'route', params: { radius: 80 } }), { timeout: 3000 })
  })

  it('shows a failed connection\'s reason and an instance error from the build', async () => {
    overrides['/layout/build'] = (body) =>
      json(builtResult(body.doc, {
        errors: { S1: "KeyError: Unknown component 'x'" },
        connections: body.doc.connections.map((c) => ({ id: c.id, kind: c.kind, ok: false, error: 'PortWidthMismatchError' })),
      }))
    renderPage()
    await addComponents('straight', 'launcher')
    await screen.findByText('2 components, 2 shapes')
    selectPins('S1', 'o2', 'L1', 'o1')
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText('PortWidthMismatchError')).toBeInTheDocument()
    showTab('Components')
    fireEvent.click(screen.getByRole('button', { name: /^S1/ }))
    expect(await screen.findByText("KeyError: Unknown component 'x'")).toBeInTheDocument()
  })

  it('shows a build error from the backend', async () => {
    overrides['/layout/build'] = () => json({ detail: "Port o1 of S1 is already used by another connection" }, 400)
    renderPage()
    await addComponents('straight')
    expect(await screen.findByText('Port o1 of S1 is already used by another connection')).toBeInTheDocument()
  })

  it('an unavailable tool shows its note, offers no library and never builds', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('radio', { name: /DeviceLayout/ }))
    const alert = await screen.findByText(/DeviceLayout.jl is not available on this machine/)
    expect(alert).toHaveTextContent('Julia not found')
    expect(calls.some((c) => c.path === '/layout/library/devicelayout')).toBe(false)
  })

  it('switching tool asks first and then clears the design; canceling keeps it', async () => {
    renderPage()
    await addComponents('straight')
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('radio', { name: 'gdswell' }))
    expect(screen.getByRole('radio', { name: 'gdsfactory' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('button', { name: /^S1/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'gdswell' }))
    expect(screen.getByRole('radio', { name: 'gdswell' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('button', { name: /^S1/ })).toBeNull()
    await waitFor(() => expect(calls.some((c) => c.path === '/layout/library/gdswell')).toBe(true))
  })

  it('metal has free rotation, and a mirror box (the Design tab reflects the drawn component)', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('radio', { name: 'Qiskit Metal' }))
    await screen.findByRole('button', { name: /straight/ })
    fireEvent.click(screen.getByRole('button', { name: /^\s*launcher$/ }))
    const panel = screen.getByRole('region', { name: 'Properties of L1' })
    expect(within(panel).getByLabelText('Rotation (°)').tagName).toBe('INPUT')
    expect(within(panel).getByLabelText('Mirror')).not.toBeChecked()
  })

  it('Save writes the script and says where', async () => {
    renderPage()
    await addComponents('straight')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('C:/q/layouts/design.py')).toBeInTheDocument()
    expect(calls.find((c) => c.path === '/layout/save').body.doc.instances[0].id).toBe('S1')
  })

  describe('importing a design script', () => {
    const IMPORTED = {
      doc: {
        tool: 'metal', name: 'two_qubits', chip: { size_x: 6, size_y: 4 },
        instances: [
          { id: 'Q1', component: 'TransmonPocket', params: { pad_width: '400um' }, x: -1.5, y: 0, rotation: 0, mirror: false },
          { id: 'mark', component: 'ImportedPolygons', params: { shapes: '{"shapes":[]}' }, x: 0, y: 1.5, rotation: 0, mirror: false },
        ],
        connections: [],
      },
      report: { tool: 'metal', script: 'C:/q/two_qubits.py', editable: ['Q1'], routes: [], polygons: [{ id: 'mark', why: 'Marker is not in the library' }], warning: null, drawn_differently: [] },
    }

    it('picks a script, replaces the design with what came in, and reports what is editable and what is polygons', async () => {
      overrides['/design/pick-file'] = () => json({ path: 'C:/q/two_qubits.py' })
      overrides['/layout/import-script'] = () => json(IMPORTED)
      renderPage()
      await addComponents('straight')
      fireEvent.click(fileItem('Import script'))
      expect(await screen.findByRole('status', { name: 'Import report' })).toHaveTextContent('Imported two_qubits.py')
      expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('Replace the design'))
      expect(calls.find((c) => c.path === '/layout/import-script').body).toEqual({ path: 'C:/q/two_qubits.py' })
      const report = screen.getByRole('status', { name: 'Import report' })
      expect(report).toHaveTextContent('1 editable component')
      expect(report).toHaveTextContent('1 as fixed polygons')
      expect(within(report).getByText(/Marker is not in the library/)).toBeInTheDocument()
      await waitFor(() => expect(lastBuild().instances.map((i) => i.id)).toEqual(['Q1', 'mark']))
      expect(lastBuild().tool).toBe('metal')
      fireEvent.click(screen.getByRole('button', { name: 'Close the import report' }))
      expect(screen.queryByRole('status', { name: 'Import report' })).toBeNull()
    })

    it('a script that cannot be read says why and leaves the design alone', async () => {
      overrides['/design/pick-file'] = () => json({ path: 'C:/q/bad.py' })
      overrides['/layout/import-script'] = () => json({ detail: 'RuntimeError: boom' }, 400)
      renderPage()
      await addComponents('straight')
      await waitBuilt()
      fireEvent.click(fileItem('Import script'))
      expect(await screen.findByText(/Could not import the script: RuntimeError: boom/)).toBeInTheDocument()
      expect(lastBuild().instances.map((i) => i.component)).toEqual(['straight'])
    })
  })

  // Save and Save as: a new design has no name; the file dialog gives it one, which then shows in the Name box
  describe('saving with a file dialog', () => {
    const saves = () => calls.filter((c) => c.path === '/layout/save')
    const picks = () => calls.filter((c) => c.path === '/layout/pick-save')

    it('a new design has a blank name, and the first Save opens the file dialog and shows the name that was chosen', async () => {
      overrides.pick = { path: 'C:/mine/qubit_a.design.json', directory: 'C:/mine', name: 'qubit_a' }
      renderPage()
      const name = screen.getByPlaceholderText('untitled')
      expect(name).toHaveValue('')
      expect(name).not.toHaveAttribute('aria-invalid', 'true') // blank is not an error
      await addComponents('straight')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saves()).toHaveLength(1))
      expect(picks()).toHaveLength(1)
      expect(saves()[0].body).toMatchObject({ directory: 'C:/mine', doc: { name: 'qubit_a' } }) // written where and as it was picked
      expect(name).toHaveValue('qubit_a')
    })

    it('Save again writes to the same place without asking; Save as asks again, with the folder and name to start from', async () => {
      overrides.pick = { path: 'C:/mine/qubit_a.design.json', directory: 'C:/mine', name: 'qubit_a' }
      renderPage()
      await addComponents('straight')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saves()).toHaveLength(1))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saves()).toHaveLength(2))
      expect(picks()).toHaveLength(1) // not asked a second time
      expect(saves()[1].body).toMatchObject({ directory: 'C:/mine', doc: { name: 'qubit_a' } })
      overrides.pick = { path: 'D:/other/copy_b.design.json', directory: 'D:/other', name: 'copy_b' }
      fireEvent.click(fileItem('Save as'))
      await waitFor(() => expect(saves()).toHaveLength(3))
      expect(picks()[1].body).toEqual({ initial_dir: 'C:/mine', name: 'qubit_a' })
      expect(saves()[2].body).toMatchObject({ directory: 'D:/other', doc: { name: 'copy_b' } })
      expect(screen.getByPlaceholderText('untitled')).toHaveValue('copy_b')
    })

    it('after leaving the page and coming back, Save still writes to the same place without asking', async () => {
      overrides.pick = { path: 'C:/mine/qubit_a.design.json', directory: 'C:/mine', name: 'qubit_a' }
      const first = renderPage()
      await addComponents('straight')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saves()).toHaveLength(1))
      first.unmount()
      renderPage()
      await waitFor(() => expect(screen.getByPlaceholderText('untitled')).toHaveValue('qubit_a'))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saves()).toHaveLength(2))
      expect(picks()).toHaveLength(1)
      expect(saves()[1].body).toMatchObject({ directory: 'C:/mine', doc: { name: 'qubit_a' } })
    })

    it('canceling the dialog saves nothing and leaves the name as it was', async () => {
      overrides.pick = { path: null }
      renderPage()
      await addComponents('straight')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(picks()).toHaveLength(1))
      await new Promise((r) => setTimeout(r, 200))
      expect(saves()).toHaveLength(0)
      expect(screen.getByPlaceholderText('untitled')).toHaveValue('')
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled() // the button is free again
    })

    it('a design that was opened is saved back where it was opened from; New starts blank and asks again', async () => {
      renderPage()
      fireEvent.click(fileItem('Open'))
      fireEvent.click(await screen.findByRole('button', { name: 'old' }))
      await waitFor(() => expect(screen.getByDisplayValue('old')).toBeInTheDocument())
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saves()).toHaveLength(1))
      expect(picks()).toHaveLength(0) // it already has a place
      expect(saves()[0].body).toMatchObject({ directory: 'C:/q/layouts', doc: { name: 'old' } })
      fireEvent.click(fileItem('New'))
      expect(screen.getByPlaceholderText('untitled')).toHaveValue('')
      await addComponents('straight')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(picks()).toHaveLength(1))
    })

    it('Ctrl+S saves and Ctrl+Shift+S saves as', async () => {
      renderPage()
      await addComponents('straight')
      fireEvent.keyDown(window, { key: 's', ctrlKey: true })
      await waitFor(() => expect(saves()).toHaveLength(1))
      fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true })
      await waitFor(() => expect(picks()).toHaveLength(2))
    })

    it('Send to Simulate saves first the same way, asking when the design has no place yet', async () => {
      renderPage()
      await addComponents('straight')
      fireEvent.click(screen.getByRole('button', { name: /Send to Simulate/ }))
      expect(await screen.findByText('simulate page')).toBeInTheDocument()
      expect(picks()).toHaveLength(1)
    })
  })

  it('Send to Simulate saves, loads the script through the normal loader and opens Simulate', async () => {
    renderPage()
    await addComponents('straight')
    fireEvent.click(screen.getByRole('button', { name: /Send to Simulate/ }))
    expect(await screen.findByText('simulate page')).toBeInTheDocument()
    expect(calls.map((c) => c.path).filter((p) => p === '/layout/save' || p === '/design/load')).toEqual(['/layout/save', '/design/load'])
    expect(calls.find((c) => c.path === '/design/load').body).toEqual({ path: 'C:/q/layouts/design.py' })
    expect(designState.result).toMatchObject({ ok: true, script_path: 'C:/q/layouts/design.py' })
  })

  it('File > Export GDS saves, sends the design to Simulate and asks Simulate to write the GDS', async () => {
    renderPage()
    await addComponents('straight')
    fireEvent.click(screen.getByRole('button', { name: /^File/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Export GDS/ }))
    expect(await screen.findByText('simulate page')).toBeInTheDocument()
    expect(calls.map((c) => c.path).filter((p) => p === '/layout/save' || p === '/design/load')).toEqual(['/layout/save', '/design/load'])
    expect(designState.exportGds).toBe(true) // Simulate picks it up once on arrival
    designState.exportGds = false
  })

  it('stays on the page and says why when Simulate cannot load the script', async () => {
    overrides['/design/load'] = () => json({ ok: false, error: 'ImportError: no gdswell', script_path: 'x' })
    renderPage()
    await addComponents('straight')
    fireEvent.click(screen.getByRole('button', { name: /Send to Simulate/ }))
    expect(await screen.findByText(/Simulate could not load the script: ImportError: no gdswell/)).toBeInTheDocument()
    expect(screen.queryByText('simulate page')).toBeNull()
    expect(designState.result).toBeNull()
  })

  it('coming back to the page shows the last build of the same design at once, without building it again', async () => {
    const page = renderPage()
    await addComponents('straight')
    await waitBuilt(1)
    await waitFor(() => expect(document.querySelector('[data-component="S1"]')).not.toBeNull())
    const n = buildCalls().length
    page.unmount() // another tab of the app
    renderPage()
    await screen.findByRole('region', { name: 'Components in the design' })
    expect(document.querySelector('[data-component="S1"]')).not.toBeNull() // drawn from the kept build
    await new Promise((r) => setTimeout(r, 900)) // past the build delay
    expect(buildCalls()).toHaveLength(n)
    // a change is built as ever
    fireEvent.click(screen.getByRole('button', { name: /^\s*straight$/ }))
    await waitFor(() => expect(buildCalls().length).toBeGreaterThan(n))
  }, 20000)

  it('Reload shows the design as the app keeps it now (another tab or the assistant wrote it) and builds it again', async () => {
    renderPage()
    await addComponents('straight')
    await waitBuilt(1)
    const n = buildCalls().length
    // written behind the page's back (no storage event): the page does not know yet
    const doc = JSON.parse(localStorage.getItem('qudes.layout.doc.v1'))
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({ ...doc, instances: [...doc.instances, { ...doc.instances[0], id: 'S9', x: 1 }] }))
    fireEvent.click(within(screen.getByRole('group', { name: 'Design actions' })).getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(buildCalls().length).toBeGreaterThan(n))
    expect(lastBuild().instances.map((i) => i.id)).toEqual(['S1', 'S9'])
    // the same design again: built afresh all the same
    const m = buildCalls().length
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reload' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(buildCalls().length).toBeGreaterThan(m))
  })

  it('Save and Send are disabled until there is something to save', () => {
    renderPage()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(fileItem('Save as')).toBeDisabled()
    expect(screen.getByRole('button', { name: /Send to Simulate/ })).toBeDisabled()
  })

  it('the top bar: Undo and Redo as icons, a File menu with the file commands, Save, the foundry joined to Run DRC, Send to Simulate', () => {
    renderPage()
    const bar = screen.getByRole('group', { name: 'Design actions' })
    expect(within(bar).getByRole('button', { name: 'Undo' })).toHaveAttribute('title', 'Undo (Ctrl+Z)')
    expect(within(bar).getByRole('button', { name: 'Redo' })).toHaveAttribute('title', 'Redo (Ctrl+Y)')
    expect(within(bar).getByRole('button', { name: 'Undo' })).toHaveTextContent('') // an icon only
    expect(within(bar).getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(within(bar).getByRole('combobox', { name: 'Foundry' }).closest('.layout-drc-joined')).toBe(within(bar).getByRole('button', { name: 'Run DRC' }).closest('.layout-drc-joined'))
    expect(within(bar).getByRole('button', { name: /Send to Simulate/ })).toBeInTheDocument()
    // the file commands are in the File menu, closed at first
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'New' })).toBeNull()
    const file = within(bar).getByRole('button', { name: 'File' })
    fireEvent.click(file)
    expect(file).toHaveAttribute('aria-expanded', 'true')
    const menu = screen.getByRole('menu', { name: 'File' })
    const names = ['New', 'Open', 'New from template', 'Close', 'Delete this design', 'Save as', 'Export GDS', 'Save as template', 'Import script', 'Import GDS']
    for (const name of names) expect(within(menu).getByRole('menuitem', { name })).toBeInTheDocument()
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(names.length)
    expect(within(menu).getAllByRole('separator')).toHaveLength(2)
    // Escape closes it, and only it (the page's own Escape would also clear a selection)
    fireEvent.keyDown(within(menu).getByRole('menuitem', { name: 'New' }), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(file).toHaveFocus()
    // a click outside closes it too
    fireEvent.click(file)
    fireEvent.mouseDown(screen.getByRole('searchbox', { name: 'Search components' }))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('From targets and the Component builder are offered at the top of the component library', () => {
    renderPage()
    const library = screen.getByRole('complementary', { name: 'Component library' })
    expect(within(library).getByRole('link', { name: 'Component builder' })).toHaveAttribute('href', '/design/builder')
    expect(within(library).getByRole('button', { name: /From targets/ })).toBeInTheDocument()
    expect(within(screen.getByRole('group', { name: 'Design actions' })).queryByRole('button', { name: /From targets/ })).toBeNull()
  })

  it('Open lists the saved designs and loads the one picked', async () => {
    renderPage()
    fireEvent.click(fileItem('Open'))
    const dialog = await screen.findByRole('dialog', { name: 'Saved designs' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'old' }))
    expect(await screen.findByRole('button', { name: /^Q1/ })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Qiskit Metal' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('dialog', { name: 'Saved designs' })).toBeNull()
  })

  it('keeps the design when the page is left and reopened', async () => {
    const first = renderPage()
    await addComponents('straight', 'launcher')
    first.unmount()
    renderPage()
    expect(await screen.findByRole('button', { name: /^S1/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^L1/ })).toBeInTheDocument()
  })

  it('Close closes the design that is open, after asking: the editor is left empty', async () => {
    renderPage()
    expect(fileItem('Close')).toBeDisabled() // nothing open
    await addComponents('straight')
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(fileItem('Close'))
    expect(window.confirm).toHaveBeenLastCalledWith(expect.stringMatching(/^Close .*What is not saved is lost/))
    expect(screen.getByRole('button', { name: /^S1/ })).toBeInTheDocument() // kept: the answer was no
    fireEvent.click(fileItem('Close'))
    expect(screen.queryByRole('button', { name: /^S1/ })).toBeNull()
    expect(fileItem('Close')).toBeDisabled()
  })

  it('Delete deletes the saved design that is open, after asking, and leaves the editor empty', async () => {
    overrides['/layout/documents/delete'] = () => json({ deleted: ['C:/q/layouts/old.design.json', 'C:/q/layouts/old.py'] })
    renderPage()
    expect(fileItem('Delete this design')).toBeDisabled() // nothing saved to delete
    fireEvent.click(fileItem('Open'))
    fireEvent.click(await screen.findByRole('button', { name: 'old' }))
    await waitFor(() => expect(fileItem('Delete this design')).toBeEnabled())
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(fileItem('Delete this design'))
    expect(calls.some((c) => c.path === '/layout/documents/delete')).toBe(false) // the answer was no
    fireEvent.click(fileItem('Delete this design'))
    expect(window.confirm).toHaveBeenLastCalledWith(expect.stringMatching(/^Delete the saved design old\?/))
    await waitFor(() => expect(calls.find((c) => c.path === '/layout/documents/delete')?.body).toEqual({ name: 'old', directory: 'C:/q/layouts' }))
    expect(await screen.findByText('Deleted old.')).toBeInTheDocument()
    expect(fileItem('Delete this design')).toBeDisabled()
  })

  it('New clears the design after asking', async () => {
    renderPage()
    await addComponents('straight')
    fireEvent.click(fileItem('New'))
    expect(window.confirm).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /^S1/ })).toBeNull()
  })

  it('draws the chip boundary from the size fields straight away, with nothing placed yet', async () => {
    renderPage()
    const outline = () => screen.getByTestId('chip-outline')
    expect(outline()).toHaveAttribute('width', '5') // no foundry: a 5 x 3 mm chip to start with
    expect(screen.getByText('5 × 3 mm')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Chip width'), { target: { value: '12' } })
    fireEvent.change(screen.getByLabelText('Chip height'), { target: { value: '8' } })
    expect(outline()).toHaveAttribute('width', '12')
    expect(outline()).toHaveAttribute('height', '8')
    expect(outline()).toHaveAttribute('x', '-6')
    expect(screen.getByText('12 × 8 mm')).toBeInTheDocument()
    expect(buildCalls()).toHaveLength(0) // no components, so nothing to build
  })

  it('says which custom component files could not be loaded', async () => {
    overrides['/layout/library/gdsfactory'] = () =>
      json({ ...LIBRARY, warnings: ['broken_pad.py: ModuleNotFoundError: No module named x'] })
    renderPage()
    expect(await screen.findByText(/Custom component not loaded - broken_pad\.py: ModuleNotFoundError/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /double_pad_transmon/ })).toBeInTheDocument() // the rest of the library is there
  })

  // --- drag handles for parameters ---

  const sensCalls = () => calls.filter((c) => c.path === '/layout/sensitivity')
  const handle = (name) => screen.findByRole('button', { name: `Handle ${name}` })
  const center = (el) => {
    const r = el.querySelector('rect')
    return { clientX: Number(r.getAttribute('x')) + 5, clientY: Number(r.getAttribute('y')) + 5, button: 0 }
  }

  it('measures the selected component and draws a diamond for each parameter handle', async () => {
    renderPage()
    await addComponents('straight')
    expect(await handle('length')).toBeInTheDocument()
    expect(await handle('pad_size[1]')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Handle npoints' })).toBeNull() // that parameter changes the shape
    const call = sensCalls().at(-1).body
    expect(call.instance).toBe('S1')
    expect(call.doc.instances[0].component).toBe('straight')
    expect(call.pose).toEqual({ x: 0, y: 0, rotation: 0, mirror: false }) // where the build put it
    expect(await screen.findByText(/2 handles: drag a diamond to change a parameter/)).toBeInTheDocument()
  })

  it('dragging a handle changes the parameter it belongs to, and the layout follows', async () => {
    renderPage()
    await addComponents('straight')
    const h = await handle('length')
    const start = center(h)
    fireEvent.mouseDown(h, start)
    fireEvent.mouseMove(window, { ...start, clientX: start.clientX + 40 })
    fireEvent.mouseUp(window, { ...start, clientX: start.clientX + 40 })
    await waitFor(() => expect(lastBuild().instances[0].params.length).toBeGreaterThan(10), { timeout: 3000 })
    expect(screen.getByLabelText('length')).toHaveValue(lastBuild().instances[0].params.length) // the field shows it too
  })

  it('dragging back the other way makes it smaller, and never below zero', async () => {
    renderPage()
    await addComponents('straight')
    const h = await handle('length')
    const start = center(h)
    fireEvent.mouseDown(h, start)
    fireEvent.mouseMove(window, { ...start, clientX: start.clientX - 4000 })
    fireEvent.mouseUp(window, { ...start, clientX: start.clientX - 4000 })
    await waitFor(() => expect(lastBuild().instances[0].params.length).toBeDefined(), { timeout: 3000 })
    expect(lastBuild().instances[0].params.length).toBe(0)
  })

  it('one element of a pair parameter changes and the other keeps its value', async () => {
    renderPage()
    await addComponents('double_pad_transmon')
    const h = await handle('pad_size[1]')
    const start = center(h)
    fireEvent.mouseDown(h, start)
    fireEvent.mouseMove(window, { ...start, clientY: start.clientY - 30 }) // up: y grows
    fireEvent.mouseUp(window, { ...start, clientY: start.clientY - 30 })
    await waitFor(() => expect(lastBuild().instances[0].params.pad_size?.[1]).toBeGreaterThan(400), { timeout: 3000 })
    expect(lastBuild().instances[0].params.pad_size[0]).toBe(250) // the library default of the first element
  })

  it('shows the new value while dragging', async () => {
    renderPage()
    await addComponents('straight')
    const h = await handle('length')
    const start = center(h)
    fireEvent.mouseDown(h, start)
    fireEvent.mouseMove(window, { ...start, clientX: start.clientX + 30 })
    expect(screen.getByText(/^length \d/)).toBeInTheDocument()
    fireEvent.mouseUp(window, { ...start, clientX: start.clientX + 30 })
  })

  it('does not measure again until the drag is over', async () => {
    renderPage()
    await addComponents('straight')
    const h = await handle('length')
    await waitFor(() => expect(sensCalls().length).toBeGreaterThanOrEqual(1))
    const before = sensCalls().length
    const start = center(h)
    fireEvent.mouseDown(h, start)
    for (const k of [10, 20, 30]) fireEvent.mouseMove(window, { ...start, clientX: start.clientX + k })
    await new Promise((r) => setTimeout(r, 450)) // longer than the pause before a measurement
    expect(sensCalls().length).toBe(before)
    fireEvent.mouseUp(window, { ...start, clientX: start.clientX + 30 })
    await waitFor(() => expect(sensCalls().length).toBeGreaterThan(before), { timeout: 3000 }) // handles move to the new geometry
  })

  it('a single click on a handle changes nothing', async () => {
    renderPage()
    await addComponents('straight')
    const h = await handle('length')
    await waitBuilt()
    const builds = buildCalls().length
    const start = center(h)
    fireEvent.mouseDown(h, start)
    fireEvent.mouseUp(window, start)
    await new Promise((r) => setTimeout(r, 500))
    expect(buildCalls().length).toBe(builds)
  })

  it('selecting another component measures that one', async () => {
    renderPage()
    await addComponents('straight', 'launcher')
    await handle('length')
    fireEvent.click(screen.getByRole('button', { name: /^L1/ }))
    await waitFor(() => expect(sensCalls().at(-1).body.instance).toBe('L1'), { timeout: 3000 })
  })

  it('the Handles switch next to Pins hides the diamonds, stops measuring, and is remembered', async () => {
    renderPage()
    await addComponents('straight')
    await handle('length')
    fireEvent.click(screen.getByRole('button', { name: /^View/ })) // the canvas's View panel, where Pins is
    const sw = screen.getByRole('button', { name: 'Handles' })
    expect(sw).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(sw)
    expect(sw).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('button', { name: 'Handle length' })).toBeNull()
    expect(localStorage.getItem('qudes.layout.showHandles')).toBe('0') // kept for the next visit, like Pins
    const before = sensCalls().length
    fireEvent.click(screen.getByRole('button', { name: /^S1/ }))
    await new Promise((r) => setTimeout(r, 450))
    expect(sensCalls().length).toBe(before)
    fireEvent.click(sw)
    expect(await handle('length')).toBeInTheDocument()
  })

  it('says so when the tool cannot give handles', async () => {
    overrides['/layout/sensitivity'] = (b) => json({ ...sensitivityFor(b), params: [], note: 'Drag handles are not available for DeviceLayout.jl (each build is a Julia run).' })
    renderPage()
    await addComponents('straight')
    expect(await screen.findByText(/not available for DeviceLayout/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Handle / })).toBeNull()
  })

  it('says when no parameter moves the outline', async () => {
    overrides['/layout/sensitivity'] = (b) => json({ ...sensitivityFor(b), params: [] })
    renderPage()
    await addComponents('straight')
    expect(await screen.findByText(/no parameter of this component moves its outline/)).toBeInTheDocument()
  })

  it('a failed measurement is shown and the rest of the page keeps working', async () => {
    overrides['/layout/sensitivity'] = () => json({ detail: 'engine stopped' }, 502)
    renderPage()
    await addComponents('straight')
    expect(await screen.findByText('engine stopped')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Properties of S1' })).toBeInTheDocument()
  })

  it('a Metal option with a unit keeps its unit when a handle changes it', async () => {
    overrides['/layout/library/metal'] = () => json({ tool: 'metal', route_params: [], warnings: [], components: [
      { name: 'TransmonPocket', category: 'Qubits', doc: '', params: [{ name: 'pad_height', type: 'string', default: '90um' }] }] })
    overrides['/layout/sensitivity'] = (b) => json({ instance: b.instance, note: null, seconds: 0, partial: false, params: [
      { name: 'pad_height', index: null, value: 90, unit: 'um', step: 4.5, reason: null, handles: [{ x: 0, y: 0.1, vx: 0, vy: 1e-3, kind: 'edge', points: 2, shape: 'pad_top' }] }] })
    renderPage()
    fireEvent.click(screen.getByRole('radio', { name: 'Qiskit Metal' }))
    fireEvent.click(await screen.findByRole('button', { name: /TransmonPocket/ }))
    const h = await handle('pad_height')
    const start = center(h)
    fireEvent.mouseDown(h, start)
    fireEvent.mouseMove(window, { ...start, clientY: start.clientY - 20 })
    fireEvent.mouseUp(window, { ...start, clientY: start.clientY - 20 })
    await waitFor(() => expect(lastBuild().instances[0].params.pad_height).toMatch(/^\d+(\.\d+)?um$/), { timeout: 3000 })
    expect(parseFloat(lastBuild().instances[0].params.pad_height)).toBeGreaterThan(90)
  })

  it('a handle on a claw length changes that value inside connection_pads and keeps the rest of the pad', async () => {
    overrides['/layout/library/metal'] = () => json({ tool: 'metal', route_params: [], warnings: [], components: [
      { name: 'TransmonCross', category: 'Qubits', doc: '', params: [{ name: 'connection_pads', type: 'json', default: { a: { connector_location: '0' } }, pad_defaults: { claw_length: '30um' } }] }] })
    overrides['/layout/sensitivity'] = (b) => json({ instance: b.instance, note: null, seconds: 0, partial: false, params: [
      { name: 'connection_pads.a.claw_length', path: ['connection_pads', 'a', 'claw_length'], label: 'a: claw_length', index: null, value: 30, unit: 'um', step: 1.5, reason: null, dimension: null,
        handles: [{ x: 0, y: 0.1, vx: 0, vy: 1e-3, kind: 'edge', points: 2, shape: 'a_connector_arm', subtract: false }] }] })
    renderPage()
    fireEvent.click(screen.getByRole('radio', { name: 'Qiskit Metal' }))
    fireEvent.click(await screen.findByRole('button', { name: /TransmonCross/ }))
    const h = await handle('connection_pads.a.claw_length')
    const start = center(h)
    fireEvent.mouseDown(h, start)
    fireEvent.mouseMove(window, { ...start, clientY: start.clientY - 20 })
    fireEvent.mouseUp(window, { ...start, clientY: start.clientY - 20 })
    await waitFor(() => expect(lastBuild().instances[0].params.connection_pads?.a?.claw_length).toMatch(/^\d+(\.\d+)?um$/), { timeout: 3000 })
    const pad = lastBuild().instances[0].params.connection_pads.a
    expect(parseFloat(pad.claw_length)).toBeGreaterThan(30)
    expect(pad.connector_location).toBe('0') // the rest of the pad is kept
  })

  it('the connection pads of a qubit are set with clicks and boxes, not a JSON text', async () => {
    overrides['/layout/library/metal'] = () => json({ tool: 'metal', route_params: [], warnings: [], components: [
      { name: 'TransmonPocket', category: 'Qubits', doc: '', params: [{ name: 'connection_pads', type: 'json', default: {}, pad_defaults: { pad_gap: '15um', loc_W: '+1', loc_H: '+1' } }] }] })
    renderPage()
    fireEvent.click(screen.getByRole('radio', { name: 'Qiskit Metal' }))
    fireEvent.click(await screen.findByRole('button', { name: /TransmonPocket/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Add a pad/ }))
    // a new pad is named after its place on the chip, and renamed when it is moved (TR -> BL)
    await waitFor(() => expect(lastBuild().instances[0].params.connection_pads).toEqual({ TR: { loc_W: 1, loc_H: 1 } }), { timeout: 3000 })
    fireEvent.click(screen.getByRole('button', { name: 'Pad TR: bottom left' }))
    fireEvent.click(screen.getByText('Sizes'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Pad BL pad_gap' }), { target: { value: '20um' } })
    fireEvent.click(screen.getByRole('button', { name: /Add a pad/ }))
    await waitFor(() => expect(lastBuild().instances[0].params.connection_pads).toEqual({
      BL: { loc_W: -1, loc_H: -1, pad_gap: '20um' },
      TR: { loc_W: 1, loc_H: 1 },
    }), { timeout: 3000 })
    fireEvent.click(screen.getByRole('button', { name: 'Remove pad BL' }))
    await waitFor(() => expect(lastBuild().instances[0].params.connection_pads).toEqual({ TR: { loc_W: 1, loc_H: 1 } }), { timeout: 3000 })
  })

  describe('a route through waypoints (Qiskit Metal)', () => {
    const metalDoc = (params = {}) => ({
      tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 },
      instances: [
        { id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
        { id: 'S2', component: 'straight', params: {}, x: 3, y: 0, rotation: 0, mirror: false },
      ],
      connections: [{ id: 'c1', kind: 'route', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params }],
    })
    const start = async (params) => {
      localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(metalDoc(params)))
      localStorage.setItem('qudes.layout.sideTab', 'connections') // (the right column's Connections tab)
      renderPage()
      await waitBuilt()
      fireEvent.click(screen.getByRole('button', { name: /^Connection S1.o2 to S2.o1/ })) // the list shows a connection closed until it is opened
    }
    const pointer = (el) => {
      const r = el.getBoundingClientRect()
      return { button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }
    }

    it('Auto-route makes an edited meander a meander to its total length again (its U-turns are gone with its points)', async () => {
      await start({ style: 'meander', meander_mode: 'edited', total_length: '4.3mm', anchors: [[1.5, 2], [2, 2]] })
      fireEvent.click(screen.getByRole('button', { name: 'Auto-route' }))
      await waitFor(() => expect(lastBuild().connections[0].params.meander_mode).toBeUndefined(), { timeout: 3000 })
      expect(lastBuild().connections[0].params.total_length).toBe('4.3mm')
    })

    it('Auto-route keeps the locked waypoints and draws only the stretches between them again', async () => {
      await start({ anchors: [[1.5, 2], [2, 1, 1], [2.5, -1]] }) // the middle one locked
      fireEvent.click(screen.getByRole('button', { name: 'Auto-route' }))
      await waitFor(() => expect(lastBuild().connections[0].params.anchors).not.toContainEqual([1.5, 2]), { timeout: 3000 })
      const anchors = lastBuild().connections[0].params.anchors
      expect(anchors).toContainEqual([2, 1, 1]) // where it was, still locked
      expect(anchors).not.toContainEqual([2.5, -1]) // the unlocked ones are drawn again
      for (let i = 1; i < anchors.length; i += 1) {
        const [p, q] = [anchors[i - 1], anchors[i]]
        expect(Math.abs(p[0] - q[0]) < 1e-9 || Math.abs(p[1] - q[1]) < 1e-9).toBe(true) // at right angles between them
      }
    })

    it('a Metal route asks for no total length, and says it is straight', async () => {
      await start()
      expect(screen.queryByLabelText(/Total length/)).toBeNull()
      expect(screen.getByText(/Straight - no total length/)).toBeInTheDocument()
    })

    it('Edit path shows the guide with a break handle; clicking it adds a waypoint to the connection', async () => {
      await start()
      expect(document.querySelector('[data-route-edit]')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      const mid = await waitFor(() => {
        const m = document.querySelector('[data-route-mid="0"]')
        expect(m).toBeInTheDocument()
        return m
      })
      const n = buildCalls().length
      fireEvent.mouseDown(mid, pointer(mid))
      fireEvent.mouseUp(window, pointer(mid))
      await waitFor(() => expect(buildCalls().length).toBeGreaterThan(n), { timeout: 3000 })
      const anchors = lastBuild().connections[0].params.anchors
      expect(anchors).toHaveLength(1)
      expect(anchors[0]).toEqual([expect.any(Number), expect.any(Number)])
      expect(screen.getByText(/1 waypoint - no total length/)).toBeInTheDocument()
    })

    it('removing the last waypoint makes it a straight route again, and one Undo brings it back', async () => {
      await start({ anchors: [[1.5, 0.8]] })
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      const w = await waitFor(() => {
        const e = document.querySelector('[data-waypoint="0"]')
        expect(e).toBeInTheDocument()
        return e
      })
      fireEvent.doubleClick(w)
      await waitFor(() => expect(lastBuild().connections[0].params.anchors).toBeUndefined(), { timeout: 3000 })
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await waitFor(() => expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0.8]]), { timeout: 3000 })
    })

    it('Lock points locks every waypoint of the path, and Unlock points frees them again', async () => {
      await start({ anchors: [[1.5, 0.8], [2.2, -0.6]] })
      fireEvent.click(screen.getByRole('button', { name: 'Lock the points of c1' }))
      await waitFor(() => expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0.8, 1], [2.2, -0.6, 1]]), { timeout: 3000 })
      fireEvent.click(screen.getByRole('button', { name: 'Unlock the points of c1' }))
      await waitFor(() => expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0.8], [2.2, -0.6]]), { timeout: 3000 })
    })

    it('there is nothing to lock on a straight route', async () => {
      await start()
      expect(screen.queryByRole('button', { name: /the points of c1/ })).toBeNull()
    })

    it('a Metal path route offers the leads out of its pins, like the fillet', async () => {
      overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: LIBRARY.components, route_params: [
        { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
        { name: 'total_length', type: 'string', default: '6mm', label: 'Total length' },
        { name: 'fillet', type: 'string', default: '90um', label: 'Fillet radius' },
        { name: 'start_lead', type: 'string', default: '0um', label: 'Lead out of the first pin' },
        { name: 'end_lead', type: 'string', default: '0um', label: 'Lead out of the second pin' },
      ] })
      await start()
      expect(await screen.findByLabelText('Lead out of the first pin')).toBeInTheDocument()
      expect(screen.getByLabelText('Lead out of the second pin')).toBeInTheDocument()
      expect(screen.getByLabelText('Fillet radius')).toBeInTheDocument()
      expect(screen.queryByLabelText('Total length')).toBeNull()
      // a length is a plain number of micrometers in its box, the unit in its label
      const fillet = screen.getByLabelText('Fillet radius')
      expect(fillet).toHaveValue('90')
      expect(fillet.closest('label')).toHaveTextContent('Fillet radius (µm)')
      fireEvent.change(fillet, { target: { value: '60' } })
      await waitFor(() => expect(lastBuild().connections[0].params.fillet).toBe('60um'), { timeout: 3000 })
    })

    it('a Metal route is a CPW: its trace width and gap in um, blank for the default, or matched to its first pin', async () => {
      overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: LIBRARY.components, route_params: [
        { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
        { name: 'trace_width', type: 'string', default: '', label: 'Trace width (empty: 10um)' },
        { name: 'trace_gap', type: 'string', default: '', label: 'Gap (empty: 6um)' },
      ] })
      await start()
      const group = await screen.findByRole('group', { name: 'CPW of c1' })
      expect(screen.queryByLabelText('Trace width (empty: 10um)')).toBeNull() // not twice
      const width = within(group).getByRole('textbox', { name: 'Trace width of c1' })
      expect(width).toHaveAttribute('placeholder', '10')
      fireEvent.change(width, { target: { value: '15' } })
      fireEvent.blur(width)
      await waitFor(() => expect(lastBuild().connections[0].params.trace_width).toBe('15um'), { timeout: 3000 })
      const gap = within(screen.getByRole('group', { name: 'CPW of c1' })).getByRole('textbox', { name: 'Gap of c1' })
      fireEvent.change(gap, { target: { value: '7.5' } })
      fireEvent.blur(gap)
      await waitFor(() => expect(lastBuild().connections[0].params.trace_gap).toBe('7.5um'), { timeout: 3000 })
      // the pin it starts from is 10 um wide (the build's ports): one click takes that
      fireEvent.click(within(screen.getByRole('group', { name: 'CPW of c1' })).getByRole('button', { name: 'Match the pin' }))
      await waitFor(() => expect(lastBuild().connections[0].params.trace_width).toBe('10um'), { timeout: 3000 })
      expect(lastBuild().connections[0].params.trace_gap).toBe('7.5um') // the pin says no gap: kept
    })

    const CPW_ROUTE = [
      { name: 'trace_width', type: 'string', default: '', label: 'Trace width' },
      { name: 'trace_gap', type: 'string', default: '', label: 'Gap' },
    ]
    // a taper class of the user's (QUDES_TAPER = True) as the library lists it: its own option names, its pins o1 (start) / o2 (end)
    const MY_TAPER = { name: 'MyTaper', category: 'Custom', doc: 'A taper of my own.', params: [],
      taper: { options: { trace_width_start: 'w_in', trace_gap_start: 'g_in', trace_width_end: 'w_out', trace_gap_end: 'g_out', length: 'len' }, pins: { start: 'o1', end: 'o2' } } }
    const widen = async () => {
      const group = await screen.findByRole('group', { name: 'CPW of c1' })
      const width = within(group).getByRole('textbox', { name: 'Trace width of c1' })
      fireEvent.change(width, { target: { value: '15' } })
      fireEvent.blur(width)
      return within(screen.getByRole('group', { name: 'CPW of c1' })).findByRole('button', { name: 'Smooth connect' })
    }

    it('Smooth connect is off until a taper of ones own is defined: the note says what to define', async () => {
      overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: LIBRARY.components, route_params: CPW_ROUTE })
      await start()
      const group = await screen.findByRole('group', { name: 'CPW of c1' })
      expect(within(group).queryByRole('button', { name: 'Smooth connect' })).toBeNull() // 10 um, as the pins
      const smooth = await widen()
      expect(smooth).toBeDisabled()
      expect(screen.getByRole('combobox', { name: 'Taper of c1' })).toBeDisabled()
      expect(screen.getByRole('textbox', { name: 'Taper length of c1' })).toHaveValue('') // no length of the app's own
      expect(screen.getByRole('note', { name: 'Taper note of c1' })).toHaveTextContent(/Define a taper first: in the Component builder.*Route taper.*QUDES_TAPER = True/)
    })

    it('Smooth connect puts the chosen taper between the route and each pin of another size, once its length is typed', async () => {
      overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: [...LIBRARY.components, MY_TAPER], route_params: CPW_ROUTE })
      await start()
      const smooth = await widen()
      expect(screen.queryByRole('note', { name: 'Taper note of c1' })).toBeNull()
      expect(smooth).toBeDisabled() // no taper chosen yet
      fireEvent.change(screen.getByRole('combobox', { name: 'Taper of c1' }), { target: { value: 'MyTaper' } })
      expect(smooth).toBeDisabled() // no length yet
      fireEvent.change(screen.getByRole('textbox', { name: 'Taper length of c1' }), { target: { value: '35' } })
      expect(smooth).toBeEnabled()
      fireEvent.click(smooth)
      await waitFor(() => expect(lastBuild().instances.filter((i) => i.component === 'MyTaper')).toHaveLength(2), { timeout: 3000 })
      const [t1] = lastBuild().instances.filter((i) => i.component === 'MyTaper')
      expect(t1.params).toMatchObject({ len: '35um', w_in: '10um', w_out: '15um' })
      const route = lastBuild().connections.find((c) => c.id === 'c1')
      expect([route.a.port, route.b.port]).toEqual(['o2', 'o2'])
      expect(lastBuild().connections.filter((c) => c.kind === 'snap').map((c) => c.b.port)).toEqual(['o1', 'o1'])
      // and undone
      fireEvent.click(await within(screen.getByRole('group', { name: 'CPW of c1' })).findByRole('button', { name: 'Remove tapers' }))
      await waitFor(() => expect(lastBuild().instances.filter((i) => i.component === 'MyTaper')).toHaveLength(0), { timeout: 3000 })
      const back = lastBuild().connections.find((c) => c.id === 'c1')
      expect([back.a.instance, back.b.instance]).toEqual(['S1', 'S2'])
      expect(lastBuild().connections.filter((c) => c.kind === 'snap')).toHaveLength(0)
    })

    it('a meander shows its length, spacing, asymmetry, fillet and leads; a path shows none of the meander ones', async () => {
      overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: LIBRARY.components, route_params: [
        { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
        { name: 'total_length', type: 'string', default: '6mm', label: 'Total length' },
        { name: 'meander_spacing', type: 'string', default: '200um', label: 'Spacing between meanders' },
        { name: 'meander_asymmetry', type: 'string', default: '0um', label: 'Meander asymmetry' },
        { name: 'fillet', type: 'string', default: '90um', label: 'Fillet radius' },
        { name: 'start_lead', type: 'string', default: '0um', label: 'Lead out of the first pin' },
      ] })
      await start()
      expect(await screen.findByLabelText('Fillet radius')).toBeInTheDocument()
      expect(screen.queryByLabelText('Spacing between meanders')).toBeNull()
      fireEvent.change(screen.getByLabelText('Route style'), { target: { value: 'meander' } })
      for (const l of ['Total length', 'Spacing between meanders', 'Meander asymmetry', 'Fillet radius', 'Lead out of the first pin']) expect(await screen.findByLabelText(l)).toBeInTheDocument()
    })

    it('a meander route can be edited on the canvas like a path: guide, waypoints and locking', async () => {
      await start({ style: 'meander', total_length: '6mm', anchors: [[1.5, 0.8], [2.2, -0.6]] })
      expect(screen.getByRole('button', { name: 'Edit path of c1' })).toBeInTheDocument()
      expect(screen.getByText(/the meander goes in the longest piece/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      await waitFor(() => expect(document.querySelector('[data-route-mid="0"]')).toBeInTheDocument())
      fireEvent.click(screen.getByRole('button', { name: 'Lock the points of c1' }))
      await waitFor(() => expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0.8, 1], [2.2, -0.6, 1]]), { timeout: 3000 })
      expect(lastBuild().connections[0].params.style).toBe('meander') // still a meander
    })

    it('a piece of a route can be given a length: a piece with a waypoint stores it on the waypoint, the last piece on the connection', async () => {
      await start({ anchors: [[1.5, 0.8]] })
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      const mid = async (i) => waitFor(() => {
        const m = document.querySelector(`[data-route-mid="${i}"]`)
        expect(m).toBeInTheDocument()
        return m
      })
      fireEvent.contextMenu(await mid(0))
      let input = screen.getByRole('textbox', { name: 'Piece length' })
      fireEvent.change(input, { target: { value: '3' } })
      fireEvent.blur(input)
      await waitFor(() => expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0.8, 0, null, null, 3]]), { timeout: 3000 })
      expect(screen.getByText(/1 piece with a length of their own/)).toBeInTheDocument()
      fireEvent.contextMenu(await mid(1))
      input = screen.getByRole('textbox', { name: 'Piece length' })
      fireEvent.change(input, { target: { value: '6' } })
      fireEvent.blur(input)
      await waitFor(() => expect(lastBuild().connections[0].params.last_piece_length).toBe(6), { timeout: 3000 })
      expect(screen.getByText(/2 pieces with a length of their own/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
      await waitFor(() => expect(lastBuild().connections[0].params.last_piece_length).toBeUndefined(), { timeout: 3000 })
    })

    describe('a meander with or without a length, and the resonator calculator', () => {
      const meanderParams = [
        { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
        { name: 'meander_mode', type: 'choice', choices: ['length', 'free'], default: 'length', label: 'Meander mode' },
        { name: 'total_length', type: 'string', default: '4mm', label: 'Total length' },
        { name: 'meander_count', type: 'string', default: '4', label: 'Number of meander runs' },
        { name: 'meander_height', type: 'string', default: '1mm', label: 'Meander height' },
        { name: 'meander_spacing', type: 'string', default: '200um', label: 'Spacing between meanders' },
        { name: 'fillet', type: 'string', default: '40um', label: 'Fillet radius' },
      ]
      const withParams = () => {
        overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: LIBRARY.components, route_params: meanderParams })
      }

      it('a meander is to a length unless the free mode is chosen: then the runs and the height are asked for instead', async () => {
        withParams()
        await start({ style: 'meander' })
        expect(await screen.findByLabelText('Total length')).toBeInTheDocument()
        expect(screen.queryByLabelText('Number of meander runs')).toBeNull()
        expect(screen.queryByLabelText('Meander height')).toBeNull()
        fireEvent.change(screen.getByLabelText('Meander mode'), { target: { value: 'free' } })
        expect(await screen.findByLabelText('Number of meander runs')).toBeInTheDocument()
        expect(screen.getByLabelText('Meander height')).toBeInTheDocument()
        expect(screen.queryByLabelText('Total length')).toBeNull()
        expect(screen.getByLabelText('Spacing between meanders')).toBeInTheDocument()
        await waitFor(() => expect(lastBuild().connections[0].params.meander_mode).toBe('free'), { timeout: 3000 })
      })

      it('the calculator button sits next to the total length and sets it, back in length mode', async () => {
        withParams()
        await start({ style: 'meander' })
        const field = await screen.findByLabelText('Total length')
        expect(field.parentElement).toContainElement(screen.getByRole('button', { name: 'Resonator length calculator' })) // right beside the box
        fireEvent.click(screen.getByRole('button', { name: 'Resonator length calculator' }))
        fireEvent.change(screen.getByRole('textbox', { name: 'Frequency (GHz)' }), { target: { value: '6' } })
        fireEvent.click(screen.getByRole('button', { name: 'Use as total length' }))
        await waitFor(() => expect(lastBuild().connections[0].params.total_length).toMatch(/^5\.0\d*mm$/), { timeout: 3000 })
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(lastBuild().connections[0].params.meander_mode).toBeUndefined()
      })

      it('says when a coupled line tee adds its secondary trace to the length', async () => {
        withParams()
        overrides['/layout/build'] = (body) => json(builtResult(body.doc, { connections: body.doc.connections.map((c) => ({ id: c.id, kind: c.kind, ok: true, error: null, extra_length: 0.189 })) }))
        await start({ style: 'meander' })
        expect(await screen.findByText(/secondary trace of the coupled line tee adds 0.189 mm/)).toBeInTheDocument()
      })
    })

    describe('a drawn meander is edited piece by piece', () => {
      // the build reports the route as drawn: a tooth up and down between the lead tips
      const GUIDE = [[1.04, 0], [1.5, 0], [1.5, 0.4], [2, 0.4], [2, 0], [2.96, 0]]
      const drawn = () => {
        overrides['/layout/build'] = (body) => json(builtResult(body.doc, { connections: body.doc.connections.map((c) => ({ id: c.id, kind: c.kind, ok: true, error: null, guide: GUIDE })) }))
      }
      const waypoints = () => document.querySelectorAll('[data-waypoint]')

      it('the guide follows the meander: every corner of the drawn route has a square and every piece a handle', async () => {
        drawn()
        await start({ style: 'meander', total_length: '6mm' })
        fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
        await waitFor(() => expect(waypoints()).toHaveLength(4))
        expect(document.querySelectorAll('[data-route-mid]')).toHaveLength(5)
        expect(screen.getByText(/the other unlocked U-turns keep the total length/)).toBeInTheDocument()
      })

      it('the first change makes those points the waypoints of an edited meander, which stays a meander; a lock is kept', async () => {
        drawn()
        await start({ style: 'meander', total_length: '6mm' })
        fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
        await waitFor(() => expect(waypoints()).toHaveLength(4))
        fireEvent.contextMenu(waypoints()[1]) // lock the second corner
        await waitFor(() => expect(lastBuild().connections[0].params.meander_mode).toBe('edited'), { timeout: 3000 })
        expect(lastBuild().connections[0].params.style).toBe('meander')
        expect(lastBuild().connections[0].params.total_length).toBe('6mm')
        const anchors = lastBuild().connections[0].params.anchors
        expect(anchors).toHaveLength(4) // the four corners of the drawn route (the pieces that keep the length may have moved)
        expect(anchors[1]).toEqual([1.5, 0.4, 1]) // the one that was locked
      })

      it('with the spacing locked it stays a meander to its total length: only its own corners change, not the U-turns', async () => {
        drawn()
        await start({ style: 'meander', total_length: '6mm', spacing_locked: true, anchors: [[1.5, 0]] })
        fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
        await waitFor(() => expect(waypoints()).toHaveLength(4))
        fireEvent.contextMenu(waypoints()[0]) // the route's own corner: locked
        await waitFor(() => expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0, 1]]), { timeout: 3000 })
        expect(lastBuild().connections[0].params.meander_mode).toBeUndefined() // not an edited meander
        await waitFor(() => expect(waypoints()[0]).toHaveAttribute('data-locked', 'true')) // shown locked
        fireEvent.contextMenu(waypoints()[1]) // a corner the meander makes: the build draws those
        expect(await screen.findByText(/meander is locked: the build draws its U-turns/)).toBeInTheDocument()
        expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0, 1]])
      })

      it('dragging a lead of a drawn meander keeps it a meander the build draws, so its U-turns are not left to cross the route', async () => {
        drawn()
        await start({ style: 'meander', total_length: '6mm' })
        fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
        const handle = await waitFor(() => {
          const h = document.querySelector('[data-lead="a"]')
          expect(h).toBeInTheDocument()
          return h
        })
        const n = buildCalls().length
        fireEvent.mouseDown(handle, { button: 0, clientX: 10, clientY: 10 })
        fireEvent.mouseMove(window, { clientX: 60, clientY: 10 })
        fireEvent.mouseUp(window, { clientX: 60, clientY: 10 })
        await waitFor(() => expect(buildCalls().length).toBeGreaterThan(n), { timeout: 3000 })
        const params = lastBuild().connections[0].params
        expect(params.start_lead).toMatch(/^\d+um$/) // the lead was set
        expect(params.meander_mode).toBeUndefined() // not an edited meander: the build lays it out again
        expect(params.anchors).toBeUndefined() // the U-turns as drawn are not frozen into waypoints
        expect(params.style).toBe('meander')
      })

      it('the asymmetry can be locked, so the build does not shift the teeth to keep the route off itself', async () => {
        overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: LIBRARY.components, route_params: [
          { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
          { name: 'meander_asymmetry', type: 'string', default: '0um', label: 'Meander asymmetry' },
        ] })
        await start({ style: 'meander', total_length: '6mm' })
        const lock = await screen.findByRole('button', { name: 'Lock the meander asymmetry of c1' })
        expect(lock).toHaveTextContent('Lock')
        fireEvent.click(lock)
        await waitFor(() => expect(lastBuild().connections[0].params.asymmetry_locked).toBe(true), { timeout: 3000 })
        expect(screen.getByRole('button', { name: 'Unlock the meander asymmetry of c1' })).toHaveTextContent('Locked')
      })

      it('locking the spacing of an edited meander draws it again to its total length', async () => {
        drawn()
        overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: LIBRARY.components, route_params: [
          { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
          { name: 'total_length', type: 'string', default: '4mm', label: 'Total length' },
          { name: 'meander_spacing', type: 'string', default: '200um', label: 'Spacing between meanders' },
        ] })
        await start({ style: 'meander', total_length: '6mm', meander_mode: 'edited', anchors: [[1.5, 0], [1.5, 0.4, 1], [2, 0.4], [2, 0]] })
        fireEvent.click(await screen.findByRole('button', { name: 'Lock the meander spacing of c1' }))
        await waitFor(() => expect(lastBuild().connections[0].params.spacing_locked).toBe(true), { timeout: 3000 })
        expect(lastBuild().connections[0].params.meander_mode).toBeUndefined()
        expect(lastBuild().connections[0].params.anchors).toContainEqual([1.5, 0.4, 1]) // its locked corner kept
      })

      it('removing a corner of the drawn meander also gives an edited meander, without that corner', async () => {
        drawn()
        await start({ style: 'meander', total_length: '6mm' })
        fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
        await waitFor(() => expect(waypoints()).toHaveLength(4))
        fireEvent.doubleClick(waypoints()[0])
        await waitFor(() => expect(lastBuild().connections[0].params.meander_mode).toBe('edited'), { timeout: 3000 })
        expect(lastBuild().connections[0].params.anchors).toHaveLength(3)
        expect(lastBuild().connections[0].params.anchors[0]).toEqual([1.5, 0.4])
      })

      describe('an edited meander keeps its total length', () => {
        // pins 10 mm apart facing each other, a meander of three teeth between their lead tips (a bare pin has a 5 um lead)
        const TEETH = [[2, 0], [2, 1], [3, 1], [3, -1], [4, -1], [4, 1], [5, 1], [5, 0]]
        const PARAMS = [
          { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
          { name: 'meander_mode', type: 'choice', choices: ['length', 'free', 'edited'], default: 'length', label: 'Meander mode' },
          { name: 'total_length', type: 'string', default: '4mm', label: 'Total length' },
          { name: 'fillet', type: 'string', default: '40um', label: 'Fillet radius' },
        ]
        const edited = (extra = {}) => {
          overrides['/layout/library/metal'] = () => json({ tool: 'metal', warnings: [], components: LIBRARY.components, route_params: PARAMS })
          overrides['/layout/build'] = (body) => {
            const r = builtResult(body.doc)
            r.instances.S1 = { ...r.instances.S1, ports: [{ name: 'o2', x: 0, y: 0, angle: 0, width: 0.01 }] }
            r.instances.S2 = { ...r.instances.S2, ports: [{ name: 'o1', x: 10, y: 0, angle: 180, width: 0.01 }] }
            return json(r)
          }
          return start({ style: 'meander', meander_mode: 'edited', total_length: '16mm', anchors: TEETH, fillet: '0um', ...extra })
        }
        const along = (anchors) => {
          const chain = [[0.005, 0], ...anchors, [9.995, 0]]
          return chain.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - chain[i][0], p[1] - chain[i][1]), 0) + 0.01
        }

        it('a longer total length pushes the free U-turns of the meander out, a shorter one pulls them in', async () => {
          await edited()
          const field = await screen.findByLabelText('Total length')
          fireEvent.change(field, { target: { value: '18mm' } })
          await waitFor(() => expect(lastBuild().connections[0].params.total_length).toBe('18mm'), { timeout: 3000 })
          let anchors = lastBuild().connections[0].params.anchors
          expect(along(anchors)).toBeCloseTo(18, 2)
          expect(anchors[1][1]).toBeGreaterThan(1.3) // the top of the first tooth moved up
          expect(anchors[3][1]).toBeLessThan(-1.3) // the bottom of the second one moved down
          expect(lastBuild().connections[0].params.meander_mode).toBe('edited')
          fireEvent.change(screen.getByLabelText('Total length'), { target: { value: '15mm' } })
          await waitFor(() => expect(lastBuild().connections[0].params.total_length).toBe('15mm'), { timeout: 3000 })
          anchors = lastBuild().connections[0].params.anchors
          expect(along(anchors)).toBeCloseTo(15, 2)
        })

        it('a locked U-turn stays where it is', async () => {
          const locked = TEETH.map((p, i) => (i === 3 || i === 4 ? [p[0], p[1], 1] : p))
          await edited({ anchors: locked })
          fireEvent.change(await screen.findByLabelText('Total length'), { target: { value: '18mm' } })
          await waitFor(() => expect(lastBuild().connections[0].params.total_length).toBe('18mm'), { timeout: 3000 })
          const anchors = lastBuild().connections[0].params.anchors
          expect(anchors[3]).toEqual([3, -1, 1])
          expect(along(anchors)).toBeCloseTo(18, 2) // the other two U-turns took it up
        })

        it('says the length cannot be kept when every U-turn is locked', async () => {
          await edited({ anchors: TEETH.map((p) => [p[0], p[1], 1]) })
          fireEvent.change(await screen.findByLabelText('Total length'), { target: { value: '18mm' } })
          expect(await screen.findByText(/no U-turn of the meander is unlocked/)).toBeInTheDocument()
        })

        it('the calculator keeps an edited meander an edited meander and moves its U-turns to the new length', async () => {
          await edited()
          fireEvent.click(await screen.findByRole('button', { name: 'Resonator length calculator' }))
          fireEvent.change(screen.getByRole('textbox', { name: 'Frequency (GHz)' }), { target: { value: '6' } })
          fireEvent.click(screen.getByRole('button', { name: 'Use as total length' }))
          await waitFor(() => expect(lastBuild().connections[0].params.total_length).toMatch(/^5\.0\d*mm$/), { timeout: 3000 })
          expect(lastBuild().connections[0].params.meander_mode).toBe('edited')
        })
      })

      it('a route with a length asked of a piece turns into a plain path at the first change', async () => {
        drawn()
        await start({ style: 'path', anchors: [[1.5, 0, 0, null, null, 3], [1.5, 0.4]] })
        fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
        await waitFor(() => expect(waypoints()).toHaveLength(4))
        fireEvent.doubleClick(waypoints()[0])
        await waitFor(() => expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0.4], [2, 0.4], [2, 0]]), { timeout: 3000 })
        expect(lastBuild().connections[0].params.style).toBe('path')
        expect(lastBuild().connections[0].params.meander_mode).toBeUndefined()
        expect(await screen.findByText(/now a plain path through the points of the route as it was drawn/)).toBeInTheDocument()
      })

      it('a route that is not generated keeps its own waypoints', async () => {
        drawn()
        await start({ style: 'path', anchors: [[1.5, 0.8]] })
        fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
        await waitFor(() => expect(waypoints()).toHaveLength(1))
      })
    })

    it('dragging the lead handle at a pin sets the lead of that pin on the connection', async () => {
      await start()
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      const handle = await waitFor(() => {
        const h = document.querySelector('[data-lead="a"]')
        expect(h).toBeInTheDocument()
        return h
      })
      const n = buildCalls().length
      fireEvent.mouseDown(handle, { button: 0, clientX: 10, clientY: 10 })
      fireEvent.mouseMove(window, { clientX: 700, clientY: 10 })
      fireEvent.mouseUp(window, { clientX: 700, clientY: 10 })
      await waitFor(() => expect(buildCalls().length).toBeGreaterThan(n), { timeout: 3000 })
      expect(lastBuild().connections[0].params.start_lead).toMatch(/^[1-9]\d*um$/)
      expect(lastBuild().connections[0].params.end_lead).toBeUndefined()
    })

    it('lengthening a lead takes the piece that leaves it along, so the path does not turn diagonal', async () => {
      await start({ anchors: [[1.005, 0.8], [1.5, 0.8]] }) // pin S1.o2 at (1, 0) facing right: up from its lead tip, then across
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      const handle = await waitFor(() => {
        const h = document.querySelector('[data-lead="a"]')
        expect(h).toBeInTheDocument()
        return h
      })
      const n = buildCalls().length
      fireEvent.mouseDown(handle, { button: 0, clientX: 10, clientY: 10 })
      fireEvent.mouseMove(window, { clientX: 700, clientY: 10 })
      fireEvent.mouseUp(window, { clientX: 700, clientY: 10 })
      await waitFor(() => expect(buildCalls().length).toBeGreaterThan(n), { timeout: 3000 })
      const params = lastBuild().connections[0].params
      const lead = parseFloat(params.start_lead) / 1000 // mm
      expect(lead).toBeGreaterThan(0.1)
      expect(params.anchors[0][0]).toBeCloseTo(1 + lead, 3) // the first waypoint went out with the lead's end
      expect(params.anchors[0][1]).toBeCloseTo(0.8)
      expect(params.anchors[1]).toEqual([1.5, 0.8])
    })

    it('the Diagonals switch appears while a path is edited, and turns on and off', async () => {
      await start()
      expect(screen.queryByRole('button', { name: 'Diagonals' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      const toggle = await screen.findByRole('button', { name: 'Diagonals' })
      expect(toggle).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-pressed', 'true')
    })

    it('a corner given its own fillet is stored on the waypoint', async () => {
      await start({ anchors: [[1.5, 0.8]] })
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      const w = await waitFor(() => {
        const e = document.querySelector('[data-waypoint="0"]')
        expect(e).toBeInTheDocument()
        return e
      })
      fireEvent.mouseDown(w, { button: 0, clientX: 5, clientY: 5 })
      fireEvent.mouseUp(window, { clientX: 5, clientY: 5 })
      const input = await screen.findByRole('textbox', { name: 'Corner fillet' })
      fireEvent.change(input, { target: { value: '250' } })
      fireEvent.submit(input.closest('form'))
      await waitFor(() => expect(lastBuild().connections[0].params.anchors).toEqual([[1.5, 0.8, 0, 250]]), { timeout: 3000 })
    })

    it('Make colinear appears while a path is edited and asks for the two pieces', async () => {
      await start({ anchors: [[1.5, 0.8], [1.5, 0.3]] })
      expect(screen.queryByRole('button', { name: 'Make colinear' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of c1' }))
      const toggle = await screen.findByRole('button', { name: 'Make colinear' })
      expect(toggle).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-pressed', 'true')
      expect(document.querySelector('.lc-hint')).toHaveTextContent('click the piece to keep')
      fireEvent.click(toggle)
      expect(document.querySelector('.lc-hint')).toBeNull()
    })

    it('other tools do not get a path editor', async () => {
      localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({ ...metalDoc(), tool: 'gdsfactory' }))
      renderPage()
      await waitBuilt()
      expect(screen.queryByRole('button', { name: 'Edit path of c1' })).toBeNull()
    })
  })


  describe('putting a component into a route', () => {
    // S1 and S2 are joined by a route along y = 0.5 (S1.o2 at x = -2, S2.o1 at x = 3); S3 is a free component whose drawing is the unit square
    // around (0.5, 0.5) - right on that line - with its through pins o1 (left) and o2 (right)
    const world = (doc) => {
      const r = builtResult(doc)
      const ports = (name) => ({
        S1: [{ name: 'o1', x: -3, y: 0.5, angle: 180, width: 0.01 }, { name: 'o2', x: -2, y: 0.5, angle: 0, width: 0.01 }],
        S2: [{ name: 'o1', x: 3, y: 0.5, angle: 180, width: 0.01 }, { name: 'o2', x: 4, y: 0.5, angle: 0, width: 0.01 }],
        S3: [{ name: 'o1', x: 0.3, y: 0.5, angle: 180, width: 0.01 }, { name: 'o2', x: 0.7, y: 0.5, angle: 0, width: 0.01 }],
      }[name])
      for (const i of doc.instances) r.instances[i.id] = { ...r.instances[i.id], ports: ports(i.id) ?? r.instances[i.id].ports }
      return r
    }
    const startDoc = (patch = {}) => ({
      tool: 'gdsfactory', name: 'd', chip: { size_x: 8, size_y: 4 },
      instances: [
        { id: 'S1', component: 'straight', params: {}, x: -3, y: 0, rotation: 0, mirror: false },
        { id: 'S2', component: 'straight', params: {}, x: 3, y: 0, rotation: 0, mirror: false },
        { id: 'S3', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false, ...patch },
      ],
      connections: [{ id: 'c1', kind: 'route', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: {} }],
    })
    const start = async (patch) => {
      overrides['/layout/build'] = (b) => json(world(b.doc))
      localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(startDoc(patch)))
      localStorage.setItem('qudes.layout.sideTab', 'connections') // (the right column's Connections tab)
      renderPage()
      await waitBuilt()
      fireEvent.click(screen.getByRole('button', { name: /^Connection S1.o2 to S2.o1/ }))
    }
    const lastConnections = () => lastBuild().connections.map((c) => `${c.id}: ${c.a.instance}.${c.a.port} -> ${c.b.instance}.${c.b.port}`)
    const dropS3 = () => {
      const el = document.querySelector('[data-component="S3"]')
      fireEvent.mouseDown(el, { button: 0, clientX: 100, clientY: 100 })
      fireEvent.mouseMove(window, { clientX: 112, clientY: 100 })
      fireEvent.mouseUp(window, { clientX: 112, clientY: 100 })
    }

    it('a component dropped on a route offers to go into it', async () => {
      await start()
      expect(screen.queryByText(/is on route c1/)).toBeNull()
      dropS3()
      expect(await screen.findByText('S3 is on route c1. Put it into the route?')).toBeInTheDocument()
    })

    it('Insert into the route divides the route at the component and snaps it onto the line', async () => {
      await start()
      dropS3()
      fireEvent.click(await screen.findByRole('button', { name: 'Insert into the route' }))
      await waitFor(() => expect(lastConnections()).toHaveLength(2), { timeout: 3000 })
      expect(lastConnections()).toEqual(['c1: S1.o2 -> S3.o1', 'c2: S3.o2 -> S2.o1'])
      const s3 = lastBuild().instances.find((i) => i.id === 'S3')
      expect(s3.y).toBeCloseTo(0, 1) // the route runs along y = 0.5 and the pins are already on it: it only slides sideways
      expect(s3.rotation).toBe(0)
      expect(screen.queryByText(/is on route/)).toBeNull()
    })

    it('Not now dismisses the offer and changes nothing', async () => {
      await start()
      dropS3()
      fireEvent.click(await screen.findByRole('button', { name: 'Not now' }))
      expect(screen.queryByText(/is on route/)).toBeNull()
      expect(lastConnections()).toEqual(['c1: S1.o2 -> S2.o1'])
    })

    it('a component far from the route is not offered', async () => {
      await start({ x: 0, y: 5 })
      const el = document.querySelector('[data-component="S3"]')
      fireEvent.mouseDown(el, { button: 0, clientX: 100, clientY: 100 })
      fireEvent.mouseMove(window, { clientX: 112, clientY: 300 })
      fireEvent.mouseUp(window, { clientX: 112, clientY: 300 })
      expect(screen.queryByText(/is on route/)).toBeNull()
    })

    it('the route has a panel for choosing the component and its pins', async () => {
      await start()
      fireEvent.click(screen.getByRole('button', { name: 'Insert a component…' }))
      const panel = screen.getByRole('group', { name: 'Insert a component into c1' })
      expect(within(panel).getByLabelText('Component to insert')).toHaveValue('S3') // the route's own ends are not offered
      expect(within(panel).getByLabelText('Pin toward the first end')).toHaveValue('o1') // the through pins, left one first
      expect(within(panel).getByLabelText('Pin toward the second end')).toHaveValue('o2')
      expect(within(panel).getByLabelText('Snap onto the route')).toBeChecked()
    })

    it('swapping the pins in the panel connects them the other way round', async () => {
      await start()
      fireEvent.click(screen.getByRole('button', { name: 'Insert a component…' }))
      fireEvent.change(screen.getByLabelText('Pin toward the first end'), { target: { value: 'o2' } })
      fireEvent.change(screen.getByLabelText('Pin toward the second end'), { target: { value: 'o1' } })
      fireEvent.click(screen.getByRole('button', { name: 'Insert' }))
      await waitFor(() => expect(lastConnections()).toHaveLength(2), { timeout: 3000 })
      expect(lastConnections()).toEqual(['c1: S1.o2 -> S3.o2', 'c2: S3.o1 -> S2.o1'])
      expect(lastBuild().instances.find((i) => i.id === 'S3').rotation).toBe(180) // turned to run the other way along the route
    })

    it('without snapping the component stays where it is', async () => {
      await start({ x: 1, y: 2 })
      fireEvent.click(screen.getByRole('button', { name: 'Insert a component…' }))
      fireEvent.click(screen.getByLabelText('Snap onto the route'))
      fireEvent.click(screen.getByRole('button', { name: 'Insert' }))
      await waitFor(() => expect(lastConnections()).toHaveLength(2), { timeout: 3000 })
      const s3 = lastBuild().instances.find((i) => i.id === 'S3')
      expect([s3.x, s3.y, s3.rotation]).toEqual([1, 2, 0])
    })

    it('a locked component is not moved: the reason is given and the route is left alone', async () => {
      await start({ locked: true })
      fireEvent.click(screen.getByRole('button', { name: 'Insert a component…' }))
      fireEvent.click(screen.getByRole('button', { name: 'Insert' }))
      expect(await screen.findByText(/S3 is locked/)).toBeInTheDocument()
      expect(lastConnections()).toEqual(['c1: S1.o2 -> S2.o1'])
    })

    it('one Undo puts the route back as it was', async () => {
      await start()
      fireEvent.click(screen.getByRole('button', { name: 'Insert a component…' }))
      fireEvent.click(screen.getByRole('button', { name: 'Insert' }))
      await waitFor(() => expect(lastConnections()).toHaveLength(2), { timeout: 3000 })
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await waitFor(() => expect(lastConnections()).toEqual(['c1: S1.o2 -> S2.o1']), { timeout: 3000 })
      expect(lastBuild().instances.find((i) => i.id === 'S3').x).toBe(0)
    })

    it('there is nothing to insert when no other component has two free pins', async () => {
      localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({ ...startDoc(), instances: startDoc().instances.slice(0, 2) }))
      overrides['/layout/build'] = (b) => json(world(b.doc))
      renderPage()
      await waitBuilt()
      showTab('Connections')
      fireEvent.click(screen.getByRole('button', { name: /^Connection S1.o2 to S2.o1/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Insert a component…' }))
      expect(await screen.findByText(/Add a component with two free pins/)).toBeInTheDocument()
    })

    it('before the build has finished it says so and opens the panel once the build is in', async () => {
      let release
      const held = new Promise((r) => (release = r))
      overrides['/layout/build'] = async (b) => {
        await held
        return json(world(b.doc))
      }
      localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(startDoc()))
      localStorage.setItem('qudes.layout.sideTab', 'connections')
      renderPage()
      fireEvent.click(screen.getByRole('button', { name: /^Connection S1.o2 to S2.o1/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Insert a component…' }))
      expect(await screen.findByText(/still building/)).toBeInTheDocument()
      expect(screen.queryByText(/Add a component with two free pins/)).toBeNull()
      release()
      const panel = await screen.findByRole('group', { name: 'Insert a component into c1' }, { timeout: 3000 })
      expect(within(panel).getByLabelText('Component to insert')).toHaveValue('S3')
      expect(screen.queryByText(/still building/)).toBeNull()
    })
  })

  it('a single chip has Ground fillets too: its corners are picked without a chip and rounded as entries without one', async () => {
    overrides['/layout/ground_corners'] = () => json({ corners: [{ at: [0.1, 0.2], kind: 'cut', wedge: [[0.1, 0.2], [0.11, 0.2], [0.1, 0.21]] }] })
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
      tool: 'gdsfactory', name: 'd', chip: { size_x: 4, size_y: 4 }, connections: [],
      instances: [{ id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false }],
    }))
    renderPage()
    await waitBuilt()
    showTab('Ground')
    const panel = screen.getByRole('region', { name: 'Ground fillets' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Pick corners' }))
    await waitFor(() => expect(calls.some((c) => c.path === '/layout/ground_corners')).toBe(true), { timeout: 3000 })
    expect(calls.find((c) => c.path === '/layout/ground_corners').body.chip).toBeNull()
    fireEvent.mouseDown(await screen.findByRole('button', { name: 'Corner at 0.10000,0.20000' }), { button: 0 })
    fireEvent.click(within(panel).getByRole('button', { name: 'Apply to 1 corner' }))
    await waitFor(() => expect(lastBuild().ground_fillets).toEqual([{ id: 'GF1', radius: 0.005, at: [0.1, 0.2] }]), { timeout: 3000 })
  })

  describe('smart measure sets a parameter', () => {
    const at = (x, y, extra = {}) => {
      const wrap = document.querySelector('.layout-canvas')
      const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
      const [w, h] = wrap.dataset.size.split(',').map(Number)
      return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0, ...extra }
    }
    const click = (x, y, extra) => {
      const svg = screen.getByRole('img', { name: 'Layout preview' })
      fireEvent.mouseDown(svg, at(x, y, extra))
      fireEvent.mouseUp(window, at(x, y, extra))
    }
    const rulerParams = () => calls.filter((c) => c.path === '/layout/ruler_params')

    // the mocked component S1 is drawn as the unit square; its parameter length is 10 and 0.1 mm of ruler per unit of it
    const setup = async () => {
      overrides['/layout/ruler_params'] = (b) => json({ instance: b.instance, params: [{ name: 'length', index: null, value: 10, unit: '', rate: 0.1, d0: [0, 0], d1: [0.1, 0] }] })
      renderPage()
      await addComponents('straight')
      await waitBuilt()
      fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
      click(0, 0.5) // the left side of the square
      click(1, 0.5, { shiftKey: true }) // its right side
      fireEvent.doubleClick(await waitFor(() => {
        const l = document.querySelector('[data-ruler-label="0"]')
        expect(l).toBeInTheDocument()
        return l
      }))
    }

    it('asks the backend which parameters of the component under the ruler change it', async () => {
      await setup()
      await screen.findByRole('radio', { name: /S1: length/ })
      expect(rulerParams()).toHaveLength(1)
      expect(rulerParams()[0].body).toMatchObject({ instance: 'S1', points: [[0, 0.5], [1, 0.5]] })
      expect(rulerParams()[0].body.doc.instances[0].id).toBe('S1')
    })

    it('typing a length sets the parameter in the design, which is then rebuilt', async () => {
      await setup()
      fireEvent.click(await screen.findByRole('radio', { name: /S1: length/ }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '1500' } }) // 0.5 mm longer = 5 more units
      expect(screen.getByText('10 → 15')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      await waitFor(() => expect(lastBuild().instances[0].params.length).toBe(15), { timeout: 3000 })
    })

    it('a ruler to a route offers the route\'s lengths too, and sets one on the connection', async () => {
      // S1 is the unit square, the route c1 (S1 to S2) a square from x = 2 to 3: a lead of the route moves its far side
      const sq = (component, x0) => ({ ...shape(component), polygons: [[[[x0, 0], [x0 + 1, 0], [x0 + 1, 1], [x0, 1], [x0, 0]]]] })
      overrides['/layout/build'] = (b) => {
        const r = builtResult(b.doc)
        return json({ ...r, design: { ...r.design, shapes: [sq('S1', 0), sq('c1_route', 2)] } })
      }
      overrides['/layout/ruler_params'] = (b) => json({
        instance: b.instance,
        params: b.instance === 'c1_route' ? [{ name: 'end_lead', index: null, value: 40, unit: 'um', rate: 0.001, d0: [0, 0], d1: [0.001, 0] }] : [],
      })
      localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
        tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 },
        instances: [
          { id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
          { id: 'S2', component: 'straight', params: {}, x: 3, y: 0, rotation: 0, mirror: false },
        ],
        connections: [{ id: 'c1', kind: 'route', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: { end_lead: '40um' } }],
      }))
      renderPage()
      await waitBuilt()
      fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
      click(0, 0.5) // the left side of S1
      click(2, 0.5, { shiftKey: true }) // the route's near side
      fireEvent.doubleClick(await waitFor(() => {
        const l = document.querySelector('[data-ruler-label="0"]')
        expect(l).toBeInTheDocument()
        return l
      }))
      fireEvent.click(await screen.findByRole('radio', { name: /c1_route: end_lead/ }))
      const asked = rulerParams().find((c) => c.body.instance === 'c1_route').body
      expect(Object.keys(asked.poses).sort()).toEqual(['S1', 'S2']) // where the build put the route's ends
      fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '2100' } }) // 100 um longer
      expect(screen.getByText('40 → 140 um')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      await waitFor(() => expect(lastBuild().connections[0].params.end_lead).toBe('140um'), { timeout: 3000 })
    })

    it('one Undo puts the parameter back', async () => {
      await setup()
      fireEvent.click(await screen.findByRole('radio', { name: /S1: length/ }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '1500' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      await waitFor(() => expect(lastBuild().instances[0].params.length).toBe(15), { timeout: 3000 })
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await waitFor(() => expect(lastBuild().instances[0].params.length).toBeUndefined(), { timeout: 3000 })
    })
  })


  describe('short to ground', () => {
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
    // the build reports each termination as done, 6 um of gap: what the backend answers when the end was found
    const answering = (ok = true) => {
      overrides['/layout/build'] = (b) => {
        const r = builtResult(b.doc)
        for (const i of b.doc.instances) r.instances[i.id] = { ...r.instances[i.id], rotation: i.rotation } // the pose the backend reports
        return json({ ...r, terminations: (b.doc.terminations ?? []).map((t) => ({ id: t.id, instance: t.instance, ok, error: ok ? null : 'No trace end found there.', gap: 0.006, width: 0.01, method: t.method })) })
      }
    }
    const terminate = async (x, y, way) => {
      const button = screen.getByRole('button', { name: 'Terminate end' })
      if (button.getAttribute('aria-pressed') !== 'true') fireEvent.click(button)
      click(x, y)
      fireEvent.click(within(screen.getByRole('form', { name: 'Terminate end' })).getByRole('radio', { name: way }))
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    }
    const start = async (patch = {}) => {
      answering()
      localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({
        tool: 'metal', name: 'd', chip: { size_x: 8, size_y: 4 },
        instances: [{ id: 'S1', component: 'straight', params: {}, x: 0, y: 0, rotation: 0, mirror: false, ...patch }],
        connections: [],
      }))
      renderPage()
      await waitBuilt()
    }

    it('terminating an end adds a termination to the design: a point on that end in the component frame, and the way', async () => {
      await start()
      await terminate(1, 0.5, /extend the trace/)
      await waitFor(() => expect(lastBuild().terminations).toBeDefined(), { timeout: 3000 })
      expect(lastBuild().terminations).toEqual([{ id: 't1', instance: 'S1', hint: [1, 0.5], method: 'extend' }])
    })

    it('the point follows a component that is moved and turned', async () => {
      await start({ x: 2, y: 1, rotation: 90 })
      await terminate(1, 0.5, /bring the ground/)
      await waitFor(() => expect(lastBuild().terminations).toBeDefined(), { timeout: 3000 })
      const [hx, hy] = lastBuild().terminations[0].hint
      expect(hx).toBeCloseTo(-0.5) // the world point (1, 0.5) seen from a component at (2, 1) turned 90 degrees
      expect(hy).toBeCloseTo(1)
      expect(lastBuild().terminations[0].method).toBe('ground')
    })

    it('the selected component lists its terminations with what each changed, and the method can be switched', async () => {
      await start()
      await terminate(1, 0.5, /extend the trace/)
      fireEvent.click(await screen.findByRole('button', { name: /^S1$/ }))
      const group = await screen.findByRole('group', { name: 'Short to ground on S1' })
      expect(await within(group).findByText('adds 6.0 µm of trace')).toBeInTheDocument()
      fireEvent.change(within(group).getByLabelText('Method of t1'), { target: { value: 'ground' } })
      await waitFor(() => expect(lastBuild().terminations[0].method).toBe('ground'), { timeout: 3000 })
      expect(await within(group).findByText('no trace added')).toBeInTheDocument()
    })

    it('a short that could not be made says why, on the component', async () => {
      await start()
      answering(false)
      await terminate(1, 0.5, /extend the trace/)
      fireEvent.click(await screen.findByRole('button', { name: /^S1$/ }))
      expect(await screen.findByText('No trace end found there.')).toBeInTheDocument()
    })

    it('Remove opens the end again; one Undo brings the short back', async () => {
      await start()
      await terminate(1, 0.5, /extend the trace/)
      fireEvent.click(await screen.findByRole('button', { name: /^S1$/ }))
      fireEvent.click(await screen.findByRole('button', { name: 'Remove termination t1' }))
      await waitFor(() => expect(lastBuild().terminations).toBeUndefined(), { timeout: 3000 })
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await waitFor(() => expect(lastBuild().terminations).toHaveLength(1), { timeout: 3000 })
    })

    it('choosing Open to ground at a shorted end takes the short away; elsewhere it says there is none', async () => {
      await start()
      await terminate(1, 0.5, /extend the trace/)
      await waitFor(() => expect(lastBuild().terminations).toHaveLength(1), { timeout: 3000 })
      await terminate(1, 0.5, /Open to ground/)
      await waitFor(() => expect(lastBuild().terminations).toBeUndefined(), { timeout: 3000 })
      await terminate(0, 0, /Open to ground/)
      expect(await screen.findByText('There is no short to ground at that end.')).toBeInTheDocument()
    })

    it('terminating the same end again only changes how', async () => {
      await start()
      await terminate(1, 0.5, /extend the trace/)
      await waitFor(() => expect(lastBuild().terminations).toHaveLength(1), { timeout: 3000 })
      await terminate(1, 0.5, /bring the ground/)
      await waitFor(() => expect(lastBuild().terminations[0].method).toBe('ground'), { timeout: 3000 })
      expect(lastBuild().terminations).toHaveLength(1)
    })

    it('is saved and sent with the design', async () => {
      await start()
      await terminate(1, 0.5, /extend the trace/)
      await waitFor(() => expect(lastBuild().terminations).toHaveLength(1), { timeout: 3000 })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(calls.find((c) => c.path === '/layout/save')).toBeDefined(), { timeout: 3000 })
      expect(calls.find((c) => c.path === '/layout/save').body.doc.terminations).toHaveLength(1)
    })
  })

  it('chip size and name go into the document', async () => {
    renderPage()
    await addComponents('straight')
    fireEvent.change(screen.getByLabelText('Chip width'), { target: { value: '7' } })
    fireEvent.change(screen.getByPlaceholderText('untitled'), { target: { value: 'my_chip' } })
    await waitFor(() => expect(buildCalls().at(-1)?.body.doc).toMatchObject({ name: 'my_chip', chip: { size_x: 7, size_y: 3 } }), { timeout: 3000 }) // no foundry: 5 x 3 mm to start with
  })

  // --- undo ---
  const undoBtn = () => screen.getByRole('button', { name: 'Undo' })
  const redoBtn = () => screen.getByRole('button', { name: 'Redo' })

  it('Undo is disabled until something has been changed', () => {
    renderPage()
    expect(undoBtn()).toBeDisabled()
    expect(redoBtn()).toBeDisabled()
  })

  it('undoes and redoes adding a component', async () => {
    renderPage()
    await addComponents('straight')
    expect(screen.getByRole('region', { name: 'Properties of S1' })).toBeInTheDocument()
    fireEvent.click(undoBtn())
    expect(screen.queryByRole('region', { name: 'Properties of S1' })).toBeNull()
    expect(redoBtn()).toBeEnabled()
    fireEvent.click(redoBtn())
    expect(screen.getByRole('region', { name: 'Properties of S1' })).toBeInTheDocument()
  })

  it('typing in a field is one step, and Ctrl+Z undoes it', async () => {
    renderPage()
    const width = screen.getByLabelText('Chip width')
    fireEvent.change(width, { target: { value: '7' } })
    fireEvent.change(width, { target: { value: '75' } })
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByLabelText('Chip width')).not.toHaveValue(7)
    expect(screen.getByLabelText('Chip width')).not.toHaveValue(75)
    expect(undoBtn()).toBeDisabled()
  })

  it('Lock fixes the position and orientation of a component until it is unlocked', async () => {
    renderPage()
    await addComponents('straight')
    const x = screen.getByLabelText(/x \(mm\)/)
    expect(x).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Lock S1' }))
    expect(screen.getByLabelText(/x \(mm\)/)).toBeDisabled()
    expect(screen.getByLabelText(/y \(mm\)/)).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Unlock S1' })).toHaveAttribute('aria-pressed', 'true')
    await waitBuilt()
    expect(lastBuild().instances[0]).toMatchObject({ id: 'S1', locked: true })
    fireEvent.click(screen.getByRole('button', { name: 'Unlock S1' }))
    expect(screen.getByLabelText(/x \(mm\)/)).toBeEnabled()
  })

  it('Duplicate adds a copy with the same parameters, selects it, and one Undo removes it', async () => {
    renderPage()
    await addComponents('straight')
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate S1' }))
    expect(screen.getByRole('region', { name: 'Properties of S2' })).toBeInTheDocument()
    await waitBuilt()
    expect(lastBuild().instances.map((i) => i.id)).toEqual(['S1', 'S2'])
    expect(lastBuild().instances[1]).toMatchObject({ component: 'straight', x: 0.3, y: -0.3 })
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.queryByRole('region', { name: 'Properties of S2' })).toBeNull()
  })

  describe('design rule check', () => {
    // Run DRC checks against the design's foundry: a made-up profile, picked next to Run DRC (no foundry: nothing to check)
    beforeEach(() => setFoundries([{ id: 'example', label: 'Example', chip: { size_x: 6, size_y: 6 } }]))
    afterEach(() => setFoundries([]))
    const renderForFoundry = () => {
      renderPage()
      fireEvent.change(screen.getByRole('combobox', { name: 'Foundry' }), { target: { value: 'example' } })
    }
    const drcCalls = () => calls.filter((c) => c.path === '/drc/check/design')
    const found = (markers = [VIOLATION]) => {
      overrides.drcResult = { markers, rules: [{ id: 'MET.W.1', name: 'Metal width', severity: 'error', count: markers.length, skipped: null }],
        counts: { error: markers.length, warning: 0 }, truncated: false, layers: ['1/0', '1/1'], elapsed_s: 0.02 }
    }
    // A check waits for a build (a real 350 ms debounce, then the page renders the result) and then for the DRC result;
    // on a loaded machine that takes a while. No wait gives up before the test does (WAIT within TEST), so the outcome
    // depends only on what the page does, not on how fast it renders.
    const WAIT = 20_000
    const TEST = 60_000
    const runDrc = async () => {
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run DRC' })).toBeEnabled(), { timeout: WAIT })
      // The build's answer enables Run DRC in one render, and that render's effect (a new build clears the DRC result)
      // runs a moment later; under load a click can come in between and its result is then cleared. React runs pending
      // effects before any synchronous update, so make one first (type in the library search and clear it again).
      const search = screen.getByRole('searchbox', { name: 'Search components' })
      fireEvent.change(search, { target: { value: ' ' } })
      fireEvent.change(search, { target: { value: '' } })
      fireEvent.click(screen.getByRole('button', { name: 'Run DRC' }))
    }

    it('is off until something is built, and nothing runs by itself', async () => {
      renderForFoundry()
      await addComponents('straight')
      expect(screen.getByRole('button', { name: 'Run DRC' })).toBeDisabled() // nothing built yet
      await waitBuilt()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run DRC' })).toBeEnabled())
      expect(screen.queryByTestId('drc-summary')).toBeNull() // no result box before a check
      expect(drcCalls()).toHaveLength(0)
      expect(screen.getByRole('button', { name: 'Run DRC' }).closest('.layout-actionbar')).not.toBeNull()
      expect(screen.getByRole('button', { name: 'Run DRC' }).closest('.layout-actionbar')).toBe(screen.getByRole('button', { name: 'Save' }).closest('.layout-actionbar'))
    })

    it('Run DRC checks the built design, lists the violation and draws it on the canvas', async () => {
      found()
      renderForFoundry()
      await screen.findByRole('button', { name: /straight/ }, { timeout: WAIT })
      await addComponents('straight')
      await runDrc()
      expect(await screen.findByText('1 error', {}, { timeout: WAIT })).toBeInTheDocument()
      expect(drcCalls()).toHaveLength(1)
      expect(drcCalls()[0].body.design.shapes).toHaveLength(1)
      expect(drcCalls()[0].body).not.toHaveProperty('deck') // the rules are the backend's
      expect(screen.getAllByTestId('drc-marker')).toHaveLength(1)
      fireEvent.click(screen.getByText(/Width 0.5 um is below 2 um/))
      expect(screen.getByTestId('drc-marker')).toHaveClass('focus')
    }, TEST)

    it('Highlight on canvas hides the errors (still listed); one clicked in the list is still drawn', async () => {
      localStorage.removeItem('qudes.drc.highlightErrors')
      found()
      renderForFoundry()
      await screen.findByRole('button', { name: /straight/ }, { timeout: WAIT })
      await addComponents('straight')
      await runDrc()
      await screen.findByText('1 error', {}, { timeout: WAIT })
      expect(screen.getAllByTestId('drc-marker')).toHaveLength(1)
      fireEvent.click(screen.getByRole('checkbox', { name: 'Errors (1)' }))
      expect(screen.queryAllByTestId('drc-marker')).toHaveLength(0)
      expect(screen.getByText(/Width 0.5 um is below 2 um/)).toBeInTheDocument()
      fireEvent.click(screen.getByText(/Width 0.5 um is below 2 um/))
      expect(screen.getByTestId('drc-marker')).toHaveClass('focus')
      fireEvent.click(screen.getByRole('checkbox', { name: 'Errors (1)' }))
      expect(screen.getAllByTestId('drc-marker')).toHaveLength(1)
      localStorage.removeItem('qudes.drc.highlightErrors')
    }, TEST)

    it('a new build makes the result stale: markers are removed until DRC is run again', async () => {
      found()
      renderForFoundry()
      await screen.findByRole('button', { name: /straight/ }, { timeout: WAIT })
      await addComponents('straight')
      await runDrc()
      await screen.findByText('1 error', {}, { timeout: WAIT })
      const before = buildCalls().length
      showTab('Components')
      fireEvent.change(within(screen.getByRole('region', { name: 'Properties of S1' })).getByLabelText('length'), { target: { value: '500' } })
      await waitFor(() => expect(buildCalls().length).toBeGreaterThan(before), { timeout: WAIT })
      await waitFor(() => expect(screen.queryAllByTestId('drc-marker')).toHaveLength(0), { timeout: WAIT })
      showTab('Ground')
      expect(screen.queryByTestId('drc-summary')).toBeNull()
    }, TEST)

    it('a rules file the backend cannot use shows the reason', async () => {
      overrides['/drc/check/design'] = () => json({ detail: 'The DRC rules in x.json cannot be used: nope' }, 400)
      renderForFoundry()
      await addComponents('straight')
      await runDrc()
      expect(await screen.findByText(/cannot be used: nope/)).toBeInTheDocument()
    })
  })

})
