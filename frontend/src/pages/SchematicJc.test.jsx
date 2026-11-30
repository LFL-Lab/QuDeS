import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SchematicJc from './SchematicJc.jsx'
import { holdUntilStopped } from '../test-utils/holdUntilStopped.js'

// Schematic tab, JosephsonCircuits engine: its own small library (ports, R, C, L, junctions, SQUIDs, mutual inductance),
// its own document with the harmonic-balance setup, and harmonic balance as its analysis. The backend is mocked here; the
// numbers are tested against Julia in the backend suite.

const STORAGE = 'qudes.schematic.jc.doc.v1'
const OFF = 48 // jsdom has no layout: the sheet's view is the plain fallback (offset 48, scale 1)

const p = (key, label, unit = '', def = '', extra = {}) => ({ key, label, unit, default: def, ...extra })
const CATALOG = {
  engine: 'jc',
  categories: ['Ports & wires', 'Lumped', 'Josephson', 'Coupling'],
  components: [
    { type: 'port', label: 'Port', category: 'Ports & wires', prefix: 'P', terminals: ['p'], description: 'JC port', params: [p('num', 'Port number', '', ''), p('z0', 'Impedance', 'ohm', '50')] },
    { type: 'ground', label: 'Ground', category: 'Ports & wires', prefix: 'GND', terminals: ['g'], description: 'Ground', params: [] },
    { type: 'capacitor', label: 'Capacitor', category: 'Lumped', prefix: 'C', terminals: ['1', '2'], description: 'Capacitor', params: [p('c', 'Capacitance', 'fF', '100'), p('tand', 'Loss tangent', '', '0')] },
    { type: 'inductor', label: 'Inductor', category: 'Lumped', prefix: 'L', terminals: ['1', '2'], description: 'Inductor', params: [p('l', 'Inductance', 'nH', '10'), p('tand', 'Loss tangent', '', '0')] },
    { type: 'jj', label: 'Josephson junction', category: 'Josephson', prefix: 'J', terminals: ['1', '2'], description: 'Lj', params: [p('ic', 'Critical current Ic', 'nA', '30'), p('cj', 'Capacitance Cj', 'fF', '2')] },
    {
      type: 'mutual',
      label: 'Mutual inductance',
      category: 'Coupling',
      prefix: 'K',
      terminals: [],
      description: 'K between two inductors',
      params: [
        p('l1', 'First inductor', '', '', { kind: 'component', of: ['inductor'] }),
        p('l2', 'Second inductor', '', '', { kind: 'component', of: ['inductor'] }),
        p('k', 'Coupling coefficient k', '', '0.1'),
      ],
    },
  ],
  hb: {},
}

const comp = (id, type, x, y, params = {}) => ({ id, type, x, y, rotation: 0, mirror: false, params })
const wire = (id, a, b) => ({ id, a: { component: a[0], terminal: a[1] }, b: { component: b[0], terminal: b[1] }, route: 'hv' })
const HB = {
  signal: { start: '4.7', stop: '4.8', points: '51' },
  pumps: [{ freq: '4.75001', port: '1', power: '-127.00023087' }],
  dc: { port: '1', current: '0' },
  npump: '20',
  nmod: '10',
  mixing: 'four',
}
const JPA = {
  engine: 'jc',
  name: 'jpa',
  hb: HB,
  components: [
    comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
    comp('Cc', 'capacitor', 120, 0, { c: '100', tand: '0' }),
    comp('J1', 'jj', 260, 80, { ic: '329.1059', cj: '1000' }),
    comp('G1', 'ground', 260, 160),
  ],
  wires: [wire('w1', ['P1', 'p'], ['Cc', '1']), wire('w2', ['Cc', '2'], ['J1', '1']), wire('w3', ['J1', '2'], ['G1', 'g'])],
}
const TRANSFORMER = {
  ...JPA,
  name: 'xfmr',
  components: [comp('L1', 'inductor', 0, 0, { l: '5', tand: '0' }), comp('L2', 'inductor', 200, 0, { l: '7', tand: '0' }), comp('C1', 'capacitor', 400, 0, { c: '1', tand: '0' })],
  wires: [],
}

