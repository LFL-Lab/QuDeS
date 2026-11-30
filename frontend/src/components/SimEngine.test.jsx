import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import designState from '../state/designState.js'
import SimSettings from './SimSettings.jsx'
import { storeThickness } from '../test-utils/processSizes.js'

const DESIGN = {
  units: 'mm',
  chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }],
  layers: [1],
  components: [],
  shapes: [{ id: 0, component: 'Q1', element: 'pad', kind: 'poly', helper: false }],
}

function HpcProbe() {
  const loc = useLocation()
  return <p data-testid="hpc">{loc.search}</p>
}

function renderApp(path = 'engine.py') {
  storeThickness(path) // the substrate and metal thicknesses a user types (illustrative; the app has none)
  return render(
    <MemoryRouter initialEntries={['/simulate']}>
      <Routes>
        <Route path="/simulate" element={<SimSettings design={DESIGN} scriptPath={path} />} />
        <Route path="/hpc" element={<HpcProbe />} />
      </Routes>
    </MemoryRouter>,
  )
}

// The simulation tab's dropdown: picking one builds it and shows its settings.
const simPicker = () => screen.getByRole('combobox', { name: 'Simulation to build' })
const pickSim = (key) => fireEvent.change(simPicker(), { target: { value: key } })
const simOptions = () => Array.from(simPicker().options).map((o) => o.textContent)

