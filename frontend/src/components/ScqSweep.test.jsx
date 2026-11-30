import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import ScqSweep from './ScqSweep.jsx'
import { DESCRIBE, PAIR, SWEEP_MAP, SWEEP_SPECTRUM } from '../utils/scqTestData.js'

// Sweeps tab of the scqubits panel (components/ScqSweep.jsx) - what ScqPanel.test.jsx leaves out.
//
// Kinds of sweep, offered by what is analyzed (`sub` null = the whole coupled system):
//   spectrum     levels against one parameter (always); options evals, subtract_ground, labeling
//   transitions  transitions of the coupled system from an initial state (whole system of 2+ subsystems only)
//   map          a level / transition / anharmonicity over two parameters (always)
//   matelem      |<i|operator|j>| against a parameter (one subsystem; at most 8 levels)
//   dispersion   charge / flux dispersion of a transition (a subsystem that has a dispersion parameter)
// Parameters offered are those of the analyzed subsystem (all of them for the system). The axes are checked before
// anything is sent (utils/scqAnalysis.sweepAxis): a parameter, a start and a stop that differ, at least 2 points.
// The request is api.schematic.scq.sweep(doc, target, { kind, params: [axis...], ... }). Results are drawn as line
// charts (a heat map for the map) and exported as CSV (<doc name>-<kind>.csv); a result is stale once the sheet changes.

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

const [Q1, R1] = DESCRIBE.subsystems
const EJ = { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: 'GHz' }

let sweep
function mount(props = {}) {
  const sub = props.sub === undefined ? null : props.sub
  const view = render(<ScqSweep doc={PAIR} info={DESCRIBE} target={sub?.id ?? '__system__'} sub={sub} ready onProblem={vi.fn()} onSelectPart={vi.fn()} {...props} />)
  return view
}
const pick = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const runSweep = async () => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Run sweep/ })))
}
const sent = () => sweep.mock.calls.at(-1)[2]
const csv = () => {
  fireEvent.click(screen.getByRole('button', { name: 'CSV' }))
  return downloads.at(-1)
}

beforeEach(() => {
  localStorage.clear()
  charts.length = 0
  downloads.length = 0
  sweep = vi.spyOn(api.schematic.scq, 'sweep').mockResolvedValue(SWEEP_SPECTRUM)
})
afterEach(() => vi.restoreAllMocks())

describe('choosing what to sweep', () => {
  it('offers every parameter for the system and only the subsystem\'s own for a subsystem', () => {
    const { unmount } = mount()
    const ids = () => within(screen.getByLabelText('First axis parameter')).getAllByRole('option').map((o) => o.value)
    expect(ids()).toEqual(['', 'Q1.EJ', 'Q1.EC', 'Q1.ng', 'R1.E_osc', 'g1.g'])
    unmount()
    mount({ sub: R1 })
    expect(ids()).toEqual(['', 'R1.E_osc'])
  })

  it('an offset charge sweeps over one period, a flux-free value ±50 %', () => {
    mount()
    pick('First axis parameter', 'Q1.ng')
    expect(screen.getByLabelText('First axis start')).toHaveValue('0')
    expect(screen.getByLabelText('First axis stop')).toHaveValue('1')
    pick('First axis parameter', 'g1.g')
    expect(screen.getByLabelText('First axis start')).toHaveValue('0.05')
    expect(screen.getByLabelText('First axis stop')).toHaveValue('0.15')
  })

  it('a subsystem with no parameter cannot be swept', () => {
    mount({ info: { ...DESCRIBE, parameters: DESCRIBE.parameters.filter((p) => p.owner !== 'R1') }, sub: R1 })
    expect(screen.getByRole('button', { name: /Run sweep/ })).toBeDisabled()
  })

  it('a single-subsystem sheet has no "transitions" sweep, and the labeling is only for the system', () => {
    mount({ info: { ...DESCRIBE, subsystems: [Q1] } })
    expect(within(screen.getByLabelText('Kind of sweep')).getAllByRole('option').map((o) => o.value)).toEqual(['spectrum', 'map'])
    expect(screen.getByLabelText('Labeling scheme')).toBeInTheDocument()
  })

  it('a start equal to the stop is refused before anything is sent', async () => {
    mount()
    pick('First axis parameter', 'Q1.EJ')
    fireEvent.change(screen.getByLabelText('First axis stop'), { target: { value: '7.5' } })
    await runSweep()
    expect(screen.getByRole('alert')).toHaveTextContent('The sweep: the start and the stop must differ.')
    fireEvent.change(screen.getByLabelText('First axis stop'), { target: { value: '' } })
    await runSweep()
    expect(screen.getByRole('alert')).toHaveTextContent('The sweep needs a start and a stop value.')
    expect(sweep).not.toHaveBeenCalled()
  })

  it('a remembered parameter that is no longer on the sheet is dropped', () => {
    localStorage.setItem('qudes.schematic.scq.panel.v1', JSON.stringify({ sweepAxes: { a: { id: 'Q9.EJ', start: '1', stop: '2', points: '5' }, b: { id: '', start: '', stop: '', points: '21' } } }))
    mount()
    expect(screen.getByLabelText('First axis parameter')).toHaveValue('')
    expect(screen.getByLabelText('First axis start')).toHaveValue('1')
  })
})

