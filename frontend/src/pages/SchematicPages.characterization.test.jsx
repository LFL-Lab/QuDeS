import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Schematic from './Schematic.jsx'

// Characterization of the Schematic page's markup: the engine switch and each engine's editor (bar, palette, sheet,
// split, analysis, properties) as drawn, with a mocked backend and a small document in each engine.

const p = (key, label, unit = '', def = '', extra = {}) => ({ key, label, unit, default: def, ...extra })
const base = (type, label, category, prefix, terminals, params = []) => ({ type, label, category, prefix, terminals, description: label, params })
const CATALOGS = {
  '/schematic/skrf/catalog': {
    engine: 'skrf',
    categories: ['Ports & wires', 'Lumped'],
    components: [
      base('port', 'Port', 'Ports & wires', 'P', ['p'], [p('num', 'Port number'), p('z0', 'Impedance', 'ohm', '50')]),
      base('resistor', 'Resistor', 'Lumped', 'R', ['1', '2'], [p('r', 'Resistance', 'ohm', '50')]),
      base('jj', 'Junction', 'Lumped', 'J', ['1', '2'], [p('ic', 'Ic', 'nA', '30')]),
    ],
    substrate: [p('h', 'Substrate height', 'um', '500')],
    sweep: {},
  },
  '/schematic/jc/catalog': {
    engine: 'jc',
    categories: ['Ports & wires', 'Lumped', 'Coupling'],
    components: [
      base('port', 'Port', 'Ports & wires', 'P', ['p'], [p('num', 'Port number'), p('z0', 'Impedance', 'ohm', '50')]),
      base('inductor', 'Inductor', 'Lumped', 'L', ['1', '2'], [p('l', 'Inductance', 'nH', '10')]),
      base('mutual', 'Mutual inductance', 'Coupling', 'K', [], [p('k', 'Coupling coefficient k', '', '0.1')]),
    ],
    hb: {},
  },
  '/schematic/scq/catalog': {
    engine: 'scq',
    categories: ['Circuit parts', 'Qubits & resonators', 'Coupling'],
    components: [
      base('capacitor', 'Capacitor', 'Circuit parts', 'C', ['1', '2'], [p('ec', 'Charging energy EC', 'GHz', '0.3', { quant: 'EC' })]),
      base('transmon', 'Transmon', 'Qubits & resonators', 'Q', ['l'], [p('EJ', 'Josephson energy EJ', 'GHz', '15.0'), p('EC', 'Charging energy EC', 'GHz', '0.3')]),
      base('coupling', 'Coupling', 'Coupling', 'g', ['1', '2'], [p('g', 'Coupling strength g', 'GHz', '0.1'), p('mode', 'Form', '', 'product')]),
    ],
    subsystems: {},
    channels: {},
    settings: { diag: 'default' },
  },
}
const comp = (id, type, x, y, params = {}) => ({ id, type, x, y, rotation: 0, mirror: false, params })
const DOCS = {
  'qudes.schematic.skrf.doc.v1': {
    engine: 'skrf',
    name: 'rc',
    substrate: { h: '500', eps_r: '11.45', t: '200', tand: '0' },
    sweep: { start: '1', stop: '10', points: '3', scale: 'linear' },
    components: [comp('P1', 'port', 0, 0, { num: '1', z0: '50' }), comp('R1', 'resistor', 100, 0, { r: '100' }), comp('J1', 'jj', 200, 0, { ic: '30' })],
    wires: [{ id: 'w1', a: { component: 'P1', terminal: 'p' }, b: { component: 'R1', terminal: '1' }, route: 'hv' }],
  },
  'qudes.schematic.jc.doc.v1': {
    engine: 'jc',
    name: 'xfmr',
    hb: { signal: { start: '4.5', stop: '5', points: '11' }, pumps: [{ freq: '5', port: '1', power: '-110' }], dc: { port: '1', current: '0' }, npump: '4', nmod: '3', mixing: 'both' },
    components: [comp('P1', 'port', 0, 0, { num: '1', z0: '50' }), comp('L1', 'inductor', 100, 0, { l: '5' })],
    wires: [],
  },
  'qudes.schematic.scq.doc.v1': {
    engine: 'scq',
    name: 'qubit',
    settings: { diag: 'default' },
    components: [comp('Q1', 'transmon', 100, 0, { EJ: '15.0', EC: '0.3' }), comp('C1', 'capacitor', 300, 0, { ec: '80fF' })],
    wires: [],
  },
}

describe('Schematic page markup', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('qudes.schematic.skrf.auto', '1') // drawn solved
    for (const [k, v] of Object.entries(DOCS)) localStorage.setItem(k, JSON.stringify(v))
    globalThis.fetch = vi.fn(async (url) => {
      const path = String(url).replace(/^.*\/api/, '')
      const key = Object.keys(CATALOGS).find((k) => path.startsWith(k))
      const body = key
        ? CATALOGS[key]
        : path.includes('/documents')
          ? { directory: 'D:/s', documents: [{ name: 'one', path: 'D:/s/one.json' }] }
          : path.endsWith('/jc/status')
            ? { available: false, version: null, note: 'Julia not found' }
            : { ok: false, error: 'no port', component: 'R1' }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('each engine as drawn, and the properties of a selected part', async () => {
    const { container } = render(<Schematic />)
    await screen.findByRole('button', { name: /Resistor/ })
    await waitFor(() => expect(screen.getByText('no port')).toBeInTheDocument(), { timeout: 3000 })
    await waitFor(() => expect([...container.querySelectorAll('option')].some((o) => o.textContent === 'one')).toBe(true), { timeout: 3000 })
    expect(container.innerHTML).toMatchSnapshot('skrf')
    fireEvent.click(screen.getByRole('tab', { name: 'JosephsonCircuits' }))
    await screen.findByRole('button', { name: /Mutual inductance/ })
    await screen.findByText(/Julia not found/)
    await waitFor(() => expect([...container.querySelectorAll('option')].some((o) => o.textContent === 'one')).toBe(true), { timeout: 3000 })
    expect(container.innerHTML).toMatchSnapshot('jc')
    fireEvent.click(screen.getByRole('tab', { name: 'scqubits' }))
    await screen.findByRole('button', { name: /Transmon/ })
    await new Promise((r) => setTimeout(r, 800))
    await waitFor(() => expect([...container.querySelectorAll('option')].some((o) => o.textContent === 'one')).toBe(true), { timeout: 3000 })
    expect(container.innerHTML).toMatchSnapshot('scq')
    const c1 = [...container.querySelectorAll('[data-comp="C1"]')].find((el) => !el.closest('[hidden]'))
    fireEvent.mouseDown(c1.querySelector('.sch-hit'), { button: 0, clientX: 348, clientY: 48 })
    fireEvent.mouseUp(window, { clientX: 348, clientY: 48 })
    await new Promise((r) => setTimeout(r, 50))
    expect(container.innerHTML).toMatchSnapshot('scq selected')
  })
})
