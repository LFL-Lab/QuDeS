// The Simulate page (pages/Design.jsx): how the page answers what its viewer and its settings panel tell it.
//
// The page holds the loaded design (from the backend: api.design.*) and passes it to two big children:
//   - DesignViewer draws it and reports what the person did there: a cross-section line drawn, an edge picked for an
//     open end, a junction wire / point / integration line drawn, a port object clicked, a cut line drawn for a
//     fine-mesh rule, an edge picked to leave out of (or put along) a rule's band inside the metal;
//   - SimSettings shows the settings, and inside it the page's own panels (Open ends, Fine mesh, Ports, Junctions).
// Both are replaced here by stand-ins that only record the props they get, so each test plays one event from them
// and checks what the page sends to the (mocked) backend and what it passes back down. The rules:
//   - every edit sends the whole new list (setOpenEnds, setJunctions, setMeshRules, setPorts) with ids / names made
//     unique on the client (o1 / open1, w1 / wire1, p1 / JJ1); the result replaces the page's design;
//   - the cross-section line lives in the settings in millimeters; the viewer draws it in the design's units;
//   - drawing mesh cut lines ('meshcut') and picking band edges ('bandedge') are viewer modes tied to one rule: the
//     same button ends them, and they end by themselves when that rule is gone;
//   - hovering a fine-mesh entry tells the viewer what to light up: the rule's metal, its band divisions (all, or the
//     one hovered), or the strips of its band inside the metal;
//   - another browser tab that changed the design ('design' broadcast) makes the page fetch it again.
// The full page with the real viewer is in Design.test.jsx / Design.flows.test.jsx / Design.finemesh.test.jsx.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import designState, { DEFAULT_VISIBILITY } from '../state/designState.js'
import { MESH_RULE, WIRE, POINT, LUMPED_PORT, makeDesign, makeResult, rect } from '../test-utils/designFixtures.js'
import Design from './Design.jsx'

const api = vi.hoisted(() => {
  const fn = () => vi.fn()
  return {
    design: {
      pickFile: fn(), load: fn(), current: fn(), clear: fn(), boolean: fn(), setRegion: fn(), undo: fn(), redo: fn(),
      setMeshRules: fn(), proposeMeshRule: fn(), setPorts: fn(), proposePort: fn(), setOpenEnds: fn(), sample: fn(),
      proposeOpenEnd: fn(), setJunctions: fn(), listStates: fn(), saveState: fn(), loadState: fn(), deleteState: fn(),
    },
    sim: {},
  }
})
vi.mock('../api/client.js', () => ({ api }))

const seen = vi.hoisted(() => ({ viewer: null, sim: null, gds: null }))
vi.mock('../components/DesignViewer.jsx', () => ({
  default: (p) => {
    seen.viewer = p
    return <div data-testid="viewer" data-mode={p.mode} />
  },
}))
vi.mock('../components/SimSettings.jsx', () => ({
  default: (p) => {
    seen.sim = p
    return <div data-testid="sim-settings" />
  },
}))
vi.mock('../components/GdsImportDialog.jsx', () => ({
  default: (p) => {
    seen.gds = p
    return p.open ? <div role="dialog" aria-label={p.title} /> : null
  },
}))

const viewer = () => seen.viewer
const mode = () => screen.getByTestId('viewer').dataset.mode
const panel = (title) => seen.sim.modelExtra.find((x) => x.title.startsWith(title)).node.props
const junctions = () => seen.sim.customSections.junctions({ rows: [], setRows: () => {}, errors: {}, settings: {} }).props
const ports = () => seen.sim.tabExtras.drivenmodal.node.props

async function renderPage(result = makeResult()) {
  api.design.current.mockResolvedValue(result)
  const utils = render(
    <MemoryRouter>
      <Design />
    </MemoryRouter>,
  )
  await screen.findByTestId('viewer')
  return utils
}
// The backend echoes an edit back as a new result.
function echo(base = makeDesign()) {
  api.design.setMeshRules.mockImplementation(async (rules) => makeResult(makeDesign({ ...base, mesh_rules: rules })))
  api.design.setOpenEnds.mockImplementation(async (ends) => makeResult(makeDesign({ ...base, open_ends: ends })))
  api.design.setJunctions.mockImplementation(async (wires, points) => makeResult(makeDesign({ ...base, jj_wires: wires, jj_points: points })))
  api.design.setPorts.mockImplementation(async (list) => makeResult(makeDesign({ ...base, ports: list })))
}