describe('levels against a parameter', () => {
  it('relative to the ground state: sent, and the curves are labeled En − E0', async () => {
    sweep.mockResolvedValue({ ...SWEEP_SPECTRUM, subtract_ground: true, avoided: [], dispersive: [] })
    mount({ sub: Q1, target: 'Q1' })
    expect(screen.queryByLabelText('Labeling scheme')).toBeNull()
    pick('First axis parameter', 'Q1.EJ')
    fireEvent.change(screen.getByLabelText('Levels per point'), { target: { value: '5' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /relative to the ground state/ }))
    await runSweep()
    expect(sweep).toHaveBeenCalledWith(PAIR, 'Q1', expect.any(Object))
    expect(sent()).toEqual({ kind: 'spectrum', params: [{ id: 'Q1.EJ', start: 7.5, stop: 22.5, points: 41 }], evals: 5, subtract_ground: true, labeling: 'DE' })
    const chart = charts.at(-1)
    expect(chart.yLabel).toBe('E − E0 (GHz)')
    expect(chart.xLabel).toBe('Q1 Josephson energy EJ (GHz)')
    expect(chart.series.map((s) => s.label)).toEqual(['E0 − E0', 'E1 − E0'])
    expect(screen.queryByTestId('scq-avoided')).toBeNull()
  })

  it('exports the levels as CSV, one column per level', async () => {
    mount()
    pick('First axis parameter', 'Q1.EJ')
    await runSweep()
    const file = csv()
    expect(file.name).toBe('qr-sweep.csv')
    expect(file.text).toBe('Q1.EJ,E0,E1\n10,-8,-3\n15,-12,-6\n20,-16,-9\n')
  })

  it('a parameter without a unit is in arbitrary units', async () => {
    sweep.mockResolvedValue({ ...SWEEP_SPECTRUM, param: { id: 'g1.g', label: 'g', unit: '' } })
    mount()
    pick('First axis parameter', 'g1.g')
    await runSweep()
    expect(charts[0].xLabel).toBe('g (a.u.)')
  })

  it('the result is marked stale once the sheet changes', async () => {
    const { rerender } = mount()
    pick('First axis parameter', 'Q1.EJ')
    await runSweep()
    rerender(<ScqSweep doc={{ ...PAIR, name: 'x' }} info={DESCRIBE} target="__system__" sub={null} ready onProblem={() => {}} onSelectPart={() => {}} />)
    expect(screen.getByTestId('scq-sweep-result')).toHaveClass('stale')
    expect(screen.getByText('The schematic changed since this result. Run again.')).toBeInTheDocument()
  })

  it('a refused sweep is shown with its part', async () => {
    sweep.mockResolvedValue({ ok: false, error: 'Too many points', component: null })
    mount()
    pick('First axis parameter', 'Q1.EJ')
    await runSweep()
    expect(screen.getByRole('alert')).toHaveTextContent('Too many points')
    expect(screen.queryByTestId('scq-sweep-result')).toBeNull()
  })
})

