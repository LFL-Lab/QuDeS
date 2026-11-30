import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import ScqSpectrum from './ScqSpectrum.jsx'
import ScqMatrix from './ScqMatrix.jsx'
import ScqHamiltonian from './ScqHamiltonian.jsx'
import ScqTools from './ScqTools.jsx'
import ScqCouplingEditor from './ScqCouplingEditor.jsx'
import { ErrorBanner, RunButton } from './ScqControls.jsx'
import { ABOUT, DESCRIBE, HAMILTONIAN_BLOCK, HAMILTONIAN_CIRCUIT, MATRIX_Q1, PAIR, SPECTRUM_Q1, SPECTRUM_SYSTEM } from '../utils/scqTestData.js'

// The smaller tabs of the scqubits analysis panel and the coupling editor - the details ScqPanel.test.jsx does not check.
//
// - Spectrum (ScqSpectrum.jsx): eigenvalues of one subsystem (E01, anharmonicity, transition table, main basis states)
//   or of the coupled system (dressed states labeled by bare states, energy by bare label, Lamb / ac-Stark / Kerr);
//   CSV of the levels (with the bare labels for a system) and of the transition table.
// - Matrix elements (ScqMatrix.jsx): <i|A|j> of an operator between eigenstates; |.|, real or imaginary part; each cell
//   shaded by its size; hover shows the complex value; CSV named <doc>-<target>-<operator>.csv.
// - Hamiltonian (ScqHamiltonian.jsx): a block's formula and parameters, a circuit's expressions (with LaTeX), variables,
//   fluxes, charges, cutoffs and hierarchy, and the coupled system's subsystems and interaction terms.
// - Units & about (ScqTools.jsx): scqubits' versions / settings / limits, and conversions done by the backend.
// - Coupling editor (ScqCouplingEditor.jsx): the operators of a coupling, chosen from the two subsystems it joins.
// - ScqControls.jsx: the run button (a spinner and disabled while running) and the error banner.

const downloads = []
vi.mock('../utils/scqAnalysis.js', async (importActual) => ({
  ...(await importActual()),
  download: (name, text) => downloads.push({ name, text }),
}))

const [Q1] = DESCRIBE.subsystems
const shared = { doc: PAIR, info: DESCRIBE, ready: true, onProblem: () => {}, onSelectPart: () => {} }
const click = async (name) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })))
}

beforeEach(() => {
  localStorage.clear()
  downloads.length = 0
})
afterEach(() => vi.restoreAllMocks())

describe('Spectrum', () => {
  it('a subsystem: the transition table shows only upward transitions, and both tables export as CSV', async () => {
    vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue(SPECTRUM_Q1)
    render(<ScqSpectrum {...shared} target="Q1" sub={Q1} />)
    expect(screen.getByText(/Eigenvalues of Q1 alone/)).toBeInTheDocument()
    await click(/Compute spectrum/)
    expect(screen.getByText('4 levels · ground -12.077 GHz')).toBeInTheDocument()
    const row1 = within(screen.getByTestId('scq-transitions')).getAllByRole('row')[2]
    expect(within(row1).getAllByRole('cell').map((c) => c.textContent)).toEqual(['', '', '5.3378', '10.29']) // from level 1: only to 2 and 3
    const [levelsCsv, transitionsCsv] = screen.getAllByRole('button', { name: 'CSV' })
    fireEvent.click(levelsCsv)
    expect(downloads[0]).toEqual({ name: 'qr-Q1-spectrum.csv', text: 'index,energy_GHz,relative_GHz\n0,-12.077,0\n1,-6.394,5.6826\n2,-1.0566,11.0204\n3,3.896,15.973\n' })
    fireEvent.click(transitionsCsv)
    expect(downloads[1].name).toBe('qr-Q1-transitions.csv')
    expect(downloads[1].text.split('\n')[0]).toBe(',to 0,to 1,to 2,to 3')
    expect(downloads[1].text.split('\n')[1]).toBe('from 0,0,5.6826,11.0204,15.973')
  })

  it('a subsystem with no E01 or anharmonicity (one level) leaves them out', async () => {
    vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue({ ...SPECTRUM_Q1, e01: null, anharmonicity: null })
    render(<ScqSpectrum {...shared} target="Q1" sub={Q1} />)
    await click(/Compute spectrum/)
    expect(screen.queryByTestId('scq-e01')).toBeNull()
    expect(screen.queryByTestId('scq-anharm')).toBeNull()
  })

  it('the system: the levels CSV has the bare label per subsystem; Kerr and ac-Stark tables need data', async () => {
    const res = { ...SPECTRUM_SYSTEM, by_bare: [], dispersive: { ...SPECTRUM_SYSTEM.dispersive, ac_stark: [], kerr: [] } }
    const spectrum = vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue(res)
    render(<ScqSpectrum {...shared} target="__system__" sub={null} />)
    expect(within(screen.getByLabelText('Labeling scheme')).getAllByRole('option').map((o) => o.textContent)).toEqual(['DE: by dressed energy', 'LX: lexical order', 'BE: by bare energy'])
    await click(/Compute spectrum/)
    expect(spectrum).toHaveBeenCalledWith(PAIR, '__system__', { evals: 8, labeling: 'DE' })
    expect(screen.queryByTestId('scq-acstark')).toBeNull()
    expect(screen.queryByTestId('scq-kerr')).toBeNull()
    expect(screen.queryByText(/Energy by bare label/)).toBeNull()
    expect(screen.getByTestId('scq-dispersive')).toHaveTextContent('Subsystems: Q1, R1.')
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }))
    expect(downloads[0].name).toBe('qr-spectrum.csv')
    expect(downloads[0].text.split('\n').slice(0, 2)).toEqual(['index,energy_GHz,relative_GHz,Q1,R1', '0,-12.078,0,0,0'])
  })

  it('the Kerr table: a pair uses levels 1,1, a qubit itself 1,2, an oscillator its single value', async () => {
    vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue({
      ...SPECTRUM_SYSTEM,
      dispersive: {
        ...SPECTRUM_SYSTEM.dispersive,
        kerr: [
          { a: 'Q1', b: 'Q1', osc: false, values: [[0, 0, 0], [0, -0.31, -0.689], [0, -0.689, null]] },
          { a: 'Q1', b: 'R1', osc: false, values: [[0, 0], [0, -0.0123]] },
          { a: 'R1', b: 'R1', osc: true, values: [-0.000978, 1] },
        ],
      },
    })
    render(<ScqSpectrum {...shared} target="__system__" sub={null} />)
    await click(/Compute spectrum/)
    const rows = within(screen.getByTestId('scq-kerr')).getAllByRole('row').slice(1)
    expect(rows.map((r) => r.textContent)).toEqual(['Q1 (self)-0.689', 'Q1 – R1-0.0123', 'R1 (self)-9.780e-4'])
  })
})

