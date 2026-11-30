// Simulate page (pages/Design.jsx): the failure paths and confirmation rules
// that Design.flows.test.jsx (the happy paths) does not cover.
//
// Rules specified here:
//  - Import: a canceled file dialog loads nothing; a failing dialog or load
//    shows a banner; a script that fails to build shows a "Could not load"
//    panel (error, traceback, script output) that keeps the previous design.
//  - Close / Clear saved data: the confirm message lists everything that would
//    be discarded (merged shapes, open ends, region, ...). If the backend
//    refuses to clear, the design stays loaded and the error is shown.
//  - Saved states: backend messages are shown without their status-code prefix;
//    a failing list just means "no states"; Load warns when the script has
//    changed since the state was saved, and installs the state's saved
//    simulation settings in the browser.
//  - Open ends / fine mesh: a failed proposal or save shows the backend
//    message in that panel.
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import designState, { DEFAULT_VISIBILITY } from '../state/designState.js'
import { MESH_RULE, makeDesign, makeResult, rect } from '../test-utils/designFixtures.js'
import { installResizeObserver, makePointer, prepareSvg } from '../test-utils/viewerHarness.jsx'
import Design from './Design.jsx'

const api = vi.hoisted(() => {
  const fn = () => vi.fn()
  return {
    design: {
      pickFile: fn(), load: fn(), current: fn(), clear: fn(), boolean: fn(), setRegion: fn(), undo: fn(), redo: fn(),
      setMeshRules: fn(), proposeMeshRule: fn(), setPorts: fn(), proposePort: fn(), setOpenEnds: fn(),
      proposeOpenEnd: fn(), setJunctions: fn(), listStates: fn(), saveState: fn(), loadState: fn(), deleteState: fn(),
    },
    sim: { exportGds: vi.fn(), startJob: vi.fn(), currentJob: vi.fn(), job: vi.fn(), cancel: vi.fn(), deleteProject: vi.fn(), reveal: vi.fn() },
    hpc: {},
    lom: {},
  }
})
vi.mock('../api/client.js', () => ({ api }))

const SCRIPT = 'D:\\designs\\chip.py'
const PAD_TOP = [[0.4, 0.6], [0.2, 0.6]]
const STATE = { id: 's1', name: 'Q3D fine', saved_at: 1700000000, summary: {} }

async function renderPage(result = makeResult()) {
  api.design.current.mockResolvedValue(result)
  const utils = render(<MemoryRouter><Design /></MemoryRouter>)
  await screen.findByText('chip.py')
  await waitFor(() => expect(utils.container.querySelector('svg.design-svg')).not.toBeNull())
  const pointer = makePointer(prepareSvg(utils.container))
  return { ...utils, pointer }
}
const renderBlank = async () => {
  api.design.current.mockResolvedValue(null)
  render(<MemoryRouter><Design /></MemoryRouter>)
  await screen.findByText('No design loaded')
}
const key = (k, opts = {}) => fireEvent.keyDown(window, { key: k, ...opts })
const shape = (c, id) => c.querySelector(`.layer-metal [data-shape="${id}"]`)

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

