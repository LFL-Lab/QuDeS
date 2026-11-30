// The Simulate page: ALL fine meshing lives in one place (the toolbar's Fine-mesh
// button + the Fine mesh list), for every kind of object. Real DesignViewer, side
// panels and SimSettings; the API client is mocked (same approach as Design.flows.test.jsx).
//
//  - Metal mode: a junction wire is a "virtual" shape (id >= 1_000_000, merged into the
//    viewer's shapes from design.virtual_shapes) and can be fine-meshed like metal.
//  - Gap mode: the gap an open end cuts is a virtual shape too.
//  - Port mode (key 4): wave / lumped ports and junctions are picked (Ctrl toggles)
//    and "Fine-mesh selection" proposes PORT rules: proposeMeshRule([], [[type, id], ...]).
//    The button is disabled (and its title says why) with nothing selected; Esc clears.
//    An object that already has a rule is not proposed twice.
//  - Boolean edits (Unite / Subtract / Merge into ground) refuse virtual shapes.
//  - The Open ends section sits in the Model & GDS tab ("Open ends (n)"), not the right panel.
//  - A port rule hovered in the Fine mesh list lights its port / junction in the viewer.
//  - After drawing a lumped port's integration line, the Port tool returns to 'lumped-line'.
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import designState, { DEFAULT_VISIBILITY } from '../state/designState.js'
import {
  JJ_RULE, LUMPED_PORT, MESH_RULE, OPEN_END, POINT, PORT_RULE, VIRTUAL_OPEN_END, VIRTUAL_WIRE, WIRE, makeDesign, makeResult,
  rect,
} from '../test-utils/designFixtures.js'
import { polygonsToPath } from '../utils/geometry.js'
import { closePts, installResizeObserver, makePointer, prepareSvg } from '../test-utils/viewerHarness.jsx'
import Design from './Design.jsx'

const api = vi.hoisted(() => {
  const fn = () => vi.fn()
  return {
    design: {
      pickFile: fn(), load: fn(), current: fn(), clear: fn(), boolean: fn(), setRegion: fn(), undo: fn(), redo: fn(),
      setMeshRules: fn(), proposeMeshRule: fn(), setPorts: fn(), proposePort: fn(), setOpenEnds: fn(),
      proposeOpenEnd: fn(), setJunctions: fn(), listStates: fn(), saveState: fn(), loadState: fn(), deleteState: fn(),
    },
    sim: { exportGds: fn(), startJob: fn(), currentJob: fn(), job: fn(), cancel: fn(), deleteProject: fn(), reveal: fn() },
    hpc: {},
    lom: {},
  }
})
vi.mock('../api/client.js', () => ({ api }))

// A design with a lumped port, a junction (wire + point "j1"), an open end and their virtual shapes.
const JJ = { ...POINT, id: 'j1' }
const full = (extra = {}) => makeDesign({
  ports: [LUMPED_PORT], jj_wires: [WIRE], jj_points: [JJ], open_ends: [OPEN_END],
  virtual_shapes: [VIRTUAL_OPEN_END, VIRTUAL_WIRE], ...extra,
})

function echoDesign(base) {
  api.design.setMeshRules.mockImplementation(async (rules) => makeResult(makeDesign({ ...base, mesh_rules: rules })))
  api.design.setPorts.mockImplementation(async (ports) => makeResult(makeDesign({ ...base, ports: ports.map((p) => ({ ...LUMPED_PORT, ...p })) })))
}

