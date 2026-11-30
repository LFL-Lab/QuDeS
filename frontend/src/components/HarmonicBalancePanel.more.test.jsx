import { useState } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import HarmonicBalancePanel, { portsInOrder } from './HarmonicBalancePanel.jsx'
import { emptyDoc } from '../utils/jcDoc.js'

// The harmonic-balance panel (JosephsonCircuits.jl engine of the Schematic tab) - the corners HarmonicBalancePanel.test.jsx
// leaves out: multi-port results (which traces are drawn, the swept S-parameter), the peak-gain read-out when the gain
// band is cut by the sweep or there is no gain, the "running" state, typed fields committed with Enter, and failures
// of the requests themselves.
//
// The panel edits doc.hb (signal sweep, pump tones, mixing, harmonics) through onEdit (typed values transient, choices
// at once) and onCommit. "Run harmonic balance" posts the document (api.schematic.jc.solve); the result has S-parameters
// for every port pair, drawn as chips/traces (all of them up to four ports). The pump power sweep posts
// api.schematic.jc.pumpSweep and plots one chosen S-parameter against pump power. Results are marked stale when the
// document changes afterwards.

const charts = []
vi.mock('./LineChart.jsx', () => ({
  default: (props) => {
    charts.push(props)
    return <div role="img" aria-label={`${props.yLabel} versus ${props.xLabel}`} />
  },
}))

const port = (id, num) => ({ id, type: 'port', x: 0, y: 0, rotation: 0, mirror: false, params: { num, z0: '50' } })
function docWith(ports = 1) {
  const d = emptyDoc('twpa')
  d.components = Array.from({ length: ports }, (_, k) => port(`P${k + 1}`, String(k + 1)))
  d.hb = { ...d.hb, pumps: [{ freq: '7.5', port: '1', power: '-110' }] }
  return d
}

const FREQ = [4, 5, 6, 7]
const s = (rows) => rows // s[i][j][k]
const TWO_PORT = {
  ok: true,
  pumped: true,
  freq_ghz: FREQ,
  ports: [
    { id: 'P1', z0: 50 },
    { id: 'P2', z0: 50 },
  ],
  pumps: [{ freq_ghz: 7.5, port: 1, dbm: -110, current_ua: 0.02 }],
  modes: [[0]],
  signal_mode: [0],
  // S21 rises to the last frequency: the band is cut by the end of the sweep
  s_re: s([
    [[0.1, 0.1, 0.1, 0.1], [0, 0, 0, 0]],
    [[2, 4, 8, 10], [0.1, 0.1, 0.1, 0.1]],
  ]),
  s_im: s([
    [[0, 0, 0, 0], [0, 0, 0, 0]],
    [[0, 0, 0, 0], [0, 0, 0, 0]],
  ]),
  conversion: [],
  qe: null,
  cm: null,
  junction_drive: [],
  warnings: [],
}

let solve
let pumpSweep
function setup(doc = docWith(2)) {
  const log = { edits: [], commits: 0, problems: [] }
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
        onSelectPart={() => {}}
      />
    )
  }
  render(<Harness />)
  return log
}
const click = async (name) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })))
}
const mainChart = () => charts.filter((c) => c.xLabel === 'Signal frequency (GHz)' && c.yLabel !== 'QE / ideal' && c.yLabel !== 'CM').at(-1)

beforeEach(() => {
  charts.length = 0
  vi.spyOn(api.schematic.jc, 'status').mockResolvedValue({ available: true, version: 'JosephsonCircuits 0.5.4', note: null })
  solve = vi.spyOn(api.schematic.jc, 'solve').mockResolvedValue(TWO_PORT)
  pumpSweep = vi.spyOn(api.schematic.jc, 'pumpSweep')
})
afterEach(() => vi.restoreAllMocks())

