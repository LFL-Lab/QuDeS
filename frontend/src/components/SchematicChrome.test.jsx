import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Notices, Palette, Properties, SheetBar } from './SchematicChrome.jsx'
import useSchematicSheet from '../hooks/useSchematicSheet.js'
import { emptyDoc, normalizeDoc } from '../utils/skrfDoc.js'

// The Schematic tab's shared editor: hooks/useSchematicSheet.js (the state) and components/SchematicChrome.jsx (the
// parts every engine page shows the same way). Exercised here together on a small page, with the scikit-rf engine's
// document and a mocked engine client.
//
// useSchematicSheet({ engine, api, emptyDoc, normalizeDoc, active, ask }) gives an engine page:
// - the document with undo / redo, loaded from and mirrored to the engine's storage key (qudes.schematic.<engine>.doc.v1);
//   when a connected browser tab stores a different version, it is shown and the history starts again;
// - the element library from api.catalog() (an error is shown with a Retry), as `defs` by type;
// - the selection: one part (selectedComp), one wire alone (selectedWire), or several;
// - placing a part: startPlacing(def) - when `ask[type]` exists it first asks for extra parameters (null cancels, an
//   error becomes a notice) - then place(x, y, { rotation, mirror }) adds it (snapped to the grid) and selects it;
// - New (empty document, no history), Save (api.save, "Saved <path>" or the error), Open (api.openDocument, normalized);
// - Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z outside text fields, only while the page is `active`.
// The chrome: Palette (the library by category; a second click on the part being placed stops placing), SheetBar
// (name, New / Undo / Redo / Save / Open), Notices (library error, info / error notice with Dismiss) and Properties
// (the selected part's name and parameters as text / choice / component / file fields, its read-outs, Rotate / Mirror /
// Delete and which terminals are not wired; several parts: Rotate / Mirror / Duplicate / Delete; a wire: its ends,
// Flip bend, Delete; nothing: the engine's help).

const STORAGE = 'qudes.schematic.skrf.doc.v1'
const p = (key, label, unit = '', def = '', extra = {}) => ({ key, label, unit, default: def, ...extra })
const CATALOG = {
  categories: ['Lumped', 'Blocks'],
  components: [
    { type: 'resistor', label: 'Resistor', category: 'Lumped', prefix: 'R', description: 'Ideal resistor', params: [p('r', 'Resistance', 'ohm', '50')] },
    { type: 'inductor', label: 'Inductor', category: 'Lumped', prefix: 'L', description: 'Ideal inductor', params: [p('l', 'Inductance', 'nH', '1')] },
    {
      type: 'mutual',
      label: 'Mutual inductance',
      category: 'Lumped',
      prefix: 'K',
      description: 'Couples two inductors',
      params: [p('l1', 'First inductor', '', '', { kind: 'component', of: ['inductor'] }), p('k', 'Coupling', '', '0.1')],
    },
    {
      type: 'isolator',
      label: 'Isolator',
      category: 'Lumped',
      prefix: 'ISO',
      description: 'Ideal isolator',
      params: [p('source', 'Passes from terminal', '', '1', { kind: 'choice', options: [{ value: '1', label: '1 → 2' }, { value: '2', label: '2 → 1' }] })],
    },
    {
      type: 'touchstone',
      label: 'Touchstone block',
      category: 'Blocks',
      prefix: 'X',
      description: 'An N-port from a file',
      params: [p('path', 'File', '', '', { kind: 'path' }), p('nports', 'Ports', '', '2', { kind: 'int', readonly: true })],
    },
  ],
}

const comp = (id, type, x, y, params = {}) => ({ id, type, x, y, rotation: 0, mirror: false, params })
const wire = (id, a, b) => ({ id, a: { component: a[0], terminal: a[1] }, b: { component: b[0], terminal: b[1] }, route: 'hv' })
const DOC = {
  ...emptyDoc('rl'),
  components: [comp('R1', 'resistor', 0, 0, { r: '100' }), comp('L1', 'inductor', 200, 0, { l: '2' }), comp('L2', 'inductor', 400, 0, { l: '3' })],
  wires: [wire('w1', ['R1', '2'], ['L1', '1'])],
}

