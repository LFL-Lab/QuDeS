import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { wsStorage } from '../workspace/workspace.js'
import Results from './Results.jsx'

// The Results page shows an AEDT project's results without AEDT. Flow:
//  1. choose the project: type its path (Open or Enter), Browse (a file dialog that starts in the current folder), or
//     "Last build" (the project of the last simulation build job). The path is remembered per workspace
//     ('qudes.results.path') and reopened on the next visit.
//  2. api.results.index(path) says whether it was exported and lists designs with their setups; the first design
//     with a solved setup is picked and only solved setups are offered.
//  3. "Export results" starts a background job (api.results.startExport(path); the air box mesh is always exported); the page polls it every
//     second (api.sim.job(id, linesSoFar)), appending its log; on success the index is reloaded. A job already running
//     when the page opens (api.results.currentExport) is picked up. Cancel stops it. A 404 while polling means the
//     backend restarted and the job is gone: polling stops and the export shows as lost (Cancel then has nothing to
//     stop and says so the same way).
//  4. "Close results" closes the project here: the path, the designs, the data and a finished export's log are
//     cleared and the project is no longer reopened on the next visit (the exported files stay; AEDT is not touched).
//     Not while an export runs. "Close background AEDT" ends non-graphical AEDT sessions and clears a stale lock, and explains what it did.
//  5. api.results.setup(project, design, setup) loads the exported data shown by the tabs.
// Results.test.jsx covers the tabs through fetch; this file covers the flows above with the API client mocked.

vi.mock('../components/results/MeshTab.jsx', () => ({ default: (p) => <div data-testid="mesh-tab">{`${p.aedtPath}|${p.design}|${p.setup}`}</div> }))

const AEDT = 'D:\\runs\\proj.aedt'
const INDEX = {
  exported: true, exported_at: 1.8e9, project: AEDT,
  designs: [
    { name: 'Empty', type: 'HFSS', setups: [{ name: 'S0', solved: false }] },
    { name: 'Q1', type: 'HFSS', setups: [{ name: 'Setup1', solved: true }, { name: 'Setup2', solved: true }, { name: 'Draft', solved: false }] },
    { name: 'Q2', type: '', setups: [{ name: 'Only', solved: true }] },
  ],
}
const SUMMARY = { exported_at: 1.8e9, errors: [], sparams: [], mesh: { units: 'mm', objects: [] } }

