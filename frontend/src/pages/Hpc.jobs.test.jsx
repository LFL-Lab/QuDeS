// The HPC page, part 4: the Jobs table. The backend keeps the job list
// (GET /hpc/jobs; ?refresh=true asks Slurm right now). While any job is not in
// a final Slurm state, or its results are still downloading, the page polls
// the list every 5 s. Per job: show the Slurm log, download the results,
// scancel, and forget (remove from the list; only for finished jobs).
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { login, mockHpcApi, renderHpc } from '../test-utils/hpcPage.jsx'

vi.mock('../components/HpcTerminal.jsx', () => ({ default: () => <div data-testid="terminal" /> }))

const job = (over) => ({
  id: 'j1', name: 'chipA', slurm_id: '1001', state: 'COMPLETED', elapsed: '01:02:03', submitted_at: 1700000000,
  local_aedt: 'D:\\chips\\chipA.aedt', user: 'alice', host: 'login.cluster.edu', remote_dir: '/scratch/alice/aedt_runs/chipA_1',
  fetch: null, message: '', ...over,
})

const row = (name) => screen.getByText(name, { selector: 'td' }).closest('tr')
const cells = (name) => within(row(name)).getAllByRole('cell')
const btn = (name, title) => within(row(name)).getByTitle(title)