function fakeApi(over = {}) {
  return {
    catalog: vi.fn().mockResolvedValue(CATALOG),
    documents: vi.fn().mockResolvedValue({ documents: [{ path: 'D:/s/a.skrf.schematic.json', name: 'a' }] }),
    save: vi.fn().mockResolvedValue({ path: 'D:/s/rl.skrf.schematic.json' }),
    openDocument: vi.fn().mockResolvedValue({ name: 'opened', components: [comp('R9', 'resistor', 0, 0)], wires: [] }),
    ...over,
  }
}

let sheet // the hook's value, for the actions the canvas would take (select, place)
function Page({ api, active = true, ask, derived, onPick }) {
  sheet = useSchematicSheet({ engine: 'skrf', api, emptyDoc, normalizeDoc, active, ask })
  return (
    <div>
      <SheetBar sheet={sheet} noun="skrf">
        <span>engine extras</span>
      </SheetBar>
      <Notices sheet={sheet} />
      <Palette sheet={sheet} />
      <aside aria-label="Properties">
        <Properties sheet={sheet} derived={derived} onPick={onPick} help={<p>Pick a part to edit it.</p>} />
      </aside>
    </div>
  )
}

async function open(props = {}, doc = DOC) {
  localStorage.setItem(STORAGE, JSON.stringify(doc))
  const api = props.api ?? fakeApi()
  const utils = render(<Page api={api} {...props} />)
  await screen.findByRole('heading', { name: 'Lumped' })
  return { ...utils, api }
}
const select = (components, wires = []) => act(() => sheet.setSelection({ components, wires }))
const stored = () => JSON.parse(localStorage.getItem(STORAGE))
const props = () => screen.getByRole('complementary', { name: 'Properties' })

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(window, 'confirm').mockReturnValue(true) // (New and Open over unsaved changes ask first)
})
afterEach(() => vi.restoreAllMocks())

