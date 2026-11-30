// Modules > Transmon design: the targets (two of f01 / α / EJ / EC / EJ/EC, a SQUID's asymmetry and flux, the
// junction process, resonators by g or χ, the flux line) go to the backend as a spec while typing, and the circuit it
// returns is shown and can be handed to the Coherence page.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import TransmonDesignPage from './TransmonDesignPage.jsx'

vi.mock('../api/client.js', () => ({
  api: {
    modules: { transmonSynthesize: vi.fn() },
  },
}))
const circuit = {
  qubit: { f01_ghz: 5, alpha_ghz: -0.22, ej_ghz: 17.03, ec_ghz: 0.1991, ej_ec: 85.5, flux: 0, df01_dphi_ghz: 0, dispersion01_ghz: 3.4e-8, squid: false },
  junctions: [{ ej_ghz: 17.03, lj_nh: 9.6, ic_na: 34.28, rn_ohm: 8247, area_um2: 0.0686, cj_ff: 3.43 }],
  c_sum_ff: 97.3, c_shunt_ff: 93.87, notes: [],
  resonators: [{ name: 'readout', f_ghz: 7, kind: 'quarter', z0: 50, g_mhz: 60, chi_mhz: -0.24, delta_ghz: -2, beta: 0.0389, cg_ff: 3.78, t1_purcell_us: 364, kappa_mhz: 0.5 }],
}

describe('TransmonDesignPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    api.modules.transmonSynthesize.mockResolvedValue(circuit)
  })

  it('works out the circuit from the targets', async () => {
    render(<TransmonDesignPage />, { wrapper: MemoryRouter })
    expect(await screen.findByText('5.0000 GHz')).toBeInTheDocument()
    expect(screen.getByText('97.30 fF')).toBeInTheDocument()
    expect(api.modules.transmonSynthesize).toHaveBeenLastCalledWith(expect.objectContaining({
      f01_ghz: 5, alpha_ghz: -0.22, squid: false,
      resonators: [expect.objectContaining({ f_ghz: 7, g_mhz: 60, kappa_mhz: 0.5, kind: 'quarter' })],
    }))

    fireEvent.change(screen.getByLabelText('Given parameters'), { target: { value: 'ej+ec' } })
    fireEvent.change(screen.getByLabelText('EJ (GHz)'), { target: { value: '20' } })
    fireEvent.change(screen.getByLabelText('EC (GHz)'), { target: { value: '0.25' } })
    fireEvent.click(screen.getByLabelText('SQUID'))
    await waitFor(() => expect(api.modules.transmonSynthesize).toHaveBeenLastCalledWith(expect.objectContaining({
      ej_ghz: 20, ec_ghz: 0.25, squid: true, d: 0.3, flux: 0, flux_line: { m_ph: 1, r_ohm: 50 },
    })))
    const spec = api.modules.transmonSynthesize.mock.calls.at(-1)[0]
    expect(spec).not.toHaveProperty('f01_ghz')
  })

  it('hands the circuit to the Coherence page', async () => {
    render(<TransmonDesignPage />, { wrapper: MemoryRouter })
    fireEvent.click(await screen.findByRole('button', { name: /Use in Coherence/ }))
    const c = JSON.parse(localStorage.getItem('qudes.modules.transmon.circuit'))
    expect(c).toMatchObject({ ec_ghz: 0.1991, ej1_ghz: 17.03, ej2_ghz: 0, resonators: [{ name: 'readout', g_mhz: 60, f_ghz: 7, kappa_mhz: 0.5 }] })
  })

  it('shows the error of a spec the backend refuses', async () => {
    api.modules.transmonSynthesize.mockRejectedValue(new Error('400: α (anharmonicity) of a transmon is negative'))
    render(<TransmonDesignPage />, { wrapper: MemoryRouter })
    expect(await screen.findByRole('alert')).toHaveTextContent('α (anharmonicity) of a transmon is negative')
  })

  it('marks the last good circuit as the previous result after an error and does not hand it over', async () => {
    render(<TransmonDesignPage />, { wrapper: MemoryRouter })
    const use = await screen.findByRole('button', { name: /Use in Coherence/ })
    expect(use).toBeEnabled()
    api.modules.transmonSynthesize.mockRejectedValue(new Error('400: α (anharmonicity) of a transmon is negative'))
    fireEvent.change(screen.getByLabelText('Given parameters'), { target: { value: 'ej+ec' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('α (anharmonicity) of a transmon is negative')
    const section = screen.getByRole('region', { name: 'Circuit' })
    expect(within(section).getByText(/Previous result/)).toBeInTheDocument()
    expect(screen.getByText('5.0000 GHz')).toBeInTheDocument() // still there to compare
    expect(screen.getByRole('button', { name: /Use in Coherence/ })).toBeDisabled()
    // a good spec again: the circuit is current once more
    api.modules.transmonSynthesize.mockResolvedValue(circuit)
    fireEvent.change(screen.getByLabelText('Given parameters'), { target: { value: 'f01+alpha' } })
    await waitFor(() => expect(screen.getByRole('button', { name: /Use in Coherence/ })).toBeEnabled())
    expect(screen.queryByText(/Previous result/)).not.toBeInTheDocument()
  })
})
