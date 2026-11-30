// Modules > Coherence: the circuit typed in (CΣ, Lj, a SQUID's asymmetry and flux, participations, noise) is sent to
// the backend's budget as you type and the channels it returns are shown, largest share first; resonators are added by
// g; the Transmon design page's circuit can be loaded.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import CoherencePage, { csvCell } from './CoherencePage.jsx'

vi.mock('../api/client.js', () => ({
  api: {
    modules: { transmonCoherence: vi.fn() },
  },
}))
vi.mock('../components/LineChart.jsx', () => ({ default: ({ series }) => <div data-testid="chart">{series.map((s) => s.label).join(',')}</div> }))

const budget = {
  qubit: { f01_ghz: 4.9, alpha_ghz: -0.21, ej_ec: 80, squid: false, df01_dphi_ghz: 0 },
  t1: [
    { name: 'Dielectric: MS', kind: 'dielectric', gamma: 2e4, t_us: 50, share: 0.8, detail: {} },
    { name: 'Purcell: readout', kind: 'purcell', gamma: 5e3, t_us: 200, share: 0.2, detail: { g_mhz: 60, chi_mhz: -0.3 } },
  ],
  t1_us: 40, t2_ramsey_us: 70, t2_echo_us: 75, t2_limit_us: 80,
  tphi: [{ name: '1/f charge noise', kind: '1/f', gauss: 1, t_us: 2e9, t_echo_us: 4e9 }],
  sweep: [],
}

