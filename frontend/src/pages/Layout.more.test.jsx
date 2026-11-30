import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout.jsx'
import designState from '../state/designState.js'
import { setFoundries } from '../utils/foundry.js'

// The File menu of the top bar holds New, Open, Close, Delete, Save as and the imports: open it (when it is not open yet)
// and return the item.
function fileItem(name) {
  const file = screen.getByRole('button', { name: 'File' })
  if (file.getAttribute('aria-expanded') !== 'true') fireEvent.click(file)
  return screen.getByRole('menuitem', { name })
}

// the right column's tabs: Components, Connections, Ground & checks, Chip stack
const showTab = (label) => fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${label}`) }))

// The Design tab (pages/Layout.jsx) - the paths Layout.test.jsx / Layout.select.test.jsx / Layout.stack.test.jsx leave
// out. The backend is faked at fetch level, as there; the design document is seeded straight into storage
// (qudes.layout.doc.v1), which is where the page keeps it between visits.
//
// What is specified here:
//   - parameter boxes by type: a JSON parameter is only taken when it parses ("Not valid JSON" otherwise, the design
//     keeps the last valid value), a pair has two number boxes, a text parameter is stored as typed;
//   - the etch bias box follows the document when it changes another way (Undo);
//   - Undo / Redo from the keyboard: Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z; nothing to undo does nothing; keys typed in a box
//     are the box's own;
//   - another connected tab changing the design: the page shows its version and forgets this tab's undo steps - unless
//     the stored design is the one shown already;
//   - every request that fails says why in the banner (status code dropped): the tools, the library, the save dialog,
//     saving, Send to Simulate (and a script Simulate cannot load), deleting, the saved-design list, opening one,
//     importing a script;
//   - Import GDS opens the GDS dialog with the current tool; what it makes replaces the design;
//   - notes the build sends back are shown as warnings; hovering a component or connection in the lists lights it on
//     the canvas; the y, rotation and mirror boxes of a component are stored;
//   - a connection that cannot become a snap says why; one that can changes kind (its settings start again);
//   - the foundry of an EMPTY design sets its chip: no foundry 5 x 3 mm, a foundry profile its own chip (and its flip chip);
//     a stack the foundry does not offer, and any design with components, keep their sizes;
//   - a selection of several parts: locked parts cannot be moved or turned (the banner says so), Remove selection asks,
//     and parts that disappear leave the selection;
//   - small guards: Ctrl+S with an empty design and Ctrl+D with nothing selected do nothing; a second click on the pin a
//     connection started from cancels it; a Delete the canvas already handled is not handled again.

const TOOLS = {
  gdsfactory: { label: 'gdsfactory', available: true, version: 'gdsfactory 9', note: null },
  gdswell: { label: 'gdswell', available: true, version: 'gdswell 1', note: null },
  metal: { label: 'Qiskit Metal', available: true, version: 'qiskit-metal 0.8', note: null },
  devicelayout: { label: 'DeviceLayout.jl', available: false, version: null, note: 'Julia not found.' },
}
const LIBRARY = {
  components: [
    { name: 'straight', category: 'Waveguides', doc: '', params: [{ name: 'length', type: 'number', default: 10 }] },
    { name: 'pads', category: 'Qubits', doc: '', params: [
      { name: 'pad_size', type: 'pair', default: [250, 400] },
      { name: 'layer_map', type: 'json', default: { metal: 1 } },
      { name: 'label', type: 'text', default: 'Q' },
    ] },
  ],
  route_params: [],
}

const seed = (doc) => localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(doc))
const inst = (id, component = 'straight', over = {}) => ({ id, component, params: {}, x: 0, y: 0, rotation: 0, mirror: false, ...over })
const doc = (over = {}) => ({ tool: 'gdsfactory', name: 'chip_a', chip: { size_x: 5, size_y: 5 }, instances: [inst('S1')], connections: [], ...over })

function builtResult(d, extra = {}) {
  const instances = {}
  d.instances.forEach((i, n) => {
    instances[i.id] = { x: i.x, y: i.y, rotation: 0, mirror: false, placed_by: null,
      ports: [{ name: 'o1', x: n, y: 0, angle: 180, width: 0.01 }, { name: 'o2', x: n + 1, y: 0, angle: 0, width: 0.01 }] }
  })
  return {
    ok: true,
    design: { bounds: [-1, -1, 5, 3], chips: [{ name: 'main', bounds: [-1, -1, 5, 3] }], ground: [],
      shapes: d.instances.map((i) => ({ id: 0, component: i.id, element: '1/0', subtract: false, helper: false, polygons: [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]] })),
      components: d.instances.map((i) => ({ name: i.id })) },
    instances,
    errors: {},
    connections: d.connections.map((c) => ({ id: c.id, kind: c.kind, ok: true, error: null })),
    script: '',
    ...extra,
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const fail = (status, detail) => () => json({ detail }, status)
let calls
let overrides

const gds = vi.hoisted(() => ({ props: null }))
vi.mock('../components/GdsImportDialog.jsx', () => ({
  default: (p) => {
    gds.props = p
    return p.open ? <div role="dialog" aria-label="Import a GDS file" /> : null
  },
}))

beforeEach(() => {
  localStorage.clear()
  designState.result = null
  calls = []
  overrides = {}
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  globalThis.fetch = vi.fn(async (url, opts) => {
    const path = String(url).replace(/^\/api/, '')
    const body = opts?.body ? JSON.parse(opts.body) : null
    calls.push({ path, body })
    if (overrides[path]) return overrides[path](body)
    if (path.startsWith('/layout/tools')) return json(TOOLS)
    if (path.startsWith('/layout/library/')) return json({ ...LIBRARY, tool: path.split('/').pop() })
    if (path === '/layout/build') return json(builtResult(body.doc))
    if (path === '/layout/sensitivity') return json({ instance: body.instance, seconds: 0, partial: false, note: null, params: [] })
    if (path === '/drc/check/design') return json({ markers: [], rules: [], counts: { error: 0, warning: 0 }, truncated: false, layers: [], elapsed_s: 0 })
    if (path === '/layout/pick-save') return json({ path: 'C:/q/chip_a.design.json', directory: 'C:/q', name: 'chip_a' })
    if (path === '/layout/save') return json({ script_path: 'C:/q/chip_a.py', document_path: 'C:/q/chip_a.design.json' })
    if (path === '/layout/documents') return json({ directory: 'C:/q', documents: [{ name: 'old', path: 'C:/q/old.design.json', tool: 'metal', modified: 1 }] })
    if (path === '/design/load') return json({ ok: true, script_path: body.path, design: { components: [] } })
    return json({ detail: `unexpected ${path}` }, 404)
  })
})
afterEach(() => vi.restoreAllMocks())

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/design']}>
      <Routes>
        <Route path="/design" element={<Layout />} />
        <Route path="/simulate" element={<p>simulate page</p>} />
      </Routes>
    </MemoryRouter>,
  )
}
const buildCalls = () => calls.filter((c) => c.path === '/layout/build')
const banner = (text) => screen.findByText(text, {}, { timeout: 3000 })
const stored = () => JSON.parse(localStorage.getItem('qudes.layout.doc.v1'))
// the page is ready to use once the tool's library has come (the first build follows 0.35 s after the design stops changing)
async function ready() {
  renderPage()
  await screen.findByRole('button', { name: /^\s*straight$/ }, { timeout: 5000 }) // the library entry
}
const drawn = (id) => waitFor(() => expect(document.querySelector(`.layout-canvas [data-component="${id}"]`)).not.toBeNull(), { timeout: 5000 })
const select = (id) => fireEvent.click(within(screen.getByRole('region', { name: 'Components in the design' })).getByRole('button', { name: new RegExp(`^${id}`) }))

describe('parameter boxes', () => {
  beforeEach(() => seed(doc({ instances: [inst('P1', 'pads')] })))

  it('a JSON parameter is taken only when it parses; bad JSON is pointed out and the last valid value stays', async () => {
    await ready()
    select('P1')
    const box = await screen.findByRole('textbox', { name: /layer_map/ }, { timeout: 3000 })
    expect(JSON.parse(box.value)).toEqual({ metal: 1 })
    fireEvent.change(box, { target: { value: '{"metal": 2' } })
    fireEvent.blur(box)
    expect(screen.getByText('Not valid JSON - the design keeps the last valid value.')).toBeInTheDocument()
    expect(box).toHaveClass('invalid')
    expect(stored().instances[0].params.layer_map).toBeUndefined()
    fireEvent.change(box, { target: { value: '{"metal": 2}' } })
    fireEvent.blur(box)
    expect(screen.queryByText(/Not valid JSON/)).toBeNull()
    expect(stored().instances[0].params.layer_map).toEqual({ metal: 2 })
  })

  it('a pair has two number boxes; the second one changes only its half', async () => {
    await ready()
    select('P1')
    fireEvent.change(await screen.findByLabelText('pad_size 2', {}, { timeout: 3000 }), { target: { value: '500' } })
    expect(stored().instances[0].params.pad_size).toEqual([250, 500])
  })

  it('a text parameter is stored as typed', async () => {
    await ready()
    select('P1')
    fireEvent.change(await screen.findByRole('textbox', { name: 'label' }, { timeout: 3000 }), { target: { value: 'Q7' } })
    expect(stored().instances[0].params.label).toBe('Q7')
  })
})

describe('undo and redo', () => {
  it('Ctrl+Z undoes, Ctrl+Y and Ctrl+Shift+Z redo; with nothing to undo or redo the keys do nothing', async () => {
    seed(doc())
    await ready()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true }) // nothing yet
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(stored().chip.size_x).toBe(5)
    fireEvent.change(screen.getByLabelText('Chip width'), { target: { value: '7' } })
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByLabelText('Chip width')).toHaveValue(5)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
    expect(screen.getByLabelText('Chip width')).toHaveValue(7)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(screen.getByLabelText('Chip width')).toHaveValue(7)
  })

  it('Ctrl+Z in a box belongs to the box; Alt+Ctrl+Z and other keys are not undo', async () => {
    seed(doc())
    await ready()
    fireEvent.change(screen.getByLabelText('Chip width'), { target: { value: '7' } })
    fireEvent.keyDown(screen.getByLabelText('Chip height'), { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, altKey: true })
    fireEvent.keyDown(window, { key: 'x', ctrlKey: true })
    expect(screen.getByLabelText('Chip width')).toHaveValue(7)
  })

  it('the etch bias box follows an undo', async () => {
    seed(doc())
    await ready()
    const bias = screen.getByRole('textbox', { name: 'Etch bias (µm)' })
    fireEvent.change(bias, { target: { value: '0.3' } })
    expect(bias).toHaveValue('0.3')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByRole('textbox', { name: 'Etch bias (µm)' })).toHaveValue('')
  })

  it('the GDS grid: one 1 nm unit by default, a two-step snap kept in the document, undone like any change', async () => {
    seed(doc())
    await ready()
    expect(screen.getByLabelText('Database unit (nm)')).toHaveValue('1')
    expect(stored().gds_grid_um).toBeUndefined()
    fireEvent.change(screen.getByLabelText('GDS grid kind'), { target: { value: 'two' } })
    await waitFor(() => expect(stored().gds_grid_um).toEqual([0.005, 0.001]))
    fireEvent.change(screen.getByLabelText('Coarse step (nm)'), { target: { value: '10' } })
    await waitFor(() => expect(stored().gds_grid_um).toEqual([0.01, 0.001]))
    fireEvent.change(screen.getByLabelText('Coarse step (nm)'), { target: { value: '2.5' } }) // not a whole multiple
    expect(screen.getByRole('alert').textContent).toMatch(/whole multiple/)
    expect(stored().gds_grid_um).toEqual([0.01, 0.001])
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(within(screen.getByRole('dialog', { name: 'Design history' })).getAllByRole('listitem')[0].textContent).toContain('GDS grid')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stored().gds_grid_um).toBeUndefined())
    expect(screen.getByLabelText('Database unit (nm)')).toHaveValue('1')
  })

  it('an imported design shows its finer unit', async () => {
    seed(doc({ gds_grid_um: [0.0005] }))
    await ready()
    expect(screen.getByLabelText('Database unit (nm)')).toHaveValue('0.5')
  })
})

describe('typing in the boxes', () => {
  it('a box can be cleared to type a new value: nothing jumps back in until it is left (then the default shows)', async () => {
    seed(doc({ instances: [inst('S1', 'straight', { params: { length: 4 } })] }))
    await ready()
    select('S1')
    const box = screen.getByRole('region', { name: 'Properties of S1' })
    fireEvent.click(within(box).getByText(/^Parameters/))
    const length = within(box).getByLabelText('length')
    fireEvent.change(length, { target: { value: '' } })
    expect(length).toHaveValue(null) // empty, as typed
    expect(stored().instances[0].params).toEqual({}) // the default again in the design
    fireEvent.change(length, { target: { value: '3' } })
    expect(stored().instances[0].params).toEqual({ length: 3 })
    fireEvent.change(length, { target: { value: '' } })
    fireEvent.blur(length)
    expect(length).toHaveValue(10) // left empty: the default shows
    // the chip and the position too: emptied, the old value stays in the design until a number is typed
    const x = box.querySelector('[data-tour="instance-x"]')
    fireEvent.change(x, { target: { value: '' } })
    expect(x).toHaveValue(null)
    expect(stored().instances[0].x).toBe(0)
    fireEvent.change(x, { target: { value: '2.5' } })
    expect(stored().instances[0].x).toBe(2.5)
  })

  it('a chip size of 0 or below is not taken and a short note says so', async () => {
    seed(doc())
    await ready()
    const width = screen.getByLabelText('Chip width')
    fireEvent.change(width, { target: { value: '0' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Chip size must be above 0 mm')
    expect(stored().chip.size_x).toBe(5)
    fireEvent.change(screen.getByLabelText('Chip height'), { target: { value: '-2' } })
    expect(stored().chip.size_y).toBe(5)
    fireEvent.change(width, { target: { value: '6' } })
    fireEvent.blur(screen.getByLabelText('Chip height'))
    expect(screen.queryByText(/Chip size must be above 0 mm/)).toBeNull()
    expect(stored().chip.size_x).toBe(6)
    fireEvent.change(width, { target: { value: '' } }) // cleared to type another: no note yet
    expect(screen.queryByText(/Chip size must be above 0 mm/)).toBeNull()
  })
})

describe('a component in a route', () => {
  it('offers to slide along its route when moved instead of the routes following it, and keeps the choice', async () => {
    const r = (id, a, b) => ({ id, kind: 'route', a: { instance: a, port: 'o2' }, b: { instance: b, port: 'o1' }, params: {} })
    seed(doc({ instances: [inst('S1'), inst('S2', 'straight', { x: 1 }), inst('S3', 'straight', { x: 2 })], connections: [r('c1', 'S1', 'S2'), r('c2', 'S2', 'S3')] }))
    await ready()
    select('S2')
    const box = screen.getByRole('combobox', { name: 'When S2 is moved' })
    expect(box).toHaveValue('carry')
    fireEvent.change(box, { target: { value: 'slide' } })
    expect(stored().instances.find((i) => i.id === 'S2').slide).toBe(true)
    select('S1')
    expect(screen.queryByRole('combobox', { name: 'When S1 is moved' })).toBeNull() // an end of a route, not in one
  })
})

describe('templates', () => {
  it('Save as template asks a name, and before replacing one; New from template starts an unnamed design from it', async () => {
    seed(doc())
    await ready()
    const prompt = vi.spyOn(window, 'prompt').mockReturnValue('my_chip_template')
    let exists = true
    overrides['/layout/templates/save'] = (body) => (exists && !body.overwrite ? json({ detail: 'There is a template my_chip_template already' }, 409) : json({ path: 'D:/app/design_templates/my_chip_template.design.json' }))
    fireEvent.click(fileItem('Save as template'))
    await waitFor(() => expect(calls.filter((c) => c.path === '/layout/templates/save')).toHaveLength(2))
    expect(window.confirm).toHaveBeenLastCalledWith('There is a template my_chip_template already. Replace it with this design?')
    expect(calls.filter((c) => c.path === '/layout/templates/save').at(-1).body).toMatchObject({ name: 'my_chip_template', overwrite: true, doc: { instances: [{ id: 'S1' }] } }) // (a build may come in after it)
    expect(await screen.findByText(/Saved as template my_chip_template/)).toBeInTheDocument()
    prompt.mockRestore()

    overrides['/layout/templates'] = () => json({ directory: 'D:/app/design_templates', templates: [{ name: 'my_chip_template', tool: 'gdsfactory', chips: 2, modified: 0 }] })
    overrides['/layout/templates/open'] = () => json(doc({ name: '', instances: [inst('LP1', 'straight')] }))
    fireEvent.click(fileItem('New from template'))
    const list = await screen.findByRole('dialog', { name: 'Templates' })
    expect(list).toHaveTextContent('2 chips')
    fireEvent.click(within(list).getByRole('button', { name: 'my_chip_template' }))
    await waitFor(() => expect(stored().instances.map((i) => i.id)).toEqual(['LP1']))
    expect(stored().name).toBe('')
    expect(screen.queryByRole('dialog', { name: 'Templates' })).toBeNull()
    exists = false
  })
})

describe('the history', () => {
  it('is kept over a refresh: the list, Undo and Redo go on where they were', async () => {
    seed(doc())
    await ready()
    fireEvent.change(screen.getByLabelText('Chip width'), { target: { value: '7' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Etch bias (µm)' }), { target: { value: '0.3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Undo' })) // the etch bias undone: to redo after the refresh
    cleanup()
    await ready() // the page again, as after a refresh
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(within(screen.getByRole('dialog', { name: 'Design history' })).getAllByRole('listitem').map((r) => r.textContent)).toEqual([expect.stringContaining('Changed chip size')])
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(screen.getByRole('textbox', { name: 'Etch bias (µm)' })).toHaveValue('0.3')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByLabelText('Chip width')).toHaveValue(5)
    // another design stored: its own (no) history, not this one
    cleanup()
    seed(doc({ name: 'other' }))
    await ready()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  it('lists every change, newest first; Revert (after OK) takes one back out, keeping the ones after it', async () => {
    seed(doc())
    await ready()
    fireEvent.change(screen.getByLabelText('Chip width'), { target: { value: '7' } })
    const bias = screen.getByRole('textbox', { name: 'Etch bias (µm)' })
    fireEvent.change(bias, { target: { value: '0.3' } })
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    const list = screen.getByRole('dialog', { name: 'Design history' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('Changed etch bias'), expect.stringContaining('Changed chip size')])
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false)
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Revert' }))
    expect(screen.getByLabelText('Chip width')).toHaveValue(7) // Cancel: nothing changes
    confirm.mockReturnValueOnce(true)
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Revert' }))
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(screen.getByLabelText('Chip width')).toHaveValue(5) // the older change taken back
    expect(screen.getByRole('textbox', { name: 'Etch bias (µm)' })).toHaveValue('0.3') // the later one stays
    expect(within(screen.getByRole('dialog', { name: 'Design history' })).getAllByRole('listitem')[0].textContent).toContain('Reverted: Changed chip size')
    confirm.mockRestore()
  })
})

describe('a design changed in another connected tab', () => {
  const fromOtherTab = (d) => {
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(d))
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.layout.doc.v1', newValue: JSON.stringify(d), storageArea: localStorage })))
  }

  it('is shown here, and this tab\'s undo steps are dropped', async () => {
    seed(doc())
    await ready()
    fireEvent.change(screen.getByLabelText('Chip width'), { target: { value: '7' } })
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    fromOtherTab(doc({ chip: { size_x: 9, size_y: 5 } }))
    expect(screen.getByLabelText('Chip width')).toHaveValue(9)
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  it('the same design as shown changes nothing (the undo steps stay)', async () => {
    seed(doc())
    await ready()
    fireEvent.change(screen.getByLabelText('Chip width'), { target: { value: '7' } })
    fromOtherTab(stored())
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
  })
})

describe('failing requests say why', () => {
  it('the list of tools', async () => {
    overrides['/layout/tools'] = fail(500, 'tool probe crashed')
    renderPage()
    expect(await banner('tool probe crashed')).toHaveAttribute('role', 'alert')
  })

  it('the library of the tool', async () => {
    overrides['/layout/library/gdsfactory'] = fail(500, 'qpdk import failed')
    renderPage()
    expect(await banner('qpdk import failed')).toBeInTheDocument()
  })

  it('choosing the tool already in use asks nothing and keeps the design', async () => {
    seed(doc())
    await ready()
    fireEvent.click(screen.getByRole('radio', { name: /gdsfactory/ }))
    expect(window.confirm).not.toHaveBeenCalled()
    expect(stored().instances).toHaveLength(1)
  })

  it('the save dialog', async () => {
    seed(doc({ name: '' }))
    overrides['/layout/pick-save'] = fail(500, 'No display for the dialog')
    await ready()
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    expect(await banner('No display for the dialog')).toHaveAttribute('role', 'status')
    expect(calls.some((c) => c.path === '/layout/save')).toBe(false)
  })

  it('Send to Simulate: a failing save, and a script Simulate cannot load', async () => {
    seed(doc())
    overrides['/layout/save'] = fail(500, 'Disk full')
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Send to Simulate' }))
    expect(await banner('Disk full')).toBeInTheDocument()
    overrides['/layout/save'] = () => json({ script_path: 'C:/q/chip_a.py', document_path: 'C:/q/chip_a.design.json' })
    overrides['/design/load'] = () => json({ ok: false, error: 'NameError: Qubit' })
    fireEvent.click(screen.getByRole('button', { name: 'Send to Simulate' }))
    expect(await banner('Simulate could not load the script: NameError: Qubit')).toBeInTheDocument()
    expect(screen.queryByText('simulate page')).toBeNull()
    expect(designState.result).toBeNull()
  })

  it('deleting the saved design', async () => {
    seed(doc())
    await ready()
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ })) // now it has a folder
    await waitFor(() => expect(fileItem('Delete this design')).toBeEnabled())
    overrides['/layout/documents/delete'] = fail(403, 'chip_a.py is open in another program')
    fireEvent.click(fileItem('Delete this design'))
    expect(await banner('chip_a.py is open in another program')).toBeInTheDocument()
    expect(stored().instances).toHaveLength(1) // still there
  })

  it('a declined delete keeps everything', async () => {
    seed(doc())
    await ready()
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(fileItem('Delete this design')).toBeEnabled())
    window.confirm.mockReturnValue(false)
    fireEvent.click(fileItem('Delete this design'))
    expect(calls.some((c) => c.path === '/layout/documents/delete')).toBe(false)
  })

  it('the list of saved designs, and opening one', async () => {
    overrides['/layout/documents'] = fail(500, 'folder unreadable')
    renderPage()
    fireEvent.click(fileItem('Open'))
    expect(await banner('folder unreadable')).toBeInTheDocument()
    delete overrides['/layout/documents']
    overrides['/layout/documents/open'] = fail(400, 'old.design.json is not a design')
    fireEvent.click(fileItem('Open'))
    const list = await screen.findByRole('dialog', { name: 'Saved designs' })
    fireEvent.click(within(list).getByRole('button', { name: 'old' }))
    expect(await banner('old.design.json is not a design')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Saved designs' })).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'Saved designs' })).toBeNull()
  })

  it('importing a script: a failing file dialog, and a canceled one', async () => {
    overrides['/design/pick-file'] = fail(500, 'No display')
    renderPage()
    fireEvent.click(fileItem('Import script'))
    expect(await banner('No display')).toBeInTheDocument()
    overrides['/design/pick-file'] = () => json({ path: null })
    fireEvent.click(fileItem('Import script'))
    await waitFor(() => expect(calls.filter((c) => c.path === '/design/pick-file')).toHaveLength(2))
    expect(calls.some((c) => c.path === '/layout/import-script')).toBe(false)
  })

  it('importing over a design asks first; No keeps it', async () => {
    seed(doc())
    overrides['/design/pick-file'] = () => json({ path: 'C:/s/chip.py' })
    await ready()
    window.confirm.mockReturnValue(false)
    fireEvent.click(fileItem('Import script'))
    await waitFor(() => expect(window.confirm).toHaveBeenCalledWith('Replace the design on the canvas with the imported one? Undo brings this one back.'))
    expect(calls.some((c) => c.path === '/layout/import-script')).toBe(false)
  })
})

describe('Import GDS', () => {
  it('opens the GDS dialog for the current tool; what it makes replaces the design; Close shuts it', async () => {
    seed(doc())
    await ready()
    fireEvent.click(fileItem('Import GDS'))
    expect(screen.getByRole('dialog', { name: 'Import a GDS file' })).toBeInTheDocument()
    expect(gds.props).toMatchObject({ tool: 'gdsfactory', doneLabel: 'Open in Design' })
    act(() => gds.props.onClose())
    expect(screen.queryByRole('dialog', { name: 'Import a GDS file' })).toBeNull()
    fireEvent.click(fileItem('Import GDS'))
    act(() => gds.props.onDone(null)) // nothing made: just closes
    expect(stored().instances.map((i) => i.id)).toEqual(['S1'])
    fireEvent.click(fileItem('Import GDS'))
    act(() => gds.props.onDone({ doc: doc({ name: 'from_gds', instances: [inst('G1'), inst('G2')] }) }))
    expect(stored().name).toBe('from_gds')
    expect(stored().instances.map((i) => i.id)).toEqual(['G1', 'G2'])
  })
})

describe('the build and the lists', () => {
  it('notes the build sends back are shown as warnings', async () => {
    seed(doc())
    overrides['/layout/build'] = (body) => json(builtResult(body.doc, { notes: ['S1 overlaps the chip edge.'] }))
    renderPage()
    expect(await banner('S1 overlaps the chip edge.')).toHaveAttribute('role', 'alert')
  })

  it('a component\'s y, rotation (0 / 90 / 180 / 270 here) and mirror are stored', async () => {
    seed(doc())
    await ready()
    select('S1')
    const box = screen.getByRole('region', { name: 'Properties of S1' })
    fireEvent.change(within(box).getByLabelText(/y \(mm\)/), { target: { value: '1.25' } })
    fireEvent.change(box.querySelector('[data-tour="instance-rotation"]'), { target: { value: '270' } })
    fireEvent.click(box.querySelector('[data-tour="instance-mirror"]'))
    expect(stored().instances[0]).toMatchObject({ y: 1.25, rotation: 270, mirror: true })
  })

  it('hovering or focusing a component or a connection in the lists lights it on the canvas', async () => {
    seed(doc({ instances: [inst('S1'), inst('S2', 'straight', { x: 1 })], connections: [{ id: 'c1', kind: 'route', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: {} }] }))
    await ready()
    const comp = within(screen.getByRole('region', { name: 'Components in the design' })).getByRole('button', { name: /^S2/ })
    await drawn('S2')
    const canvas = document.querySelector('.layout-canvas')
    fireEvent.mouseEnter(comp)
    expect(canvas.querySelector('[data-component="S2"]')).toHaveClass('hover')
    fireEvent.mouseLeave(comp)
    expect(canvas.querySelector('[data-component="S2"]')).not.toHaveClass('hover')
    fireEvent.focus(comp)
    expect(canvas.querySelector('[data-component="S2"]')).toHaveClass('hover')
    fireEvent.blur(comp)
    showTab('Connections')
    const conn = screen.getByRole('button', { name: 'Connection S1.o2 to S2.o1' })
    fireEvent.mouseEnter(conn) // a connection lights both of its components
    expect(canvas.querySelector('[data-component="S1"]')).toHaveClass('hover')
    expect(canvas.querySelector('[data-component="S2"]')).toHaveClass('hover')
    fireEvent.mouseLeave(conn)
    fireEvent.focus(conn)
    fireEvent.blur(conn)
    expect(canvas.querySelector('[data-component="S2"]')).not.toHaveClass('hover')
  })

  it('a route that cannot become a snap says why and stays a route', async () => {
    const conns = [
      { id: 'c1', kind: 'snap', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: {} },
      { id: 'c2', kind: 'route', a: { instance: 'S3', port: 'o2' }, b: { instance: 'S2', port: 'o2' }, params: {} },
    ]
    seed(doc({ instances: [inst('S1'), inst('S2'), inst('S3')], connections: conns }))
    await ready()
    showTab('Connections')
    fireEvent.click(screen.getByRole('button', { name: 'Connection S3.o2 to S2.o2' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Kind of c2' }), { target: { value: 'snap' } })
    expect(await banner('S2 is already positioned by another snap connection.')).toBeInTheDocument()
    expect(stored().connections[1].kind).toBe('route')
  })

  it('Delete with an open connection (and nothing else selected) removes that connection', async () => {
    seed(doc({ instances: [inst('S1'), inst('S2')], connections: [{ id: 'c1', kind: 'route', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: {} }] }))
    await ready()
    showTab('Connections')
    fireEvent.click(screen.getByRole('button', { name: 'Connection S1.o2 to S2.o1' }))
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(stored().connections).toEqual([])
  })

  it('Delete with nothing selected does nothing', async () => {
    seed(doc())
    await ready()
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(stored().instances).toHaveLength(1)
  })
})

describe('the foundry of an empty design', () => {
  // a made-up foundry profile, as the backend would list it (utils/foundry.js)
  const EXAMPLE = {
    id: 'example',
    label: 'Example',
    chip: { size_x: 6, size_y: 6 },
    presets: {
      single: [{ size_x: 6, size_y: 6, thickness: 0.5 }],
      flip: [{ size_x: 6, size_y: 6, thickness: 0.5 }, { size_x: 5, size_y: 5, thickness: 0.5 }],
    },
  }
  beforeEach(() => setFoundries([EXAMPLE]))
  afterEach(() => setFoundries([]))
  const pickFoundry = (f) => fireEvent.change(screen.getByRole('combobox', { name: 'Foundry' }), { target: { value: f } })

  it('an empty single chip takes the foundry\'s standard chip: none 5 x 3 mm, the profile\'s own', async () => {
    seed(doc({ instances: [], chip: { size_x: 7, size_y: 7 } }))
    renderPage()
    pickFoundry('none')
    expect(stored()).toMatchObject({ foundry: 'none', chip: { size_x: 5, size_y: 3 } })
    pickFoundry('example')
    expect(stored()).toMatchObject({ foundry: 'example', chip: { size_x: 6, size_y: 6 } })
  })

  it('an empty flip chip becomes the foundry\'s own flip chip (its preset sizes)', async () => {
    const stack = [
      { id: 'chip1', name: '', size_x: 6, size_y: 6, thickness: 0.5, material: 'silicon', flipped: false, dx: 0, dy: 0, gap: 0 },
      { id: 'chip2', name: '', size_x: 3, size_y: 3, thickness: 0.5, material: 'silicon', flipped: true, dx: 0, dy: 0, gap: 0.01 },
    ]
    seed(doc({ foundry: 'none', instances: [], chip: { size_x: 6, size_y: 6 }, stack }))
    renderPage()
    pickFoundry('example')
    expect(stored().stack.map((c) => [c.size_x, c.size_y, c.thickness])).toEqual([[6, 6, 0.5], [5, 5, 0.5]])
  })

  it('a stack the foundry does not offer (three chips) is left as it is', async () => {
    const chip = (id, flipped) => ({ id, name: '', size_x: 5, size_y: 3, thickness: 0.5, material: 'silicon', flipped, dx: 0, dy: 0, gap: 0.01 })
    seed(doc({ foundry: 'none', instances: [], stack: [chip('chip1', false), chip('chip2', false), chip('chip3', true)] }))
    renderPage()
    pickFoundry('example')
    expect(stored().foundry).toBe('example')
    expect(stored().stack.map((c) => c.id)).toEqual(['chip1', 'chip2', 'chip3'])
  })

  it('a design with components keeps its chip', async () => {
    seed(doc({ chip: { size_x: 7, size_y: 7 } }))
    renderPage()
    pickFoundry('none')
    expect(stored()).toMatchObject({ foundry: 'none', chip: { size_x: 7, size_y: 7 } })
  })
})

describe('more editing', () => {
  const route = { id: 'c1', kind: 'route', a: { instance: 'S1', port: 'o2' }, b: { instance: 'S2', port: 'o1' }, params: {} }

  it('a route becomes a snap from its kind box; its bin removes it', async () => {
    seed(doc({ instances: [inst('S1'), inst('S2')], connections: [route] }))
    await ready()
    showTab('Connections')
    fireEvent.click(screen.getByRole('button', { name: 'Connection S1.o2 to S2.o1' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Kind of c1' }), { target: { value: 'snap' } })
    expect(stored().connections[0]).toMatchObject({ id: 'c1', kind: 'snap', params: {} })
    fireEvent.click(screen.getByRole('button', { name: 'Remove connection c1' }))
    expect(stored().connections).toEqual([])
  })

  it('a Qiskit Metal component turns by any angle, typed, and can be mirrored', async () => {
    seed(doc({ tool: 'metal', instances: [inst('Q1')] }))
    await ready()
    select('Q1')
    const box = screen.getByRole('region', { name: 'Properties of Q1' })
    fireEvent.change(box.querySelector('[data-tour="instance-rotation"]'), { target: { value: '33.5' } })
    expect(stored().instances[0].rotation).toBe(33.5)
    fireEvent.click(box.querySelector('[data-tour="instance-mirror"]'))
    expect(stored().instances[0].mirror).toBe(true)
  })

  it('Ctrl+S with nothing in the design, and Ctrl+D with nothing selected, do nothing', async () => {
    seed(doc({ instances: [] }))
    renderPage()
    await screen.findByRole('radiogroup', { name: 'Layout tool' })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
    expect(calls.some((c) => c.path === '/layout/pick-save')).toBe(false)
    expect(stored().instances).toEqual([])
  })

  it('a second click on the pin a connection started from cancels it', async () => {
    seed(doc({ instances: [inst('S1'), inst('S2')] }))
    await ready()
    const pin = await screen.findByRole('button', { name: 'Pin S1.o2' }, { timeout: 3000 })
    fireEvent.click(pin)
    expect(screen.getByRole('button', { name: 'Pin S1.o2' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Pin S1.o2' }))
    expect(screen.getByRole('button', { name: 'Pin S1.o2' })).toHaveAttribute('aria-pressed', 'false')
    expect(stored().connections).toEqual([])
  })

  it('a Delete the canvas already handled (a route waypoint took it) removes nothing else', async () => {
    seed(doc())
    await ready()
    select('S1')
    const ev = new KeyboardEvent('keydown', { key: 'Delete', cancelable: true, bubbles: true })
    ev.preventDefault()
    act(() => {
      window.dispatchEvent(ev)
    })
    expect(stored().instances).toHaveLength(1)
  })
})

describe('a selection of several parts', () => {
  const press = (name, mods = {}) => {
    fireEvent.mouseDown(document.querySelector(`[data-component="${name}"]`), { button: 0, clientX: 50, clientY: 50, ...mods })
    fireEvent.mouseUp(window)
  }
  const panel = () => screen.queryByRole('region', { name: 'Selection' })
  async function two(over = {}) {
    seed(doc({ instances: [inst('S1', 'straight', over), inst('S2', 'straight', { x: 2, ...over })] }))
    await ready()
    await waitFor(() => expect(document.querySelector('[data-component="S2"]')).not.toBeNull(), { timeout: 3000 })
    press('S1')
    press('S2', { ctrlKey: true })
    expect(within(panel()).getByText('2 components')).toBeInTheDocument()
  }

  it('of locked components: Move and the 90° turns say nothing can move', async () => {
    await two({ locked: true })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Move' }))
    expect(await banner('Nothing in the selection can be moved: its components are locked or placed by a snap connection.')).toBeInTheDocument()
    fireEvent.click(within(panel()).getByRole('button', { name: 'Rotate selection 90° clockwise' }))
    expect(await banner('Nothing in the selection can be turned: its components are locked or placed by a snap connection.')).toBeInTheDocument()
    expect(stored().instances.map((i) => [i.x, i.rotation])).toEqual([[0, 0], [2, 0]])
  })

  it('Remove selection asks first; No keeps everything', async () => {
    await two()
    window.confirm.mockReturnValue(false)
    fireEvent.click(within(panel()).getByRole('button', { name: /Remove selection/ }))
    expect(window.confirm).toHaveBeenCalledWith('Remove 2 components?')
    expect(stored().instances).toHaveLength(2)
  })

  it('a part that is gone (another tab removed it) leaves the selection: one left is the ordinary selection', async () => {
    await two()
    const d = doc({ instances: [inst('S1')] })
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(d))
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.layout.doc.v1', newValue: JSON.stringify(d), storageArea: localStorage })))
    expect(panel()).toBeNull()
    expect(screen.getByRole('region', { name: 'Properties of S1' })).toBeInTheDocument()
  })
})

describe('opening a design over unsaved changes', () => {
  it('an untitled design with components is not replaced without asking', async () => {
    seed(doc({ instances: [inst('P1', 'pads')] }))
    await ready()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false)
    fireEvent.click(fileItem('Open'))
    const list = await screen.findByRole('dialog', { name: 'Saved designs' })
    fireEvent.click(within(list).getByRole('button', { name: 'old' }))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Open old? The design on the canvas has changes that are not saved'))
    expect(calls.some((c) => c.path === '/layout/documents/open')).toBe(false) // Cancel: nothing opened
    confirm.mockReturnValueOnce(true)
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Saved designs' })).getByRole('button', { name: 'old' }))
    await waitFor(() => expect(calls.some((c) => c.path === '/layout/documents/open')).toBe(true))
    confirm.mockRestore()
  })

  it('still asks after the page was left and opened again; an unchanged design is replaced without asking', async () => {
    overrides['/layout/documents/open'] = () => json(doc({ name: 'old', instances: [inst('P1', 'pads')] }))
    seed(doc({ instances: [] }))
    await ready()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const openOld = async () => {
      fireEvent.click(fileItem('Open'))
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Saved designs' })).getByRole('button', { name: 'old' }))
    }
    await openOld() // an empty canvas: nothing to ask
    await waitFor(() => expect(stored().name).toBe('old'))
    expect(confirm).not.toHaveBeenCalled()
    cleanup() // another page, then back
    await ready()
    const opens = () => calls.filter((c) => c.path === '/layout/documents/open').length
    await openOld() // unchanged since it was opened
    await waitFor(() => expect(opens()).toBe(2))
    expect(confirm).not.toHaveBeenCalled()
    const edited = doc({ name: 'old', instances: [inst('P1', 'pads', { x: 3 })] })
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(edited))
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.layout.doc.v1', newValue: JSON.stringify(edited), storageArea: localStorage })))
    await openOld()
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Open old? The design on the canvas has changes that are not saved'))
    expect(opens()).toBe(2) // No: nothing opened
    confirm.mockRestore()
  })
})