describe('the library palette', () => {
  it('lists the parts by category, each with its drawing, name and description', async () => {
    await open()
    const lumped = screen.getByRole('heading', { name: 'Lumped' }).closest('section')
    expect(within(lumped).getAllByRole('button').map((b) => b.querySelector('span').textContent)).toEqual(['Resistor', 'Inductor', 'Mutual inductance', 'Isolator'])
    const r = within(lumped).getByRole('button', { name: 'Resistor' })
    expect(r).toHaveAttribute('title', 'Ideal resistor')
    expect(r.querySelector('svg.sch-palette-icon polyline')).not.toBeNull()
  })

  it('says it is loading until the library arrives', async () => {
    let answer
    render(<Page api={fakeApi({ catalog: vi.fn().mockReturnValue(new Promise((r) => (answer = r))) })} />)
    expect(screen.getByText('Loading components…')).toBeInTheDocument()
    await act(async () => answer(CATALOG))
    expect(screen.queryByText('Loading components…')).toBeNull()
  })

  it('clicking a part starts placing it; clicking it again stops', async () => {
    await open()
    const r = screen.getByRole('button', { name: 'Resistor' })
    fireEvent.click(r)
    expect(r).toHaveAttribute('aria-pressed', 'true')
    expect(r).toHaveClass('active')
    expect(sheet.placing).toEqual({ type: 'resistor' })
    fireEvent.click(r)
    expect(r).toHaveAttribute('aria-pressed', 'false')
    expect(sheet.placing).toBeNull()
  })

  it('a part that needs extra parameters asks first, and places with what was answered', async () => {
    const ask = { touchstone: vi.fn().mockResolvedValue({ path: 'D:/f.s3p', nports: '3' }) }
    await open({ ask })
    fireEvent.click(screen.getByRole('button', { name: 'Touchstone block' }))
    expect(ask.touchstone).toHaveBeenCalledWith(expect.objectContaining({ type: 'touchstone' }))
    await waitFor(() => expect(sheet.placing).toEqual({ type: 'touchstone', params: { path: 'D:/f.s3p', nports: '3' } }))
    act(() => sheet.place(91, 49, { rotation: 90, mirror: true }))
    const x1 = stored().components.find((c) => c.id === 'X1')
    expect(x1).toMatchObject({ x: 100, y: 40, rotation: 90, mirror: true, params: { path: 'D:/f.s3p', nports: '3' } }) // snapped to the grid
    expect(sheet.selection).toEqual({ components: ['X1'], wires: [] })
  })

  it('a canceled question places nothing, and a failed one says why', async () => {
    const ask = { touchstone: vi.fn().mockResolvedValue(null) }
    await open({ ask })
    fireEvent.click(screen.getByRole('button', { name: 'Touchstone block' }))
    await act(async () => {})
    expect(sheet.placing).toBeNull()
    ask.touchstone.mockRejectedValue(new Error('Not a Touchstone file'))
    fireEvent.click(screen.getByRole('button', { name: 'Touchstone block' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not a Touchstone file')
  })
})

describe('the library failing', () => {
  it('shows the error with a Retry that loads it again', async () => {
    const api = fakeApi({ catalog: vi.fn().mockRejectedValueOnce(new Error('backend down')).mockResolvedValue(CATALOG) })
    render(<Page api={api} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the component library: backend down')
    expect(screen.queryByText('Loading components…')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'Lumped' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('the name and file bar', () => {
  it('renaming the schematic is one undo step, committed when the field is left', async () => {
    await open()
    const name = screen.getByLabelText('Schematic name')
    expect(name).toHaveValue('rl')
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    fireEvent.change(name, { target: { value: 'r' } })
    fireEvent.change(name, { target: { value: 'rlc' } })
    fireEvent.blur(name)
    expect(stored().name).toBe('rlc')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(name).toHaveValue('rl')
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(name).toHaveValue('rlc')
  })

  it('Save names the file it writes, says where it saved and lists it', async () => {
    const { api } = await open()
    expect(screen.getByRole('button', { name: /Save/ })).toHaveAttribute('title', 'Save to the schematics folder as rl.skrf.schematic.json')
    fireEvent.click(screen.getByRole('button', { name: /Save/ }))
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ name: 'rl', engine: 'skrf' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved D:/s/rl.skrf.schematic.json')
    expect(api.documents).toHaveBeenCalledTimes(2) // the list is refreshed
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('a failed save is an error notice', async () => {
    await open({ api: fakeApi({ save: vi.fn().mockRejectedValue(new Error('Disk full')) }) })
    fireEvent.click(screen.getByRole('button', { name: /Save/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Disk full')
  })

  it('Open lists the saved schematics (refreshed on focus) and opens one, with a fresh history', async () => {
    const { api } = await open()
    const pick = screen.getByLabelText('Open a saved schematic')
    expect(within(pick).getAllByRole('option').map((o) => o.textContent)).toEqual(['Open…', 'a'])
    fireEvent.focus(pick)
    expect(api.documents).toHaveBeenCalledTimes(2)
    fireEvent.change(pick, { target: { value: 'D:/s/a.skrf.schematic.json' } })
    await waitFor(() => expect(screen.getByLabelText('Schematic name')).toHaveValue('opened'))
    expect(api.openDocument).toHaveBeenCalledWith('D:/s/a.skrf.schematic.json')
    expect(stored().components).toEqual([comp('R9', 'resistor', 0, 0)])
    expect(stored().sweep).toEqual(emptyDoc().sweep) // normalized: the missing sections are filled in
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  it('a file that cannot be opened is an error, and the schematic stays', async () => {
    await open({ api: fakeApi({ openDocument: vi.fn().mockRejectedValue(new Error('Not a schematic')) }) })
    let ok
    await act(async () => {
      ok = await sheet.openDoc('D:/x.json')
    })
    expect(ok).toBe(false)
    expect(screen.getByRole('alert')).toHaveTextContent('Not a schematic')
    expect(screen.getByLabelText('Schematic name')).toHaveValue('rl')
    await act(async () => {
      ok = await sheet.openDoc('')
    })
    expect(ok).toBe(false)
  })

  it('New starts an empty schematic with no history and nothing selected', async () => {
    await open()
    select(['R1'])
    fireEvent.click(screen.getByRole('button', { name: /New/ }))
    expect(screen.getByRole('button', { name: /New/ })).toHaveAttribute('title', 'New skrf schematic')
    expect(stored()).toEqual(emptyDoc())
    expect(sheet.selection).toEqual({ components: [], wires: [] })
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  it('shows what the engine adds to the bar', async () => {
    await open()
    expect(screen.getByText('engine extras')).toBeInTheDocument()
  })
})

describe('properties of one part', () => {
  it('shows its label, description, name and parameters with display units', async () => {
    await open()
    select(['R1'])
    expect(within(props()).getByRole('heading', { name: 'Resistor' })).toBeInTheDocument()
    expect(within(props()).getByText('Ideal resistor')).toBeInTheDocument()
    expect(within(props()).getByLabelText('Component name')).toHaveValue('R1')
    const r = within(props()).getByLabelText('Resistance')
    expect(r).toHaveValue('100')
    expect(r.parentElement).toHaveTextContent('Ω')
  })

  it('an edited parameter is one undo step, applied when the field is left (Enter leaves it)', async () => {
    await open()
    select(['R1'])
    const r = within(props()).getByLabelText('Resistance')
    fireEvent.change(r, { target: { value: '22' } })
    fireEvent.keyDown(r, { key: 'Enter' })
    fireEvent.blur(r)
    expect(stored().components[0].params.r).toBe('22')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(stored().components[0].params.r).toBe('100')
  })

  it('renames a part (and its wires); a bad or used name is refused with the reason, Escape restores', async () => {
    await open()
    select(['R1'])
    const name = within(props()).getByLabelText('Component name')
    fireEvent.change(name, { target: { value: '9R' } })
    fireEvent.blur(name)
    expect(within(props()).getByText('"9R" should start with a letter and use letters, digits and "_"')).toBeInTheDocument()
    expect(name).toHaveClass('invalid')
    fireEvent.change(name, { target: { value: 'L1' } })
    fireEvent.blur(name)
    expect(within(props()).getByText('L1 is already used')).toBeInTheDocument()
    fireEvent.keyDown(name, { key: 'Escape' })
    expect(name).toHaveValue('R1')
    expect(name).not.toHaveClass('invalid')
    fireEvent.change(name, { target: { value: 'Rload' } })
    fireEvent.blur(name)
    expect(sheet.selection.components).toEqual(['Rload'])
    expect(stored().wires[0].a.component).toBe('Rload')
  })

  it('leaving the name unchanged does nothing', async () => {
    await open()
    select(['R1'])
    const name = within(props()).getByLabelText('Component name')
    fireEvent.blur(name)
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  it('a choice parameter applies at once', async () => {
    await open({}, { ...DOC, components: [...DOC.components, comp('ISO1', 'isolator', 0, 200, { source: '1' })] })
    select(['ISO1'])
    const src = within(props()).getByLabelText('Passes from terminal')
    expect(within(src).getAllByRole('option').map((o) => o.textContent)).toEqual(['1 → 2', '2 → 1'])
    fireEvent.change(src, { target: { value: '2' } })
    expect(stored().components.at(-1).params.source).toBe('2')
  })

  it('a component parameter offers the parts of the allowed types', async () => {
    await open({}, { ...DOC, components: [...DOC.components, comp('K1', 'mutual', 0, 200, { l1: '', k: '0.1' })] })
    select(['K1'])
    const l1 = within(props()).getByLabelText('First inductor')
    expect(within(l1).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose…', 'L1', 'L2'])
    fireEvent.change(l1, { target: { value: 'L2' } })
    expect(stored().components.at(-1).params.l1).toBe('L2')
  })

  it('a file parameter shows the file and asks the page to choose one; a read-only one cannot be typed in', async () => {
    const onPick = vi.fn()
    await open({ onPick }, { ...DOC, components: [comp('X1', 'touchstone', 0, 0, { path: '', nports: '2' })], wires: [] })
    select(['X1'])
    expect(within(props()).getByText('none')).toBeInTheDocument()
    fireEvent.click(within(props()).getByRole('button', { name: 'Choose…' }))
    expect(onPick).toHaveBeenCalledWith('X1')
    expect(within(props()).getByLabelText('Ports')).toHaveAttribute('readonly')
  })

  it('shows the read-outs the engine computed ("open" for none)', async () => {
    await open({ derived: [{ label: 'Z0', value: 51.523456, unit: 'Ω' }, { label: 'f_res', value: null, unit: 'GHz' }, { label: 'n', value: 3, unit: '' }] })
    select(['R1'])
    const dl = props().querySelector('dl.sch-derived')
    expect([...dl.querySelectorAll('dd')].map((d) => d.textContent)).toEqual(['51.523 Ω', 'open', '3'])
  })

  it('lists the terminals and marks the ones not wired', async () => {
    await open()
    select(['R1'])
    expect(props().querySelector('.sch-terms')).toHaveTextContent('Terminals: 1 (not wired), 2')
  })

  it('rotates, mirrors and deletes the part (with its wires)', async () => {
    await open()
    select(['R1'])
    fireEvent.click(within(props()).getByRole('button', { name: /Rotate/ }))
    expect(stored().components[0].rotation).toBe(90)
    fireEvent.click(within(props()).getByRole('button', { name: /Mirror/ }))
    expect(stored().components[0].mirror).toBe(true)
    fireEvent.click(within(props()).getByRole('button', { name: /Delete/ }))
    expect(stored().components.map((c) => c.id)).toEqual(['L1', 'L2'])
    expect(stored().wires).toEqual([])
    expect(within(props()).getByText('Pick a part to edit it.')).toBeInTheDocument()
  })

  it('a part whose type the library does not have shows the help', async () => {
    await open({}, { ...DOC, components: [comp('Q1', 'warp_drive', 0, 0)], wires: [] })
    select(['Q1'])
    expect(within(props()).getByText('Pick a part to edit it.')).toBeInTheDocument()
  })
})

describe('properties of several parts and of a wire', () => {
  it('several parts: rotate, mirror, duplicate (selecting the copies) and delete together', async () => {
    await open()
    select(['R1', 'L1'])
    expect(within(props()).getByRole('heading', { name: '2 components' })).toBeInTheDocument()
    fireEvent.click(within(props()).getByRole('button', { name: /Rotate/ }))
    fireEvent.click(within(props()).getByRole('button', { name: /Mirror/ }))
    expect(stored().components.slice(0, 2).map((c) => [c.rotation, c.mirror])).toEqual([
      [90, true],
      [90, true],
    ])
    fireEvent.click(within(props()).getByRole('button', { name: 'Duplicate' }))
    expect(sheet.selection.components).toEqual(['R2', 'L3'])
    expect(stored().wires).toHaveLength(2) // the wire between them is copied too
    fireEvent.click(within(props()).getByRole('button', { name: /Delete/ }))
    expect(stored().components.map((c) => c.id)).toEqual(['R1', 'L1', 'L2'])
  })

  it('a wire shows its ends, flips its bend and can be deleted', async () => {
    await open()
    select([], ['w1'])
    expect(within(props()).getByRole('heading', { name: 'Wire w1' })).toBeInTheDocument()
    expect(within(props()).getByText('R1.2 → L1.1')).toBeInTheDocument()
    fireEvent.click(within(props()).getByRole('button', { name: 'Flip bend' }))
    expect(stored().wires[0].route).toBe('vh')
    fireEvent.click(within(props()).getByRole('button', { name: 'Flip bend' }))
    expect(stored().wires[0].route).toBe('hv')
    fireEvent.click(within(props()).getByRole('button', { name: /Delete/ }))
    expect(stored().wires).toEqual([])
  })

  it('a wire selected together with a part is not "a wire"', async () => {
    await open()
    select(['R1'], ['w1'])
    expect(sheet.selectedWire).toBeNull()
    expect(within(props()).getByRole('heading', { name: 'Resistor' })).toBeInTheDocument()
  })
})

describe('placing a node', () => {
  it('a node dropped on a wire splits it in two', async () => {
    const withNode = { ...CATALOG, components: [...CATALOG.components, { type: 'node', label: 'Node', category: 'Lumped', prefix: 'N', terminals: ['n'], description: 'Junction', params: [] }] }
    await open({ api: fakeApi({ catalog: vi.fn().mockResolvedValue(withNode) }) })
    fireEvent.click(screen.getByRole('button', { name: 'Node' }))
    act(() => sheet.place(100, 0, { rotation: 0, mirror: false })) // on w1, which runs from (40, 0) to (160, 0)
    expect(stored().wires).toHaveLength(2)
    expect(stored().wires.every((w) => w.a.component === 'N1' || w.b.component === 'N1')).toBe(true)
  })
})

describe('keyboard undo / redo', () => {
  it('Ctrl+Z undoes and Ctrl+Y or Ctrl+Shift+Z redoes, outside text fields', async () => {
    await open()
    select(['R1'])
    fireEvent.click(within(props()).getByRole('button', { name: /Rotate/ }))
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(stored().components[0].rotation).toBe(0)
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(stored().components[0].rotation).toBe(90)
    fireEvent.keyDown(window, { key: 'Z', metaKey: true })
    expect(stored().components[0].rotation).toBe(0)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
    expect(stored().components[0].rotation).toBe(90)
  })

  it('is left to the field while typing, and needs Ctrl', async () => {
    await open()
    select(['R1'])
    fireEvent.click(within(props()).getByRole('button', { name: /Rotate/ }))
    fireEvent.keyDown(within(props()).getByLabelText('Resistance'), { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'z' })
    expect(stored().components[0].rotation).toBe(90)
  })

  it('a page that is not in front does not react', async () => {
    await open({ active: false })
    select(['R1'])
    fireEvent.click(within(props()).getByRole('button', { name: /Rotate/ }))
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(stored().components[0].rotation).toBe(90)
  })
})

describe('connected browser tabs', () => {
  it('shows the version another tab stored, with a fresh history', async () => {
    await open()
    select(['R1'])
    fireEvent.click(within(props()).getByRole('button', { name: /Rotate/ }))
    const theirs = { ...DOC, name: 'from the other tab' }
    localStorage.setItem(STORAGE, JSON.stringify(theirs))
    act(() => window.dispatchEvent(new CustomEvent('qudes:storage', { detail: { key: STORAGE, value: JSON.stringify(theirs) } })))
    expect(screen.getByLabelText('Schematic name')).toHaveValue('from the other tab')
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  it('ignores another engine\'s key', async () => {
    await open()
    act(() => window.dispatchEvent(new CustomEvent('qudes:storage', { detail: { key: 'qudes.schematic.jc.doc.v1', value: '{}' } })))
    expect(screen.getByLabelText('Schematic name')).toHaveValue('rl')
  })
})

describe('New and Open over unsaved changes', () => {
  it('New asks first; No keeps the sheet. Once saved, coming back to the page asks nothing', async () => {
    window.confirm.mockReturnValueOnce(false)
    const first = await open()
    fireEvent.click(screen.getByRole('button', { name: /New/ }))
    expect(window.confirm).toHaveBeenLastCalledWith(expect.stringMatching(/^Start a new schematic\?/))
    expect(stored().components.length).toBeGreaterThan(0) // said no: the sheet stays
    await act(async () => {
      await sheet.saveDoc()
    })
    first.unmount()
    window.confirm.mockClear()
    await open({}, stored())
    fireEvent.click(screen.getByRole('button', { name: /New/ }))
    expect(window.confirm).not.toHaveBeenCalled() // saved before leaving: nothing to lose
    expect(stored()).toEqual(emptyDoc())
  })
})