beforeEach(() => {
  localStorage.clear()
  Object.assign(designState, {
    result: null, selected: null, selectedComps: [], selectedShapes: [], selectedPortObjs: [], mode: 'component',
    visibility: { ...DEFAULT_VISIBILITY }, simTab: 'model', simCollapsed: false,
  })
  for (const f of Object.values(api.design)) f.mockReset()
  api.design.listStates.mockResolvedValue([])
  seen.viewer = null
  seen.sim = null
  echo()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a design changed in another connected tab', () => {
  it('is fetched again and shown', async () => {
    await renderPage()
    expect(screen.getByText('2 components · loaded in 2.5 s')).toBeInTheDocument()
    const one = makeResult(makeDesign({ components: [makeDesign().components[0]] }), { elapsed_s: 1 })
    api.design.current.mockResolvedValue(one)
    act(() => window.dispatchEvent(new CustomEvent('qudes:changed', { detail: { topic: 'design' } })))
    expect(await screen.findByText('1 components · loaded in 1.0 s')).toBeInTheDocument()
    expect(designState.result).toBe(one)
  })

  it('another topic, or a failing fetch, changes nothing', async () => {
    await renderPage()
    act(() => window.dispatchEvent(new CustomEvent('qudes:changed', { detail: { topic: 'settings' } })))
    expect(api.design.current).toHaveBeenCalledTimes(1)
    api.design.current.mockRejectedValue(new Error('offline'))
    act(() => window.dispatchEvent(new CustomEvent('qudes:changed', { detail: { topic: 'design' } })))
    await waitFor(() => expect(api.design.current).toHaveBeenCalledTimes(2))
    expect(screen.getByText('2 components · loaded in 2.5 s')).toBeInTheDocument()
  })
})

describe('with no design loaded', () => {
  it('Open practice design loads the bundled practice chip, saying how long the script has been running', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    api.design.current.mockResolvedValue(null)
    api.design.sample.mockResolvedValue({ path: 'C:\\app\\samples\\practice_chip.py' })
    let finish
    api.design.load.mockImplementation(() => new Promise((r) => { finish = r }))
    render(<MemoryRouter><Design /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: /Open practice design/ }))
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('Running practice_chip.py…')
    expect(status).toHaveTextContent('0 s')
    expect(api.design.load).toHaveBeenCalledWith('C:\\app\\samples\\practice_chip.py')
    // The effect that starts the counter has run (on a slow machine it can come after the text). No waitFor here: it
    // polls with setInterval, which this test fakes.
    await act(async () => {})
    now += 3000
    act(() => vi.advanceTimersByTime(250))
    expect(status).toHaveTextContent('3 s')
    await act(async () => finish(makeResult()))
    expect(await screen.findByTestId('viewer')).toBeInTheDocument()
  })

  it('a failing practice lookup is shown in the error banner', async () => {
    api.design.current.mockResolvedValue(null)
    api.design.sample.mockRejectedValue(new Error('404 No practice design shipped'))
    render(<MemoryRouter><Design /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: /Open practice design/ }))
    expect(await screen.findByText('404 No practice design shipped')).toBeInTheDocument()
    expect(api.design.load).not.toHaveBeenCalled()
  })
})

describe('reloading', () => {
  it('a component that is gone after the reload is no longer selected', async () => {
    designState.selected = 'TL'
    designState.selectedComps = ['TL']
    await renderPage()
    expect(screen.getByRole('heading', { name: 'TL' })).toBeInTheDocument() // the inspector
    api.design.load.mockResolvedValue(makeResult(makeDesign({ components: [makeDesign().components[0]] })))
    fireEvent.click(screen.getByRole('button', { name: /Reload/ }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'TL' })).toBeNull())
    await waitFor(() => expect(designState.selected).toBeNull())
  })

  it('Redo asks the backend for the next edit and shows it', async () => {
    await renderPage(makeResult(makeDesign(), { can_redo: true }))
    api.design.redo.mockResolvedValue(makeResult(makeDesign(), { can_undo: true, can_redo: false }))
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(api.design.redo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
  })
})