async function renderPage(result) {
  api.design.current.mockResolvedValue(result)
  echoDesign(result.design)
  const utils = render(<MemoryRouter><Design /></MemoryRouter>)
  await screen.findByText('chip.py')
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
const fineMeshBtn = () => screen.getByRole('button', { name: /Fine-mesh selection/ })
const vshape = (c, id) => c.querySelector(`.layer-vshapes [data-shape="${id}"]`)
const pobj = (c, k) => c.querySelector(`[data-portobj="${k}"]`)
const rule = (extra) => ({ ...MESH_RULE, id: undefined, name: undefined, ...extra })

beforeEach(() => {
  localStorage.clear()
  Object.assign(designState, {
    result: null, selected: null, selectedComps: [], selectedShapes: [], selectedPortObjs: [], mode: 'component',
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

describe('fine mesh of virtual shapes', () => {
  it('Metal mode: a junction wire + Fine mesh proposes a rule for its id and saves it', async () => {
    const { pointer, container } = await renderPage(makeResult(full()))
    key('2')
    pointer.click(0.3, 0.85, {}, vshape(container, 1000001))
    const prop = rule({ label: 'jj · wire1', shapes: [['jj', 'wire1']] })
    api.design.proposeMeshRule.mockResolvedValue([prop])
    fireEvent.click(fineMeshBtn())
    await waitFor(() => expect(api.design.setMeshRules).toHaveBeenCalled())
    expect(api.design.proposeMeshRule).toHaveBeenCalledWith([1000001])
    expect(api.design.setMeshRules).toHaveBeenCalledWith([{ ...prop, id: 'm1', name: 'mesh1' }])
    await screen.findByText('Fine mesh (1)')
  })

  it("Gap mode: an open end's gap + Fine mesh proposes a rule for its id and saves it", async () => {
    const { pointer, container } = await renderPage(makeResult(full()))
    key('3')
    pointer.click(0.7, 0.115, {}, vshape(container, 1000000))
    const prop = rule({ kind: 'gap', label: 'open end · open1', shapes: [['open end', 'open1']] })
    api.design.proposeMeshRule.mockResolvedValue([prop])
    fireEvent.click(fineMeshBtn())
    await waitFor(() => expect(api.design.setMeshRules).toHaveBeenCalled())
    expect(api.design.proposeMeshRule).toHaveBeenCalledWith([1000000])
    expect(api.design.setMeshRules).toHaveBeenCalledWith([{ ...prop, id: 'm1', name: 'mesh1' }])
  })

  it('booleans refuse virtual shapes: Unite with a junction wire selected shows a message and calls nothing', async () => {
    const { pointer, container } = await renderPage(makeResult(full()))
    key('2')
    pointer.click(0.3, 0.85, {}, vshape(container, 1000001))
    pointer.click(0.3, 0.42, { ctrlKey: true }, container.querySelector('.layer-metal [data-shape="0"]'))
    fireEvent.click(screen.getByRole('button', { name: /Unite/ }))
    await screen.findByText(/cannot be united, subtracted or merged into ground/)
    expect(api.design.boolean).not.toHaveBeenCalled()
  })
})

describe('Port mode (key 4) and Fine mesh', () => {
  const pickBoth = (pointer, container) => {
    key('4')
    pointer.click(0.7, 0.85, {}, pobj(container, 'port:p1').querySelector('polygon'))
    pointer.click(0.3, 0.75, { ctrlKey: true }, pobj(container, 'jj:j1').querySelector('circle:not(.portobj-hit)'))
  }

  it('a port and a junction (Ctrl) -> Fine mesh proposes port rules for both and saves what comes back', async () => {
    const { pointer, container } = await renderPage(makeResult(full()))
    pickBoth(pointer, container)
    expect(pobj(container, 'port:p1')).toHaveClass('selected')
    expect(pobj(container, 'jj:j1')).toHaveClass('selected')
    const portRule = { ...PORT_RULE, id: undefined, name: undefined }
    const jjRule = { ...JJ_RULE, id: undefined, name: undefined, shapes: [['jj', 'j1']] }
    api.design.proposeMeshRule.mockResolvedValue([portRule, jjRule])
    fireEvent.click(fineMeshBtn())
    await waitFor(() => expect(api.design.setMeshRules).toHaveBeenCalled())
    expect(api.design.proposeMeshRule).toHaveBeenCalledWith([], [['port', 'p1'], ['jj', 'j1']])
    expect(api.design.setMeshRules).toHaveBeenCalledWith([
      { ...portRule, id: 'm1', name: 'mesh1' },
      { ...jjRule, id: 'm2', name: 'mesh2' },
    ])
    await screen.findByText('Fine mesh (2)')
  })

  it('disabled with nothing selected, and its title explains what to select', async () => {
    await renderPage(makeResult(full()))
    key('4')
    expect(fineMeshBtn()).toBeDisabled()
    expect(fineMeshBtn()).toHaveAttribute('title', expect.stringMatching(/ports and junctions \(Port mode\)/))
  })

  it('clicking a port enables it (title: fine mesh the selected ports / junctions); a click on empty space disables it again', async () => {
    const { pointer, container } = await renderPage(makeResult(full()))
    key('4')
    pointer.click(0.7, 0.85, {}, pobj(container, 'port:p1').querySelector('polygon'))
    expect(fineMeshBtn()).toBeEnabled()
    expect(fineMeshBtn()).toHaveAttribute('title', 'Fine mesh the selected ports / junctions')
    pointer.click(0.8, 0.3)
    expect(fineMeshBtn()).toBeDisabled()
  })

  it('Esc clears the port selection', async () => {
    const { pointer, container } = await renderPage(makeResult(full()))
    pickBoth(pointer, container)
    expect(fineMeshBtn()).toBeEnabled()
    key('Escape')
    expect(fineMeshBtn()).toBeDisabled()
    expect(pobj(container, 'port:p1')).not.toHaveClass('selected')
  })

  it('an object that already has a rule is not proposed twice (message, nothing saved)', async () => {
    const { pointer, container } = await renderPage(makeResult(full({ mesh_rules: [{ ...PORT_RULE }] })))
    key('4')
    pointer.click(0.7, 0.85, {}, pobj(container, 'port:p1').querySelector('polygon'))
    api.design.proposeMeshRule.mockResolvedValue([{ ...PORT_RULE, id: undefined, name: undefined }])
    fireEvent.click(fineMeshBtn())
    await screen.findByText(/already has fine-mesh rules/)
    expect(api.design.setMeshRules).not.toHaveBeenCalled()
  })

  it('a rejected proposal shows the backend message', async () => {
    const { pointer, container } = await renderPage(makeResult(full()))
    key('4')
    pointer.click(0.7, 0.85, {}, pobj(container, 'port:p1').querySelector('polygon'))
    api.design.proposeMeshRule.mockRejectedValue(new Error('422 Port has no integration line'))
    fireEvent.click(fineMeshBtn())
    await screen.findByText('Port has no integration line')
  })

  it('hovering a port rule in the Fine mesh list highlights its port; a junction rule highlights its junction', async () => {
    const { q } = await renderPage(makeResult(full({ mesh_rules: [PORT_RULE, { ...JJ_RULE, shapes: [['jj', 'j1']] }] })))
    const portRow = screen.getByText('lumped port: Port1').closest('tr')
    fireEvent.mouseEnter(portRow)
    expect(q('[data-portobj="port:p1"]')).toHaveClass('highlight')
    expect(q('[data-portobj="jj:j1"]')).not.toHaveClass('highlight')
    fireEvent.mouseLeave(portRow)
    expect(q('[data-portobj="port:p1"]')).not.toHaveClass('highlight')
    fireEvent.mouseEnter(screen.getByText('junction: JJ1').closest('tr'))
    expect(q('[data-portobj="jj:j1"]')).toHaveClass('highlight')
  })
})

describe('Show all bands', () => {
  it('draws the band of every rule with its band on at once (a gradient: each division); off again hides them', async () => {
    const one = { ...MESH_RULE, id: 'm1', name: 'mesh1', label: 'Q1', band: true, band_preview: [rect(0.1, 0.3, 0.5, 0.7)] }
    const steps = { ...MESH_RULE, id: 'm2', name: 'mesh2', label: 'feed', band: true, band_preview: [rect(0.6, 0.1, 0.9, 0.2)],
      band_steps_preview: [{ polygons: [rect(0.6, 0.1, 0.7, 0.2)] }, { polygons: [rect(0.7, 0.1, 0.9, 0.2)] }] }
    const off = { ...MESH_RULE, id: 'm3', name: 'mesh3', label: 'res', band: false, band_preview: [rect(0, 0, 0.1, 0.1)] }
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [one, steps, off] })))
    const bands = () => [...container.querySelectorAll('.layer-all-bands .mesh-band-all')]
    expect(bands()).toHaveLength(0)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show all outer ground bands (2)' })) // mesh3 has no band
    expect(bands().map((b) => b.getAttribute('class'))).toEqual([
      'mesh-band-all mesh-band-step-0', // mesh1: its one band
      'mesh-band-all mesh-band-step-0', 'mesh-band-all mesh-band-step-1', // mesh2: its two divisions
    ])
    expect(bands()[0]).toHaveAttribute('d', polygonsToPath([rect(0.1, 0.3, 0.5, 0.7)]))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show all outer ground bands (2)' }))
    expect(bands()).toHaveLength(0)
  })

  it('no rule with a band: the checkbox is off', async () => {
    await renderPage(makeResult(makeDesign({ mesh_rules: [{ ...MESH_RULE, band: false }] })))
    expect(screen.getByRole('checkbox', { name: 'Show all outer ground bands (0)' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Show all inner metal bands (0)' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Show all inner gap bands (0)' })).toBeDisabled()
  })

  it('Show all inner metal / gap bands: the bands inside the metal (magenta) and inside the gaps (orange), each on its own; with the ground bands too', async () => {
    const metal = { ...MESH_RULE, id: 'm1', name: 'mesh1', label: 'Q1', band: true, band_preview: [rect(0.1, 0.3, 0.5, 0.7)],
      metal_band: true, metal_band_preview: [{ polygons: [rect(0.2, 0.4, 0.4, 0.6)], owner: 'rule', k: 0 },
        { polygons: [rect(0.22, 0.42, 0.38, 0.58)], owner: 'rule', k: 1 }] }
    const gap = { ...MESH_RULE, id: 'g1', name: 'gap1', label: 'gap: Q1', kind: 'gap', band: false, metal_band: true,
      gap_preview: [rect(0.1, 0.3, 0.5, 0.7)], metal_band_preview: [{ polygons: [rect(0.1, 0.3, 0.2, 0.7)], owner: 'rule', k: 0 }] }
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [metal, gap] })))
    const drawn = () => [...container.querySelectorAll('.layer-all-bands path')].map((p) => p.getAttribute('class'))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show all inner metal bands (1)' }))
    expect(drawn()).toEqual(['mesh-band-all mesh-metal-all mesh-metal-step-0', 'mesh-band-all mesh-metal-all mesh-metal-step-1']) // Q1's metal: magenta
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show all inner gap bands (1)' }))
    expect(drawn()).toEqual([
      'mesh-band-all mesh-metal-all mesh-metal-step-0', 'mesh-band-all mesh-metal-all mesh-metal-step-1',
      'mesh-band-all mesh-gapband-all mesh-gapband-step-0', // the gap's: orange
    ])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show all inner metal bands (1)' }))
    expect(drawn()).toEqual(['mesh-band-all mesh-gapband-all mesh-gapband-step-0'])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show all inner metal bands (1)' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show all outer ground bands (1)' })) // both at once
    expect(drawn()).toHaveLength(4)
    expect(drawn()).toContain('mesh-band-all mesh-band-step-0')
  })
})

