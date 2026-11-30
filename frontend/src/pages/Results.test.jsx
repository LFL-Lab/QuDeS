import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Results from './Results.jsx'

// Results page: opens an AEDT project, reads what the background export wrote (index -> setup summary -> mesh
// files) and shows it in tabs: S-parameters, convergence (table + plot), mesh (user-ticked objects), mesh
// statistics, profile text. "Export results" starts the export job; nothing here needs AEDT.
const AEDT = 'D:/r/proj.aedt'

const INDEX = {
  exported: true,
  exported_at: 1.8e9,
  project: AEDT,
  designs: [{ name: 'HFSS Design', type: 'HFSS', setups: [{ name: 'Setup1', solved: true }, { name: 'Unsolved', solved: false }] }],
}

const SUMMARY = {
  design: 'HFSS Design',
  setup: 'Setup1',
  exported_at: 1.8e9,
  errors: ['mesh statistics: boom'],
  convergence: {
    raw: 'raw conv',
    tables: [{ title: '', columns: ['Pass', 'Tetrahedra', 'Max Delta S'], rows: [[1, 100, null], [2, 150, 0.02], [3, 210, 0.004]] }],
  },
  mesh_stats: { raw: 'raw ms', tables: [{ title: '', columns: ['Pass', 'Tetrahedra'], rows: [[1, 100], [2, 150]] }] },
  profile: {
    raw: 'raw profile',
    tree: [{ name: 'Setup1 : Last Adaptive', props: { 'Real Time': '00:01:00' }, children: [{ name: 'Mesh', props: { Memory: '1 GB' }, children: [] }] }],
  },
  sparams: [
    {
      name: 'Sweep1',
      freq_ghz: [4, 5, 6],
      traces: [
        { name: 'S(1,1)', re: [0.5, 0.1, 0.5], im: [0, 0, 0] },
        { name: 'S(1,2)', re: [0.1, 0.1, 0.1], im: [0, 0, 0] },
      ],
    },
  ],
  mesh: {
    units: 'mm',
    objects: [
      { name: 'chip', material: 'silicon', file: 'chip.json', triangles: 1, vertices: 3, bbox: [0, 0, 0, 1, 1, 0] },
    ],
  },
}

const MESH = { name: 'chip', vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], triangles: [0, 1, 2], bbox: [0, 0, 0, 1, 1, 0] }

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('Results page', () => {
  let calls
  beforeEach(() => {
    localStorage.clear()
    HTMLCanvasElement.prototype.getContext = () => null // jsdom has no canvas; the mesh view just draws nothing
    calls = []
    globalThis.fetch = vi.fn(async (url, opts) => {
      const u = String(url)
      calls.push({ url: u, body: opts?.body ? JSON.parse(opts.body) : null })
      if (u.includes('/results/jobs/current')) return reply(null)
      if (u.includes('/results/index')) return reply(INDEX)
      if (u.includes('/results/setup')) return reply(SUMMARY)
      if (u.includes('/results/mesh')) return reply(MESH)
      if (u.endsWith('/results/export')) return reply({ id: 'j1', status: 'running', log: ['Starting AEDT'], paths: { aedt: AEDT } })
      if (u.includes('/sim/jobs/j1')) return reply({ id: 'j1', status: 'running', log: [], paths: { aedt: AEDT } })
      return reply({ detail: 'unexpected ' + u }, 500)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  async function openProject() {
    render(<Results />)
    fireEvent.change(screen.getByLabelText('AEDT project'), { target: { value: AEDT } })
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await screen.findByRole('tab', { name: 'Convergence' })
  }

  it('opens a project, lists only solved setups and shows the S-parameters first', async () => {
    await openProject()
    const setup = screen.getByLabelText('Setup')
    expect(within(setup).getAllByRole('option').map((o) => o.textContent)).toEqual(['Setup1'])
    expect(await screen.findByRole('img', { name: /Magnitude \(dB\) versus Frequency/ })).toBeInTheDocument()
    // Reflection traces are plotted by default; the transmission trace is listed but unticked.
    expect(screen.getByRole('checkbox', { name: /S\(1,1\)/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /S\(1,2\)/ })).not.toBeChecked()
    expect(screen.getByText(/Export problem - mesh statistics: boom/)).toBeInTheDocument()
    expect(localStorage.getItem('qudes.results.path')).toBe(AEDT)
  })

  it('convergence: table and a plot of the delta column', async () => {
    await openProject()
    fireEvent.click(screen.getByRole('tab', { name: 'Convergence' }))
    expect(await screen.findByRole('img', { name: /Max Delta S versus Pass/ })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Max Delta S' })).toBeChecked()
    expect(screen.getByRole('cell', { name: '210' })).toBeInTheDocument()
  })

  it('mesh: loads the ticked object lazily', async () => {
    await openProject()
    fireEvent.click(screen.getByRole('tab', { name: 'Mesh' }))
    await waitFor(() => expect(calls.some((c) => c.url.includes('/results/mesh') && c.url.includes('object=chip'))).toBe(true))
    expect(await screen.findByText(/1 object\(s\), 1 triangles/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /chip/ }))
    expect(await screen.findByText(/0 object\(s\), 0 triangles/)).toBeInTheDocument()
  })

  it('mesh statistics and profile tabs', async () => {
    await openProject()
    fireEvent.click(screen.getByRole('tab', { name: 'Mesh statistics' }))
    expect(await screen.findByLabelText('Final pass')).toHaveTextContent('150')
    fireEvent.click(screen.getByRole('tab', { name: 'Profile' }))
    expect(await screen.findByText('raw profile')).toBeInTheDocument() // the profile text as AEDT wrote it
    expect(screen.queryByRole('button', { name: /Collapse|Expand/ })).toBeNull()
  })

  it('Export results starts the export job for the typed project', async () => {
    await openProject()
    expect(screen.queryByRole('checkbox', { name: /Include air/ })).toBeNull() // the air box mesh is always exported
    fireEvent.click(screen.getByRole('button', { name: /Re-export results/ }))
    await screen.findByText(/Export running/)
    const post = calls.find((c) => c.url.endsWith('/results/export'))
    expect(post.body).toEqual({ aedt_path: AEDT })
  })

  it('a project without an export says so', async () => {
    globalThis.fetch = vi.fn(async (url) =>
      String(url).includes('/results/index') ? reply({ exported: false, project: AEDT, designs: [] }) : reply(null),
    )
    render(<Results />)
    fireEvent.change(screen.getByLabelText('AEDT project'), { target: { value: AEDT } })
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByText(/Nothing exported for this project yet/)).toBeInTheDocument()
  })
})
