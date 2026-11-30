import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ScqPanel from './ScqPanel.jsx'
import {
  ABOUT,
  CATALOG,
  COHERENCE,
  DESCRIBE,
  HAMILTONIAN_BLOCK,
  HAMILTONIAN_CIRCUIT,
  MATRIX_Q1,
  PAIR,
  SPECTRUM_Q1,
  SPECTRUM_SYSTEM,
  SWEEP_MAP,
  SWEEP_SPECTRUM,
  WAVE_1D,
  WAVE_2D,
} from '../utils/scqTestData.js'
import { holdUntilStopped } from '../test-utils/holdUntilStopped.js'

// The analysis panel of the scqubits engine: what the sheet contains fills its lists, every analysis runs on demand with the
// button of its tab, is marked stale when the sheet changes, and says what went wrong. The backend is mocked; the numbers are
// tested against scqubits in the backend suite.

let routes
let calls
function respond(path, body) {
  const key = Object.keys(routes).find((k) => path.startsWith(k))
  const r = key ? routes[key] : { status: 404, body: { detail: 'no route' } }
  const out = typeof r === 'function' ? r(body) : r
  return new Response(JSON.stringify(out.status ? out.body : out), { status: out.status ?? 200, headers: { 'Content-Type': 'application/json' } })
}
const last = (name) => [...calls].reverse().find((c) => c.path.endsWith(`/scq/${name}`))

function mount(props = {}) {
  const onProblem = vi.fn()
  const onSelectPart = vi.fn()
  const doc = props.doc ?? PAIR
  const view = render(<ScqPanel doc={doc} info={{ status: 'ok', res: DESCRIBE, doc }} catalog={CATALOG} onProblem={onProblem} onSelectPart={onSelectPart} {...props} />)
  return { ...view, onProblem, onSelectPart, doc }
}
const tab = (name) => fireEvent.click(screen.getByRole('tab', { name }))
const target = (value) => fireEvent.change(screen.getByLabelText('Subsystem to analyze'), { target: { value } })