let m
beforeEach(() => {
  vi.spyOn(window, 'confirm').mockReturnValue(true) // (canceling a job asks first)
  localStorage.clear()
  m = mockHpcApi()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('jobs table', () => {
  it('says there are no jobs yet', async () => {
    renderHpc()
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(false))
    expect(screen.getByText('No HPC jobs yet.')).toBeInTheDocument()
  })

  it('shows name (+ message), Slurm id, state, elapsed, submit time and results per job', async () => {
    m.jobs.mockResolvedValue([
      job({ message: 'Solved in 1 h' }),
      job({ id: 'j2', name: 'chipB', slurm_id: null, state: 'UPLOADING', progress: 0.426, elapsed: null, submitted_at: null }),
    ])
    renderHpc()
    await screen.findByText('chipA', { selector: 'td' })
    const a = cells('chipA')
    expect(a[0]).toHaveTextContent('chipASolved in 1 h')
    expect(a[0]).toHaveAttribute('title', 'D:\\chips\\chipA.aedt\nalice@login.cluster.edu:/scratch/alice/aedt_runs/chipA_1')
    expect(a[1]).toHaveTextContent('1001')
    expect(a[3]).toHaveTextContent('01:02:03')
    expect(a[4]).toHaveTextContent(new Date(1700000000 * 1000).toLocaleString())
    expect(a[5]).toHaveTextContent('—') // no download yet
    const b = cells('chipB')
    expect(b[1]).toHaveTextContent('—')
    expect(b[2]).toHaveTextContent('UPLOADING 43%')
    expect(b[3]).toHaveTextContent('—')
    expect(b[4]).toHaveTextContent('—')
  })

  it.each([
    ['COMPLETED', 'ok'],
    ['RUNNING', 'run'],
    ['PENDING', 'wait'],
    ['UPLOADING', 'wait'],
    ['FAILED', 'bad'],
    ['TIMEOUT', 'bad'],
    ['OUT_OF_MEMORY', 'bad'],
    ['NODE_FAIL', 'bad'],
    ['PREEMPTED', 'bad'],
    ['BOOT_FAIL', 'bad'],
    ['DEADLINE', 'bad'],
    ['SUBMIT_FAILED', 'bad'],
  ])('colors the %s state as "%s"', async (state, cls) => {
    m.jobs.mockResolvedValue([job({ state })])
    renderHpc()
    const badge = await screen.findByText(new RegExp(`^${state}`), { selector: '.hpc-state' })
    expect(badge).toHaveClass('hpc-state', cls)
  })

  it('shows the results download: done / failed (message as tooltip) / running with bytes so far', async () => {
    m.jobs.mockResolvedValue([
      job({ id: 'a', name: 'done', fetch: { state: 'done' } }),
      job({ id: 'b', name: 'failed', fetch: { state: 'failed', message: 'disk full' } }),
      job({ id: 'c', name: 'running', fetch: { state: 'running', done_bytes: 1536 * 1024 } }),
      job({ id: 'd', name: 'starting', fetch: { state: 'running', done_bytes: 0 } }),
    ])
    renderHpc()
    await screen.findByText('done', { selector: 'td' })
    expect(within(cells('done')[5]).getByText('done')).toHaveClass('ok')
    expect(within(cells('failed')[5]).getByText('failed')).toHaveClass('bad')
    expect(within(cells('failed')[5]).getByText('failed')).toHaveAttribute('title', 'disk full')
    expect(within(cells('running')[5]).getByText('downloading 1.5 MB')).toHaveClass('wait')
    expect(cells('starting')[5]).toHaveTextContent('downloading 0 B')
  })
})

describe('a different sweep on the cluster', () => {
  const TITLE = 'Solve a different frequency sweep on the cluster (no upload)'
  const SETUPS = { designs: [{ name: 'D', type: 'HFSS', setups: [{ name: 'Setup1', type: 'HfssDriven', enabled: true, sweeps: ['Sweep1'] }] }], targets: [] }

  it('is offered for a COMPLETED job that is still on the cluster; not before login, while running or downloading', async () => {
    m.jobs.mockResolvedValue([
      job({ id: 'a', name: 'done' }),
      job({ id: 'b', name: 'running', state: 'RUNNING' }),
      job({ id: 'c', name: 'failed', state: 'FAILED' }),
      job({ id: 'd', name: 'fetching', fetch: { state: 'running', done_bytes: 1 } }),
      job({ id: 'e', name: 'nodir', remote_dir: null }),
    ])
    renderHpc()
    await screen.findByText('done', { selector: 'td' })
    expect(btn('done', TITLE)).toBeDisabled() // before login
    login()
    await waitFor(() => expect(btn('done', TITLE)).toBeEnabled())
    for (const name of ['running', 'failed', 'fetching', 'nodir']) expect(btn(name, TITLE)).toBeDisabled()
  })

  it('is not offered for a Palace job, which has no AEDT project to sweep; its tooltip names the local folder', async () => {
    m.jobs.mockResolvedValue([job({ id: 'p', name: 'palace run', kind: 'palace', local_aedt: null, local_dir: '/data/run1' })])
    renderHpc()
    login()
    await screen.findByText('palace run', { selector: 'td' })
    expect(btn('palace run', TITLE)).toBeDisabled()
    expect(cells('palace run')[0].getAttribute('title').startsWith('/data/run1')).toBe(true)
  })

  it('opens the panel under the job, submits the sweep to the cluster and reloads the jobs from Slurm', async () => {
    m.aedtSetups.mockResolvedValue(SETUPS)
    m.jobs.mockResolvedValue([job()])
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    await waitFor(() => expect(btn('chipA', TITLE)).toBeEnabled())
    fireEvent.click(btn('chipA', TITLE))
    const panel = await screen.findByTestId('resweep-panel')
    await within(panel).findByRole('combobox', { name: 'Setup' })
    fireEvent.change(within(panel).getByLabelText('Sweep start'), { target: { value: '2' } })
    fireEvent.change(within(panel).getByLabelText('Sweep stop'), { target: { value: '12' } })
    m.jobs.mockClear()
    fireEvent.click(within(panel).getByRole('button', { name: /Submit sweep to Slurm/ }))
    await waitFor(() => expect(m.resweep).toHaveBeenCalledTimes(1))
    expect(m.resweep).toHaveBeenCalledWith('j1', 'D', 'Setup1',
      expect.objectContaining({ name: 'Sweep2', sweep_type: 'Interpolating', start: 2, stop: 12, points: 401 }), { time: '04:00:00' })
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(true)) // refreshed from Slurm so the new job shows
    expect(screen.queryByTestId('resweep-panel')).not.toBeInTheDocument()
  })

  it('the button toggles the panel closed again; a rejected submit keeps it open with the reason', async () => {
    m.aedtSetups.mockResolvedValue(SETUPS)
    m.resweep.mockRejectedValue(new Error('400 The project is not on the cluster any more'))
    m.jobs.mockResolvedValue([job()])
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    await waitFor(() => expect(btn('chipA', TITLE)).toBeEnabled())
    fireEvent.click(btn('chipA', TITLE))
    const panel = await screen.findByTestId('resweep-panel')
    await within(panel).findByRole('combobox', { name: 'Setup' })
    fireEvent.click(within(panel).getByRole('button', { name: /Submit sweep to Slurm/ }))
    expect(await within(panel).findByRole('alert')).toHaveTextContent('not on the cluster any more')
    fireEvent.click(btn('chipA', TITLE))
    expect(screen.queryByTestId('resweep-panel')).not.toBeInTheDocument()
  })
})