describe('importing a script', () => {
  const importBtn = () => screen.getAllByRole('button', { name: /Import Python file/ })[0]

  it('a canceled file dialog (no path) loads nothing', async () => {
    await renderBlank()
    api.design.pickFile.mockResolvedValue({ path: null })
    fireEvent.click(importBtn())
    await waitFor(() => expect(api.design.pickFile).toHaveBeenCalled())
    expect(api.design.load).not.toHaveBeenCalled()
    await waitFor(() => expect(importBtn()).toBeEnabled())
  })

  it('a failing file dialog shows its message in a banner', async () => {
    await renderBlank()
    api.design.pickFile.mockRejectedValue(new Error('No display available'))
    fireEvent.click(importBtn())
    await screen.findByText('No display available')
    expect(api.design.load).not.toHaveBeenCalled()
  })

  it('the picked path is loaded and drawn', async () => {
    await renderBlank()
    api.design.pickFile.mockResolvedValue({ path: SCRIPT })
    api.design.load.mockResolvedValue(makeResult())
    fireEvent.click(importBtn())
    await screen.findByText('chip.py')
    expect(api.design.load).toHaveBeenCalledWith(SCRIPT)
    // drawn: the viewer is mounted, and its effects run before the test's ResizeObserver stub is removed
    await waitFor(() => expect(document.querySelector('.design-viewer')).not.toBeNull())
  })

  it('a script that fails to build shows the error, traceback and script output', async () => {
    await renderBlank()
    api.design.pickFile.mockResolvedValue({ path: SCRIPT })
    api.design.load.mockResolvedValue({
      ok: false, script_path: SCRIPT, error: 'NameError: qubit', traceback: 'Traceback (most recent call last)', log: 'printed by script',
    })
    fireEvent.click(importBtn())
    await screen.findByText('Could not load chip.py')
    expect(screen.getByText('NameError: qubit')).toBeInTheDocument()
    expect(screen.getByText('Traceback (most recent call last)')).toBeInTheDocument()
    expect(screen.getByText('Script output')).toBeInTheDocument()
    expect(screen.queryByText(/Still showing the previously loaded design/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Could not load chip.py')).toBeNull()
  })

  it('a failed Reload keeps the previous design on screen and says so', async () => {
    await renderPage()
    api.design.load.mockResolvedValue({ ok: false, script_path: SCRIPT, error: 'SyntaxError' })
    fireEvent.click(screen.getByRole('button', { name: /Reload/ }))
    await screen.findByText('Could not load chip.py')
    expect(screen.getByText('Still showing the previously loaded design.')).toBeInTheDocument()
    expect(screen.getByText('chip.py')).toBeInTheDocument()
  })
})

describe('close / clear saved data: what is listed and what happens on failure', () => {
  const EDITED = () => makeResult(makeDesign({
    open_ends: [{ id: 'o1', name: 'open1', length_um: 30, polygon: [rect(0.2, 0.6, 0.4, 0.63)[0]] }],
  }), { region: { method: 'objects', components: ['Q1'], outer: [0, 0, 1, 1], inner: [0, 0, 1, 1], extend: {} } })

  it('the confirm lists open ends and the simulation region', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await renderPage(EDITED())
    fireEvent.click(screen.getByRole('button', { name: /Close/ }))
    const msg = confirm.mock.calls[0][0]
    expect(msg).toContain('1 open end(s)')
    expect(msg).toContain('the simulation region')
  })

  it('Close: when the backend refuses, the error is shown and the design stays', async () => {
    await renderPage()
    api.design.clear.mockRejectedValue(new Error('backend busy'))
    fireEvent.click(screen.getByRole('button', { name: /Close/ }))
    await screen.findByText('backend busy')
    expect(screen.getByText('chip.py')).toBeInTheDocument()
  })

  it('Clear saved data: when the backend refuses, nothing is forgotten and nothing reloads', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await renderPage()
    const settingsKey = `ansysSim.simSettings.v1:${SCRIPT}`
    api.design.clear.mockRejectedValue(new Error('cannot clear'))
    fireEvent.click(screen.getByRole('button', { name: /Clear saved data/ }))
    await screen.findByText('cannot clear')
    expect(api.design.load).not.toHaveBeenCalled()
    expect(localStorage.getItem(settingsKey)).not.toBeNull()
  })
})