describe('two-parameter map', () => {
  it('needs a valid second axis', async () => {
    mount({ sub: Q1, target: 'Q1' })
    pick('Kind of sweep', 'map')
    expect(screen.getByLabelText('First axis parameter').closest('label')).toHaveTextContent('Parameter on x')
    pick('First axis parameter', 'Q1.EJ')
    await runSweep()
    expect(screen.getByRole('alert')).toHaveTextContent('The second axis: choose the parameter to sweep.')
    expect(sweep).not.toHaveBeenCalled()
  })

  it('a level needs only i, the anharmonicity neither i nor j', async () => {
    sweep.mockResolvedValue(SWEEP_MAP)
    mount({ sub: Q1, target: 'Q1' })
    pick('Kind of sweep', 'map')
    expect(screen.getByLabelText('Level i')).toBeInTheDocument()
    expect(screen.getByLabelText('Level j')).toBeInTheDocument()
    pick('Quantity to map', 'level')
    expect(screen.queryByLabelText('Level j')).toBeNull()
    fireEvent.change(screen.getByLabelText('Level i'), { target: { value: '2' } })
    pick('First axis parameter', 'Q1.EJ')
    pick('Second axis parameter', 'Q1.EC')
    await runSweep()
    expect(sent().quantity).toEqual({ type: 'level', i: 2, j: 1 })
    pick('Quantity to map', 'anharmonicity')
    expect(screen.queryByLabelText('Level i')).toBeNull()
  })

  it('exports the map as rows of y against x', async () => {
    sweep.mockResolvedValue(SWEEP_MAP)
    mount({ sub: Q1, target: 'Q1' })
    pick('Kind of sweep', 'map')
    pick('First axis parameter', 'Q1.EJ')
    pick('Second axis parameter', 'Q1.EC')
    await runSweep()
    expect(screen.getByText('E1 - E0')).toBeInTheDocument() // the map's title
    const file = csv()
    expect(file.name).toBe('qr-map.csv')
    expect(file.text).toBe('y \\ x,10,15,20\n0.2,4.9,5.7,6.4\n0.3,3.9,4.6,5.2\n')
  })
})

describe('matrix elements against a parameter', () => {
  const MATELEM = { ok: true, target: 'Q1', param: EJ, x: [10, 20], operator: 'n_operator', levels: 3, abs: [[[0, 1.1, 0], [1.1, 0, 1.5], [0, 1.5, 0]], [[0, 1.2, 0], [1.2, 0, 1.6], [0, 1.6, 0]]] }

  it('sends the operator and at most 8 levels, and draws the chosen pairs that exist', async () => {
    sweep.mockResolvedValue(MATELEM)
    mount({ sub: Q1, target: 'Q1' })
    pick('Kind of sweep', 'matelem')
    expect(screen.getByText('Levels (≤ 8)')).toBeInTheDocument()
    expect(within(screen.getByLabelText('Operator')).getAllByRole('option').map((o) => o.value)).toEqual(['n_operator', 'cos_phi_operator'])
    pick('Operator', 'cos_phi_operator')
    fireEvent.change(screen.getByLabelText('Levels per point'), { target: { value: '20' } })
    fireEvent.change(screen.getByLabelText('Level pairs'), { target: { value: '0-1; 1-2, 2-5' } })
    pick('First axis parameter', 'Q1.EJ')
    await runSweep()
    expect(sent()).toMatchObject({ kind: 'matelem', operator: 'cos_phi_operator', evals: 8 })
    const { series, yLabel } = charts.at(-1)
    expect(yLabel).toBe('|matrix element|')
    expect(series.map((s) => [s.label, s.y])).toEqual([
      ['|⟨0|n_operator|1⟩|', [1.1, 1.2]],
      ['|⟨1|n_operator|2⟩|', [1.5, 1.6]],
    ]) // 2-5 is beyond the 3 levels computed
    expect(screen.getByText(/Levels 0 to 2 are available/)).toBeInTheDocument()
    const file = csv()
    expect(file.name).toBe('qr-matelem.csv')
    expect(file.text.split('\n')[1]).toBe('10,1.1,1.5')
  })
})