describe('run a new-sweep job again', () => {
  const AGAIN = 'Run this sweep again with a different time limit, cores or memory (nothing is uploaded)'
  const sweepJob = (over) => job({ id: 'sw1', name: 'chipA + Sweep2', state: 'TIMEOUT', elapsed: '01:00:00', slurm_id: '3003',
    opts: { partition: 'main', cpus: 64, mem: '150G', time: '01:00:00' },
    resweep: { of: 'j1', design: 'D', setup: 'Setup1', sweep: { name: 'Sweep2', sweep_type: 'Interpolating' } }, ...over })

  it('a new-sweep job that did not complete gets the run-again button (not the new-sweep one); completed ones keep new-sweep', async () => {
    m.jobs.mockResolvedValue([
      sweepJob({ name: 'timed out' }),
      sweepJob({ id: 's2', name: 'oom', state: 'OUT_OF_MEMORY' }),
      sweepJob({ id: 's3', name: 'cancelled', state: 'CANCELLED' }),
      sweepJob({ id: 's4', name: 'running', state: 'RUNNING' }),
      sweepJob({ id: 's5', name: 'finished', state: 'COMPLETED' }),
      job({ id: 'p', name: 'plain failed', state: 'FAILED' }),
    ])
    renderHpc()
    login()
    await screen.findByText('timed out', { selector: 'td' })
    await waitFor(() => expect(btn('timed out', AGAIN)).toBeEnabled())
    for (const name of ['timed out', 'oom', 'cancelled']) expect(btn(name, AGAIN)).toBeEnabled()
    expect(within(row('timed out')).queryByTitle('Solve a different frequency sweep on the cluster (no upload)')).toBeNull()
    expect(within(row('running')).queryByTitle(AGAIN)).toBeNull() // still going
    expect(within(row('finished')).queryByTitle(AGAIN)).toBeNull()
    expect(btn('finished', 'Solve a different frequency sweep on the cluster (no upload)')).toBeEnabled()
    expect(within(row('plain failed')).queryByTitle(AGAIN)).toBeNull() // not a sweep job: nothing to run again
  })

  it('opens the rerun panel, sends only the Slurm settings to the rerun endpoint and reloads the jobs from Slurm', async () => {
    m.jobs.mockResolvedValue([sweepJob()])
    renderHpc()
    login()
    await screen.findByText('chipA + Sweep2', { selector: 'td' })
    await waitFor(() => expect(btn('chipA + Sweep2', AGAIN)).toBeEnabled())
    fireEvent.click(btn('chipA + Sweep2', AGAIN))
    const panel = await screen.findByTestId('resweep-panel')
    expect(within(panel).getByText('Run the sweep Sweep2 again')).toBeInTheDocument()
    fireEvent.change(within(panel).getByLabelText('Sweep time limit'), { target: { value: '08:00:00' } })
    m.jobs.mockClear()
    fireEvent.click(within(panel).getByRole('button', { name: /Run again on Slurm/ }))
    await waitFor(() => expect(m.rerun).toHaveBeenCalledWith('sw1', { time: '08:00:00' }))
    expect(m.resweep).not.toHaveBeenCalled()
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(true))
    expect(screen.queryByTestId('resweep-panel')).not.toBeInTheDocument()
  })
})