describe('saved states: errors and warnings', () => {
  it('a failing state list just shows no states', async () => {
    api.design.listStates.mockRejectedValue(new Error('disk error'))
    await renderPage()
    expect(await screen.findByText('Saved states')).toBeInTheDocument()
    expect(screen.getByText('(0)')).toBeInTheDocument()
  })

  it('a failed Save shows the message without the status code and keeps the typed name', async () => {
    await renderPage()
    api.design.saveState.mockRejectedValue(new Error('409 A state with this name exists'))
    fireEvent.change(screen.getByLabelText('State name'), { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await screen.findByText('A state with this name exists')
    expect(screen.getByLabelText('State name')).toHaveValue('mine')
  })

  it('Load warns when the script changed since the state was saved, and canceling loads nothing', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    api.design.listStates.mockResolvedValue([{ ...STATE, script_changed: true }])
    await renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Load Q3D fine' }))
    expect(confirm.mock.calls[0][0]).toContain('The script has changed since it was saved')
    expect(api.design.loadState).not.toHaveBeenCalled()
  })

  it('Load stores the saved simulation settings of the state in the browser', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.design.listStates.mockResolvedValue([STATE])
    await renderPage()
    api.design.loadState.mockResolvedValue({ design: makeResult(), settings: { model: { note: 'from state' } } })
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    fireEvent.click(await screen.findByRole('button', { name: 'Load Q3D fine' }))
    await waitFor(() => expect(api.design.loadState).toHaveBeenCalled())
    await waitFor(() => expect(setItem.mock.calls.some(([k]) => k === `ansysSim.simSettings.v1:${SCRIPT}`)).toBe(true))
  })

  it('a failed Load shows the message without the status code', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.design.listStates.mockResolvedValue([STATE])
    await renderPage()
    api.design.loadState.mockRejectedValue(new Error('404 State file is gone'))
    fireEvent.click(await screen.findByRole('button', { name: 'Load Q3D fine' }))
    await screen.findByText('State file is gone')
  })

  it('a failed Delete shows the message and still refreshes the list', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.design.listStates.mockResolvedValue([STATE])
    await renderPage()
    api.design.deleteState.mockRejectedValue(new Error('403 Read-only folder'))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Q3D fine' }))
    await screen.findByText('Read-only folder')
    expect(api.design.listStates).toHaveBeenCalledTimes(2)
  })

  it('Delete canceled does nothing', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    api.design.listStates.mockResolvedValue([STATE])
    await renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Q3D fine' }))
    expect(api.design.deleteState).not.toHaveBeenCalled()
  })
})

describe('open ends and fine mesh: backend failures', () => {
  it('a rejected open-end proposal shows the message (no status code) and saves nothing', async () => {
    const { pointer } = await renderPage()
    api.design.proposeOpenEnd.mockRejectedValue(new Error('400 No gap next to this edge'))
    key('o')
    pointer.click(0.3, 0.603)
    await screen.findByText('No gap next to this edge')
    expect(api.design.setOpenEnds).not.toHaveBeenCalled()
  })

  it('a failed open-end save shows the message', async () => {
    const { pointer } = await renderPage()
    api.design.proposeOpenEnd.mockResolvedValue({ edge: PAD_TOP, layer: 1, length_um: 30, margin_um: 5, polygon: [rect(0.2, 0.6, 0.4, 0.63)[0]] })
    api.design.setOpenEnds.mockRejectedValue(new Error('422 Cutout leaves the chip'))
    key('o')
    pointer.click(0.3, 0.603)
    await screen.findByText('Cutout leaves the chip')
  })

  it('a rejected fine-mesh proposal shows the message and saves nothing', async () => {
    const { pointer, container } = await renderPage()
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    api.design.proposeMeshRule.mockRejectedValue(new Error('500 Meshing failed'))
    fireEvent.click(screen.getByRole('button', { name: /Fine-mesh selection/ }))
    await screen.findByText('Meshing failed')
    expect(api.design.setMeshRules).not.toHaveBeenCalled()
  })

  it('a failed fine-mesh save shows the message', async () => {
    const { pointer, container } = await renderPage()
    pointer.click(0.3, 0.42, {}, shape(container, 0))
    api.design.proposeMeshRule.mockResolvedValue([{ ...MESH_RULE, id: undefined, name: undefined }])
    api.design.setMeshRules.mockRejectedValue(new Error('422 Bad rule'))
    fireEvent.click(screen.getByRole('button', { name: /Fine-mesh selection/ }))
    await screen.findByText('Bad rule')
  })
})

describe('undo failure', () => {
  it('a failing undo shows the message in the Selected shapes panel (Metal mode)', async () => {
    await renderPage(makeResult(makeDesign(), { can_undo: true }))
    key('2')
    api.design.undo.mockRejectedValue(new Error('Nothing to undo'))
    fireEvent.click(screen.getByRole('button', { name: /Undo/ }))
    await screen.findByText('Nothing to undo')
  })
})
