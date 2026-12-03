import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import Sidebar from './Sidebar.jsx'
import ReportDialog from './ReportDialog.jsx'

// Report dialog: who / project / description (no length limit), files and folders picked with native dialogs, items
// over 1 GB left out unless "Include anyway" is ticked, and the local queue with its reason and "Sync now".
const GB = 1024 ** 3
const small = { path: 'D:/p/a.txt', name: 'a.txt', exists: true, is_dir: false, bytes: 5, files: 1, large: false, big_children: [] }
const big = {
  path: 'D:/p/run.aedtresults', name: 'run.aedtresults', exists: true, is_dir: true, bytes: 3 * GB, files: 40, large: true,
  big_children: [{ name: 'solve.bin', bytes: 2.5 * GB }],
}

const PREVIEW = {
  ready: true, status: 'review', issues_repo: 'lab/app', issues_private: false, attachments_repo: 'lab/private-files',
  upload: true, title: '[Bug] The viewer crashes', body: '**Reporter:** Ann\n\n## Bug\n\nThe viewer crashes',
  files: [['report.md', 120], ['files/01_a.txt', 5]], more_files: 0, bytes: 125,
  redactions: { 'files/01_a.txt': 1 }, fingerprint: 'fp1',
}

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(api.reports, 'list').mockResolvedValue({ reports: [], sync: { configured: true, reason: null } })
  vi.spyOn(api.reports, 'preview').mockResolvedValue(PREVIEW)
})
afterEach(() => vi.restoreAllMocks())

function fill(name = 'Ann', description = 'The viewer crashes') {
  fireEvent.change(screen.getByLabelText('Name of user'), { target: { value: name } })
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: description } })
}