describe('job actions', () => {
  it('are all disabled before login, except forgetting a finished job', async () => {
    m.jobs.mockResolvedValue([job()])
    renderHpc()
    await screen.findByText('chipA', { selector: 'td' })
    expect(btn('chipA', 'Show the Slurm log')).toBeDisabled()
    expect(btn('chipA', 'Download the results (asks where first)')).toBeDisabled()
    expect(btn('chipA', /scancel; asks first/)).toBeDisabled()
    expect(btn('chipA', 'Remove from this list (files are not touched)')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Refresh', exact: true })).toBeDisabled()
  })

  it('enables each action only where it makes sense', async () => {
    m.jobs.mockResolvedValue([
      job({ id: 'r', name: 'running', state: 'RUNNING', fetch: null }),
      job({ id: 'u', name: 'uploading', state: 'UPLOADING', slurm_id: null, remote_dir: null }),
      job({ id: 'f', name: 'fetching', fetch: { state: 'running', done_bytes: 10 } }),
    ])
    renderHpc()
    login()
    await screen.findByText('running', { selector: 'td' })
    // Running: log + cancel, not forget.
    expect(btn('running', 'Show the Slurm log')).toBeEnabled()
    expect(btn('running', /scancel; asks first/)).toBeEnabled()
    expect(btn('running', 'Remove from this list (files are not touched)')).toBeDisabled()
    // Still uploading: no Slurm id, no remote folder yet.
    expect(btn('uploading', 'Show the Slurm log')).toBeDisabled()
    expect(btn('uploading', 'Download the results (asks where first)')).toBeDisabled()
    expect(btn('uploading', /scancel; asks first/)).toBeDisabled()
    // A download already running is not started twice; a finished job can't be canceled.
    expect(btn('fetching', 'Download the results (asks where first)')).toBeDisabled()
    expect(btn('fetching', /scancel; asks first/)).toBeDisabled()
  })

  it('shows the Slurm log under the job ("(empty)" for an empty log)', async () => {
    m.jobs.mockResolvedValue([job(), job({ id: 'j2', name: 'chipB' })])
    m.log.mockImplementation((id) => Promise.resolve({ log: id === 'j1' ? 'ANSYS Electronics Desktop\nDone' : '' }))
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    fireEvent.click(btn('chipA', 'Show the Slurm log'))
    fireEvent.click(btn('chipB', 'Show the Slurm log'))
    await waitFor(() => expect(within(row('chipA')).getByText(/Done/, { selector: 'pre' })).toHaveClass('hpc-log'))
    expect(within(row('chipB')).getByText('(empty)')).toBeInTheDocument()
    expect(m.log).toHaveBeenCalledWith('j1')
  })

  it('shows why a log could not be read', async () => {
    m.jobs.mockResolvedValue([job()])
    m.log.mockRejectedValue(new Error('404 slurm-1001.out not found'))
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    fireEvent.click(btn('chipA', 'Show the Slurm log'))
    expect(await screen.findByText('slurm-1001.out not found')).toHaveClass('banner-error')
  })

  async function openPrompt() {
    m.jobs.mockResolvedValue([job()])
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    fireEvent.click(btn('chipA', 'Download the results (asks where first)'))
    return screen.findByTestId('download-prompt')
  }

  it('download asks first: shows the size from the cluster and the default folder, copies nothing yet', async () => {
    const prompt = await openPrompt()
    expect(m.fetchInfo).toHaveBeenCalledWith('j1')
    expect(await within(prompt).findByText('3.0 GB')).toBeInTheDocument()
    expect(within(prompt).getByLabelText('Download folder')).toHaveValue('D:\\chips')
    expect(prompt).toHaveTextContent(/replaced by the HPC one/) // the project's own folder replaces the results
    expect(prompt).toHaveTextContent('Method: SFTP over your SSH login')
    expect(m.fetch).not.toHaveBeenCalled()
  })

  it('a Palace job names the files it brings, not the AEDT project', async () => {
    m.jobs.mockResolvedValue([job({ kind: 'palace' })])
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    fireEvent.click(btn('chipA', 'Download the results (asks where first)'))
    const prompt = await screen.findByTestId('download-prompt')
    await within(prompt).findByLabelText('Download folder')
    expect(prompt).toHaveTextContent('results.json, postpro/, view/')
    expect(prompt).not.toHaveTextContent(/solved .aedt|pre_hpc/)
  })

  it('Download in the prompt sends the chosen folder and reloads the list', async () => {
    const prompt = await openPrompt()
    const folder = await within(prompt).findByLabelText('Download folder')
    await waitFor(() => expect(folder).toHaveValue('D:\\chips'))
    fireEvent.change(folder, { target: { value: 'E:\\results\\run1' } })
    expect(prompt).toHaveTextContent(/Saved as a copy in this folder/)
    m.jobs.mockClear()
    fireEvent.click(within(prompt).getByRole('button', { name: /Download$/ }))
    await waitFor(() => expect(m.fetch).toHaveBeenCalledWith('j1', 'E:\\results\\run1'))
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(false))
    expect(screen.queryByTestId('download-prompt')).not.toBeInTheDocument()
  })

  it('a folder that already holds an earlier download asks "replace?" first; Replace then downloads', async () => {
    const old = [{ name: 'chipA.aedtresults', path: 'D:\\chips\\chipA.aedtresults', kind: 'results', bytes: 2 * 1024 ** 3, modified: 1700000000 },
                 { name: 'chipA.aedt', path: 'D:\\chips\\chipA.aedt', kind: 'project', bytes: 5000, modified: 1700000000 }]
    const prompt = await openPrompt()
    await waitFor(() => expect(within(prompt).getByLabelText('Download folder')).toHaveValue('D:\\chips'))
    m.fetchInfo.mockResolvedValueOnce({ bytes: 1, remote_path: 'r', default_dir: 'D:\\chips', name: 'chipA', existing: old })
    fireEvent.click(within(prompt).getByRole('button', { name: /Download$/ }))
    const ask = await within(prompt).findByRole('alertdialog', { name: 'Replace existing files?' })
    expect(ask).toHaveTextContent('chipA.aedtresults (2.0 GB')
    expect(ask).toHaveTextContent('chipA.aedt (4.9 KB')
    expect(m.fetchInfo).toHaveBeenLastCalledWith('j1', 'D:\\chips') // looked at the chosen folder, not copied yet
    expect(m.fetch).not.toHaveBeenCalled()
    expect(within(prompt).getByRole('button', { name: /Download$/ })).toBeDisabled() // answer the question first
    fireEvent.click(within(ask).getByRole('button', { name: 'Replace' }))
    await waitFor(() => expect(m.fetch).toHaveBeenCalledWith('j1', 'D:\\chips'))
    expect(screen.queryByTestId('download-prompt')).not.toBeInTheDocument()
  })

  it('"Choose another folder" opens the folder dialog; a new folder with nothing in it downloads without asking', async () => {
    const old = [{ name: 'chipA.aedt', path: 'D:\\chips\\chipA.aedt', kind: 'project', bytes: 10, modified: 1700000000 }]
    m.pickFolder.mockResolvedValue({ path: 'F:\\fresh' })
    const prompt = await openPrompt()
    await waitFor(() => expect(within(prompt).getByLabelText('Download folder')).toHaveValue('D:\\chips'))
    m.fetchInfo.mockResolvedValueOnce({ bytes: 1, remote_path: 'r', default_dir: 'D:\\chips', name: 'chipA', existing: old })
    fireEvent.click(within(prompt).getByRole('button', { name: /Download$/ }))
    const ask = await within(prompt).findByRole('alertdialog')
    fireEvent.click(within(ask).getByRole('button', { name: /Choose another folder/ }))
    await waitFor(() => expect(within(prompt).getByLabelText('Download folder')).toHaveValue('F:\\fresh'))
    expect(within(prompt).queryByRole('alertdialog')).toBeNull() // the question belonged to the old folder
    m.fetchInfo.mockResolvedValueOnce({ bytes: 1, remote_path: 'r', default_dir: 'D:\\chips', name: 'chipA', existing: [] })
    fireEvent.click(within(prompt).getByRole('button', { name: /Download$/ }))
    await waitFor(() => expect(m.fetch).toHaveBeenCalledWith('j1', 'F:\\fresh'))
  })

  it('Browse fills the folder from the native dialog; Cancel closes the prompt without downloading', async () => {
    m.pickFolder.mockResolvedValue({ path: 'F:\\big_disk' })
    const prompt = await openPrompt()
    await waitFor(() => expect(within(prompt).getByLabelText('Download folder')).toHaveValue('D:\\chips'))
    fireEvent.click(within(prompt).getByRole('button', { name: /Browse/ }))
    await waitFor(() => expect(within(prompt).getByLabelText('Download folder')).toHaveValue('F:\\big_disk'))
    expect(m.pickFolder).toHaveBeenCalledWith('D:\\chips')
    fireEvent.click(within(prompt).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('download-prompt')).not.toBeInTheDocument()
    expect(m.fetch).not.toHaveBeenCalled()
  })

  it('an unreadable size is said so (the download is still possible); a failed lookup shows the error', async () => {
    m.fetchInfo.mockResolvedValueOnce({ bytes: null, remote_path: '/r/x.aedtresults', default_dir: 'D:\\chips', name: 'x' })
    const prompt = await openPrompt()
    expect(await within(prompt).findByText('could not be read')).toBeInTheDocument()
    expect(within(prompt).getByRole('button', { name: /Download$/ })).toBeEnabled()
    fireEvent.click(within(prompt).getByRole('button', { name: 'Cancel' }))
    m.fetchInfo.mockRejectedValueOnce(new Error('400 The job has no remote folder.'))
    fireEvent.click(btn('chipA', 'Download the results (asks where first)'))
    expect(await screen.findByText('The job has no remote folder.')).toBeInTheDocument()
    expect(within(screen.getByTestId('download-prompt')).getByRole('button', { name: /Download$/ })).toBeDisabled()
  })

  it('a finished download shows the final size and the folder it went to', async () => {
    m.jobs.mockResolvedValue([
      job({ fetch: { state: 'done', done_bytes: 1536 * 1024 * 1024, dest_dir: 'E:\\results\\run1',
                     message: 'Downloaded 1.5 GB to E:\\results\\run1\\chipA.aedtresults' } }),
    ])
    renderHpc()
    await screen.findByText('chipA', { selector: 'td' })
    const cell = cells('chipA')[5]
    expect(within(cell).getByText('done · 1.5 GB')).toHaveClass('ok')
    expect(cell).toHaveTextContent('saved in E:\\results\\run1')
  })

  it('a running download shows 1 GB / 8 GB (ETA ...) and a stop button that stops it', async () => {
    const GB = 1024 ** 3
    m.jobs.mockResolvedValue([job({ state: 'COMPLETED', fetch: { state: 'running', done_bytes: GB, total_bytes: 8 * GB, started_at: Date.now() / 1000 - 100 } })])
    renderHpc()
    const cell = await screen.findByText(/^downloading 1\.0 GB \/ 8\.0 GB \(ETA 1[12]m \d\ds\)$/)
    expect(cell).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Stop the download' }))
    await waitFor(() => expect(m.cancelFetch).toHaveBeenCalledWith('j1'))
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(true))
  })

  it('a stopped download says so and offers no stop button', async () => {
    m.jobs.mockResolvedValue([job({ fetch: { state: 'cancelled', done_bytes: 5, message: 'Download stopped' } })])
    renderHpc()
    expect(await screen.findByText('canceled', { selector: '.hpc-state' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop the download' })).toBeNull()
    expect(screen.queryByText(/saving to/)).toBeNull()
  })

  it('cancel runs scancel and reloads the list from Slurm (refresh)', async () => {
    m.jobs.mockResolvedValue([job({ state: 'PENDING' })])
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    fireEvent.click(btn('chipA', /scancel; asks first/))
    await waitFor(() => expect(m.cancel).toHaveBeenCalledWith('j1'))
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(true))
  })

  it('forget removes a finished job from the list', async () => {
    m.jobs.mockResolvedValueOnce([job({ state: 'FAILED' })]).mockResolvedValue([])
    renderHpc()
    await screen.findByText('chipA', { selector: 'td' })
    fireEvent.click(btn('chipA', 'Remove from this list (files are not touched)'))
    await waitFor(() => expect(m.forget).toHaveBeenCalledWith('j1'))
    expect(await screen.findByText('No HPC jobs yet.')).toBeInTheDocument()
  })

  it('an action error goes to the banner', async () => {
    m.jobs.mockResolvedValue([job({ state: 'RUNNING' })])
    m.cancel.mockRejectedValue(new Error('500 scancel: Invalid job id'))
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    fireEvent.click(btn('chipA', /scancel; asks first/))
    expect(await screen.findByText('scancel: Invalid job id')).toBeInTheDocument()
  })

  it('Refresh asks Slurm for the current states; a failure shows in the banner', async () => {
    renderHpc()
    login()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled())
    m.jobs.mockRejectedValueOnce(new Error('503 Not connected'))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }))
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(true))
    expect(await screen.findByText('Not connected')).toBeInTheDocument()
  })

  it('a failing first load of the list is silent', async () => {
    m.jobs.mockRejectedValue(new Error('500 down'))
    renderHpc()
    await waitFor(() => expect(m.jobs).toHaveBeenCalled())
    expect(screen.queryByText('down')).toBeNull()
    expect(screen.getByText('No HPC jobs yet.')).toBeInTheDocument()
  })
})

