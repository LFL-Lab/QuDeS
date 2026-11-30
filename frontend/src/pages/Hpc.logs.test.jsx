// The HPC page: a job's Slurm output files (slurm-<id>.out and slurm-<id>.err).
//
// The log button of a job (first icon in its row) opens both files under the
// job - the last 200 lines of each, from GET /hpc/jobs/<id>/log
// {log, err, out_path, err_path}; press it again to hide them.
//   - err is null when the job has no .err file (then stderr is in the .out): a note says so. An existing
//     but empty file shows "(empty)".
//   - The Jobs Refresh button re-reads every OPEN log (along with the job
//     states). Closed logs are not read. Nothing else re-reads them: the 5 s
//     job poll does not.
//   - A log box follows the end of the file while you are at its bottom and
//     stays where you scrolled to when you read further up.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { login, mockHpcApi, renderHpc } from '../test-utils/hpcPage.jsx'

vi.mock('../components/HpcTerminal.jsx', () => ({ default: () => <div data-testid="terminal" /> }))

const job = (over) => ({
  id: 'j1', name: 'chipA', slurm_id: '1001', state: 'RUNNING', elapsed: '00:41:28', submitted_at: 1700000000,
  local_aedt: 'D:\\chips\\chipA.aedt', user: 'alice', host: 'login.cluster.edu', remote_dir: '/scratch/alice/aedt_runs/chipA_1',
  fetch: null, message: '', ...over,
})
const files = (id, out = 'solver started', err = '', over = {}) => ({
  log: out, err, out_path: `/scratch/alice/aedt_runs/${id}/slurm-1001.out`, err_path: `/scratch/alice/aedt_runs/${id}/slurm-1001.err`, ...over,
})

const row = (name) => screen.getByText(name, { selector: 'td' }).closest('tr')
const logBtn = (name) => within(row(name)).getByRole('button', { name: /the Slurm log/ })
const refresh = () => screen.getByRole('button', { name: 'Refresh', exact: true })
const boxes = (name) => [...row(name).querySelectorAll('pre.hpc-log')].map((p) => p.textContent)

let m
beforeEach(() => {
  localStorage.clear()
  m = mockHpcApi()
  m.jobs.mockResolvedValue([job(), job({ id: 'j2', name: 'chipB', slurm_id: '1002' })])
  m.log.mockImplementation(async (id) => files(id))
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function open() {
  renderHpc()
  login()
  await screen.findByText('chipA', { selector: 'td' })
}

describe('showing the out and err files', () => {
  it('opens both files under the job, each titled with its file name', async () => {
    m.log.mockImplementation(async () => files('chipA_1', 'ANSYS started\nsolving', 'Warning: slow mesh'))
    await open()
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(boxes('chipA')).toEqual(['ANSYS started\nsolving', 'Warning: slow mesh']))
    const titles = [...row('chipA').querySelectorAll('.hpc-logtitle')].map((t) => t.textContent)
    expect(titles).toEqual(['slurm-1001.out', 'slurm-1001.err'])
    expect(row('chipA').querySelector('pre.hpc-log-err')).toHaveTextContent('Warning: slow mesh') // the err box is marked
    expect(m.log).toHaveBeenCalledWith('j1')
    expect(within(row('chipB')).queryByTestId('job-logs')).toBeNull() // only this job
  })

  it('an existing but empty file shows "(empty)"', async () => {
    m.log.mockImplementation(async () => files('chipA_1', '', ''))
    await open()
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(boxes('chipA')).toEqual(['(empty)', '(empty)']))
  })

  it('a job without an .err file gets one box and a note that errors are in the .out', async () => {
    m.log.mockImplementation(async () => files('chipA_1', 'everything', null))
    await open()
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(boxes('chipA')).toEqual(['everything']))
    expect(within(row('chipA')).getByText(/No separate \.err file for this job/)).toBeInTheDocument()
  })

  it('says when it was read and how to read it again', async () => {
    await open()
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(boxes('chipA')).toHaveLength(2))
    expect(within(row('chipA')).getByText(/Last 200 lines · read .* · press Refresh to read them again/)).toBeInTheDocument()
  })

  it('the log button toggles: pressed while open, hides the files on the second click', async () => {
    await open()
    expect(logBtn('chipA')).toHaveAttribute('aria-pressed', 'false')
    expect(logBtn('chipA')).toHaveAttribute('title', 'Show the Slurm log')
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(within(row('chipA')).getByTestId('job-logs')).toBeInTheDocument())
    expect(logBtn('chipA')).toHaveAttribute('aria-pressed', 'true')
    expect(logBtn('chipA')).toHaveAttribute('title', 'Hide the Slurm log')
    fireEvent.click(logBtn('chipA'))
    expect(within(row('chipA')).queryByTestId('job-logs')).toBeNull()
    expect(m.log).toHaveBeenCalledTimes(1) // hiding does not read anything
  })

  it('an unreadable log goes to the error banner and nothing opens', async () => {
    m.log.mockRejectedValue(new Error('500 Not connected'))
    await open()
    fireEvent.click(logBtn('chipA'))
    expect(await screen.findByText('Not connected')).toHaveClass('banner-error')
    expect(within(row('chipA')).queryByTestId('job-logs')).toBeNull()
  })
})

