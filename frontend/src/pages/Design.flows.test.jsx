// The Simulate page (pages/Design.jsx) end to end in jsdom: real
// DesignViewer, side panels and SimSettings, with the API client mocked.
//
// How the page talks to the backend (src/api/client.js, api.design.*):
//  - on mount           current()                     -> GET  /design/current
//  - Import / Reload    pickFile(), load(path)
//  - Close / Clear      clear()                       (Clear also forgets the browser's sim settings, then load())
//  - Unite/Subtract/Merge into ground  boolean(op, ids, keepTools)
//  - Undo / Redo        undo() / redo()               (buttons, Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z)
//  - Ports (P)          setPorts(fullList), proposePort(kind, edge, at, layer, source)
//  - Junctions (J)      setJunctions(wires, points)
//  - Open ends (O)      setOpenEnds(fullList), proposeOpenEnd(edge, layer)
//  - Fine mesh          setMeshRules(fullList), proposeMeshRule(shapeIds)
//  - Region             setRegion(spec | null)
//  - Saved states       listStates(), saveState(name, settings), loadState(id), deleteState(id)
// Every edit endpoint returns the whole new result ({design, full_design?,
// region, can_undo, ...}) and the page replaces its state with it
// ("applyEdit"). The page always sends *full lists* (not deltas), with ids /
// names made unique on the client (p1/Port1, w1/wire1, JJ1, o1/open1, m1/mesh1).
//
// Mode -> settings tab: the Port tool opens "HFSS Driven Modal" (where the
// Ports table is), the Junction tool opens "Model & GDS" (Junctions table).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import designState, { DEFAULT_VISIBILITY } from '../state/designState.js'
import {
  LUMPED_PORT, MESH_RULE, POINT, WAVE_PORT, WIRE, makeDesign, makeResult, rect,
} from '../test-utils/designFixtures.js'
import { closePts, installResizeObserver, makePointer, prepareSvg } from '../test-utils/viewerHarness.jsx'
import Design from './Design.jsx'
import { SUBSTRATE_UM, storeThickness } from '../test-utils/processSizes.js'

const api = vi.hoisted(() => {
  const fn = () => vi.fn()
  return {
    design: {
      pickFile: fn(), load: fn(), current: fn(), clear: fn(), boolean: fn(), setRegion: fn(), undo: fn(), redo: fn(),
      setMeshRules: fn(), proposeMeshRule: fn(), setPorts: fn(), proposePort: fn(), setOpenEnds: fn(),
      proposeOpenEnd: fn(), setJunctions: fn(), listStates: fn(), saveState: fn(), loadState: fn(), deleteState: fn(),
      fitCircuit: fn(),
    },
    sim: { exportGds: fn(), scene: fn(), startJob: fn(), currentJob: fn(), job: fn(), cancel: fn(), deleteProject: fn(), reveal: fn() },
    // the junction templates' settings, all empty (backend jj_circuit.py): what the circuit tool asks the user to set
    gdsfab: { junctionTemplates: vi.fn(async () => ({ single: { label: 'Single junction', settings: { metal_gap: null, junction_width: null } } })) },
    hpc: {},
    lom: {},
  }
})
vi.mock('../api/client.js', () => ({ api }))

const SCRIPT = 'D:\\designs\\chip.py'
const PAD_TOP = [[0.4, 0.6], [0.2, 0.6]]

// Backend stand-ins: echo the list back inside a new result, adding the
// derived fields the viewer draws (a port's footprint polygon).
function withPortGeometry(p) {
  if (p.polygon) return p
  if (p.kind === 'wave') return { ...WAVE_PORT, ...p }
  return { ...p, polygon: [rect(0.69, 0.8, 0.71, 0.9)[0]], line: p.a && p.b ? [p.a, p.b] : null, error: null }
}
function echoDesign(base) {
  api.design.setPorts.mockImplementation(async (ports) => makeResult(makeDesign({ ...base, ports: ports.map(withPortGeometry) })))
  api.design.setJunctions.mockImplementation(async (wires, points) => makeResult(makeDesign({ ...base, jj_wires: wires, jj_points: points })))
  api.design.setOpenEnds.mockImplementation(async (ends) => makeResult(makeDesign({ ...base, open_ends: ends })))
  api.design.setMeshRules.mockImplementation(async (rules) => makeResult(makeDesign({ ...base, mesh_rules: rules })))
}

async function renderPage(result = makeResult()) {
  api.design.current.mockResolvedValue(result)
  echoDesign(result.design)
  const utils = render(
    <MemoryRouter>
      <Design />
    </MemoryRouter>,
  )
  await screen.findByText('chip.py')
  // The viewer draws its <svg> one effect later (ResizeObserver size -> fitted view).
  await waitFor(() => expect(utils.container.querySelector('svg.design-svg')).not.toBeNull())
  const svg = prepareSvg(utils.container)
  const pointer = makePointer(svg)
  const q = (sel) => utils.container.querySelector(sel)
  return { ...utils, svg, pointer, q }
}

const key = (k, opts = {}) => fireEvent.keyDown(window, { key: k, ...opts })
const tab = (name) => screen.getByRole('tab', { name: new RegExp(`^${name}`) })
// Picks the simulation in the settings dropdown (it is built, and its settings are the simulation tab).
const pickSim = (k) => fireEvent.change(screen.getByRole('combobox', { name: 'Simulation to build' }), { target: { value: k } })
const pressed = (name) => screen.getByRole('button', { name })
// The "Selected shapes (n)" count (other headers show counts too: Components, Saved states).
const selectedCount = () => screen.getByRole('heading', { name: /^Selected shapes/ }).querySelector('.muted')
const shape = (c, id) => c.querySelector(`.layer-metal [data-shape="${id}"], .layer-cutouts [data-shape="${id}"]`)