describe('the cross-section line', () => {
  it('drawn in the viewer, it goes to the settings in mm (a design in µm) and drawing ends', async () => {
    await renderPage(makeResult(makeDesign({ units: 'um' })))
    act(() => seen.sim.onDrawCrossSection())
    expect(mode()).toBe('xsec')
    expect(seen.sim.drawingCrossSection).toBe(true)
    act(() => viewer().onSetCrossSection([100, 200], [300, 200]))
    expect(seen.sim.crossSectionSet).toEqual({ n: 1, line: [[0.1, 0.2], [0.3, 0.2]] })
    expect(mode()).toBe('component')
    act(() => viewer().onSetCrossSection([0, 0], [1000, 0]))
    expect(seen.sim.crossSectionSet.n).toBe(2)
  })

  it('the line the settings hold (mm) is drawn in the design\'s units; Draw again ends drawing', async () => {
    await renderPage(makeResult(makeDesign({ units: 'um' })))
    expect(viewer().crossSection).toBeNull()
    act(() => seen.sim.onCrossSection([[0.1, 0.2], [0.3, 0.2]]))
    expect(viewer().crossSection.map((p) => p.map((v) => Math.round(v)))).toEqual([[100, 200], [300, 200]])
    act(() => seen.sim.onDrawCrossSection())
    act(() => seen.sim.onDrawCrossSection())
    expect(mode()).toBe('component')
  })
})

describe('open ends', () => {
  it('an edge picked in the viewer is sized by the backend and added as o1 / open1 (o2 / open2 next)', async () => {
    const PROP = { length_um: 30, margin_um: 5, polygon: rect(0.6, 0.1, 0.8, 0.13), edge: [[0.6, 0.1], [0.8, 0.1]] }
    api.design.proposeOpenEnd.mockResolvedValue(PROP)
    await renderPage()
    await act(async () => viewer().onPickEdge([[0.6, 0.1], [0.8, 0.1]], 1))
    expect(api.design.proposeOpenEnd).toHaveBeenCalledWith([[0.6, 0.1], [0.8, 0.1]], 1)
    expect(api.design.setOpenEnds).toHaveBeenLastCalledWith([{ ...PROP, id: 'o1', name: 'open1' }])
    await act(async () => viewer().onPickEdge([[0.6, 0.1], [0.8, 0.1]], 1))
    expect(api.design.setOpenEnds.mock.calls.at(-1)[0].map((o) => [o.id, o.name])).toEqual([['o1', 'open1'], ['o2', 'open2']])
  })

  it('a refused edge is shown on the Open ends panel without the status code', async () => {
    api.design.proposeOpenEnd.mockRejectedValue(new Error('400 No gap next to this edge'))
    await renderPage()
    await act(async () => viewer().onPickEdge([[0, 0], [1, 0]], 1))
    expect(panel('Open ends').error).toBe('No gap next to this edge')
    expect(api.design.setOpenEnds).not.toHaveBeenCalled()
  })
})

describe('ports', () => {
  it('a refused port list is shown on the Ports panel; the save reports failure', async () => {
    api.design.setPorts.mockRejectedValue(new Error('400 Port1 is not on metal'))
    await renderPage()
    let ok
    await act(async () => { ok = await ports().onChange([LUMPED_PORT]) })
    expect(ok).toBe(false)
    expect(ports().error).toBe('Port1 is not on metal')
    // the derived fields are not sent: the backend works them out again
    expect(api.design.setPorts.mock.calls[0][0][0]).not.toHaveProperty('polygon')
    expect(api.design.setPorts.mock.calls[0][0][0]).not.toHaveProperty('line')
  })

  it('port objects (ports and junctions) are picked by click; Ctrl/Shift adds or takes out; empty space clears', async () => {
    await renderPage(makeResult(makeDesign({ ports: [LUMPED_PORT], jj_wires: [WIRE], jj_points: [POINT] })))
    act(() => viewer().onPortObjectClick('port:p1', false))
    expect(viewer().selectedPortObjects).toEqual(['port:p1'])
    act(() => viewer().onPortObjectClick('jj:p1', true))
    expect(viewer().selectedPortObjects).toEqual(['port:p1', 'jj:p1'])
    act(() => viewer().onPortObjectClick('port:p1', true))
    expect(viewer().selectedPortObjects).toEqual(['jj:p1'])
    act(() => viewer().onPortObjectClick(null, true)) // Ctrl-click on nothing keeps the selection
    expect(viewer().selectedPortObjects).toEqual(['jj:p1'])
    act(() => viewer().onPortObjectClick(null, false))
    expect(viewer().selectedPortObjects).toEqual([])
  })

  it('a picked port that an edit removed drops out of the selection', async () => {
    await renderPage(makeResult(makeDesign({ ports: [LUMPED_PORT], jj_wires: [WIRE], jj_points: [POINT] })))
    act(() => viewer().onPortObjectClick('port:p1', false))
    act(() => viewer().onPortObjectClick('jj:p1', true))
    api.design.setJunctions.mockResolvedValue(makeResult(makeDesign({ ports: [LUMPED_PORT], jj_wires: [WIRE], jj_points: [] })))
    await act(async () => junctions().onChange([WIRE], []))
    expect(viewer().selectedPortObjects).toEqual(['port:p1'])
  })
})