const SOLVED = {
  ok: true,
  pumped: true,
  freq_ghz: [4.7, 4.75, 4.8],
  ports: [{ id: 'P1', z0: 50 }],
  pumps: [{ freq_ghz: 4.75001, port: 1, dbm: -127.00023, current_ua: 0.00565 }],
  modes: [[0], [-2]],
  signal_mode: [0],
  s_re: [[[-1.1, -4.5, -1.1]]],
  s_im: [[[0, 0, 0]]],
  conversion: [{ mode: [-2], s_re: [[[0.3, 1, 0.3]]], s_im: [[[0, 0, 0]]] }],
  qe: [[[1, 1, 1]]],
  cm: [[1, 1, 1]],
  junction_drive: [{ id: 'J1', name: 'Lj1', phase: [0.1454] }],
  warnings: [],
  version: '0.5.4',
}

let routes
let calls
function respond(url, body) {
  const path = String(url).replace(/^.*\/api/, '')
  const key = Object.keys(routes).find((k) => path.startsWith(k))
  const r = key ? routes[key] : { status: 404, body: { detail: 'no route' } }
  const out = typeof r === 'function' ? r(body) : r
  return new Response(JSON.stringify(out.status ? out.body : out), { status: out.status ?? 200, headers: { 'Content-Type': 'application/json' } })
}
const seed = (doc) => localStorage.setItem(STORAGE, JSON.stringify(doc))
const stored = () => JSON.parse(localStorage.getItem(STORAGE))
const canvas = () => screen.getByTestId('schematic-canvas')
const clickSheet = (x, y) => fireEvent.mouseDown(canvas(), { button: 0, clientX: x + OFF, clientY: y + OFF })
const select = (id, x, y) => {
  fireEvent.mouseDown(canvas().querySelector(`[data-comp="${id}"]`), { button: 0, clientX: x + OFF, clientY: y + OFF })
  fireEvent.mouseUp(window)
}