beforeEach(() => {
  localStorage.clear()
  Object.assign(designState, {
    result: null, selected: null, selectedComps: [], selectedShapes: [], mode: 'component',
    visibility: { ...DEFAULT_VISIBILITY }, simTab: 'model', simCollapsed: false,
  })
  for (const group of [api.design, api.sim]) for (const f of Object.values(group)) f.mockReset()
  api.design.listStates.mockResolvedValue([])
  api.sim.currentJob.mockResolvedValue(null)
  installResizeObserver()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('loading', () => {
  it('picks up the design the backend already has (GET /design/current) and draws it', async () => {
    const { q } = await renderPage()
    expect(api.design.current).toHaveBeenCalledTimes(1)
    expect(screen.getByText('2 components · loaded in 2.5 s')).toBeInTheDocument()
    expect(q('.layer-metal [data-shape="0"]')).not.toBeNull()
    // Saved states are listed for the loaded script.
    expect(api.design.listStates).toHaveBeenCalled()
  })

  it('does not refetch when the singleton already holds a result (coming back to the page)', async () => {
    designState.result = makeResult()
    render(<MemoryRouter><Design /></MemoryRouter>)
    await screen.findByText('chip.py')
    expect(api.design.current).not.toHaveBeenCalled()
  })

  it('Reload re-runs the same script', async () => {
    await renderPage()
    api.design.load.mockResolvedValue(makeResult(makeDesign(), { elapsed_s: 7 }))
    fireEvent.click(screen.getByRole('button', { name: /Reload/ }))
    await screen.findByText('2 components · loaded in 7.0 s')
    expect(api.design.load).toHaveBeenCalledWith(SCRIPT)
  })

  it('a network error shows a dismissable banner', async () => {
    await renderPage()
    api.design.load.mockRejectedValue(new Error('502 Bad Gateway'))
    fireEvent.click(screen.getByRole('button', { name: /Reload/ }))
    await screen.findByText('502 Bad Gateway')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('502 Bad Gateway')).toBeNull()
  })

  it('shows the backend notice (dismissable) and a post-build script warning', async () => {
    await renderPage(makeResult(makeDesign(), { notice: 'Restored 2 ports from the cache', warning: 'ZeroDivisionError' }))
    expect(screen.getByText('Restored 2 ports from the cache')).toBeInTheDocument()
    expect(screen.getByText('ZeroDivisionError')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Restored 2 ports from the cache')).toBeNull()
  })
})

describe('mode switching and settings tabs', () => {
  it('the Port tool (P) opens the HFSS Driven Modal tab with the Ports table', async () => {
    await renderPage()
    fireEvent.click(tab('Q3D'))
    key('p')
    expect(pressed('Ports')).toHaveAttribute('aria-pressed', 'true')
    expect(tab('HFSS Driven Modal')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Ports drawn in the viewer (0)')).toBeInTheDocument()
    // The Ports panel explains the active port tool.
    expect(screen.getByText(/Click the two ends of the port line \(signal to ground\)/)).toBeInTheDocument()
  })

  it('the Port tool (P) keeps HFSS Driven Terminal when that is the simulation picked, with the same Ports table', async () => {
    await renderPage()
    pickSim('driventerminal')
    fireEvent.click(tab('Model & GDS'))
    key('p')
    expect(tab('HFSS Driven Terminal')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('combobox', { name: 'Simulation to build' })).toHaveValue('driventerminal')
    expect(screen.getByText('Ports drawn in the viewer (0)')).toBeInTheDocument()
  })

  it('the Junction tool (J) opens the Model & GDS tab with the Junctions table', async () => {
    await renderPage()
    pickSim('eigenmode')
    fireEvent.click(pressed('Junctions'))
    expect(tab('Model & GDS')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText(/Draw a wire in the viewer: click from pad to ground/)).toBeInTheDocument()
  })

  it('the tab choice is remembered in designState (persisted)', async () => {
    await renderPage()
    key('p')
    expect(designState.simTab).toBe('sim') // the simulation tab, showing HFSS Driven Modal
    expect(JSON.parse(localStorage.getItem('ansysSim.designViewer.v1')).simTab).toBe('sim')
    expect(screen.getByRole('combobox', { name: 'Simulation to build' })).toHaveValue('drivenmodal')
  })

  it('other tools do not change the tab', async () => {
    await renderPage()
    pickSim('maxwell')
    key('m')
    key('2')
    expect(tab('Maxwell 3D')).toHaveAttribute('aria-selected', 'true')
  })

  it('Metal / Gap mode shows the Selected shapes panel; Open end mode shows the Open ends panel', async () => {
    await renderPage()
    expect(screen.queryByText(/Selected shapes/)).toBeNull()
    key('2')
    expect(screen.getByText(/Selected shapes/)).toBeInTheDocument()
    key('o')
    expect(screen.getByText(/Click a metal edge in the viewer - e.g. the end of a CPW trace/)).toBeInTheDocument()
  })

  it('the mode is remembered in designState', async () => {
    await renderPage()
    key('3')
    expect(designState.mode).toBe('gap')
  })
})

describe('ports (P)', () => {
  it('lumped-line: two clicks POST the full port list with a new 10 um wide lumped port', async () => {
    const { pointer, q } = await renderPage()
    key('p')
    pointer.click(0.7, 0.8)
    pointer.click(0.7, 0.9)
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalledTimes(1))
    expect(api.design.setPorts.mock.calls[0][0]).toEqual([
      { kind: 'lumped', method: 'line', a: closePts([[0.7, 0.8]])[0], b: closePts([[0.7, 0.9]])[0], width_um: 10, layer: 1, id: 'p1', name: 'Port1' },
    ])
    // The returned design has it: listed and drawn.
    await screen.findByText('Ports drawn in the viewer (1)')
    expect(screen.getByText('lumped · drawn')).toBeInTheDocument()
    expect(q('.layer-ports .port-lumped')).not.toBeNull()
  })

  it('new ports get the next free id / name', async () => {
    const { pointer } = await renderPage(makeResult(makeDesign({ ports: [LUMPED_PORT] })))
    key('p')
    pointer.click(0.8, 0.8)
    pointer.click(0.8, 0.9)
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalled())
    const sent = api.design.setPorts.mock.calls[0][0]
    expect(sent.map((p) => [p.id, p.name])).toEqual([['p1', 'Port1'], ['p2', 'Port2']])
  })

  it('saving strips the derived fields (footprint polygon, line, error) - the backend recomputes them', async () => {
    await renderPage(makeResult(makeDesign({ ports: [{ ...LUMPED_PORT, error: 'overlaps metal' }] })))
    key('p')
    const imp = screen.getByLabelText('Port1 impedance')
    fireEvent.change(imp, { target: { value: '75' } })
    fireEvent.blur(imp)
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalled())
    const [sent] = api.design.setPorts.mock.calls[0][0]
    expect(sent.impedance_ohm).toBe(75)
    expect(sent).not.toHaveProperty('polygon')
    expect(sent).not.toHaveProperty('line')
    expect(sent).not.toHaveProperty('error')
    expect(sent).toMatchObject({ id: 'p1', a: [0.7, 0.8], b: [0.7, 0.9], width_um: 10 })
  })

  it('lumped-edge: the clicked edge is proposed as kind "edge", then the proposal is saved as a new port', async () => {
    const { pointer } = await renderPage()
    const prop = { kind: 'lumped', method: 'edge', edge: PAD_TOP, layer: 1, length_um: 30 }
    api.design.proposePort.mockResolvedValue(prop)
    key('p')
    fireEvent.click(pressed('Lumped port from a metal edge'))
    pointer.click(0.3, 0.603)
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalled())
    // proposePort(kind, edge, at, layer, source) - note: `at` before `layer`.
    expect(api.design.proposePort).toHaveBeenCalledWith('edge', PAD_TOP, closePts([[0.3, 0.603]])[0], 1, 'metal')
    expect(api.design.setPorts.mock.calls[0][0]).toEqual([{ ...prop, id: 'p1', name: 'Port1' }])
  })

  it('wave: picking the chip outline proposes a wave port with source "chip"', async () => {
    const { pointer } = await renderPage()
    api.design.proposePort.mockResolvedValue({ kind: 'wave', width_um: 176, height_um: 176 })
    key('p')
    fireEvent.click(pressed('Wave port'))
    pointer.click(0.8, 0.998)
    await waitFor(() => expect(api.design.proposePort).toHaveBeenCalled())
    expect(api.design.proposePort).toHaveBeenCalledWith('wave', [[1, 1], [0, 1]], closePts([[0.8, 0.998]])[0], 1, 'chip')
  })

  it('a rejected proposal shows the backend message (status code stripped) and saves nothing', async () => {
    const { pointer } = await renderPage()
    api.design.proposePort.mockRejectedValue(new Error('400 No CPW at this edge'))
    key('p')
    fireEvent.click(pressed('Wave port'))
    pointer.click(0.8, 0.998)
    await screen.findByText('No CPW at this edge')
    expect(api.design.setPorts).not.toHaveBeenCalled()
  })

  it("wave-line: Draw in the Ports table, two clicks set that port's line_user, then back to the wave tool", async () => {
    const { pointer, container } = await renderPage(makeResult(makeDesign({ ports: [WAVE_PORT] })))
    key('p')
    fireEvent.click(screen.getByRole('button', { name: 'Draw' }))
    expect(screen.getByRole('button', { name: /Drawing/ })).toHaveAttribute('aria-pressed', 'true')
    expect(container.querySelector('.viewer-coords')).toHaveTextContent(/^Click the two ends of the port's integration line/)
    pointer.click(0.95, 0.51)
    pointer.click(0.95, 0.53)
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalled())
    const [sent] = api.design.setPorts.mock.calls[0][0]
    expect(sent.id).toBe('p2')
    expect(sent.line_user).toEqual(closePts([[0.95, 0.51], [0.95, 0.53]]))
    expect(api.design.setPorts.mock.calls[0][0]).toHaveLength(1) // no new port was added
    expect(pressed('Wave port')).toHaveAttribute('aria-pressed', 'true')
  })

  it("lumped port: Draw in the Ports table, two clicks set that port's line_user (and reset line_flip), then back to the wave tool", async () => {
    const { pointer, container } = await renderPage(makeResult(makeDesign({ ports: [{ ...LUMPED_PORT, line_flip: true }] })))
    key('p')
    expect(screen.getByText('auto (body -> ground)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Draw' }))
    expect(container.querySelector('.viewer-coords')).toHaveTextContent(/^Click the two ends of the port's integration line/)
    pointer.click(0.7, 0.82)
    pointer.click(0.7, 0.88)
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalled())
    const [sent] = api.design.setPorts.mock.calls[0][0]
    expect(sent.id).toBe('p1')
    expect(sent.line_user).toEqual(closePts([[0.7, 0.82], [0.7, 0.88]]))
    expect(sent.line_flip).toBe(false)
    expect(api.design.setPorts.mock.calls[0][0]).toHaveLength(1) // no new port was added
  })

  it('lumped port: the Flip button saves line_flip', async () => {
    await renderPage(makeResult(makeDesign({ ports: [LUMPED_PORT] })))
    key('p')
    fireEvent.click(screen.getByRole('button', { name: 'Flip the integration line of Port1' }))
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalled())
    expect(api.design.setPorts.mock.calls[0][0][0].line_flip).toBe(true)
  })

  it('Esc while drawing a wave port line goes back to the wave tool', async () => {
    await renderPage(makeResult(makeDesign({ ports: [WAVE_PORT] })))
    key('p')
    fireEvent.click(screen.getByRole('button', { name: 'Draw' }))
    key('Escape')
    expect(pressed('Wave port')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Draw' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('pressing Draw again stops drawing the line', async () => {
    await renderPage(makeResult(makeDesign({ ports: [WAVE_PORT] })))
    key('p')
    fireEvent.click(screen.getByRole('button', { name: 'Draw' }))
    fireEvent.click(screen.getByRole('button', { name: /Drawing/ }))
    expect(pressed('Wave port')).toHaveAttribute('aria-pressed', 'true')
  })

  it('hovering a Ports row highlights the port in the viewer; clicking the row pins the highlight', async () => {
    const { q } = await renderPage(makeResult(makeDesign({ ports: [LUMPED_PORT] })))
    key('p')
    const row = screen.getByText('lumped · drawn').closest('tr')
    fireEvent.mouseEnter(row)
    expect(q('.layer-ports .port')).toHaveClass('highlight')
    fireEvent.mouseLeave(row)
    expect(q('.layer-ports .port')).not.toHaveClass('highlight')
    fireEvent.click(row)
    expect(q('.layer-ports .port')).toHaveClass('highlight')
  })

  it('deleting a port in the table saves the list without it', async () => {
    await renderPage(makeResult(makeDesign({ ports: [LUMPED_PORT, WAVE_PORT] })))
    key('p')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Port1' }))
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalled())
    expect(api.design.setPorts.mock.calls[0][0].map((p) => p.id)).toEqual(['p2'])
  })
})