describe('junctions', () => {
  it('a wire drawn in the viewer is refused until the width of new wires is set; then added as w1 / wire1 on the first layer, that wide; the tool goes on to points', async () => {
    await renderPage(makeResult(makeDesign({ layers: [7, 1] })))
    await act(async () => viewer().onAddWire([[0.3, 0.6], [0.3, 0.9]]))
    expect(api.design.setJunctions).not.toHaveBeenCalled()
    expect(junctions().error).toMatch(/Set the width of new wires/)
    expect(viewer().jjTool).not.toBe('point')
    act(() => junctions().onNewWire({ width_um: 2.5 }))
    await act(async () => viewer().onAddWire([[0.3, 0.6], [0.3, 0.9]]))
    expect(api.design.setJunctions).toHaveBeenCalledWith([{ id: 'w1', name: 'wire1', layer: 7, width_um: 2.5, points: [[0.3, 0.6], [0.3, 0.9]] }], [])
    expect(viewer().jjTool).toBe('point')
  })

  it('a junction point on a wire gets the length set for new junctions (none set: refused) and the next free JJ name', async () => {
    const wide = { ...WIRE, width_um: 6 }
    await renderPage(makeResult(makeDesign({ jj_wires: [wide], jj_points: [POINT] })))
    await act(async () => viewer().onAddPoint('w1', [0.3, 0.8]))
    expect(api.design.setJunctions).not.toHaveBeenCalled()
    expect(junctions().error).toMatch(/Set the length of new junctions/)
    act(() => junctions().onNewWire({ length_um: 1.5 }))
    await act(async () => viewer().onAddPoint('w1', [0.3, 0.8]))
    expect(api.design.setJunctions).toHaveBeenCalledWith([wide], [POINT, { id: 'p2', name: 'JJ2', wire: 'w1', pos: [0.3, 0.8], length_um: 1.5 }])
  })

  it('Draw on a junction arm, then two clicks: that arm\'s integration line is stored; the tool goes back to points', async () => {
    await renderPage(makeResult(makeDesign({ jj_wires: [WIRE], jj_points: [POINT] })))
    act(() => junctions().onDrawLine('p1', 1))
    expect(mode()).toBe('junction')
    expect(viewer().jjTool).toBe('line')
    expect(junctions().lineFor).toEqual({ point: 'p1', arm: 1 })
    await act(async () => viewer().onAddJjLine([0.29, 0.75], [0.31, 0.75]))
    expect(api.design.setJunctions).toHaveBeenCalledWith([WIRE], [{ ...POINT, lines_user: [null, [[0.29, 0.75], [0.31, 0.75]]] }])
    expect(viewer().jjTool).toBe('point')
    expect(junctions().lineFor).toBeNull()
  })

  it('Draw on the same arm again stops drawing; a line with nothing being drawn is ignored', async () => {
    await renderPage(makeResult(makeDesign({ jj_wires: [WIRE], jj_points: [POINT] })))
    act(() => junctions().onDrawLine('p1', 0))
    act(() => junctions().onDrawLine('p1', 0))
    expect(junctions().lineFor).toBeNull()
    expect(viewer().jjTool).toBe('point')
    act(() => viewer().onAddJjLine([0, 0], [1, 1]))
    expect(api.design.setJunctions).not.toHaveBeenCalled()
  })
})

