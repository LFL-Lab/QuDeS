// CapacitanceLom: the qubit parameters of a capacitance estimate. The junctions the estimate found come in as rows (nets
// and Lj from the component, editable); Analyze sends the matrix, junctions and resonators to api.lom.analyze and shows
// the modes (f, α, χ) and the junction energies; a new estimate resets the rows and clears the old answer.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import CapacitanceLom from './CapacitanceLom.jsx'

vi.mock('../api/client.js', () => ({ api: { lom: { analyze: vi.fn() } } }))

const estimate = {
  nets: [{ name: 'Q' }, { name: 'Q#2' }, { name: 'R1' }],
  matrix_fF: [[99.6, -32.3, -1], [-32.3, 99.6, -11.7], [-1, -11.7, 22.7]],
  junctions: [{ name: 'Q/rect_jj', component: 'Q', nets: ['Q', 'Q#2'], lj_nh: 10 }],
}
const answer = {
  modes: [
    { mode: 1, label: 'Q/rect_jj', kind: 'qubit', f_ghz: 6.1124, alpha_mhz: -364.0 },
    { mode: 2, label: 'R1', kind: 'resonator', f_ghz: 7.0213, alpha_mhz: -0.01 },
  ],
  chi_mhz: [[-364.0, -1.234], [-1.234, -0.01]],
  junctions: [{ name: 'Q/rect_jj', ej_ghz: 16.35, ec_ghz: 0.318, ej_over_ec: 51.4, c_sigma_ff: 60.9 }],
  warnings: [],
}

describe('CapacitanceLom', () => {
  beforeEach(() => vi.clearAllMocks())

  it('starts from the junctions the estimate found and sends the circuit', async () => {
    api.lom.analyze.mockResolvedValue(answer)
    render(<CapacitanceLom data={estimate} />)
    expect(screen.getByLabelText('Junction 1 net a')).toHaveValue('Q')
    expect(screen.getByLabelText('Junction 1 net b')).toHaveValue('Q#2')
    expect(screen.getByLabelText('Junction 1 Lj (nH)')).toHaveValue('10')
    fireEvent.change(screen.getByLabelText('Junction 1 Lj (nH)'), { target: { value: '11' } })
    fireEvent.click(screen.getByRole('button', { name: 'Resonator' }))
    fireEvent.change(screen.getByLabelText('Resonator 1 net'), { target: { value: 'R1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }))
    await waitFor(() => expect(screen.getByRole('table', { name: 'Modes' })).toBeInTheDocument())
    expect(api.lom.analyze).toHaveBeenCalledWith({
      nets: ['Q', 'Q#2', 'R1'], matrix: estimate.matrix_fF, unit: 'fF', grounded: [],
      junctions: [{ name: 'Q/rect_jj', a: 'Q', b: 'Q#2', lj: 11, cj: 0 }],
      resonators: [{ name: 'R1', net: 'R1', freq_ghz: 7, z0: 50, kind: 'quarter' }],
    })
    const modes = screen.getByRole('table', { name: 'Modes' })
    expect(within(modes).getByText('6.1124')).toBeInTheDocument()
    expect(within(modes).getAllByText('-1.234')).toHaveLength(2)
    expect(within(screen.getByRole('table', { name: 'Junction energies' })).getByText('51.4')).toBeInTheDocument()
  })

  it('needs a junction with an Lj between two nets', () => {
    render(<CapacitanceLom data={{ ...estimate, junctions: [] }} />)
    expect(screen.getByText(/No junction found between the nets/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Analyze' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Junction' }))
    expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled()
    fireEvent.change(screen.getByLabelText('Junction 1 net b'), { target: { value: 'Q' } })
    expect(screen.getByRole('button', { name: 'Analyze' })).toBeDisabled()
  })

  it('the Analyze tooltip names what is missing: the junctions or a resonator', () => {
    render(<CapacitanceLom data={estimate} />)
    const analyze = screen.getByRole('button', { name: 'Analyze' })
    expect(analyze).toHaveAttribute('title', expect.stringMatching(/^Quantize the circuit/))
    fireEvent.click(screen.getByRole('button', { name: 'Resonator' }))
    fireEvent.change(screen.getByLabelText('Resonator 1 f (GHz)'), { target: { value: '0' } })
    expect(analyze).toBeDisabled()
    expect(analyze).toHaveAttribute('title', 'Every resonator needs f and Z0 above 0')
    fireEvent.change(screen.getByLabelText('Junction 1 Lj (nH)'), { target: { value: '0' } })
    expect(analyze).toHaveAttribute('title', 'Every junction needs an Lj above 0 between two different nets')
  })

  it('shows the error and clears the answer on a new estimate', async () => {
    api.lom.analyze.mockRejectedValueOnce(new Error('Junction J1: Lj must be positive.')).mockResolvedValue(answer)
    const { rerender } = render(<CapacitanceLom data={estimate} />)
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Lj must be positive')
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }))
    await waitFor(() => expect(screen.getByRole('table', { name: 'Modes' })).toBeInTheDocument())
    rerender(<CapacitanceLom data={{ ...estimate, junctions: [{ name: 'X/jj', nets: ['R1', 'ground'], lj_nh: null }] }} />)
    expect(screen.queryByRole('table', { name: 'Modes' })).toBeNull()
    expect(screen.getByLabelText('Junction 1 net b')).toHaveValue('ground')
    expect(screen.getByLabelText('Junction 1 Lj (nH)')).toHaveValue('')
  })
})