// a size of the next wire / junction (the user's: nothing is filled in), typed into the Junctions section
const setNew = (label, value) => {
  const box = screen.getByRole('spinbutton', { name: label })
  fireEvent.change(box, { target: { value } })
  fireEvent.blur(box)
}

describe('junctions (J)', () => {
  it('draw a wire: refused until its width is set, then POST /design/junctions with the new wire (that wide, first layer); the tool switches to points', async () => {
    const { pointer } = await renderPage()
    key('j')
    expect(screen.getByRole('spinbutton', { name: 'Width of new wires' })).toHaveAttribute('aria-invalid', 'true')
    pointer.click(0.6, 0.8)
    pointer.click(0.7, 0.8)
    key('Enter')
    await screen.findByText(/Set the width of new wires/)
    expect(api.design.setJunctions).not.toHaveBeenCalled()
    setNew('Width of new wires', '3')
    pointer.click(0.6, 0.8)
    pointer.click(0.7, 0.8)
    key('Enter')
    await waitFor(() => expect(api.design.setJunctions).toHaveBeenCalled())
    expect(api.design.setJunctions).toHaveBeenCalledWith(
      [{ id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: closePts([[0.6, 0.8], [0.7, 0.8]]) }],
      [],
    )
    expect(pressed('Place junction point')).toHaveAttribute('aria-pressed', 'true')
    await screen.findByDisplayValue('wire1') // listed in the Junctions table
  })

  it('then clicking on the wire adds a junction point (its gap length as set for new junctions)', async () => {
    const { pointer, q } = await renderPage(makeResult(makeDesign({ jj_wires: [WIRE] })))
    key('j')
    setNew('Length of new junctions', '2')
    fireEvent.click(pressed('Place junction point'))
    pointer.click(0.302, 0.752) // snaps to the wire's midpoint (0.3, 0.75)
    await waitFor(() => expect(api.design.setJunctions).toHaveBeenCalled())
    expect(api.design.setJunctions).toHaveBeenCalledWith(
      [WIRE],
      [{ id: 'p1', name: 'JJ1', wire: 'w1', pos: closePts([[0.3, 0.75]])[0], length_um: 2 }],
    )
    await waitFor(() => expect(q('.layer-jj .jj-point')).not.toBeNull())
  })

  it("integration line: Draw on a junction, two clicks store it as that junction's lines_user[arm]", async () => {
    const { pointer } = await renderPage(makeResult(makeDesign({ jj_wires: [WIRE], jj_points: [POINT] })))
    key('j')
    fireEvent.click(screen.getByRole('button', { name: 'Draw the integration line of JJ1' }))
    // Neither the wire nor the point tool is active now (sub-tool 'line').
    expect(pressed('Draw wire')).toHaveAttribute('aria-pressed', 'false')
    expect(pressed('Place junction point')).toHaveAttribute('aria-pressed', 'false')
    pointer.click(0.28, 0.75)
    pointer.click(0.32, 0.75)
    await waitFor(() => expect(api.design.setJunctions).toHaveBeenCalled())
    expect(api.design.setJunctions).toHaveBeenCalledWith([WIRE], [{ ...POINT, lines_user: [closePts([[0.28, 0.75], [0.32, 0.75]])] }])
    expect(pressed('Place junction point')).toHaveAttribute('aria-pressed', 'true')
  })

  it('Esc while drawing an integration line returns to the point tool without saving', async () => {
    await renderPage(makeResult(makeDesign({ jj_wires: [WIRE], jj_points: [POINT] })))
    key('j')
    fireEvent.click(screen.getByRole('button', { name: 'Draw the integration line of JJ1' }))
    key('Escape')
    expect(pressed('Place junction point')).toHaveAttribute('aria-pressed', 'true')
    expect(api.design.setJunctions).not.toHaveBeenCalled()
  })

  it('hovering a junction row highlights it in the viewer', async () => {
    const { q } = await renderPage(makeResult(makeDesign({ jj_wires: [WIRE], jj_points: [POINT] })))
    fireEvent.mouseEnter(screen.getByDisplayValue('JJ1').closest('tr'))
    expect(q('.jj-point')).toHaveClass('highlight')
  })

  it('the circuit tool: its settings set first, a click asks the backend to fit the template there, then saves it as a new circuit', async () => {
    const found = { template: 'single', settings: { metal_gap: 30.4, junction_width: 0.3 }, at: [0.5, 0.5], angle: 0, layer: 1 }
    api.design.fitCircuit.mockResolvedValue(found)
    const { pointer } = await renderPage()
    api.design.setJunctions.mockImplementation(async (wires, points, circuits) =>
      makeResult(makeDesign({ jj_wires: wires, jj_points: points, jj_circuits: circuits.map((c) => ({ ...c, junctions: [{ id: 'jj', name: 'SQ1_jj' }] })) })))
    key('j')
    fireEvent.change(screen.getByRole('combobox', { name: 'Junction circuit direction' }), { target: { value: '90' } })
    // nothing is filled in: Place waits for the settings (the metal gap is measured from the click)
    await screen.findByText('Set these first: junction_width.')
    expect(screen.getByRole('button', { name: 'Place in viewer' })).toBeDisabled()
    fireEvent.click(pressed('Place junction circuit'))
    pointer.click(0.51, 0.5)
    await screen.findByText(/Set the junction circuit's settings first/)
    expect(api.design.fitCircuit).not.toHaveBeenCalled()
    setNew('New circuit junction_width', '0.3')
    expect(screen.queryByText('Set these first: junction_width.')).toBeNull()
    pointer.click(0.51, 0.5)
    await waitFor(() => expect(api.design.setJunctions).toHaveBeenCalled())
    const [at] = closePts([[0.51, 0.5]])
    expect(api.design.fitCircuit).toHaveBeenCalledWith('single', at, 90, { junction_width: 0.3 }) // the single junction is the default template
    expect(api.design.setJunctions).toHaveBeenCalledWith([], [], [{ ...found, id: 'c1', name: 'SQ1', simulate: true, source: 'drawn' }])
    await screen.findByDisplayValue('SQ1') // listed in the Junction circuits table
  })

  it('a click where no template fits shows why and saves nothing', async () => {
    api.design.fitCircuit.mockRejectedValue(new Error('400 Click in the gap between the metal edges, not on the metal.'))
    const { pointer } = await renderPage()
    key('j')
    setNew('New circuit junction_width', '0.3')
    fireEvent.click(pressed('Place junction circuit'))
    pointer.click(0.3, 0.5)
    await screen.findByText(/not on the metal/)
    expect(api.design.setJunctions).not.toHaveBeenCalled()
  })

  it('a failed save shows the error in the Junctions panel', async () => {
    const { pointer } = await renderPage()
    api.design.setJunctions.mockRejectedValue(new Error('422 Wire leaves the chip'))
    key('j')
    setNew('Width of new wires', '3')
    pointer.click(0.6, 0.8)
    pointer.click(0.7, 0.8)
    key('Enter')
    await screen.findByText('Wire leaves the chip')
  })
})

describe('open ends (O)', () => {
  it('clicking a metal edge proposes a cutout for it, then saves it as open1', async () => {
    const { pointer, q } = await renderPage()
    const prop = { edge: PAD_TOP, layer: 1, length_um: 30, margin_um: 5, polygon: [rect(0.2, 0.6, 0.4, 0.63)[0]] }
    api.design.proposeOpenEnd.mockResolvedValue(prop)
    key('o')
    pointer.click(0.3, 0.603)
    await waitFor(() => expect(api.design.setOpenEnds).toHaveBeenCalled())
    expect(api.design.proposeOpenEnd).toHaveBeenCalledWith(PAD_TOP, 1)
    expect(api.design.setOpenEnds).toHaveBeenCalledWith([{ ...prop, id: 'o1', name: 'open1' }])
    await screen.findByText('open1')
    // Hover in the table highlights the drawn cutout.
    fireEvent.mouseEnter(screen.getByText('open1').closest('tr'))
    expect(q('.open-end')).toHaveClass('highlight')
  })

  it('the Open ends panel stays visible outside the tool once there are open ends', async () => {
    const end = { id: 'o1', name: 'open1', length_um: 30, margin_um: 5, polygon: [rect(0.2, 0.6, 0.4, 0.63)[0]] }
    await renderPage(makeResult(makeDesign({ open_ends: [end] })))
    expect(screen.getByText('open1')).toBeInTheDocument()
  })
})

describe('shape selection and boolean edits', () => {
  it('Metal mode: click + Ctrl-click select shapes in order; Unite sends them; the result is selected', async () => {
    const { pointer, container } = await renderPage()
    key('2')
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    pointer.click(0.7, 0.5, { ctrlKey: true }, shape(container, 2))
    expect(selectedCount()).toHaveTextContent('(2)')
    const united = { ...makeDesign().shapes[0], id: 7, element: 'united', polygons: [rect(0.2, 0.4, 1, 0.6)], sources: ['Q1 · pad', 'TL · trace'] }
    api.design.boolean.mockResolvedValue({ ...makeResult(makeDesign({ shapes: [united] }), { can_undo: true }), new_shape_id: 7 })
    fireEvent.click(screen.getByRole('button', { name: /Unite/ }))
    await screen.findByText('Q1 · pad, TL · trace')
    expect(api.design.boolean).toHaveBeenCalledWith('unite', [0, 2], false)
    expect(selectedCount()).toHaveTextContent('(1)')
    expect(pressed('Undo')).toBeEnabled()
  })

  it('Ctrl-clicking a selected shape again removes it; a plain click on empty space clears', async () => {
    const { pointer, container } = await renderPage()
    key('2')
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    pointer.click(0.7, 0.5, { ctrlKey: true }, shape(container, 2))
    pointer.click(0.3, 0.42, { ctrlKey: true }, shape(container, 0))
    expect(selectedCount()).toHaveTextContent('(1)')
    pointer.click(0.8, 0.85)
    expect(selectedCount()).toHaveTextContent('(0)')
  })

  it('Merge into ground sends op "ground" with the selected metal', async () => {
    const { pointer, container } = await renderPage()
    api.design.boolean.mockResolvedValue({ ...makeResult(), new_shape_id: null })
    key('2')
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    fireEvent.click(screen.getByRole('button', { name: /Merge into ground/ }))
    await waitFor(() => expect(api.design.boolean).toHaveBeenCalledWith('ground', [0], false))
  })

  it('a failed boolean shows the backend message in the panel', async () => {
    const { pointer, container } = await renderPage()
    api.design.boolean.mockRejectedValue(new Error('400 Shapes do not overlap'))
    key('2')
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    pointer.click(0.7, 0.5, { ctrlKey: true }, shape(container, 2))
    fireEvent.click(screen.getByRole('button', { name: /Subtract/ }))
    await screen.findByText('Shapes do not overlap')
  })

  it('Gap mode selects cutouts', async () => {
    const { pointer, container } = await renderPage()
    key('3')
    pointer.click(0.15, 0.35, {}, shape(container, 1))
    expect(screen.getByTitle('Q1 · pocket')).toBeInTheDocument()
  })

  it('Esc clears the shape selection', async () => {
    const { pointer, container } = await renderPage()
    key('2')
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    key('Escape')
    expect(selectedCount()).toHaveTextContent('(0)')
  })
})

describe('undo / redo', () => {
  it('buttons are disabled unless the backend says there is something to undo / redo', async () => {
    await renderPage()
    expect(pressed('Undo')).toBeDisabled()
    expect(pressed('Redo')).toBeDisabled()
    key('z', { ctrlKey: true })
    expect(api.design.undo).not.toHaveBeenCalled()
  })

  it('Undo button and Ctrl+Z call undo(); Ctrl+Y and Ctrl+Shift+Z call redo()', async () => {
    await renderPage(makeResult(makeDesign(), { can_undo: true, can_redo: true }))
    const next = makeResult(makeDesign(), { can_undo: true, can_redo: true })
    api.design.undo.mockResolvedValue(next)
    api.design.redo.mockResolvedValue(next)
    fireEvent.click(pressed('Undo'))
    await waitFor(() => expect(api.design.undo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(pressed('Undo')).toBeEnabled())
    key('z', { ctrlKey: true })
    await waitFor(() => expect(api.design.undo).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(pressed('Redo')).toBeEnabled())
    key('y', { ctrlKey: true })
    await waitFor(() => expect(api.design.redo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(pressed('Redo')).toBeEnabled())
    key('Z', { ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(api.design.redo).toHaveBeenCalledTimes(2))
  })

  it('Ctrl+Z inside a text field is left to the field', async () => {
    await renderPage(makeResult(makeDesign(), { can_undo: true }))
    fireEvent.keyDown(screen.getByPlaceholderText('Filter by name or type'), { key: 'z', ctrlKey: true })
    expect(api.design.undo).not.toHaveBeenCalled()
  })
})

describe('fine mesh', () => {
  it('Object mode: select Q1, "Fine-mesh selection" proposes rules for its metal (no cutouts / junctions / helpers) and saves them', async () => {
    const { pointer, container } = await renderPage()
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    const prop = { ...MESH_RULE, id: undefined, name: undefined }
    api.design.proposeMeshRule.mockResolvedValue([prop])
    fireEvent.click(screen.getByRole('button', { name: /Fine-mesh selection/ }))
    await waitFor(() => expect(api.design.setMeshRules).toHaveBeenCalled())
    expect(api.design.proposeMeshRule).toHaveBeenCalledWith([0])
    expect(api.design.setMeshRules).toHaveBeenCalledWith([{ ...prop, id: 'm1', name: 'mesh1' }])
    await screen.findByText('Fine mesh (1)')
  })

  it('Fine-mesh selection is disabled with nothing selected', async () => {
    await renderPage()
    expect(screen.getByRole('button', { name: /Fine-mesh selection/ })).toBeDisabled()
  })

  it('a body that already has a rule is not proposed twice', async () => {
    const { pointer, container } = await renderPage(makeResult(makeDesign({ mesh_rules: [MESH_RULE] })))
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    api.design.proposeMeshRule.mockResolvedValue([{ ...MESH_RULE, id: undefined }])
    fireEvent.click(screen.getByRole('button', { name: /Fine-mesh selection/ }))
    await screen.findByText('The selection already has fine-mesh rules - edit them in the Fine mesh list.')
    expect(api.design.setMeshRules).not.toHaveBeenCalled()
  })

  it('hovering a rule shows its band and its metal in the viewer; clicking the row pins it', async () => {
    const { q } = await renderPage(makeResult(makeDesign({ mesh_rules: [MESH_RULE] })))
    const row = screen.getByText('Q1', { selector: 'strong' }).closest('tr')
    fireEvent.mouseEnter(row)
    expect(q('path.mesh-band-preview')).not.toBeNull()
    expect([...document.querySelectorAll('.overlay-mesh [data-shape]')].map((p) => p.getAttribute('data-shape'))).toEqual(['0'])
    fireEvent.mouseLeave(row)
    expect(q('path.mesh-band-preview')).toBeNull()
    fireEvent.click(row)
    fireEvent.mouseLeave(row)
    expect(q('path.mesh-band-preview')).not.toBeNull()
  })

  it('a gap rule highlights its gap preview (no metal outline)', async () => {
    const gapRule = { id: 'm1', name: 'mesh1', kind: 'gap', label: 'Q1 gap', shapes: [['Q1', 'pocket']], length_um: 5,
      gap_preview: [rect(0.1, 0.3, 0.5, 0.7)] }
    const { q } = await renderPage(makeResult(makeDesign({ mesh_rules: [gapRule] })))
    fireEvent.mouseEnter(screen.getByText('Q1 gap').closest('tr'))
    expect(q('path.mesh-band-preview').getAttribute('d')).toBe('M0.1 -0.3L0.5 -0.3L0.5 -0.7L0.1 -0.7L0.1 -0.3Z')
    expect(q('.overlay-mesh')).toBeNull()
  })

  it('a rule with cut regions: hovering one region row lights only that region', async () => {
    const rule = { ...MESH_RULE, cuts: [[[0.3, 0.35], [0.3, 0.65]]], pieces_preview: [
      { polygons: [rect(0.2, 0.4, 0.3, 0.6)], k: 0, mesh_um: 100, class_mesh_um: 100, area_um2: 20000 },
      { polygons: [rect(0.3, 0.4, 0.4, 0.6)], k: 0, mesh_um: 100, class_mesh_um: 100, area_um2: 20000 },
    ] }
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [rule] })))
    fireEvent.mouseEnter(screen.getByText(/region 2/).closest('tr'))
    const pieces = container.querySelectorAll('path.mesh-piece-preview')
    expect(pieces).toHaveLength(2)
    expect(pieces[0]).not.toHaveClass('active')
    expect(pieces[1]).toHaveClass('active')
    expect(container.querySelector('.mesh-band-preview')).toBeNull() // band only for the whole rule
  })

  it('Draw cut lines: the viewer draws a line across the metal and it is appended to the rule\'s cuts', async () => {
    const { pointer, container } = await renderPage(makeResult(makeDesign({ mesh_rules: [MESH_RULE] })))
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    expect(container.querySelector('.design-viewer')).toHaveClass('mode-meshcut')
    pointer.click(0.25, 0.35)
    pointer.click(0.25, 0.65)
    key('Enter')
    await waitFor(() => expect(api.design.setMeshRules).toHaveBeenCalled())
    expect(api.design.setMeshRules).toHaveBeenCalledWith([{ ...MESH_RULE, cuts: [closePts([[0.25, 0.35], [0.25, 0.65]])] }])
  })

  it('Esc ends drawing mesh cuts (back to Object select)', async () => {
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [MESH_RULE] })))
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    key('Escape')
    expect(container.querySelector('.design-viewer')).toHaveClass('mode-component')
  })

  it('"Done drawing" also ends it', async () => {
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [MESH_RULE] })))
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    fireEvent.click(screen.getByRole('button', { name: /Done drawing/ }))
    expect(container.querySelector('.design-viewer')).toHaveClass('mode-component')
  })

  it('deleting the rule being cut leaves meshcut mode', async () => {
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [MESH_RULE] })))
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete mesh1' }))
    await waitFor(() => expect(container.querySelector('.design-viewer')).toHaveClass('mode-component'))
    expect(api.design.setMeshRules).toHaveBeenCalledWith([])
  })
})

