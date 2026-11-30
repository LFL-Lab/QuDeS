// Modules > QCap capacitance: builds the Design tab's design, lets components be picked (list or view), runs QCap on
// them and shows the Maxwell matrix with its range notes, the network's warnings and whether the window closes the
// ground around the pick. Without the model files it offers their download and cannot run.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { loadLayoutDoc } from '../state/layoutState.js'
import QcapCapacitancePage from './QcapCapacitancePage.jsx'

vi.mock('../api/client.js', () => ({
  api: {
    qcap: { status: vi.fn(), download: vi.fn(), cancelDownload: vi.fn(), estimate: vi.fn() },
    layout: { build: vi.fn() },
    gdsfab: { describe: vi.fn() },
    gdsSource: { layers: vi.fn(), bodies: vi.fn() },
  },
}))
vi.mock('../state/layoutState.js', () => ({ loadLayoutDoc: vi.fn() }))
vi.mock('../components/DesignViewer.jsx', () => ({
  default: ({ onSelect, selectedComponents }) => (
    <button type="button" onClick={() => onSelect('Q1')}>view {selectedComponents.join(',')}</button>
  ),
}))
vi.mock('../components/CapacitanceLom.jsx', () => ({ default: ({ data }) => <p>lom of {data.nets.length} nets</p> }))
vi.mock('../components/SaveSimulation.jsx', () => ({ default: () => null }))

const status = (present = true) => ({
  models: [
    { key: 'qcap', name: 'QCap', present },
    { key: 'qcap-fast', name: 'QCap-Fast', present, warning: 'Use QCap-Fast only for quick screening.' },
  ],
  models_dir: 'user_data/squadds/QCap', models_download: { state: 'idle' }, dataset: { present: false, download: { state: 'idle' } },
})
const ring = [[0, 0], [1, 0], [1, 1], [0, 1]]
const build = {
  design: {
    chips: [{ name: 'main' }],
    shapes: [{ component: 'Q1', layer: 1, polygons: [[ring]] }, { component: 'R1', layer: 1, polygons: [[ring]] },
      { component: 'Q1', kind: 'junction', polygons: [[ring]] }],
    ground: [],
  },
}
const result = (ground, notes = []) => ({
  method: 'qcap', seconds: 1.2,
  nets: [{ name: 'Q1', components: ['Q1'], selected: true }, { name: 'Q1#2', components: ['Q1'], selected: true }],
  matrix_fF: [[91.52, -34.47], [-34.47, 91.52]], junctions: [], notes, assumptions: ['QCap: a coarse thin-film method of moments'],
  details: { qcap: { warnings: [], substrate: { eps_r: 11.45, thickness_um: 350 }, ground } },
})

