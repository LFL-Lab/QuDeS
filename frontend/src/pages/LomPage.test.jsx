import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import LomPage from './LomPage.jsx'

// The Modules page's LOM subtab (pages/LomPage.jsx, /api/modules/lom/load + /api/lom/analyze): a capacitance
// simulation picked from the results folder is read (its nets, Maxwell matrix and junction hints), a net named like the
// ground starts held at ground, and the circuit sent to the analysis has the matrix in fF, the grounded nets and the
// junctions from the hints.

const FOLDER = 'D:\\sims'
const FILE = 'D:\\sims\\chip_results\\Q3D_capacitance.txt'
const SRC = {
  path: FILE, engine: 'ansys', label: 'Q3D_capacitance.txt (Q3D)', unit: 'pF', warnings: [],
  nets: ['ground_plane', 'Q1_pad1', 'Q1_pad2'],
  matrix: [[1, -0.02, -0.03], [-0.02, 0.1, -0.04], [-0.03, -0.04, 0.11]],
  junctions: [{ name: 'Q1_jj', a: 'Q1_pad1', b: 'Q1_pad2', lj: '12nH', cj: '0fF', bridges: ['Q1_pad1', 'Q1_pad2'] }],
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('qudes.modules.sourceFolder', FOLDER)
  vi.spyOn(api.modules, 'sources').mockResolvedValue({
    folder: FOLDER, items: [{ kind: 'capacitance', engine: 'ansys', path: FILE, label: 'Q3D (Q3D, chip_results)', mtime: 0 }],
  })
  vi.spyOn(api.modules, 'sourcesDefault').mockResolvedValue({ folder: null })
  vi.spyOn(api.modules, 'lomLoad').mockResolvedValue(SRC)
  vi.spyOn(api.lom, 'analyze').mockResolvedValue({
    modes: [{ mode: 1, label: 'Q1_jj', kind: 'qubit', f_ghz: 5.1, alpha_mhz: -250 }], chi_mhz: [[-250]],
    junctions: [{ name: 'Q1_jj', ej_ghz: 13.6, ec_ghz: 0.25, ej_over_ec: 54, c_sigma_ff: 77 }], warnings: [],
  })
})

afterEach(() => vi.restoreAllMocks())

describe('LomPage', () => {
  it('reads the picked simulation and quantizes it with the ground plane held at ground', async () => {
    render(<LomPage />)
    fireEvent.click(await screen.findByRole('option', { name: /Q3D \(Q3D, chip_results\)/ }))
    expect(await screen.findByText('Q3D_capacitance.txt (Q3D)')).toBeInTheDocument()
    expect(api.modules.lomLoad).toHaveBeenCalledWith(FILE)
    expect(screen.getByLabelText('ground_plane held at ground')).toBeChecked()
    expect(screen.getByLabelText('Q1_pad1 held at ground')).not.toBeChecked()
    expect(within(screen.getByRole('table', { name: 'Capacitance matrix' })).getByText('100.0')).toBeInTheDocument() // 0.1 pF
    expect(screen.getByLabelText('Junction 1 Lj (nH)')).toHaveValue('12')

    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    await screen.findByRole('table', { name: 'Modes' })
    const body = api.lom.analyze.mock.calls[0][0]
    expect(body.nets).toEqual(SRC.nets)
    expect(body.grounded).toEqual(['ground_plane'])
    expect(body.matrix[1][1]).toBeCloseTo(100)
    expect(body.junctions).toEqual([{ name: 'Q1_jj', a: 'Q1_pad1', b: 'Q1_pad2', lj: 12, cj: 0 }])
  })

  it('remembers the simulation and reads it again on the next visit', async () => {
    localStorage.setItem('qudes.lom.modulePath', FILE)
    render(<LomPage />)
    expect(await screen.findByText('Q3D_capacitance.txt (Q3D)')).toBeInTheDocument()
    expect(api.modules.lomLoad).toHaveBeenCalledWith(FILE)
  })

  it('puts the matrix in a keyboard-scrollable box whose net labels stay in view and whose headers stay narrow', async () => {
    localStorage.setItem('qudes.lom.modulePath', FILE)
    render(<LomPage />)
    const table = await screen.findByRole('table', { name: 'Capacitance matrix' })
    const box = screen.getByRole('region', { name: /Capacitance matrix, scrolls sideways/ })
    expect(box).toContainElement(table)
    expect(box).toHaveClass('sim-table-scroll')
    expect(box).toHaveAttribute('tabindex', '0')
    // the Ground tick and the net's name are pinned at the left while the values scroll under them
    const row = within(table).getByText('Q1_pad1', { selector: 'tbody th span' }).closest('tr')
    expect(row.children[0]).toHaveClass('qz-pin-0')
    expect(row.children[1]).toHaveClass('qz-pin-1')
    // a long net name in a column header is cut to fit and kept whole in its tooltip
    const head = within(table).getByText('ground_plane', { selector: 'thead th span' })
    expect(head).toHaveClass('qz-colname')
    expect(head).toHaveAttribute('title', 'ground_plane')
  })
})