describe('a two-port result', () => {
  it('draws every S-parameter, with a chip each, and the ports listed', async () => {
    setup()
    await click(/Run harmonic balance/)
    const chips = within(screen.getByRole('group', { name: 'Traces' })).getAllByRole('checkbox')
    expect(chips.map((c) => c.parentElement.textContent)).toEqual(['S11', 'S12', 'S21', 'S22'])
    expect(chips.every((c) => c.checked)).toBe(true)
    expect(mainChart().series.map((x) => x.label)).toEqual(['S11', 'S12', 'S21', 'S22'])
    expect(screen.getByText(/Ports: 1 = P1 \(50 Ω\) · 2 = P2 \(50 Ω\)/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /\.s2p/ })).toBeInTheDocument()
  })

  it('a trace switched off leaves the plot; switched on, it comes back', async () => {
    setup()
    await click(/Run harmonic balance/)
    fireEvent.click(screen.getByRole('checkbox', { name: 'S12' }))
    expect(mainChart().series.map((x) => x.id)).toEqual(['0-0', '1-0', '1-1'])
    fireEvent.click(screen.getByRole('checkbox', { name: 'S12' }))
    expect(mainChart().series.map((x) => x.id)).toEqual(['0-0', '0-1', '1-0', '1-1'])
  })

  it('the peak gain is in S21 and its band is marked as cut by the sweep', async () => {
    setup()
    await click(/Run harmonic balance/)
    expect(screen.getByTestId('hb-peak')).toHaveTextContent('Peak gain 20 dB in S21 at 7 GHz · 3 dB bandwidth 1000 MHz (cut by the sweep)')
  })

  it('the linear magnitude is |S|', async () => {
    setup()
    await click(/Run harmonic balance/)
    fireEvent.change(screen.getByLabelText('Quantity to plot'), { target: { value: 'mag' } })
    expect(mainChart().yLabel).toBe('|S|')
    expect(mainChart().series.find((x) => x.id === '1-0').y).toEqual([2, 4, 8, 10])
  })
})

describe('peak gain read-out', () => {
  it('a pumped circuit without gain says so', async () => {
    solve.mockResolvedValue({ ...TWO_PORT, s_re: TWO_PORT.s_re.map((r) => r.map((t) => t.map(() => 0.5))) })
    setup()
    await click(/Run harmonic balance/)
    expect(screen.getByText('No gain over 0 dB in the sweep')).toBeInTheDocument()
    expect(screen.queryByTestId('hb-peak')).toBeNull()
  })

  it('a gain at a single point has no bandwidth', async () => {
    solve.mockResolvedValue({ ...TWO_PORT, s_re: [[[0.1, 0.1, 0.1, 0.1], [0, 0, 0, 0]], [[0.1, 10, 0.1, 0.1], [0.1, 0.1, 0.1, 0.1]]] })
    setup()
    await click(/Run harmonic balance/)
    expect(screen.getByTestId('hb-peak')).toHaveTextContent('Peak gain 20 dB in S21 at 5 GHz')
    expect(screen.getByTestId('hb-peak')).not.toHaveTextContent('bandwidth')
  })
})

