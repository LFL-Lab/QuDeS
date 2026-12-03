// SimSettings (the tabbed simulation-settings panel under the viewer on the Simulate page) - the flows the other
// SimSettings tests leave out:
//   - Palace: the simulator switch shows the Palace simulations; only the runnable ones (the electrostatic, eigenmode,
//     driven and mode tabs) can be built. "Build bundle" writes the upload bundle (api.palace.bundle with the typed settings) and says where and
//     which signal nets it has; "Build & send to HPC" writes it and opens the HPC page with ?palace=<bundle folder>.
//     The electrostatic tab explains its terminals with a read-only computed line;
//   - Ansys on the HPC: "Build & send to HPC" builds here, and when the job succeeds for the chosen simulation opens
//     /hpc?aedt=<project>&target=<design>:Nominal:<setup>;
//   - a build saves where the settings say, without a save dialog (api.sim.aedtPath); that or the existing-project
//     check (api.sim.saveCheck) failing: the error is shown (without its status code) on the Build & results tab and
//     nothing is built;
//   - the viewer's 3D model button (the open3dRequest counter): with Model & GDS problems it only says to fix them,
//     otherwise it opens the 3D model window on the current, typed settings;
//   - deleting the first of several setups: the next one becomes the tab's own values; No keeps it;
//   - Reset is not offered on the Build & results tab; an import dialog closed without a file does nothing.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
    palace: { bundle: vi.fn() },
  },
}))
// The 3D model window draws with three.js: here only whether it opens, and on which settings.
vi.mock('./SimModel3D.jsx', () => ({
  default: ({ settings, onClose }) => (
    <div role="dialog" aria-label="3D model">
      <span data-testid="model3d-top-cell">{settings.model.top_cell}</span>
      <button type="button" onClick={onClose}>Close 3D</button>
    </div>
  ),
}))

const DESIGN = { units: 'mm', chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }], layers: [1], components: [], jj_points: [] }