describe('ScqPanel', () => {
  beforeEach(() => {
    localStorage.clear()
    calls = []
    routes = {
      '/schematic/scq/spectrum': (b) => (b.target === 'Q1' ? SPECTRUM_Q1 : SPECTRUM_SYSTEM),
      '/schematic/scq/matrix': MATRIX_Q1,
      '/schematic/scq/wavefunction': WAVE_1D,
      '/schematic/scq/sweep': SWEEP_SPECTRUM,
      '/schematic/scq/coherence': (b) => (b.options.list ? { ok: true, target: 'Q1', channels: ['t1_capacitive', 'tphi_1_over_f_cc'] } : COHERENCE),
      '/schematic/scq/hamiltonian': (b) => (b.target === 'Q1' ? HAMILTONIAN_BLOCK : { ok: true, kind: 'system', formula: 'H = ΣH', subsystems: [{ ...HAMILTONIAN_BLOCK }], interactions: [{ id: 'g1', between: ['Q1', 'R1'], mode: 'product', text: '0.1 n a' }] }),
      '/schematic/scq/about': ABOUT,
      '/schematic/scq/convert': { ok: true, GHz: 5, MHz: 5000, kHz: 5e6, Hz: 5e9, K: 0.24, eV: 2e-5, period_ns: 0.2, omega_rad_per_ns: 31.4 },
    }
    globalThis.fetch = vi.fn(async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null
      const path = String(url).replace(/^.*\/api/, '')
      calls.push({ path, body })
      return respond(path, body)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('says what to place while the sheet is empty and keeps the analyses disabled', () => {
    const doc = { ...PAIR, components: [], wires: [] }
    render(<ScqPanel doc={doc} info={{ status: 'empty' }} catalog={CATALOG} onProblem={() => {}} onSelectPart={() => {}} />)
    expect(screen.getByText(/Place a Transmon/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Compute spectrum/ })).toBeDisabled()
  })

  it('lists the whole system and each subsystem, with the size of the Hilbert space', () => {
    mount()
    const options = within(screen.getByLabelText('Subsystem to analyze')).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['Whole system (Q1 + R1)', 'Q1 (Transmon, 4 levels)', 'R1 (Oscillator, 5 levels)'])
    expect(screen.getByTestId('scq-dim')).toHaveTextContent('Hilbert space dimension 20')
  })

  it('shows the problem the sheet has, naming the part, and lets you jump to it', () => {
    const onSelectPart = vi.fn()
    render(<ScqPanel doc={PAIR} info={{ status: 'error', error: 'g1: terminal 2 is not wired', component: 'g1' }} catalog={CATALOG} onProblem={() => {}} onSelectPart={onSelectPart} />)
    expect(screen.getByRole('alert')).toHaveTextContent('terminal 2 is not wired')
    fireEvent.click(screen.getByRole('button', { name: 'Show g1' }))
    expect(onSelectPart).toHaveBeenCalledWith('g1')
    expect(screen.getByRole('button', { name: /Compute spectrum/ })).toBeDisabled()
  })

  it('warns about a coupling that is not complete, naming it, without blocking the analyses', () => {
    const onSelectPart = vi.fn()
    const info = { ...DESCRIBE, warnings: [{ component: 'g1', message: 'g1: choose the operator on Q1' }] }
    render(<ScqPanel doc={PAIR} info={{ status: 'ok', res: info, doc: PAIR }} catalog={CATALOG} onProblem={() => {}} onSelectPart={onSelectPart} />)
    expect(screen.getByTestId('scq-warnings')).toHaveTextContent('g1: choose the operator on Q1')
    expect(screen.getByRole('button', { name: /Compute spectrum/ })).toBeEnabled()
    fireEvent.click(within(screen.getByTestId('scq-warnings')).getByRole('button', { name: 'Show g1' }))
    expect(onSelectPart).toHaveBeenCalledWith('g1')
  })

  describe('Spectrum', () => {
    it('labels the dressed states of the whole system with their bare states and shows the dispersive coefficients', async () => {
      mount()
      fireEvent.change(screen.getByLabelText('Number of levels'), { target: { value: '4' } })
      fireEvent.change(screen.getByLabelText('Labeling scheme'), { target: { value: 'LX' } })
      fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ }))
      await screen.findByTestId('scq-levels')
      expect(last('spectrum').body).toMatchObject({ target: '__system__', options: { evals: 4, labeling: 'LX' } })
      const rows = within(screen.getByTestId('scq-levels')).getAllByRole('row')
      expect(rows).toHaveLength(5)
      expect(rows[2]).toHaveTextContent('Q1:1 R1:0')
      expect(rows[2]).toHaveTextContent('91.2% Q1:1 R1:0 · 8.8% Q1:0 R1:1')
      expect(screen.getByTestId('scq-system-dim')).toHaveTextContent('Q1 ⊗ R1 · dimension 20')
      expect(screen.getByTestId('scq-acstark')).toHaveTextContent('Q1 – R1')
      expect(screen.getByTestId('scq-acstark')).toHaveTextContent('-0.03233')
      expect(screen.getByTestId('scq-kerr')).toHaveTextContent('Q1 (self)')
      expect(screen.getByTestId('scq-lamb')).toHaveTextContent('R1')
      fireEvent.click(screen.getByText(/Energy by bare label/))
      expect(screen.getByTestId('scq-by-bare')).toHaveTextContent('Q1:0 R1:0')
    })

    it('shows the levels, transitions, E01 and anharmonicity of one subsystem', async () => {
      mount()
      target('Q1')
      expect(screen.queryByLabelText('Labeling scheme')).toBeNull() // only the coupled system is labeled
      fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ }))
      await screen.findByTestId('scq-e01')
      expect(last('spectrum').body.target).toBe('Q1')
      expect(screen.getByTestId('scq-e01')).toHaveTextContent('E01 = 5.6826 GHz')
      expect(screen.getByTestId('scq-anharm')).toHaveTextContent('-0.3448')
      expect(within(screen.getByTestId('scq-levels')).getAllByRole('row')[2]).toHaveTextContent('50.0% n = 1 · 49.0% n = -1')
      const transitions = within(screen.getByTestId('scq-transitions')).getAllByRole('row')
      expect(transitions[1]).toHaveTextContent('5.6826')
    })

    it('marks the result as out of date once the sheet changes, and reports an error with its part', async () => {
      const { rerender, onSelectPart, onProblem } = mount()
      fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ }))
      await screen.findByTestId('scq-levels')
      const edited = { ...PAIR, name: 'other' }
      rerender(<ScqPanel doc={edited} info={{ status: 'ok', res: DESCRIBE, doc: edited }} catalog={CATALOG} onProblem={onProblem} onSelectPart={onSelectPart} />)
      expect(screen.getByText(/changed since this result/)).toBeInTheDocument()

      routes['/schematic/scq/spectrum'] = { ok: false, error: 'g1: Q1 has no operator foo', component: 'g1' }
      fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ }))
      await screen.findByRole('alert')
      expect(screen.getByRole('alert')).toHaveTextContent('has no operator foo')
      expect(onProblem).toHaveBeenLastCalledWith('g1')
      fireEvent.click(screen.getByRole('button', { name: 'Show g1' }))
      expect(onSelectPart).toHaveBeenCalledWith('g1')
    })

    it('reports a failed request', async () => {
      routes['/schematic/scq/spectrum'] = { status: 500, body: { detail: 'server down' } }
      mount()
      fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/server down|500/)
    })
  })

  describe('Matrix elements', () => {
    it('offers the operators of the subsystem and shows the matrix with its eigenvalues', async () => {
      mount()
      tab('Matrix elements')
      const choices = within(screen.getByLabelText('Operator')).getAllByRole('option').map((o) => o.value)
      expect(choices).toEqual(['Q1:n_operator', 'Q1:cos_phi_operator', 'R1:a_plus_adag']) // the whole system: any subsystem's operator in the dressed basis
      target('Q1')
      expect(within(screen.getByLabelText('Operator')).getAllByRole('option').map((o) => o.value)).toEqual(['n_operator', 'cos_phi_operator'])
      fireEvent.click(screen.getByRole('button', { name: /Matrix elements/ }))
      await screen.findByTestId('scq-matrix')
      expect(last('matrix').body).toMatchObject({ target: 'Q1', options: { operator: 'n_operator', evals: 6 } })
      const rows = within(screen.getByTestId('scq-matrix')).getAllByRole('row')
      expect(rows[2]).toHaveTextContent('1.088')
      fireEvent.mouseEnter(within(rows[2]).getAllByRole('cell')[2])
      expect(screen.getByText(/⟨1\|n_operator\|2⟩ = 1.49/)).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('Part of the matrix element'), { target: { value: 'im' } })
      expect(within(screen.getByTestId('scq-matrix')).getAllByRole('row')[2]).not.toHaveTextContent('1.088')
    })
  })

  describe('Wavefunctions', () => {
    it('explains what scqubits cannot draw for a resonator', () => {
      mount()
      tab('Wavefunctions')
      target('R1')
      expect(screen.getByText(/scqubits has no wavefunction for Oscillator/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Plot wavefunction/ })).toBeNull()
    })

    it('asks for one subsystem when the whole system is chosen', () => {
      mount()
      tab('Wavefunctions')
      expect(screen.getByText(/belong to one subsystem/)).toBeInTheDocument()
    })

    it('plots curves with the potential at the level of each state', async () => {
      mount()
      tab('Wavefunctions')
      target('Q1')
      fireEvent.change(screen.getByLabelText('States to plot'), { target: { value: '0, 1' } })
      fireEvent.click(screen.getByRole('button', { name: /Plot wavefunctions/ }))
      await screen.findByTestId('scq-wave-result')
      expect(last('wavefunction').body).toMatchObject({ target: 'Q1', options: { which: [0, 1], mode: 'abs-sqr', basis: 'phi' } })
      expect(screen.getByRole('img', { name: /Energy \(GHz\); ψ drawn at its level versus φ/ })).toBeInTheDocument()
    })

    it('draws a two-dimensional state as a map with the potential beside it', async () => {
      routes['/schematic/scq/wavefunction'] = WAVE_2D
      const doc = PAIR
      const info = { ...DESCRIBE, subsystems: [{ ...DESCRIBE.subsystems[0], wave: 'phi2d', cls: 'FluxQubit' }, DESCRIBE.subsystems[1]] }
      render(<ScqPanel doc={doc} info={{ status: 'ok', res: info, doc }} catalog={CATALOG} onProblem={() => {}} onSelectPart={() => {}} />)
      tab('Wavefunctions')
      target('Q1')
      fireEvent.click(screen.getByRole('button', { name: /Plot wavefunction/ }))
      await screen.findByTestId('scq-wave-result')
      expect(screen.getAllByRole('img', { name: /over φ1 and φ2/ })).toHaveLength(2)
      expect(screen.getByText(/State 0, E = -1 GHz/)).toBeInTheDocument()
    })

    it('does not ask for states that are not whole numbers', () => {
      mount()
      tab('Wavefunctions')
      target('Q1')
      fireEvent.change(screen.getByLabelText('States to plot'), { target: { value: '0, x' } })
      expect(screen.getByRole('button', { name: /Plot wavefunction/ })).toBeDisabled()
    })
  })

  describe('Sweeps', () => {
    const pick = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

    it('fills in a range from the parameter, sweeps the coupled system and shows the levels, the avoided crossings and the dispersive shifts', async () => {
      mount()
      tab('Sweeps')
      pick('First axis parameter', 'Q1.EJ')
      expect(screen.getByLabelText('First axis start')).toHaveValue('7.5')
      expect(screen.getByLabelText('First axis stop')).toHaveValue('22.5')
      fireEvent.click(screen.getByRole('button', { name: /Run sweep/ }))
      await screen.findByTestId('scq-sweep-result')
      expect(last('sweep').body).toMatchObject({ target: '__system__', options: { kind: 'spectrum', evals: 8, params: [{ id: 'Q1.EJ', start: 7.5, stop: 22.5, points: 41 }] } })
      expect(screen.getAllByRole('img', { name: /Energy \(GHz\) versus/ })).toHaveLength(1)
      expect(screen.getByTestId('scq-avoided')).toHaveTextContent('0 – 1')
      expect(screen.getByTestId('scq-avoided')).toHaveTextContent('3.5')
      expect(screen.getByText(/Dispersive coefficients against the parameter/)).toBeInTheDocument()
    })

    it('asks for the parameter and a valid range before sending anything', () => {
      mount()
      tab('Sweeps')
      expect(screen.getByRole('button', { name: /Run sweep/ })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: /Run sweep/ }))
      expect(screen.getByRole('alert')).toHaveTextContent(/choose the parameter/)
      expect(last('sweep')).toBeUndefined()
      pick('First axis parameter', 'Q1.EJ')
      fireEvent.change(screen.getByLabelText('First axis points'), { target: { value: '1' } })
      fireEvent.click(screen.getByRole('button', { name: /Run sweep/ }))
      expect(screen.getByRole('alert')).toHaveTextContent(/at least 2 points/)
    })

    it('offers the sweeps that fit the target: transitions for a system, matrix elements and dispersion for a qubit', () => {
      mount()
      tab('Sweeps')
      const kinds = () => within(screen.getByLabelText('Kind of sweep')).getAllByRole('option').map((o) => o.value)
      expect(kinds()).toEqual(['spectrum', 'transitions', 'map'])
      target('Q1')
      expect(kinds()).toEqual(['spectrum', 'map', 'matelem', 'dispersion'])
      target('R1')
      expect(kinds()).toEqual(['spectrum', 'map', 'matelem'])
    })

    it('sweeps two parameters into a map', async () => {
      routes['/schematic/scq/sweep'] = SWEEP_MAP
      mount()
      tab('Sweeps')
      target('Q1')
      pick('Kind of sweep', 'map')
      pick('First axis parameter', 'Q1.EJ')
      pick('Second axis parameter', 'Q1.EC')
      fireEvent.click(screen.getByRole('button', { name: /Run sweep/ }))
      await screen.findByTestId('scq-sweep-result')
      const body = last('sweep').body
      expect(body.options.kind).toBe('map')
      expect(body.options.params.map((p) => p.id)).toEqual(['Q1.EJ', 'Q1.EC'])
      expect(body.options.quantity).toEqual({ type: 'transition', i: 0, j: 1 })
      expect(screen.getByRole('img', { name: /over Q1 Josephson energy EJ \(GHz\) and Q1 Charging energy EC \(GHz\)/ })).toBeInTheDocument()
    })

    it('draws the dispersion of a transition on a log axis and the transitions of a system from a chosen state', async () => {
      mount()
      tab('Sweeps')
      target('Q1')
      routes['/schematic/scq/sweep'] = { ok: true, target: 'Q1', param: { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: 'GHz' }, x: [10, 15], dispersion: 'ng', transition: [0, 1], dispersion_values: [0.01, 0.001], reference: { 'Q1.EJ': 15, 'Q1.EC': 0.3 } }
      pick('Kind of sweep', 'dispersion')
      pick('First axis parameter', 'Q1.EJ')
      fireEvent.click(screen.getByRole('button', { name: /Run sweep/ }))
      await screen.findByTestId('scq-sweep-result')
      expect(last('sweep').body.options).toMatchObject({ kind: 'dispersion', dispersion: 'ng', transition: [0, 1], point_count: 40 })
      expect(screen.getByRole('img', { name: /Bandwidth over ng \(GHz\) versus/ })).toBeInTheDocument()

      target('__system__')
      routes['/schematic/scq/sweep'] = { ok: true, param: { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: 'GHz' }, x: [10, 15], subsystems: ['Q1', 'R1'], photon_number: 1, transitions: [{ initial: [0, 0], final: [1, 0], y: [5, 6] }] }
      pick('Kind of sweep', 'transitions')
      fireEvent.change(screen.getByLabelText('Initial state'), { target: { value: '0, 0' } })
      fireEvent.click(screen.getByRole('button', { name: /Run sweep/ }))
      await waitFor(() => expect(last('sweep').body.options.kind).toBe('transitions'))
      expect(last('sweep').body.options).toMatchObject({ initial: [0, 0], final: null, photon_number: 1, sidebands: false })
      expect(await screen.findByRole('img', { name: /Transition energy \(GHz\) versus/ })).toBeInTheDocument()
    })
  })

  describe('Coherence', () => {
    it('runs the ticked channels with their parameters and shows T1, Tφ and T2', async () => {
      mount()
      tab('Coherence')
      expect(screen.getByText(/choose it in “Analyze”/)).toBeInTheDocument()
      target('Q1')
      fireEvent.click(screen.getByRole('checkbox', { name: /T1, dielectric loss/ }))
      fireEvent.click(screen.getByRole('checkbox', { name: /Tφ, 1\/f critical-current noise/ }))
      fireEvent.change(screen.getByLabelText('t1_capacitive T'), { target: { value: '0.02' } })
      fireEvent.change(screen.getByLabelText('Upper level'), { target: { value: '2' } })
      fireEvent.click(screen.getByRole('button', { name: 'Compute coherence' }))
      await screen.findByTestId('scq-coherence')
      expect(last('coherence').body).toMatchObject({
        target: 'Q1',
        options: { levels: [0, 2], total: true, channels: [{ name: 'tphi_1_over_f_cc', params: {} }, { name: 't1_capacitive', params: { T: '0.02' } }] },
      })
      expect(screen.getByTestId('scq-t1eff')).toHaveTextContent('T1 effective 29.11 µs')
      expect(screen.getByTestId('scq-t2eff')).toHaveTextContent('56.39 µs')
      expect(screen.getByTestId('scq-tphieff')).toHaveTextContent('1.803 ms')
      expect(within(screen.getByTestId('scq-channel-table')).getAllByRole('row')).toHaveLength(3)
    })

    it('needs a ticked channel, and sweeps the coherence against a parameter', async () => {
      mount()
      tab('Coherence')
      target('Q1')
      expect(screen.getByRole('button', { name: 'Compute coherence' })).toBeDisabled()
      fireEvent.click(screen.getByRole('checkbox', { name: /T1, dielectric loss/ }))
      fireEvent.change(screen.getByLabelText('Coherence sweep parameter'), { target: { value: 'Q1.EJ' } })
      routes['/schematic/scq/coherence'] = { ok: true, target: 'Q1', levels: [0, 1], unit: 'ns', param: { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: 'GHz' }, x: [10, 15], series: [{ channel: 't1_capacitive', kind: 't1', y: [3e4, 2e4] }], t1_effective: [3e4, 2e4], tphi_effective: [null, null], t2_effective: [6e4, 4e4] }
      fireEvent.click(screen.getByRole('button', { name: 'Coherence vs parameter' }))
      await screen.findByTestId('scq-coherence-sweep')
      expect(last('coherence').body.options.params).toEqual([{ id: 'Q1.EJ', start: 7.5, stop: 22.5, points: 41 }])
      expect(screen.getByRole('img', { name: /Time \(ns\) versus/ })).toBeInTheDocument()
    })

    it('lists the channels of a circuit that the circuit really has', async () => {
      const info = { ...DESCRIBE, composite: false, subsystems: [{ id: 'CIR1', kind: 'circuit', type: 'circuit', cls: 'Circuit', dim: 4, parts: ['J1'], operators: [], wave: 'circuit', channels: ['t1_capacitive'], dispersion: [] }], parameters: [] }
      render(<ScqPanel doc={PAIR} info={{ status: 'ok', res: info, doc: PAIR }} catalog={CATALOG} onProblem={() => {}} onSelectPart={() => {}} />)
      tab('Coherence')
      routes['/schematic/scq/coherence'] = { ok: true, target: 'CIR1', channels: ['t1_capacitive', 't1_capacitive0', 't1_capacitive1'] }
      fireEvent.click(screen.getByRole('button', { name: /Find channels of this circuit/ }))
      await screen.findByRole('checkbox', { name: /t1_capacitive1/ })
      expect(last('coherence').body.options).toEqual({ list: true })
      expect(screen.getAllByRole('checkbox')).toHaveLength(4) // the three channels and "count both directions"
    })
  })

  describe('Hamiltonian', () => {
    it('shows the formula of a block and the interaction terms of the whole system', async () => {
      mount()
      tab('Hamiltonian')
      fireEvent.click(screen.getByRole('button', { name: /Show Hamiltonian/ }))
      await screen.findByTestId('scq-hamiltonian')
      expect(screen.getByTestId('scq-interactions')).toHaveTextContent('g1: Q1 ↔ R1')
      target('Q1')
      fireEvent.click(screen.getByRole('button', { name: /Show Hamiltonian/ }))
      await waitFor(() => expect(screen.getByTestId('scq-formula')).toHaveTextContent('H = 4 EC (n - ng)² - EJ cos φ'))
    })

    it('shows a circuit\'s Hamiltonian, transformation, fluxes and cutoffs', async () => {
      routes['/schematic/scq/hamiltonian'] = HAMILTONIAN_CIRCUIT
      mount()
      tab('Hamiltonian')
      target('Q1')
      fireEvent.click(screen.getByRole('button', { name: /Show Hamiltonian/ }))
      await screen.findByTestId('scq-hamiltonian')
      expect(screen.getByTestId('scq-expr-hamiltonian')).toHaveTextContent('-EJ_J1*cos(θ1) + 4*EC_C1*n1**2')
      expect(screen.getByTestId('scq-transformation')).toHaveTextContent('θ1 = φ1')
      expect(screen.getByText(/Φ1 threads the loop J1 – L1 and is placed on L1/)).toBeInTheDocument()
      expect(screen.getByText('cutoff_n_1 = 30')).toBeInTheDocument()
      expect(screen.getByText(/Branch description handed to scqubits/)).toBeInTheDocument()
    })
  })

  describe('Units & about', () => {
    it('reports the versions and settings and converts frequencies and circuit energies with the backend', async () => {
      mount()
      tab('Units & about')
      expect(await screen.findByTestId('scq-about')).toHaveTextContent('scqubits 4.3.1 · qutip 5.3.1')
      expect(screen.getByTestId('scq-settings')).toHaveTextContent('scqubits.settings.NUM_CPUS')
      fireEvent.click(screen.getAllByRole('button', { name: 'Convert' })[0])
      await screen.findByTestId('scq-freq-out')
      expect(last('convert').body).toEqual({ kind: 'frequency', value: 5, unit: 'GHz' })
      expect(screen.getByTestId('scq-freq-out')).toHaveTextContent('5 GHz = 5000 MHz')
      routes['/schematic/scq/convert'] = { ok: true, EC_GHz: 0.2421, from: 'C in fF' }
      fireEvent.click(screen.getAllByRole('button', { name: 'Convert' })[1])
      await screen.findByTestId('scq-phys-out')
      expect(last('convert').body).toEqual({ kind: 'capacitance', value: 80, unit: 'GHz' })
      expect(screen.getByTestId('scq-phys-out')).toHaveTextContent('EC = 0.2421 GHz')
    })

    it('shows a conversion that the backend refuses', async () => {
      routes['/schematic/scq/convert'] = { ok: false, error: 'The value must be a positive number' }
      mount()
      tab('Units & about')
      fireEvent.click(screen.getAllByRole('button', { name: 'Convert' })[0])
      expect(await screen.findByRole('alert')).toHaveTextContent('positive number')
    })
  })

  it('remembers the fields of a tab when the panel is opened again', () => {
    const first = mount()
    fireEvent.change(screen.getByLabelText('Number of levels'), { target: { value: '12' } })
    first.unmount()
    mount()
    expect(screen.getByLabelText('Number of levels')).toHaveValue('12')
  })

  it('while an analysis runs the bar has Stop: it stops it, and the bar is clear again', async () => {
    mount()
    const stops = holdUntilStopped('/schematic/scq/spectrum', '/schematic/scq/stop')
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ }))
    expect(await screen.findByText('Running…')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Stop/ }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull())
    expect(stops).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
