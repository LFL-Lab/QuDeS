import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Schematic from './Schematic.jsx'

// The Schematic page: an engine switch over three complete, separate editors (scikit-rf, JosephsonCircuits and scqubits). Each keeps its
// own document, undo history and files; switching leaves both as they were; a document of one is never the other's. The
// editors themselves are tested in SchematicSkrf.test.jsx, SchematicJc.test.jsx and SchematicScq.test.jsx; the backend is mocked here.

const SKRF = 'qudes.schematic.skrf.doc.v1'
const JC = 'qudes.schematic.jc.doc.v1'
const SCQ = 'qudes.schematic.scq.doc.v1'
const ENGINE = 'qudes.schematic.engine.v1'
const OFF = 48

const p = (key, label, unit = '', def = '', extra = {}) => ({ key, label, unit, default: def, ...extra })
const base = (type, label, category, prefix, terminals, params = []) => ({ type, label, category, prefix, terminals, description: label, params })
const CATALOGS = {
  '/schematic/skrf/catalog': {
    engine: 'skrf',
    categories: ['Ports & wires', 'Lumped'],
    components: [
      base('port', 'Port', 'Ports & wires', 'P', ['p'], [p('num', 'Port number'), p('z0', 'Impedance', 'ohm', '50')]),
      base('resistor', 'Resistor', 'Lumped', 'R', ['1', '2'], [p('r', 'Resistance', 'ohm', '50')]),
      base('capacitor', 'Capacitor', 'Lumped', 'C', ['1', '2'], [p('c', 'Capacitance', 'fF', '100'), p('tand', 'Loss tangent', '', '0')]),
    ],
    substrate: [p('h', 'Substrate height', 'um', '500')],
    sweep: {},
  },
  '/schematic/jc/catalog': {
    engine: 'jc',
    categories: ['Ports & wires', 'Lumped', 'Coupling'],
    components: [
      base('port', 'Port', 'Ports & wires', 'P', ['p'], [p('num', 'Port number'), p('z0', 'Impedance', 'ohm', '50')]),
      base('resistor', 'Resistor', 'Lumped', 'R', ['1', '2'], [p('r', 'Resistance', 'ohm', '50')]),
      base('inductor', 'Inductor', 'Lumped', 'L', ['1', '2'], [p('l', 'Inductance', 'nH', '10'), p('tand', 'Loss tangent', '', '0')]),
      base('mutual', 'Mutual inductance', 'Coupling', 'K', [], [p('k', 'Coupling coefficient k', '', '0.1')]),
    ],
    hb: {},
  },
  '/schematic/scq/catalog': {
    engine: 'scq',
    categories: ['Circuit parts', 'Qubits & resonators', 'Coupling'],
    components: [
      base('capacitor', 'Capacitor', 'Circuit parts', 'C', ['1', '2'], [p('ec', 'Charging energy EC', 'GHz', '0.3')]),
      base('transmon', 'Transmon', 'Qubits & resonators', 'Q', ['l'], [p('EJ', 'Josephson energy EJ', 'GHz', '15.0'), p('EC', 'Charging energy EC', 'GHz', '0.3')]),
      base('coupling', 'Coupling', 'Coupling', 'g', ['1', '2'], [p('g', 'Coupling strength g', 'GHz', '0.1')]),
    ],
    subsystems: {},
    channels: {},
    settings: { diag: 'default' },
  },
}

const comp = (id, type, x, y, params = {}) => ({ id, type, x, y, rotation: 0, mirror: false, params })
const SKRF_DOC = {
  engine: 'skrf',
  name: 'rc',
  substrate: { h: '500', eps_r: '11.45', t: '200', tand: '0' },
  sweep: { start: '1', stop: '10', points: '3', scale: 'linear', solver: 'hybrid', by: 'points', step: '0.9', mode: 'single', windows: [], refine_step: '200', refine_width: '20' },
  components: [comp('P1', 'port', 0, 0, { num: '1', z0: '50' }), comp('R1', 'resistor', 100, 0, { r: '100' })],
  wires: [],
}
const JC_DOC = {
  engine: 'jc',
  name: 'xfmr',
  hb: { signal: { start: '4.5', stop: '5', points: '11' }, pumps: [], dc: { port: '1', current: '0' }, npump: '4', nmod: '3', mixing: 'four' },
  components: [comp('P1', 'port', 0, 0, { num: '1', z0: '50' }), comp('L1', 'inductor', 100, 0, { l: '5', tand: '0' })],
  wires: [],
}
const SCQ_DOC = {
  engine: 'scq',
  name: 'qubit',
  settings: { diag: 'default' },
  components: [comp('Q1', 'transmon', 100, 0, { EJ: '15.0', EC: '0.3' }), comp('C1', 'capacitor', 300, 0, { ec: '0.3' })],
  wires: [],
}