describe('queue wait (gray, under the state)', () => {
  const NOW = 1_700_000_000_000
  beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(NOW))

  it('a pending job says how long it has been waiting; a started job how long it waited; unknown stays blank', async () => {
    m.jobs.mockResolvedValue([
      job({ id: 'a', name: 'pending', state: 'PENDING', slurm_id: '7', elapsed: null, queued_at: NOW / 1000 - 725, opts: { time: '1-00:00:00' } }),
      job({ id: 'b', name: 'running', state: 'RUNNING', wait_s: 3600, opts: { time: '08:00:00' } }),
      job({ id: 'c', name: 'done', state: 'COMPLETED', wait_s: 45 }),
      job({ id: 'd', name: 'old', state: 'COMPLETED' }), // a record without a recorded wait
      job({ id: 'e', name: 'upload', state: 'UPLOADING', slurm_id: null, submitted_at: NOW / 1000 - 30 }),
    ])
    renderHpc()
    await screen.findByText('pending', { selector: 'td' })
    const wait = (name) => within(cells(name)[2]).queryByTestId('queue-wait')
    expect(wait('pending')).toHaveTextContent('waiting 12m 05s · requested 1-00:00:00')
    expect(wait('pending')).toHaveClass('muted') // gray
    expect(wait('running')).toHaveTextContent('waited 1h 00m · requested 08:00:00') // and how long the allocation was asked for
    expect(wait('done')).toHaveTextContent('waited 45s')
    expect(wait('old')).toBeNull()
    expect(wait('upload')).toBeNull() // still uploading: not queued yet
  })

  it('a stored record without queued_at counts from the submit time', async () => {
    m.jobs.mockResolvedValue([job({ state: 'PENDING', elapsed: null, submitted_at: NOW / 1000 - 3900 })])
    renderHpc()
    expect(await screen.findByText('waiting 1h 05m')).toBeInTheDocument()
  })
})