describe('CoherencePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    api.modules.transmonCoherence.mockResolvedValue(budget)
  })

  it('budgets the circuit typed in and lists the channels by share', async () => {
    render(<CoherencePage />, { wrapper: MemoryRouter })
    expect(await screen.findByText('40.0 µs')).toBeInTheDocument()
    expect(screen.getByText('70.0 µs')).toBeInTheDocument()
    const rows = within(screen.getByRole('table', { name: 'T1 channels' })).getAllByRole('row')
    expect(rows[1]).toHaveTextContent('Dielectric: MS')
    expect(rows[1]).toHaveTextContent('80.0 %')
    expect(screen.getByText('2.00e+3 s')).toBeInTheDocument() // the charge-noise Tφ
    const [circuit, opts] = api.modules.transmonCoherence.mock.calls.at(-1)
    expect(circuit).toMatchObject({ c_sum_ff: 90, ej2_ghz: 0, flux: 0, resonators: [], lines: [], flux_line: null })
    expect(circuit.ej1_ghz).toBeCloseTo(163.4615 / 12, 3)
    expect(opts).toMatchObject({ a_flux_uphi0: 2, x_qp: 1e-8, temperature_mk: 20 })

    fireEvent.click(screen.getByLabelText('SQUID'))
    fireEvent.change(screen.getByLabelText('Asymmetry'), { target: { value: '0.5' } })
    fireEvent.change(screen.getByLabelText('Flux'), { target: { value: '0.2' } })
    fireEvent.change(screen.getByLabelText('Flux line mutual inductance'), { target: { value: '2' } })
    await waitFor(() => {
      const c = api.modules.transmonCoherence.mock.calls.at(-1)[0]
      expect(c.ej1_ghz / c.ej2_ghz).toBeCloseTo(3, 6)
      expect(c).toMatchObject({ flux: 0.2, flux_line: { m_ph: 2, r_ohm: 50 } })
    })
  })

  it('sends the participations typed in and a resonator added by g', async () => {
    render(<CoherencePage />, { wrapper: MemoryRouter })
    await screen.findByText('40.0 µs')
    fireEvent.change(screen.getByLabelText('MS participation'), { target: { value: '1e-3' } })
    fireEvent.change(screen.getByLabelText('Substrate participation'), { target: { value: '0.92' } })
    fireEvent.click(screen.getByRole('button', { name: /Resonator by g/ }))
    await waitFor(() => {
      const c = api.modules.transmonCoherence.mock.calls.at(-1)[0]
      expect(c.participation.interfaces).toEqual([{ name: 'ms', p: 1e-3, tan_delta: 2e-3 }])
      expect(c.participation.substrate).toEqual([{ p: 0.92 }])
      expect(c.resonators).toEqual([expect.objectContaining({ name: 'resonator 1', g_mhz: 50, f_ghz: 7, kappa_mhz: 0.5 })])
    })
  })

  it('keeps a typed coupling row mounted while its name is edited, even when two rows share a name', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<CoherencePage />, { wrapper: MemoryRouter })
    fireEvent.click(screen.getByRole('button', { name: /Resonator by g/ }))
    fireEvent.click(screen.getByRole('button', { name: /Resonator by g/ }))
    const name1 = screen.getByLabelText('Coupling 1 name')
    name1.focus()
    fireEvent.change(name1, { target: { value: 'readout' } })
    // the same input, not a new one mounted under a new key (which would drop the focus after every character)
    expect(screen.getByLabelText('Coupling 1 name')).toBe(name1)
    expect(document.activeElement).toBe(name1)
    fireEvent.change(screen.getByLabelText('Coupling 2 name'), { target: { value: 'readout' } })
    expect(screen.getByLabelText('Coupling 1 name')).toHaveValue('readout')
    expect(screen.getByLabelText('Coupling 2 name')).toHaveValue('readout')
    expect(err.mock.calls.some((c) => String(c[0]).includes('same key'))).toBe(false)
    err.mockRestore()
  })

  it('says which input is missing and hides the old budget when CΣ or LJ is cleared', async () => {
    render(<CoherencePage />, { wrapper: MemoryRouter })
    expect(await screen.findByText('40.0 µs')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Total capacitance'), { target: { value: '' } })
    expect(screen.getByText(/Type CΣ/)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Coherence budget' })).not.toBeInTheDocument()
    expect(screen.queryByText(/f01/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Total capacitance'), { target: { value: '90' } })
    fireEvent.change(screen.getByLabelText('Junction inductance'), { target: { value: '' } })
    expect(screen.getByText(/Type LJ/)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Coherence budget' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Junction inductance'), { target: { value: '12' } })
    expect(await screen.findByRole('region', { name: 'Coherence budget' })).toBeInTheDocument()
  })

  it('says that a typed p is used as is, so t and εr do not change it', async () => {
    render(<CoherencePage />, { wrapper: MemoryRouter })
    fireEvent.change(screen.getByLabelText('MS participation'), { target: { value: '1e-3' } })
    expect(screen.getByText(/The budget uses p tan δ per layer, with p as typed/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('MS thickness'), { target: { value: '6' } })
    await waitFor(() => {
      const c = api.modules.transmonCoherence.mock.calls.at(-1)[0]
      expect(c.participation.interfaces).toEqual([{ name: 'ms', p: 1e-3, tan_delta: 2e-3 }])
    })
  })

  it('writes a channel name with a comma or a quote as one CSV cell', async () => {
    api.modules.transmonCoherence.mockResolvedValue({
      ...budget,
      t1: [{ name: 'R1, "readout"', kind: 'purcell', gamma: 5e3, t_us: 200, share: 1, detail: {} }],
    })
    let blob
    URL.createObjectURL = vi.fn((b) => { blob = b; return 'blob:x' })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    render(<CoherencePage />, { wrapper: MemoryRouter })
    await screen.findByText('R1, "readout"')
    fireEvent.click(screen.getByRole('button', { name: /CSV/ }))
    const text = await new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.readAsText(blob)
    })
    const [header, row] = text.split('\n')
    expect(row).toBe('"R1, ""readout""","T1",200,1')
    expect(header.split(',')).toHaveLength(4)
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell(3.5)).toBe('3.5')
  })

  it('loads the circuit the Transmon design page handed over', async () => {
    localStorage.setItem('qudes.modules.transmon.circuit', JSON.stringify({
      ec_ghz: 0.2, ej1_ghz: 12, ej2_ghz: 4, flux: 0.1, resonators: [{ name: 'ro', f_ghz: 7.2, kind: 'quarter', g_mhz: 55, kappa_mhz: 1 }], flux_line: { m_ph: 1.5 },
    }))
    render(<CoherencePage />, { wrapper: MemoryRouter })
    fireEvent.click(screen.getByRole('button', { name: 'From Transmon design' }))
    expect(screen.getByLabelText('SQUID')).toBeChecked()
    expect(screen.getByLabelText('Asymmetry')).toHaveValue('0.5')
    expect(Number(screen.getByLabelText('Junction inductance').value)).toBeCloseTo(163.4615 / 16, 3)
    await waitFor(() => {
      const c = api.modules.transmonCoherence.mock.calls.at(-1)[0]
      expect(c.resonators).toEqual([expect.objectContaining({ name: 'ro', g_mhz: 55, f_ghz: 7.2, kappa_mhz: 1 })])
      expect(c.flux_line).toEqual({ m_ph: 1.5, r_ohm: 50 })
      expect(c.c_sum_ff).toBeCloseTo(96.85, 1)
    })
  })

  it('takes the flux line resistance from the Transmon design page too', async () => {
    localStorage.setItem('qudes.modules.transmon.circuit', JSON.stringify({
      ec_ghz: 0.2, ej1_ghz: 12, ej2_ghz: 4, flux: 0.1, resonators: [], flux_line: { m_ph: 1.5, r_ohm: 25 },
    }))
    render(<CoherencePage />, { wrapper: MemoryRouter })
    fireEvent.click(screen.getByRole('button', { name: 'From Transmon design' }))
    await waitFor(() => {
      expect(api.modules.transmonCoherence.mock.calls.at(-1)[0].flux_line).toEqual({ m_ph: 1.5, r_ohm: 25 })
    })
  })
})
