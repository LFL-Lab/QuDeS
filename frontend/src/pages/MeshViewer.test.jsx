// The mesh page: what it asks the backend for and what it hands to the 3D drawing (mocked: jsdom has no WebGL).
//
// Rules:
// - no loaded design: says so; otherwise it sends the stored settings to /mesh/open (the Mesh page's own mesh tab -
//   not a Palace one)
// - the Settings card edits the mesh tab (element sizes, fine-mesh rules, solution frequency, elements per
//   wavelength): a change is saved with the design's settings and re-checks whether the mesh shown is stale; an invalid
//   value blocks Generate
// - a mesh that exists is listed by group (volumes, conductors with their refinement pieces, gaps, interfaces), the
//   metal and volumes are on at first, the interfaces off; only the groups that are on are fetched
// - the presets show exactly their groups; "only" shows one; a conductor's checkbox covers its pieces
// - the section (X / Y / Z) asks for the cut of the volumes that are on, clips the rest, and needs a volume to show a cut
// - Generate posts the settings, follows the status, then lists the new mesh; Cancel stops it
// - a stale mesh and a missing mesh environment are said and the latter blocks Generate
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let sceneProps = null
vi.mock('../components/MeshScene.jsx', () => ({
  default: (props) => {
    sceneProps = props
    return <div data-testid="mesh-scene" />
  },
}))

const { default: MeshViewer } = await import('./MeshViewer.jsx')

const DESIGN = {
  units: 'mm',
  chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }],
  layers: [1],
  components: [],
  shapes: [],
}
const CURRENT = { ok: true, script_path: 'D:\\d\\chip.py', design: DESIGN }

const INFO = {
  points: 1000, tets: 5000, triangles: 800, lines: 0, is_3d: true, bounds: [[-100, -100, -300], [100, 100, 500]],
  meta: { rules: 3, seconds: 12, mesh_bytes: 5 * 1024 ** 2 },
  groups: [
    { name: 'substrate', dim: 3, count: 3000, kind: 'volume', parent: null, label: 'substrate' },
    { name: 'vacuum', dim: 3, count: 2000, kind: 'volume', parent: null, label: 'vacuum' },
    { name: 'conductor_Q1', dim: 2, count: 100, kind: 'conductor', parent: null, label: 'Q1' },
    { name: 'conductor_ground', dim: 2, count: 400, kind: 'conductor', parent: null, label: 'ground' },
    { name: 'conductor_ground@refine_band_1_0', dim: 2, count: 60, kind: 'refine', parent: 'conductor_ground', label: 'ground - band 1' },
    { name: 'refine_gap_1_0', dim: 2, count: 30, kind: 'gap', parent: null, label: 'gap 1' },
    { name: 'substrate___vacuum', dim: 2, count: 90, kind: 'interface', parent: null, label: 'substrate / vacuum interface' },
  ],
}
const f32 = (a) => btoa(String.fromCharCode(...new Uint8Array(new Float32Array(a).buffer)))
const u32 = (a) => btoa(String.fromCharCode(...new Uint8Array(new Uint32Array(a).buffer)))
const SURFACE = (name) => ({ name, dim: 2, positions: f32([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: u32([0, 1, 2]) })
const IDLE = { state: 'idle', dir: null, log: [], error: null, started: null, finished: null, meta: null }
const DONE = { ...IDLE, state: 'done', dir: 'D:\\d\\chip_mesh', finished: 1, meta: INFO.meta }

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let calls
function backend({ current = CURRENT, open, status = IDLE, info = INFO } = {}) {
  calls = []
  const state = { status }
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const path = String(url).replace('/api', '')
    const method = init.method || 'GET'
    calls.push({ path, method, body: init.body ? JSON.parse(init.body) : null })
    if (path === '/design/current') return json(current)
    if (path === '/mesh/open') return json({ dir: 'D:\\d\\chip_mesh', exists: true, stale: false, environment: true, setup_hint: 'uv sync', status: state.status, ...open })
    if (path === '/mesh/info') return json(info)
    if (path.startsWith('/mesh/surface')) return json(SURFACE(decodeURIComponent(path.split('name=')[1])))
    if (path.startsWith('/mesh/section')) {
      return json({ axis: 'z', pos: 0, groups: { substrate: { triangles: f32([0, 0, 0, 1, 0, 0, 0, 1, 0]), lines: f32([0, 0, 0, 1, 0, 0]), cells: 1 } } })
    }
    if (path === '/mesh' && method === 'POST') {
      state.status = {
        ...IDLE, state: 'running', dir: 'D:\\d\\chip_mesh', started: Date.now() / 1000 - 75, log: ['mesh rules: 1 whole-body length(s)'],
        progress: { fraction: 0.4, stage: 'Meshing the surfaces' },
      }
      return json(state.status)
    }
    if (path === '/mesh/status') return json(state.status)
    if (path === '/mesh/cancel') {
      state.status = { ...IDLE, state: 'error', error: 'Canceled.' }
      return json(state.status)
    }
    return json({ detail: `unexpected ${path}` }, 500)
  }))
  return state
}