describe('fine mesh: cut lines and band edges in the viewer', () => {
  const rule = { ...MESH_RULE, metal_band: true, cuts: [[[0.3, 0.3], [0.3, 0.7]]] }
  const withRule = (r = rule) => makeResult(makeDesign({ mesh_rules: [r] }))

  it('Cut on a rule draws its cut lines in the viewer; a drawn line is added to that rule; Cut again stops', async () => {
    echo(makeDesign())
    await renderPage(withRule())
    act(() => panel('Fine mesh').onToggleCut('m1'))
    expect(mode()).toBe('meshcut')
    expect(panel('Fine mesh').cutting).toBe('m1')
    expect(viewer().meshCuts).toEqual(rule.cuts)
    await act(async () => viewer().onAddMeshCut([[0.2, 0.5], [0.4, 0.5]]))
    expect(api.design.setMeshRules.mock.calls[0][0][0].cuts).toEqual([[[0.3, 0.3], [0.3, 0.7]], [[0.2, 0.5], [0.4, 0.5]]])
    act(() => panel('Fine mesh').onToggleCut('m1'))
    expect(mode()).toBe('component')
  })

  it('drawing cuts ends by itself when its rule is deleted', async () => {
    await renderPage(withRule())
    act(() => panel('Fine mesh').onToggleCut('m1'))
    await act(async () => panel('Fine mesh').onChange([]))
    await waitFor(() => expect(mode()).toBe('component'))
  })

  it('Pick edges: a picked edge is left out of the band inside the metal; picking it again (either way round) puts it back', async () => {
    await renderPage(withRule())
    act(() => panel('Fine mesh').onTogglePickEdges('m1'))
    expect(mode()).toBe('bandedge')
    expect(panel('Fine mesh').pickingEdges).toBe('m1')
    expect(viewer().bandCutLines).toEqual(rule.cuts)
    api.design.setMeshRules.mockImplementation(async (rules) => makeResult(makeDesign({ mesh_rules: rules })))
    await act(async () => viewer().onPickBandEdge([[0.2, 0.4], [0.4, 0.4]], 'edge'))
    expect(api.design.setMeshRules.mock.calls.at(-1)[0][0].metal_band_exclude).toEqual([[[0.2, 0.4], [0.4, 0.4]]])
    expect(viewer().bandEdges).toEqual([[[0.2, 0.4], [0.4, 0.4]]])
    await act(async () => viewer().onPickBandEdge([[0.4, 0.4], [0.2, 0.4]], 'edge'))
    expect(api.design.setMeshRules.mock.calls.at(-1)[0][0].metal_band_exclude).toEqual([])
  })

  it('a picked cut line runs the band along it (metal_band_include); Pick edges again stops picking', async () => {
    await renderPage(withRule())
    act(() => panel('Fine mesh').onTogglePickEdges('m1'))
    await act(async () => viewer().onPickBandEdge([[0.3, 0.3], [0.3, 0.7]], 'cut'))
    expect(api.design.setMeshRules.mock.calls.at(-1)[0][0].metal_band_include).toEqual([[[0.3, 0.3], [0.3, 0.7]]])
    act(() => panel('Fine mesh').onTogglePickEdges('m1'))
    expect(mode()).toBe('component')
  })

  it('picking band edges ends by itself when its rule is deleted; a stray pick then does nothing', async () => {
    await renderPage(withRule())
    act(() => panel('Fine mesh').onTogglePickEdges('m1'))
    await act(async () => panel('Fine mesh').onChange([]))
    await waitFor(() => expect(mode()).toBe('component'))
    api.design.setMeshRules.mockClear()
    act(() => viewer().onPickBandEdge([[0, 0], [1, 0]], 'edge'))
    expect(api.design.setMeshRules).not.toHaveBeenCalled()
  })
})

