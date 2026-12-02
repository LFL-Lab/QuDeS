import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SchematicSkrf from './SchematicSkrf.jsx'
import { holdUntilStopped } from '../test-utils/holdUntilStopped.js'

// Schematic tab, scikit-rf engine: place components from the palette, wire them, edit parameters, undo; the backend
// (mocked here) solves the circuit as the document changes and the page plots the S-parameters, shows problems against
// the component that has them, finds junction modes, saves / opens documents and hands over Touchstone blocks.

const STORAGE = 'qudes.schematic.skrf.doc.v1'
const OFF = 48 // jsdom has no layout: the sheet's view is the plain fallback (offset 48, scale 1)

const p = (key, label, unit = '', def = '', extra = {}) => ({ key, label, unit, default: def, ...extra })
const CATALOG = {
  categories: ['Ports & wires', 'Lumped', 'Josephson', 'Networks', 'Couplers', 'Blocks'],
  components: [
    { type: 'port', label: 'Port', category: 'Ports & wires', prefix: 'P', terminals: ['p'], description: 'External port', params: [p('num', 'Port number', '', ''), p('z0', 'Impedance', 'ohm', '50')] },
    { type: 'ground', label: 'Ground', category: 'Ports & wires', prefix: 'GND', terminals: ['g'], description: 'Ground', params: [] },
    { type: 'resistor', label: 'Resistor', category: 'Lumped', prefix: 'R', terminals: ['1', '2'], description: 'Ideal resistor', params: [p('r', 'Resistance', 'ohm', '50')] },
    { type: 'capacitor', label: 'Capacitor', category: 'Lumped', prefix: 'C', terminals: ['1', '2'], description: 'Ideal capacitor', params: [p('c', 'Capacitance', 'fF', '100'), p('tand', 'Loss tangent', '', '0')] },
    { type: 'jj', label: 'Josephson junction', category: 'Josephson', prefix: 'J', terminals: ['1', '2'], description: 'Linearized junction', params: [p('ic', 'Critical current Ic', 'nA', '30'), p('cj', 'Capacitance Cj', 'fF', '2')] },
    {
      type: 'isolator',
      label: 'Isolator',
      category: 'Networks',
      prefix: 'ISO',
      terminals: ['1', '2'],
      description: 'Ideal isolator',
      params: [p('source', 'Passes from terminal', '', '1', { kind: 'choice', options: [{ value: '1', label: '1 → 2' }, { value: '2', label: '2 → 1' }] })],
    },
    {
      type: 'splitter',
      label: 'Splitter',
      category: 'Networks',
      prefix: 'SP',
      terminals: ['1', '2', '3'],
      description: 'N-way splitter',
      params: [p('n', 'Ports', '', '4', { kind: 'int' })],
    },
    { type: 'hybrid', label: 'Hybrid (3 dB)', category: 'Couplers', prefix: 'HY', terminals: ['1', '2', '3', '4'], description: 'Hybrid', params: [p('t_phase', 'Transmit phase', 'deg', '180')] },
    {
      type: 'touchstone',
      label: 'Touchstone block',
      category: 'Blocks',
      prefix: 'X',
      terminals: ['1', '2'],
      description: 'An N-port from a file',
      params: [p('path', 'File', '', '', { kind: 'path' }), p('nports', 'Ports', '', '2', { kind: 'int', readonly: true })],
    },
  ],
  substrate: [p('h', 'Substrate height', 'um', '500'), p('eps_r', 'Relative permittivity', '', '11.45'), p('t', 'Metal thickness', 'nm', '200'), p('tand', 'Loss tangent', '', '0')],
  sweep: { start: '1', stop: '10', points: '401', scale: 'linear' },
}

const comp = (id, type, x, y, params = {}) => ({ id, type, x, y, rotation: 0, mirror: false, params })
const wire = (id, a, b) => ({ id, a: { component: a[0], terminal: a[1] }, b: { component: b[0], terminal: b[1] }, route: 'hv' })
const DOC = {
  engine: 'skrf',
  name: 'rc',
  substrate: { h: '500', eps_r: '11.45', t: '200', tand: '0' },
  sweep: { start: '1', stop: '10', points: '3', scale: 'linear' },
  components: [
    comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
    comp('R1', 'resistor', 100, 0, { r: '100' }),
    comp('P2', 'port', 240, 0, { num: '2', z0: '50' }),
  ],
  wires: [wire('w1', ['P1', 'p'], ['R1', '1']), wire('w2', ['R1', '2'], ['P2', 'p'])],
}

const SOLVED = {
  ok: true,
  freq_ghz: [1, 5, 10],
  ports: [{ id: 'P1', z0: 50 }, { id: 'P2', z0: 50 }],
  s_re: [[[0.5, 0.4, 0.3], [0.5, 0.5, 0.5]], [[0.5, 0.5, 0.5], [0.5, 0.4, 0.3]]],
  s_im: [[[0, 0.1, 0.2], [0, 0, 0]], [[0, 0, 0], [0, 0.1, 0.2]]],
  warnings: [],
  derived: { R1: [{ label: 'Z0', value: 51.5, unit: 'ohm' }] },
}

const MODES = {
  ok: true,
  component: 'J1',
  lj_nh: 10.97,
  cj_ff: 2,
  ej_ghz: 14.9,
  range_ghz: [1, 10],
  modes: [
    { f_ghz: 5.1, q: 1000000, c_eff_ff: 90, ec_mhz: 220, participation: 0.99, phi_zpf: 0.4, anharmonicity_mhz: -220 },
    { f_ghz: 6.9, q: null, c_eff_ff: 5800, ec_mhz: 3.3, participation: 0.008, phi_zpf: 0.04, anharmonicity_mhz: -0.03 },
  ],
  cross_kerr_mhz: [[-440, -5], [-5, -0.05]],
}

const JJ_DOC = {
  ...DOC,
  name: 'q',
  components: [comp('P1', 'port', 0, 0, { num: '1', z0: '50' }), comp('J1', 'jj', 100, 0, { ic: '30', cj: '2' })],
  wires: [wire('w1', ['P1', 'p'], ['J1', '1'])],
}