describe('running', () => {
  it('while solving the button waits and says the first run loads Julia', async () => {
    let answer
    solve.mockReturnValue(new Promise((r) => (answer = r)))
    setup()
    await click(/Run harmonic balance/)
    expect(screen.getByRole('button', { name: /Run harmonic balance/ })).toBeDisabled()
    expect(screen.getByText(/the first run in a session loads Julia/)).toBeInTheDocument()
    await act(async () => answer(TWO_PORT))
    expect(screen.getByRole('button', { name: /Run harmonic balance/ })).toBeEnabled()
  })

  it('a request that fails in transit is shown without naming a part', async () => {
    solve.mockRejectedValue(new Error('Failed to fetch'))
    setup()
    await click(/Run harmonic balance/)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Failed to fetch')
    expect(within(alert).queryByRole('button')).toBeNull()
  })

  it('a new run clears the power sweep of the previous one', async () => {
    pumpSweep.mockResolvedValue({ ok: true, signal_ghz: 5, tone: 1, power_dbm: [-120, -110], ports: TWO_PORT.ports, s_re: [[[0.1, 0.1], [0, 0]], [[2, 3], [0.1, 0.1]]], s_im: [[[0, 0], [0, 0]], [[0, 0], [0, 0]]], junction_phase: {}, warnings: [] })
    setup()
    await click(/Sweep power/)
    expect(screen.getByTestId('hb-sweep-result')).toBeInTheDocument()
    await click(/Run harmonic balance/)
    expect(screen.queryByTestId('hb-sweep-result')).toBeNull()
  })

  it('Enter in a typed field leaves it, which commits the edit', () => {
    const log = setup()
    const field = screen.getByLabelText('Signal points')
    field.focus()
    fireEvent.change(field, { target: { value: '201' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(log.commits).toBe(1)
    expect(log.edits.at(-1)[0].hb.signal.points).toBe('201')
  })
})

describe('pump power sweep of a two-port', () => {
  const SWEEP2 = {
    ok: true,
    signal_ghz: 5,
    tone: 1,
    power_dbm: [-120, -110],
    ports: TWO_PORT.ports,
    s_re: [[[0.1, 0.1], [0, 0]], [[1, 10], [0.1, 0.1]]],
    s_im: [[[0, 0], [0, 0]], [[0, 0], [0, 0]]],
    junction_phase: {},
    warnings: [],
  }

  it('plots the S-parameter chosen; a sweep without junction phases has no phase plot', async () => {
    pumpSweep.mockResolvedValue(SWEEP2)
    setup()
    await click(/Sweep power/)
    const pick = screen.getByLabelText('Swept S-parameter')
    expect(within(pick).getAllByRole('option').map((o) => o.textContent)).toEqual(['S11', 'S12', 'S21', 'S22'])
    fireEvent.change(pick, { target: { value: '1-0' } })
    const gain = charts.filter((c) => c.xLabel === 'Pump power (dBm)').at(-1)
    expect(gain.series[0].label).toBe('S21 (dB)')
    expect(gain.series[0].y).toEqual([0, 20])
    expect(screen.queryByRole('img', { name: /Pump phase across the junction/ })).toBeNull()
  })

  it('a sweep request that fails in transit is shown', async () => {
    pumpSweep.mockRejectedValue(new Error('backend restarted'))
    setup()
    await click(/Sweep power/)
    expect(screen.getByRole('alert')).toHaveTextContent('backend restarted')
  })

  it('the sweep is marked stale when the document changes', async () => {
    pumpSweep.mockResolvedValue(SWEEP2)
    setup()
    await click(/Sweep power/)
    expect(screen.getByTestId('hb-sweep-result')).not.toHaveClass('stale')
    fireEvent.change(screen.getByLabelText('Pump 1 frequency'), { target: { value: '7.6' } })
    expect(screen.getByTestId('hb-sweep-result')).toHaveClass('stale')
  })

  it('a non-numeric start is refused before asking the backend', async () => {
    setup()
    fireEvent.change(screen.getByLabelText('Sweep start power'), { target: { value: 'low' } })
    await click(/Sweep power/)
    expect(screen.getByRole('alert')).toHaveTextContent('The power sweep needs a start and a stop in dBm and at least 2 points.')
    expect(pumpSweep).not.toHaveBeenCalled()
  })

  it('a non-numeric signal frequency is refused before asking the backend', async () => {
    setup()
    fireEvent.change(screen.getByLabelText('Sweep signal frequency'), { target: { value: 'abc' } })
    await click(/Sweep power/)
    expect(screen.getByRole('alert')).toHaveTextContent('The signal frequency must be a number.')
    expect(pumpSweep).not.toHaveBeenCalled()
  })
})

describe('portsInOrder: the ports in the backend order', () => {
  const ids = (list) => portsInOrder(list).map((p) => p.id)

  it('orders by port number; blank numbers take the lowest free ones in drawing order', () => {
    expect(ids([port('A', '2'), port('B', '1')])).toEqual(['B', 'A'])
    expect(ids([port('A', ''), port('B', '1'), port('C', '')])).toEqual(['B', 'A', 'C'])
    expect(ids([port('A', ''), port('B', '')])).toEqual(['A', 'B'])
  })

  it('keeps the drawing order when a number is invalid or used twice', () => {
    expect(ids([port('A', '2'), port('B', '2')])).toEqual(['A', 'B'])
    expect(ids([port('A', 'x'), port('B', '1')])).toEqual(['A', 'B'])
  })
})