describe('Matrix elements', () => {
  it('the whole system uses the dressed basis; hovering a cell gives the complex value with its sign', async () => {
    vi.spyOn(api.schematic.scq, 'matrix').mockResolvedValue({ ...MATRIX_Q1, target: '__system__', operator: 'Q1:n_operator', matrix: { re: MATRIX_Q1.matrix.re, im: [[0, -0.5, 0], [0.5, 0, 0], [0, 0, 0]] } })
    render(<ScqMatrix {...shared} target="__system__" sub={null} />)
    expect(screen.getByText(/written in the dressed eigenbasis of the whole system/)).toBeInTheDocument()
    await click(/Matrix elements/)
    expect(screen.getByText(/Hover a cell for the complex value/)).toBeInTheDocument()
    const cell = within(within(screen.getByTestId('scq-matrix')).getAllByRole('row')[1]).getAllByRole('cell')[1]
    fireEvent.mouseEnter(cell)
    expect(screen.getByText('⟨0|Q1:n_operator|1⟩ = 1.0878 − 0.5 i')).toBeInTheDocument()
    fireEvent.mouseLeave(screen.getByTestId('scq-matrix'))
    expect(screen.getByText(/Hover a cell/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }))
    expect(downloads[0].name).toBe('qr-__system__-Q1-n_operator.csv')
    expect(downloads[0].text.split('\n')[0]).toBe(',0,1,2')
  })

  it('the largest element is shaded most, a zero not at all', async () => {
    vi.spyOn(api.schematic.scq, 'matrix').mockResolvedValue(MATRIX_Q1)
    render(<ScqMatrix {...shared} target="Q1" sub={Q1} />)
    await click(/Matrix elements/)
    const cells = within(screen.getByTestId('scq-matrix')).getAllByRole('cell')
    expect(cells[0].style.background).toContain('0%')
    expect(cells[5].style.background).toContain('45%') // 1.4903, the peak
  })

  it('sends the levels typed; with no operator to choose it cannot run', async () => {
    const matrix = vi.spyOn(api.schematic.scq, 'matrix').mockResolvedValue(MATRIX_Q1)
    const { unmount } = render(<ScqMatrix {...shared} target="Q1" sub={Q1} />)
    fireEvent.change(screen.getByLabelText('Levels of the matrix'), { target: { value: '3' } })
    await click(/Matrix elements/)
    expect(matrix).toHaveBeenCalledWith(PAIR, 'Q1', { operator: 'n_operator', evals: 3 })
    unmount()
    render(<ScqMatrix {...shared} target="CIR1" sub={{ id: 'CIR1', operators: [] }} />)
    expect(screen.getByRole('button', { name: /Matrix elements/ })).toBeDisabled()
    expect(within(screen.getByLabelText('Operator')).getByRole('option')).toHaveTextContent('—')
  })
})

