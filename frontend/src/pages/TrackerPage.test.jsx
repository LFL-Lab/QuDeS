import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TrackerPage, { duration } from './TrackerPage.jsx'

// Simulation Tracker: Unsaved runs (every run, kept 30 days, each with its Save button) and the saved simulations by
// design (full or results only), each opening beside the table.
const CATS = { schematic: 'Schematic', estimate: 'Fast estimate', em: 'Full EM', post: 'Post-processing' }
const now = Date.now() / 1000
const INFO = { designs: [{ name: 'ChipA', saved: 1, last_at: now - 60 }], unsaved: 2, running: 0, run_designs: ['ChipA', 'Qubit_A'],
  pinned: null, categories: CATS, retention_days: 30 }
const RUNS = [
  { id: 'r1', kind: 'estimate.surface-loss', label: 'Surface loss (analytic)', category: 'estimate', design: { name: 'ChipA' }, status: 'done',
    started_at: now - 3600, elapsed_s: 1.25, headline: [{ key: 'matrix.c_ff', value: 81.234567 }], saved: [], expires_at: now + 29.9 * 86400 },
  { id: 'r2', kind: 'schematic.scq.spectrum', label: 'Spectrum (scqubits)', category: 'schematic', design: { name: 'Qubit_A' }, status: 'failed',
    started_at: now - 7200, elapsed_s: 0.2, error: 'did not converge\nmore', headline: [], saved: [], expires_at: now + 29 * 86400 },
]
const SAVED = [{ id: 's1', design: 'ChipA', title: 'gap sweep 1', notes: 'first pass', mode: 'full', state: 'done', saved_at: now - 60,
  total_bytes: 2.5e9, run: { label: 'AEDT build / solve', category: 'em', kind: 'em.aedt', started_at: now - 9000, status: 'done' },
  results: [{ key: 'f_ghz', type: 'number', preview: '6.123' }], folder: 'D:/t/saved/ChipA/s1' }]
const SAVED_ONE = { ...SAVED[0], result_values: { f_ghz: 6.123 }, inputs: { req: { settings: { solver: 'eigenmode' } } },
  files: [{ src: 'D:/sims/q.aedt', dest: 'files/q.aedt' }], snapshots: ['script.py'] }

let fetchMock
const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, statusText: 'x', json: () => Promise.resolve(body) })