const renderPage = () => render(<MeshViewer />, { wrapper: MemoryRouter })
const surfaceCalls = () => calls.filter((c) => c.path.startsWith('/mesh/surface')).map((c) => decodeURIComponent(c.path.split('name=')[1]))
const visible = () => [...sceneProps.visible].sort()

beforeEach(() => {
  localStorage.clear()
  sceneProps = null
})
afterEach(() => vi.unstubAllGlobals())

describe('opening', () => {
  it('says so when no design is loaded', async () => {
    backend({ current: null })
    renderPage()
    expect(await screen.findByText(/No design is loaded/)).toBeInTheDocument()
  })

  it('sends the stored settings and lists the mesh that exists', async () => {
    backend({ open: {}, status: DONE })
    renderPage()
    expect(await screen.findByLabelText('Q1')).toBeInTheDocument()
    const open = calls.find((c) => c.path === '/mesh/open')
    expect(open.body.settings.model.project_name).toBeTruthy()
    expect(open.body.settings.mesh).toMatchObject({ freq_ghz: 10, per_wavelength: 3, edge_cells: 4, growth: 0.3, use_mesh_rules: false })
    expect(screen.getByTestId('mesh-stats')).toHaveTextContent('1,000 nodes · 5,000 tetrahedra · 800 triangles · 5.0 MB · 12 s · 3 fine-mesh regions')
  })

  it('shows the volumes and the metal at first, not the interfaces, and fetches only those', async () => {
    backend({ open: {}, status: DONE })
    renderPage()
    await waitFor(() => expect(sceneProps?.layers.length).toBe(6))
    expect(visible()).toEqual(['conductor_Q1', 'conductor_ground', 'conductor_ground@refine_band_1_0', 'refine_gap_1_0', 'substrate', 'vacuum'])
    expect(surfaceCalls().sort()).toEqual(visible())
    expect(surfaceCalls()).not.toContain('substrate___vacuum')
  })

  it('offers Generate when there is no mesh yet', async () => {
    backend({ open: { exists: false } })
    renderPage()
    expect(await screen.findByRole('button', { name: /Generate mesh/ })).toBeEnabled()
    expect(screen.getByText(/No mesh yet/)).toBeInTheDocument()
  })

  it('warns about a stale mesh and about a missing mesh environment', async () => {
    backend({ open: { stale: true }, status: DONE })
    const a = renderPage()
    expect(await screen.findByText(/from before the design or the mesh settings changed/)).toBeInTheDocument()
    a.unmount()
    backend({ open: { exists: false, environment: false } })
    renderPage()
    expect(await screen.findByText(/mesh environment is not set up/)).toBeInTheDocument()
    expect(screen.getByText(/uv sync/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Generate mesh/ })).toBeDisabled()
  })
})