function json(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

describe('simulator and run location', () => {
  beforeEach(() => {
    localStorage.clear()
    designState.simTab = 'model'
    designState.simCollapsed = false
  })
  afterEach(() => vi.unstubAllGlobals())

  it('Palace has its own simulation list and its own choice, separate from Ansys', () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(null)))
    renderApp()
    pickSim('eigenmode')
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Model & GDS', 'Simulation', 'Build & results'])
    expect(simOptions()).toEqual(['Electrostatic', 'Magnetostatic', 'Eigenmode', 'Driven', 'Transient', 'Mode analysis'])
    expect(simPicker()).toHaveValue('palace_eigenmode') // Palace default, not carried over
    pickSim('palace_transient')
    fireEvent.click(screen.getByRole('button', { name: 'Ansys' }))
    expect(simOptions()).toContain('HFSS Driven Modal')
    expect(simPicker()).toHaveValue('eigenmode') // Ansys choice untouched
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    expect(simPicker()).toHaveValue('palace_transient')
  })

  it('Palace: runs here or on the HPC, its own simulations with their own settings', () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(null)))
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    // Run here works, so Local is a real choice: it makes Run here the main button, HPC makes Build & send it.
    const local = screen.getByRole('button', { name: 'Local' })
    expect(local).toBeEnabled()
    expect(local).not.toHaveAttribute('title', 'Palace runs on the HPC only')
    expect(local).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Run here/ })).toHaveClass('btn-primary')
    expect(screen.getByRole('button', { name: /Build & send to HPC/ })).not.toHaveClass('btn-primary')
    fireEvent.click(screen.getByRole('button', { name: 'HPC' }))
    expect(screen.getByRole('button', { name: 'HPC' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Build & send to HPC/ })).toHaveClass('btn-primary')
    expect(screen.getByRole('button', { name: /Run here/ })).not.toHaveClass('btn-primary')
    expect(screen.queryByRole('button', { name: /Build & run/ })).toBeNull()
    expect(simOptions()).not.toContain('Q3D')
    pickSim('palace_electrostatic')
    expect(screen.getByLabelText('Finite-element order')).toBeInTheDocument()
    expect(screen.getByLabelText('Send the mesh made on the Mesh page')).toBeInTheDocument()
    expect(screen.queryByLabelText(/Elements across a gap or trace/)).toBeNull() // the mesh settings are the Mesh page's
    pickSim('palace_eigenmode')
    expect(screen.getByLabelText('Number of modes')).toBeInTheDocument()
    pickSim('palace_driven')
    expect(screen.getByLabelText('Stop')).toBeInTheDocument()
    pickSim('palace_transient')
    expect(screen.getByLabelText('Waveform')).toBeInTheDocument()
    // The model tab stays common.
    fireEvent.click(screen.getByRole('tab', { name: 'Model & GDS' }))
    expect(screen.getByLabelText('Top cell name')).toBeInTheDocument()
  })

  it('Palace: the note says where Palace runs and which types can run', () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(null)))
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Build & results' }))
    const note = () => document.querySelector('.sim-palace-note').textContent
    expect(note()).toMatch(/Run here/)
    expect(note()).not.toMatch(/HPC only|never/)
    pickSim('palace_transient')
    // every runnable type is named, not Electrostatic alone
    expect(note()).toMatch(/Electrostatic, Eigenmode, Driven and Mode analysis/)
    pickSim('palace_driven')
    expect(note()).toMatch(/this computer \(Run here\) or on the HPC/)
  })

  it('Palace Run here: a missing local Palace is reported before anything starts', async () => {
    const calls = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        const u = String(url)
        calls.push(u)
        if (u.endsWith('/api/palace/local/available')) return json({ ok: false, detail: 'WSL is not installed on this computer.' })
        if (u.endsWith('/api/palace/local/status')) return json({ state: 'idle', log: [] })
        return json(null)
      }),
    )
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    pickSim('palace_electrostatic')
    fireEvent.click(screen.getByRole('button', { name: /Run here/ }))
    expect(await screen.findByText(/Palace cannot run on this computer: WSL is not installed/)).toBeInTheDocument()
    expect(calls.some((u) => u.endsWith('/api/palace/local/start'))).toBe(false)
  })

  it('Palace Run here: starts once the local Palace is found', async () => {
    const calls = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        const u = String(url)
        calls.push(u)
        if (u.endsWith('/api/palace/local/available')) return json({ ok: true, detail: 'Palace version 0.18.1' })
        if (u.endsWith('/api/palace/local/start')) return json({ state: 'running', dir: 'D:/d/b', log: ['meshing'] })
        if (u.endsWith('/api/palace/local/status')) return json({ state: 'running', dir: 'D:/d/b', log: ['meshing'] })
        return json(null)
      }),
    )
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    pickSim('palace_electrostatic')
    fireEvent.click(screen.getByRole('button', { name: /Run here/ }))
    expect(await screen.findByText(/Palace on this computer: meshing/)).toBeInTheDocument()
    const at = (end) => calls.findIndex((u) => u.endsWith(end))
    expect(at('/local/available')).toBeGreaterThanOrEqual(0)
    expect(at('/local/available')).toBeLessThan(at('/local/start'))
  })

  it('Palace Run here: coming back to the page shows the run still going', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) =>
        String(url).endsWith('/api/palace/local/status')
          ? json({ state: 'running', dir: 'D:/d/b', log: ['pass 2 of 5'] })
          : json(null),
      ),
    )
    renderApp()
    expect(await screen.findByText(/Palace on this computer: pass 2 of 5/)).toBeInTheDocument()
  })

  it('Palace: only the simulations the backend can run have a bundle button', () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(null)))
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    // Eigenmode (the default), electrostatic and driven run (mode analysis too, once its cross-section line is drawn);
    // magnetostatic and transient: settings only.
    for (const key of ['palace_eigenmode', 'palace_electrostatic', 'palace_driven']) {
      pickSim(key)
      expect(screen.getByRole('button', { name: /Build bundle/ })).toBeEnabled()
      expect(screen.getByRole('button', { name: /Build & send to HPC/ })).toBeEnabled()
    }
    for (const key of ['palace_magnetostatic', 'palace_transient']) {
      pickSim(key)
      expect(screen.getByRole('button', { name: /Build bundle/ })).toBeDisabled()
      expect(screen.getByRole('button', { name: /Build & send to HPC/ })).toBeDisabled()
    }
  })

  it('Palace electrostatic + HPC: writes the bundle here, then opens the HPC page with its folder', async () => {
    let body = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, opts) => {
        if (String(url).endsWith('/api/palace/bundle')) {
          body = JSON.parse(opts.body)
          return json({ dir: 'D:/d/engine_palace', files: [], kind: 'electrostatic', signals: ['Q1'], ground_bodies: 1 })
        }
        return json(null)
      }),
    )
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    pickSim('palace_electrostatic')
    fireEvent.click(screen.getByRole('button', { name: /Build & send to HPC/ }))
    const probe = await screen.findByTestId('hpc')
    expect(new URLSearchParams(probe.textContent).get('palace')).toBe('D:/d/engine_palace')
    expect(body.settings.model.palace_sim).toBe('palace_electrostatic')
    expect(body.settings.palace_electrostatic).toMatchObject({ order: 2, use_local_mesh: true })
    expect(body.settings.mesh).toMatchObject({ mesh_min_um: null, freq_ghz: 10, per_wavelength: 3 })
    expect(body.settings.mesh).not.toHaveProperty('padding_factor') // the box is the Model & GDS tab's
  })

  it('Palace: Build bundle only reports where it was written', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) =>
        String(url).endsWith('/api/palace/bundle')
          ? json({ dir: 'D:/d/engine_palace', files: [], kind: 'electrostatic', signals: ['Q1', 'Q2'], ground_bodies: 1 })
          : json(null),
      ),
    )
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    pickSim('palace_electrostatic')
    fireEvent.click(screen.getByRole('button', { name: /Build bundle/ }))
    expect(await screen.findByText(/D:\/d\/engine_palace.*2 signal nets: Q1, Q2/)).toBeInTheDocument()
    expect(screen.queryByTestId('hpc')).toBeNull()
  })

  it('Palace: a bundle error from the backend is shown', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) =>
        String(url).endsWith('/api/palace/bundle')
          ? new Response(JSON.stringify({ detail: 'No signal conductor found' }), { status: 400 })
          : json(null),
      ),
    )
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    pickSim('palace_electrostatic')
    fireEvent.click(screen.getByRole('button', { name: /Build bundle/ }))
    expect(await screen.findByText(/No signal conductor found/)).toBeInTheDocument()
  })

  it('Palace: a problem on the chosen simulation blocks the buttons, one on another simulation does not', () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(null)))
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    pickSim('palace_driven')
    fireEvent.change(screen.getByLabelText('Stop'), { target: { value: '1' } }) // below start: Driven only
    pickSim('palace_electrostatic')
    expect(screen.getByRole('button', { name: /Build bundle/ })).toBeEnabled()
    expect(simOptions()).toContain('Driven (2 problems)') // stop below start, and the step larger than the sweep
    fireEvent.change(screen.getByLabelText('Finite-element order'), { target: { value: '9' } }) // max 4
    expect(screen.getByRole('button', { name: /Build bundle/ })).toBeDisabled()
  })

  it('Ansys + HPC: builds here, then opens the HPC page with the project and the setup to solve', async () => {
    const aedt = 'D:/d/chip.aedt'
    let polls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, opts) => {
        const u = String(url)
        if (u.endsWith('/api/sim/aedt-path')) return json({ path: aedt, directory: 'D:/d', name: 'chip' }) // no dialog
        if (u.endsWith('/api/sim/jobs') && opts?.method === 'POST') {
          expect(JSON.parse(opts.body).run).toBe(false) // build only
          return json({ id: 'j1', action: 'build', status: 'running', log: [], paths: { aedt }, result: null })
        }
        if (u.includes('/api/sim/jobs/j1')) {
          polls++
          return json({ id: 'j1', action: 'build', status: 'succeeded', log: ['done'], paths: { aedt },
            result: { ok: true, designs: { q3d: { ok: true, design_name: 'Q3D' } } } })
        }
        return json(null)
      }),
    )
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'HPC' }))
    expect(screen.queryByRole('button', { name: /Build & run/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Build & send to HPC/ }))
    const probe = await screen.findByTestId('hpc', {}, { timeout: 4000 })
    const q = new URLSearchParams(probe.textContent)
    expect(q.get('aedt')).toBe(aedt)
    expect(q.get('target')).toBe('Q3D:Nominal:Setup1')
    expect(polls).toBeGreaterThan(0)
  })

  it('remembers the choice per script', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(null)))
    const { unmount } = renderApp('remember.py')
    fireEvent.click(screen.getByRole('button', { name: 'HPC' }))
    unmount()
    renderApp('remember.py')
    await waitFor(() => expect(screen.getByRole('button', { name: 'HPC' })).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.getByRole('button', { name: /Build & send to HPC/ })).toBeInTheDocument()
  })
})