let routes
let calls
function respond(url, body) {
  const path = String(url).replace(/^.*\/api/, '')
  const key = Object.keys(routes).find((k) => path.startsWith(k))
  const r = key ? routes[key] : { status: 404, body: { detail: 'no route' } }
  const out = typeof r === 'function' ? r(body) : r
  const status = out.status ?? 200
  return new Response(JSON.stringify(out.status ? out.body : out), { status, headers: { 'Content-Type': 'application/json' } })
}

function seed(doc) {
  localStorage.setItem(STORAGE, JSON.stringify(doc))
}

const findSolveCalls = () => calls.filter((c) => c.url.endsWith('/schematic/skrf/solve'))
const canvas = () => screen.getByTestId('schematic-canvas')
const clickSheet = (x, y) => fireEvent.mouseDown(canvas(), { button: 0, clientX: x + OFF, clientY: y + OFF })

describe('Schematic page', () => {
  let downloads
  beforeEach(() => {
    vi.spyOn(window, 'confirm').mockReturnValue(true) // (New and Open over unsaved changes ask first)
    localStorage.clear()
    localStorage.setItem('qudes.schematic.skrf.auto', '1') // these tests solve as they edit (off by default: see 'Solve as I edit is off by default')
    calls = []
    downloads = []
    routes = {
      '/schematic/skrf/catalog': CATALOG,
      '/schematic/skrf/solve': SOLVED,
      '/schematic/skrf/modes': MODES,
      '/schematic/skrf/documents/open': DOC,
      '/schematic/skrf/documents': { directory: 'D:/s', documents: [{ name: 'rc', path: 'D:/s/rc.skrf.schematic.json', modified: 1 }] },
      '/schematic/skrf/save': (b) => ({ path: 'D:/s/rc.skrf.schematic.json', doc: b.doc }),
      '/schematic/skrf/pick-touchstone': { path: 'D:/m/dut.s4p', name: 'dut', nports: 4, points: 11, f_start_ghz: 1, f_stop_ghz: 10 },
    }
    globalThis.fetch = vi.fn(async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ url: String(url), body })
      return respond(url, body)
    })
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      downloads.push(this.download)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  describe('library and placing', () => {
    it('lists the components by group and explains how to start', async () => {
      render(<SchematicSkrf />)
      expect(await screen.findByRole('button', { name: /Resistor/ })).toBeInTheDocument()
      for (const g of ['Ports & wires', 'Lumped', 'Josephson', 'Blocks']) expect(screen.getByRole('heading', { name: g })).toBeInTheDocument()
      expect(screen.getByText(/Pick a component on the left and click the sheet/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Analyze/ })).toBeDisabled()
    })

    it('reports a library that cannot be loaded and retries', async () => {
      routes['/schematic/skrf/catalog'] = { status: 500, body: { detail: 'backend is down' } }
      render(<SchematicSkrf />)
      expect(await screen.findByText(/Could not load the component library: 500 backend is down/)).toBeInTheDocument()
      routes['/schematic/skrf/catalog'] = CATALOG
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByRole('button', { name: /Resistor/ })).toBeInTheDocument()
      expect(screen.queryByText(/Could not load/)).toBeNull()
    })

    it('places a part where the sheet is clicked, names it, selects it and keeps placing until Escape', async () => {
      render(<SchematicSkrf />)
      fireEvent.click(await screen.findByRole('button', { name: /Resistor/ }))
      expect(screen.getByRole('button', { name: /Resistor/ })).toHaveAttribute('aria-pressed', 'true')
      clickSheet(93, 47)
      clickSheet(200, 47)
      const names = [...canvas().querySelectorAll('[data-comp]')].map((c) => c.getAttribute('data-comp'))
      expect(names).toEqual(['R1', 'R2'])
      expect(screen.getByLabelText('Component name')).toHaveValue('R2')
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.getByRole('button', { name: /Resistor/ })).toHaveAttribute('aria-pressed', 'false')
      expect(JSON.parse(localStorage.getItem(STORAGE)).components[0]).toMatchObject({ id: 'R1', x: 100, y: 40 })
    })

    it('lists the scikit-rf library in its groups and has nothing of the other engine', async () => {
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      for (const g of ['Networks', 'Couplers']) expect(screen.getByRole('heading', { name: g })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Mutual inductance/ })).toBeNull()
      expect(screen.queryByTestId('hb-panel')).toBeNull()
      expect(calls.some((c) => /\/jc\//.test(c.url))).toBe(false)
    })

    it('places an element with more than two terminals and gives a choice parameter a drop-down', async () => {
      render(<SchematicSkrf />)
      fireEvent.click(await screen.findByRole('button', { name: /Hybrid/ }))
      clickSheet(100, 100)
      expect(canvas().querySelectorAll('[data-terminal^="HY1:"]')).toHaveLength(4)
      fireEvent.keyDown(window, { key: 'Escape' })
      fireEvent.click(screen.getByRole('button', { name: /Isolator/ }))
      clickSheet(300, 100)
      const source = screen.getByLabelText('Passes from terminal')
      expect(source.tagName).toBe('SELECT')
      fireEvent.change(source, { target: { value: '2' } })
      expect(JSON.parse(localStorage.getItem(STORAGE)).components.find((c) => c.id === 'ISO1').params.source).toBe('2')
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      expect(JSON.parse(localStorage.getItem(STORAGE)).components.find((c) => c.id === 'ISO1').params.source).toBe('1')
    })

    it('numbers the ports as they are placed', async () => {
      render(<SchematicSkrf />)
      fireEvent.click(await screen.findByRole('button', { name: /^Port/ }))
      clickSheet(0, 0)
      clickSheet(0, 80)
      expect(JSON.parse(localStorage.getItem(STORAGE)).components.map((c) => c.params.num)).toEqual(['1', '2'])
    })

    it('asks for the file first when a Touchstone block is picked, then places a block with that many terminals', async () => {
      render(<SchematicSkrf />)
      fireEvent.click(await screen.findByRole('button', { name: /Touchstone block/ }))
      await waitFor(() => expect(canvas().classList.contains('placing')).toBe(true))
      expect(calls.some((c) => c.url.endsWith('/pick-touchstone'))).toBe(true)
      clickSheet(100, 100)
      const block = JSON.parse(localStorage.getItem(STORAGE)).components[0]
      expect(block).toMatchObject({ id: 'X1', type: 'touchstone', params: { path: 'D:/m/dut.s4p', nports: '4' } })
      expect(canvas().querySelectorAll('[data-terminal^="X1:"]')).toHaveLength(4)
    })

    it('places nothing when the file dialog is canceled', async () => {
      routes['/schematic/skrf/pick-touchstone'] = { path: null }
      render(<SchematicSkrf />)
      fireEvent.click(await screen.findByRole('button', { name: /Touchstone block/ }))
      await waitFor(() => expect(calls.some((c) => c.url.endsWith('/pick-touchstone'))).toBe(true))
      expect(canvas().classList.contains('placing')).toBe(false)
    })

    it('shows a dialog problem as an error banner', async () => {
      routes['/schematic/skrf/pick-touchstone'] = { status: 500, body: { detail: 'no display' } }
      render(<SchematicSkrf />)
      fireEvent.click(await screen.findByRole('button', { name: /Touchstone block/ }))
      expect(await screen.findByRole('alert')).toHaveTextContent('no display')
    })
  })

  describe('editing', () => {
    it('edits a parameter of the selected part as typed text, as one undo step', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      fireEvent.mouseDown(canvas().querySelector('[data-comp="R1"]'), { button: 0, clientX: 100 + OFF, clientY: OFF })
      fireEvent.mouseUp(window)
      const r = screen.getByLabelText('Resistance')
      expect(r).toHaveValue('100')
      fireEvent.change(r, { target: { value: '2' } })
      fireEvent.change(r, { target: { value: '2.5k' } })
      fireEvent.blur(r)
      expect(JSON.parse(localStorage.getItem(STORAGE)).components[1].params.r).toBe('2.5k')
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      expect(JSON.parse(localStorage.getItem(STORAGE)).components[1].params.r).toBe('100')
      fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
      expect(JSON.parse(localStorage.getItem(STORAGE)).components[1].params.r).toBe('2.5k')
    })

    it('renames a part with its wires, and refuses a bad or taken name', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      fireEvent.mouseDown(canvas().querySelector('[data-comp="R1"]'), { button: 0, clientX: 100 + OFF, clientY: OFF })
      fireEvent.mouseUp(window)
      const name = screen.getByLabelText('Component name')
      fireEvent.change(name, { target: { value: 'P2' } })
      fireEvent.blur(name)
      expect(screen.getByText('P2 is already used')).toBeInTheDocument()
      fireEvent.change(name, { target: { value: '1x' } })
      fireEvent.blur(name)
      expect(screen.getByText(/should start with a letter/)).toBeInTheDocument()
      fireEvent.change(name, { target: { value: 'Rload' } })
      fireEvent.blur(name)
      const doc = JSON.parse(localStorage.getItem(STORAGE))
      expect(doc.components[1].id).toBe('Rload')
      expect(doc.wires[0].b).toEqual({ component: 'Rload', terminal: '1' })
      expect(screen.getByLabelText('Component name')).toHaveValue('Rload')
    })

    it('rotates, mirrors and deletes the selected part from the panel', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      fireEvent.mouseDown(canvas().querySelector('[data-comp="R1"]'), { button: 0, clientX: 100 + OFF, clientY: OFF })
      fireEvent.mouseUp(window)
      fireEvent.click(screen.getByRole('button', { name: /Rotate/ }))
      fireEvent.click(screen.getByRole('button', { name: /Mirror/ }))
      let r1 = JSON.parse(localStorage.getItem(STORAGE)).components[1]
      expect(r1).toMatchObject({ rotation: 90, mirror: true })
      fireEvent.click(screen.getByRole('button', { name: /Delete/ }))
      const doc = JSON.parse(localStorage.getItem(STORAGE))
      expect(doc.components.map((c) => c.id)).toEqual(['P1', 'P2'])
      expect(doc.wires).toEqual([])
    })

    it('undoes with Ctrl+Z and redoes with Ctrl+Y outside text fields', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      fireEvent.click(canvas().querySelector('[data-comp="R1"]'))
      fireEvent.mouseDown(canvas().querySelector('[data-comp="R1"]'), { button: 0, clientX: 100 + OFF, clientY: OFF })
      fireEvent.mouseUp(window)
      fireEvent.keyDown(window, { key: 'Delete' })
      expect(canvas().querySelector('[data-comp="R1"]')).toBeNull()
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(canvas().querySelector('[data-comp="R1"]')).not.toBeNull()
      fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
      expect(canvas().querySelector('[data-comp="R1"]')).toBeNull()
    })

    it('writes the sweep and the substrate into the document', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      fireEvent.change(screen.getByLabelText('Sweep stop'), { target: { value: '20' } })
      fireEvent.change(screen.getByLabelText('Sweep scale'), { target: { value: 'log' } })
      fireEvent.change(screen.getByLabelText('Substrate relative permittivity'), { target: { value: '3.8' } })
      const doc = JSON.parse(localStorage.getItem(STORAGE))
      expect(doc.sweep).toMatchObject({ stop: '20', scale: 'log' })
      expect(doc.substrate.eps_r).toBe('3.8')
    })

    it('starts a new schematic', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      fireEvent.click(screen.getByRole('button', { name: /New/ }))
      expect(canvas().querySelectorAll('[data-comp]')).toHaveLength(0)
      expect(JSON.parse(localStorage.getItem(STORAGE)).components).toEqual([])
      expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    })
  })

  describe('analysis', () => {
    it('solves the stored schematic and plots the S-parameters', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      expect(await screen.findByText('3 points · 2 ports', {}, { timeout: 3000 })).toBeInTheDocument()
      expect(findSolveCalls()).toHaveLength(1)
      expect(findSolveCalls()[0].body.doc.components.map((c) => c.id)).toEqual(['P1', 'R1', 'P2'])
      expect(screen.getByRole('img', { name: '|S| (dB) versus Frequency (GHz)' })).toBeInTheDocument()
      expect(screen.getByText(/Ports: 1 = P1 \(50 Ω\) · 2 = P2 \(50 Ω\)/)).toBeInTheDocument()
      for (const s of ['S11', 'S21', 'S12', 'S22']) expect(screen.getByRole('checkbox', { name: s })).toBeChecked()
    })

    it('shows the read-outs of the selected part', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByText('3 points · 2 ports', {}, { timeout: 3000 })
      fireEvent.mouseDown(canvas().querySelector('[data-comp="R1"]'), { button: 0, clientX: 100 + OFF, clientY: OFF })
      fireEvent.mouseUp(window)
      expect(screen.getByText('Z0')).toBeInTheDocument()
      expect(screen.getByText('51.5 ohm')).toBeInTheDocument()
    })

    it('solves again as the schematic changes, only once for a burst of edits, and not when switched off', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByText('3 points · 2 ports', {}, { timeout: 3000 })
      fireEvent.change(screen.getByLabelText('Sweep stop'), { target: { value: '12' } })
      fireEvent.change(screen.getByLabelText('Sweep stop'), { target: { value: '14' } })
      await waitFor(() => expect(findSolveCalls()).toHaveLength(2), { timeout: 3000 })
      expect(findSolveCalls()[1].body.doc.sweep.stop).toBe('14')
      fireEvent.click(screen.getByRole('checkbox', { name: /Solve as I edit/ }))
      fireEvent.change(screen.getByLabelText('Sweep stop'), { target: { value: '16' } })
      await new Promise((r) => setTimeout(r, 600))
      expect(findSolveCalls()).toHaveLength(2)
      fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
      await waitFor(() => expect(findSolveCalls()).toHaveLength(3))
      expect(findSolveCalls()[2].body.doc.sweep.stop).toBe('16')
    })

    it('switches the plotted quantity, hides a trace, and draws the Smith chart for reflections', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByText('3 points · 2 ports', {}, { timeout: 3000 })
      fireEvent.click(screen.getByRole('checkbox', { name: 'S12' }))
      expect(screen.getByRole('checkbox', { name: 'S12' })).not.toBeChecked()
      fireEvent.change(screen.getByLabelText('Quantity to plot'), { target: { value: 'phase' } })
      expect(screen.getByRole('img', { name: 'Phase (°) versus Frequency (GHz)' })).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('Quantity to plot'), { target: { value: 'smith' } })
      expect(screen.getByRole('img', { name: 'Smith chart' })).toBeInTheDocument()
      expect(screen.queryByRole('checkbox', { name: 'S21' })).toBeNull() // reflections only
      expect(screen.getByRole('checkbox', { name: 'S11' })).toBeChecked()
    })

    it('downloads the result as a Touchstone file named by the schematic and port count', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByText('3 points · 2 ports', {}, { timeout: 3000 })
      fireEvent.click(screen.getByRole('button', { name: /\.s2p/ }))
      expect(downloads).toEqual(['rc.s2p'])
      const blob = URL.createObjectURL.mock.calls[0][0]
      expect(await blob.text()).toMatch(/# GHz S RI R 50/)
    })

    it('shows a problem against the part that has it, and can select that part', async () => {
      routes['/schematic/skrf/solve'] = { ok: false, error: 'R1 resistance: cannot read "lots" as a number in ohm', component: 'R1' }
      seed(DOC)
      render(<SchematicSkrf />)
      expect(await screen.findByText(/R1 resistance: cannot read/, {}, { timeout: 3000 })).toBeInTheDocument()
      expect(screen.getByText('Needs attention')).toBeInTheDocument()
      expect(canvas().querySelector('[data-comp="R1"]')).toHaveClass('error')
      fireEvent.click(screen.getByRole('button', { name: 'Show R1' }))
      expect(screen.getByLabelText('Resistance')).toBeInTheDocument()
    })

    it('shows a solver failure that is an HTTP error', async () => {
      routes['/schematic/skrf/solve'] = { status: 500, body: { detail: 'boom' } }
      seed(DOC)
      render(<SchematicSkrf />)
      expect(await screen.findByText(/500 boom/, {}, { timeout: 3000 })).toBeInTheDocument()
    })

    it('lists the solver warnings', async () => {
      routes['/schematic/skrf/solve'] = { ...SOLVED, warnings: ['R9 is not connected to any port, so it was ignored'] }
      seed(DOC)
      render(<SchematicSkrf />)
      expect(await screen.findByText(/R9 is not connected to any port/, {}, { timeout: 3000 })).toBeInTheDocument()
    })
  })

  describe('junction modes', () => {
    it('is offered only when the schematic has a junction', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByText('3 points · 2 ports', {}, { timeout: 3000 })
      expect(screen.queryByTestId('junction-modes')).toBeNull()
    })

    it('finds the modes of the chosen junction and lists them with the cross-Kerr matrix', async () => {
      seed(JJ_DOC)
      render(<SchematicSkrf />)
      const card = await screen.findByTestId('junction-modes')
      fireEvent.change(within(card).getByLabelText('Mode search start'), { target: { value: '2' } })
      fireEvent.change(within(card).getByLabelText('Mode search stop'), { target: { value: '9' } })
      fireEvent.click(within(card).getByRole('button', { name: /Find modes/ }))
      expect(await within(card).findByText('5.1')).toBeInTheDocument()
      const sent = calls.find((c) => c.url.endsWith('/schematic/skrf/modes')).body
      expect(sent).toMatchObject({ component: 'J1', f_start_ghz: 2, f_stop_ghz: 9 })
      expect(within(card).getByText('6.9')).toBeInTheDocument()
      expect(within(card).getByText('∞')).toBeInTheDocument() // no loss: infinite Q
      expect(within(card).getByText('-220')).toBeInTheDocument()
      expect(within(card).getByRole('heading', { name: /Cross-Kerr/ })).toBeInTheDocument()
      expect(within(card).getByText('-440')).toBeInTheDocument()
    })

    it('searches the sweep range when the range is left blank, and says when nothing is found', async () => {
      routes['/schematic/skrf/modes'] = { ok: true, component: 'J1', lj_nh: 11, cj_ff: 2, ej_ghz: 15, range_ghz: [1, 10], modes: [], cross_kerr_mhz: [] }
      seed(JJ_DOC)
      render(<SchematicSkrf />)
      const card = await screen.findByTestId('junction-modes')
      fireEvent.click(within(card).getByRole('button', { name: /Find modes/ }))
      expect(await within(card).findByText(/No mode between 1 and 10 GHz/)).toBeInTheDocument()
      expect(calls.find((c) => c.url.endsWith('/schematic/skrf/modes')).body).toMatchObject({ f_start_ghz: null, f_stop_ghz: null })
    })

    it('marks the modes outdated when the schematic changes afterwards', async () => {
      seed(JJ_DOC)
      render(<SchematicSkrf />)
      const card = await screen.findByTestId('junction-modes')
      fireEvent.click(within(card).getByRole('button', { name: /Find modes/ }))
      await within(card).findByText('5.1')
      expect(card).not.toHaveClass('stale')
      fireEvent.change(screen.getByLabelText('Sweep stop'), { target: { value: '12' } })
      expect(card).toHaveClass('stale')
      expect(within(card).getByText(/schematic changed since these modes were found/)).toBeInTheDocument()
    })

    it('models the qubit up to the top of the range and hands the scqubits document over', async () => {
      const scqDoc = { engine: 'scq', name: 'jj_J1_qubit', settings: { diag: 'default' }, components: [], wires: [] }
      routes['/schematic/skrf/qubit'] = {
        ok: true, component: 'J1', lj_nh: 11, cj_ff: 2, ej_ghz: 14.9, ec_ghz: 0.22, c_sigma_ff: 90, c0_ff: 90, l_rest_nh: 0, top_ghz: 9,
        oscillators: [{ id: 'R1', f_ghz: 7.0, c_ff: 1e5, l_nh: 0.004, q: 100000, kappa_khz: 50, g_mhz: 60 }],
        scq_doc: scqDoc,
        summary: { f01_ghz: 4.9, alpha_mhz: -250, oscillators: [{ id: 'R1', f0_ghz: 7.01, f1_ghz: 7.0, chi_mhz: -0.5, lamb_mhz: 2.5 }] },
      }
      const onHandoff = vi.fn()
      seed(JJ_DOC)
      render(<SchematicSkrf onHandoff={onHandoff} />)
      fireEvent.change(within(await screen.findByTestId('junction-modes')).getByLabelText('Mode search stop'), { target: { value: '9' } })
      const card = screen.getByTestId('qubit-model')
      fireEvent.click(within(card).getByRole('button', { name: /Model the qubit/ }))
      expect(await within(card).findByText(/f₀₁ = 4.9 GHz/)).toBeInTheDocument()
      expect(calls.find((c) => c.url.endsWith('/schematic/skrf/qubit')).body).toMatchObject({ component: 'J1', f_stop_ghz: 9 })
      expect(within(card).getByText('-0.5')).toBeInTheDocument() // chi
      expect(within(card).getByText('60')).toBeInTheDocument() // g
      fireEvent.click(within(card).getByRole('button', { name: /Open in scqubits/ }))
      expect(onHandoff).toHaveBeenCalledWith('scq', scqDoc)
    })

    it('reports a mode search problem and an impossible range without asking the backend', async () => {
      routes['/schematic/skrf/modes'] = { ok: false, error: 'J1: both terminals are on the same node', component: 'J1' }
      seed(JJ_DOC)
      render(<SchematicSkrf />)
      const card = await screen.findByTestId('junction-modes')
      fireEvent.click(within(card).getByRole('button', { name: /Find modes/ }))
      expect(await within(card).findByText(/both terminals are on the same node/)).toBeInTheDocument()
      const before = calls.length
      fireEvent.change(within(card).getByLabelText('Mode search start'), { target: { value: '9' } })
      fireEvent.change(within(card).getByLabelText('Mode search stop'), { target: { value: '3' } })
      fireEvent.click(within(card).getByRole('button', { name: /Find modes/ }))
      expect(await within(card).findByText(/needs a start above 0 and a stop above the start/)).toBeInTheDocument()
      expect(calls.slice(before).some((c) => c.url.endsWith('/modes'))).toBe(false)
    })
  })

  describe('saving and opening', () => {
    it('saves the document and says where', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
      expect(await screen.findByText('Saved D:/s/rc.skrf.schematic.json')).toBeInTheDocument()
      expect(calls.find((c) => c.url.endsWith('/schematic/skrf/save')).body.doc.name).toBe('rc')
    })

    it('reports a save that fails', async () => {
      routes['/schematic/skrf/save'] = { status: 400, body: { detail: 'Folder must be an absolute path' } }
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Folder must be an absolute path')
    })

    it('opens a saved schematic from the list and starts its history afresh', async () => {
      routes['/schematic/skrf/documents/open'] = { ...JJ_DOC, name: 'qubit' }
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      const open = screen.getByLabelText('Open a saved schematic')
      await waitFor(() => expect(within(open).getByRole('option', { name: 'rc' })).toBeInTheDocument())
      fireEvent.change(open, { target: { value: 'D:/s/rc.skrf.schematic.json' } })
      await waitFor(() => expect(canvas().querySelector('[data-comp="J1"]')).not.toBeNull())
      expect(screen.getByLabelText('Schematic name')).toHaveValue('qubit')
      expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
      expect(calls.find((c) => c.url.endsWith('/documents/open')).body).toEqual({ path: 'D:/s/rc.skrf.schematic.json' })
    })

    it('shows a file that cannot be opened', async () => {
      routes['/schematic/skrf/documents/open'] = { status: 400, body: { detail: 'Not a schematic file' } }
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      const open = screen.getByLabelText('Open a saved schematic')
      await waitFor(() => expect(within(open).getByRole('option', { name: 'rc' })).toBeInTheDocument())
      fireEvent.change(open, { target: { value: 'D:/s/rc.skrf.schematic.json' } })
      expect(await screen.findByRole('alert')).toHaveTextContent('Not a schematic file')
    })

    it('survives leaving the page: the document comes back from the browser', async () => {
      seed(DOC)
      const first = render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      first.unmount()
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      expect(canvas().querySelectorAll('[data-comp]')).toHaveLength(3)
    })

    it('starts empty when the stored document is damaged', async () => {
      localStorage.setItem(STORAGE, '{not json')
      render(<SchematicSkrf />)
      await screen.findByRole('button', { name: /Resistor/ })
      expect(canvas().querySelectorAll('[data-comp]')).toHaveLength(0)
    })
  })

  it('Stop ends a solve in progress: the badge says Stopped', async () => {
    seed(DOC)
    render(<SchematicSkrf />)
    await waitFor(() => expect(findSolveCalls().length).toBeGreaterThan(0), { timeout: 3000 })
    await screen.findByText(/\d+ points · /) // the status badge (the sweep panel also says "points")
    fireEvent.click(screen.getByRole('checkbox', { name: /Solve as I edit/ }))
    const stops = holdUntilStopped('/schematic/skrf/solve', '/schematic/skrf/stop')
    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^Stop/ }))
    expect(await screen.findByText('Stopped')).toBeInTheDocument()
    expect(stops).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull()
  })

  it('Solve as I edit is off by default: nothing is solved until Analyze; turned on, it is remembered', async () => {
    localStorage.removeItem('qudes.schematic.skrf.auto')
    seed(DOC)
    const first = render(<SchematicSkrf />)
    const box = await screen.findByRole('checkbox', { name: /Solve as I edit/ })
    expect(box).not.toBeChecked()
    await new Promise((r) => setTimeout(r, 600))
    expect(findSolveCalls()).toHaveLength(0)
    expect(screen.getByText('Press Analyze to solve the circuit.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    await waitFor(() => expect(findSolveCalls()).toHaveLength(1))
    fireEvent.click(box)
    expect(localStorage.getItem('qudes.schematic.skrf.auto')).toBe('1')
    first.unmount()
    render(<SchematicSkrf />)
    expect(await screen.findByRole('checkbox', { name: /Solve as I edit/ })).toBeChecked()
  })

  it('Analyze uses the solver chosen beside it: Hybrid by default, or scikit-rf Circuit (kept with the schematic)', async () => {
    seed(DOC)
    render(<SchematicSkrf />)
    const solver = await screen.findByRole('combobox', { name: 'Solver' })
    expect(solver).toHaveValue('hybrid')
    fireEvent.change(solver, { target: { value: 'circuit' } })
    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    await waitFor(() => expect(findSolveCalls().at(-1)?.body.doc.sweep.solver).toBe('circuit'))
    expect(JSON.parse(localStorage.getItem(STORAGE)).sweep.solver).toBe('circuit')
  })

  it('the sweep and substrate come first in the left column, then the parts', async () => {
    render(<SchematicSkrf />)
    await screen.findByText('Sweep and substrate')
    const left = screen.getByRole('complementary', { name: 'Components' })
    const setup = left.querySelector('.sch-setup')
    const palette = left.querySelector('.sch-palette')
    expect(setup.compareDocumentPosition(palette) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByLabelText('Substrate loss tangent')).toHaveValue('1e-7')
    expect(screen.getByLabelText('Substrate height')).toHaveValue('500')
    expect(screen.getByLabelText('Metal thickness')).toHaveValue('200')
  })

  it('the sweep is set by its number of points or by its frequency spacing - the other is worked out', async () => {
    seed({ ...DOC, sweep: { ...DOC.sweep, start: '6.2', stop: '7.6', points: '14001' } })
    render(<SchematicSkrf />)
    await screen.findByText('Sweep and substrate')
    expect(screen.getByTestId('sweep-derived')).toHaveTextContent('Spacing 0.1 MHz')
    fireEvent.change(screen.getByLabelText('Sweep set by'), { target: { value: 'step' } })
    expect(screen.getByLabelText('Sweep frequency spacing')).toHaveValue('0.1') // carried over: the same sweep
    expect(screen.queryByLabelText('Sweep points')).toBeNull()
    fireEvent.change(screen.getByLabelText('Sweep frequency spacing'), { target: { value: '0.3' } })
    expect(screen.getByTestId('sweep-derived')).toHaveTextContent('4,667 points, the last at 7.5998 GHz')
    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    await waitFor(() => expect(findSolveCalls().at(-1)?.body.doc.sweep).toMatchObject({ by: 'step', step: '0.3' }))
    fireEvent.change(screen.getByLabelText('Sweep set by'), { target: { value: 'points' } })
    expect(screen.getByLabelText('Sweep points')).toHaveValue('4667')
    fireEvent.change(screen.getByLabelText('Sweep scale'), { target: { value: 'log' } })
    expect(screen.getByLabelText('Sweep set by')).toBeDisabled()
  })

  it('no Properties column while nothing is selected; selecting a part shows its properties there', async () => {
    seed(DOC)
    render(<SchematicSkrf />)
    await screen.findByText('Sweep and substrate')
    expect(screen.queryByRole('complementary', { name: 'Properties' })).toBeNull()
    expect(screen.queryByText('scikit-rf schematic')).toBeNull()
    expect(document.querySelector('.sch-main')).toHaveClass('no-right')
    fireEvent.mouseDown(canvas().querySelector('[data-comp="R1"]'), { button: 0, clientX: 100 + OFF, clientY: OFF })
    fireEvent.mouseUp(window)
    const props = await screen.findByRole('complementary', { name: 'Properties' })
    expect(within(props).getByLabelText('Resistance')).toBeInTheDocument()
    expect(document.querySelector('.sch-main')).not.toHaveClass('no-right')
    // its close button clears the selection: the column goes again
    fireEvent.click(within(props).getByRole('button', { name: 'Close the properties' }))
    expect(screen.queryByRole('complementary', { name: 'Properties' })).toBeNull()
    expect(document.querySelector('.sch-main')).toHaveClass('no-right')
  })

  describe('non-uniform sweeps', () => {
    const RESOLVED = { ...SOLVED, resonances: [{ f_ghz: 1.0000001234, kappa_mhz: 0.4, resolved: true }], refined: [], passes: 1 }
    it('Passes: single or auto-refine, sent with Analyze; what auto-refine added can be kept as windows', async () => {
      routes['/schematic/skrf/solve'] = { ...RESOLVED, refined: [{ center: '1.0000001234', span: '8', points: '1001', kappa_mhz: 0.4, resolved: true }], passes: 3 }
      seed(DOC)
      render(<SchematicSkrf />)
      const passes = await screen.findByRole('combobox', { name: 'Analysis passes' })
      expect(passes).toHaveValue('single')
      fireEvent.change(passes, { target: { value: 'auto' } })
      fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
      await waitFor(() => expect(findSolveCalls().at(-1)?.body.doc.sweep.mode).toBe('auto'))
      expect(await screen.findByText(/Auto-refine: 3 passes, a window around 1 resonance/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Keep them as refinement windows' }))
      expect(JSON.parse(localStorage.getItem(STORAGE)).sweep.windows).toEqual([{ center: '1.0000001234', span: '8', points: '1001' }])
      expect(screen.getAllByTestId('refine-window')).toHaveLength(1)
      fireEvent.click(screen.getByRole('button', { name: 'Keep them as refinement windows' })) // not twice
      expect(JSON.parse(localStorage.getItem(STORAGE)).sweep.windows).toHaveLength(1)
    })

    it('the resonances found are listed; picking one offers a window around it, which goes into the sweep', async () => {
      routes['/schematic/skrf/solve'] = RESOLVED
      seed(DOC)
      render(<SchematicSkrf />)
      await screen.findByRole('combobox', { name: 'Analysis passes' })
      fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
      const row = await screen.findByRole('row', { name: /1\.000000123/ })
      expect(row).toHaveTextContent('400')
      fireEvent.click(row)
      expect(screen.getByText(/a resonance at 1\.000000123 GHz, κ ≈ 400 kHz/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /Add a refinement window \(8 MHz, 3043 points, dense at the line\)/ }))
      expect(JSON.parse(localStorage.getItem(STORAGE)).sweep.windows).toEqual([{ center: '1.0000001234', span: '8', points: '3043', shape: 'lorentzian', kappa: '0.4' }])
      fireEvent.click(screen.getByRole('button', { name: /Remove window 1/ }))
      expect(JSON.parse(localStorage.getItem(STORAGE)).sweep.windows).toEqual([])
    })

    it('the auto-refine spacing (Hz) and width (linewidths) are set in the sweep panel, with the points they make', async () => {
      routes['/schematic/skrf/solve'] = RESOLVED
      seed(DOC)
      render(<SchematicSkrf />)
      expect(await screen.findByLabelText('Auto-refine spacing')).toHaveValue('200')
      expect(screen.getByLabelText('Auto-refine width')).toHaveValue('20')
      fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
      // one line of kappa 400 kHz, 20 linewidths spaced as the line, 200 Hz apart at its dip
      await waitFor(() => expect(screen.getByTestId('refine-estimate')).toHaveTextContent('about 3,043 points'))
      fireEvent.change(screen.getByLabelText('Auto-refine spacing'), { target: { value: '500' } })
      fireEvent.change(screen.getByLabelText('Auto-refine width'), { target: { value: '10' } })
      expect(screen.getByTestId('refine-estimate')).toHaveTextContent('about 1,178 points')
      fireEvent.click(await screen.findByRole('row', { name: /1\.000000123/ }))
      expect(screen.getByRole('button', { name: /Add a refinement window \(4 MHz, 1178 points, dense at the line\)/ })).toBeInTheDocument()
    })

    it('a window by hand can be spaced as a line, with its linewidth; the table gives each dip, its depth and spacing', async () => {
      routes['/schematic/skrf/solve'] = { ...RESOLVED, resonances: [{ ...RESOLVED.resonances[0], dip_ghz: 1.0000001567, dip_db: -62.5, dip_spacing_hz: 2 }] }
      seed(DOC)
      render(<SchematicSkrf />)
      fireEvent.click(await screen.findByRole('button', { name: 'Add a window' }))
      fireEvent.change(screen.getByLabelText('Window 1 spacing'), { target: { value: 'lorentzian' } })
      fireEvent.change(screen.getByLabelText('Window 1 linewidth'), { target: { value: '0.3' } })
      fireEvent.blur(screen.getByLabelText('Window 1 linewidth'))
      expect(JSON.parse(localStorage.getItem(STORAGE)).sweep.windows[0]).toMatchObject({ shape: 'lorentzian', kappa: '0.3' })
      fireEvent.change(screen.getByLabelText('Window 1 spacing'), { target: { value: 'even' } })
      expect(JSON.parse(localStorage.getItem(STORAGE)).sweep.windows[0]).toEqual({ center: '5.5', span: '10', points: '1001' })
      fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
      const row = await screen.findByRole('row', { name: /1\.000000157/ }) // the dip, not where S changes fastest
      expect(row).toHaveTextContent('-62.5')
      expect(row.cells[3]).toHaveTextContent('2')
    })

    it('a window can be added and edited by hand in the sweep panel', async () => {
      seed(DOC)
      render(<SchematicSkrf />)
      fireEvent.click(await screen.findByRole('button', { name: 'Add a window' }))
      fireEvent.change(screen.getByLabelText('Window 1 center'), { target: { value: '6.95' } })
      fireEvent.change(screen.getByLabelText('Window 1 span'), { target: { value: '5' } })
      fireEvent.blur(screen.getByLabelText('Window 1 span'))
      expect(JSON.parse(localStorage.getItem(STORAGE)).sweep.windows).toEqual([{ center: '6.95', span: '5', points: '1001' }])
    })
  })

  it('Stop right after Analyze: the stop names the solve, which shows Stopped at once though it has not answered', async () => {
    seed(DOC)
    render(<SchematicSkrf />)
    await screen.findByRole('combobox', { name: 'Analysis passes' })
    const base = globalThis.fetch
    const bodies = {}
    globalThis.fetch = vi.fn((url, opts) => {
      const u = String(url)
      if (u.endsWith('/schematic/skrf/solve')) {
        bodies.solve = JSON.parse(opts.body)
        return new Promise(() => {}) // the backend has not answered (it may not even have started it)
      }
      if (u.endsWith('/schematic/skrf/stop')) {
        bodies.stop = JSON.parse(opts.body)
        return Promise.resolve(new Response(JSON.stringify({ stopped: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      }
      return base(url, opts)
    })
    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    // sent, not answered (on a busy machine the click on Stop could otherwise come before the page sent the solve)
    await waitFor(() => expect(bodies.solve).toBeDefined())
    fireEvent.click(await screen.findByRole('button', { name: /^Stop/ }))
    expect(await screen.findByText('Stopped')).toBeInTheDocument()
    expect(bodies.solve.run).toMatch(/^skrf-/)
    expect(bodies.stop).toEqual({ runs: [bodies.solve.run] })
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull())
  })

  it('Analyze and Stop before the solve an edit scheduled: no solve starts after Stop', async () => {
    seed(DOC) // Solve as I edit is on here: opening the page schedules a solve
    render(<SchematicSkrf />)
    const base = globalThis.fetch
    const solves = []
    globalThis.fetch = vi.fn((url, opts) => {
      const u = String(url)
      if (u.endsWith('/schematic/skrf/solve')) {
        solves.push(JSON.parse(opts.body).run)
        return new Promise(() => {})
      }
      if (u.endsWith('/schematic/skrf/stop')) {
        return Promise.resolve(new Response(JSON.stringify({ stopped: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      }
      return base(url, opts)
    })
    // At once, before the scheduled solve is due
    fireEvent.click(await screen.findByRole('button', { name: /Analyze/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^Stop/ }))
    expect(await screen.findByText('Stopped')).toBeInTheDocument()
    await new Promise((r) => setTimeout(r, 800)) // well past the 350 ms delay of the scheduled solve
    expect(solves).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull()
  })

  it('Export saves the schematic as a picture: the circuit alone, cropped to it with a margin, its looks inline', async () => {
    seed(DOC)
    render(<SchematicSkrf />)
    await screen.findByRole('combobox', { name: 'Analysis passes' })
    const saved = []
    URL.createObjectURL = vi.fn((b) => {
      saved.push(b)
      return 'blob:x'
    })
    const names = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
      names.push(this.download)
    })
    SVGElement.prototype.getBBox = () => ({ x: -42, y: -30, width: 290, height: 60 }) // jsdom has no layout
    fireEvent.click(screen.getByRole('button', { name: /Export/ }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Schematic as SVG (vector)' }))
    })
    delete SVGElement.prototype.getBBox
    expect(names).toEqual(['rc_schematic.svg'])
    const text = await saved[0].text()
    expect(text).toContain('viewBox="-66 -54 338 108"') // the circuit and 24 px round it
    expect(text).not.toMatch(/class=|sch-bg|url\(#sch-grid\)/)
    expect(text).toContain('>R1<') // its parts and their labels
    const shown = canvas().querySelectorAll('polyline:not(.sch-wire-hit)').length
    expect(text.match(/<polyline/g)?.length).toBe(shown) // the wires and the symbols, without the wires' click areas
  })

  it('fits the resonances: method and trace chosen, each line within +-N linewidths, results in the table, the fit drawn and viewed', async () => {
    // a line at 5 GHz of linewidth 4 GHz (the three samples of SOLVED are all within +-10 linewidths of it)
    routes['/schematic/skrf/solve'] = { ...SOLVED, resonances: [{ f_ghz: 5, kappa_mhz: 4000, resolved: true }] }
    routes['/schematic/skrf/fit'] = (b) => ({
      ok: true, method: b.method, kind: b.kind, fr: 5.0000012e9, ql: 1200, qc: 2000, phi: 0.1, qi: 3100, kappa: 4.16e6,
      errors: { ql: 3, qc: 5, qi: 40 }, a: 1, tau: 2e-9, fit_re: b.s_re.map((v) => v * 0.99), fit_im: b.s_im,
    })
    localStorage.removeItem('qudes.schematic.skrf.auto') // one solve (a new result clears the fits)
    seed(DOC)
    render(<SchematicSkrf />)
    fireEvent.click(await screen.findByRole('button', { name: /Analyze/ }))
    await screen.findByRole('button', { name: 'Fit all' })
    expect(screen.getByLabelText('Fit method')).toHaveValue('circle')
    expect(screen.getByLabelText('Fit trace')).toHaveValue('1-0') // S21: two ports, a notch
    fireEvent.change(screen.getByLabelText('Fit method'), { target: { value: 'magnitude' } })
    fireEvent.change(screen.getByLabelText('Fit method'), { target: { value: 'circle' } })
    fireEvent.click(screen.getByRole('button', { name: 'Fit all' }))
    const row = await screen.findByRole('row', { name: /3100/ })
    expect(row).toHaveTextContent('1200 ± 3')
    expect(row).toHaveTextContent('4166.7 ± 10') // κ/2π = fr / Ql in kHz, its error from Ql's
    expect(row).toHaveTextContent('5.000001200')
    const sent = calls.find((c) => c.url.endsWith('/schematic/skrf/fit')).body
    expect(sent).toMatchObject({ method: 'circle', kind: 'notch', f_ghz: [1, 5, 10] })
    expect(sent.s_re).toEqual(SOLVED.s_re[1][0])
    // drawn over S21 (dashed), and viewed in the complex plane
    expect(document.querySelector('.sch-skrf-chart polyline[stroke-dasharray]')).not.toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'View' }))
    expect(screen.getByRole('img', { name: 'Im S versus Re S' })).toBeInTheDocument()
    // one plot at a time, chosen
    const plot = screen.getByRole('combobox', { name: 'Fit plot' })
    expect(within(plot).getAllByRole('option').map((o) => o.value)).toEqual(['complex', 'db', 'phase'])
    fireEvent.change(plot, { target: { value: 'phase' } })
    expect(screen.getByRole('img', { name: 'Phase (deg, unwrapped) versus Frequency (GHz)' })).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'Im S versus Re S' })).toBeNull()
    fireEvent.change(plot, { target: { value: 'complex' } })
    expect(screen.getByText(/cable delay 2 ns/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear fits' }))
    expect(screen.queryByRole('row', { name: /3100/ })).toBeNull()
  })
})
