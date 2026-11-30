import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GdsImportDialog from './GdsImportDialog.jsx'
import { api } from '../api/client.js'

// The "Import a GDS file" dialog (components/GdsImportDialog.jsx), the paths GdsImportDialog.test.jsx leaves out.
// The flow: Choose GDS file… (native dialog, api.gdsfab.pickOpen, starting in the folder of the file chosen before) ->
// api.gdsImport.analyze(path, roles) lists the layers with a role each (Metal / Cut-out / Helper / Ignore; changing one
// analyses again) -> the person picks the tool to recreate in, the recognition mode and the tolerance (µm) ->
// Recreate design starts a background job (api.gdsImport.convert) that the dialog polls every 0.7 s
// (api.gdsImport.job) while it shows a progress bar; 'running' keeps polling, 'done' shows the check report, anything
// else shows the error ("Canceled." for a canceled job). Closing the dialog while a job runs stops the polling.

const INFO = {
  path: 'C:/chips/a.gds', top: 'TOP', instances: 1, bbox: [0, 0, 400, 200], grid_note: 'snapped to a 1 nm grid',
  layers: [
    { key: '1/0', role: 'metal', polygons: 4, area_um2: 1200 },
    { key: '90/0', role: 'helper', polygons: 1, area_um2: 3 },
  ],
}
const RESULT = {
  doc: { tool: 'metal' },
  seconds: 2,
  instances: [
    { id: 'Q', kind: 'library', component: 'TransmonPocket', params: {}, exact: false, ratio: 0.0123 },
  ],
  validation: { tolerance_um: 0.05, max_dev_um: 0.01, equivalent: true, roles: [{ role: '1/0', source_um2: 1, built_um2: 1, max_dev_um: 0, ok: true }] },
}

function setup(props = {}) {
  const onDone = vi.fn()
  const onClose = vi.fn()
  const view = render(<GdsImportDialog open onDone={onDone} onClose={onClose} {...props} />)
  return { onDone, onClose, ...view }
}
async function chooseFile() {
  fireEvent.click(screen.getByRole('button', { name: /Choose GDS file/ }))
  await screen.findByRole('table', { name: 'Layers' })
}
const select = (tour) => document.querySelector(`[data-tour="${tour}"]`)

