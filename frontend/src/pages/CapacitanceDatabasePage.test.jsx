// Modules > Capacitance database: the Q3D dataset QCap was trained on. Without the tables it offers their download;
// with them it lists designs (filters reset the page), opens one (layout, Q3D matrix) and compares Q3D with the chosen
// methods, each matrix entry marked with its difference from Q3D.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import CapacitanceDatabasePage from './CapacitanceDatabasePage.jsx'

vi.mock('../api/client.js', () => ({
  api: { qcap: { status: vi.fn(), download: vi.fn(), cancelDownload: vi.fn(), families: vi.fn(), designs: vi.fn(), design: vi.fn(), compare: vi.fn() } },
}))

const status = (dataset, models = true) => ({
  models: [{ key: 'qcap', present: models }, { key: 'qcap-fast', present: models }], models_dir: 'm', models_download: { state: 'idle' },
  dataset: { present: dataset, dir: 'd', download: { state: 'idle' } },
})
const sq = [[0, 0], [10, 0], [10, 10], [0, 10]]
const detail = {
  design: { design_id: 'ref/exp6/q3d_cap_0521', paper_family: 'interdigital', split: 'val', n_conductors: 3, chip_w_um: 270, chip_h_um: 270, min_gap_um: 2 },
  params: { finger_count: 4 }, simulation: { passes_completed: 12, delta_pct_final: 0.04 },
  q3d: { names: ['G', 'N', 'S'], matrix_fF: [[10, -5, -5], [-5, 6, -1], [-5, -1, 6]] },
  layout: { bounds: [0, 0, 40, 40], ground: [{ outer: [[0, 0], [40, 0], [40, 40], [0, 40]], holes: [sq] }],
    conductors: [{ name: 'C1', polygons: [{ outer: sq, holes: [] }] }, { name: 'C2', polygons: [{ outer: sq, holes: [] }] }] },
}

describe('CapacitanceDatabasePage', () => {
  beforeEach(() => vi.clearAllMocks())

  it('offers the dataset download when the tables are not here', async () => {
    api.qcap.status.mockResolvedValue(status(false))
    render(<CapacitanceDatabasePage />)
    expect(await screen.findByText(/Q3D capacitance dataset tables are not downloaded yet/)).toBeInTheDocument()
    api.qcap.download.mockResolvedValue({ state: 'running' })
    fireEvent.click(screen.getByRole('button', { name: /Download/ }))
    await waitFor(() => expect(api.qcap.download).toHaveBeenCalledWith('dataset'))
    expect(api.qcap.designs).not.toHaveBeenCalled()
  })

  it('lists, opens and compares a design', async () => {
    api.qcap.status.mockResolvedValue(status(true))
    api.qcap.families.mockResolvedValue({ labelled: 2, families: [{ family: 'interdigital', designs: 2, labelled: 2, splits: { val: 2 }, n_conductors: [3, 3] }] })
    api.qcap.designs.mockResolvedValue({ total: 1, offset: 0, rows: [{ design_id: 'ref/exp6/q3d_cap_0521', paper_family: 'interdigital', split: 'val', n_conductors: 3, min_gap_um: 2 }] })
    api.qcap.design.mockResolvedValue(detail)
    api.qcap.compare.mockResolvedValue({
      nets: ['N', 'S'], q3d: [[6, -1], [-1, 6]], coupling_floor_fF: 1,
      results: {
        qcap: { matrix_fF: [[6.06, -1], [-1, 5.7]], seconds: 1.2, vs_q3d: { diag_max_pct: 5, diag_median_pct: 3, coupling_max_pct: 0, mae_fF: 0.1, max_abs_fF: 0.3 } },
        'qcap-fast': { matrix_fF: [[6.01, -1.0], [-1.0, 6.0]], seconds: 0.4, vs_q3d: { diag_max_pct: 0.2, diag_median_pct: 0.1, coupling_max_pct: 0, mae_fF: 0.01, max_abs_fF: 0.01 } },
      },
      vs: { qcap_fast_vs_qcap: { diag_max_pct: 5, diag_median_pct: 3, coupling_max_pct: 0, mae_fF: 0.1, max_abs_fF: 0.3 } },
      notes: ['in-sample'],
    })
    render(<CapacitanceDatabasePage />)
    await waitFor(() => expect(api.qcap.designs).toHaveBeenCalledWith(expect.objectContaining({ split: 'val', offset: 0, limit: 50 })))
    fireEvent.change(await screen.findByLabelText('Family'), { target: { value: 'interdigital' } })
    await waitFor(() => expect(api.qcap.designs).toHaveBeenLastCalledWith(expect.objectContaining({ family: 'interdigital', offset: 0 })))
    fireEvent.click(await screen.findByText('ref/exp6/q3d_cap_0521'))
    expect(await screen.findByRole('img', { name: /Design layout/ })).toBeInTheDocument()
    expect(screen.getByText(/C1 = N/)).toBeInTheDocument()
    expect(within(screen.getByRole('table', { name: 'Q3D capacitance matrix (fF)' })).getAllByRole('row')).toHaveLength(4)
    fireEvent.click(screen.getByRole('checkbox', { name: 'QCap-Fast' }))
    fireEvent.click(screen.getByRole('button', { name: /Compare/ }))
    await screen.findByRole('table', { name: 'Differences' })
    expect(api.qcap.compare).toHaveBeenCalledWith({ design_id: 'ref/exp6/q3d_cap_0521', methods: ['qcap', 'qcap-fast'] })
    const q = screen.getByRole('table', { name: 'qcap capacitance matrix (fF)' })
    expect(within(q).getByText(/-5\.0%/)).toBeInTheDocument() // 5.7 against 6
    expect(screen.getByText('QCap-Fast vs QCap')).toBeInTheDocument()
  })

  it('needs the QCap models to compare with QCap', async () => {
    api.qcap.status.mockResolvedValue(status(true, false))
    api.qcap.families.mockResolvedValue({ labelled: 0, families: [] })
    api.qcap.designs.mockResolvedValue({ total: 1, offset: 0, rows: [{ design_id: 'x', paper_family: 'f', split: 'val', n_conductors: 3, min_gap_um: null }] })
    api.qcap.design.mockResolvedValue(detail)
    render(<CapacitanceDatabasePage />)
    fireEvent.click(await screen.findByText('x'))
    await screen.findByRole('img', { name: /Design layout/ })
    expect(screen.getByRole('button', { name: /Compare/ })).toBeDisabled()
    expect(screen.getByText(/QCap models are not downloaded yet/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'QCap' }))
    expect(screen.getByRole('button', { name: /Compare/ })).toBeDisabled() // no method picked
  })
})
