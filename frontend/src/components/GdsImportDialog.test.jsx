import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import GdsImportDialog from './GdsImportDialog.jsx'
import { api } from '../api/client.js'

const INFO = {
  path: 'C:/chips/a.gds', top: 'TOP', dbu: 0.001, cells: 3, instances: 2, unwrapped_to: 'TOP', bbox: [0, 0, 400, 200],
  grid_note: null,
  layers: [
    { key: '1/0', layer: 1, datatype: 0, role: 'metal', polygons: 4, area_um2: 1200, bbox: [0, 0, 1, 1] },
    { key: '1/1', layer: 1, datatype: 1, role: 'cut', polygons: 2, area_um2: 4000, bbox: [0, 0, 1, 1] },
    { key: '90/0', layer: 90, datatype: 0, role: 'helper', polygons: 1, area_um2: 3, bbox: [0, 0, 1, 1] },
  ],
}

const RESULT = {
  doc: { tool: 'metal', name: 'a', chip: { size_x: 1, size_y: 1 }, instances: [], connections: [] },
  files: { script_path: 'C:/layouts/a.py', document_path: 'C:/layouts/a.design.json' },
  seconds: 4.2,
  instances: [
    { id: 'TransmonPocket', kind: 'library', component: 'TransmonPocket', params: { pad_gap: '40um' }, exact: true, ratio: 0 },
    { id: 'shape', kind: 'custom', component: 'ImportedPolygons', polygons: 6, area_um2: 100 },
  ],
  validation: {
    tolerance_um: 0.02, max_dev_um: 0, equivalent: true, markers: [],
    roles: [{ role: '1/0', source_um2: 1200, built_um2: 1200, xor_um2: 0, max_dev_um: 0, ok: true }],
  },
}

function setup(props = {}) {
  const onDone = vi.fn()
  const onClose = vi.fn()
  render(<GdsImportDialog open onDone={onDone} onClose={onClose} {...props} />)
  return { onDone, onClose }
}

async function chooseFile() {
  fireEvent.click(screen.getByRole('button', { name: /Choose GDS file/ }))
  await screen.findByRole('table', { name: 'Layers' })
}

describe('GdsImportDialog', () => {
  beforeEach(() => {
    vi.spyOn(api.gdsfab, 'pickOpen').mockResolvedValue({ path: 'C:/chips/a.gds' })
    vi.spyOn(api.gdsImport, 'analyze').mockResolvedValue(INFO)
    vi.spyOn(api.gdsImport, 'convert').mockResolvedValue({ job: 'j1' })
    vi.spyOn(api.gdsImport, 'job').mockResolvedValue({ status: 'done', progress: { text: 'Done', fraction: 1 }, result: RESULT })
    vi.spyOn(api.gdsImport, 'cancel').mockResolvedValue({})
  })

  it('renders nothing when closed', () => {
    const { container } = render(<GdsImportDialog open={false} onDone={() => {}} onClose={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the layers of the chosen file with the role each gets', async () => {
    setup()
    await chooseFile()
    expect(screen.getByLabelText('Role of layer 1/0')).toHaveValue('metal')
    expect(screen.getByLabelText('Role of layer 1/1')).toHaveValue('cut')
    expect(screen.getByLabelText('Role of layer 90/0')).toHaveValue('helper')
    expect(screen.getByText(/Top cell TOP/)).toBeInTheDocument()
  })

  it('sends the roles the person set, the tool and the mode, then reports the check', async () => {
    const { onDone } = setup({ save: true, tool: 'gdswell' })
    await chooseFile()
    fireEvent.change(screen.getByLabelText('Role of layer 90/0'), { target: { value: 'ignore' } })
    await waitFor(() => expect(api.gdsImport.analyze).toHaveBeenLastCalledWith('C:/chips/a.gds', expect.objectContaining({ '90/0': 'ignore' })))
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    await screen.findByTestId('gdsi-report')
    expect(api.gdsImport.convert).toHaveBeenCalledWith(expect.objectContaining({
      path: 'C:/chips/a.gds', tool: 'gdswell', mode: 'exact', save: true, layers: expect.objectContaining({ '90/0': 'ignore' }),
    }))
    expect(screen.getByRole('status')).toHaveTextContent(/Matches the file/)
    expect(screen.getByText(/1 from the library/)).toBeInTheDocument()
    expect(screen.getByText('polygons (6)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Use this design' }))
    expect(onDone).toHaveBeenCalledWith(RESULT)
  })

  it('says so when the rebuilt design differs from the file', async () => {
    api.gdsImport.job.mockResolvedValue({
      status: 'done', progress: { fraction: 1 },
      result: { ...RESULT, validation: { ...RESULT.validation, equivalent: false, max_dev_um: 3.5, roles: [{ ...RESULT.validation.roles[0], ok: false, max_dev_um: 3.5 }] } },
    })
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    expect(await screen.findByText(/Differs from the file by up to 3.5/)).toBeInTheDocument()
  })

  it('shows a failed job as an error and offers no design', async () => {
    api.gdsImport.job.mockResolvedValue({ status: 'error', error: 'Qiskit Metal is not available', progress: {} })
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Qiskit Metal is not available')
    expect(screen.getByRole('button', { name: 'Use this design' })).toBeDisabled()
  })

  it('shows the error when the file cannot be read', async () => {
    api.gdsImport.analyze.mockRejectedValue(new Error('400 Could not read a.gds'))
    setup()
    fireEvent.click(screen.getByRole('button', { name: /Choose GDS file/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read a.gds')
    expect(screen.getByRole('button', { name: 'Recreate design' })).toBeDisabled()
  })

  it('does nothing when the file dialog is canceled', async () => {
    api.gdsfab.pickOpen.mockResolvedValue({ path: null })
    setup()
    fireEvent.click(screen.getByRole('button', { name: /Choose GDS file/ }))
    await waitFor(() => expect(api.gdsfab.pickOpen).toHaveBeenCalled())
    expect(api.gdsImport.analyze).not.toHaveBeenCalled()
    expect(screen.getByText('No file chosen')).toBeInTheDocument()
  })

  it('cancels a running job', async () => {
    let release
    api.gdsImport.job.mockImplementation(() => new Promise((r) => { release = r }))
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(api.gdsImport.cancel).toHaveBeenCalledWith('j1'))
    release?.({ status: 'cancelled', error: 'Canceled', progress: {} })
  })
})

describe('GdsImportDialog: quick role changes', () => {
  it('shows the analysis of the latest roles even when an earlier answer comes in last', async () => {
    vi.spyOn(api.gdsfab, 'pickOpen').mockResolvedValue({ path: 'C:/chips/a.gds' })
    const analyze = vi.spyOn(api.gdsImport, 'analyze').mockResolvedValue(INFO)
    render(<GdsImportDialog open onDone={vi.fn()} onClose={vi.fn()} />)
    await chooseFile()
    let answerFirst
    let answerSecond
    analyze.mockImplementationOnce(() => new Promise((r) => { answerFirst = r }))
    analyze.mockImplementationOnce(() => new Promise((r) => { answerSecond = r }))
    fireEvent.change(screen.getByLabelText('Role of layer 90/0'), { target: { value: 'ignore' } })
    fireEvent.change(screen.getByLabelText('Role of layer 1/1'), { target: { value: 'metal' } })
    await act(async () => answerSecond({ ...INFO, top: 'LATEST' }))
    await act(async () => answerFirst({ ...INFO, top: 'STALE' }))
    expect(screen.getByText(/Top cell LATEST/)).toBeInTheDocument()
    expect(screen.queryByText(/Top cell STALE/)).toBeNull()
  })
})