let m
beforeEach(() => {
  localStorage.clear()
  m = {
    index: vi.spyOn(api.results, 'index').mockResolvedValue(INDEX),
    setup: vi.spyOn(api.results, 'setup').mockResolvedValue(SUMMARY),
    currentExport: vi.spyOn(api.results, 'currentExport').mockResolvedValue(null),
    startExport: vi.spyOn(api.results, 'startExport').mockResolvedValue({ id: 'j1', status: 'running', log: ['Starting AEDT'], paths: { aedt: AEDT } }),
    pickFile: vi.spyOn(api.results, 'pickFile').mockResolvedValue({ path: AEDT }),
    closeAedt: vi.spyOn(api.results, 'closeAedt').mockResolvedValue({ killed: [], lock_removed: false, graphical: 0, locked: false }),
    job: vi.spyOn(api.sim, 'job').mockResolvedValue({ id: 'j1', status: 'running', log: [], paths: { aedt: AEDT } }),
    cancel: vi.spyOn(api.sim, 'cancel').mockResolvedValue({ id: 'j1', status: 'cancelled', log: ['Starting AEDT', 'Canceled'], paths: { aedt: AEDT } }),
    currentJob: vi.spyOn(api.sim, 'currentJob').mockResolvedValue({ result: { project: AEDT } }),
  }
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const typePath = (v) => fireEvent.change(screen.getByLabelText('AEDT project'), { target: { value: v } })
async function openProject() {
  render(<Results />)
  typePath(AEDT)
  fireEvent.click(screen.getByRole('button', { name: 'Open' }))
  await screen.findByRole('tab', { name: 'Convergence' })
}
const flush = () => act(async () => { await Promise.resolve() })
const tick = (ms = 1000) => act(() => vi.advanceTimersByTimeAsync(ms))

describe('choosing the project', () => {
  it('starts empty, with Open and Export off until there is a path', () => {
    render(<Results />)
    expect(screen.getByText('Open an AEDT project to see its results.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Export results/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Close background AEDT/ })).toBeDisabled()
    typePath('   ')
    expect(screen.getByRole('button', { name: 'Open' })).toBeDisabled()
  })

  it('Enter in the path box opens the project (trimmed) and remembers it', async () => {
    render(<Results />)
    typePath(`  ${AEDT}  `)
    fireEvent.keyDown(screen.getByLabelText('AEDT project'), { key: 'Enter' })
    await waitFor(() => expect(m.index).toHaveBeenCalledWith(AEDT))
    await waitFor(() => expect(wsStorage.getItem('qudes.results.path')).toBe(AEDT))
  })

  it('reopens the remembered project on the next visit', async () => {
    wsStorage.setItem('qudes.results.path', AEDT)
    render(<Results />)
    expect(screen.getByLabelText('AEDT project')).toHaveValue(AEDT)
    await waitFor(() => expect(m.index).toHaveBeenCalledWith(AEDT))
  })

  it('picks the first design with a solved setup and offers only its solved setups, then loads the first', async () => {
    await openProject()
    expect(screen.getByLabelText('Design')).toHaveValue('Q1')
    expect([...screen.getByLabelText('Design').querySelectorAll('option')].map((o) => o.textContent.trim())).toEqual(['Empty (HFSS)', 'Q1 (HFSS)', 'Q2'])
    expect([...screen.getByLabelText('Setup').querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Setup1', 'Setup2'])
    await waitFor(() => expect(m.setup).toHaveBeenCalledWith(AEDT, 'Q1', 'Setup1'))
    expect(screen.getByText(/^Exported /)).toBeInTheDocument()
  })

  it('switching design or setup loads that setup; a design with nothing solved says so', async () => {
    await openProject()
    fireEvent.change(screen.getByLabelText('Setup'), { target: { value: 'Setup2' } })
    await waitFor(() => expect(m.setup).toHaveBeenLastCalledWith(AEDT, 'Q1', 'Setup2'))
    fireEvent.change(screen.getByLabelText('Design'), { target: { value: 'Q2' } })
    await waitFor(() => expect(m.setup).toHaveBeenLastCalledWith(AEDT, 'Q2', 'Only'))
    await screen.findByRole('tabpanel')
    // Switching design briefly asks for the old setup name in the new design (the setup is corrected one render later);
    // that answer - here an error - is dropped, so nothing stale or wrong is shown.
    m.setup.mockRejectedValue(new Error('404 No setup Only in Empty'))
    fireEvent.change(screen.getByLabelText('Design'), { target: { value: 'Empty' } })
    expect(await screen.findByText('No solved setup in this design.')).toBeInTheDocument()
    await flush()
    expect(screen.queryByText(/No setup Only in Empty/)).toBeNull()
    expect(screen.queryByRole('tabpanel')).toBeNull()
    expect(screen.queryByText(/Loading…/)).toBeNull() // no setup: nothing to load
  })

  it('the mesh tab gets the project, design and setup', async () => {
    await openProject()
    await screen.findByRole('tabpanel')
    fireEvent.click(screen.getByRole('tab', { name: 'Mesh' }))
    expect(screen.getByTestId('mesh-tab')).toHaveTextContent(`${AEDT}|Q1|Setup1`)
    expect(screen.getByRole('tab', { name: 'Mesh' })).toHaveAttribute('aria-selected', 'true')
  })

  it('shows "Loading…" until the setup data arrives', async () => {
    let done
    m.setup.mockReturnValue(new Promise((r) => { done = r }))
    await openProject()
    expect(await screen.findByText(/Loading…/)).toBeInTheDocument()
    await act(async () => done(SUMMARY))
    expect(screen.queryByText(/Loading…/)).toBeNull()
    expect(screen.getByRole('tabpanel')).toBeInTheDocument()
  })

  it('a project that cannot be read shows the error without its status code', async () => {
    m.index.mockRejectedValue(new Error('404 No such file: D:\\x.aedt'))
    render(<Results />)
    typePath('D:\\x.aedt')
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByText('No such file: D:\\x.aedt')).toBeInTheDocument()
    expect(screen.queryByText('Open an AEDT project to see its results.')).toBeNull()
  })

  it('a setup that cannot be loaded shows the error', async () => {
    m.setup.mockRejectedValue(new Error('500 summary.json is corrupt'))
    await openProject()
    expect(await screen.findByText('summary.json is corrupt')).toBeInTheDocument()
  })

  it('lists the export problems of the setup', async () => {
    m.setup.mockResolvedValue({ ...SUMMARY, errors: ['profile: boom', 'mesh: bang'] })
    await openProject()
    expect(await screen.findByText('Export problem - profile: boom')).toBeInTheDocument()
    expect(screen.getByText('Export problem - mesh: bang')).toBeInTheDocument()
  })
})

describe('Browse and Last build', () => {
  it('Browse opens the dialog in the folder of the current path and opens the chosen project', async () => {
    m.pickFile.mockResolvedValue({ path: 'D:\\other\\b.aedt' })
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Browse/ }))
    await waitFor(() => expect(m.index).toHaveBeenCalledWith('D:\\other\\b.aedt'))
    expect(m.pickFile).toHaveBeenCalledWith('D:\\runs')
    expect(screen.getByLabelText('AEDT project')).toHaveValue('D:\\other\\b.aedt')
  })

  it('Browse without a path starts anywhere; canceling changes nothing; a failure is shown', async () => {
    m.pickFile.mockResolvedValue({ path: null })
    render(<Results />)
    fireEvent.click(screen.getByRole('button', { name: /Browse/ }))
    await waitFor(() => expect(m.pickFile).toHaveBeenCalledWith(null))
    expect(m.index).not.toHaveBeenCalled()
    m.pickFile.mockRejectedValue(new Error('500 no display'))
    fireEvent.click(screen.getByRole('button', { name: /Browse/ }))
    expect(await screen.findByText('no display')).toBeInTheDocument()
  })

  it('Last build opens the project of the last build job', async () => {
    render(<Results />)
    fireEvent.click(screen.getByRole('button', { name: /Last build/ }))
    await waitFor(() => expect(m.index).toHaveBeenCalledWith(AEDT))
    expect(m.currentJob).toHaveBeenCalledWith(0)
    expect(screen.getByLabelText('AEDT project')).toHaveValue(AEDT)
  })

  it('Last build without a project, or failing, explains', async () => {
    m.currentJob.mockResolvedValue(null)
    render(<Results />)
    fireEvent.click(screen.getByRole('button', { name: /Last build/ }))
    expect(await screen.findByText('The last build has no AEDT project. Browse to one instead.')).toBeInTheDocument()
    m.currentJob.mockRejectedValue(new Error('503 backend busy'))
    fireEvent.click(screen.getByRole('button', { name: /Last build/ }))
    expect(await screen.findByText('backend busy')).toBeInTheDocument()
  })
})

describe('Close background AEDT', () => {
  const run = async (answer) => {
    m.closeAedt.mockResolvedValue(answer)
    fireEvent.click(screen.getByRole('button', { name: /Close background AEDT/ }))
    await waitFor(() => expect(m.closeAedt).toHaveBeenLastCalledWith(AEDT))
  }

  it('explains what it did: sessions closed, the lock removed, AEDT windows left open, or a lock it could not remove', async () => {
    render(<Results />)
    typePath(AEDT)
    await run({ killed: [], lock_removed: false, graphical: 0, locked: false })
    expect(await screen.findByText('No background AEDT was running.')).toBeInTheDocument()
    await run({ killed: [11, 12], lock_removed: true, graphical: 0, locked: false })
    expect(await screen.findByText('Closed 2 background AEDT session(s). Removed the stale lock file.')).toBeInTheDocument()
    await run({ killed: [], lock_removed: false, graphical: 1, locked: true })
    expect(await screen.findByText('No background AEDT was running. 1 AEDT window(s) are still open - close the project there yourself.')).toBeInTheDocument()
    await run({ killed: [], lock_removed: false, graphical: 0, locked: true })
    expect(await screen.findByText('No background AEDT was running. The lock file could not be removed.')).toBeInTheDocument()
  })

  it('a failure is shown as an error', async () => {
    m.closeAedt.mockRejectedValue(new Error('500 access denied'))
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Close background AEDT/ }))
    expect(await screen.findByText('access denied')).toBeInTheDocument()
  })
})