function Where() {
  const { pathname, search } = useLocation()
  return <p data-testid="where">{pathname + search}</p>
}
function renderIt(props = {}) {
  const ui = (p) => (
    <MemoryRouter initialEntries={['/simulate']}>
      <Routes>
        <Route path="/simulate" element={<SimSettings design={DESIGN} scriptPath="flows.py" {...p} />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>
  )
  const r = render(ui(props))
  return { ...r, rerenderWith: (p) => r.rerender(ui(p)) }
}
const openTab = (name) => fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${name}`) }))
const pickSim = (key) => fireEvent.change(screen.getByRole('combobox', { name: 'Simulation to build' }), { target: { value: key } })
const query = () => new URLSearchParams(screen.getByTestId('where').textContent.split('?')[1])

beforeEach(() => {
  localStorage.clear()
  storeThickness('flows.py') // the substrate and metal thicknesses a user types (illustrative; the app has none)
  designState.simTab = 'model'
  designState.simCollapsed = false
  vi.clearAllMocks()
  api.sim.currentJob.mockResolvedValue(null)
  api.sim.aedtPath.mockResolvedValue({ path: 'D:/p/flows.aedt', directory: 'D:/p', name: 'flows' })
  api.sim.saveCheck.mockResolvedValue({ exists: false, changed: true, results: null })
})
afterEach(() => vi.restoreAllMocks())

describe('Palace', () => {
  function palace(sim = 'palace_electrostatic') {
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    pickSim(sim)
  }

  it('a simulation that cannot be run yet cannot be bundled or meshed, and says so', () => {
    renderIt()
    palace('palace_magnetostatic')
    for (const name of ['Build bundle', 'Build & send to HPC']) {
      const b = screen.getByRole('button', { name })
      expect(b).toBeDisabled()
      expect(b).toHaveAttribute('title', 'Palace Magnetostatic cannot be run yet')
    }
    expect(screen.getByRole('button', { name: 'Mesh' })).toBeDisabled()
  })

  it('the electrostatic tab explains its terminals in a read-only line', () => {
    renderIt()
    palace() // picking a simulation shows its settings
    expect(screen.getByRole('tab', { name: 'Electrostatic settings' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('every signal body; ground plane and outer wall at 0 V')).toHaveClass('sim-computed')
  })

  it('Build bundle writes the bundle and says where and which signal nets it has', async () => {
    api.palace.bundle.mockResolvedValue({ dir: 'D:/p/flows_palace', signals: ['Q1', 'R1'] })
    renderIt()
    palace()
    fireEvent.click(screen.getByRole('button', { name: 'Build bundle' }))
    expect(await screen.findByText('Palace bundle written to D:/p/flows_palace (2 signal nets: Q1, R1).')).toBeInTheDocument()
    const sent = api.palace.bundle.mock.calls[0][0]
    expect(sent.model.simulator).toBe('palace')
    expect(sent.model.palace_sim).toBe('palace_electrostatic')
    expect(screen.getByRole('button', { name: 'Build bundle' })).toBeEnabled()
  })

  it('one signal net is "1 signal net"', async () => {
    api.palace.bundle.mockResolvedValue({ dir: 'D:/b', signals: ['Q1'] })
    renderIt()
    palace()
    fireEvent.click(screen.getByRole('button', { name: 'Build bundle' }))
    expect(await screen.findByText('Palace bundle written to D:/b (1 signal net: Q1).')).toBeInTheDocument()
  })

  it('a failed bundle shows the reason without the status code', async () => {
    api.palace.bundle.mockRejectedValue(new Error('400 No signal nets in the design'))
    renderIt()
    palace()
    fireEvent.click(screen.getByRole('button', { name: 'Build bundle' }))
    expect(await screen.findByText('No signal nets in the design')).toBeInTheDocument()
  })

  it('Build & send to HPC writes the bundle and opens the HPC page with its folder', async () => {
    api.palace.bundle.mockResolvedValue({ dir: 'D:/p/flows_palace', signals: ['Q1'] })
    renderIt()
    palace()
    fireEvent.click(screen.getByRole('button', { name: 'Build & send to HPC' }))
    await screen.findByTestId('where')
    expect(screen.getByTestId('where').textContent).toMatch(/^\/hpc\?/)
    expect(query().get('palace')).toBe('D:/p/flows_palace')
    expect(query().get('aedt')).toBeNull()
  })

  it('Mesh opens the Mesh subtab', () => {
    renderIt()
    palace()
    fireEvent.click(screen.getByRole('button', { name: 'Mesh' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/simulate/mesh')
  })
})

describe('Ansys on the HPC', () => {
  it('a successful build opens the HPC page with the project and the setup to solve', async () => {
    api.sim.startJob.mockResolvedValue({
      id: 'j', action: 'build', status: 'succeeded', log: [], paths: { aedt: 'D:/p/flows.aedt' }, result: { ok: true, designs: { q3d: { ok: true } } },
    })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'HPC' }))
    fireEvent.click(screen.getByRole('button', { name: /Build & send to HPC/ }))
    await screen.findByTestId('where')
    expect(api.sim.startJob.mock.calls[0][1]).toBe(false) // built, not solved here
    expect(query().get('aedt')).toBe('D:/p/flows.aedt')
    expect(query().get('target')).toBe('Q3D:Nominal:Setup1')
  })

  it('a build whose chosen design failed stays on the page', async () => {
    api.sim.startJob.mockResolvedValue({
      id: 'j', action: 'build', status: 'succeeded', log: [], paths: { aedt: 'D:/p/flows.aedt' }, result: { ok: true, designs: { q3d: { ok: false } } },
    })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'HPC' }))
    fireEvent.click(screen.getByRole('button', { name: /Build & send to HPC/ }))
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalled())
    await screen.findByText('Finished')
    expect(screen.queryByTestId('where')).toBeNull()
  })

  it('builds without a save dialog: the project goes where the settings say', async () => {
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /^Build Q3D/ }))
    await waitFor(() => expect(api.sim.startJob).toHaveBeenCalled())
    expect(api.sim.pickAedtSave).not.toHaveBeenCalled()
    const sent = api.sim.startJob.mock.calls[0][0]
    expect([sent.model.project_dir, sent.model.project_name]).toEqual(['D:/p', 'flows'])
  })
})

describe('the project path or the project check failing', () => {
  it('a failing project path shows its error on Build & results and builds nothing', async () => {
    api.sim.aedtPath.mockRejectedValue(new Error('400 The project folder does not exist'))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /^Build Q3D/ }))
    expect(await screen.findByText('The project folder does not exist')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /^Build & results/ })).toHaveAttribute('aria-selected', 'true')
    expect(api.sim.startJob).not.toHaveBeenCalled()
  })

  it('a failing check of the existing project shows its error and builds nothing', async () => {
    api.sim.saveCheck.mockRejectedValue(new Error('500 Cannot read flows.aedt'))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Build & run/ }))
    expect(await screen.findByText('Cannot read flows.aedt')).toBeInTheDocument()
    expect(api.sim.startJob).not.toHaveBeenCalled()
    expect(api.sim.deleteProject).not.toHaveBeenCalled()
  })
})

describe('the 3D model button of the viewer', () => {
  it('opens the 3D model on the current settings for each new request; the window closes', async () => {
    const { rerenderWith } = renderIt({ open3dRequest: 0 })
    expect(screen.queryByRole('dialog', { name: '3D model' })).toBeNull() // the first value is not a request
    fireEvent.change(screen.getByLabelText('Top cell name'), { target: { value: 'CHIP' } })
    rerenderWith({ open3dRequest: 1 })
    expect(await screen.findByTestId('model3d-top-cell')).toHaveTextContent('CHIP') // the 3D view loads on first open
    fireEvent.click(screen.getByRole('button', { name: 'Close 3D' }))
    expect(screen.queryByRole('dialog', { name: '3D model' })).toBeNull()
    rerenderWith({ open3dRequest: 1 }) // the same request again: nothing
    expect(screen.queryByRole('dialog', { name: '3D model' })).toBeNull()
  })

  it('with Model & GDS problems it says to fix them first and opens nothing', () => {
    const { rerenderWith } = renderIt({ open3dRequest: 0 })
    fireEvent.change(screen.getByLabelText('Top cell name'), { target: { value: '' } })
    rerenderWith({ open3dRequest: 1 })
    expect(screen.getByText('Fix the Model & GDS problems first to see the 3D model.')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '3D model' })).toBeNull()
  })
})

describe('deleting the first of several setups', () => {
  const setupsBar = () => screen.getByRole('tablist', { name: 'Setups' })
  const stored = () => JSON.parse(localStorage.getItem('ansysSim.simSettings.v1:flows.py')).settings

  it('asks; with Yes the next setup becomes the first (the tab\'s own values)', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderIt()
    pickSim('q3d')
    fireEvent.click(screen.getByRole('button', { name: /Add setup/ }))
    fireEvent.change(screen.getByLabelText('Setup name'), { target: { value: 'Fine' } })
    fireEvent.click(within(setupsBar()).getAllByRole('tab')[0])
    fireEvent.click(screen.getByRole('button', { name: /Delete this setup/ }))
    expect(confirm).toHaveBeenCalledWith('Delete setup Setup1?')
    expect(within(setupsBar()).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Fine'])
    expect(stored().q3d.setup_name).toBe('Fine')
    expect(stored().q3d.more_setups).toEqual([])
  })

  it('a driven setup with sweeps names them in the question; No keeps it', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderIt()
    pickSim('drivenmodal')
    fireEvent.click(screen.getByRole('button', { name: /Add setup/ }))
    fireEvent.click(screen.getByRole('button', { name: /Delete this setup/ }))
    expect(confirm).toHaveBeenCalledWith('Delete setup Setup2 and its sweeps?')
    expect(within(setupsBar()).getAllByRole('tab')).toHaveLength(2)
  })
})

describe('the header buttons', () => {
  it('Import, Export and Reset are not shown on the Build & results tab', () => {
    renderIt()
    expect(screen.getByTitle('Reset Model & GDS to defaults')).toBeInTheDocument()
    openTab('Build & results')
    expect(screen.queryByTitle(/^Reset /)).toBeNull()
    expect(screen.queryByTitle('Import settings (JSON)')).toBeNull()
  })

  it('an import dialog closed without a file changes nothing', () => {
    const { container } = renderIt()
    const before = localStorage.getItem('ansysSim.simSettings.v1:flows.py')
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [] } })
    expect(screen.queryByText(/Imported settings|Could not read/)).toBeNull()
    expect(localStorage.getItem('ansysSim.simSettings.v1:flows.py')).toBe(before)
  })
})
