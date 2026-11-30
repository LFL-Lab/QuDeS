import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HarmonicBalancePanel from './HarmonicBalancePanel.jsx'
import { emptyDoc } from '../utils/jcDoc.js'

// Characterization of the harmonic-balance panel: its markup before and after a run and a pump-power sweep (two ports, two
// pumps, DC bias), the data handed to the charts and the Touchstone file it downloads.

const charts = []
vi.mock('./LineChart.jsx', () => ({
  default: (props) => {
    charts.push(JSON.stringify({ ...props, xFormat: props.xFormat?.(1.23456789) }))
    return <div className="linechart" />
  },
}))

const port = (id, num, z0) => ({ id, type: 'port', x: 0, y: 0, rotation: 0, mirror: false, params: { num, z0 } })
const F = [4.7, 4.75, 4.8]
const M = (k) => F.map((_, i) => k * (i + 1))
const SOLVED = {
  ok: true,
  pumped: true,
  freq_ghz: F,
  ports: [{ id: 'P1', z0: 50 }, { id: 'P2', z0: 25 }],
  pumps: [{ freq_ghz: 4.75001, port: 1, dbm: -127, current_ua: 0.005 }, { freq_ghz: 7.3, port: 2, dbm: -120, current_ua: 0.01 }],
  modes: [[0, 0], [1, -1]],
  s_re: [[M(1.1), M(0.2)], [M(0.3), M(2.5)]],
  s_im: [[M(0.1), M(0.0)], [M(-0.2), M(0.4)]],
  conversion: [{ mode: [1, -1], s_re: [[M(0.5), M(0.1)], [M(0.1), M(0.5)]], s_im: [[M(0), M(0)], [M(0), M(0)]] }],
  qe: [[[1, 1, 0.99], [0.5, 0.5, 0.5]], [[0.4, 0.4, 0.4], [1, 0.98, 1]]],
  cm: [[1, 1, 1], [1, 0.99, 1]],
  junction_drive: [{ id: 'J1', phase: [0.1454, 1.2] }],
  warnings: ['careful'],
}
const SWEEP = {
  ok: true,
  signal_ghz: 4.75,
  tone: 2,
  power_dbm: [-135, -130],
  ports: [{ id: 'P1', z0: 50 }, { id: 'P2', z0: 25 }],
  s_re: [[[-1.1, -4.5], [0.1, 0.2]], [[0.3, 0.4], [2, 3]]],
  s_im: [[[0, 0.1], [0, 0]], [[0, 0], [0.5, 0.5]]],
  junction_phase: { J1: [0.05, 0.14], J2: [0.1, 0.2] },
}

beforeEach(() => {
  charts.length = 0
  const routes = { '/schematic/jc/status': { available: true, version: 'JosephsonCircuits 0.5.4', note: null }, '/schematic/jc/solve': SOLVED, '/schematic/jc/pump-sweep': SWEEP }
  globalThis.fetch = vi.fn(async (url) => {
    const key = Object.keys(routes).find((k) => String(url).endsWith(k))
    return new Response(JSON.stringify(routes[key]), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  URL.createObjectURL = vi.fn(() => 'blob:x')
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => vi.restoreAllMocks())

describe('harmonic-balance panel', () => {
  it('setup, results, sweep and download', async () => {
    const doc = emptyDoc('amp')
    doc.components = [port('P1', '1', '50'), port('P2', '2', '25')]
    doc.hb = { ...doc.hb, mixing: 'both', pumps: [{ freq: '4.75', port: '1', power: '-127' }, { freq: '7.3', port: '2', power: '' }] }
    const edits = []
    const { container } = render(<HarmonicBalancePanel doc={doc} onEdit={(d, o) => edits.push([d, o])} onCommit={() => {}} onProblem={() => {}} onSelectPart={() => {}} />)
    await screen.findByText(/JosephsonCircuits 0.5.4/)
    const setup = container.innerHTML
    fireEvent.change(screen.getByLabelText('Pump 2 port'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('DC bias port'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Pump 1 power'), { target: { value: '-100' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Run harmonic balance/ })))
    const solved = container.innerHTML
    const names = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      names.push(this.download)
    })
    fireEvent.click(screen.getByRole('button', { name: /\.s2p/ }))
    const file = await URL.createObjectURL.mock.calls[0][0].text()
    fireEvent.change(screen.getByLabelText('Quantity to plot'), { target: { value: 'phase' } })
    fireEvent.change(screen.getByLabelText('Output mode'), { target: { value: '[1,-1]' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Sweep power/ })))
    fireEvent.change(screen.getByLabelText('Swept S-parameter'), { target: { value: '1-1' } })
    expect({ setup, solved, swept: container.innerHTML, edits, names, file, type: URL.createObjectURL.mock.calls[0][0].type, charts }).toMatchSnapshot()
  })
})