let calls
const stored = (key) => JSON.parse(localStorage.getItem(key))
const tab = (name) => screen.getByRole('tab', { name })
const canvases = () => screen.getAllByTestId('schematic-canvas')
const visibleName = () => screen.getAllByLabelText('Schematic name').find((c) => !c.closest('[hidden]'))
const visibleCanvas = () => canvases().find((c) => !c.closest('[hidden]'))

describe('Schematic page', () => {
  beforeEach(() => {
    localStorage.clear()
    calls = []
    globalThis.fetch = vi.fn(async (url) => {
      const path = String(url).replace(/^.*\/api/, '')
      calls.push(path)
      const key = Object.keys(CATALOGS).find((k) => path.startsWith(k))
      const body = key
        ? CATALOGS[key]
        : path.includes('/documents')
          ? { directory: 'D:/s', documents: [] }
          : path.endsWith('/jc/status')
            ? { available: false, version: null, note: 'Julia not found' }
            : { ok: false, error: 'no port', component: null }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('opens on the scikit-rf engine under the Schematic heading, with the other engine one click away', async () => {
    render(<Schematic />)
    expect(screen.getByRole('heading', { name: 'Schematic', level: 1 })).toBeInTheDocument()
    expect(tab('scikit-rf')).toHaveAttribute('aria-selected', 'true')
    expect(tab('JosephsonCircuits')).toHaveAttribute('aria-selected', 'false')
    expect(await screen.findByRole('button', { name: /Analyze/ })).toBeInTheDocument()
    expect(screen.getByTestId('engine-skrf')).toBeVisible()
    expect(screen.queryByTestId('engine-jc')).toBeNull() // built when first shown
    expect(calls.some((c) => c.includes('/jc/'))).toBe(false)
  })

  it('switches to the JosephsonCircuits engine, whose editor has its own library and no scikit-rf analysis', async () => {
    render(<Schematic />)
    await screen.findByRole('button', { name: /Resistor/ })
    fireEvent.click(tab('JosephsonCircuits'))
    expect(tab('JosephsonCircuits')).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByRole('button', { name: /Mutual inductance/ })).toBeVisible()
    expect(screen.getByTestId('hb-panel')).toBeVisible()
    expect(screen.getByTestId('engine-skrf')).not.toBeVisible()
    expect(screen.queryByRole('button', { name: /Analyze/ })).toBeNull() // hidden with its engine
    expect(tab('JosephsonCircuits')).toHaveAttribute('aria-selected', 'true')
  })

  it('offers the three engines in the order scikit-rf, JosephsonCircuits, scqubits, each with a note on what it does', async () => {
    render(<Schematic />)
    expect(screen.getAllByRole('tab', { name: /scikit-rf|JosephsonCircuits|scqubits/ }).map((t) => t.textContent)).toEqual(['scikit-rf', 'JosephsonCircuits', 'scqubits'])
    expect(screen.getByText(/S-parameters of linear circuit elements/)).toBeInTheDocument()
    fireEvent.click(tab('scqubits'))
    expect(screen.getByText(/energy levels, wavefunctions and coherence of qubits and circuits/)).toBeInTheDocument()
    expect(tab('scqubits')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(tab('JosephsonCircuits'))
    expect(screen.getByText(/nonlinear Josephson circuits by harmonic balance/)).toBeInTheDocument()
    await screen.findByRole('button', { name: /Mutual inductance/ })
  })

  it('switches to the scqubits engine, built when first shown, with its own library and analysis panel', async () => {
    render(<Schematic />)
    await screen.findByRole('button', { name: /Resistor/ })
    expect(screen.queryByTestId('engine-scq')).toBeNull()
    expect(calls.some((c) => c.includes('/scq/'))).toBe(false)
    fireEvent.click(tab('scqubits'))
    expect(await screen.findByRole('button', { name: /Transmon/ })).toBeVisible()
    expect(screen.getByTestId('scq-panel')).toBeVisible()
    expect(screen.getByTestId('engine-skrf')).not.toBeVisible()
    expect(screen.queryByRole('button', { name: /Resistor/ })).toBeNull()
    expect(localStorage.getItem(ENGINE)).toBe('scq')
  })

  it('keeps three circuits apart, and never reads one engine\'s document in another', async () => {
    localStorage.setItem(SKRF, JSON.stringify(SKRF_DOC))
    localStorage.setItem(JC, JSON.stringify(JC_DOC))
    localStorage.setItem(SCQ, JSON.stringify(SCQ_DOC))
    render(<Schematic />)
    await screen.findByRole('button', { name: /Resistor/ })
    fireEvent.click(tab('JosephsonCircuits'))
    await screen.findByRole('button', { name: /Mutual inductance/ })
    fireEvent.click(tab('scqubits'))
    await screen.findByRole('button', { name: /Transmon/ })
    expect([...visibleCanvas().querySelectorAll('[data-comp]')].map((c) => c.getAttribute('data-comp'))).toEqual(['Q1', 'C1'])
    expect(canvases()).toHaveLength(3)
    expect(stored(SKRF)).toEqual(SKRF_DOC)
    expect(stored(JC).engine).toBe('jc')
    expect(stored(SCQ).engine).toBe('scq')
    expect(visibleName()).toHaveValue('qubit')
    // a scqubits document under another engine's key is not read by it, nor the other way round
    localStorage.setItem(JC, JSON.stringify(SCQ_DOC))
    localStorage.setItem(SCQ, JSON.stringify(JC_DOC))
    cleanup()
    render(<Schematic />)
    fireEvent.click(tab('scqubits'))
    await screen.findByRole('button', { name: /Transmon/ })
    expect(visibleCanvas().querySelectorAll('[data-comp]')).toHaveLength(0)
  })

  it('sends Ctrl+Z and Delete only to the scqubits sheet while it is in front', async () => {
    localStorage.setItem(SKRF, JSON.stringify(SKRF_DOC))
    localStorage.setItem(SCQ, JSON.stringify(SCQ_DOC))
    render(<Schematic />)
    await screen.findByRole('button', { name: /Resistor/ })
    fireEvent.click(tab('scqubits'))
    await screen.findByRole('button', { name: /Transmon/ })
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(stored(SCQ).components).toEqual([])
    expect(stored(SKRF)).toEqual(SKRF_DOC)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(stored(SCQ).components.map((c) => c.id)).toEqual(['Q1', 'C1'])
  })

  it('remembers the engine last used', async () => {
    const first = render(<Schematic />)
    fireEvent.click(tab('JosephsonCircuits'))
    await screen.findByRole('button', { name: /Mutual inductance/ })
    expect(localStorage.getItem(ENGINE)).toBe('jc')
    first.unmount()
    render(<Schematic />)
    expect(tab('JosephsonCircuits')).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByRole('button', { name: /Mutual inductance/ })).toBeVisible()
    expect(screen.queryByTestId('engine-skrf')).toBeNull()
  })

  it('keeps each engine\'s circuit apart: separate storage, separate sheets', async () => {
    localStorage.setItem(SKRF, JSON.stringify(SKRF_DOC))
    localStorage.setItem(JC, JSON.stringify(JC_DOC))
    render(<Schematic />)
    await screen.findByRole('button', { name: /Resistor/ })
    expect([...visibleCanvas().querySelectorAll('[data-comp]')].map((c) => c.getAttribute('data-comp'))).toEqual(['P1', 'R1'])
    fireEvent.click(tab('JosephsonCircuits'))
    await screen.findByRole('button', { name: /Mutual inductance/ })
    expect([...visibleCanvas().querySelectorAll('[data-comp]')].map((c) => c.getAttribute('data-comp'))).toEqual(['P1', 'L1'])
    expect(canvases()).toHaveLength(2)
    expect(stored(SKRF)).toEqual(SKRF_DOC)
    expect(stored(JC).engine).toBe('jc')
  })

  it('leaves both circuits and both undo histories as they were when switching back and forth', async () => {
    localStorage.setItem(SKRF, JSON.stringify(SKRF_DOC))
    localStorage.setItem(JC, JSON.stringify(JC_DOC))
    render(<Schematic />)
    await screen.findByRole('button', { name: /Resistor/ })
    fireEvent.mouseDown(visibleCanvas().querySelector('[data-comp="R1"]'), { button: 0, clientX: 100 + OFF, clientY: OFF })
    fireEvent.mouseUp(window)
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(stored(SKRF).components.map((c) => c.id)).toEqual(['P1'])

    fireEvent.click(tab('JosephsonCircuits'))
    await screen.findByRole('button', { name: /Mutual inductance/ })
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled() // this engine has done nothing yet
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true }) // Ctrl+Z goes to the engine in front only
    expect(stored(SKRF).components.map((c) => c.id)).toEqual(['P1'])

    fireEvent.click(tab('scikit-rf'))
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(stored(SKRF).components.map((c) => c.id)).toEqual(['P1', 'R1'])
    expect(stored(JC).components.map((c) => c.id)).toEqual(['P1', 'L1']) // nothing was edited there
  })

  it('does not let a hidden engine act on keys: Delete only touches the sheet in front', async () => {
    localStorage.setItem(SKRF, JSON.stringify(SKRF_DOC))
    localStorage.setItem(JC, JSON.stringify(JC_DOC))
    render(<Schematic />)
    await screen.findByRole('button', { name: /Resistor/ })
    fireEvent.click(tab('JosephsonCircuits'))
    await screen.findByRole('button', { name: /Mutual inductance/ })
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(stored(SKRF)).toEqual(SKRF_DOC)
    expect(stored(JC).components).toEqual([])
  })
})