describe('band inside the metal', () => {
  it('hovering its row shows its strips along the metal edge; a division row shows that one', async () => {
    const strips = [{ polygons: [rect(0.1, 0.3, 0.5, 0.7)] }, { polygons: [rect(0.15, 0.35, 0.45, 0.65)] }]
    const rule = { ...MESH_RULE, id: 'm1', name: 'mesh1', band: false, metal_band: true,
      metal_band_steps: [{ width_um: 5, mesh_um: 1, mesh_edited: true, from_um: 0, to_um: 5 }, { width_um: 10, mesh_um: 3, mesh_edited: true, from_um: 5, to_um: 15 }],
      metal_band_preview: strips }
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [rule] })))
    fireEvent.mouseEnter(screen.getByText('Band inside the metal (along its edge)').closest('tr'))
    expect([...container.querySelectorAll('.mesh-band-step')].map((p) => p.classList.contains('active'))).toEqual([true, true])
    // their own color (magenta), not the green of the ground band / selection
    expect([...container.querySelectorAll('.mesh-band-step')].map((p) => p.getAttribute('class').split(' ').slice(1, 3).join(' ')))
      .toEqual(['mesh-metal-step mesh-metal-step-0', 'mesh-metal-step mesh-metal-step-1'])
    expect(container.querySelector('.overlay-mesh')).toBeNull() // no green over the metal burying the strips
    fireEvent.mouseEnter(screen.getByLabelText('Metal division 2 width').closest('tr'))
    expect([...container.querySelectorAll('.mesh-band-step')].map((p) => p.classList.contains('active'))).toEqual([false, true])
  })
})