describe('SchematicJc (the JosephsonCircuits engine)', () => {
  beforeEach(() => {
    localStorage.clear()
    calls = []
    routes = {
      '/schematic/jc/catalog': CATALOG,
      '/schematic/jc/status': { available: true, version: 'JosephsonCircuits 0.5.4', note: null },
      '/schematic/jc/solve': SOLVED,
      '/schematic/jc/documents/open': JPA,
      '/schematic/jc/documents': { directory: 'D:/s', documents: [{ name: 'jpa', path: 'D:/s/jpa.jc.schematic.json', modified: 1 }] },
      '/schematic/jc/save': (b) => ({ path: 'D:/s/jpa.jc.schematic.json', doc: b.doc }),
    }
    globalThis.fetch = vi.fn(async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ url: String(url), body })
      return respond(url, body)
    })
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
  })
  afterEach(() => vi.restoreAllMocks())

  describe('library', () => {
    it('lists only what JosephsonCircuits has, with the harmonic-balance setup below the sheet', async () => {
      render(<SchematicJc />)
      expect(await screen.findByRole('button', { name: /Mutual inductance/ })).toBeInTheDocument()
      for (const g of ['Ports & wires', 'Lumped', 'Josephson', 'Coupling']) expect(screen.getByRole('heading', { name: g })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Transmission line|CPW|Touchstone/ })).toBeNull()
      expect(screen.getByTestId('hb-panel')).toBeInTheDocument()
      expect(screen.queryByText('Sweep and substrate')).toBeNull()
      expect(screen.queryByRole('button', { name: /Analyze/ })).toBeNull()
      expect(calls.every((c) => !/\/skrf\//.test(c.url))).toBe(true)
    })

    it('has no scikit-rf analysis: editing the circuit never calls a solver by itself', async () => {
      seed(JPA)
      render(<SchematicJc />)
      await screen.findByRole('button', { name: /Mutual inductance/ })
      select('Cc', 120, 0)
      fireEvent.change(screen.getByLabelText('Capacitance'), { target: { value: '90' } })
      await new Promise((r) => setTimeout(r, 600))
      expect(calls.filter((c) => c.url.endsWith('/solve'))).toHaveLength(0)
    })

    it('reports a library that cannot be loaded and retries', async () => {
      routes['/schematic/jc/catalog'] = { status: 500, body: { detail: 'backend is down' } }
      render(<SchematicJc />)
      expect(await screen.findByText(/Could not load the component library: 500 backend is down/)).toBeInTheDocument()
      routes['/schematic/jc/catalog'] = CATALOG
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByRole('button', { name: /Mutual inductance/ })).toBeInTheDocument()
    })

    it('places a part and writes it into its own document, tagged with its engine', async () => {
      render(<SchematicJc />)
      fireEvent.click(await screen.findByRole('button', { name: /Josephson junction/ }))
      clickSheet(100, 40)
      expect(stored()).toMatchObject({ engine: 'jc', components: [{ id: 'J1', type: 'jj', params: { ic: '30', cj: '2' } }] })
      expect(localStorage.getItem('qudes.schematic.skrf.doc.v1')).toBeNull()
    })
  })

  describe('mutual inductance', () => {
    it('chooses its two inductors from the inductors of the sheet, and only those', async () => {
      seed(TRANSFORMER)
      render(<SchematicJc />)
      fireEvent.click(await screen.findByRole('button', { name: /Mutual inductance/ }))
      clickSheet(200, 100)
      expect(canvas().querySelectorAll('[data-terminal^="K1:"]')).toHaveLength(0)   // it has no terminals
      const first = screen.getByLabelText('First inductor')
      expect([...first.querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'L1', 'L2'])
      fireEvent.change(first, { target: { value: 'L1' } })
      fireEvent.change(screen.getByLabelText('Second inductor'), { target: { value: 'L2' } })
      fireEvent.change(screen.getByLabelText('Coupling coefficient k'), { target: { value: '0.35' } })
      fireEvent.blur(screen.getByLabelText('Coupling coefficient k'))
      expect(stored().components.find((c) => c.id === 'K1').params).toEqual({ l1: 'L1', l2: 'L2', k: '0.35' })
      expect(canvas().querySelector('[data-comp="K1"]')).toHaveTextContent('K1 k=0.35')
    })

    it('follows the rename of an inductor and lets go of one that is deleted', async () => {
      seed({ ...TRANSFORMER, components: [...TRANSFORMER.components, comp('K1', 'mutual', 200, 100, { l1: 'L1', l2: 'L2', k: '0.2' })] })
      render(<SchematicJc />)
      await screen.findByRole('button', { name: /Mutual inductance/ })
      select('L1', 0, 0)
      const name = screen.getByLabelText('Component name')
      fireEvent.change(name, { target: { value: 'Lres' } })
      fireEvent.blur(name)
      expect(stored().components.find((c) => c.id === 'K1').params).toMatchObject({ l1: 'Lres', l2: 'L2' })
      fireEvent.click(screen.getByRole('button', { name: /Delete/ }))
      expect(stored().components.find((c) => c.id === 'K1').params).toMatchObject({ l1: '', l2: 'L2' })
    })
  })

  describe('harmonic balance', () => {
    it('shows the stored setup and runs the document of this engine', async () => {
      seed(JPA)
      render(<SchematicJc />)
      expect(await screen.findByLabelText('Pump 1 power')).toHaveValue('-127.00023087')
      expect(await screen.findByText(/JosephsonCircuits 0\.5\.4/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /Run harmonic balance/ }))
      expect(await screen.findByTestId('hb-peak')).toHaveTextContent(/Peak gain 13\.\d+ dB in S11 at 4\.75/)
      const sent = calls.find((c) => c.url.endsWith('/schematic/jc/solve')).body.doc
      expect(sent).toMatchObject({ engine: 'jc', name: 'jpa', hb: { npump: '20' } })
      expect(sent).not.toHaveProperty('sweep')
      expect(screen.queryByLabelText('Sections per line')).toBeNull() // no lines in this engine
    })

    it('keeps the setup in the document, and outlines the part a run complains about', async () => {
      routes['/schematic/jc/solve'] = { ok: false, error: 'K1: choose the first inductor', component: 'K1' }
      seed({ ...JPA, components: [...JPA.components, comp('K1', 'mutual', 300, 160, { l1: '', l2: '', k: '0.1' })] })
      render(<SchematicJc />)
      fireEvent.change(await screen.findByLabelText('Pump 1 power'), { target: { value: '-111' } })
      expect(stored().hb.pumps[0].power).toBe('-111')
      fireEvent.click(screen.getByRole('button', { name: /Run harmonic balance/ }))
      expect(await screen.findByText(/K1: choose the first inductor/)).toBeInTheDocument()
      await waitFor(() => expect(canvas().querySelector('[data-comp="K1"]')).toHaveClass('error'))
      fireEvent.click(screen.getByRole('button', { name: 'Show K1' }))
      expect(screen.getByLabelText('First inductor')).toBeInTheDocument()
    })
  })

  describe('saving and opening', () => {
    it('saves as a JosephsonCircuits file and says where', async () => {
      seed(JPA)
      render(<SchematicJc />)
      await screen.findByRole('button', { name: /Mutual inductance/ })
      fireEvent.click(screen.getByRole('button', { name: /^\s*Save$/ }))
      expect(await screen.findByText('Saved D:/s/jpa.jc.schematic.json')).toBeInTheDocument()
      expect(calls.find((c) => c.url.endsWith('/schematic/jc/save')).body.doc.engine).toBe('jc')
    })

    it('opens one of its saved schematics and starts its history afresh', async () => {
      render(<SchematicJc />)
      await screen.findByRole('button', { name: /Mutual inductance/ })
      const open = screen.getByLabelText('Open a saved schematic')
      await waitFor(() => expect(within(open).getByRole('option', { name: 'jpa' })).toBeInTheDocument())
      fireEvent.change(open, { target: { value: 'D:/s/jpa.jc.schematic.json' } })
      await waitFor(() => expect(canvas().querySelector('[data-comp="J1"]')).not.toBeNull())
      expect(screen.getByLabelText('Schematic name')).toHaveValue('jpa')
      expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    })

    it('Close blanks the sheet: asks first about unsaved changes, and not once they are saved', async () => {
      seed(JPA)
      render(<SchematicJc />)
      await screen.findByRole('button', { name: /Mutual inductance/ })
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      fireEvent.click(screen.getByRole('button', { name: /Close/ }))
      expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/^Close jpa\? Its changes since it was last saved are lost/))
      expect(canvas().querySelector('[data-comp="J1"]')).not.toBeNull() // said no: nothing changes
      fireEvent.click(screen.getByRole('button', { name: /^\s*Save$/ }))
      await screen.findByText('Saved D:/s/jpa.jc.schematic.json')
      confirm.mockClear()
      fireEvent.click(screen.getByRole('button', { name: /Close/ }))
      expect(confirm).not.toHaveBeenCalled() // saved: nothing to lose
      expect(canvas().querySelectorAll('[data-comp]')).toHaveLength(0)
      expect(screen.getByRole('status')).toHaveTextContent('Closed jpa.')
      expect(stored().components).toEqual([])
      expect(calls.some((c) => /delete/.test(c.url))).toBe(false) // the saved file stays
    })

    it('shows a file it cannot open', async () => {
      routes['/schematic/jc/documents/open'] = { status: 400, body: { detail: 'This is a scikit-rf schematic' } }
      render(<SchematicJc />)
      await screen.findByRole('button', { name: /Mutual inductance/ })
      const open = screen.getByLabelText('Open a saved schematic')
      await waitFor(() => expect(within(open).getByRole('option', { name: 'jpa' })).toBeInTheDocument())
      fireEvent.change(open, { target: { value: 'D:/s/jpa.jc.schematic.json' } })
      expect(await screen.findByRole('alert')).toHaveTextContent('This is a scikit-rf schematic')
    })

    it('starts empty, with the default setup, when the stored document is another engine\'s or damaged', async () => {
      localStorage.setItem(STORAGE, JSON.stringify({ engine: 'skrf', name: 'x', components: [comp('R1', 'resistor', 0, 0)], wires: [] }))
      const first = render(<SchematicJc />)
      await screen.findByRole('button', { name: /Mutual inductance/ })
      expect(canvas().querySelectorAll('[data-comp]')).toHaveLength(0)
      first.unmount()
      localStorage.setItem(STORAGE, '{not json')
      render(<SchematicJc />)
      await screen.findByRole('button', { name: /Mutual inductance/ })
      expect(canvas().querySelectorAll('[data-comp]')).toHaveLength(0)
      expect(screen.getByLabelText('Pump 1 frequency')).toHaveValue('4.75001')
    })
  })

  it('Stop ends a harmonic-balance run in progress: it says it was stopped, and the button goes', async () => {
    seed(JPA)
    render(<SchematicJc />)
    await screen.findByRole('button', { name: /Mutual inductance/ })
    await waitFor(() => expect(screen.getByRole('button', { name: /Run harmonic balance/ })).toBeEnabled())
    const stops = holdUntilStopped('/schematic/jc/solve', '/schematic/jc/stop')
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Run harmonic balance/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^Stop/ }))
    expect(await screen.findByText(/Stopped\. The next run starts Julia again/)).toBeInTheDocument()
    expect(stops).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull() // not an error
  })
})