beforeEach(() => {
  fetchMock = vi.fn((url, opts = {}) => {
    const u = String(url)
    if (u === '/api/tracker/designs') return json(INFO)
    if (u === '/api/tracker/runs') return json(RUNS)
    if (u === '/api/tracker/pin') return json({ pinned: JSON.parse(opts.body).name })
    if (u === '/api/tracker/saved') return json(SAVED)
    if (u === '/api/tracker/saved/s1' && opts.method === 'PATCH') return json({ ...SAVED_ONE, ...JSON.parse(opts.body) })
    if (u === '/api/tracker/saved/s1') return json(SAVED_ONE)
    if (u === '/api/tracker/saved/s1/snapshot/script.py') return json({ name: 'script.py', text: 'print("chip")' })
    if (u === '/api/tracker/runs/r1') return json({ ...RUNS[0], inputs: { req: { method: 'analytic' } }, raw_files: ['D:/sims/cap'], snapshots: {} })
    if (u === '/api/tracker/runs/r1/save-preview') return json({ run: RUNS[0], candidates: [], files: [], full_bytes: 0, warnings: [], saved: [] })
    return json({})
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const page = (path = '/tracker') => render(<MemoryRouter initialEntries={[path]}><TrackerPage /></MemoryRouter>)
const unsaved = () => screen.getByRole('table', { name: 'Unsaved runs' })

describe('TrackerPage', () => {
  it('opens on the unsaved runs: key results, failures, days left', async () => {
    page()
    await waitFor(() => expect(within(unsaved()).getAllByRole('row')).toHaveLength(3))
    expect(within(unsaved()).getByText('81.235')).toBeInTheDocument()
    expect(within(unsaved()).getByText('did not converge')).toBeInTheDocument()
    expect(within(unsaved()).getByText('30 d')).toBeInTheDocument()
    expect(screen.getByText(/deleted after 30 days unless you save it/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Schematic/ }))
    expect(within(unsaved()).getAllByRole('row')).toHaveLength(2)
  })

  it('opens an unsaved run and saves it from there', async () => {
    page()
    await waitFor(() => expect(within(unsaved()).getAllByRole('row')).toHaveLength(3))
    fireEvent.click(within(unsaved()).getByText('Surface loss (analytic)'))
    const detail = await screen.findByRole('complementary', { name: 'Run details' })
    expect(within(detail).getByText('D:/sims/cap')).toBeInTheDocument()
    fireEvent.click(within(detail).getByRole('button', { name: /Save simulation results/ }))
    expect(await screen.findByRole('dialog', { name: 'Save simulation results' })).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/tracker/runs/r1/save-preview', expect.anything())
  })

  it('lists the saved simulations of a design and opens one', async () => {
    page()
    const side = screen.getByRole('complementary', { name: 'Designs' })
    fireEvent.click(await within(side).findByRole('button', { name: /ChipA/ }))
    const table = screen.getByRole('table', { name: 'Saved simulations' })
    expect(within(table).getByText('gap sweep 1')).toBeInTheDocument()
    expect(within(table).getByText('Full')).toBeInTheDocument()
    expect(within(table).getByText('2.5 GB')).toBeInTheDocument()
    fireEvent.click(within(table).getByText('gap sweep 1'))
    const detail = await screen.findByRole('complementary', { name: 'Saved simulation' })
    expect(within(detail).getByText('6.123')).toBeInTheDocument()
    expect(within(detail).getByText('files/q.aedt')).toBeInTheDocument()
    fireEvent.click(within(detail).getByRole('button', { name: 'Show the Simulate script' }))
    expect(await within(detail).findByText('print("chip")')).toBeInTheDocument()
    const notes = within(detail).getByRole('textbox', { name: 'Notes' })
    fireEvent.change(notes, { target: { value: 'checked' } })
    fireEvent.blur(notes)
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/tracker/saved/s1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ notes: 'checked' }) })),
    )
  })

  it('opens a saved simulation named in the address (the Save dialog links to it)', async () => {
    page('/tracker?saved=s1')
    expect(await screen.findByRole('complementary', { name: 'Saved simulation' })).toBeInTheDocument()
  })

  it('opens a saved simulation linked from a Save dialog while already on the Tracker', async () => {
    render(
      <MemoryRouter initialEntries={['/tracker']}>
        <TrackerPage />
        <Link to="/tracker?saved=s1">Open it in the Simulation Tracker</Link>
      </MemoryRouter>,
    )
    await waitFor(() => expect(within(unsaved()).getAllByRole('row')).toHaveLength(3))
    fireEvent.click(screen.getByRole('link', { name: 'Open it in the Simulation Tracker' }))
    expect(await screen.findByRole('complementary', { name: 'Saved simulation' })).toBeInTheDocument()
    expect(screen.getByRole('table', { name: 'Saved simulations' })).toBeInTheDocument()
  })

  it('pins a design', async () => {
    page()
    fireEvent.change(await screen.findByRole('combobox', { name: 'Design to pin' }), { target: { value: 'Qubit_A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    expect(await screen.findByRole('button', { name: 'Unpin Qubit_A' })).toBeInTheDocument()
  })

  it('marks the runs the assistant started and shows them alone', async () => {
    const mine = [{ ...RUNS[0], id: 'r3', label: 'Transmon design', category: 'estimate', actor: 'assistant' }, ...RUNS]
    fetchMock.mockImplementation((url) => (String(url) === '/api/tracker/runs' ? json(mine) : String(url) === '/api/tracker/designs' ? json(INFO) : json([])))
    page()
    await waitFor(() => expect(within(unsaved()).getAllByRole('row')).toHaveLength(4))
    const row = within(unsaved()).getByText('Transmon design').closest('tr')
    expect(within(row).getByTitle("Run by the sidebar assistant through the app's tools")).toHaveTextContent('Assistant')
    fireEvent.change(screen.getByRole('combobox', { name: 'Run by' }), { target: { value: 'assistant' } })
    expect(within(unsaved()).getAllByRole('row')).toHaveLength(2)
    fireEvent.change(screen.getByRole('combobox', { name: 'Run by' }), { target: { value: 'user' } })
    expect(within(unsaved()).getAllByRole('row')).toHaveLength(3)
  })

  it('writes durations readably', () => {
    expect(duration(0.25)).toBe('250 ms')
    expect(duration(3.21)).toBe('3.2 s')
    expect(duration(125)).toBe('2 min 5 s')
    expect(duration(7300)).toBe('2 h 2 min')
    expect(duration(119.6)).toBe('2 min 0 s')
    expect(duration(7170)).toBe('2 h 0 min')
  })
})

describe('TrackerPage: an open run that finishes', () => {
  it('reads the run again when its row changes from running to done', async () => {
    let status = 'running'
    const base = fetchMock.getMockImplementation()
    fetchMock.mockImplementation((url, opts) => {
      if (String(url) === '/api/tracker/runs') return json([{ ...RUNS[0], status }, RUNS[1]])
      return base(url, opts)
    })
    page()
    await waitFor(() => expect(within(unsaved()).getAllByRole('row')).toHaveLength(3))
    fireEvent.click(within(unsaved()).getByText('Surface loss (analytic)'))
    await screen.findByRole('complementary', { name: 'Run details' })
    const reads = () => fetchMock.mock.calls.filter(([u]) => String(u) === '/api/tracker/runs/r1').length
    expect(reads()).toBe(1)
    status = 'done'
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    await waitFor(() => expect(reads()).toBe(2))
  })
})