describe('fine mesh: what a hovered entry lights up in the viewer', () => {
  const steps = [{ polygons: [rect(0, 0, 0.1, 0.1)] }, { polygons: [rect(0.1, 0, 0.2, 0.1)] }]
  const strips = [{ polygons: [rect(0.2, 0.4, 0.21, 0.6)], k: 0 }, { polygons: [rect(0.21, 0.4, 0.22, 0.6)], k: 1, owner: 0 }]
  const rule = { ...MESH_RULE, band_steps_preview: steps, metal_band: true, metal_band_preview: strips }
  const page = () => renderPage(makeResult(makeDesign({ mesh_rules: [rule, { ...MESH_RULE, id: 'm2', name: 'mesh2', kind: 'port', shapes: [['port', 'p1']] }] })))

  it('the rule: its metal and every division of its ground band', async () => {
    await page()
    act(() => panel('Fine mesh').onHighlight('m1'))
    expect(viewer().highlightShapeIds).toEqual([0]) // Q1's pad
    expect(viewer().highlightBandSteps.map((s) => [s.k, s.active])).toEqual([[0, true], [1, true]])
  })

  it('one division: only that one is active', async () => {
    await page()
    act(() => panel('Fine mesh').onHighlight('m1>1'))
    expect(viewer().highlightBandSteps.map((s) => s.active)).toEqual([false, true])
  })

  it('the band inside the metal: its strips (no green over the metal); one division, or one region\'s division', async () => {
    await page()
    act(() => panel('Fine mesh').onHighlight('m1<'))
    expect(viewer().highlightShapeIds).toEqual([])
    expect(viewer().highlightBandSteps.map((s) => [s.k, s.active, s.metal, s.gap])).toEqual([[0, true, true, false], [1, true, true, false]])
    act(() => panel('Fine mesh').onHighlight('m1<0'))
    expect(viewer().highlightBandSteps.map((s) => s.active)).toEqual([true, false])
    act(() => panel('Fine mesh').onHighlight('m1<0:1'))
    expect(viewer().highlightBandSteps.map((s) => s.active)).toEqual([false, true])
  })

  it('Show all outer ground bands: every rule\'s divisions (port rules have none)', async () => {
    await page()
    act(() => panel('Fine mesh').onShowAllBands(true))
    expect(viewer().allBands.map((b) => b.key)).toEqual(['m1>0', 'm1>1'])
    act(() => panel('Fine mesh').onShowAllBands(false))
    act(() => panel('Fine mesh').onShowAllInner(true))
    expect(viewer().allBands.map((b) => [b.key, b.metal, b.gap])).toEqual([['m1<rule:0', true, false], ['m1<0:1', true, false]])
  })
})

describe('the components list', () => {
  it('Ctrl-click adds a component to the selection and takes it out again', async () => {
    await renderPage()
    const list = document.querySelector('.component-list')
    fireEvent.click(within(list).getByText('Q1'))
    fireEvent.click(within(list).getByText('TL'), { ctrlKey: true })
    expect(viewer().selectedComponents).toEqual(['Q1', 'TL'])
    expect(screen.getByRole('heading', { name: 'TL' })).toBeInTheDocument() // the last one clicked is inspected
    fireEvent.click(within(list).getByText('TL'), { shiftKey: true })
    expect(viewer().selectedComponents).toEqual(['Q1'])
  })

  it('double-click zooms the viewer to the component; hovering marks it in the viewer', async () => {
    await renderPage()
    const tl = within(document.querySelector('.component-list')).getByText('TL').closest('button')
    fireEvent.doubleClick(tl)
    expect(viewer().focus.name).toBe('TL')
    expect(viewer().focus.bounds).toEqual([0.5, 0.2, 1, 0.53]) // every TL shape: trace, gap and its center line at y = 0.2
    fireEvent.mouseEnter(tl)
    expect(viewer().hovered).toBe('TL')
    expect(tl).toHaveClass('hovered')
    fireEvent.mouseLeave(tl)
    expect(viewer().hovered).toBeNull()
  })
})

describe('the display toggles', () => {
  it('with several layers, each layer can be hidden and shown again', async () => {
    await renderPage(makeResult(makeDesign({ layers: [1, 2] })))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Layer 2' }))
    expect(viewer().visibility.hiddenLayers).toEqual([2])
    expect(designState.visibility.hiddenLayers).toEqual([2])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Layer 2' }))
    expect(viewer().visibility.hiddenLayers).toEqual([])
  })
})

describe('Import GDS', () => {
  it('opens the GDS import dialog (Qiskit Metal, saving the script); Close shuts it', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Import GDS/ }))
    expect(screen.getByRole('dialog', { name: 'Import a GDS file' })).toBeInTheDocument()
    expect(seen.gds).toMatchObject({ save: true, tool: 'metal', doneLabel: 'Load in Simulate' })
    act(() => seen.gds.onClose())
    expect(screen.queryByRole('dialog', { name: 'Import a GDS file' })).toBeNull()
  })

  it('done: the written script is loaded; a result without a script just closes', async () => {
    await renderPage()
    api.design.load.mockResolvedValue(makeResult())
    fireEvent.click(screen.getByRole('button', { name: /Import GDS/ }))
    await act(async () => seen.gds.onDone({ files: { script_path: 'D:\\gds\\a.py' } }))
    expect(api.design.load).toHaveBeenCalledWith('D:\\gds\\a.py')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Import GDS/ }))
    act(() => seen.gds.onDone(null))
    expect(api.design.load).toHaveBeenCalledTimes(1)
  })
})
