import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import ScqCoherence from './ScqCoherence.jsx'
import { CATALOG, COHERENCE, DESCRIBE, PAIR } from '../utils/scqTestData.js'

// Coherence tab of the scqubits panel (components/ScqCoherence.jsx) - beyond what ScqPanel.test.jsx covers.
//
// Coherence is for one qubit or circuit (`sub`); scqubits' noise model ignores the couplings. The channels offered are
// the subsystem's (`sub.channels`) that the library describes (catalog.channels, matched by base name: a circuit's
// per-branch "t1_capacitive0" uses "t1_capacitive"). A circuit can ask the backend for the channels it really has
// ("Find channels of this circuit"; the answer holds for that document and target only). Ticking a channel shows its
// parameters (blank = the library default). "Compute coherence" sends { channels: [{ name, params }], levels: [low, up],
// total } and shows T1 / Tφ / T2 effective (in ns, µs, ms or s), and a row per channel; "Coherence vs parameter" adds
// params: [axis] (checked first) and draws the times on a log axis, with a CSV export.

const charts = []
vi.mock('./LineChart.jsx', () => ({
  default: (props) => {
    charts.push(props)
    return <div role="img" aria-label={`${props.yLabel} versus ${props.xLabel}`} />
  },
}))
const downloads = []
vi.mock('../utils/scqAnalysis.js', async (importActual) => ({
  ...(await importActual()),
  download: (name, text) => downloads.push({ name, text }),
}))

const Q1 = DESCRIBE.subsystems[0]
const R1 = DESCRIBE.subsystems[1]
const CIRCUIT = { id: 'CIR1', kind: 'circuit', type: 'circuit', cls: 'Circuit', dim: 4, operators: [], wave: 'circuit', channels: ['t1_capacitive', 'mystery_channel'], dispersion: [] }

let coherence
function mount(props = {}) {
  const sub = props.sub === undefined ? Q1 : props.sub
  return render(<ScqCoherence doc={PAIR} info={DESCRIBE} catalog={CATALOG} target={sub?.id ?? '__system__'} sub={sub} ready onProblem={vi.fn()} onSelectPart={vi.fn()} {...props} />)
}
const click = async (name) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })))
}
const sent = () => coherence.mock.calls.at(-1)[2]

beforeEach(() => {
  localStorage.clear()
  charts.length = 0
  downloads.length = 0
  coherence = vi.spyOn(api.schematic.scq, 'coherence').mockResolvedValue(COHERENCE)
})
afterEach(() => vi.restoreAllMocks())

describe('channels', () => {
  it('a subsystem without channels says so', () => {
    mount({ sub: R1 })
    expect(screen.getByText('Oscillator has no noise channels in scqubits.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Compute coherence' })).toBeNull()
  })

  it('offers only the channels the library describes, with their parameters once ticked (defaults shown)', () => {
    mount({ sub: CIRCUIT, target: 'CIR1' })
    const group = screen.getByRole('group', { name: 'Noise channels' })
    expect(within(group).getAllByRole('checkbox').map((c) => c.parentElement.textContent.trim())).toEqual(['T1, dielectric loss (capacitive) (t1_capacitive)'])
    expect(screen.queryByLabelText('t1_capacitive T')).toBeNull()
    fireEvent.click(within(group).getByRole('checkbox'))
    expect(screen.getByLabelText('t1_capacitive T')).toHaveValue('0.015')
    expect(screen.getByLabelText('t1_capacitive Q_cap')).toHaveValue('')
  })

  it('a circuit finds the channels it really has, for this document only', async () => {
    coherence.mockResolvedValue({ ok: true, channels: ['t1_capacitive0', 't1_capacitive1', 'tphi_1_over_f_cc'] })
    const { rerender } = mount({ sub: CIRCUIT, target: 'CIR1' })
    await click('Find channels of this circuit')
    expect(coherence).toHaveBeenCalledWith(PAIR, 'CIR1', { list: true })
    const labels = () => within(screen.getByRole('group', { name: 'Noise channels' })).getAllByRole('checkbox').map((c) => c.parentElement.textContent.trim())
    expect(labels()).toEqual(['T1, dielectric loss (capacitive) (t1_capacitive0)', 'T1, dielectric loss (capacitive) (t1_capacitive1)', 'Tφ, 1/f critical-current noise (tphi_1_over_f_cc)'])
    rerender(<ScqCoherence doc={{ ...PAIR, name: 'edited' }} info={DESCRIBE} catalog={CATALOG} target="CIR1" sub={CIRCUIT} ready onProblem={() => {}} onSelectPart={() => {}} />)
    expect(labels()).toEqual(['T1, dielectric loss (capacitive) (t1_capacitive)']) // the sheet changed: back to the description's list
  })

  it('a failed search for channels is shown', async () => {
    coherence.mockResolvedValue({ ok: false, error: 'The circuit has no branches' })
    mount({ sub: CIRCUIT, target: 'CIR1' })
    await click('Find channels of this circuit')
    expect(screen.getByRole('alert')).toHaveTextContent('The circuit has no branches')
    coherence.mockRejectedValue(new Error('network'))
    await click('Find channels of this circuit')
    expect(screen.getByRole('alert')).toHaveTextContent('network')
  })

  it('a qubit block has no "Find channels"', () => {
    mount()
    expect(screen.queryByRole('button', { name: /Find channels/ })).toBeNull()
  })
})