describe('choosing what is shown', () => {
  beforeEach(async () => {
    backend({ open: {}, status: DONE })
    renderPage()
    await screen.findByLabelText('Q1')
    await waitFor(() => expect(sceneProps.layers.length).toBeGreaterThan(0))
  })

  it('"All except substrate and vacuum" hides both volumes and their skin and keeps the rest', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'All except substrate and vacuum' }))
    await waitFor(() => expect(visible()).toEqual(['conductor_Q1', 'conductor_ground', 'conductor_ground@refine_band_1_0', 'refine_gap_1_0']))
    expect(screen.getByLabelText('substrate')).not.toBeChecked()
    expect(screen.getByLabelText('vacuum')).not.toBeChecked()
  })

  it('"Metal only" shows the conductors and their pieces', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Metal only' }))
    await waitFor(() => expect(visible()).toEqual(['conductor_Q1', 'conductor_ground', 'conductor_ground@refine_band_1_0']))
  })

  it('a checkbox turns one group off and on; a newly shown group is fetched once', async () => {
    fireEvent.click(screen.getByLabelText('vacuum'))
    await waitFor(() => expect(visible()).not.toContain('vacuum'))
    fireEvent.click(screen.getByLabelText('substrate / vacuum interface'))
    await waitFor(() => expect(visible()).toContain('substrate___vacuum'))
    await waitFor(() => expect(surfaceCalls()).toContain('substrate___vacuum'))
    fireEvent.click(screen.getByLabelText('substrate / vacuum interface'))
    fireEvent.click(screen.getByLabelText('substrate / vacuum interface'))
    expect(surfaceCalls().filter((n) => n === 'substrate___vacuum')).toHaveLength(1)
  })

  it('"only" shows one group', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Only Q1' }))
    await waitFor(() => expect(visible()).toEqual(['conductor_Q1']))
  })

  it('a conductor row covers its refinement pieces, which can also be switched one by one', async () => {
    fireEvent.click(screen.getByLabelText('ground'))
    await waitFor(() => expect(visible()).not.toContain('conductor_ground@refine_band_1_0'))
    expect(visible()).not.toContain('conductor_ground')
    fireEvent.click(screen.getByRole('button', { name: 'Expand ground' }))
    fireEvent.click(screen.getByLabelText('ground - band 1'))
    await waitFor(() => expect(visible()).toContain('conductor_ground@refine_band_1_0'))
    expect(screen.getByLabelText('ground').indeterminate).toBe(true)
  })

  it('display mode and height stretch go to the drawing', () => {
    expect(sceneProps.display).toBe('both')
    fireEvent.click(screen.getByLabelText('Mesh only'))
    expect(sceneProps.display).toBe('mesh')
    fireEvent.change(screen.getByLabelText('Height stretch'), { target: { value: '8' } })
    expect(sceneProps.zScale).toBe(8)
  })
})

describe('section', () => {
  beforeEach(async () => {
    backend({ open: {}, status: DONE })
    renderPage()
    await screen.findByLabelText('Q1')
    await waitFor(() => expect(sceneProps.layers.length).toBeGreaterThan(0))
  })

  const sectionCalls = () => calls.filter((c) => c.path.startsWith('/mesh/section')).map((c) => decodeURIComponent(c.path))

  it('is off at first; choosing an axis puts the plane in the middle and asks for the visible volumes', async () => {
    expect(sceneProps.section).toBeNull()
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Section plane' })).getByLabelText('Z'))
    await waitFor(() => expect(sectionCalls()).toEqual(['/mesh/section?axis=z&pos=100&groups=substrate,vacuum']))
    expect(sceneProps.section.axis).toBe('z')
    await waitFor(() => expect(sceneProps.section.cut.substrate.cells).toBe(1))
  })

  it('moving the slider re-cuts, and the other side can be kept', async () => {
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Section plane' })).getByLabelText('X'))
    await waitFor(() => expect(sectionCalls()).toHaveLength(1))
    fireEvent.change(screen.getByLabelText('Section position'), { target: { value: '40' } })
    await waitFor(() => expect(sectionCalls().at(-1)).toContain('axis=x&pos=40'))
    fireEvent.click(screen.getByLabelText('Keep the other side'))
    expect(sceneProps.section.flip).toBe(true)
  })

  it('only the visible volumes are cut; with none visible the plane just clips', async () => {
    fireEvent.click(screen.getByLabelText('vacuum'))
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Section plane' })).getByLabelText('Y'))
    await waitFor(() => expect(sectionCalls().at(-1)).toContain('groups=substrate'))
    expect(sectionCalls().at(-1)).not.toContain('vacuum')
    const before = sectionCalls().length
    fireEvent.click(screen.getByRole('button', { name: 'Metal only' }))
    await waitFor(() => expect(screen.getByTestId('section-note')).toHaveTextContent('Show the substrate or the vacuum'))
    expect(sectionCalls()).toHaveLength(before)
    expect(sceneProps.section.cut).toBeNull()
  })

  it('Off removes the plane', async () => {
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Section plane' })).getByLabelText('Z'))
    await waitFor(() => expect(sceneProps.section).not.toBeNull())
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Section plane' })).getByLabelText('Off'))
    expect(sceneProps.section).toBeNull()
  })
})

