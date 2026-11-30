import { useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HarmonicBalancePanel from './HarmonicBalancePanel.jsx'
import { emptyDoc } from '../utils/jcDoc.js'

// The harmonic-balance panel of the Schematic tab (JosephsonCircuits.jl): the setup edited in the document, Run, the
// gain / idler / quantum-efficiency / pump-drive read-outs, problems against a part, outdated results, and the pump
// power sweep. The backend is mocked here; the numbers themselves are tested against Julia in the backend suite.

const port = (id, z0 = '50') => ({ id, type: 'port', x: 0, y: 0, rotation: 0, mirror: false, params: { num: '1', z0 } })

function docWith(extra = {}) {
  const d = emptyDoc('jpa')
  d.components = [port('P1')]
  d.hb = { ...d.hb, pumps: [{ freq: '4.75001', port: '1', power: '-127.00023' }], ...extra }
  return d
}

const FREQ = [4.7, 4.725, 4.75, 4.775, 4.8]
const MAGS = [1.1, 3.4, 4.5, 3.4, 1.1]
const SOLVED = {
  ok: true,
  pumped: true,
  freq_ghz: FREQ,
  ports: [{ id: 'P1', z0: 50 }],
  pumps: [{ freq_ghz: 4.75001, port: 1, dbm: -127.00023, current_ua: 0.00565 }],
  modes: [[0], [2], [-2]],
  signal_mode: [0],
  s_re: [[MAGS.map((m) => -m)]],
  s_im: [[MAGS.map(() => 0)]],
  conversion: [{ mode: [-2], s_re: [[MAGS.map((m) => 0.3 * m)]], s_im: [[MAGS.map(() => 0)]] }],
  qe: [[[1, 1, 0.9999, 1, 1]]],
  cm: [[1, 1, 1, 1, 1]],
  junction_drive: [{ id: 'J1', name: 'Lj1', phase: [0.1454] }],
  warnings: [],
  version: '0.5.4',
}
const SWEEP = {
  ok: true,
  signal_ghz: 4.75,
  tone: 1,
  power_dbm: [-135, -130, -125],
  current_ua: [0.001, 0.002, 0.004],
  ports: [{ id: 'P1', z0: 50 }],
  s_re: [[[-1.1, -4.5, -1.5]]],
  s_im: [[[0, 0, 0]]],
  junction_phase: { J1: [0.05, 0.14, 0.4] },
  warnings: [],
}

let calls
let routes

function setup(doc = docWith(), props = {}) {
  const log = { edits: [], commits: 0, problems: [], selected: [] }
  function Harness() {
    const [d, setD] = useState(doc)
    return (
      <HarmonicBalancePanel
        doc={d}
        onEdit={(next, opts) => {
          log.edits.push([next, opts])
          setD(next)
        }}
        onCommit={() => log.commits++}
        onProblem={(c) => log.problems.push(c)}
        onSelectPart={(id) => log.selected.push(id)}
        {...props}
      />
    )
  }
  const view = render(<Harness />)
  return { ...view, log, doc: () => log.edits.at(-1)?.[0] ?? doc }
}

const runButton = () => screen.getByRole('button', { name: /Run harmonic balance/ })
const solveCalls = () => calls.filter((c) => c.url.endsWith('/jc/solve'))
const sweepCalls = () => calls.filter((c) => c.url.endsWith('/jc/pump-sweep'))

describe('HarmonicBalancePanel', () => {
  beforeEach(() => {
    calls = []
    routes = {
      '/schematic/jc/status': { available: true, version: 'JosephsonCircuits 0.5.4', note: null },
      '/schematic/jc/solve': SOLVED,
      '/schematic/jc/pump-sweep': SWEEP,
    }
    globalThis.fetch = vi.fn(async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ url: String(url), body })
      const key = Object.keys(routes).find((k) => String(url).endsWith(k))
      const r = key ? routes[key] : { status: 404, body: { detail: 'no route' } }
      const out = typeof r === 'function' ? r(body) : r
      return new Response(JSON.stringify(out.status ? out.body : out), { status: out.status ?? 200, headers: { 'Content-Type': 'application/json' } })
    })
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
  })
  afterEach(() => vi.restoreAllMocks())

  describe('the setup', () => {
    it('shows the stored setup, the package version and the pump current of each tone', async () => {
      setup()
      expect(screen.getByLabelText('Signal start')).toHaveValue('4.5')
      expect(screen.getByLabelText('Pump 1 frequency')).toHaveValue('4.75001')
      expect(screen.getByLabelText('Pump 1 power')).toHaveValue('-127.00023')
      expect(screen.getByText('I = 0.00565 µA')).toBeInTheDocument()
      expect(await screen.findByText(/JosephsonCircuits 0\.5\.4/)).toBeInTheDocument()
      expect(screen.getByLabelText('Pump harmonics')).toHaveValue('12')
      expect(screen.getByLabelText('Mixing')).toHaveValue('four')
    })

    it("uses the pumped port's impedance for the current", () => {
      const d = docWith()
      d.components = [port('P1', '100')]
      setup(d)
      expect(screen.getByText('I = 0.003995 µA')).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('Pump 1 power'), { target: { value: '' } })
      expect(screen.queryByText(/I = /)).toBeNull()
    })

    it('writes edits into the document: typed values as one undo step, choices at once', () => {
      const { log, doc } = setup()
      fireEvent.change(screen.getByLabelText('Signal stop'), { target: { value: '5.2' } })
      expect(log.edits.at(-1)[1]).toEqual({ transient: true })
      fireEvent.blur(screen.getByLabelText('Signal stop'))
      expect(log.commits).toBe(1)
      fireEvent.change(screen.getByLabelText('Pump 1 power'), { target: { value: '-120' } })
      fireEvent.change(screen.getByLabelText('Pump harmonics'), { target: { value: '20' } })
      fireEvent.change(screen.getByLabelText('Mixing'), { target: { value: 'both' } })
      expect(log.edits.at(-1)[1]).toEqual({ transient: false })
      expect(doc().hb).toMatchObject({ signal: { stop: '5.2' }, npump: '20', mixing: 'both' })
      expect(doc().hb.pumps[0].power).toBe('-120')
    })

    it('adds and removes pump tones, up to two', () => {
      const { doc } = setup()
      fireEvent.click(screen.getByRole('button', { name: /Add pump tone/ }))
      expect(screen.getByLabelText('Pump 2 frequency')).toHaveValue('7.3')
      expect(screen.queryByRole('button', { name: /Add pump tone/ })).toBeNull()
      expect(doc().hb.pumps).toHaveLength(2)
      fireEvent.click(screen.getByRole('button', { name: 'Remove pump 1' }))
      expect(screen.queryByLabelText('Pump 2 frequency')).toBeNull()
      expect(screen.getByLabelText('Pump 1 frequency')).toHaveValue('7.3')
      fireEvent.click(screen.getByRole('button', { name: 'Remove pump 1' }))
      expect(screen.getByText(/No pump: the circuit is solved linearly/)).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Pump power sweep' })).toBeNull()
    })

    it('offers the DC bias only with three- and four-wave mixing, and a port choice from the ports drawn', () => {
      const d = docWith()
      d.components = [port('P1'), { ...port('P2'), params: { num: '2', z0: '50' } }]
      const { doc } = setup(d)
      expect(screen.queryByLabelText('DC bias current')).toBeNull()
      expect(within(screen.getByLabelText('Pump 1 port')).getAllByRole('option').map((o) => o.value)).toEqual(['1', '2'])
      fireEvent.change(screen.getByLabelText('Mixing'), { target: { value: 'both' } })
      fireEvent.change(screen.getByLabelText('DC bias current'), { target: { value: '0.5' } })
      fireEvent.change(screen.getByLabelText('DC bias port'), { target: { value: '2' } })
      expect(doc().hb.dc).toEqual({ port: '2', current: '0.5' })
    })
  })

  describe('running', () => {
    it('sends the document and shows the peak gain, the pump and the junction drive', async () => {
      setup()
      fireEvent.click(runButton())
      expect(await screen.findByTestId('hb-peak')).toHaveTextContent('Peak gain 13.06 dB in S11 at 4.75 GHz · 3 dB bandwidth 50 MHz')
      expect(solveCalls()).toHaveLength(1)
      expect(solveCalls()[0].body.doc.hb.pumps[0].freq).toBe('4.75001')
      expect(screen.getByText(/Pump 1: 4\.75001 GHz, -127 dBm \(0\.00565 µA\) at port 1/)).toBeInTheDocument()
      const drive = screen.getByTestId('hb-drive')
      expect(within(drive).getByText('J1')).toBeInTheDocument()
      expect(within(drive).getByText('0.1454')).toBeInTheDocument()
      expect(screen.getByRole('img', { name: '|S| (dB) versus Signal frequency (GHz)' })).toBeInTheDocument()
    })

    it('marks a strongly driven junction', async () => {
      routes['/schematic/jc/solve'] = { ...SOLVED, junction_drive: [{ id: 'J1', name: 'Lj1', phase: [1.4] }] }
      setup()
      fireEvent.click(runButton())
      expect(await screen.findByText('1.4')).toHaveClass('hb-hot')
    })

    it('plots the idler (converted) output and other quantities', async () => {
      setup()
      fireEvent.click(runButton())
      await screen.findByTestId('hb-peak')
      const output = screen.getByLabelText('Output mode')
      expect(within(output).getAllByRole('option').map((o) => o.textContent)).toEqual(['Signal (ωs)', 'idler (ωs − 2ωp)'])
      fireEvent.change(output, { target: { value: '[-2]' } })
      expect(screen.getByText(/Output at the converted frequency/)).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('Quantity to plot'), { target: { value: 'phase' } })
      expect(screen.getByRole('img', { name: 'Phase (°) versus Signal frequency (GHz)' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('checkbox', { name: 'S11' }))
      expect(screen.getByRole('checkbox', { name: 'S11' })).not.toBeChecked()
    })

    it('has the quantum efficiency and commutation plots for a pumped result only', async () => {
      setup()
      fireEvent.click(runButton())
      await screen.findByTestId('hb-peak')
      expect(screen.getByText('Quantum efficiency and commutation')).toBeInTheDocument()
      expect(screen.getByRole('img', { name: 'QE / ideal versus Signal frequency (GHz)' })).toBeInTheDocument()
      expect(screen.getByRole('img', { name: 'CM versus Signal frequency (GHz)' })).toBeInTheDocument()
    })

    it('says so for a linear solve without a pump and for a pump that gives no gain', async () => {
      routes['/schematic/jc/solve'] = { ...SOLVED, pumped: false, pumps: [], qe: null, cm: null, conversion: [], junction_drive: [], s_re: [[FREQ.map(() => -0.5)]] }
      setup(docWith({ pumps: [] }))
      fireEvent.click(runButton())
      expect(await screen.findByText('Linear solve (no pump)')).toBeInTheDocument()
      expect(screen.queryByText('Quantum efficiency and commutation')).toBeNull()
      expect(screen.queryByTestId('hb-drive')).toBeNull()
    })

    it('downloads the signal S-parameters as a Touchstone file', async () => {
      const names = []
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
        names.push(this.download)
      })
      setup()
      fireEvent.click(runButton())
      await screen.findByTestId('hb-peak')
      fireEvent.click(screen.getByRole('button', { name: /\.s1p/ }))
      expect(names).toEqual(['jpa.s1p'])
      expect(await URL.createObjectURL.mock.calls[0][0].text()).toMatch(/# GHz S RI R 50/)
    })

    it('lists the warnings', async () => {
      routes['/schematic/jc/solve'] = { ...SOLVED, warnings: ['C1: the loss tangent is ignored by the harmonic-balance analysis'] }
      setup()
      fireEvent.click(runButton())
      expect(await screen.findByText(/the loss tangent is ignored/)).toBeInTheDocument()
    })

    it('shows a problem against the part, reports it for the sheet, and can select the part', async () => {
      routes['/schematic/jc/solve'] = { ok: false, error: 'X1: Touchstone blocks cannot be used in the harmonic-balance analysis', component: 'X1' }
      const { log } = setup()
      fireEvent.click(runButton())
      expect(await screen.findByText(/Touchstone blocks cannot be used/)).toBeInTheDocument()
      expect(log.problems.at(-1)).toBe('X1')
      fireEvent.click(screen.getByRole('button', { name: 'Show X1' }))
      expect(log.selected).toEqual(['X1'])
      expect(screen.queryByTestId('hb-peak')).toBeNull()
    })

    it('shows a failure of the request and clears a previous problem on the next run', async () => {
      routes['/schematic/jc/solve'] = { status: 500, body: { detail: 'worker crashed' } }
      const { log } = setup()
      fireEvent.click(runButton())
      expect(await screen.findByText(/500 worker crashed/)).toBeInTheDocument()
      routes['/schematic/jc/solve'] = SOLVED
      fireEvent.click(runButton())
      await screen.findByTestId('hb-peak')
      expect(log.problems.at(-1)).toBeNull()
    })

    it('marks the result outdated when the setup changes afterwards', async () => {
      setup()
      fireEvent.click(runButton())
      const peak = await screen.findByTestId('hb-peak')
      const results = peak.closest('.hb-results')
      expect(results).not.toHaveClass('stale')
      fireEvent.change(screen.getByLabelText('Pump 1 power'), { target: { value: '-120' } })
      expect(results).toHaveClass('stale')
      expect(screen.getByText(/changed since this result/)).toBeInTheDocument()
    })
  })

  describe('when it cannot run', () => {
    it('explains a missing installation and refuses to run', async () => {
      routes['/schematic/jc/status'] = { available: false, version: null, note: 'JosephsonCircuits.jl is not installed. Run `python launcher/layout_setup.py` once' }
      setup()
      expect(await screen.findByText(/JosephsonCircuits\.jl is not installed/)).toBeInTheDocument()
      expect(runButton()).toBeDisabled()
      expect(screen.getByRole('button', { name: /Sweep power/ })).toBeDisabled()
    })

    it('needs a port', () => {
      const d = docWith()
      d.components = []
      setup(d)
      expect(runButton()).toBeDisabled()
      expect(screen.getByText('Add a port to the schematic first.')).toBeInTheDocument()
    })

    it('reports a status request that fails as not available', async () => {
      routes['/schematic/jc/status'] = { status: 500, body: { detail: 'nope' } }
      setup()
      expect(await screen.findByText(/500 nope/)).toBeInTheDocument()
      expect(runButton()).toBeDisabled()
    })
  })

  describe('pump power sweep', () => {
    it('sweeps the power and plots the gain and the junction phase against it', async () => {
      setup()
      fireEvent.change(screen.getByLabelText('Sweep start power'), { target: { value: '-135' } })
      fireEvent.change(screen.getByLabelText('Power sweep points'), { target: { value: '3' } })
      fireEvent.change(screen.getByLabelText('Sweep signal frequency'), { target: { value: '4.75' } })
      fireEvent.click(screen.getByRole('button', { name: /Sweep power/ }))
      const result = await screen.findByTestId('hb-sweep-result')
      expect(sweepCalls()[0].body).toMatchObject({ start_dbm: -135, stop_dbm: -115, points: 3, signal_ghz: 4.75, tone: 1 })
      expect(within(result).getByText(/at 4\.75 GHz, pump tone 1/)).toBeInTheDocument()
      expect(within(result).getByRole('img', { name: '|S| (dB) versus Pump power (dBm)' })).toBeInTheDocument()
      expect(within(result).getByRole('img', { name: 'Pump phase across the junction (rad) versus Pump power (dBm)' })).toBeInTheDocument()
    })

    it('sweeps the middle of the signal range when no frequency is given, and can pick the tone with two pumps', async () => {
      setup(docWith({ pumps: [{ freq: '4.75', port: '1', power: '-127' }, { freq: '7.3', port: '1', power: '-130' }] }))
      fireEvent.change(screen.getByLabelText('Pump tone to sweep'), { target: { value: '2' } })
      fireEvent.click(screen.getByRole('button', { name: /Sweep power/ }))
      await screen.findByTestId('hb-sweep-result')
      expect(sweepCalls()[0].body).toMatchObject({ signal_ghz: null, tone: 2 })
    })

    it('sweeps tone 1 after tone 2 was picked and its pump removed', async () => {
      setup(docWith({ pumps: [{ freq: '4.75', port: '1', power: '-127' }, { freq: '7.3', port: '1', power: '-130' }] }))
      fireEvent.change(screen.getByLabelText('Pump tone to sweep'), { target: { value: '2' } })
      fireEvent.click(screen.getByRole('button', { name: 'Remove pump 2' }))
      expect(screen.queryByLabelText('Pump tone to sweep')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /Sweep power/ }))
      await screen.findByTestId('hb-sweep-result')
      expect(sweepCalls()[0].body).toMatchObject({ tone: 1 })
    })

    it('refuses an incomplete sweep without asking the backend, and shows the backend problem', async () => {
      setup()
      fireEvent.change(screen.getByLabelText('Power sweep points'), { target: { value: '1' } })
      fireEvent.click(screen.getByRole('button', { name: /Sweep power/ }))
      expect(await screen.findByText(/at least 2 points/)).toBeInTheDocument()
      expect(sweepCalls()).toHaveLength(0)
      routes['/schematic/jc/pump-sweep'] = { ok: false, error: 'Add a pump tone to sweep its power', component: null }
      fireEvent.change(screen.getByLabelText('Power sweep points'), { target: { value: '5' } })
      fireEvent.click(screen.getByRole('button', { name: /Sweep power/ }))
      expect(await screen.findByText('Add a pump tone to sweep its power')).toBeInTheDocument()
      await waitFor(() => expect(sweepCalls()).toHaveLength(1))
    })
  })
})