describe('edges left out of the band inside the metal', () => {
  const PAD_TOP = [[0.4, 0.6], [0.2, 0.6]]
  const band = (extra = {}) => ({ ...MESH_RULE, id: 'm1', name: 'mesh1', shapes: [['Q1', 'pad']], band: false, metal_band: true,
    metal_band_steps: [{ width_um: 5, mesh_um: 1, mesh_edited: true, from_um: 0, to_um: 5 }], ...extra })

  it('Pick edges: clicking an edge of the metal leaves it out (saved); clicking it again puts it back; Esc ends it', async () => {
    const { pointer, container } = await renderPage(makeResult(makeDesign({ mesh_rules: [band()] })))
    fireEvent.click(screen.getByRole('button', { name: 'Pick edges to leave out' }))
    expect(container.querySelector('.design-viewer')).toHaveClass('mode-bandedge')
    pointer.click(0.3, 0.603)
    await waitFor(() => expect(api.design.setMeshRules).toHaveBeenCalled())
    const sent = api.design.setMeshRules.mock.calls.at(-1)[0][0].metal_band_exclude
    expect(sent).toHaveLength(1)
    expect([sent[0][0], sent[0][1]].sort((a, b) => a[0] - b[0])).toEqual([PAD_TOP[1], PAD_TOP[0]]) // the pad's top edge
    // drawn red, and a second click on it puts it back
    await waitFor(() => expect(container.querySelectorAll('.band-edge-excluded')).toHaveLength(1))
    pointer.click(0.3, 0.603)
    await waitFor(() => expect(api.design.setMeshRules.mock.calls.at(-1)[0][0].metal_band_exclude).toEqual([]))
    key('Escape')
    expect(container.querySelector('.design-viewer')).toHaveClass('mode-component')
  })

  it('a cut line has no band by default: picking it runs the band along it (purple), picking it again takes it off', async () => {
    const cut = [[0.3, 0.35], [0.3, 0.65]] // across the pad
    const { pointer, container } = await renderPage(makeResult(makeDesign({ mesh_rules: [band({ cuts: [cut] })] })))
    fireEvent.click(screen.getByRole('button', { name: 'Pick edges to leave out' }))
    pointer.click(0.302, 0.5) // on the cut line, inside the pad (no metal edge here)
    await waitFor(() => expect(api.design.setMeshRules).toHaveBeenCalled())
    const sent = api.design.setMeshRules.mock.calls.at(-1)[0][0]
    expect(sent.metal_band_include).toEqual([cut])
    expect(sent.metal_band_exclude ?? []).toEqual([])
    await waitFor(() => expect(container.querySelectorAll('.band-edge-included')).toHaveLength(1))
    pointer.click(0.302, 0.5)
    await waitFor(() => expect(api.design.setMeshRules.mock.calls.at(-1)[0][0].metal_band_include).toEqual([]))
  })
})