beforeEach(() => {
  vi.spyOn(api.gdsfab, 'pickOpen').mockResolvedValue({ path: 'C:\\chips\\a.gds' })
  vi.spyOn(api.gdsImport, 'analyze').mockResolvedValue(INFO)
  vi.spyOn(api.gdsImport, 'convert').mockResolvedValue({ job: 'j7' })
  vi.spyOn(api.gdsImport, 'job').mockResolvedValue({ status: 'done', progress: { text: 'Done', fraction: 1 }, result: RESULT })
  vi.spyOn(api.gdsImport, 'cancel').mockResolvedValue({})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('choosing the file', () => {
  it('rounds the size to hundredths of a micrometer', async () => {
    api.gdsImport.analyze.mockResolvedValue({ ...INFO, bbox: [0.1, 0, 300.7, 24] })
    setup()
    await chooseFile()
    expect(screen.getByText(/300.6 × 24 µm/)).toBeInTheDocument()
  })

  it('shows the file name (either slash), the top cell, instance count, size and the grid note', async () => {
    setup()
    await chooseFile()
    expect(api.gdsfab.pickOpen).toHaveBeenCalledWith(null) // nothing chosen before: no start folder
    expect(screen.getByText('a.gds')).toBeInTheDocument()
    expect(screen.getByText(/Top cell TOP · 1 instance · 400 × 200 µm · snapped to a 1 nm grid/)).toBeInTheDocument()
  })

  it('choosing again starts the native dialog in the folder of the file chosen before', async () => {
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: /Choose GDS file/ }))
    await waitFor(() => expect(api.gdsfab.pickOpen).toHaveBeenLastCalledWith('C:\\chips'))
  })

  it('a failing file dialog shows its error and frees the button', async () => {
    api.gdsfab.pickOpen.mockRejectedValue(new Error('No display for the file dialog'))
    setup()
    fireEvent.click(screen.getByRole('button', { name: /Choose GDS file/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No display for the file dialog')
    expect(screen.getByRole('button', { name: /Choose GDS file/ })).toBeEnabled()
    expect(api.gdsImport.analyze).not.toHaveBeenCalled()
  })

  it('a role change that the backend cannot analyze shows the error; the chosen role stays', async () => {
    setup()
    await chooseFile()
    api.gdsImport.analyze.mockRejectedValueOnce(new Error('400 layer 1/0 has no polygons'))
    fireEvent.change(screen.getByLabelText('Role of layer 1/0'), { target: { value: 'cut' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('layer 1/0 has no polygons')
    expect(screen.getByLabelText('Role of layer 1/0')).toHaveValue('cut')
  })
})

describe('CPW traces', () => {
  const SPLIT = {
    enabled: true, traces_cut: 2, seconds: 3,
    cuts: [
      { id: 'c1', role: '1/0', kind: 'short', points: [[-1600, 35], [-1600, 25]], width_um: 10, trace_instances: ['shape_17'], other_instances: ['shape_15'] },
      { id: 'c2', role: '1/0', kind: 'pad', points: [[-2000, -5], [-2000, 5]], width_um: 10, trace_instances: ['shape_16'], other_instances: ['shape_30'] },
    ],
    segments: [
      { id: 's1', role: '1/0', body: 'b2', width_um: 10, gap_um: 6, length_um: 5200, centerline: [[[-1600, 30], [-1800, 30], [-1800, 200]]] },
      { id: 's2', role: '1/0', body: 'b3', width_um: 10, gap_um: 6, length_um: 2400, centerline: [[[-2000, 0], [400, 0]]] },
    ],
    bodies: [],
  }

  it('are separated unless the box is cleared', async () => {
    setup()
    await chooseFile()
    const box = screen.getByRole('checkbox', { name: 'Separate CPW traces' })
    expect(box).toBeChecked()
    fireEvent.click(box)
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    await screen.findByTestId('gdsi-report')
    expect(api.gdsImport.convert.mock.calls[0][0].cpw_split).toBe(false)
  })

  it('the report says how many traces were cut free, where, and between which instances', async () => {
    api.gdsImport.job.mockResolvedValue({ status: 'done', progress: { text: 'Done', fraction: 1 }, result: { ...RESULT, doc: { tool: 'metal', chip: { size_x: 6, size_y: 6 } }, cpw_split: SPLIT } })
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    const cpw = await screen.findByTestId('gdsi-cpw')
    expect(cpw).toHaveTextContent('2 cut free at 2 lines (1 at a short to ground, 1 at a pad).')
    expect(cpw).toHaveTextContent('Most common width / gap: 10 µm / 6 µm (7.60 mm).')
    const rows = screen.getAllByRole('row').filter((r) => r.closest('table')?.getAttribute('aria-label') === 'Cut lines')
    expect(rows[1]).toHaveTextContent(/c1\s*short\s*-1600\.0, 30\.0\s*10 µm\s*shape_17\s*shape_15/)
    expect(rows[2]).toHaveTextContent(/c2\s*pad end\s*-2000\.0, 0\.0/)
    const map = screen.getByTestId('gdsi-cpw-map')
    // framed to what was found (x -2000..400, y -5..200) with a 4 % margin of the larger side
    const [vx, vy, vw, vh] = map.getAttribute('viewBox').split(' ').map(Number)
    expect(vx).toBeCloseTo(-2000 - 96, 1)
    expect(vy).toBeCloseTo(-200 - 96, 1)
    expect(vw).toBeCloseTo(2400 + 2 * 96, 1)
    expect(vh).toBeCloseTo(205 + 2 * 96, 1)
    expect(map.querySelectorAll('.gdsi-cpw-line')).toHaveLength(2)
    expect(map.querySelectorAll('.gdsi-cpw-short')).toHaveLength(1)
    expect(map.querySelectorAll('.gdsi-cpw-pad')).toHaveLength(1)
  })

  it('a file with no trace to cut says so and draws no map', async () => {
    api.gdsImport.job.mockResolvedValue({ status: 'done', progress: { text: 'Done', fraction: 1 }, result: { ...RESULT, cpw_split: { ...SPLIT, traces_cut: 0, cuts: [] } } })
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    expect(await screen.findByTestId('gdsi-cpw')).toHaveTextContent('no trace needed cutting free.')
    expect(screen.queryByTestId('gdsi-cpw-map')).toBeNull()
  })

  it('a result without the split (switched off, or not reported) shows nothing about it', async () => {
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    await screen.findByTestId('gdsi-report')
    expect(screen.queryByTestId('gdsi-cpw')).toBeNull()
  })
})

describe('converting', () => {
  it('sends the chosen tool, recognition mode and tolerance; a blank tolerance is sent as 0.02 µm', async () => {
    setup({ tool: 'metal' })
    await chooseFile()
    fireEvent.change(select('gds-import-tool'), { target: { value: 'gdsfactory' } })
    fireEvent.change(select('gds-import-mode'), { target: { value: 'polygons' } })
    fireEvent.change(select('gds-import-tolerance'), { target: { value: '0.1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    await screen.findByTestId('gdsi-report')
    expect(api.gdsImport.convert).toHaveBeenCalledWith({ path: 'C:\\chips\\a.gds', tool: 'gdsfactory', layers: { '1/0': 'metal', '90/0': 'helper' }, mode: 'polygons', tol_um: 0.1, save: false, cpw_split: true })

    fireEvent.change(select('gds-import-tolerance'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Convert again' }))
    await waitFor(() => expect(api.gdsImport.convert).toHaveBeenCalledTimes(2))
    expect(api.gdsImport.convert.mock.calls[1][0].tol_um).toBe(0.02)
  })

  it('a component that is close but not exact shows how far off it is; no parameters read "defaults"', async () => {
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    await screen.findByTestId('gdsi-report')
    expect(screen.getByText('1.23 % off')).toBeInTheDocument()
    expect(screen.getByText('defaults')).toBeInTheDocument()
    expect(screen.getByText(/1 component: 1 from the library, 0 kept as polygons. 2 s./)).toBeInTheDocument()
  })

  it('keeps polling while the job runs, showing its progress; the dialog cannot be closed meanwhile', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    api.gdsImport.job
      .mockResolvedValueOnce({ status: 'running', progress: { text: 'Recognizing components', fraction: 0.4 } })
      .mockResolvedValueOnce({ status: 'done', progress: { text: 'Done', fraction: 1 }, result: RESULT })
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    expect(await screen.findByRole('progressbar')).toHaveTextContent('Starting')
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
    expect(screen.getByRole('progressbar')).toHaveTextContent('Recognizing components')
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(await screen.findByTestId('gdsi-report')).toBeInTheDocument()
    expect(api.gdsImport.job).toHaveBeenCalledTimes(2)
    expect(api.gdsImport.job).toHaveBeenCalledWith('j7')
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('a canceled job reads "Canceled."', async () => {
    api.gdsImport.job.mockResolvedValue({ status: 'cancelled', progress: {} })
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Canceled.')
  })

  it('a job that cannot start shows the error and the buttons come back', async () => {
    api.gdsImport.convert.mockRejectedValue(new Error('409 another import is running'))
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('another import is running')
    expect(screen.getByRole('button', { name: 'Recreate design' })).toBeEnabled()
    expect(api.gdsImport.job).not.toHaveBeenCalled()
  })

  it('a dialog closed (unmounted) while the job runs stops polling', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    api.gdsImport.job.mockResolvedValue({ status: 'running', progress: { fraction: 0.1 } })
    const { unmount } = setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    await screen.findByRole('progressbar')
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(api.gdsImport.job).toHaveBeenCalledTimes(1)
    unmount()
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.gdsImport.job).toHaveBeenCalledTimes(1)
  })

  it('Cancel without a started job (still starting) sends nothing', async () => {
    let start
    api.gdsImport.convert.mockImplementation(() => new Promise((r) => { start = r }))
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(api.gdsImport.cancel).not.toHaveBeenCalled()
    await act(async () => start({ job: 'j8' }))
  })

  it('a failing cancel request is ignored', async () => {
    let release
    api.gdsImport.job.mockImplementation(() => new Promise((r) => { release = r }))
    api.gdsImport.cancel.mockRejectedValue(new Error('gone'))
    setup()
    await chooseFile()
    fireEvent.click(screen.getByRole('button', { name: 'Recreate design' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(api.gdsImport.cancel).toHaveBeenCalledWith('j7'))
    expect(screen.queryByRole('alert')).toBeNull()
    await waitFor(() => expect(api.gdsImport.job).toHaveBeenCalled(), { timeout: 2000 }) // the first poll, after 0.7 s
    await act(async () => release({ status: 'cancelled', progress: {} }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Canceled.')
  })
})

describe('labels', () => {
  it('the title and the done button can be renamed (the Simulate tab uses its own)', () => {
    setup({ title: 'Open a GDS in Simulate', doneLabel: 'Load it' })
    expect(screen.getByRole('dialog', { name: 'Open a GDS in Simulate' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Load it' })).toBeDisabled()
  })

  it('the tool follows the page when the page changes it', async () => {
    const { rerender, onDone, onClose } = setup({ tool: 'metal' })
    await chooseFile()
    expect(select('gds-import-tool')).toHaveValue('metal')
    rerender(<GdsImportDialog open onDone={onDone} onClose={onClose} tool="gdswell" />)
    expect(select('gds-import-tool')).toHaveValue('gdswell')
  })
})
