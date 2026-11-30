import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import ScqWave from './ScqWave.jsx'
import { DESCRIBE, PAIR, WAVE_1D, WAVE_2D } from '../utils/scqTestData.js'

// Wavefunctions tab of the scqubits panel (components/ScqWave.jsx) - the parts ScqPanel.test.jsx does not reach.
//
// A wavefunction belongs to one subsystem (`sub`, from the backend's description of the sheet); `sub.wave` says what
// scqubits can draw: 'phi1d' (curves: transmon, tunable transmon, fluxonium), 'phi2d' (a map: flux qubit, 0-π) or
// 'circuit' (a custom circuit: a curve against one variable, or a map against two; the others are summed over).
// Request (api.schematic.scq.wavefunction(doc, target, options)): options = { which: the states typed ("0, 1, 2"; only
// the first one for a map), mode: |ψ|² / Re / Im / |ψ|, basis: 'phi' or 'charge' (the charge basis is offered for the
// transmons and circuits and has no grid), grid: { min, max, points } with blank -> null (the subsystem's default),
// variables: the chosen circuit variables (numbers) or null for a non-circuit }.
// The run button needs whole, non-negative state numbers. A 1-D result is drawn as curves offset to each state's
// energy on top of the potential (or ψ(n) in the charge basis); a 2-D one as the state's map beside the potential map.
// CSV: x, potential, psi_<n>... for curves; the map as rows of y against x. A result is marked stale once the sheet changes.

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

const Q1 = DESCRIBE.subsystems[0] // transmon, wave 'phi1d'
const FLUXONIUM = { ...Q1, id: 'F1', type: 'fluxonium', cls: 'Fluxonium' }
const CIRCUIT = { id: 'CIR1', kind: 'circuit', type: 'circuit', cls: 'Circuit', dim: 4, operators: [], wave: 'circuit', var_categories: { periodic: [1], extended: [3, 2] } }

let wavefunction
function mount(props = {}) {
  const onProblem = vi.fn()
  const onSelectPart = vi.fn()
  const view = render(<ScqWave doc={PAIR} target={props.sub?.id ?? 'Q1'} sub={Q1} ready onProblem={onProblem} onSelectPart={onSelectPart} {...props} />)
  return { ...view, onProblem, onSelectPart }
}
const run = async (name = /Plot wavefunction/) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })))
}
const sent = () => wavefunction.mock.calls.at(-1)[2]

beforeEach(() => {
  localStorage.clear()
  charts.length = 0
  downloads.length = 0
  wavefunction = vi.spyOn(api.schematic.scq, 'wavefunction').mockResolvedValue(WAVE_1D)
})
afterEach(() => vi.restoreAllMocks())

describe('what is asked of the backend', () => {
  it('sends the states, the amplitude, the basis and the default grid (blank fields are null)', async () => {
    mount()
    await run(/Plot wavefunctions/)
    expect(wavefunction).toHaveBeenCalledWith(PAIR, 'Q1', expect.any(Object))
    expect(sent()).toEqual({ which: [0, 1, 2], mode: 'abs-sqr', basis: 'phi', grid: { min: null, max: null, points: null }, variables: null })
  })

  it('sends a grid that was typed, and the amplitude chosen', async () => {
    mount()
    fireEvent.change(screen.getByLabelText('States to plot'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Grid minimum'), { target: { value: '-6.28' } })
    fireEvent.change(screen.getByLabelText('Grid maximum'), { target: { value: '6.28' } })
    fireEvent.change(screen.getByLabelText('Grid points'), { target: { value: '301' } })
    fireEvent.change(screen.getByLabelText('Amplitude shown'), { target: { value: 'real' } })
    expect(screen.getByRole('button', { name: /Plot wavefunction$/ })).toBeInTheDocument() // one state: singular
    await run()
    expect(sent()).toMatchObject({ which: [2], mode: 'real', grid: { min: -6.28, max: 6.28, points: 301 } })
  })

  it('the charge basis has no grid', async () => {
    wavefunction.mockResolvedValue({ ...WAVE_1D, basis: 'charge', potential: null })
    mount()
    expect(within(screen.getByLabelText('Amplitude shown')).getAllByRole('option').map((o) => o.textContent)).toEqual(['|ψ|²', 'Re ψ', 'Im ψ', '|ψ|'])
    fireEvent.change(screen.getByLabelText('Basis'), { target: { value: 'charge' } })
    expect(screen.queryByLabelText('Grid minimum')).toBeNull()
    expect(screen.queryByLabelText('Grid points')).toBeNull()
    await run()
    expect(sent().basis).toBe('charge')
    expect(screen.getByRole('img', { name: 'ψ(n) versus φ' })).toBeInTheDocument()
  })

  it('a plot keeps the labels of the basis it was computed in and is marked out of date when the basis changes', async () => {
    mount()
    await run(/Plot wavefunctions/)
    expect(screen.getByRole('img', { name: 'Energy (GHz); ψ drawn at its level versus φ' })).toBeInTheDocument()
    expect(screen.queryByText(/Plot again/)).toBeNull()
    fireEvent.change(screen.getByLabelText('Basis'), { target: { value: 'charge' } })
    expect(screen.getByRole('img', { name: 'Energy (GHz); ψ drawn at its level versus φ' })).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: /^ψ\(n\)/ })).toBeNull()
    expect(screen.getByTestId('scq-wave-result')).toHaveClass('stale')
    expect(screen.getByText('The basis changed since this result. Plot again.')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Basis'), { target: { value: 'phi' } })
    expect(screen.getByTestId('scq-wave-result')).not.toHaveClass('stale')
  })

  it('offers the basis only for the transmons and circuits', () => {
    mount({ sub: FLUXONIUM })
    expect(screen.queryByLabelText('Basis')).toBeNull()
    expect(screen.getByLabelText('Grid minimum')).toBeInTheDocument()
  })

  it.each([['-1'], ['1.5'], ['']])('state list "%s" cannot be plotted', (which) => {
    mount()
    fireEvent.change(screen.getByLabelText('States to plot'), { target: { value: which } })
    expect(screen.getByRole('button', { name: /Plot wavefunction/ })).toBeDisabled()
  })

  it('nothing runs before the sheet has been read', () => {
    mount({ ready: false })
    expect(screen.getByRole('button', { name: /Plot wavefunction/ })).toBeDisabled()
  })
})