describe('computing', () => {
  it('without a ticked channel nothing can run', () => {
    mount()
    expect(screen.getByText('Tick at least one channel.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Compute coherence' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Coherence vs parameter' })).toBeDisabled()
  })

  it('sends one-way rates when "count both directions" is off, and says which levels', async () => {
    coherence.mockResolvedValue({ ...COHERENCE, total: false })
    mount()
    fireEvent.click(screen.getByRole('checkbox', { name: /T1, dielectric loss/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /count both directions/ }))
    await click('Compute coherence')
    expect(sent()).toEqual({ channels: [{ name: 't1_capacitive', params: {} }], levels: [0, 1], total: false })
    const result = screen.getByTestId('scq-coherence')
    expect(result).toHaveTextContent('Levels 0 and 1; T1 is the decay 1 → 0; Tφ is the dephasing')
    expect(result).not.toHaveTextContent('upward and downward')
  })

  it('shows each channel with its name, method, time and rate', async () => {
    mount()
    fireEvent.click(screen.getByRole('checkbox', { name: /T1, dielectric loss/ }))
    await click('Compute coherence')
    const rows = within(screen.getByTestId('scq-channel-table')).getAllByRole('row')
    expect(within(rows[1]).getAllByRole('cell').map((c) => c.textContent)).toEqual(['T1, dielectric loss (capacitive)', 't1_capacitive', '29.11 µs', '29107.5', '3.435e-5'])
  })

  it('a time that is missing is "—", one over a second is in s', async () => {
    coherence.mockResolvedValue({ ...COHERENCE, tphi_effective: null, t2_effective: 2.5e9 })
    mount()
    fireEvent.click(screen.getByRole('checkbox', { name: /T1, dielectric loss/ }))
    await click('Compute coherence')
    expect(screen.getByTestId('scq-tphieff')).toHaveTextContent('Tφ effective —')
    expect(screen.getByTestId('scq-t2eff')).toHaveTextContent('T2 effective 2.5 s')
  })

  it('a refused computation names its part; the result goes stale when the sheet changes', async () => {
    const onSelectPart = vi.fn()
    coherence.mockResolvedValueOnce({ ok: false, error: 'Q1: EJ must be positive', component: 'Q1' })
    const { rerender } = mount({ onSelectPart })
    fireEvent.click(screen.getByRole('checkbox', { name: /T1, dielectric loss/ }))
    await click('Compute coherence')
    fireEvent.click(screen.getByRole('button', { name: 'Show Q1' }))
    expect(onSelectPart).toHaveBeenCalledWith('Q1')
    await click('Compute coherence')
    rerender(<ScqCoherence doc={{ ...PAIR, name: 'x' }} info={DESCRIBE} catalog={CATALOG} target="Q1" sub={Q1} ready onProblem={() => {}} onSelectPart={() => {}} />)
    expect(screen.getByTestId('scq-coherence')).toHaveClass('stale')
    expect(screen.getByText('The schematic changed since this result. Compute again.')).toBeInTheDocument()
  })
})

describe('against a parameter', () => {
  const CURVE = { ok: true, target: 'Q1', levels: [0, 1], unit: 'ns', param: { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: 'GHz' }, x: [10, 15], series: [{ channel: 't1_capacitive', kind: 't1', y: [3e4, 2e4] }], t1_effective: [3e4, 2e4], tphi_effective: [null, null], t2_effective: [6e4, 4e4] }

  it('offers only the subsystem\'s parameters and checks the range first', async () => {
    mount()
    expect(within(screen.getByLabelText('Coherence sweep parameter')).getAllByRole('option').map((o) => o.value)).toEqual(['', 'Q1.EJ', 'Q1.EC', 'Q1.ng'])
    fireEvent.click(screen.getByRole('checkbox', { name: /T1, dielectric loss/ }))
    fireEvent.change(screen.getByLabelText('Coherence sweep parameter'), { target: { value: 'Q1.EJ' } })
    fireEvent.change(screen.getByLabelText('Coherence sweep points'), { target: { value: '1' } })
    await click('Coherence vs parameter')
    expect(screen.getByRole('alert')).toHaveTextContent('The coherence sweep needs at least 2 points.')
    expect(coherence).not.toHaveBeenCalled()
  })

  it('draws every channel and the effective T1 and T2 on a log axis, and exports them', async () => {
    coherence.mockResolvedValue(CURVE)
    mount()
    fireEvent.click(screen.getByRole('checkbox', { name: /T1, dielectric loss/ }))
    fireEvent.change(screen.getByLabelText('Coherence sweep parameter'), { target: { value: 'Q1.EJ' } })
    await click('Coherence vs parameter')
    expect(screen.getByRole('heading', { name: 'Coherence against Q1 Josephson energy EJ' })).toBeInTheDocument()
    const chart = charts.at(-1)
    expect(chart.logY).toBe(true)
    expect(chart.series.map((s) => s.label)).toEqual(['t1_capacitive', 'T1 effective', 'T2 effective'])
    fireEvent.click(within(screen.getByTestId('scq-coherence-sweep')).getByRole('button', { name: 'CSV' }))
    expect(downloads[0].name).toBe('qr-coherence.csv')
    expect(downloads[0].text).toBe('Q1.EJ,t1_capacitive,t1_effective,tphi_effective,t2_effective\n10,30000,30000,,60000\n15,20000,20000,,40000\n')
  })
})