let storage
let seq = 0 // a new document name per test: the page keeps its picks and result per document while the app is open
describe('QcapCapacitancePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storage = {}
    vi.stubGlobal('localStorage', { getItem: (k) => storage[k] ?? null, setItem: (k, v) => (storage[k] = v), removeItem: () => {} })
    seq += 1
    loadLayoutDoc.mockReturnValue({ tool: 'metal', name: `d${seq}`, instances: [{ id: 'Q1', component: 'TransmonPocket' }, { id: 'R1', component: 'RouteMeander' }] })
    api.layout.build.mockResolvedValue(build)
  })

  const renderPage = () => render(<MemoryRouter><QcapCapacitancePage /></MemoryRouter>)

  it('says so when the Design tab has no design', async () => {
    loadLayoutDoc.mockReturnValue({ tool: 'metal', instances: [] })
    api.qcap.status.mockResolvedValue(status())
    renderPage()
    expect(await screen.findByText(/The Design tab has no design yet/)).toBeInTheDocument()
    expect(api.layout.build).not.toHaveBeenCalled()
  })

  it('picks components, runs QCap and shows the matrix with the ground window', async () => {
    api.qcap.status.mockResolvedValue(status())
    api.qcap.estimate.mockResolvedValue(result({ enclosed: true, rim_um: 202.5, note: null }))
    renderPage()
    const list = await screen.findByRole('group', { name: 'Components' })
    expect(within(list).getAllByRole('checkbox').map((c) => c.getAttribute('aria-label'))).toEqual(['Pick Q1', 'Pick R1'])
    const run = screen.getByRole('button', { name: /Estimate/ })
    expect(run).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /view/ })) // a click in the view picks Q1
    expect(screen.getByRole('checkbox', { name: 'Pick Q1' })).toBeChecked()
    fireEvent.change(screen.getByLabelText('Margin (µm)'), { target: { value: '400' } })
    await waitFor(() => expect(run).toBeEnabled())
    fireEvent.click(run)
    const table = await screen.findByRole('table', { name: 'Capacitance matrix (fF)' })
    expect(api.qcap.estimate).toHaveBeenCalledWith({ design: build.design, instances: ['Q1'], method: 'qcap', margin_um: 400 })
    expect(within(table).getAllByText('91.52')).toHaveLength(2)
    expect(screen.getByLabelText('Ground window')).toHaveTextContent('203 µm of ground')
    expect(screen.getByText('lom of 2 nets')).toBeInTheDocument()
  })

  it('a margin that is blank, 0 or no number cannot be estimated, instead of being replaced by the default', async () => {
    api.qcap.estimate.mockResolvedValue(result({ enclosed: true, rim_um: 202.5, note: null }))
    renderPage()
    await screen.findByRole('group', { name: 'Components' })
    fireEvent.click(screen.getByRole('button', { name: /view/ }))
    const run = screen.getByRole('button', { name: /Estimate/ })
    for (const bad of ['', '0', 'abc', '-5']) {
      fireEvent.change(screen.getByLabelText('Margin (µm)'), { target: { value: bad } })
      expect(run).toBeDisabled()
      expect(screen.getByLabelText('Margin (µm)')).toBeInvalid()
    }
    fireEvent.change(screen.getByLabelText('Margin (µm)'), { target: { value: '300' } })
    await waitFor(() => expect(run).toBeEnabled())
    expect(run).toHaveAttribute('title', expect.stringMatching(/^Estimate the capacitance/))
  })

  it('warns when the window cuts the ground pocket, and keeps that note out of the range notes', async () => {
    const note = 'The window cuts through the ground pocket around the selection: widen the margin.'
    api.qcap.status.mockResolvedValue(status())
    api.qcap.estimate.mockResolvedValue(result({ enclosed: false, rim_um: null, note }, [note, '9 conductors besides ground']))
    renderPage()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Pick Q1' }))
    fireEvent.click(screen.getByRole('radio', { name: 'QCap-Fast' }))
    expect(screen.getByText('Use QCap-Fast only for quick screening.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Estimate/ }))
    const warn = await screen.findByRole('alert')
    expect(warn).toHaveTextContent('does not close the ground')
    expect(api.qcap.estimate).toHaveBeenCalledWith(expect.objectContaining({ method: 'qcap-fast' }))
    const notes = screen.getByRole('list', { name: 'Range notes' })
    expect(within(notes).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['9 conductors besides ground'])
  })

  it('offers the model download and cannot run without the models', async () => {
    api.qcap.status.mockResolvedValue(status(false))
    api.qcap.download.mockResolvedValue({ state: 'running' })
    renderPage()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Pick Q1' }))
    expect(await screen.findByText(/QCap models are not downloaded yet/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Estimate/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Download/ }))
    await waitFor(() => expect(api.qcap.download).toHaveBeenCalledWith('models'))
  })

  it('shows the backend refusal (a flip-chip pick)', async () => {
    api.qcap.status.mockResolvedValue(status())
    api.qcap.estimate.mockRejectedValue(new Error('400 QCap handles one chip face; this selection spans a flip-chip pair'))
    renderPage()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Pick Q1' }))
    fireEvent.click(screen.getByRole('button', { name: /Estimate/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/^QCap handles one chip face/)
  })

  describe('with the layout open in GDS 4 Fab as the source', () => {
    const layers = {
      path: 'D:/chips/pads.gds', cell: 'TOP', roles: { metal: 'Metal', cut: 'Cut-out', ignore: 'Ignore' },
      layers: [{ key: '1/0', polygons: 1, area_um2: 600000, role: 'metal' }, { key: '1/1', polygons: 1, area_um2: 38400, role: 'cut' },
        { key: '20/0', polygons: 1, area_um2: 400, role: 'ignore' }],
    }
    const bodies = {
      bbox: [0, 0, 1000, 600], notes: [],
      bodies: [
        { name: 'ground', kind: 'body', ground: true, area_um2: 561600, bbox: [0, 0, 1000, 600], polygons: [[[[0, 0], [1000, 0], [1000, 600], [0, 600], [0, 0]]]] },
        { name: 'body_1', kind: 'body', ground: false, area_um2: 25600, bbox: [320, 220, 480, 380], polygons: [[[[320, 220], [480, 220], [480, 380], [320, 380], [320, 220]]]] },
        { name: 'body_2', kind: 'body', ground: false, area_um2: 16000, bbox: [520, 250, 680, 350], polygons: [[[[520, 250], [680, 250], [680, 350], [520, 350], [520, 250]]]] },
      ],
    }

    beforeEach(() => {
      sessionStorage.clear()
      api.qcap.status.mockResolvedValue(status())
      api.gdsfab.describe.mockResolvedValue({ id: 'doc1', path: 'D:/chips/pads.gds', cells: [{ name: 'TOP' }], top_cells: ['TOP'] })
      api.gdsSource.layers.mockResolvedValue(layers)
      api.gdsSource.bodies.mockResolvedValue(bodies)
    })

    const useGds = () => fireEvent.click(screen.getByRole('radio', { name: 'GDS 4 Fab' }))

    it('says so when nothing is open in GDS 4 Fab', async () => {
      renderPage()
      await screen.findByRole('group', { name: 'Components' })
      useGds()
      expect(await screen.findByText(/No layout is open in GDS 4 Fab/)).toBeInTheDocument()
      expect(api.gdsSource.layers).not.toHaveBeenCalled()
    })

    it('lists the layers with roles and the bodies, and estimates the picked ones with the roles', async () => {
      sessionStorage.setItem('qudes.gdsfab.open', JSON.stringify({ id: 'doc1', cell: 'TOP' }))
      api.qcap.estimate.mockResolvedValue({ ...result(undefined), nets: [{ name: 'body_1', components: ['body_1'], selected: true }],
        matrix_fF: [[10]], gds: { cell: 'TOP', notes: [] } })
      renderPage()
      await screen.findByRole('group', { name: 'Components' })
      useGds()
      const table = await screen.findByRole('table', { name: 'Layers' })
      expect(within(table).getByLabelText('Role of layer 1/1')).toHaveValue('cut')
      expect(within(table).getByLabelText('Role of layer 20/0')).toHaveValue('ignore')
      expect(api.gdsSource.layers).toHaveBeenCalledWith({ doc_id: 'doc1', cell: 'TOP', roles: {} })
      const list = await screen.findByRole('group', { name: 'Bodies' })
      expect(within(list).getAllByRole('checkbox').map((c) => c.getAttribute('aria-label'))).toEqual(['Pick body_1', 'Pick body_2'])
      fireEvent.change(within(table).getByLabelText('Role of layer 20/0'), { target: { value: 'metal' } })
      expect(JSON.parse(localStorage.getItem('qudes.gdsSource.v1:D:/chips/pads.gds')).roles).toEqual({ '20/0': 'metal' })
      fireEvent.click(within(list).getByRole('checkbox', { name: 'Pick body_1' }))
      const run = screen.getByRole('button', { name: /Estimate/ })
      await waitFor(() => expect(run).toBeEnabled())
      fireEvent.click(run)
      await waitFor(() => expect(api.qcap.estimate).toHaveBeenCalled())
      const sent = api.qcap.estimate.mock.calls[0][0]
      expect(sent.design).toBeUndefined()
      expect(sent).toMatchObject({ instances: ['body_1'], method: 'qcap', gds: { doc_id: 'doc1', cell: 'TOP', roles: { '20/0': 'metal' } } })
      expect(await screen.findByLabelText('Capacitance matrix (fF)')).toBeInTheDocument()
    })

    it('reads the bodies and estimates with no signal-strip width, even when one is saved for the file', async () => {
      sessionStorage.setItem('qudes.gdsfab.open', JSON.stringify({ id: 'doc1', cell: 'TOP' }))
      storage['qudes.gdsSource.v1:D:/chips/pads.gds'] = JSON.stringify({ roles: {}, strip_um: '30' })
      api.qcap.estimate.mockResolvedValue({ ...result(undefined), nets: [{ name: 'body_1', components: ['body_1'], selected: true }],
        matrix_fF: [[10]], gds: { cell: 'TOP', notes: [] } })
      renderPage()
      await screen.findByRole('group', { name: 'Components' })
      useGds()
      const list = await screen.findByRole('group', { name: 'Bodies' })
      expect(api.gdsSource.bodies).toHaveBeenLastCalledWith(expect.objectContaining({ strip_um: null }))
      fireEvent.click(within(list).getByRole('checkbox', { name: 'Pick body_1' }))
      const run = screen.getByRole('button', { name: /Estimate/ })
      await waitFor(() => expect(run).toBeEnabled())
      fireEvent.click(run)
      await waitFor(() => expect(api.qcap.estimate).toHaveBeenCalled())
      expect(api.qcap.estimate.mock.calls[0][0].gds.strip_um).toBeNull()
    })

    it('remembers the roles of a file for the next visit', async () => {
      sessionStorage.setItem('qudes.gdsfab.open', JSON.stringify({ id: 'doc1', cell: 'TOP' }))
      storage['qudes.gdsSource.v1:D:/chips/pads.gds'] = JSON.stringify({ roles: { '1/1': 'ignore' }, strip_um: '' })
      renderPage()
      await screen.findByRole('group', { name: 'Components' })
      useGds()
      await screen.findByRole('table', { name: 'Layers' })
      expect(api.gdsSource.layers).toHaveBeenCalledWith({ doc_id: 'doc1', cell: 'TOP', roles: { '1/1': 'ignore' } })
    })
  })
})