describe('polling', () => {
  // Only the intervals are faked: the 5 s poll is stepped by hand, promises
  // and RTL's waitFor keep working on real time.
  beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }))

  async function pollsAfterFiveSeconds() {
    m.jobs.mockClear()
    await act(async () => vi.advanceTimersByTime(5000))
    return m.jobs.mock.calls.length
  }

  // The poll interval is set (and cleared) by an effect that runs after the render showing the job's state; on a loaded
  // machine it can lag that render. Wait until the page has `n` intervals before stepping the clock. (Not with waitFor:
  // its re-check runs on the faked setInterval, so only a DOM change would wake it, and setting an interval is none.)
  async function intervals(n) {
    for (let i = 0; i < 500 && vi.getTimerCount() !== n; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
    expect(vi.getTimerCount()).toBe(n)
  }

  it('polls every 5 s while a job is still running, and stops once all are final', async () => {
    m.jobs.mockResolvedValue([job({ state: 'RUNNING' })])
    renderHpc()
    await screen.findByText('RUNNING')
    await intervals(1)
    expect(await pollsAfterFiveSeconds()).toBe(1)
    expect(m.jobs).toHaveBeenCalledWith(false)
    m.jobs.mockResolvedValue([job({ state: 'COMPLETED' })])
    expect(await pollsAfterFiveSeconds()).toBe(1)
    await screen.findByText('COMPLETED')
    await intervals(0)
    expect(await pollsAfterFiveSeconds()).toBe(0)
  })

  it('the waiting time of a pending job keeps counting (every 5 s) without asking Slurm again', async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    m.jobs.mockResolvedValue([job({ state: 'PENDING', elapsed: null, queued_at: now / 1000 - 60 })])
    renderHpc()
    expect(await screen.findByText('waiting 1m 00s')).toBeInTheDocument()
    // both 5 s intervals (clock tick, job poll) are set by effects after that render: wait for them before stepping
    await intervals(2)
    now += 65_000
    await act(async () => vi.advanceTimersByTime(5000))
    expect(await screen.findByText('waiting 2m 05s')).toBeInTheDocument()
  })

  it('keeps polling a finished job while its results are downloading', async () => {
    m.jobs.mockResolvedValue([job({ fetch: { state: 'running', done_bytes: 1 } })])
    renderHpc()
    await screen.findByText(/downloading/)
    await intervals(2) // the job poll and the clock tick of the download
    expect(await pollsAfterFiveSeconds()).toBe(1)
  })

  it('does not poll when every job is final', async () => {
    m.jobs.mockResolvedValue([job({ state: 'CANCELLED', fetch: { state: 'done' } })])
    renderHpc()
    await screen.findByText('CANCELED')
    expect(await pollsAfterFiveSeconds()).toBe(0)
  })
})

describe('canceling a job asks first', () => {
  it('No keeps the job running; the question names the job and its Slurm id', async () => {
    window.confirm.mockReturnValueOnce(false)
    m.jobs.mockResolvedValue([job({ state: 'PENDING' })])
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    fireEvent.click(btn('chipA', /scancel; asks first/))
    expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/Cancel .*chipA.*Slurm job.*1001/s))
    expect(m.cancel).not.toHaveBeenCalled()
  })
})
