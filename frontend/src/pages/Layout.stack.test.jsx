import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout.jsx'
import designState from '../state/designState.js'
import { setFoundries } from '../utils/foundry.js'

// Design tab with a stack of chips (flip chip, flip chip on an interposer): one tab for each chip, each drawn in its own frame with
// the others seen through it (x-ray), components added to the chip being designed, bumps and hardstops put down on the canvas, and a
// 3D view of the whole assembly. The backend is faked at fetch level; stackDoc.test.js and the backend tests have the geometry.

const TOOLS = { metal: { label: 'Qiskit Metal', available: true, version: 'qiskit-metal 0.8', note: null } }
const LIBRARY = {
  tool: 'metal',
  components: [{ name: 'launcher', category: 'Waveguides', doc: '', params: [] }],
  route_params: [],
}

// every size of a stack is the user's (none built in); illustrative ones: a 12 µm gap, 34 µm UBM squares, a 120 µm hardstop clearance
const STACK = [
  { id: 'chip1', name: 'Qubit chip', size_x: 5, size_y: 3, thickness: 0.5, material: 'silicon', flipped: false, dx: 0, dy: 0, gap: 0 },
  { id: 'chip2', name: '', size_x: 4, size_y: 2.4, thickness: 0.5, material: 'silicon', flipped: true, dx: 0.5, dy: 0, gap: 0.012 },
]
// A made-up foundry profile (utils/foundry.js) the designs here are made for: its presets, and its bump rules (a 25 µm gap,
// 250 µm corner zones).
const EXAMPLE = {
  id: 'example',
  label: 'Example',
  chip: { size_x: 6, size_y: 6 },
  presets: {
    single: [{ size_x: 6, size_y: 6, thickness: 0.5 }],
    flip: [{ size_x: 6, size_y: 6, thickness: 0.5 }, { size_x: 5, size_y: 5, thickness: 0.5 }],
  },
  bump_rules: { min_gap_um: 25, corner_zone_um: 250 },
}
const stackedDoc = (extra = {}) => ({
  tool: 'metal', name: 'flip', foundry: 'example', chip: { size_x: 5, size_y: 3 }, stack: STACK, bump_pads: { middle: 0.034 }, hardstop_clearance: 0.12,
  instances: [
    { id: 'Q1', component: 'launcher', params: {}, x: 0, y: 0, rotation: 0, mirror: false, chip: 'chip1' },
    { id: 'L2', component: 'launcher', params: {}, x: 1, y: 0.5, rotation: 0, mirror: false, chip: 'chip2' },
  ],
  connections: [],
  ...extra,
})

// the Component Builder's place: shows where the page sent it
function BuilderUrl() {
  return <p data-testid="builder-url">{useLocation().search}</p>
}

