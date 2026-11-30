import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const meanderChen = vi.fn()
vi.mock('../api/client.js', () => ({ api: { modules: { meanderChen: (...a) => meanderChen(...a) } } }))
vi.mock('../components/SaveSimulation.jsx', () => ({ default: () => null }))
vi.mock('../components/LineChart.jsx', () => ({ default: () => <p>plot</p> }))

import MeanderChenPage, { parseMatrix } from './MeanderChenPage.jsx'

// The Meander resonator module (L. Chen's thesis model): the pasted matrices go to the backend as rows, and the
// resonances come back as a table.
describe('MeanderChenPage', () => {
  beforeEach(() => {
    meanderChen.mockReset()
    localStorage.clear()
  })

  it('reads pasted matrices row by row, whatever separates the entries', () => {
    expect(parseMatrix('411.6, 30.1\n30.1\t411.6\n\n')).toEqual([[411.6, 30.1], [30.1, 411.6]])
    expect(parseMatrix('1; 2 3')).toEqual([[1, 2, 3]])
  })

  it('sends the inputs and shows the resonances', async () => {
    meanderChen.mockResolvedValue({
      modes_ghz: [5.2305, 15.1], length_um: 6196.5, unmeandered_f0_ghz: 4.8865, z0_single_ohm: 50, v_single_over_c: 0.404,
      sweep: { f_ghz: [1, 2], abs_z_ohm: [1, 2] },
    })
    render(<MeanderChenPage />)
    fireEvent.change(screen.getByLabelText('N lines'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('L matrix'), { target: { value: '400 20\n20 400' } })
    fireEvent.change(screen.getByLabelText('C matrix'), { target: { value: '170 -8\n-8 170' } })
    fireEvent.click(screen.getByRole('button', { name: /Compute/ }))
    expect(await screen.findByText('5.2305 GHz')).toBeInTheDocument()
    const opts = meanderChen.mock.calls[0][0]
    expect(opts).toMatchObject({ n: '2', r_bend: '0.3', end: 'short', L_nh_m: [[400, 20], [20, 400]], C_pf_m: [[170, -8], [-8, 170]] })
    expect(opts).not.toHaveProperty('L')
    expect(screen.getByText('6196.5 µm')).toBeInTheDocument()
  })

  it('shows the backend error', async () => {
    meanderChen.mockRejectedValue(new Error('400: L must be 2 x 2'))
    render(<MeanderChenPage />)
    fireEvent.click(screen.getByRole('button', { name: /Compute/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('L must be 2 x 2')
  })
})