describe('generating', () => {
  it('posts the settings, follows the job and lists the new mesh when it is done', async () => {
    const state = backend({ open: { exists: false } })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Generate mesh/ }))
    // the progress bar: the step, how far along, how long
    const bar = await screen.findByRole('progressbar', { name: 'Meshing progress' })
    expect(bar).toHaveAttribute('aria-valuenow', '40')
    expect(screen.getByTestId('mesh-progress')).toHaveTextContent(/Meshing the surfaces….*40% · 1 min 1\d s/)
    expect(calls.find((c) => c.path === '/mesh' && c.method === 'POST').body.settings.model).toBeTruthy()
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeInTheDocument()
    state.status = { ...DONE, log: ['wrote mesh.msh'] }
    expect(await screen.findByLabelText('Q1', {}, { timeout: 4000 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Generate again/ })).toBeEnabled()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('Cancel asks the backend to stop and shows what it says', async () => {
    backend({ open: { exists: false } })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Generate mesh/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Cancel/ }))
    expect(await screen.findByText('Canceled.')).toBeInTheDocument()
    expect(calls.some((c) => c.path === '/mesh/cancel')).toBe(true)
  })

  it('shows a refusal from the backend', async () => {
    backend({ open: { exists: false } })
    const real = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url, init) =>
      String(url) === '/api/mesh' && init?.method === 'POST' ? json({ detail: 'The mesh needs the vacuum box' }, 400) : real(url, init)))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Generate mesh/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The mesh needs the vacuum box')
  })
})

describe('settings', () => {
  const card = () => within(screen.getByRole('region', { name: 'Mesh settings' }))

  it('shows the mesh tab: the automatic sizing, its limits, the fine-mesh rules (off) and the wavelength - no padding', async () => {
    backend({ open: { exists: false } })
    renderPage()
    await screen.findByRole('button', { name: /Generate mesh/ })
    expect(card().getByLabelText(/Solution frequency/)).toHaveValue(10)
    expect(card().getByLabelText(/Elements per wavelength/)).toHaveValue(3)
    expect(card().getByLabelText(/Elements across a gap or trace/)).toHaveValue(4)
    expect(card().getByLabelText(/Growth away from edges/)).toHaveValue(0.3)
    expect(card().getByLabelText(/Smallest element/)).toHaveValue(null)
    expect(card().getByLabelText(/Largest element/)).toBeInTheDocument()
    // the vacuum box is the Ansys one (Model & GDS tab of Simulate): no padding of the mesh's own
    expect(card().queryByLabelText(/Vacuum padding/)).toBeNull()
    expect(card().getByLabelText(/Also use the fine-mesh rules/)).not.toBeChecked()
    expect(card().queryByLabelText(/^Mesher/)).toBeNull() // Meshwell only: no choice of mesher
  })

  it('the heading names Meshwell whatever mesher the mesh meta records', async () => {
    backend({ open: {}, status: DONE })
    const { unmount } = renderPage()
    await waitFor(() => expect(screen.getByText(/The initial mesh of the loaded design/)).toHaveTextContent('made here with Meshwell'))
    unmount()
    backend({ open: {}, status: { ...DONE, meta: { ...DONE.meta, mesher: 'other' } } })
    renderPage()
    await waitFor(() => expect(screen.getByText(/The initial mesh of the loaded design/)).toHaveTextContent('made here with Meshwell'))
  })

  it('a change is saved with the design and re-checks the mesh shown; Generate sends it', async () => {
    backend({ open: { exists: false } })
    const { unmount } = renderPage()
    await screen.findByRole('button', { name: /Generate mesh/ })
    fireEvent.change(card().getByLabelText(/Solution frequency/), { target: { value: '6' } })
    fireEvent.change(card().getByLabelText(/Elements per wavelength/), { target: { value: '8' } })
    await waitFor(() => {
      const last = calls.filter((c) => c.path === '/mesh/open').at(-1)
      expect(last.body.settings.mesh).toMatchObject({ freq_ghz: 6, per_wavelength: 8 })
    })
    fireEvent.click(screen.getByRole('button', { name: /Generate mesh/ }))
    await waitFor(() => expect(calls.some((c) => c.path === '/mesh' && c.body?.settings.mesh.freq_ghz === 6)).toBe(true))
    unmount()
    renderPage() // saved: back with the page
    await screen.findByRole('region', { name: 'Mesh settings' })
    expect(card().getByLabelText(/Solution frequency/)).toHaveValue(6)
  })

  it('an invalid value blocks Generate', async () => {
    backend({ open: { exists: false } })
    renderPage()
    await screen.findByRole('button', { name: /Generate mesh/ })
    fireEvent.change(card().getByLabelText(/Largest element/), { target: { value: '-2' } })
    expect(screen.getByRole('button', { name: /Generate mesh/ })).toBeDisabled()
  })
})