describe('Driven Terminal and wave-port integration lines', () => {
  it('picking Driven Terminal hides the integration line of a wave port in the viewer and the Ports panel; Driven Modal shows it again', async () => {
    const { container } = await renderPage(makeResult(makeDesign({ ports: [WAVE_PORT, LUMPED_PORT] })))
    const waveLine = () => container.querySelector('.port.port-wave .port-intline')
    pickSim('drivenmodal')
    await waitFor(() => expect(waveLine()).not.toBeNull())
    pickSim('driventerminal')
    await waitFor(() => expect(waveLine()).toBeNull())
    expect(container.querySelector('.port.port-lumped .port-intline')).not.toBeNull() // lumped: still used (its reference)
    expect(screen.getByText('not used (terminal)')).toBeInTheDocument()
    pickSim('drivenmodal')
    await waitFor(() => expect(waveLine()).not.toBeNull())
  })
})

describe('simulation region', () => {
  const regionResult = (region) => makeResult(makeDesign(), { region, full_design: makeDesign() })

  it('Selected objects: Apply sends the selected components with numeric extra ground', async () => {
    const { pointer, container } = await renderPage()
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    fireEvent.change(screen.getByLabelText('Extra ground left (µm)'), { target: { value: '50' } })
    const region = { method: 'objects', components: ['Q1'], outer: [0.05, 0.3, 0.5, 0.7], inner: [0.1, 0.3, 0.5, 0.7],
      extend: { left: 50, right: 0, top: 0, bottom: 0 } }
    api.design.setRegion.mockResolvedValue(regionResult(region))
    fireEvent.click(screen.getByRole('button', { name: /Apply region/ }))
    await screen.findByText(/Simulating/, { selector: 'p' })
    expect(api.design.setRegion).toHaveBeenCalledWith({ method: 'objects', components: ['Q1'], extend: { left: 50, right: 0, top: 0, bottom: 0 } })
    await waitFor(() => expect(screen.getByText(/Simulating/, { selector: 'p' })).toHaveTextContent('Simulating 1 object'))
  })

  it('Full chip (reset) sends a null region', async () => {
    const region = { method: 'objects', components: ['Q1'], outer: [0.1, 0.3, 0.5, 0.7], inner: [0.1, 0.3, 0.5, 0.7],
      extend: { left: 0, right: 0, top: 0, bottom: 0 } }
    await renderPage(regionResult(region))
    api.design.setRegion.mockResolvedValue(makeResult())
    fireEvent.click(screen.getAllByRole('button', { name: /Full chip/ }).at(-1))
    await waitFor(() => expect(api.design.setRegion).toHaveBeenCalledWith(null))
    await screen.findByText('Simulating the full chip.')
  })

  it('Cut lines: draw a vertical cut, pick the right piece, Apply sends rect + cuts; the tool returns to select', async () => {
    const { pointer, container } = await renderPage()
    fireEvent.click(screen.getByRole('tab', { name: /Cut lines/ }))
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    expect(pressed('Cut chip')).toHaveAttribute('aria-pressed', 'true')
    pointer.click(0.75, 0.1)
    pointer.click(0.76, 0.9)
    expect(screen.getByText(/Vertical at x = 750 µm/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Pick piece to keep/ }))
    expect(container.querySelector('.design-viewer')).toHaveClass('picking')
    pointer.click(0.9, 0.5)
    expect(screen.getByText('Keeping a piece of 250 µm × 1 mm.')).toBeInTheDocument()
    const region = { method: 'cut', components: [], cuts: { x: [0.75], y: [] }, outer: [0.75, 0, 1, 1], inner: [0.75, 0, 1, 1],
      extend: { left: 0, right: 0, top: 0, bottom: 0 } }
    api.design.setRegion.mockResolvedValue(regionResult(region))
    fireEvent.click(screen.getByRole('button', { name: /Apply region/ }))
    await waitFor(() => expect(api.design.setRegion).toHaveBeenCalled())
    expect(api.design.setRegion).toHaveBeenCalledWith({
      method: 'cut',
      rect: [expect.closeTo(0.75, 6), 0, 1, 1],
      cuts: { x: [expect.closeTo(0.75, 6)], y: [] },
      extend: { left: 0, right: 0, top: 0, bottom: 0 },
    })
    await waitFor(() => expect(container.querySelector('.design-viewer')).toHaveClass('mode-component'))
  })

  it('Cut inside an applied objects region: the cut tool shows the region, its pieces are of it, Apply sends `within`', async () => {
    // Q1 picked with 200 um of ground above and below: the region is 0..0.5 x 0.2..0.8; the chip is 0..1 x 0..1
    const area = [0, 0.2, 0.5, 0.8]
    const region = { method: 'objects', components: ['Q1'], inner: [0, 0.4, 0.5, 0.6], outer: area,
      extend: { left: 0, right: 0, top: 200, bottom: 200 } }
    const { svg, container } = await renderPage(makeResult(makeDesign({ bounds: area, chips: [{ name: 'main', bounds: area }] }),
      { region, full_design: makeDesign() }))
    const pointer = makePointer(svg, area) // the viewer is fitted to the region
    key('c')
    pointer.click(0.25, 0.3)
    pointer.click(0.26, 0.7)
    expect(screen.getByText(/Vertical at x = 250 µm/)).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /Cut inside the region of Q1/ })).toBeChecked()
    // its extra ground is already in what is cut: none is added again
    expect(screen.getByLabelText('Extra ground top (µm)')).toHaveValue(0)
    fireEvent.click(screen.getByRole('button', { name: /Pick piece to keep/ }))
    pointer.click(0.4, 0.5)
    expect(screen.getByText('Keeping a piece of 250 µm × 600 µm.')).toBeInTheDocument() // the region's height, not the chip's
    api.design.setRegion.mockResolvedValue(makeResult(makeDesign(), {
      region: { method: 'cut', rect: [0.25, 0.2, 0.5, 0.8], cuts: { x: [0.25], y: [] }, inner: [0.25, 0.2, 0.5, 0.8],
        outer: [0.25, 0.2, 0.5, 0.8], extend: { left: 0, right: 0, top: 0, bottom: 0 }, within: { method: 'objects', components: ['Q1'], extend: region.extend } },
      full_design: makeDesign(), region_base: makeDesign({ bounds: area, chips: [{ name: 'main', bounds: area }] }) }))
    fireEvent.click(screen.getByRole('button', { name: /Apply region/ }))
    await waitFor(() => expect(api.design.setRegion).toHaveBeenCalled())
    expect(api.design.setRegion).toHaveBeenCalledWith({
      method: 'cut',
      rect: [expect.closeTo(0.25, 6), 0.2, 0.5, 0.8],
      cuts: { x: [expect.closeTo(0.25, 6)], y: [] },
      extend: { left: 0, right: 0, top: 0, bottom: 0 },
      within: { method: 'objects', components: ['Q1'], extend: { left: 0, right: 0, top: 200, bottom: 200 } },
    })
    await waitFor(() => expect(screen.getByText(/Simulating/, { selector: 'p' })).toHaveTextContent('a piece cut from 1 object'))
    expect(container.querySelector('.design-viewer')).toHaveClass('mode-component')
  })

  it('Cut inside the region can be turned off: the cuts go across the whole chip again', async () => {
    const area = [0, 0.2, 0.5, 0.8]
    const region = { method: 'objects', components: ['Q1'], inner: area, outer: area, extend: { left: 0, right: 0, top: 0, bottom: 0 } }
    const { pointer } = await renderPage(makeResult(makeDesign({ bounds: area, chips: [{ name: 'main', bounds: area }] }),
      { region, full_design: makeDesign() }))
    fireEvent.click(screen.getByRole('tab', { name: /Cut lines/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Cut inside the region of Q1/ }))
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    pointer.click(0.25, 0.3)
    pointer.click(0.26, 0.7)
    fireEvent.click(screen.getByRole('button', { name: /Pick piece to keep/ }))
    pointer.click(0.4, 0.5)
    expect(screen.getByText(/Keeping a piece/)).toHaveTextContent('Keeping a piece of 750 µm × 1 mm.') // x 0.25..1 of the chip, all its height
  })

  it('removing a cut drops the picked piece', async () => {
    const { pointer } = await renderPage()
    key('c')
    pointer.click(0.75, 0.1)
    pointer.click(0.76, 0.9)
    fireEvent.click(screen.getByRole('button', { name: /Pick piece to keep/ }))
    pointer.click(0.9, 0.5)
    fireEvent.click(screen.getByRole('button', { name: 'Remove cut' }))
    expect(screen.queryByText(/Keeping a piece/)).toBeNull()
  })

  it('a region error from the backend is shown in the panel', async () => {
    const { pointer, container } = await renderPage()
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    api.design.setRegion.mockRejectedValue(new Error('400 Region has no metal'))
    fireEvent.click(screen.getByRole('button', { name: /Apply region/ }))
    await screen.findByText('Region has no metal')
  })
})

