import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SchematicScq from './SchematicScq.jsx'
import { CATALOG, DESCRIBE, PAIR, SPECTRUM_SYSTEM, comp } from '../utils/scqTestData.js'

// Schematic tab, scqubits engine: its own library (circuit parts, qubits and resonators, couplings), its own document, and the
// analysis panel under the sheet. The backend is mocked here; the physics is tested against scqubits in the backend suite.

const STORAGE = 'qudes.schematic.scq.doc.v1'
const OFF = 48 // jsdom has no layout: the sheet's view is the plain fallback (offset 48, scale 1)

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
const lastCall = (name) => [...calls].reverse().find((c) => c.url.endsWith(`/schematic/scq/${name}`))

describe('SchematicScq (the scqubits engine)', () => {
  beforeEach(() => {
    localStorage.clear()
    calls = []
    routes = {
      '/schematic/scq/catalog': CATALOG,
      '/schematic/scq/describe': DESCRIBE,
      '/schematic/scq/spectrum': SPECTRUM_SYSTEM,
      '/schematic/scq/documents/open': PAIR,
      '/schematic/scq/documents': { directory: 'D:/s', documents: [{ name: 'qr', path: 'D:/s/qr.scq.schematic.json', modified: 1 }] },
      '/schematic/scq/save': (b) => ({ path: 'D:/s/qr.scq.schematic.json', doc: b.doc }),
    }
    globalThis.fetch = vi.fn(async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ url: String(url), body })
      return respond(url, body)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  describe('library', () => {
    it('lists the circuit parts, the qubits and resonators, the coupling and the circuit settings, with the analysis below the sheet', async () => {
      render(<SchematicScq />)
      expect(await screen.findByRole('button', { name: /Transmon/ })).toBeInTheDocument()
      for (const g of ['Ports & wires', 'Circuit parts', 'Qubits & resonators', 'Coupling', 'Setup']) expect(screen.getByRole('heading', { name: g })).toBeInTheDocument()
      for (const name of [/Josephson junction/, /Oscillator/, /Coupling/, /Circuit settings/]) expect(screen.getByRole('button', { name })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Port|Resistor|Touchstone|SQUID/ })).toBeNull()
      expect(screen.getByTestId('scq-panel')).toBeInTheDocument()
      expect(screen.queryByTestId('hb-panel')).toBeNull()
      expect(calls.every((c) => !/\/(skrf|jc)\//.test(c.url))).toBe(true)
    })

    it('opens a document another engine hands over as a new, unsaved one - asking first when the open one has changes', async () => {
      const { rerender } = render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      rerender(<SchematicScq handoff={{ engine: 'scq', doc: { ...PAIR, name: 'jj_J1_qubit' }, n: 1 }} />)
      await waitFor(() => expect(canvas().querySelector('[data-comp="Q1"]')).not.toBeNull())
      expect(screen.getByText(/Opened jj_J1_qubit, made from the scikit-rf circuit/)).toBeInTheDocument()
      expect(stored().name).toBe('jj_J1_qubit')
      // not saved: a second hand-off asks before replacing it, and No keeps it
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      rerender(<SchematicScq handoff={{ engine: 'scq', doc: { ...PAIR, name: 'other' }, n: 2 }} />)
      expect(confirm).toHaveBeenCalled()
      expect(stored().name).toBe('jj_J1_qubit')
      confirm.mockRestore()
    })

    it('draws a qubit block as a box with its abbreviation and one link terminal', async () => {
      seed(PAIR)
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      const q = canvas().querySelector('[data-comp="Q1"]')
      expect(q).toHaveTextContent('TM')
      expect(q).toHaveTextContent('EJ=15.0 · EC=0.3')
      expect(canvas().querySelectorAll('[data-terminal^="Q1:"]')).toHaveLength(1)
      expect(canvas().querySelector('[data-comp="R1"]')).toHaveTextContent('f=6')
      expect(canvas().querySelectorAll('[data-terminal^="g1:"]')).toHaveLength(2)
      expect(canvas().querySelectorAll('[data-wire]')).toHaveLength(2)
    })

    it('reports a library that cannot be loaded and retries', async () => {
      routes['/schematic/scq/catalog'] = { status: 500, body: { detail: 'backend is down' } }
      render(<SchematicScq />)
      expect(await screen.findByText(/Could not load the component library: 500 backend is down/)).toBeInTheDocument()
      routes['/schematic/scq/catalog'] = CATALOG
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByRole('button', { name: /Transmon/ })).toBeInTheDocument()
    })

    it('places a part and writes it into its own document, tagged with its engine', async () => {
      render(<SchematicScq />)
      fireEvent.click(await screen.findByRole('button', { name: /Transmon/ }))
      clickSheet(100, 40)
      expect(stored()).toMatchObject({ engine: 'scq', settings: { diag: 'default' }, components: [{ id: 'Q1', type: 'transmon', params: { EJ: '15.0', EC: '0.3', ncut: '30', truncated_dim: '10' } }] })
      expect(localStorage.getItem('qudes.schematic.skrf.doc.v1')).toBeNull()
      expect(localStorage.getItem('qudes.schematic.jc.doc.v1')).toBeNull()
    })

    it('names oscillators R and couplings g, and numbers parts as it goes', async () => {
      render(<SchematicScq />)
      fireEvent.click(await screen.findByRole('button', { name: /Oscillator/ }))
      clickSheet(100, 40) // the part stays armed: another click on the sheet places another
      clickSheet(300, 40)
      fireEvent.click(screen.getByRole('button', { name: /^.*Coupling$/ }))
      clickSheet(200, 40)
      expect(stored().components.map((c) => c.id)).toEqual(['R1', 'R2', 'g1'])
    })
  })

  describe('analysis panel', () => {
    it('describes the sheet to the backend once it is quiet and lists its subsystems', async () => {
      seed(PAIR)
      render(<SchematicScq />)
      expect(await screen.findByTestId('scq-dim')).toHaveTextContent('dimension 20')
      expect(lastCall('describe').body.doc).toMatchObject({ engine: 'scq', name: 'qr' })
      expect(within(screen.getByLabelText('Subsystem to analyze')).getAllByRole('option')).toHaveLength(3)
    })

    it('computes the spectrum of the document of this engine', async () => {
      seed(PAIR)
      render(<SchematicScq />)
      await screen.findByTestId('scq-dim')
      fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ }))
      expect(await screen.findByTestId('scq-levels')).toBeInTheDocument()
      expect(lastCall('spectrum').body.doc).toMatchObject({ engine: 'scq', components: expect.any(Array) })
    })

    it('outlines the part the sheet complains about and lets you jump to it', async () => {
      routes['/schematic/scq/describe'] = { ok: false, error: 'g1: terminal 2 is not wired to a qubit, a resonator or a circuit', component: 'g1' }
      seed({ ...PAIR, wires: [PAIR.wires[0]] })
      render(<SchematicScq />)
      expect(await screen.findByText(/terminal 2 is not wired/)).toBeInTheDocument()
      await waitFor(() => expect(canvas().querySelector('[data-comp="g1"]')).toHaveClass('error'))
      fireEvent.click(screen.getByRole('button', { name: 'Show g1' }))
      expect(screen.getByLabelText('Component name')).toHaveValue('g1')
    })

    it('does not ask the backend about an empty sheet', async () => {
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      await new Promise((r) => setTimeout(r, 700))
      expect(lastCall('describe')).toBeUndefined()
      expect(screen.getByText(/Place a Transmon/)).toBeInTheDocument()
    })
  })

  describe('properties', () => {
    it('offers the operators of the two subsystems a coupling joins, and writes the choice into the part', async () => {
      seed(PAIR)
      render(<SchematicScq />)
      await screen.findByTestId('scq-dim')
      select('g1', 260, 120)
      expect(screen.queryByLabelText('Operator A (terminal 1)')).toBeNull() // the pickers replace the two text fields
      const a = await screen.findByLabelText('Operator on Q1')
      expect([...a.querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'n_operator', 'cos_phi_operator'])
      expect(a).toHaveValue('n_operator')
      fireEvent.change(a, { target: { value: 'cos_phi_operator' } })
      expect(stored().components.find((c) => c.id === 'g1').params.op1).toBe('cos_phi_operator')
      expect(screen.getByLabelText('Operator on R1')).toHaveValue('a_plus_adag')
      expect(screen.queryByLabelText('Expression')).toBeNull() // only in the expression form
    })

    it('switches a coupling to an expression, which has its own fields', async () => {
      seed(PAIR)
      render(<SchematicScq />)
      await screen.findByTestId('scq-dim')
      select('g1', 260, 120)
      fireEvent.change(screen.getByLabelText('Form'), { target: { value: 'expression' } })
      expect(stored().components.find((c) => c.id === 'g1').params.mode).toBe('expression')
      expect(screen.getByLabelText('Expression')).toBeInTheDocument()
      expect(screen.getByLabelText('Names for side 1')).toBeInTheDocument()
      expect(screen.queryByLabelText('Operator on Q1')).toBeNull()
      expect(screen.getByText(/Operators of Q1: n_operator, cos_phi_operator/)).toBeInTheDocument()
    })

    it('shows the GHz energy of a value typed with a unit, as scqubits converts it', async () => {
      seed({ ...PAIR, components: [comp('C1', 'capacitor', 0, 0, { ec: '80fF' }), comp('J1', 'jj', 200, 0, { ej: '30nA', ecj: '100' })], wires: [] })
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      select('C1', 0, 0)
      expect(screen.getByText('Charging energy EC in GHz')).toBeInTheDocument()
      expect(screen.getByText(/0\.2421\d* GHz/)).toBeInTheDocument()
      select('J1', 200, 0)
      expect(screen.getByText('Josephson energy EJ in GHz')).toBeInTheDocument()
      expect(screen.getByText(/14\.9\d* GHz/)).toBeInTheDocument()
      expect(screen.queryByText('Junction charging energy ECJ in GHz')).toBeNull() // a plain number is already GHz
    })

    it('chooses the circuit a settings part is for from the circuit parts of the sheet', async () => {
      seed({ ...PAIR, components: [comp('C1', 'capacitor', 0, 0), comp('J1', 'jj', 200, 0), comp('CIR1', 'circuit', 100, 100, { part: '', truncated_dim: '10' })], wires: [] })
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      select('CIR1', 100, 100)
      const part = screen.getByLabelText('A part of the circuit')
      expect([...part.querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'C1', 'J1'])
      fireEvent.change(part, { target: { value: 'J1' } })
      expect(stored().components.find((c) => c.id === 'CIR1').params.part).toBe('J1')
      // renaming the part keeps the reference, deleting it clears it
      select('J1', 200, 0)
      const name = screen.getByLabelText('Component name')
      fireEvent.change(name, { target: { value: 'Jq' } })
      fireEvent.blur(name)
      expect(stored().components.find((c) => c.id === 'CIR1').params.part).toBe('Jq')
      fireEvent.click(screen.getByRole('button', { name: /Delete/ }))
      expect(stored().components.find((c) => c.id === 'CIR1').params.part).toBe('')
    })

    it('keeps the diagonalization routine in the document', async () => {
      seed(PAIR)
      render(<SchematicScq />)
      await screen.findByTestId('scq-dim')
      fireEvent.change(screen.getByLabelText('Diagonalization routine'), { target: { value: 'dense' } })
      expect(stored().settings.diag).toBe('dense')
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(stored().settings.diag).toBe('default')
    })
  })

  describe('saving and opening', () => {
    it('saves as a scqubits file and says where', async () => {
      seed(PAIR)
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      fireEvent.click(screen.getByRole('button', { name: /^\s*Save$/ }))
      expect(await screen.findByText('Saved D:/s/qr.scq.schematic.json')).toBeInTheDocument()
      expect(lastCall('save').body.doc.engine).toBe('scq')
    })

    it('opens one of its saved schematics and starts its history afresh', async () => {
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      const open = screen.getByLabelText('Open a saved schematic')
      await waitFor(() => expect(within(open).getByRole('option', { name: 'qr' })).toBeInTheDocument())
      fireEvent.change(open, { target: { value: 'D:/s/qr.scq.schematic.json' } })
      await waitFor(() => expect(canvas().querySelector('[data-comp="Q1"]')).not.toBeNull())
      expect(screen.getByLabelText('Schematic name')).toHaveValue('qr')
      expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    })

    it('shows a file it cannot open', async () => {
      routes['/schematic/scq/documents/open'] = { status: 400, body: { detail: 'This is a JosephsonCircuits schematic' } }
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      const open = screen.getByLabelText('Open a saved schematic')
      await waitFor(() => expect(within(open).getByRole('option', { name: 'qr' })).toBeInTheDocument())
      fireEvent.change(open, { target: { value: 'D:/s/qr.scq.schematic.json' } })
      expect(await screen.findByRole('alert')).toHaveTextContent('This is a JosephsonCircuits schematic')
    })

    it('starts empty when the stored document is another engine\'s or damaged', async () => {
      localStorage.setItem(STORAGE, JSON.stringify({ engine: 'jc', name: 'x', hb: {}, components: [comp('R1', 'resistor', 0, 0)], wires: [] }))
      const first = render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      expect(canvas().querySelectorAll('[data-comp]')).toHaveLength(0)
      first.unmount()
      localStorage.setItem(STORAGE, '{not json')
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      expect(canvas().querySelectorAll('[data-comp]')).toHaveLength(0)
      expect(screen.getByLabelText('Diagonalization routine')).toHaveValue('default')
    })
  })

  describe('canvas features of the sheet', () => {
    it('copies and pastes parts with Ctrl+C and Ctrl+V, and duplicates with Ctrl+D', async () => {
      seed(PAIR)
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      select('Q1', 100, 120)
      fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
      expect(stored().components.filter((c) => c.type === 'transmon').map((c) => c.id)).toEqual(['Q1', 'Q2'])
      fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
      fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
      expect(stored().components.filter((c) => c.type === 'transmon')).toHaveLength(3)
    })

    it('ends a wire in a node when it is let go on blank sheet', async () => {
      seed({ ...PAIR, components: [comp('Q1', 'transmon', 100, 120), comp('g1', 'coupling', 260, 120)], wires: [] })
      render(<SchematicScq />)
      await screen.findByRole('button', { name: /Transmon/ })
      const term = (id) => canvas().querySelector(`[data-terminal="${id}"]`)
      fireEvent.mouseDown(term('Q1:l'), { button: 0, clientX: 100 + OFF, clientY: 120 + OFF })
      fireEvent.mouseMove(window, { clientX: 220 + OFF, clientY: 120 + OFF })
      fireEvent.mouseUp(window, { clientX: 220 + OFF, clientY: 120 + OFF })
      const node = stored().components.find((c) => c.type === 'node')
      expect(node).toBeTruthy()
      expect(stored().wires).toHaveLength(1)
      expect(stored().wires[0]).toMatchObject({ a: { component: 'Q1', terminal: 'l' }, b: { component: node.id } })
    })
  })
})