describe('framing', () => {
  it('a preset frames the camera on the groups it shows, "Fit view" on the groups that are on', async () => {
    backend({ open: {}, status: DONE })
    renderPage()
    await screen.findByLabelText('Q1')
    await waitFor(() => expect(sceneProps.layers.length).toBe(6))
    const first = sceneProps.fitKey
    expect(sceneProps.bounds).toEqual(INFO.bounds) // the whole mesh at first
    fireEvent.click(screen.getByRole('button', { name: 'Metal only' }))
    await waitFor(() => expect(sceneProps.fitKey).toBeGreaterThan(first))
    expect(sceneProps.bounds).toEqual([[0, 0, 0], [1, 1, 0]]) // the stub triangle of the loaded metal, not the vacuum box
    const second = sceneProps.fitKey
    fireEvent.click(screen.getByRole('button', { name: 'Fit view' }))
    await waitFor(() => expect(sceneProps.fitKey).toBeGreaterThan(second))
  })
})

describe('looking at the mesh', () => {
  it('the view buttons ask the drawing for a standard view', async () => {
    backend({ open: {}, status: DONE })
    renderPage()
    await screen.findByLabelText('Q1')
    const views = within(screen.getByRole('group', { name: 'Standard views' }))
    fireEvent.click(views.getByRole('button', { name: 'Top' }))
    await waitFor(() => expect(sceneProps.view?.name).toBe('top'))
    const first = sceneProps.view.n
    fireEvent.click(views.getByRole('button', { name: 'Iso' }))
    await waitFor(() => expect(sceneProps.view.name).toBe('iso'))
    expect(sceneProps.view.n).not.toBe(first)
  })

  it('"Metal layer (top view)" shows the metal, its pieces and the gaps, from the top', async () => {
    backend({ open: {}, status: DONE })
    renderPage()
    await screen.findByLabelText('Q1')
    fireEvent.click(screen.getByRole('button', { name: 'Metal layer (top view)' }))
    await waitFor(() => expect(visible()).toEqual(['conductor_Q1', 'conductor_ground', 'conductor_ground@refine_band_1_0', 'refine_gap_1_0']))
    await waitFor(() => expect(sceneProps.view?.name).toBe('top'))
  })

  it('with "Pick objects in the view" on, a picked object is shown alone', async () => {
    backend({ open: {}, status: DONE })
    renderPage()
    await screen.findByLabelText('Q1')
    expect(sceneProps.picking).toBe(false)
    fireEvent.click(screen.getByLabelText('Pick objects in the view'))
    await waitFor(() => expect(sceneProps.picking).toBe(true))
    expect(screen.getByTestId('pick-note')).toBeInTheDocument()
    act(() => sceneProps.onPick('conductor_ground'))
    await waitFor(() => expect(visible()).toEqual(['conductor_ground']))
  })
})