describe('close / clear saved data', () => {
  it('Close without edits unloads straight away', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    await renderPage()
    api.design.clear.mockResolvedValue(null)
    fireEvent.click(screen.getByRole('button', { name: /Close/ }))
    await screen.findByText('No design loaded')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('Close with edits asks first, listing what is discarded; canceling keeps everything', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await renderPage(makeResult(makeDesign({ ports: [LUMPED_PORT], jj_wires: [WIRE], mesh_rules: [MESH_RULE] }), { can_undo: true }))
    fireEvent.click(screen.getByRole('button', { name: /Close/ }))
    const msg = confirm.mock.calls[0][0]
    for (const s of ['unite/subtract edits', '1 junction wire(s) and their points', '1 port(s)', '1 fine-mesh rule(s) with their cut lines']) {
      expect(msg).toContain(s)
    }
    expect(api.design.clear).not.toHaveBeenCalled()
    expect(screen.getByText('chip.py')).toBeInTheDocument()
  })

  it('Clear saved data: confirm, POST /design/clear, forget the sim settings, then load the script fresh', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await renderPage()
    const settingsKey = `ansysSim.simSettings.v1:${SCRIPT}`
    expect(localStorage.getItem(settingsKey)).not.toBeNull() // SimSettings saved its defaults
    api.design.clear.mockResolvedValue(null)
    const removed = vi.spyOn(Storage.prototype, 'removeItem')
    api.design.load.mockResolvedValue(makeResult())
    fireEvent.click(screen.getByRole('button', { name: /Clear saved data/ }))
    await waitFor(() => expect(api.design.load).toHaveBeenCalledWith(SCRIPT))
    expect(confirm.mock.calls[0][0]).toContain('the simulation settings for this script (all tabs)')
    expect(api.design.clear.mock.invocationCallOrder[0]).toBeLessThan(api.design.load.mock.invocationCallOrder[0])
    expect(removed).toHaveBeenCalledWith(settingsKey)
  })

  it('while Clear saved data reruns the script the page says so (not "No design loaded"); then Import works again', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await renderPage()
    api.design.clear.mockResolvedValue(null)
    let finish
    api.design.load.mockReturnValue(new Promise((r) => { finish = r }))
    fireEvent.click(screen.getByRole('button', { name: /Clear saved data/ }))
    await waitFor(() => expect(api.design.load).toHaveBeenCalledWith(SCRIPT))
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('Running chip.py…')
    expect(screen.queryByText('No design loaded')).toBeNull()
    // the loading view has its own class: '.design-empty' (what tutorials wait for) means the empty page only
    expect(status).toHaveClass('design-loading')
    expect(document.querySelector('.design-empty')).toBeNull()
    expect(screen.getAllByRole('button', { name: /Import Python file/ })[0]).toBeDisabled() // while it runs
    await act(async () => finish(makeResult()))
    await screen.findByText('chip.py')
    await waitFor(() => expect(screen.getByRole('button', { name: /Import Python file/ })).toBeEnabled())
  })

  it('Clear saved data canceled does nothing', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Clear saved data/ }))
    expect(api.design.clear).not.toHaveBeenCalled()
  })
})