describe('band inside the metal with cut regions', () => {
  it('hovering the own division of a region shows its magenta strip, with no region shading over it', async () => {
    const regions = [
      { polygons: [rect(0.2, 0.4, 0.3, 0.6)], mesh_um: 4, k: 0, at: [0.25, 0.5], overridden: false, override: null, class_mesh_um: 4, area_um2: 2000 },
      { polygons: [rect(0.3, 0.4, 0.4, 0.6)], mesh_um: 4, k: 0, at: [0.35, 0.5], overridden: false, override: null, class_mesh_um: 4, area_um2: 2000 },
    ]
    const rule = { ...MESH_RULE, id: 'm1', name: 'mesh1', shapes: [['Q1', 'pad']], band: false, metal_band: false,
      cuts: [[[0.3, 0.35], [0.3, 0.65]]], overrides: [], pieces_preview: regions,
      region_bands: [{ at: [0.25, 0.5], mode: 'own', metal_band_auto: null, metal_band_steps: [{ width_um: 5, mesh_um: 1, mesh_edited: true, from_um: 0, to_um: 5 }] }],
      metal_band_preview: [{ polygons: [rect(0.2, 0.4, 0.3, 0.6)], mesh_um: 1, from_um: 0, to_um: 5, owner: 0, k: 0 }] }
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [rule] })))
    fireEvent.mouseEnter(screen.getByLabelText('Region 1 division 1 width').closest('tr'))
    expect(container.querySelector('.mesh-metal-step.active')).not.toBeNull()
    expect(container.querySelector('.mesh-piece-preview')).toBeNull()
    expect(container.querySelector('.overlay-mesh')).toBeNull()
    // drawn above anything else of the rule: the metal step is the last mesh path
    const all = [...container.querySelectorAll('.design-svg path')]
    const rulePaths = all.filter((p) => /mesh-/.test(p.getAttribute('class') || ''))
    const step = container.querySelector('.mesh-metal-step')
    expect(all.indexOf(step)).toBeGreaterThan(-1)
    expect(all.indexOf(step)).toBe(all.indexOf(rulePaths[rulePaths.length - 1]))
  })
})