describe('Refresh re-reads the open logs', () => {
  it('reads again every open log (and only those), together with the job states', async () => {
    const out = { j1: 'line 1', j2: 'other' }
    m.log.mockImplementation(async (id) => files(id, out[id]))
    m.jobs.mockResolvedValue([job(), job({ id: 'j2', name: 'chipB', slurm_id: '1002' }), job({ id: 'j3', name: 'chipC', slurm_id: '1003' })])
    await open()
    fireEvent.click(logBtn('chipA'))
    fireEvent.click(logBtn('chipB'))
    await waitFor(() => expect(boxes('chipB')[0]).toBe('other'))
    m.log.mockClear()
    m.jobs.mockClear()
    out.j1 = 'line 1\nline 2\nline 3'
    fireEvent.click(refresh())
    await waitFor(() => expect(boxes('chipA')[0]).toBe('line 1\nline 2\nline 3'))
    expect(m.jobs).toHaveBeenCalledWith(true) // Slurm is asked for the states
    expect(m.log.mock.calls.map((c) => c[0]).sort()).toEqual(['j1', 'j2']) // chipC is closed: not read
  })

  it('with no log open Refresh reads no log', async () => {
    await open()
    m.log.mockClear()
    fireEvent.click(refresh())
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(true))
    expect(m.log).not.toHaveBeenCalled()
  })

  it('a hidden log is not read on Refresh', async () => {
    await open()
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(boxes('chipA')).toHaveLength(2))
    fireEvent.click(logBtn('chipA')) // hide
    m.log.mockClear()
    fireEvent.click(refresh())
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(true))
    expect(m.log).not.toHaveBeenCalled()
  })

  it('the err file appearing later is picked up (an .err that did not exist yet)', async () => {
    m.log.mockImplementation(async () => files('chipA_1', 'started', null))
    await open()
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(boxes('chipA')).toEqual(['started']))
    m.log.mockImplementation(async () => files('chipA_1', 'started\nmore', 'Error: license'))
    fireEvent.click(refresh())
    await waitFor(() => expect(boxes('chipA')).toEqual(['started\nmore', 'Error: license']))
  })

  it('a log that cannot be read on Refresh shows the error; the other logs still update', async () => {
    await open()
    fireEvent.click(logBtn('chipA'))
    fireEvent.click(logBtn('chipB'))
    await waitFor(() => expect(boxes('chipB')).toHaveLength(2))
    m.log.mockImplementation(async (id) => {
      if (id === 'j1') throw new Error('500 ssh channel closed')
      return files(id, 'fresh b')
    })
    fireEvent.click(refresh())
    expect(await screen.findByText('ssh channel closed')).toBeInTheDocument()
    await waitFor(() => expect(boxes('chipB')[0]).toBe('fresh b'))
    expect(boxes('chipA')[0]).toBe('solver started') // the old text stays
  })

  it('the 5 s job poll does not re-read logs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    await open()
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(boxes('chipA')).toHaveLength(2))
    m.log.mockClear()
    m.jobs.mockClear()
    await act(async () => { vi.advanceTimersByTime(5000) })
    await waitFor(() => expect(m.jobs).toHaveBeenCalled()) // the running job is polled ...
    await act(async () => { vi.advanceTimersByTime(60_000) })
    expect(m.log).not.toHaveBeenCalled() // ... its logs are not
  })
})

describe('following the end of the log', () => {
  // jsdom has no layout: give the <pre> a scroll geometry and record scrollTop.
  function geometry(pre, { scrollHeight = 1000, clientHeight = 100 } = {}) {
    let top = 0
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(pre, 'clientHeight', { configurable: true, get: () => clientHeight })
    Object.defineProperty(pre, 'scrollTop', { configurable: true, get: () => top, set: (v) => { top = v } })
  }

  async function openWith() {
    let out = 'first'
    m.log.mockImplementation(async () => files('chipA_1', out, ''))
    await open()
    fireEvent.click(logBtn('chipA'))
    await waitFor(() => expect(boxes('chipA')).toHaveLength(2))
    const pre = row('chipA').querySelector('pre.hpc-log')
    geometry(pre)
    return { pre, setOut: (v) => { out = v } }
  }

  it('a box scrolled to its bottom jumps to the new end when the log grows', async () => {
    const { pre, setOut } = await openWith()
    pre.scrollTop = 900 // bottom (scrollHeight 1000 - clientHeight 100)
    fireEvent.scroll(pre)
    setOut('first\nsecond')
    fireEvent.click(refresh())
    await waitFor(() => expect(boxes('chipA')[0]).toBe('first\nsecond'))
    expect(pre.scrollTop).toBe(1000)
  })

  it('a box the user scrolled up in stays where it is', async () => {
    const { pre, setOut } = await openWith()
    pre.scrollTop = 120 // reading further up
    fireEvent.scroll(pre)
    setOut('first\nsecond')
    fireEvent.click(refresh())
    await waitFor(() => expect(boxes('chipA')[0]).toBe('first\nsecond'))
    expect(pre.scrollTop).toBe(120)
  })
})