describe('saved states', () => {
  const STATE = { id: 's1', name: 'Q3D fine', saved_at: 1700000000, summary: { simulation: 'q3d', ports: 1 } }

  it('lists the states of the loaded script', async () => {
    api.design.listStates.mockResolvedValue([STATE])
    await renderPage()
    expect(await screen.findByText('Q3D fine')).toBeInTheDocument()
    expect(screen.getByText('q3d · 1 port')).toBeInTheDocument()
  })

  it('Save sends the name and the current (normalized) simulation settings, then refreshes the list', async () => {
    await renderPage()
    api.design.saveState.mockResolvedValue({ id: 's2' })
    api.design.listStates.mockResolvedValue([{ ...STATE, id: 's2', name: 'mine' }])
    fireEvent.change(screen.getByLabelText('State name'), { target: { value: ' mine ' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await screen.findByText('mine')
    const [name, settings] = api.design.saveState.mock.calls[0]
    expect(name).toBe('mine')
    expect(settings).toEqual(expect.objectContaining({ model: expect.any(Object) }))
  })

  it('Load asks first, then replaces the design with the saved one', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.design.listStates.mockResolvedValue([STATE])
    await renderPage()
    const saved = makeResult(makeDesign({ components: [{ name: 'Q9', id: 9, class_name: 'TransmonCross', module: 'x', shape_count: 0, options: {} }] }))
    api.design.loadState.mockResolvedValue({ design: saved, settings: null })
    fireEvent.click(await screen.findByRole('button', { name: 'Load Q3D fine' }))
    await waitFor(() => expect(api.design.loadState).toHaveBeenCalledWith('s1'))
    await waitFor(() => expect(document.querySelector('[data-name="Q9"]')).not.toBeNull())
  })

  it('Delete asks, deletes and refreshes', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.design.listStates.mockResolvedValue([STATE])
    await renderPage()
    api.design.deleteState.mockResolvedValue(null)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Q3D fine' }))
    await waitFor(() => expect(api.design.deleteState).toHaveBeenCalledWith('s1'))
    expect(api.design.listStates).toHaveBeenCalledTimes(2)
  })
})

describe('component list, inspector and display', () => {
  it('clicking a component in the list selects it and shows its options; Zoom zooms the viewer to it', async () => {
    const { svg, container } = await renderPage()
    fireEvent.click(container.querySelector('[data-name="Q1"]'))
    const inspector = container.querySelector('.inspector')
    expect(within(inspector).getByText('TransmonPocket · 5 shapes')).toBeInTheDocument()
    expect(within(inspector).getByText('pos_x')).toBeInTheDocument()
    expect(container.querySelectorAll('.overlay-selected [data-shape]').length).toBeGreaterThan(0)
    const before = svg.getAttribute('viewBox')
    fireEvent.click(within(inspector).getByRole('button', { name: /Zoom/ }))
    expect(svg.getAttribute('viewBox')).not.toBe(before)
  })

  it('clicking the selected component again deselects it', async () => {
    const { container } = await renderPage()
    fireEvent.click(container.querySelector('[data-name="Q1"]'))
    fireEvent.click(container.querySelector('[data-name="Q1"]'))
    expect(container.querySelector('.inspector')).toBeNull()
  })

  it('in Metal mode, a component in the list selects its metal shapes (Gap mode: its gaps)', async () => {
    const { container } = await renderPage()
    key('2')
    fireEvent.click(container.querySelector('[data-name="Q1"]'))
    // pad + the Qiskit Metal junction; not the pocket (a gap) or the helper
    expect(selectedCount()).toHaveTextContent('(2)')
    key('3')
    fireEvent.click(container.querySelector('[data-name="TL"]'))
    expect(screen.getByTitle('TL · trace_gap')).toBeInTheDocument()
  })

  it('the filter matches name or class', async () => {
    const { container } = await renderPage()
    fireEvent.change(screen.getByPlaceholderText('Filter by name or type'), { target: { value: 'route' } })
    expect(container.querySelector('[data-name="Q1"]')).toBeNull()
    expect(container.querySelector('[data-name="TL"]')).not.toBeNull()
  })

  it('hovering a component in the list outlines it in the viewer', async () => {
    const { container } = await renderPage()
    fireEvent.mouseEnter(container.querySelector('[data-name="TL"]'))
    expect([...container.querySelectorAll('.overlay-hovered [data-shape]')].map((p) => p.getAttribute('data-shape')).sort())
      .toEqual(['2', '3', '6'])
  })

  it('Display toggles hide viewer layers and are persisted', async () => {
    const { container } = await renderPage()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Metal' }))
    expect(container.querySelector('.layer-metal')).toBeNull()
    expect(JSON.parse(localStorage.getItem('ansysSim.designViewer.v1')).visibility.metal).toBe(false)
  })

  it('per-layer toggles appear with more than one layer', async () => {
    const d = makeDesign({ layers: [1, 2] })
    d.shapes = d.shapes.map((s) => (s.id === 2 ? { ...s, layer: 2 } : s))
    const { container } = await renderPage(makeResult(d))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Layer 2' }))
    expect(container.querySelector('.layer-metal [data-shape="2"]')).toBeNull()
    expect(container.querySelector('.layer-metal [data-shape="0"]')).not.toBeNull()
  })

  it('Esc in Object mode clears the component selection', async () => {
    const { container } = await renderPage()
    fireEvent.click(container.querySelector('[data-name="Q1"]'))
    await act(async () => key('Escape'))
    expect(container.querySelector('.inspector')).toBeNull()
  })
})

describe('3D model', () => {
  it('the viewer button under zoom / fit opens the 3D model of the current settings, and it closes again', async () => {
    api.sim.scene.mockResolvedValue({
      units: 'um', substrate: [0, 0, -SUBSTRATE_UM, 1000, 1000, 0], box: null, layers: [], ports: [], bounds: [[0, 0, -SUBSTRATE_UM], [1000, 1000, 0]],
    })
    storeThickness(SCRIPT) // the substrate and metal thicknesses are the user's (the 3D model needs them)
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '3D model' }))
    const dialog = await screen.findByRole('dialog', { name: '3D model' })
    expect(api.sim.scene).toHaveBeenCalledTimes(1)
    expect(api.sim.scene.mock.calls[0][0]).toHaveProperty('model')
    await within(dialog).findByText(new RegExp(`Substrate ${SUBSTRATE_UM}`))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: '3D model' })).toBeNull()
  })
})