describe('ReportDialog', () => {
  it('needs a name and a description before Submit is enabled', () => {
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    const submit = screen.getByRole('button', { name: 'Save and review' })
    expect(submit).toBeDisabled()
    fill('Ann', '')
    expect(submit).toBeDisabled()
    fill('Ann', 'x')
    expect(submit).toBeEnabled()
  })

  it('submits the typed fields and remembers the name and project', async () => {
    const create = vi.spyOn(api.reports, 'create').mockResolvedValue({ id: 'r1', items: 0, bytes: 0 })
    render(<ReportDialog kind="feature" onClose={() => {}} />)
    expect(screen.getByRole('heading', { name: 'Request a feature' })).toBeInTheDocument()
    fill('Ann', 'x'.repeat(20000)) // no length limit
    fireEvent.change(screen.getByLabelText('Related project name'), { target: { value: 'chip_a' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and review' }))
    expect(await screen.findByTestId('rpt-sent')).toBeInTheDocument()
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'feature', name: 'Ann', project: 'chip_a' }))
    expect(create.mock.calls[0][0].description).toHaveLength(20000)
    expect(localStorage.getItem('qudes.report.name')).toBe('Ann')
  })

  it('adds files and folders from the native dialogs and removes them again', async () => {
    vi.spyOn(api.reports, 'pickFiles').mockResolvedValue({ paths: [small.path] })
    vi.spyOn(api.reports, 'pickFolder').mockResolvedValue({ path: big.path })
    const inspect = vi.spyOn(api.reports, 'inspect').mockImplementation(async (paths) => ({
      items: paths.map((p) => (p === small.path ? small : big)),
    }))
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /Add files/ }))
    expect(await screen.findByText('a.txt')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add folder/ }))
    expect(await screen.findByText('run.aedtresults')).toBeInTheDocument()
    expect(inspect).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.txt' }))
    await waitFor(() => expect(screen.queryByText('a.txt')).not.toBeInTheDocument())
  })

  it('leaves a 1 GB+ item out until the user ticks "Include anyway"', async () => {
    vi.spyOn(api.reports, 'pickFolder').mockResolvedValue({ path: big.path })
    vi.spyOn(api.reports, 'inspect').mockResolvedValue({ items: [big] })
    const create = vi.spyOn(api.reports, 'create').mockResolvedValue({ id: 'r1', items: 1, bytes: 3 * GB })
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /Add folder/ }))
    await screen.findByText(/Over 1 GB/)
    expect(screen.getByText(/solve\.bin: 2\.5 GB/)).toBeInTheDocument()
    expect(screen.getByText(/Not included: run\.aedtresults/)).toBeInTheDocument()
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Save and review' }))
    await screen.findByTestId('rpt-sent')
    expect(create.mock.calls[0][0].items).toEqual([]) // left out
  })

  it('sends a confirmed large item with include_large', async () => {
    vi.spyOn(api.reports, 'pickFolder').mockResolvedValue({ path: big.path })
    vi.spyOn(api.reports, 'inspect').mockResolvedValue({ items: [big] })
    const create = vi.spyOn(api.reports, 'create').mockResolvedValue({ id: 'r1', items: 1, bytes: 3 * GB })
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /Add folder/ }))
    fireEvent.click(await screen.findByLabelText(/Include anyway/))
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Save and review' }))
    await screen.findByTestId('rpt-sent')
    expect(create.mock.calls[0][0].items).toEqual([{ path: big.path, include_large: true }])
  })

  it('shows what is waiting in the queue and why, with a Sync now button', async () => {
    api.reports.list.mockResolvedValue({
      reports: [{ id: 'r1', status: 'pending', error: 'Cannot reach GitHub' }],
      sync: { configured: true, reason: null },
    })
    const sync = vi.spyOn(api.reports, 'sync').mockResolvedValue({ synced: 0, pending: 1, error: 'Cannot reach GitHub' })
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    const queue = await screen.findByTestId('rpt-queue')
    expect(queue).toHaveTextContent('1 report waiting to be sent: Cannot reach GitHub')
    fireEvent.click(within(queue).getByRole('button', { name: /Sync now/ }))
    await waitFor(() => expect(sync).toHaveBeenCalled())
  })

  it('saves first, then shows exactly what would be sent and where; nothing is sent until Send', async () => {
    vi.spyOn(api.reports, 'create').mockResolvedValue({ id: 'r1', items: 1, bytes: 5 })
    const send = vi.spyOn(api.reports, 'send').mockResolvedValue({ id: 'r1', status: 'pending' })
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Save and review' }))
    const review = await screen.findByTestId('rpt-review')
    expect(await within(review).findByText(/opened in lab\/app \(public: anyone can read it\)/)).toBeInTheDocument()
    expect(within(review).getByText(/uploaded to the private repository lab\/private-files/)).toBeInTheDocument()
    expect(within(review).getByText(/Credentials replaced by \[REDACTED\]: files\/01_a\.txt \(1\)/)).toBeInTheDocument()
    expect(within(review).getByText(/## Bug/)).toBeInTheDocument()
    expect(send).not.toHaveBeenCalled()
    fireEvent.click(within(review).getByRole('button', { name: /Send to GitHub/ }))
    await waitFor(() => expect(send).toHaveBeenCalledWith('r1', 'fp1'))
    expect(await screen.findByTestId('rpt-done')).toBeInTheDocument()
  })

  it('says when files stay on this computer', async () => {
    api.reports.preview.mockResolvedValue({ ...PREVIEW, upload: false, files: [], attachments_repo: 'lab/app' })
    vi.spyOn(api.reports, 'create').mockResolvedValue({ id: 'r1', items: 1, bytes: 5 })
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Save and review' }))
    expect(await screen.findByText(/No files are uploaded: any attachments stay on this computer \(lab\/app is not private\)/))
      .toBeInTheDocument()
  })

  it('a report that is not ready cannot be sent; a refused send shows why and stays in review', async () => {
    api.reports.preview.mockResolvedValueOnce({ ready: false, status: 'review', reason: 'No GitHub token' })
    vi.spyOn(api.reports, 'create').mockResolvedValue({ id: 'r1', items: 0, bytes: 0 })
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Save and review' }))
    expect(await screen.findByText(/Not ready to send: No GitHub token/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Send to GitHub/ })).toBeDisabled()
  })

  it('a send refused because the report changed shows why and stays in review', async () => {
    vi.spyOn(api.reports, 'create').mockResolvedValue({ id: 'r1', items: 0, bytes: 0 })
    vi.spyOn(api.reports, 'send').mockRejectedValue(new Error('409 The report or where it goes changed'))
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Save and review' }))
    await screen.findByText(/opened in lab\/app/) // the preview is in: Send is enabled
    fireEvent.click(screen.getByRole('button', { name: /Send to GitHub/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('changed')
    expect(screen.getByTestId('rpt-review')).toBeInTheDocument()
  })

  it('reviews a report kept for later from the queue line, and deletes it', async () => {
    api.reports.list.mockResolvedValue({ reports: [{ id: 'r7', status: 'review' }], sync: { configured: true, reason: null } })
    const remove = vi.spyOn(api.reports, 'remove').mockResolvedValue({ ok: true })
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    const line = await screen.findByTestId('rpt-to-review')
    expect(line).toHaveTextContent('1 report saved here, not sent')
    fireEvent.click(within(line).getByRole('button', { name: 'Review' }))
    await screen.findByTestId('rpt-review')
    expect(api.reports.preview).toHaveBeenCalledWith('r7')
    fireEvent.click(screen.getByRole('button', { name: 'Delete report' }))
    await waitFor(() => expect(remove).toHaveBeenCalledWith('r7'))
  })

  it('shows a backend error and keeps the form', async () => {
    vi.spyOn(api.reports, 'create').mockRejectedValue(new Error('400 Describe the problem'))
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Save and review' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Describe the problem')
    expect(screen.getByLabelText('Description')).toHaveValue('The viewer crashes')
  })
})

describe('Sidebar report buttons', () => {
  it('has Report Bug and Request Feature above the theme toggle, the report buttons opening their dialog', () => {
    render(
      <MemoryRouter>
        <Sidebar />
      </MemoryRouter>,
    )
    const footer = document.querySelector('.sidebar-footer')
    const labels = [...footer.querySelectorAll('button')].map((b) => b.textContent)
    expect(labels.slice(0, 5)).toEqual(['Report Bug', 'Request Feature', 'Browser tabs', 'Appearance', expect.stringMatching(/mode$/)])
    fireEvent.click(screen.getByRole('button', { name: 'Request Feature' }))
    expect(screen.getByRole('dialog', { name: 'Request a feature' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
