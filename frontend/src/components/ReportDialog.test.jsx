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

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(api.reports, 'list').mockResolvedValue({ reports: [], sync: { configured: true, reason: null } })
})
afterEach(() => vi.restoreAllMocks())

function fill(name = 'Ann', description = 'The viewer crashes') {
  fireEvent.change(screen.getByLabelText('Name of user'), { target: { value: name } })
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: description } })
}

describe('ReportDialog', () => {
  it('needs a name and a description before Submit is enabled', () => {
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    const submit = screen.getByRole('button', { name: 'Submit' })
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
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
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
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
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
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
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

  it('shows a backend error and keeps the form', async () => {
    vi.spyOn(api.reports, 'create').mockRejectedValue(new Error('400 Describe the problem'))
    render(<ReportDialog kind="bug" onClose={() => {}} />)
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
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