describe('Hamiltonian', () => {
  it('a block shows its formula, description and parameters ("none" for an unset one)', async () => {
    vi.spyOn(api.schematic.scq, 'hamiltonian').mockResolvedValue({ ...HAMILTONIAN_BLOCK, params: { EJ: 15, flux: null } })
    render(<ScqHamiltonian {...shared} target="Q1" sub={Q1} />)
    expect(screen.getByText('Q1 (Transmon)')).toBeInTheDocument()
    await click(/Show Hamiltonian/)
    expect(screen.getByRole('heading', { name: 'Q1: Transmon' })).toBeInTheDocument()
    expect(screen.getByText('EJ = 15 · flux = none')).toBeInTheDocument()
  })

  it('a circuit shows its kind, variables and charges; a loop-free circuit says it has no flux', async () => {
    vi.spyOn(api.schematic.scq, 'hamiltonian').mockResolvedValue({
      ...HAMILTONIAN_CIRCUIT,
      grounded: false,
      harmonic: true,
      external_fluxes: [],
      free_charges: ['Qf1'],
      system_hierarchy: [[1], [2]],
      subsystems: [{ index: 0, variables: [1], dim: 5, hamiltonian: { text: 'H1', latex: '' } }],
    })
    render(<ScqHamiltonian {...shared} target="CIR1" sub={{ id: 'CIR1', cls: 'Circuit' }} />)
    await click(/Show Hamiltonian/)
    const result = screen.getByTestId('scq-hamiltonian')
    expect(result).toHaveTextContent('floating (no ground)')
    expect(result).toHaveTextContent('purely harmonic')
    expect(result).toHaveTextContent('Periodic variables 1; extended —; free —; frozen —.')
    expect(screen.getByText('No external flux: the circuit has no loop.')).toBeInTheDocument()
    expect(screen.getByText('Offset charges: ng1')).toBeInTheDocument()
    expect(screen.getByText('Free charges: Qf1')).toBeInTheDocument()
    expect(screen.getByText('Hierarchical diagonalization with system hierarchy [[1],[2]].')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Subsystem 1 (variables [1], 5 levels)' })).toBeInTheDocument()
    expect(screen.getAllByText('LaTeX')).toHaveLength(1) // only the Hamiltonian came with LaTeX
  })

  it('a system without couplings says its subsystems are independent', async () => {
    vi.spyOn(api.schematic.scq, 'hamiltonian').mockResolvedValue({ ok: true, kind: 'system', formula: 'H = H_Q1 + H_C', subsystems: [HAMILTONIAN_BLOCK, { ...HAMILTONIAN_CIRCUIT, name: 'C' }], interactions: [] })
    render(<ScqHamiltonian {...shared} target="__system__" sub={null} />)
    expect(screen.getByText('The whole system: every subsystem and the interaction terms.')).toBeInTheDocument()
    await click(/Show Hamiltonian/)
    expect(screen.getByText('No couplings: the subsystems are independent.')).toBeInTheDocument()
    expect(screen.getByTestId('scq-formula')).toBeInTheDocument() // the block
    expect(screen.getByTestId('scq-transformation')).toBeInTheDocument() // the circuit
  })

  it('a result goes stale when the sheet changes', async () => {
    vi.spyOn(api.schematic.scq, 'hamiltonian').mockResolvedValue(HAMILTONIAN_BLOCK)
    const { rerender } = render(<ScqHamiltonian {...shared} target="Q1" sub={Q1} />)
    await click(/Show Hamiltonian/)
    rerender(<ScqHamiltonian {...shared} doc={{ ...PAIR, name: 'b' }} target="Q1" sub={Q1} />)
    expect(screen.getByText('The schematic changed since this result. Show it again.')).toBeInTheDocument()
  })
})

describe('Units & about', () => {
  it('lists the limits, and converts a frequency in the unit chosen', async () => {
    vi.spyOn(api.schematic.scq, 'about').mockResolvedValue(ABOUT)
    const convert = vi.spyOn(api.schematic.scq, 'convert').mockResolvedValue({ ok: true, GHz: 0.02, MHz: 20, K: 0.00096, eV: 8.3e-8, period_ns: 50, omega_rad_per_ns: 0.126 })
    render(<ScqTools />)
    const settings = await screen.findByTestId('scq-settings')
    const rows = within(settings).getAllByRole('row').map((r) => r.textContent)
    expect(rows).toContain('most points in a sweep / map400 / 2500')
    expect(rows).toContain('time limit of a sweep120 s')
    expect(rows).toContain('scqubits.settings.AUTORUN_SWEEPfalse')
    expect(screen.getByText(ABOUT.note)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Frequency value'), { target: { value: '20' } })
    fireEvent.change(screen.getByLabelText('Frequency unit'), { target: { value: 'MHz' } })
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Convert' })[0]))
    expect(convert).toHaveBeenCalledWith('frequency', 20, 'MHz')
    expect(screen.getByTestId('scq-freq-out')).toHaveTextContent('0.02 GHz = 20 MHz = 9.600e-4 K = 8.300e-8 eV · period 50 ns · ω = 0.126 rad/ns')
  })

  it('converts a circuit value the other way, listing every quantity the backend gives', async () => {
    vi.spyOn(api.schematic.scq, 'about').mockResolvedValue(ABOUT)
    const convert = vi.spyOn(api.schematic.scq, 'convert').mockResolvedValue({ ok: true, C_fF: 80.71, from: 'EC in GHz' })
    render(<ScqTools />)
    fireEvent.change(screen.getByLabelText('Circuit value'), { target: { value: '0.24' } })
    fireEvent.change(screen.getByLabelText('Circuit conversion'), { target: { value: 'EC' } })
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Convert' })[1]))
    expect(convert).toHaveBeenCalledWith('EC', 0.24)
    expect(screen.getByTestId('scq-phys-out')).toHaveTextContent('C = 80.71 fF')
  })

  it('shows why the versions could not be read, and a conversion that failed in transit', async () => {
    vi.spyOn(api.schematic.scq, 'about').mockRejectedValue(new Error('scqubits is not installed'))
    vi.spyOn(api.schematic.scq, 'convert').mockRejectedValue(new Error('backend down'))
    render(<ScqTools />)
    expect(await screen.findByText('scqubits is not installed')).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Convert' })[1]))
    expect(screen.getByRole('alert')).toHaveTextContent('backend down')
  })
})

describe('Coupling editor', () => {
  const g1 = PAIR.components.find((c) => c.id === 'g1')

  it('asks for both terminals to be wired before operators can be chosen', () => {
    render(<ScqCouplingEditor comp={g1} info={{ ...DESCRIBE, couplings: [] }} doc={PAIR} set={() => {}} commit={() => {}} />)
    expect(screen.getByText(/Wire both terminals to a qubit, a resonator or a circuit/)).toBeInTheDocument()
  })

  it('offers each side\'s operators and stores the one chosen as one step', () => {
    const set = vi.fn()
    const commit = vi.fn()
    render(<ScqCouplingEditor comp={g1} info={DESCRIBE} doc={PAIR} set={set} commit={commit} />)
    expect(screen.getByRole('heading', { name: 'Q1 ↔ R1' })).toBeInTheDocument()
    const a = screen.getByLabelText('Operator on Q1')
    expect(a).toHaveValue('n_operator')
    expect(within(a).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose…', 'n (charge)', 'cos φ'])
    expect(within(screen.getByLabelText('Operator on R1')).getAllByRole('option').map((o) => o.value)).toEqual(['', 'a_plus_adag'])
    fireEvent.change(a, { target: { value: 'cos_phi_operator' } })
    expect(set.mock.calls[0][0].components.find((c) => c.id === 'g1').params.op1).toBe('cos_phi_operator')
    expect(commit).toHaveBeenCalled()
    expect(screen.getByText('H = g · A · B')).toBeInTheDocument()
  })

  it('adds "+ h.c." when the Hermitian conjugate is added', () => {
    render(<ScqCouplingEditor comp={{ ...g1, params: { ...g1.params, add_hc: 'yes' } }} info={DESCRIBE} doc={PAIR} set={() => {}} commit={() => {}} />)
    expect(screen.getByTestId('scq-coupling-ops')).toHaveTextContent('Hint = g · A · B + h.c.')
  })

  it('the expression form lists the operator names of both sides instead of the pickers', () => {
    render(<ScqCouplingEditor comp={{ ...g1, params: { ...g1.params, mode: 'expression' } }} info={DESCRIBE} doc={PAIR} set={() => {}} commit={() => {}} />)
    expect(screen.queryByLabelText('Operator on Q1')).toBeNull()
    expect(screen.getByTestId('scq-coupling-ops')).toHaveTextContent('Operators of Q1: n_operator, cos_phi_operator. Operators of R1: a_plus_adag.')
  })
})

describe('ScqControls', () => {
  it('a running button is disabled', () => {
    render(<RunButton onClick={() => {}} running>Go</RunButton>)
    expect(screen.getByRole('button', { name: 'Go' })).toBeDisabled()
  })

  it('the error banner shows only for an error, and offers the part only when it can be selected', () => {
    const { rerender, container } = render(<ErrorBanner state={{ status: 'ok' }} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<ErrorBanner state={{ status: 'error', error: 'bad', component: 'Q1' }} />)
    expect(screen.getByRole('alert')).toHaveTextContent('bad')
    expect(screen.queryByRole('button')).toBeNull()
  })
})
