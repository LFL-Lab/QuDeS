// SimSettings is the tabbed settings panel under the viewer. It owns the
// settings (loaded/saved per script in localStorage via simSettings.js),
// renders each schema tab (fields, tables, the substrate lock toggle), and
// drives Export GDS / Build / Build & run / Delete AEDT through api.sim.
// The API client is mocked here; SimBuild and useSimJob run for real on it.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import designState from '../state/designState.js'
import SimSettings from './SimSettings.jsx'
import { storeThickness } from '../test-utils/processSizes.js'

vi.mock('../api/client.js', () => ({
  api: {
    sim: {
      exportGds: vi.fn(),
      pickAedtSave: vi.fn(),
      aedtPath: vi.fn(),
      startJob: vi.fn(),
      currentJob: vi.fn(),
      job: vi.fn(),
      cancel: vi.fn(),
      deleteProject: vi.fn(),
      saveCheck: vi.fn(),
      reveal: vi.fn(),
    },
  },
}))

const DESIGN = {
  units: 'mm',
  chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }],
  layers: [1],
  components: [],
  jj_points: [{ id: 'p1', name: 'JJ1', wire: 'w', kind: 'single' }],
}

function HpcProbe() {
  return <p data-testid="hpc">{useLocation().search}</p>
}

function renderIt(props = {}, path = 'panel.py') {
  const ui = (p) => (
    <MemoryRouter initialEntries={['/simulate']}>
      <Routes>
        <Route path="/simulate" element={<SimSettings design={DESIGN} scriptPath={path} {...p} />} />
        <Route path="/hpc" element={<HpcProbe />} />
      </Routes>
    </MemoryRouter>
  )
  const r = render(ui(props))
  return { ...r, rerenderWith: (p) => r.rerender(ui(p)) }
}