describe('circuits', () => {
  it('offers the circuit variables in order with their kind; one variable is a curve', async () => {
    mount({ sub: CIRCUIT })
    const options = within(screen.getByLabelText('First variable')).getAllByRole('option').map((o) => o.textContent)
    expect(options).toEqual(['first variable', 'θ1 (periodic)', 'θ2 (extended)', 'θ3 (extended)'])
    expect(screen.getByText('The other variables are summed over (the marginal distribution).')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('First variable'), { target: { value: '2' } })
    await run(/Plot wavefunctions/)
    expect(sent()).toMatchObject({ which: [0, 1, 2], variables: [2] })
  })

  it('no variable chosen sends an empty list (the backend picks)', async () => {
    mount({ sub: CIRCUIT })
    await run()
    expect(sent().variables).toEqual([])
  })

  it('two variables make a map of the first state only', async () => {
    wavefunction.mockResolvedValue(WAVE_2D)
    mount({ sub: CIRCUIT })
    fireEvent.change(screen.getByLabelText('First variable'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('Second variable'), { target: { value: '3' } })
    expect(screen.getByText('State')).toBeInTheDocument() // the field asks for one state
    await run(/Plot wavefunction$/)
    expect(sent()).toMatchObject({ which: [0], variables: [1, 3] })
    expect(screen.getByRole('img', { name: '|ψ|² over φ1 and φ2' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'V (GHz) over φ1 and φ2' })).toBeInTheDocument()
    expect(screen.getByText('Potential energy')).toBeInTheDocument()
  })
})

describe('results', () => {
  it('draws each state at its energy over the potential', async () => {
    mount()
    await run(/Plot wavefunctions/)
    const { series, yLabel, xLabel } = charts.at(-1)
    expect(xLabel).toBe('φ')
    expect(yLabel).toBe('Energy (GHz); ψ drawn at its level')
    expect(series.map((s) => s.label)).toEqual(['potential', 'ψ0 (E = -12 GHz)', 'ψ1 (E = -6.4 GHz)'])
    expect(series[1].y).toEqual(WAVE_1D.states[0].offset) // drawn at its level, not the raw ψ
  })

  it('a result without a potential has only the states', async () => {
    wavefunction.mockResolvedValue({ ...WAVE_1D, potential: null })
    mount()
    await run(/Plot wavefunctions/)
    expect(charts.at(-1).series.map((s) => s.id)).toEqual(['psi0', 'psi1'])
  })

  it('a map of a signed amplitude is labeled ψ, not |ψ|²', async () => {
    wavefunction.mockResolvedValue({ ...WAVE_2D, mode: 'real', potential: null })
    mount({ sub: { ...Q1, wave: 'phi2d' } })
    fireEvent.change(screen.getByLabelText('Amplitude shown'), { target: { value: 'real' } })
    await run()
    expect(screen.getByRole('img', { name: 'ψ over φ1 and φ2' })).toBeInTheDocument()
    expect(screen.queryByText('Potential energy')).toBeNull()
  })

  it('exports the curves as CSV: x, the potential and one column per state', async () => {
    mount()
    await run(/Plot wavefunctions/)
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }))
    expect(downloads[0].name).toBe('qr-Q1-wavefunctions.csv')
    expect(downloads[0].text.split('\n').slice(0, 2)).toEqual(['x,potential,psi_0,psi_1', '-3,-15,0.1,0.2'])
  })

  it('exports a map as rows of y against x', async () => {
    wavefunction.mockResolvedValue(WAVE_2D)
    mount({ sub: { ...Q1, wave: 'phi2d' } })
    await run()
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }))
    expect(downloads[0].name).toBe('qr-Q1-wavefunction-0.csv')
    expect(downloads[0].text).toBe('y \\ x,0,1,2\n0,0.1,0.5,0.2\n1,0.3,0.9,0.4\n')
  })

  it('a refused request is shown with the part, which can be selected', async () => {
    wavefunction.mockResolvedValue({ ok: false, error: 'Q1: ncut too small', component: 'Q1' })
    const { onProblem, onSelectPart } = mount()
    await run(/Plot wavefunctions/)
    expect(screen.getByRole('alert')).toHaveTextContent('Q1: ncut too small')
    expect(onProblem).toHaveBeenLastCalledWith('Q1')
    fireEvent.click(screen.getByRole('button', { name: 'Show Q1' }))
    expect(onSelectPart).toHaveBeenCalledWith('Q1')
    expect(screen.queryByTestId('scq-wave-result')).toBeNull()
  })

  it('a result is marked stale once the sheet changes', async () => {
    const { rerender } = mount()
    await run(/Plot wavefunctions/)
    expect(screen.getByTestId('scq-wave-result')).not.toHaveClass('stale')
    rerender(<ScqWave doc={{ ...PAIR, name: 'changed' }} target="Q1" sub={Q1} ready onProblem={() => {}} onSelectPart={() => {}} />)
    expect(screen.getByTestId('scq-wave-result')).toHaveClass('stale')
    expect(screen.getByText('The schematic changed since this result. Plot again.')).toBeInTheDocument()
  })
})