describe('the export job', () => {
  it('a project without an export offers "Export results" and says nothing was exported yet', async () => {
    m.index.mockResolvedValue({ exported: false, project: AEDT, designs: [] })
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByText(/Nothing exported for this project yet/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^\s*Export results/ })).toBeEnabled()
    expect(screen.queryByRole('tablist')).toBeNull()
  })

  it('polls the running job every second, appends its log, and reloads the index when it succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    await flush()
    await flush()
    expect(m.startExport).toHaveBeenCalledWith(AEDT)
    expect(screen.getByText(/Export running/)).toBeInTheDocument()
    expect(screen.getByText(/Export running/).closest('details')).toHaveAttribute('open')
    expect(screen.getByRole('button', { name: /Export results/ })).toBeDisabled() // no second export while one runs
    expect(screen.getByRole('button', { name: /Close background AEDT/ })).toBeDisabled()

    m.job.mockResolvedValueOnce({ id: 'j1', status: 'running', log: ['Exporting mesh'], paths: { aedt: AEDT } })
    await tick()
    expect(m.job).toHaveBeenLastCalledWith('j1', 1) // asks only for the lines after the one it has
    m.job.mockResolvedValueOnce({ id: 'j1', status: 'succeeded', log: ['Done'], result: { ok: true }, paths: { aedt: AEDT } })
    await tick()
    expect(m.job).toHaveBeenLastCalledWith('j1', 2)
    const log = screen.getByText(/Export succeeded/).closest('details')
    expect(log.querySelector('pre')).toHaveTextContent('Starting AEDT Exporting mesh Done')
    expect(log).not.toHaveAttribute('open')
    expect(m.index).toHaveBeenCalledWith(AEDT)
    await tick(5000)
    expect(m.job).toHaveBeenCalledTimes(2) // polling stopped
  })

  it('a failed job opens its log and shows why in the summary', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    await flush()
    m.job.mockResolvedValueOnce({ id: 'j1', status: 'failed', log: ['Traceback'], result: { ok: false, error: 'AEDT license not available' }, paths: { aedt: AEDT } })
    await tick()
    const summary = screen.getByText(/Export failed/)
    expect(summary).toHaveTextContent('Export failed - AEDT license not available')
    expect(summary.closest('details')).toHaveAttribute('open')
    expect(m.index).not.toHaveBeenCalled()
  })

  it('keeps polling through a passing error, but stops when the backend no longer knows the job (404)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    await flush()
    m.job.mockRejectedValueOnce(new Error('502 bad gateway'))
    await tick()
    m.job.mockRejectedValueOnce(new Error('404 No job j1'))
    await tick()
    expect(m.job).toHaveBeenCalledTimes(2)
    await tick(5000)
    expect(m.job).toHaveBeenCalledTimes(2)
  })

  it('a job the backend no longer knows (404) shows as lost, not running forever', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    await flush()
    m.job.mockRejectedValueOnce(new Error('404 Unknown job.'))
    await tick()
    expect(screen.getByText(/Export lost/)).toHaveTextContent(
      'Export lost - the backend restarted, so this export is no longer tracked. Export again to get the results.')
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(screen.getByRole('button', { name: /Export results/ })).toBeEnabled()
  })

  it('Cancel of a job the backend no longer knows (404) marks it lost instead of doing nothing', async () => {
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    await screen.findByText(/Export running/)
    m.cancel.mockRejectedValueOnce(new Error('404 Unknown job.'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByText(/Export lost/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Export results/ })).toBeEnabled()
  })

  it('Cancel that fails for another reason shows the error and keeps the job running', async () => {
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    await screen.findByText(/Export running/)
    m.cancel.mockRejectedValueOnce(new Error('500 solver is busy'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByText(/solver is busy/)).toBeInTheDocument()
    expect(screen.getByText(/Export running/)).toBeInTheDocument()
  })

  it('Close results clears the page and forgets the project, without touching AEDT', async () => {
    await openProject()
    await screen.findByRole('tabpanel')
    expect(wsStorage.getItem('qudes.results.path')).toBe(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Close results/ }))
    expect(screen.getByLabelText('AEDT project')).toHaveValue('')
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByLabelText('Design')).toBeNull()
    expect(screen.getByText('Open an AEDT project to see its results.')).toBeInTheDocument()
    expect(wsStorage.getItem('qudes.results.path')).toBeNull()
    expect(m.closeAedt).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Close results/ })).toBeDisabled() // nothing left to close
  })

  it("Close results is not offered while an export runs, and clears a finished export's log", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    await flush()
    expect(screen.getByRole('button', { name: /Close results/ })).toBeDisabled()
    m.job.mockResolvedValueOnce({ id: 'j1', status: 'failed', log: ['Traceback'], result: { ok: false, error: 'boom' }, paths: { aedt: AEDT } })
    await tick()
    expect(screen.getByText(/Export failed/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Close results/ }))
    expect(screen.queryByText(/Export failed/)).toBeNull()
    expect(screen.getByLabelText('AEDT project')).toHaveValue('')
  })

  it('Cancel stops the running job', async () => {
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    await screen.findByText(/Export running/)
    expect(m.startExport).toHaveBeenCalledWith(AEDT)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(m.cancel).toHaveBeenCalledWith('j1'))
    expect(await screen.findByText(/Export canceled/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(screen.getByText(/Export canceled/).closest('details').querySelector('pre')).toHaveTextContent('Starting AEDT Canceled')
  })

  it('a job that cannot be started shows the reason', async () => {
    m.startExport.mockRejectedValue(new Error('409 An export is already running'))
    render(<Results />)
    typePath(AEDT)
    fireEvent.click(screen.getByRole('button', { name: /Export results/ }))
    expect(await screen.findByText('An export is already running')).toBeInTheDocument()
  })

  it('picks up an export that is already running when the page opens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    m.currentExport.mockResolvedValue({ id: 'j9', status: 'running', log: ['Earlier line'], paths: { aedt: AEDT } })
    render(<Results />)
    await flush()
    expect(m.currentExport).toHaveBeenCalledWith(0)
    expect(screen.getByText(/Export running/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    await tick()
    expect(m.job).toHaveBeenCalledWith('j9', 1)
  })

  it('a finished export from before is shown but not polled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    m.currentExport.mockResolvedValue({ id: 'j8', status: 'succeeded', log: ['old'], paths: { aedt: AEDT } })
    render(<Results />)
    await flush()
    expect(within(screen.getByText(/Export succeeded/).closest('details')).getByText('old')).toBeInTheDocument()
    await tick(3000)
    expect(m.job).not.toHaveBeenCalled()
  })
})