const openTab = (name) => fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${name}`) }))
// The simulation tab shows (and builds) the simulation picked in its dropdown.
const simPicker = () => screen.getByRole('combobox', { name: 'Simulation to build' })
const pickSim = (key) => fireEvent.change(simPicker(), { target: { value: key } })
const stored = (path = 'panel.py') => JSON.parse(localStorage.getItem(`ansysSim.simSettings.v1:${path}`)).settings

beforeEach(() => {
  localStorage.clear()
  storeThickness('panel.py') // the substrate and metal thicknesses a user types (illustrative; the app has none)
  designState.simTab = 'model'
  designState.simCollapsed = false
  vi.clearAllMocks()
  api.sim.currentJob.mockResolvedValue(null)
  api.sim.aedtPath.mockResolvedValue({ path: 'D:/p/panel.aedt', directory: 'D:/p', name: 'panel' }) // where a build saves
  api.sim.pickAedtSave.mockResolvedValue({ path: 'D:/p/panel.gds', directory: 'D:/p', name: 'panel' }) // Export GDS's dialog
  api.sim.saveCheck.mockResolvedValue({ exists: false, changed: true, results: null }) // nothing there yet
})
afterEach(() => vi.restoreAllMocks())

describe('tabs and layout', () => {
  it('clicking the open tab collapses the panel; the chevron shows it again', () => {
    renderIt()
    expect(screen.getByRole('tabpanel', { name: 'Model & GDS' })).toBeInTheDocument()
    openTab('Model & GDS')
    expect(screen.queryByRole('tabpanel')).toBeNull()
    expect(designState.simCollapsed).toBe(true) // mirrored for the next mount
    fireEvent.click(screen.getByRole('button', { name: 'Show simulation settings' }))
    expect(screen.getByRole('tabpanel')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Hide simulation settings' }))
    expect(screen.queryByRole('tabpanel')).toBeNull()
  })

  it('opens on the tab remembered in designState, and records the tab picked', () => {
    designState.simTab = 'sim'
    renderIt()
    expect(screen.getByRole('tabpanel', { name: 'Q3D' })).toBeInTheDocument() // the chosen simulation
    openTab('Model & GDS')
    expect(designState.simTab).toBe('model')
    pickSim('eigenmode')
    expect(screen.getByRole('tabpanel', { name: 'HFSS Eigenmode' })).toBeInTheDocument()
    expect(designState.simTab).toBe('sim')
  })

  it('a remembered simulation key opens the simulation tab', () => {
    designState.simTab = 'drivenmodal'
    renderIt()
    expect(screen.getByRole('tab', { name: 'Q3D settings' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel', { name: 'Q3D' })).toBeInTheDocument()
  })

  it('an unknown remembered tab falls back to the model tab', () => {
    designState.simTab = 'nope'
    renderIt()
    expect(screen.getByRole('tabpanel', { name: 'Model & GDS' })).toBeInTheDocument()
  })

  it('showTab switches (and un-collapses) to a tab each time its n changes', () => {
    designState.simCollapsed = true
    const { rerenderWith } = renderIt({ showTab: { key: 'drivenmodal', n: 1 } })
    expect(screen.getByRole('tabpanel', { name: 'HFSS Driven Modal' })).toBeInTheDocument()
    expect(simPicker()).toHaveValue('drivenmodal')
    pickSim('q3d')
    openTab('Model & GDS')
    rerenderWith({ showTab: { key: 'drivenmodal', n: 2 } })
    expect(screen.getByRole('tabpanel', { name: 'HFSS Driven Modal' })).toBeInTheDocument()
    expect(simPicker()).toHaveValue('drivenmodal')
    rerenderWith({ showTab: { key: 'model', n: 3 } })
    expect(screen.getByRole('tabpanel', { name: 'Model & GDS' })).toBeInTheDocument()
    expect(simPicker()).toHaveValue('drivenmodal') // a shared tab does not change the simulation
  })

  it('showTab for a driven simulation keeps Driven Terminal when that is the one picked', () => {
    const { rerenderWith } = renderIt()
    pickSim('driventerminal')
    openTab('Model & GDS')
    rerenderWith({ showTab: { key: 'drivenmodal', n: 1 } })
    expect(screen.getByRole('tabpanel', { name: 'HFSS Driven Terminal' })).toBeInTheDocument()
    expect(simPicker()).toHaveValue('driventerminal')
    expect(stored().model.build_sim).toBe('driventerminal')
  })

  it('modelExtra and tabExtras add a wide section to their tab', () => {
    renderIt({
      modelExtra: { title: 'Fine mesh', node: <p>mesh rules here</p> },
      tabExtras: { drivenmodal: { title: 'Drawn ports', node: <p>port list</p> } },
    })
    expect(screen.getByText('mesh rules here')).toBeInTheDocument()
    expect(screen.queryByText('port list')).toBeNull()
    pickSim('drivenmodal')
    expect(screen.getByText('port list')).toBeInTheDocument()
    expect(screen.queryByText('mesh rules here')).toBeNull()
  })

  it('the model tab explains it is shared; picking a simulation shows its settings and makes it the one built', () => {
    renderIt()
    expect(screen.getByText(/Shared by all simulations/)).toBeInTheDocument()
    pickSim('maxwell')
    expect(screen.getByRole('tabpanel', { name: 'Maxwell 3D' })).toBeInTheDocument()
    expect(screen.queryByText(/Shared by all simulations/)).toBeNull()
    expect(screen.getByRole('tab', { name: 'Maxwell 3D settings' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('button', { name: /^Build Maxwell 3D/ })).toBeInTheDocument()
    expect(stored().model.build_sim).toBe('maxwell')
  })
})

describe('fields and tables', () => {
  it('the junction table lists drawn junctions with editable Lj / Cj / Rj and flags bad values', () => {
    renderIt()
    const row = screen.getByText('JJ1').closest('tr')
    const lj = within(row).getByLabelText('Lj')
    expect(lj).toHaveValue('10nH')
    fireEvent.change(lj, { target: { value: 'lots' } })
    expect(lj).toHaveAttribute('aria-invalid', 'true')
    expect(lj).toHaveAttribute('title', 'Value with units, e.g. 10nH')
    expect(stored().model.junctions[0].lj).toBe('lots')
    // Fixed (design-seeded) tables have no add / remove.
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
  })

  it('a custom junctions section replaces the table with the page’s own editor', () => {
    const custom = vi.fn(({ rows, setRows }) => (
      <button type="button" onClick={() => setRows(rows.map((r) => ({ ...r, lj: '7nH' })))}>
        custom editor ({rows.length})
      </button>
    ))
    renderIt({ customSections: { junctions: custom } })
    expect(screen.queryByLabelText('Lj')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'custom editor (1)' }))
    expect(stored().model.junctions[0].lj).toBe('7nH')
    expect(custom.mock.calls.at(-1)[0].errors).toEqual({})
  })

  it('without jj_points the junction table shows the empty hint', () => {
    render(<SimSettings design={{ ...DESIGN, jj_points: [] }} scriptPath="nojj.py" />, { wrapper: MemoryRouter })
    expect(screen.getByText(/No junctions drawn/)).toBeInTheDocument()
  })

  it('user tables: add rows with default names, remove them, empty hint', () => {
    renderIt()
    pickSim('maxwell')
    expect(screen.getByText('No excitations yet.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add excitation/ }))
    fireEvent.click(screen.getByRole('button', { name: /Add excitation/ }))
    expect(screen.getByDisplayValue('Exc1')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Exc2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Exc1' }))
    expect(screen.queryByDisplayValue('Exc1')).toBeNull()
    expect(stored().maxwell.excitations.map((r) => r.name)).toEqual(['Exc2'])
  })

  it('a duplicate row name is flagged', () => {
    renderIt()
    pickSim('maxwell')
    fireEvent.click(screen.getByRole('button', { name: /Add excitation/ }))
    fireEvent.click(screen.getByRole('button', { name: /Add excitation/ }))
    // A new excitation has no target yet - that is required, so each row starts with 1 problem.
    expect(screen.getByLabelText('2 problems')).toBeInTheDocument()
    fireEvent.change(screen.getByDisplayValue('Exc2'), { target: { value: 'Exc1' } })
    expect(screen.getAllByDisplayValue('Exc1')[1]).toHaveAttribute('title', 'Duplicate name')
    expect(screen.getByLabelText('3 problems')).toBeInTheDocument()
  })

  it('sweeps: points summary, per-sweep save fields hidden while interpolating, total cap message', () => {
    renderIt()
    pickSim('drivenmodal')
    expect(screen.getByText('401 of 25,000 points used')).toBeInTheDocument()
    const row = screen.getByDisplayValue('Sweep1').closest('tr')
    expect(within(row).queryByLabelText('Save fields')).toBeNull()
    expect(screen.getByLabelText('Interpolation tolerance')).toBeInTheDocument()
    fireEvent.change(within(row).getByLabelText('Type'), { target: { value: 'Discrete' } })
    expect(within(row).getByLabelText('Save fields')).not.toBeChecked()
    expect(screen.queryByLabelText('Interpolation tolerance')).toBeNull()
    fireEvent.change(within(row).getByLabelText('Points'), { target: { value: '30000' } })
    expect(screen.getByText('30,000 points in total - at most 25,000 across all sweeps')).toBeInTheDocument()
  })

  it('checkbox fields toggle and are saved', () => {
    renderIt()
    const box = screen.getByLabelText('Run AEDT non-graphical')
    expect(box).not.toBeChecked()
    fireEvent.click(box)
    expect(box).toBeChecked()
    expect(stored().model.non_graphical).toBe(true)
  })

  it('a new design re-seeds the layer table, keeping what was typed for layers that remain', () => {
    const { rerender } = render(<SimSettings design={DESIGN} scriptPath="reseed.py" />, { wrapper: MemoryRouter })
    const nameCell = () => screen.getAllByLabelText('Name')
    fireEvent.change(nameCell()[0], { target: { value: 'base' } })
    rerender(<SimSettings design={{ ...DESIGN, layers: [1, 2] }} scriptPath="reseed.py" />)
    expect(nameCell().map((i) => i.value)).toEqual(['base', 'metal_L2'])
  })
})

describe('layer stack: Model as and Thickness go together', () => {
  it('the thickness starts empty (the user types it, a 3D solid needs it); 2D sheet sets it to 0; a thickness of 0 makes it a 2D sheet', () => {
    render(<SimSettings design={DESIGN} scriptPath="sheet.py" />, { wrapper: MemoryRouter })
    const table = () => document.querySelector('[data-tour="table-layers"]')
    const model = () => within(table()).getAllByLabelText('Model as')[0]
    const thickness = () => within(table()).getAllByLabelText('Thickness')[0]
    expect(model()).toHaveValue('solid')
    expect(thickness()).toHaveValue(null) // no thickness of the app's own
    expect(thickness()).toHaveAttribute('aria-invalid', 'true') // required for a solid
    fireEvent.change(model(), { target: { value: 'sheet' } })
    expect(thickness()).toHaveValue(0)
    expect(thickness()).not.toHaveAttribute('aria-invalid')
    fireEvent.change(model(), { target: { value: 'solid' } })
    expect(thickness()).toHaveValue(null) // empty again, for the user's thickness
    fireEvent.change(thickness(), { target: { value: '150' } })
    fireEvent.change(model(), { target: { value: 'solid' } })
    expect(thickness()).toHaveValue(150) // a thickness of its own is kept
    fireEvent.change(thickness(), { target: { value: '0' } })
    expect(model()).toHaveValue('sheet')
    expect(screen.getByRole('columnheader', { name: /Elevation/ })).toHaveAttribute('title', expect.stringMatching(/above the top of the substrate/))
  })
})

describe('substrate material lock', () => {
  const eps = () => screen.getByLabelText('Relative permittivity εr')

  it('locked: shows the material value read-only; Edit copies it in; Reset locks again', () => {
    renderIt()
    expect(eps()).toHaveValue(11.45)
    expect(eps()).toHaveAttribute('readonly')
    fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
    expect(eps()).not.toHaveAttribute('readonly')
    expect(stored().model).toMatchObject({ substrate_props_edited: true, substrate_permittivity: 11.45 })
    fireEvent.change(eps(), { target: { value: '11.7' } })
    expect(eps()).toHaveValue(11.7)
    fireEvent.click(screen.getByRole('button', { name: /Reset to material defaults/ }))
    expect(eps()).toHaveValue(11.45)
    expect(eps()).toHaveAttribute('readonly')
  })

  it('choosing another material locks to its values again', () => {
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
    fireEvent.change(screen.getAllByLabelText('Material')[0], { target: { value: 'sapphire' } })
    expect(eps()).toHaveValue(10)
    expect(eps()).toHaveAttribute('readonly')
    expect(screen.getByLabelText('Mass density')).toHaveValue(null) // blank = AEDT library value
  })

  it('custom material is always editable', () => {
    renderIt()
    fireEvent.change(screen.getAllByLabelText('Material')[0], { target: { value: 'custom' } })
    expect(screen.getByText('editable (custom material)')).toBeInTheDocument()
    expect(eps()).not.toHaveAttribute('readonly')
  })
})

describe('reset, export and import', () => {
  it('reset asks, then restores only the current tab', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    renderIt()
    fireEvent.change(screen.getByLabelText('Top cell name'), { target: { value: 'CHIP' } })
    openTab('Q3D')
    fireEvent.change(screen.getByLabelText('Setup name'), { target: { value: 'S2' } })
    const reset = screen.getByTitle('Reset Q3D to defaults')
    fireEvent.click(reset)
    expect(screen.getByLabelText('Setup name')).toHaveValue('S2') // declined
    fireEvent.click(reset)
    expect(confirm).toHaveBeenLastCalledWith('Reset all Q3D settings to their defaults?')
    expect(screen.getByLabelText('Setup name')).toHaveValue('Setup1')
    expect(stored().model.top_cell).toBe('CHIP') // other tabs untouched
  })

  it('export downloads <project>_sim_settings.json with the normalized settings', async () => {
    let blob
    URL.createObjectURL = vi.fn((b) => { blob = b; return 'blob:x' })
    URL.revokeObjectURL = vi.fn()
    let downloadName
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { downloadName = this.download })
    renderIt()
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'my chip' } })
    fireEvent.click(screen.getByTitle('Export settings (JSON)'))
    expect(downloadName).toBe('my_chip_sim_settings.json')
    const payload = JSON.parse(await blob.text())
    expect(payload).toMatchObject({ version: 1, script_path: 'panel.py' })
    expect(payload.settings.model.substrate_aedt_material).toBe('cryo_silicon') // normalized
    expect(payload.settings.q3d.enabled).toBe(true)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:x')
  })

  const fileInput = (container) => container.querySelector('input[type=file]')
  const upload = (container, file) => act(async () => { fireEvent.change(fileInput(container), { target: { files: [file] } }) })

  it('import merges a file and says so', async () => {
    const { container } = renderIt()
    const body = JSON.stringify({ version: 1, settings: { model: { top_cell: 'IMPORTED', margin_x: 12 } } })
    await upload(container, new File([body], 'set.json', { type: 'application/json' }))
    expect(await screen.findByText('Imported settings from set.json.')).toBeInTheDocument()
    expect(screen.getByLabelText('Top cell name')).toHaveValue('IMPORTED')
    expect(screen.getByLabelText('Margin in x')).toHaveValue(12)
    fireEvent.click(screen.getByRole('button', { name: 'dismiss' }))
    expect(screen.queryByText(/Imported settings/)).toBeNull()
  })

  it('import also accepts a bare settings object', async () => {
    const { container } = renderIt()
    await upload(container, new File([JSON.stringify({ model: { top_cell: 'BARE' } })], 'bare.json'))
    await waitFor(() => expect(screen.getByLabelText('Top cell name')).toHaveValue('BARE'))
  })

  it('an unreadable file shows an error and changes nothing', async () => {
    const { container } = renderIt()
    await upload(container, new File(['{nope'], 'bad.json'))
    expect(await screen.findByText(/Could not read bad.json:/)).toBeInTheDocument()
    expect(screen.getByLabelText('Top cell name')).toHaveValue('TOP')
  })

  it('the import button opens the file picker', () => {
    const { container } = renderIt()
    const click = vi.spyOn(fileInput(container), 'click').mockImplementation(() => {})
    fireEvent.click(screen.getByTitle('Import settings (JSON)'))
    expect(click).toHaveBeenCalled()
  })
})

describe('Export GDS, Build, Build & run', () => {
  it('Export GDS posts the normalized settings and shows the result on the build tab', async () => {
    api.sim.exportGds.mockResolvedValue({ path: 'D:/o/panel.gds', layers: { 1: 2 }, junctions: [] })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Export GDS/ }))
    expect(await screen.findByText(/GDS written/)).toBeInTheDocument()
    expect(screen.getByRole('tabpanel', { name: 'Build & results' })).toBeInTheDocument()
    const sent = api.sim.exportGds.mock.calls[0][0]
    expect(sent.model.substrate_permittivity).toBe(11.45)
    expect(sent.model.build_sim).toBe('q3d')
  })

  it('an export asked from Design (exportRequest) runs once on arrival and says it started', async () => {
    api.sim.exportGds.mockResolvedValue({ path: 'D:/o/panel.gds', layers: { 1: 2 }, junctions: [] })
    const started = vi.fn()
    renderIt({ exportRequest: 1, onExportStarted: started })
    expect(await screen.findByText(/GDS written/)).toBeInTheDocument()
    expect(started).toHaveBeenCalledTimes(1)
    expect(api.sim.exportGds).toHaveBeenCalledTimes(1)
  })

  it('Export GDS asks where to save first and writes to the file chosen; canceling the dialog exports nothing', async () => {
    api.sim.pickAedtSave.mockResolvedValue({ path: 'C:/out/mine.gds', directory: 'C:/out', name: 'mine' })
    api.sim.exportGds.mockResolvedValue({ path: 'C:/out/mine.gds', layers: { 1: 2 }, junctions: [] })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Export GDS/ }))
    expect(await screen.findByText(/GDS written/)).toBeInTheDocument()
    expect(api.sim.pickAedtSave.mock.calls[0][1]).toBe('gds')
    expect(api.sim.exportGds.mock.calls[0][0].model.gds_file).toBe('C:/out/mine.gds')
    api.sim.exportGds.mockClear()
    api.sim.pickAedtSave.mockResolvedValue({ path: null })
    fireEvent.click(screen.getByRole('button', { name: /Export GDS/ }))
    await waitFor(() => expect(api.sim.pickAedtSave).toHaveBeenCalledTimes(2))
    expect(api.sim.exportGds).not.toHaveBeenCalled()
  })

  const BUILT = { id: 'j', action: 'build', status: 'succeeded', log: [], paths: {}, result: { ok: true } }
  const buildQ3d = () => fireEvent.click(screen.getByRole('button', { name: /^Build Q3D/ }))

  it('a project that already exists and would change asks to replace it, mentioning its results; yes deletes it first, no builds nothing', async () => {
    api.sim.startJob.mockResolvedValue(BUILT)
    api.sim.saveCheck.mockResolvedValue({ exists: true, changed: true, results: 'D:/p/panel.aedtresults' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderIt()
    buildQ3d()
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(confirm.mock.calls[0][0]).toContain('panel.aedtresults')
    expect(api.sim.saveCheck.mock.calls[0].slice(1)).toEqual(['aedt', 'D:/p/panel.aedt'])
    expect(api.sim.deleteProject).not.toHaveBeenCalled()
    expect(api.sim.startJob).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    buildQ3d()
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(1))
    expect(api.sim.deleteProject).toHaveBeenCalledTimes(1) // the old project and its results go
    expect(api.sim.deleteProject.mock.invocationCallOrder[0]).toBeLessThan(api.sim.startJob.mock.invocationCallOrder[0])
  })

  // Building another simulation, or switching between Local and HPC, adds to the same project; the model settings that differ
  // between those builds must not make the project look changed, so the backend ignores them (the settings go to saveCheck whole).
  const settingsOf = (call) => call[0]
  // The project's folder is filled in by the first build's save dialog; it is where the project is, not what is in it.
  // Only the model section is compared: each simulation's own section differs by design.
  const without = (settings, change) => ({ ...settings.model, project_dir: null, ...change })
  it('building another simulation into the same project does not ask to replace it', async () => {
    api.sim.startJob.mockResolvedValue(BUILT)
    api.sim.saveCheck.mockResolvedValue({ exists: true, changed: false, results: null })
    const confirm = vi.spyOn(window, 'confirm')
    renderIt()
    buildQ3d()
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(1))
    pickSim('eigenmode')
    fireEvent.click(screen.getByRole('button', { name: /^Build HFSS Eigenmode/ }))
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(2))
    expect(confirm).not.toHaveBeenCalled()
    expect(api.sim.deleteProject).not.toHaveBeenCalled()
    const [first, second] = api.sim.saveCheck.mock.calls.map(settingsOf)
    expect(first.model.build_sim).toBe('q3d')
    expect(second.model.build_sim).toBe('eigenmode')
    expect(without(first, { build_sim: null })).toEqual(without(second, { build_sim: null }))
  })

  it('switching to Run on HPC does not ask to replace the project', async () => {
    api.sim.startJob.mockResolvedValue(BUILT)
    api.sim.saveCheck.mockResolvedValue({ exists: true, changed: false, results: null })
    const confirm = vi.spyOn(window, 'confirm')
    renderIt()
    buildQ3d()
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'HPC' }))
    fireEvent.click(screen.getByRole('button', { name: /Build & send to HPC/ }))
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(2))
    expect(confirm).not.toHaveBeenCalled()
    expect(api.sim.deleteProject).not.toHaveBeenCalled()
    const [first, second] = api.sim.saveCheck.mock.calls.map(settingsOf)
    expect(first.model.run_on).not.toBe(second.model.run_on)
    expect(without(first, { run_on: null })).toEqual(without(second, { run_on: null }))
  })

  it('without results the question does not mention them', async () => {
    api.sim.startJob.mockResolvedValue(BUILT)
    api.sim.saveCheck.mockResolvedValue({ exists: true, changed: true, results: null })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderIt()
    buildQ3d()
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(1))
    expect(confirm.mock.calls[0][0]).not.toMatch(/results/)
  })

  it('a project that is the same as what would be built is neither asked about nor touched', async () => {
    api.sim.startJob.mockResolvedValue(BUILT)
    api.sim.saveCheck.mockResolvedValue({ exists: true, changed: false, results: null })
    const confirm = vi.spyOn(window, 'confirm')
    renderIt()
    buildQ3d()
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(1))
    expect(confirm).not.toHaveBeenCalled()
    expect(api.sim.deleteProject).not.toHaveBeenCalled()
  })

  it('Export GDS: a file that would change asks to replace it; one that is the same does not', async () => {
    api.sim.exportGds.mockResolvedValue({ path: 'D:/p/panel.gds', layers: { 1: 2 }, junctions: [] })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    api.sim.saveCheck.mockResolvedValue({ exists: true, changed: true, results: null })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Export GDS/ }))
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(api.sim.exportGds).not.toHaveBeenCalled()
    api.sim.saveCheck.mockResolvedValue({ exists: true, changed: false, results: null })
    fireEvent.click(screen.getByRole('button', { name: /Export GDS/ }))
    await waitFor(() => expect(api.sim.exportGds).toHaveBeenCalledTimes(1))
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('an Export GDS error is shown without its status code', async () => {
    api.sim.exportGds.mockRejectedValue(new Error('500 Cannot write file'))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Export GDS/ }))
    expect(await screen.findByText('Cannot write file')).toBeInTheDocument()
  })

  it('model-tab problems block Export GDS, Build and Delete AEDT', () => {
    renderIt()
    fireEvent.change(screen.getByLabelText('Top cell name'), { target: { value: '' } })
    expect(screen.getByRole('button', { name: /Export GDS/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Export GDS/ })).toHaveAttribute('title', 'Fix the Model & GDS problems first')
    const build = screen.getByRole('button', { name: /^Build Q3D/ })
    expect(build).toBeDisabled()
    expect(build).toHaveAttribute('title', 'Model & GDS has 1 problem')
    expect(screen.getByRole('button', { name: /Delete AEDT/ })).toBeDisabled()
  })

  it('only problems on the chosen simulation block the build', () => {
    renderIt()
    pickSim('maxwell')
    fireEvent.change(screen.getByLabelText('Setup name'), { target: { value: '' } })
    expect(screen.getByRole('button', { name: /^Build Maxwell 3D/ })).toBeDisabled()
    // Another simulation is not blocked by it; the dropdown still counts its problem.
    pickSim('q3d')
    expect(screen.getByRole('button', { name: /^Build Q3D/ })).toBeEnabled()
    expect(within(simPicker()).getByRole('option', { name: 'Maxwell 3D (1 problem)' })).toBeInTheDocument()
    pickSim('maxwell')
    expect(screen.getByRole('button', { name: /^Build Maxwell 3D/ })).toBeDisabled()
    openTab('Build & results')
    expect(screen.getByText('Fix these before building: Maxwell 3D has 1 problem.')).toBeInTheDocument()
  })

  it('Build starts a build-only job; Build & run a solving one; both show the build tab', async () => {
    api.sim.startJob.mockResolvedValue({ id: 'j', action: 'build', status: 'succeeded', log: ['ok'], paths: {}, result: { ok: true } })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /^Build Q3D/ }))
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(1))
    expect(api.sim.startJob.mock.calls[0][1]).toBe(false)
    expect(api.sim.startJob.mock.calls[0][0].q3d.enabled).toBe(true)
    expect(await screen.findByText('Finished')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Build & run/ }))
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalledTimes(2))
    expect(api.sim.startJob.mock.calls[1][1]).toBe(true)
  })

  it('while a job runs the build buttons are disabled and it can be canceled', async () => {
    api.sim.currentJob.mockResolvedValue({ id: 'j', action: 'build_run', status: 'running', log: [], paths: {}, result: null })
    api.sim.job.mockResolvedValue({ id: 'j', status: 'running', log: [], paths: {} })
    api.sim.cancel.mockResolvedValue({ id: 'j', status: 'cancelled', log: ['stopped'], paths: {}, result: null })
    renderIt()
    await waitFor(() => expect(screen.getByRole('button', { name: /Build & run/ })).toBeDisabled())
    expect(screen.getByRole('button', { name: /^Build Q3D/ })).toBeDisabled()
    openTab('Build & results')
    fireEvent.click(screen.getByRole('button', { name: /Cancel/ }))
    expect(await screen.findByText('Canceled')).toBeInTheDocument()
    expect(api.sim.cancel).toHaveBeenCalledWith('j')
  })

  it('Ansys + HPC: a failed build does not open the HPC page', async () => {
    api.sim.startJob.mockResolvedValue({ id: 'j', action: 'build', status: 'failed', log: [], paths: { aedt: 'D:/a.aedt' },
      result: { ok: false, error: 'no AEDT' } })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'HPC' }))
    fireEvent.click(screen.getByRole('button', { name: /Build & send to HPC/ }))
    expect(await screen.findByText('no AEDT')).toBeInTheDocument()
    expect(screen.queryByTestId('hpc')).toBeNull()
  })

  it('Ansys + HPC: the build tab explains the flow and links to the HPC page', () => {
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'HPC' }))
    openTab('Build & results')
    expect(screen.getByText(/Runs on the HPC/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open the HPC page' }))
    // No job yet: only the setup to solve is passed on.
    expect(new URLSearchParams(screen.getByTestId('hpc').textContent).get('target')).toBe('Q3D:Nominal:Setup1')
  })
})

describe('Delete AEDT', () => {
  it('nothing to delete: says so without asking', async () => {
    api.sim.deleteProject.mockResolvedValue({ paths: [] })
    const confirm = vi.spyOn(window, 'confirm')
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Delete AEDT/ }))
    expect(await screen.findByText('No AEDT project files to delete.')).toBeInTheDocument()
    expect(confirm).not.toHaveBeenCalled()
    expect(api.sim.deleteProject).toHaveBeenCalledWith(expect.any(Object), true) // a dry run
  })

  it('declining the confirmation deletes nothing', async () => {
    api.sim.deleteProject.mockResolvedValue({ paths: ['D:/p/x.aedt'] })
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Delete AEDT/ }))
    await waitFor(() => expect(window.confirm).toHaveBeenCalled())
    expect(api.sim.deleteProject).toHaveBeenCalledTimes(1)
  })

  it('an API error becomes an error notice', async () => {
    api.sim.deleteProject.mockRejectedValue(new Error('409 AEDT has the project open'))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Delete AEDT/ }))
    expect(await screen.findByText('AEDT has the project open')).toHaveClass('sim-notice-error')
  })
})
