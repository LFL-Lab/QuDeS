import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SaveSimulationButton, { bytes } from './SaveSimulation.jsx'

// "Save simulation results": finds the page's last run (or a job's), shows what a full save copies and the key results
// to tick, and saves it under a design - full (files copied in the background) or results only.
const PREVIEW = {
  run: { id: 'r9', label: 'AEDT build / solve', status: 'done', started_at: 1.8e9, design: { name: 'ChipA' } },
  candidates: [
    { key: 'modes[0].f_ghz', type: 'number', preview: '6.12', default: true },
    { key: 'trace', type: 'array', preview: '1001 values', default: false },
    { key: 'file:D:/p/r.s2p', type: 'file', label: 'r.s2p', bytes: 40000, preview: '40 kB', default: true },
  ],
  files: [{ path: 'D:/p/q.aedt', folder: false, bytes: 1e6 }, { path: 'D:/p/q.aedtresults', folder: true, bytes: 3.2e9 }],
  full_bytes: 3.201e9,
  warnings: ['q.aedt is open in AEDT (a .lock file exists): close it first for a complete copy.'],
  saved: [],
}

let fetchMock
let PREVIEW_NEXT = null
let latest
const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, statusText: 'x', json: () => Promise.resolve(body) })

beforeEach(() => {
  latest = { id: 'r9', kind: 'em.aedt' }
  let polls = 0
  fetchMock = vi.fn((url, opts = {}) => {
    const u = String(url)
    if (u.startsWith('/api/tracker/runs/latest')) return json(latest)
    if (u === '/api/tracker/runs/r9/save-preview') return json(PREVIEW_NEXT ?? PREVIEW)
    if (u === '/api/tracker/designs') return json({ designs: [{ name: 'ChipA' }], run_designs: ['Qubit_A'], pinned: null })
    if (u === '/api/tracker/runs/r9/save') return json({ id: 's1', design: 'ChipA', mode: JSON.parse(opts.body).mode, state: 'copying', copied_bytes: 0, total_bytes: 3.2e9 })
    if (u === '/api/tracker/saved/s1') return json({ id: 's1', design: 'ChipA', mode: 'full', state: (polls += 1) > 1 ? 'done' : 'copying', copied_bytes: 1e9, total_bytes: 3.2e9 })
    return json({})
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const button = (props = {}) => render(<MemoryRouter><SaveSimulationButton kinds={['em.aedt']} {...props} /></MemoryRouter>)

describe('SaveSimulationButton', () => {
  it('saves the results only with the ticked key results', async () => {
    button()
    fireEvent.click(screen.getByRole('button', { name: /Save simulation results/ }))
    const dlg = await screen.findByRole('dialog', { name: 'Save simulation results' })
    expect(fetchMock).toHaveBeenCalledWith('/api/tracker/runs/latest?kind=em.aedt', expect.anything())
    await waitFor(() => expect(within(dlg).getByRole('combobox', { name: 'Design' })).toHaveValue('ChipA'))
    expect(within(dlg).getByText(/is open in AEDT/)).toBeInTheDocument()
    expect(within(dlg).getByText('3.2 GB')).toBeInTheDocument()
    expect(within(dlg).getByText('2 of 3 ticked')).toBeInTheDocument()
    fireEvent.click(within(dlg).getByRole('checkbox', { name: /trace/ }))
    fireEvent.change(within(dlg).getByRole('textbox', { name: 'Notes' }), { target: { value: 'gap sweep 1' } })
    fireEvent.click(within(dlg).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/tracker/runs/r9/save', expect.anything()))
    const body = JSON.parse(fetchMock.mock.calls.find((c) => c[0] === '/api/tracker/runs/r9/save')[1].body)
    expect(body).toEqual({ mode: 'results', design: 'ChipA', title: 'AEDT build / solve', notes: 'gap sweep 1',
      keys: ['modes[0].f_ghz', 'file:D:/p/r.s2p', 'trace'] })
  })

  it('a full save lists the files and follows the copy', async () => {
    button()
    fireEvent.click(screen.getByRole('button', { name: /Save simulation results/ }))
    const dlg = await screen.findByRole('dialog', { name: 'Save simulation results' })
    await within(dlg).findByText('2 of 3 ticked')
    fireEvent.click(within(dlg).getByRole('radio', { name: /Full/ }))
    expect(within(dlg).getByText('D:/p/q.aedtresults')).toBeInTheDocument()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Save' }))
    expect(await within(dlg).findByText(/Copying the files: 0 B of 3.2 GB/)).toBeInTheDocument()
    expect(await within(dlg).findByText(/Saved under/, {}, { timeout: 3000 })).toBeInTheDocument()
  })

  it('says so when there is no run yet, and an HPC row asks for its job', async () => {
    latest = null
    button({ job: 'abc123', icon: true })
    fireEvent.click(screen.getByRole('button', { name: 'Save simulation results' }))
    expect(await screen.findByText(/No run of this to save yet/)).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/tracker/runs/latest?kind=em.aedt&job=abc123', expect.anything())
  })

  it("a simulation with its own key results lists them by name first, the rest under Other values", async () => {
    PREVIEW_NEXT = {
      ...PREVIEW,
      candidates: [
        { key: 't1_us', label: 'T1 bound', unit: 'µs', type: 'number', preview: '7.67', default: true, defined: true },
        { key: 'interfaces', label: 'Participation and Q per interface', type: 'table', preview: '4 rows', default: true, defined: true },
        { key: 'kind', type: 'text', preview: 'cpw', default: false },
      ],
    }
    button()
    fireEvent.click(screen.getByRole('button', { name: /Save simulation results/ }))
    const dlg = await screen.findByRole('dialog', { name: 'Save simulation results' })
    const named = await within(dlg).findByRole('list', { name: 'Key results' })
    expect(within(named).getByText('T1 bound')).toBeInTheDocument()
    expect(within(named).getByText('7.67 µs')).toBeInTheDocument()
    expect(within(named).getByText('table')).toBeInTheDocument()
    expect(within(dlg).getByText('Other values (1)')).toBeInTheDocument()
    expect(within(dlg).getByRole('checkbox', { name: /^kind/ })).not.toBeChecked()
    PREVIEW_NEXT = null
  })

  it('writes sizes readably', () => {
    expect(bytes(0)).toBe('0 B')
    expect(bytes(950)).toBe('950 B')
    expect(bytes(40000)).toBe('40.0 kB')
    expect(bytes(3.2e9)).toBe('3.2 GB')
  })
})