describe('a gap rule with cut regions', () => {
  it('its regions are shaded light cyan (never the metal greens), and every band shown at once is drawn above them', async () => {
    const regions = [
      { polygons: [rect(0.1, 0.3, 0.3, 0.7)], mesh_um: 3, k: 0, at: [0.15, 0.5], overridden: false, override: null, class_mesh_um: 3, area_um2: 100 },
      { polygons: [rect(0.3, 0.3, 0.5, 0.7)], mesh_um: 3, k: 0, at: [0.45, 0.5], overridden: false, override: null, class_mesh_um: 3, area_um2: 100 },
    ]
    const gap = { ...MESH_RULE, id: 'g1', name: 'gap1', label: 'gap: Q1', kind: 'gap', band: false, cuts: [[[0.3, 0.2], [0.3, 0.8]]],
      overrides: [], pieces_preview: regions, gap_preview: [rect(0.1, 0.3, 0.5, 0.7)], metal_band: true,
      metal_band_preview: [{ polygons: [rect(0.1, 0.3, 0.12, 0.7)], owner: 'rule', k: 0 }] }
    const { container } = await renderPage(makeResult(makeDesign({ mesh_rules: [gap] })))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show all inner gap bands (1)' }))
    fireEvent.mouseEnter(screen.getByText('gap: Q1').closest('tr'))
    const pieces = [...container.querySelectorAll('.mesh-piece-preview')]
    expect(pieces.map((p) => p.getAttribute('class').split(' ').slice(1, 3).join(' '))).toEqual(['mesh-gap-piece mesh-gap-piece-0', 'mesh-gap-piece mesh-gap-piece-1'])
    const order = [...container.querySelectorAll('.design-svg path')]
    expect(order.indexOf(container.querySelector('.mesh-gapband-all'))).toBeGreaterThan(order.indexOf(pieces[1]))
  })
})