describe('dispersion', () => {
  const DISP = { ok: true, target: 'Q1', param: EJ, x: [10, 15], dispersion: 'ng', transition: [0, 1], dispersion_values: [0.01, 0.001], reference: { 'Q1.EJ': 15, 'Q1.EC': 0.5 } }

  it('sends the dispersion parameter, the transition and the scan points; plots against EJ/EC on request', async () => {
    sweep.mockResolvedValue(DISP)
    mount({ sub: Q1, target: 'Q1' })
    pick('Kind of sweep', 'dispersion')
    fireEvent.change(screen.getByLabelText('Dispersion level i'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('Dispersion level j'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Dispersion scan points'), { target: { value: '60' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /plot against EJ\/EC/ }))
    pick('First axis parameter', 'Q1.EJ')
    await runSweep()
    expect(sent()).toMatchObject({ kind: 'dispersion', dispersion: 'ng', transition: [1, 2], point_count: 60 })
    const chart = charts.at(-1)
    expect(chart.xLabel).toBe('Q1 Josephson energy EJ / EC')
    expect(chart.series[0].x).toEqual([20, 30]) // EJ / EC with EC = 0.5
    expect(chart.series[0].label).toBe('ng dispersion of 0→1')
    expect(chart.logY).toBe(true)
    const file = csv()
    expect(file.name).toBe('qr-dispersion.csv')
    expect(file.text).toBe('Q1.EJ,dispersion_GHz\n10,0.01\n15,0.001\n')
  })

  it('the EJ/EC axis only applies to an EJ sweep', async () => {
    sweep.mockResolvedValue({ ...DISP, param: { id: 'Q1.EC', label: 'Q1 Charging energy EC', unit: 'GHz' } })
    mount({ sub: Q1, target: 'Q1' })
    pick('Kind of sweep', 'dispersion')
    fireEvent.click(screen.getByRole('checkbox', { name: /plot against EJ\/EC/ }))
    pick('First axis parameter', 'Q1.EC')
    await runSweep()
    expect(charts.at(-1).xLabel).toBe('Q1 Charging energy EC (GHz)')
  })
})

describe('transitions of the coupled system', () => {
  const TRANS = { ok: true, param: EJ, x: [10, 15], subsystems: ['Q1', 'R1'], photon_number: 2, transitions: [{ initial: [0, 0], final: [2, 0], y: [5, 6] }] }

  it('sends the initial and final states, photons and options; a blank initial state is the ground state', async () => {
    sweep.mockResolvedValue(TRANS)
    mount()
    pick('Kind of sweep', 'transitions')
    expect(screen.getByText('Initial (Q1, R1)')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Final state'), { target: { value: '2 0' } })
    fireEvent.change(screen.getByLabelText('Photon number'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'sidebands' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'positive energies' }))
    pick('Labeling scheme', 'BE')
    pick('First axis parameter', 'Q1.EJ')
    await runSweep()
    expect(sent()).toMatchObject({ kind: 'transitions', initial: null, final: [2, 0], photon_number: 2, sidebands: true, make_positive: true, labeling: 'BE', evals: 8 })
    const chart = charts.at(-1)
    expect(chart.yLabel).toBe('Transition energy / 2 (GHz)') // per photon
    expect(chart.series[0].label).toBe('Q1:0 R1:0 → Q1:2 R1:0')
    const file = csv()
    expect(file.name).toBe('qr-transitions.csv')
    expect(file.text.split('\n')[0]).toBe('Q1.EJ,Q1:0 R1:0 → Q1:2 R1:0')
  })
})