const square = (x0, y0, x1, y1) => [[[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]]

function built(doc) {
  const stack = doc.stack ?? []
  const level = (i) => ({ z_bottom: i * 0.5, z_top: i * 0.5 + 0.5, z_face: i * 0.5 + (stack[i]?.flipped ? 0 : 0.5) })
  return {
    ok: true,
    design: {
      bounds: [-2.5, -1.5, 2.5, 1.5],
      chips: stack.map((c, i) => ({
        name: c.id, label: c.name, size: [c.size_x, c.size_y], offset: [c.dx, c.dy], flipped: c.flipped, thickness: c.thickness, material: c.material,
        bounds: [-c.size_x / 2, -c.size_y / 2, c.size_x / 2, c.size_y / 2], ...level(i),
      })),
      ground: stack.map((c) => ({ chip: c.id, layer: 1, polygons: square(-1, -1, 1, 1) })),
      shapes: doc.instances.map((i) => ({ id: i.id, component: i.id, element: 'a', subtract: false, helper: false, chip: i.chip ?? 'chip1', polygons: square(0, 0, 1, 1) })),
      components: doc.instances.map((i) => ({ name: i.id })),
      fixtures: (doc.fixtures ?? []).map((f) => ({ ...f, z_bottom: 0, z_top: 0.012 })),
    },
    instances: Object.fromEntries(doc.instances.map((i) => [i.id, { x: i.x, y: i.y, rotation: 0, mirror: false, placed_by: null, ports: [{ name: 'tie', x: i.x, y: i.y, angle: 0, width: 0.01 }] }])),
    errors: {},
    connections: [],
    script: '',
  }
}

// GET /layout/stack-parts with no IndiumBump / HardStop drawn (the default here)
const NO_PARTS = {
  bump: { size: null, shape: null, ubm: null, layers: { bump: 71, underbump: 72 }, extras: [], exists: false, defined: false },
  hardstop: { size: null, shape: null, clearance: null, extras: [], exists: false, defined: false },
  notes: [],
}

describe('Design page with a stack of chips', () => {
  let calls
  let parts // what GET /layout/stack-parts answers
  let gate = null // a promise the build waits for: a slow engine
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('qudes.layout.sideTab', 'stack') // the right column's Chip stack tab
    designState.result = null
    calls = []
    gate = null
    parts = NO_PARTS
    setFoundries([EXAMPLE])
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    globalThis.fetch = vi.fn(async (url, opts) => {
      const path = String(url).replace(/^\/api/, '')
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ path, body })
      if (path.startsWith('/layout/tools')) return json(TOOLS)
      if (path.startsWith('/layout/library/')) return json(LIBRARY)
      if (path === '/layout/stack-parts') return json(parts)
      if (path === '/layout/build') {
        if (gate) await gate
        return json(built(body.doc))
      }
      if (path === '/layout/sensitivity') return json({ instance: body.instance, seconds: 0, partial: false, note: null, params: [] })
      if (path === '/drc/check/design') return json({ markers: [], rules: [], counts: { error: 0, warning: 0 }, truncated: false, layers: [], elapsed_s: 0 })
      if (path === '/layout/pick-save') return json({ path: 'C:/q/flip.design.json', directory: 'C:/q', name: 'flip' })
      if (path === '/layout/save') return json({ script_path: 'C:/q/flip_chip1.py', document_path: 'C:/q/flip.design.json', chip_scripts: { chip1: 'C:/q/flip_chip1.py', chip2: 'C:/q/flip_chip2.py' }, stack_script: 'C:/q/flip.py' })
      if (path === '/design/load') return json({ ok: true, script_path: body.path, log: '', design: { shapes: [], chips: [], ground: [], components: [] } })
      return json({ detail: `unexpected ${path}` }, 404)
    })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    setFoundries([])
  })

  const seed = (doc) => localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(doc))
  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/design']}>
        <Routes>
          <Route path="/design" element={<Layout />} />
          <Route path="/simulate" element={<p>simulate page</p>} />
        </Routes>
      </MemoryRouter>,
    )
  const lastBuild = () => calls.filter((c) => c.path === '/layout/build').at(-1).body.doc
  const drawn = () => [...document.querySelectorAll('[data-component]')].map((e) => e.dataset.component)
  const tab = (name) => screen.getByRole('tab', { name: new RegExp(name) })
  const ready = async () => {
    await screen.findByRole('tab', { name: /Qubit chip/ })
    await waitFor(() => expect(drawn().length).toBeGreaterThan(0), { timeout: 3000 })
  }
  const boxOn = () => {
    const wrap = document.querySelector('.layout-canvas')
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    wrap.getBoundingClientRect = () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 })
  }
  const worldPoint = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    const mx = wrap.dataset.mirrored ? -1 : 1
    return { clientX: (mx * x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const press = (p) => {
    fireEvent.mouseDown(document.querySelector('.layout-canvas svg'), p)
    fireEvent.mouseUp(window, p)
  }
  const dragBox = (a, b, keys = {}) => {
    fireEvent.mouseDown(document.querySelector('.layout-canvas svg'), { ...a, ...keys })
    fireEvent.mouseMove(window, b)
    fireEvent.mouseUp(window, b)
  }
  const kind = (name) => fireEvent.click(screen.getByRole('radio', { name: new RegExp(name) }))
  const oneAtATime = () => fireEvent.click(screen.getByRole('button', { name: /One at a time/ }))
  // the size and shape of new ones, typed in the panel (µm): nothing is filled in
  const sizes = (um, shape) => {
    fireEvent.change(screen.getByRole('combobox', { name: 'Shape of new ones' }), { target: { value: shape } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Size of new ones' }), { target: { value: String(um) } })
  }
  // a grid's spacing, distance from the edge and gap to the structures (µm)
  const gridSizes = (pitch, margin, clearance) => {
    for (const [name, v] of [['Center spacing x', pitch], ['Center spacing y', pitch], ['Distance from edge', margin], ['Gap to structures', clearance]]) {
      fireEvent.change(screen.getByRole('textbox', { name }), { target: { value: String(v) } })
    }
  }

  it('has a tab for each chip, the top of the stack first, and designs the bottom chip to begin with', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    const tabs = screen.getAllByRole('tab').filter((t) => !t.classList.contains('layout-side-tab')).map((t) => t.textContent.trim())
    expect(tabs).toEqual(['Level 2', 'Level 1 · Qubit chip']) // called by level, top first; a name of its own after it
    expect(tab('Qubit chip')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByLabelText('Chip width')).toBeNull() // the sizes are the chips' own, in the stack panel
  })

  it('shows only the components of the chip being designed, with the other chip seen through it', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    expect(drawn()).toEqual(['Q1'])
    const xray = document.querySelector('[data-testid="xray"]')
    expect(xray).toHaveAttribute('data-chip', 'chip2')
    // chip2 is flipped and offset by 0.5: its square 0..1 seen from chip1 is at x = -0.5 .. 0.5 -> [0.5 - x]
    const d = xray.querySelector('.lc-xray-metal').getAttribute('d')
    for (const corner of ['-0.5 0', '0.5 0', '0.5 1', '-0.5 1']) expect(d).toContain(corner)
    fireEvent.click(tab('Level 2'))
    await waitFor(() => expect(drawn()).toEqual(['L2']))
    expect(document.querySelector('[data-testid="xray"]')).toHaveAttribute('data-chip', 'chip1')
    expect(tab('Level 2')).toHaveAttribute('aria-selected', 'true')
  })

  it('the x-ray can be switched off', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('checkbox', { name: /X-ray/ }))
    expect(document.querySelector('[data-testid="xray"]')).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: /X-ray/ }))
    expect(document.querySelector('[data-testid="xray"]')).not.toBeNull()
  })

  it('a component from the library goes on the chip being designed', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.click(tab('Level 2'))
    fireEvent.click(await screen.findByRole('button', { name: /^\s*launcher$/ }))
    await waitFor(() => expect(lastBuild().instances.at(-1)).toMatchObject({ id: 'L1', chip: 'chip2' }))
  })

  it('selecting a component in the list brings its chip up, and a component can be moved to another chip', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('tab', { name: /^Components/ }))
    fireEvent.click(within(screen.getByRole('region', { name: 'Components in the design' })).getByRole('button', { name: /L2/ }))
    await waitFor(() => expect(tab('Level 2')).toHaveAttribute('aria-selected', 'true'))
    fireEvent.change(screen.getByRole('combobox', { name: 'On chip' }), { target: { value: 'chip1' } })
    await waitFor(() => expect(lastBuild().instances.find((i) => i.id === 'L2').chip).toBe('chip1'))
  })

  it('a stack starts from a preset: a single chip becomes a flip chip with its components on the bottom chip', async () => {
    seed({ tool: 'metal', name: 'flip', foundry: 'example', chip: { size_x: 5, size_y: 3 }, instances: [{ id: 'Q1', component: 'launcher', params: {}, x: 0, y: 0, rotation: 0, mirror: false }], connections: [] })
    renderPage()
    expect(screen.queryByRole('tab', { name: /^Level/ })).toBeNull() // no chip tabs
    fireEvent.change(await screen.findByRole('combobox', { name: 'Stack preset' }), { target: { value: 'flip' } })
    await screen.findByRole('tab', { name: /Level 2/ })
    await waitFor(() => expect(lastBuild().stack).toHaveLength(2))
    expect(lastBuild().stack[1]).toMatchObject({ flipped: true, thickness: 0.5, gap: null }) // the foundry's thickness; the gap is the user's
    expect(screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('note', { name: 'Chip sizes to set' })).toHaveTextContent('To set: Level 2 gap.')
    expect(lastBuild().instances[0].chip).toBe('chip1')
    // the box shows the kind of stack it is now, not a count to pick from
    const box = screen.getByRole('combobox', { name: 'Stack preset' })
    expect(box).toHaveDisplayValue('Flip chip (2 chips)')
    // the design's foundry profile: a single chip or a flip chip - no other stack - and its flip chip is 6 x 6 under 5 x 5 mm
    expect([...box.options].map((o) => o.textContent)).toEqual(['Single chip', 'Flip chip (2 chips)'])
    expect(lastBuild().stack.map((c) => [c.size_x, c.size_y])).toEqual([[6, 6], [5, 5]])
  })

  it('the foundry is picked next to Run DRC: No foundry sets the number of chips, a foundry profile its own stacks', async () => {
    seed({ tool: 'metal', name: 'free', foundry: 'example', chip: { size_x: 5, size_y: 5 }, instances: [{ id: 'Q1', component: 'launcher', params: {}, x: 0, y: 0, rotation: 0, mirror: false }], connections: [] })
    renderPage()
    const foundry = await screen.findByRole('combobox', { name: 'Foundry' })
    expect(foundry).toHaveValue('example')
    expect([...foundry.options].map((o) => o.textContent)).toEqual(['Example', 'No foundry'])
    fireEvent.change(foundry, { target: { value: 'none' } })
    expect(screen.getByRole('button', { name: /Run DRC/ })).toBeDisabled() // nothing to check against
    expect(screen.queryByRole('combobox', { name: 'Stack preset' })).toBeNull()
    const chips = screen.getByRole('spinbutton', { name: 'Chips in the stack' })
    expect(chips).toHaveValue(1)
    fireEvent.change(chips, { target: { value: '3' } })
    await waitFor(() => expect(lastBuild().stack).toHaveLength(3))
    expect(lastBuild().foundry).toBe('none')
    expect(lastBuild().stack.map((c) => c.flipped)).toEqual([false, true, false])
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Chips in the stack' }), { target: { value: '1' } })
    await waitFor(() => expect(lastBuild().stack).toBeUndefined())
    // back to the foundry profile: its stacks again
    fireEvent.change(screen.getByRole('combobox', { name: 'Foundry' }), { target: { value: 'example' } })
    expect(screen.getByRole('combobox', { name: 'Stack preset' })).toHaveDisplayValue('Single chip')
  })

  it('edits a chip: its thickness, which way it faces, where it sits', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 thickness' }), { target: { value: '0.3' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'chip2 face down' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 offset x' }), { target: { value: '0.25' } })
    await waitFor(() => expect(lastBuild().stack[1]).toMatchObject({ thickness: 0.3, flipped: false, dx: 0.25 }))
    // the gap sits between the two chips' cards: the bottom chip rests on nothing, so it has none of its own
    expect(screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' })).toHaveValue('12') // µm: the bump height
    expect(screen.queryByRole('textbox', { name: /Gap between chip1/ })).toBeNull()
    expect(screen.getByText(/12 µm above Level 1 · Qubit chip/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' }), { target: { value: '25' } })
    await waitFor(() => expect(lastBuild().stack[1].gap).toBeCloseTo(0.025, 6))
  })

  it('a bad number is not stored', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    const box = screen.getByRole('textbox', { name: 'chip2 width' })
    fireEvent.change(box, { target: { value: '-3' } })
    fireEvent.change(box, { target: { value: 'x' } })
    expect(JSON.parse(localStorage.getItem('qudes.layout.doc.v1')).stack[1].size_x).toBe(4)
  })

  it('removing a chip takes its components with it', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Remove chip2' }))
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('1 component'))
    await waitFor(() => expect(screen.queryByRole('tab', { name: /^Level/ })).toBeNull()) // one chip left: no stack
    await waitFor(() => expect(lastBuild().instances.map((i) => i.id)).toEqual(['Q1']))
    expect(lastBuild().stack).toBeUndefined()
  })

  describe('bumps, hardstops and flux holes', () => {
    it('are put down by a click on the canvas, in the frame the chips share', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      boxOn()
      kind('Indium bump')
      expect(screen.getByRole('button', { name: /One at a time/ })).toBeDisabled() // no size or shape yet
      sizes(25, 'round')
      oneAtATime()
      expect(document.querySelector('svg[data-placing="bump"]')).not.toBeNull()
      press(worldPoint(1, 0.5))
      await waitFor(() => expect(lastBuild().fixtures).toEqual([expect.objectContaining({ id: 'B1', kind: 'bump', x: 1, y: 0.5, size: 0.025, shape: 'round', chip: 'chip1' })]))
      expect(screen.getByRole('group', { name: 'Properties of B1' })).toBeInTheDocument()
      expect(document.querySelector('[data-testid="fixture"]')).toHaveAttribute('data-fixture', 'B1')
    })

    it('put down on the flipped chip, a click is mirrored into the shared frame, and the bump stands on the chip below', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      fireEvent.click(tab('Level 2'))
      await waitFor(() => expect(drawn()).toEqual(['L2']))
      boxOn()
      kind('Hardstop')
      sizes(80, 'square')
      oneAtATime()
      press(worldPoint(1, 0.5)) // x_shared = dx - x_chip = 0.5 - 1
      await waitFor(() => expect(lastBuild().fixtures).toEqual([expect.objectContaining({ id: 'H1', kind: 'hardstop', x: -0.5, y: 0.5, size: 0.08, chip: 'chip1' })]))
    })

    it('seen from the top, the flipped chip is drawn mirrored and a click lands where it is seen', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      fireEvent.click(tab('Level 2'))
      await waitFor(() => expect(drawn()).toEqual(['L2']))
      // seen from the top is the default; unticked, the face-down chip is seen from its own face (not mirrored)
      const top = screen.getByRole('checkbox', { name: 'Seen from the top' })
      expect(top).toBeChecked()
      expect(document.querySelector('.layout-canvas').dataset.mirrored).toBe('true')
      fireEvent.click(top)
      expect(document.querySelector('.layout-canvas').dataset.mirrored).toBeUndefined()
      fireEvent.click(top)
      expect(document.querySelector('.layout-canvas').dataset.mirrored).toBe('true')
      boxOn()
      kind('Indium bump')
      sizes(25, 'round')
      oneAtATime()
      press(worldPoint(1, 0.5)) // the point of the chip's own frame: still x_shared = 0.5 - 1
      await waitFor(() => expect(lastBuild().fixtures[0]).toMatchObject({ x: -0.5, y: 0.5 }))
      // the bottom chip is face up: never mirrored
      fireEvent.click(tab('Qubit chip'))
      expect(document.querySelector('.layout-canvas').dataset.mirrored).toBeUndefined()
    })

    it('a grid fills the area dragged on the canvas, or the whole overlap of the two chips', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      boxOn()
      kind('Indium bump')
      sizes(25, 'round')
      expect(screen.getByRole('button', { name: /Grid in an area/ })).toBeDisabled() // its spacing, edge distance and gap first
      gridSizes(500, 200, 0)
      fireEvent.click(screen.getByRole('button', { name: /Grid in an area/ }))
      dragBox(worldPoint(-1.2, -0.9), worldPoint(-0.2, -0.7)) // a strip 1 mm long inside the overlap, away from the components: 3 bumps 0.5 mm apart
      await waitFor(() => expect(lastBuild().fixtures).toHaveLength(3))
      expect(lastBuild().fixtures.every((f) => f.kind === 'bump' && f.chip === 'chip1' && Math.abs(f.y + 0.8) < 1e-9)).toBe(true)
      expect(screen.getByText(/3 placed/)).toBeInTheDocument()
      expect(within(screen.getByRole('group', { name: 'Selected' })).getByText('3')).toBeInTheDocument() // the new ones are selected
      // the whole overlap (flip chip 4 x 2.4 at x +0.5 over the 5 x 3 carrier), 0.2 mm in from its edges: no second bump where one is
      fireEvent.click(screen.getByRole('button', { name: /Grid over the chip/ }))
      await waitFor(() => expect(lastBuild().fixtures.length).toBeGreaterThan(20))
      const xs = lastBuild().fixtures.map((f) => f.x)
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(-1.5 + 0.2 - 1e-9)
      expect(Math.max(...xs)).toBeLessThanOrEqual(2.5 - 0.2 + 1e-9)
    })

    it('are selected one by one, with Ctrl / Shift, or with a box, and removed with Delete', async () => {
      const fx = (id, x, y) => ({ id, kind: 'bump', shape: 'round', x, y, size: 0.025, chip: 'chip1' })
      seed(stackedDoc({ fixtures: [fx('B1', 1, 0.5), fx('B2', 1.2, 0.5), fx('B3', -1, -0.5)] }))
      renderPage()
      await ready()
      boxOn()
      const el = (id) => document.querySelector(`[data-fixture="${id}"]`)
      fireEvent.mouseDown(el('B1').querySelector('polygon'), { clientX: 1, clientY: 1, button: 0 })
      fireEvent.mouseUp(window, { clientX: 1, clientY: 1 })
      expect(screen.getByRole('group', { name: 'Properties of B1' })).toBeInTheDocument()
      fireEvent.mouseDown(el('B3').querySelector('polygon'), { clientX: 1, clientY: 1, button: 0, shiftKey: true })
      expect(el('B3')).toHaveClass('selected')
      expect(within(screen.getByRole('group', { name: 'Selected' })).getByText('2')).toBeInTheDocument()
      // a box with Shift held adds B2
      dragBox(worldPoint(1.1, 0.4), worldPoint(1.3, 0.6), { shiftKey: true })
      expect(within(screen.getByRole('group', { name: 'Selected' })).getByText('3')).toBeInTheDocument()
      fireEvent.keyDown(window, { key: 'Delete' })
      await waitFor(() => expect(lastBuild().fixtures).toBeUndefined())
    })

    it('one is edited in its box; the Delete button removes the selection', async () => {
      seed(stackedDoc({ fixtures: [{ id: 'B1', kind: 'bump', shape: 'round', x: 1, y: 0.5, size: 0.025, chip: 'chip1' }] }))
      renderPage()
      await ready()
      fireEvent.click(screen.getByRole('button', { name: /Select all indium bumps/ }))
      fireEvent.change(screen.getByRole('textbox', { name: 'B1 size' }), { target: { value: '50' } })
      fireEvent.change(screen.getByRole('combobox', { name: 'B1 shape' }), { target: { value: 'square' } })
      await waitFor(() => expect(lastBuild().fixtures[0]).toMatchObject({ size: 0.05, shape: 'square' }))
      fireEvent.click(within(screen.getByRole('group', { name: 'Selected' })).getByRole('button', { name: /Delete/ }))
      await waitFor(() => expect(lastBuild().fixtures).toBeUndefined())
    })

    it('a bump is moved by dragging it, and one seen from the flipped chip moves the mirrored way in the shared frame', async () => {
      seed(stackedDoc({ fixtures: [{ id: 'B1', kind: 'bump', shape: 'round', x: 1, y: 0.5, size: 0.025, chip: 'chip1' }] }))
      renderPage()
      await ready()
      boxOn()
      const drag = (dxMm, dyMm) => {
        const scale = Number(document.querySelector('.layout-canvas').dataset.cam.split(',')[2]) // the view is framed again for each chip
        const el = document.querySelector('[data-testid="fixture"] polygon')
        fireEvent.mouseDown(el, { clientX: 100, clientY: 100, button: 0 })
        fireEvent.mouseMove(window, { clientX: 100 + dxMm * scale, clientY: 100 - dyMm * scale })
        fireEvent.mouseUp(window, { clientX: 100 + dxMm * scale, clientY: 100 - dyMm * scale })
      }
      drag(0.2, -0.1)
      await waitFor(() => expect(lastBuild().fixtures[0].x).toBeCloseTo(1.2, 3))
      expect(lastBuild().fixtures[0].y).toBeCloseTo(0.4, 3)
      fireEvent.click(tab('Level 2'))
      await waitFor(() => expect(drawn()).toEqual(['L2']))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Seen from the top' })) // untick: the flipped chip from its own face
      boxOn()
      drag(0.2, 0)
      await waitFor(() => expect(lastBuild().fixtures[0].x).toBeCloseTo(1.0, 3)) // the flipped chip's +x is the shared -x
    })

    it('flux holes go in the ground plane of the chip shown, in its own frame', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      fireEvent.click(tab('Level 2'))
      await waitFor(() => expect(drawn()).toEqual(['L2']))
      boxOn()
      kind('Flux hole')
      expect(screen.getByRole('textbox', { name: 'Holes in' })).toHaveValue('Level 2')
      sizes(6, 'square')
      oneAtATime()
      press(worldPoint(0.3, 0.2))
      await waitFor(() => expect(lastBuild().flux_holes).toEqual([expect.objectContaining({ id: 'F1', chip: 'chip2', x: 0.3, y: 0.2, size: 0.006, shape: 'square' })]))
      expect(document.querySelector('.lc-fixture.hole')).not.toBeNull()
    })

    it('Escape stops placing', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      sizes(25, 'round')
      oneAtATime()
      expect(document.querySelector('svg[data-placing]')).not.toBeNull()
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(document.querySelector('svg[data-placing]')).toBeNull()
    })
  })

  describe('the bump rules', () => {
    const fx = (id, x, y, size = 0.015) => ({ id, kind: 'bump', shape: 'round', x, y, size, chip: 'chip1' })

    it('a bump clicked into a corner zone or too near another is not put down, and the page says why; the ghost shows it first', async () => {
      seed(stackedDoc({ fixtures: [fx('B1', 1, 0.5)] }))
      renderPage()
      await ready()
      boxOn()
      kind('Indium bump')
      sizes(25, 'round')
      oneAtATime()
      expect(screen.getAllByTestId('bump-zone')).toHaveLength(8) // the corners of both chips, hatched while placing bumps
      const svgEl = document.querySelector('.layout-canvas svg')
      fireEvent.mouseMove(svgEl, worldPoint(-2.4, -1.4))
      expect(screen.getByTestId('place-ghost')).toHaveClass('refused')
      expect(screen.getByTestId('place-ghost-note')).toHaveTextContent('it would reach into a corner of Level 1 · Qubit chip')
      press(worldPoint(-2.4, -1.4))
      expect(screen.getByText(/No bumps in the 250 µm corner zones of a chip/, { selector: '.layout-banner' })).toBeInTheDocument()
      press(worldPoint(1.025, 0.5))
      expect(screen.getByText(/Bumps keep at least 25 µm apart, edge to edge: it would be [\d.]+ µm from B1/, { selector: '.layout-banner' })).toBeInTheDocument()
      fireEvent.mouseMove(svgEl, worldPoint(0, 0))
      expect(screen.getByTestId('place-ghost')).not.toHaveClass('refused')
      press(worldPoint(0, 0))
      await waitFor(() => expect(lastBuild().fixtures.map((f) => f.id)).toEqual(['B1', 'B2']))
      expect(lastBuild().fixtures[1]).toMatchObject({ x: 0, y: 0, size: 0.025 })
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.queryByTestId('place-ghost')).toBeNull()
      expect(screen.queryAllByTestId('bump-zone')).toHaveLength(0)
    })

    it('a bump dragged too near another stays where it was, and the page says why', async () => {
      seed(stackedDoc({ fixtures: [fx('B1', 1, 0.5), fx('B2', 1.2, 0.5)] }))
      renderPage()
      await ready()
      boxOn()
      const b2 = document.querySelector('[data-fixture="B2"] polygon')
      fireEvent.mouseDown(b2, { ...worldPoint(1.2, 0.5) })
      fireEvent.mouseMove(window, worldPoint(1.03, 0.5))
      expect(document.querySelector('[data-fixture="B2"]')).toHaveClass('broken')
      fireEvent.mouseUp(window, worldPoint(1.03, 0.5))
      expect(screen.getByText(/B2 stays where it was: Bumps keep at least 25 µm apart/, { selector: '.layout-banner' })).toBeInTheDocument()
      await waitFor(() => expect(lastBuild().fixtures[1]).toMatchObject({ x: 1.2, y: 0.5 }))
      expect(document.querySelector('[data-fixture="B2"]')).not.toHaveClass('broken')
    })

    it('a size typed for a bump that would reach another is refused in its box', async () => {
      seed(stackedDoc({ fixtures: [fx('B1', 1, 0.5), fx('B2', 1.05, 0.5)] }))
      renderPage()
      await ready()
      fireEvent.mouseDown(document.querySelector('[data-fixture="B2"] polygon'), { clientX: 1, clientY: 1, button: 0 })
      fireEvent.mouseUp(window, { clientX: 1, clientY: 1 })
      fireEvent.change(screen.getByRole('textbox', { name: 'B2 size' }), { target: { value: '60' } })
      expect(screen.getByText(/Not changed: Bumps keep at least 25 µm apart/)).toBeInTheDocument()
      fireEvent.change(screen.getByRole('textbox', { name: 'B2 size' }), { target: { value: '18' } })
      await waitFor(() => expect(lastBuild().fixtures[1].size).toBeCloseTo(0.018, 9))
      expect(screen.queryByText(/Not changed/)).toBeNull()
    })

    it('a grid leaves out the corner zones and says how many it left out for the rules; its pitch is at least the diameter + the gap', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      kind('Indium bump')
      sizes(25, 'round')
      fireEvent.change(screen.getByRole('textbox', { name: 'Center spacing x' }), { target: { value: '30' } })
      expect(screen.getByText('At least 50 µm: the diameter plus the 25 µm bumps keep apart')).toBeInTheDocument()
      fireEvent.change(screen.getByRole('textbox', { name: 'Center spacing x' }), { target: { value: '1000' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'Center spacing y' }), { target: { value: '600' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'Distance from edge' }), { target: { value: '0' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'Gap to structures' }), { target: { value: '0' } })
      fireEvent.click(screen.getByRole('button', { name: /Grid over the chip/ }))
      await waitFor(() => expect(lastBuild().fixtures?.length).toBeGreaterThan(0))
      expect(screen.getByText(/4 in a corner zone/)).toBeInTheDocument()
      // the overlap (x -1.5 .. 2.5, y -1.2 .. 1.2): none of its four corner points
      expect(lastBuild().fixtures.some((f) => (f.x === -1.5 || f.x === 2.5) && Math.abs(f.y) === 1.2)).toBe(false)
    })

    it('a bump\'s size is typed; the underbump squares are set for the design and drawn under every bump', async () => {
      seed(stackedDoc({ fixtures: [fx('B1', 1, 0.5), fx('B2', 1.2, 0.5)] }))
      renderPage()
      await ready()
      kind('Indium bump')
      expect(screen.getByRole('textbox', { name: 'Size of new ones' })).toBeEnabled() // no IndiumBump drawn
      expect(screen.getByRole('textbox', { name: 'UBM square' })).toHaveValue('34')
      expect(screen.getByRole('textbox', { name: 'UBM square' })).toBeEnabled()
      expect(screen.queryByRole('textbox', { name: 'Outer underbump square' })).toBeNull()
      expect(document.querySelectorAll('[data-testid="underbump-middle"]')).toHaveLength(2)
      expect(document.querySelectorAll('[data-testid="underbump-outer"]')).toHaveLength(0)
      fireEvent.change(screen.getByRole('textbox', { name: 'UBM square' }), { target: { value: '50' } })
      await waitFor(() => expect(lastBuild().bump_pads).toEqual({ middle: 0.05 }))
      expect(Number(document.querySelector('[data-underbump="B1"] .lc-underbump-middle').getAttribute('width'))).toBeCloseTo(0.05, 9)
    })

    it('selected bumps merge their underbumps into one rectangle, and unmerge again', async () => {
      seed(stackedDoc({ fixtures: [fx('B1', 1, 0.5), fx('B2', 1.05, 0.5), fx('B3', -1, -0.5)] }))
      renderPage()
      await ready()
      fireEvent.click(screen.getByRole('button', { name: /Select all indium bumps/ }))
      const sel = () => within(screen.getByRole('group', { name: 'Selected' }))
      fireEvent.click(sel().getByRole('button', { name: 'Merge underbumps' }))
      await waitFor(() => expect(lastBuild().bump_groups).toEqual([{ id: 'G1', members: ['B1', 'B2', 'B3'] }]))
      expect(document.querySelector('[data-underbump="G1"]')).toHaveClass('merged')
      expect(document.querySelectorAll('[data-testid="underbump-middle"]')).toHaveLength(1)
      fireEvent.click(sel().getByRole('button', { name: 'Unmerge' }))
      await waitFor(() => expect(lastBuild().bump_groups).toBeUndefined())
      expect(document.querySelectorAll('[data-testid="underbump-middle"]')).toHaveLength(3)
    })

    it('the bumps of a saved design that break the rules are listed and drawn as such, not changed', async () => {
      const fixtures = [fx('B1', -2.45, -1.45, 0.028), fx('B2', 1, 0.5), fx('B3', 1.02, 0.5), fx('B4', 0, 0)]
      seed(stackedDoc({ fixtures }))
      renderPage()
      await ready()
      const box = screen.getByRole('alert', { name: 'Bumps that break the bump rules' })
      expect(box).toHaveTextContent('3 bumps break the bump rules')
      expect(box).toHaveTextContent('B1: in a 250 µm corner zone of Level 1 · Qubit chip')
      expect(box).toHaveTextContent('B2: less than 25 µm from B3')
      expect(document.querySelector('[data-fixture="B1"]')).toHaveClass('broken')
      expect(document.querySelector('[data-fixture="B4"]')).not.toHaveClass('broken')
      fireEvent.click(within(box).getByRole('button', { name: 'Select them' }))
      expect(within(screen.getByRole('group', { name: 'Selected' })).getByText('3')).toBeInTheDocument()
      await waitFor(() => expect(lastBuild().fixtures).toEqual(fixtures))
    })
  })

  it('Send stack to Simulate sends the whole stack as one design, whichever chip is shown', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.click(tab('Level 2'))
    await waitFor(() => expect(drawn()).toEqual(['L2']))
    fireEvent.click(screen.getByRole('button', { name: /Send stack to Simulate/ }))
    await screen.findByText('simulate page')
    expect(calls.find((c) => c.path === '/design/load').body.path).toBe('C:/q/flip.py')
  })

  describe('the 3D view', () => {
    it('replaces the canvas and goes back to the chip of the tab', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      fireEvent.click(screen.getByRole('button', { name: /3D view/ }))
      expect(await screen.findByTestId('stack-view-3d')).toBeInTheDocument()
      expect(screen.getByTestId('stack-scene')).toBeInTheDocument() // jsdom has no WebGL: the scene says so, the rest still works
      expect(document.querySelector('.layout-canvas')).toBeNull()
      expect(screen.getByRole('checkbox', { name: 'Show Qubit chip' })).toBeChecked()
      fireEvent.click(tab('Qubit chip'))
      expect(screen.queryByTestId('stack-view-3d')).toBeNull()
      expect(drawn()).toEqual(['Q1'])
    })

    it('sets the gap between the chips from its toolbar', async () => {
      seed(stackedDoc())
      renderPage()
      await ready()
      fireEvent.click(screen.getByRole('button', { name: /3D view/ }))
      const gaps = await screen.findByRole('group', { name: 'Gaps between chips' })
      const box = within(gaps).getByRole('textbox', { name: 'Gap between chip2 and chip1' })
      expect(box).toHaveValue('12')
      fireEvent.change(box, { target: { value: '40' } })
      await waitFor(() => expect(lastBuild().stack[1].gap).toBeCloseTo(0.04, 6))
    })
  })

  it('the design rule check looks at the chip being designed, not at the whole stack', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.click(tab('Level 2'))
    await waitFor(() => expect(drawn()).toEqual(['L2']))
    fireEvent.click(await screen.findByRole('button', { name: /Run DRC/ }))
    await waitFor(() => expect(calls.some((c) => c.path === '/drc/check/design')).toBe(true))
    const sent = calls.find((c) => c.path === '/drc/check/design').body
    const design = sent.design ?? sent
    expect(design.shapes.map((x) => x.component)).toEqual(['L2'])
    expect(design.ground.map((g) => g.chip)).toEqual(['chip2'])
  })

  it('builds are not stacked up behind a slow engine: edits made meanwhile are built once, the latest', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    const before = calls.filter((c) => c.path === '/layout/build').length
    let release
    gate = new Promise((r) => { release = r })
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 thickness' }), { target: { value: '0.31' } })
    await waitFor(() => expect(calls.filter((c) => c.path === '/layout/build').length).toBe(before + 1), { timeout: 3000 }) // one is running
    for (const v of ['0.32', '0.33', '0.34']) {
      fireEvent.change(screen.getByRole('textbox', { name: 'chip2 thickness' }), { target: { value: v } })
      await new Promise((r) => setTimeout(r, 450)) // longer than the wait before a build
    }
    expect(calls.filter((c) => c.path === '/layout/build').length).toBe(before + 1) // still only the one: nothing was queued behind it
    gate = null
    release()
    await waitFor(() => expect(calls.filter((c) => c.path === '/layout/build').length).toBe(before + 2), { timeout: 3000 })
    expect(lastBuild().stack[1].thickness).toBe(0.34) // and that one is the latest document
    await new Promise((r) => setTimeout(r, 600))
    expect(calls.filter((c) => c.path === '/layout/build').length).toBe(before + 2)
  })

  describe('the IndiumBump / HardStop shapes', () => {
    it('Define opens the Component Builder on a new IndiumBump; Edit waits until there is one', async () => {
      seed(stackedDoc())
      render(
        <MemoryRouter initialEntries={['/design']}>
          <Routes>
            <Route path="/design" element={<Layout />} />
            <Route path="/design/builder" element={<BuilderUrl />} />
          </Routes>
        </MemoryRouter>,
      )
      await ready()
      kind('Indium bump')
      expect(screen.getByRole('button', { name: 'Edit IndiumBump shape' })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: 'Define IndiumBump shape' }))
      expect(await screen.findByTestId('builder-url')).toHaveTextContent('?new=IndiumBump')
    })

    it('one drawn: every bump of the design takes its size and shape and the UBM its square - said on the page; Edit opens it', async () => {
      parts = { ...NO_PARTS, bump: { size: 0.024, shape: 'square', ubm: 0.044, layers: { bump: 71, underbump: 72 }, extras: [], exists: true, defined: true, file: 'IndiumBump' } }
      seed(stackedDoc({ fixtures: [{ id: 'B1', kind: 'bump', shape: 'round', x: 1, y: 0.5, size: 0.025, chip: 'chip1' }] }))
      render(
        <MemoryRouter initialEntries={['/design']}>
          <Routes>
            <Route path="/design" element={<Layout />} />
            <Route path="/design/builder" element={<BuilderUrl />} />
          </Routes>
        </MemoryRouter>,
      )
      await ready()
      await waitFor(() => expect(lastBuild().fixtures[0]).toMatchObject({ size: 0.024, shape: 'square' }))
      expect(lastBuild().bump_pads).toEqual({ middle: 0.044 })
      expect(screen.getByText(/The bumps and hardstops follow IndiumBump \/ HardStop \(Component Builder\): 1 indium bump now square 24 µm, UBM squares 44 µm/)).toBeInTheDocument()
      kind('Indium bump')
      expect(screen.getByRole('textbox', { name: 'Size of new ones' })).toHaveValue('24')
      expect(screen.getByRole('textbox', { name: 'Size of new ones' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Define IndiumBump shape' })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: 'Edit IndiumBump shape' }))
      expect(await screen.findByTestId('builder-url')).toHaveTextContent('?open=IndiumBump')
    })
  })

  it('a pin on the facing chip takes the width and gap typed for it (none built in)', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('tab', { name: /^Components/ }))
    fireEvent.click(within(screen.getByRole('region', { name: 'Components in the design' })).getByRole('button', { name: /Q1/ }))
    const pin = await screen.findByRole('button', { name: 'Pin over it on Level 2' })
    expect(pin).toBeDisabled()
    expect(pin).toHaveAttribute('title', "Set the pin's width and gap first: those of the CPW that will end at it")
    fireEvent.change(screen.getByRole('textbox', { name: 'Pin width' }), { target: { value: '12' } })
    expect(pin).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: 'Pin gap' }), { target: { value: '7' } })
    expect(pin).toBeEnabled()
    fireEvent.click(pin)
    await waitFor(() => expect(lastBuild().instances.find((i) => i.component === 'PinPoint')).toMatchObject({ chip: 'chip2', params: { width: '12um', gap: '7um' } }))
  })

  it('saving says that each chip has its own script', async () => {
    seed(stackedDoc())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/script for each chip/)).toBeInTheDocument()
  })
})