describe('fine mesh in a simulation region', () => {
  it('a gap rule hovered while the region is shown highlights the part of the gap in the region, not the whole gap', async () => {
    // the whole chip's gap runs x 0.1..0.5; a cut at x = 0.3 keeps x 0.3..0.5 (the backend's region previews)
    const gap = { ...MESH_RULE, id: 'g1', name: 'gap1', kind: 'gap', label: 'gap: Q1', band: false, band_preview: [] }
    const whole = [rect(0.1, 0.3, 0.5, 0.7)]
    const part = [rect(0.3, 0.3, 0.5, 0.7)]
    const region = { method: 'cut', rect: [0.3, 0, 1, 1], cuts: { x: [0.3], y: [] }, inner: [0.3, 0, 1, 1], outer: [0.3, 0, 1, 1],
      extend: { left: 0, right: 0, top: 0, bottom: 0 } }
    const { q } = await renderPage(makeResult(makeDesign({ mesh_rules: [{ ...gap, gap_preview: part }] }), {
      region, full_design: makeDesign({ mesh_rules: [{ ...gap, gap_preview: whole }] }),
    }))
    fireEvent.mouseEnter(screen.getByText('gap: Q1').closest('tr'))
    expect(q('.mesh-band-preview')).toHaveAttribute('d', polygonsToPath(part))
    // the whole chip shown: the whole gap
    fireEvent.click(screen.getAllByRole('button', { name: 'Full chip' })[0])
    fireEvent.mouseEnter(screen.getByText('gap: Q1').closest('tr'))
    expect(q('.mesh-band-preview')).toHaveAttribute('d', polygonsToPath(whole))
  })
})

describe('Open ends section', () => {
  it('is in the Model & GDS tab with its count in the title, not in the right-hand panel', async () => {
    const { container } = await renderPage(makeResult(full()))
    const legend = screen.getByText('Open ends (1)')
    expect(legend.tagName).toBe('LEGEND')
    expect(tab('Model & GDS')).toHaveAttribute('aria-selected', 'true')
    expect(container.querySelector('aside.design-panel')).not.toHaveTextContent('open1')
    expect(container.querySelector('aside.design-panel')).not.toHaveTextContent('Open ends')
    expect(screen.getByText('open1')).toBeInTheDocument()
  })

  it('the count follows the design', async () => {
    await renderPage(makeResult(full({ open_ends: [] })))
    expect(screen.getByText('Open ends (0)')).toBeInTheDocument()
  })

  it('choosing the Open-to-ground tool (O) switches to the Model & GDS tab', async () => {
    await renderPage(makeResult(full()))
    pickSim('drivenmodal')
    expect(screen.queryByText('Open ends (1)')).toBeNull()
    key('o')
    expect(tab('Model & GDS')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Open ends (1)')).toBeInTheDocument()
  })
})

describe('lumped port integration line', () => {
  it("after drawing a lumped port's line, the Port tool returns to the lumped-line sub-tool", async () => {
    const { pointer } = await renderPage(makeResult(full()))
    key('p')
    fireEvent.click(screen.getByRole('button', { name: 'Draw' }))
    expect(screen.getByRole('button', { name: 'Lumped port' })).toHaveAttribute('aria-pressed', 'false')
    pointer.click(0.7, 0.82)
    pointer.click(0.7, 0.88)
    await waitFor(() => expect(api.design.setPorts).toHaveBeenCalled())
    expect(api.design.setPorts.mock.calls[0][0][0].line_user).toEqual(closePts([[0.7, 0.82], [0.7, 0.88]]))
    expect(screen.getByRole('button', { name: 'Lumped port' })).toHaveAttribute('aria-pressed', 'true')
  })

  it("Escape while drawing a lumped port's line also returns to the lumped-line sub-tool", async () => {
    await renderPage(makeResult(full()))
    key('p')
    fireEvent.click(screen.getByRole('button', { name: 'Draw' }))
    expect(screen.getByRole('button', { name: 'Lumped port' })).toHaveAttribute('aria-pressed', 'false')
    key('Escape')
    expect(screen.getByRole('button', { name: 'Lumped port' })).toHaveAttribute('aria-pressed', 'true')
  })
})
