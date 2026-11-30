import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import GdsFab from './GdsFab.jsx'

// The GDS 4 Fab page (pages/GdsFab.jsx) edits a GDS / OASIS layout held by the backend (KLayout database): every edit
// is ONE call, api.gdsfab.op(docId, op, args), whose answer is the described document; the page then reloads the view
// of the cell being edited (api.gdsfab.view) and keeps that cell if it still exists (else the first top cell, refitted).
// Edits that only move / rotate / mirror keep the selection; others clear it. A status line shows the cursor position,
// a "Large layout" warning for a truncated view, and a note saying what the last edit did ("Deleted layer ...",
// "Result: 3 polygons on 7/0", "Saved ..."). Ctrl+Z undoes, Ctrl+Y or Ctrl+Shift+Z redoes (not inside text fields).
// The foundry layer library (from the DRC rule sets that carry a `library`) adds a layer with its name, color,
// description and purpose in two edits: layer_add then layer_meta.
// GdsFab.test.jsx covers the main flows; this file covers the notes, fitting / zooming, the status line, the keyboard,
// the library, the corner cut-out and the error paths. The canvas is replaced by a stub that exposes its props.

vi.mock('../components/GdsCanvas.jsx', () => ({
  default: (p) => (
    <div data-testid="gds-canvas-mock">
      <button type="button" onClick={() => p.onSelect([{ layer: '1/0', i: 0 }])}>select-shape</button>
      <button type="button" onClick={() => p.onCursor([12.345, -6.5])}>hover</button>
      <button type="button" onClick={() => p.onDraw('path', [[0, 0], [5, 5]])}>draw-path-nowidth</button>
      <button type="button" onClick={() => p.onDraw('text', [[1, 1]])}>draw-text</button>
      <button type="button" onClick={() => p.onPlace([3, 4])}>place</button>
      <button type="button" onClick={() => p.onMove(1, 0, true)}>drag-copy</button>
      <button type="button" onClick={() => p.onDelete()}>key-delete</button>
      <span data-testid="canvas-fit">{JSON.stringify(p.fit)}</span>
      <span data-testid="canvas-grid">{String(p.grid)}</span>
      <span data-testid="canvas-path-width">{String(p.pathWidth)}</span>
      <span data-testid="canvas-selection">{JSON.stringify(p.selection)}</span>
    </div>
  ),
}))

const layer = (key, over = {}) => ({
  key, layer: Number(key.split('/')[0]), datatype: Number(key.split('/')[1]), shapes: 2, name: '', color: '#e6194b',
  description: '', purpose: '', material: '', thickness: null, extra: {}, ...over,
})
const DOC = {
  id: 'd1', path: 'D:\\chips\\chip.gds', name: 'chip.gds', dbu: 0.001, dirty: true, can_undo: true, can_redo: true,
  top_cells: ['TOP'],
  cells: [
    { name: 'TOP', top: true, shapes: 3, children: [{ name: 'PAD', count: 2 }] },
    { name: 'PAD', top: false, shapes: 1, children: [] },
  ],
  layers: [layer('1/0', { name: 'Metal' }), layer('2/0')],
}
const VIEW = {
  cell: 'TOP', bbox: [0, 0, 10, 10], truncated: false, context: {}, instances: [],
  shapes: { '1/0': [{ i: 0, k: 'box', hull: [[1, 2], [5, 2], [5, 4], [1, 4]] }] },
}
const LIBRARY = {
  title: 'Example foundry layers',
  purposes: [{ name: 'Drawing', datatype: 0, used_with: 'all' }, { name: 'Fill', datatype: 4, used_with: 'base_metal' }],
  tiers: [{ name: 'Top Tier', layers: [{ name: 'M1', description: 'First base metal', gds: 7, datatype: 0, color: '#ffcc00', group: 'base_metal', notes: [] }] }],
  chip_corner: { width_um: 300, height_um: 150, corner: 'lower-right', reference: ['2/0'], base_metal: ['1/0'], note: 'corner rule' },
}

let m
beforeEach(() => {
  m = {
    pickOpen: vi.spyOn(api.gdsfab, 'pickOpen').mockResolvedValue({ path: 'D:\\chips\\chip.gds' }),
    pickSave: vi.spyOn(api.gdsfab, 'pickSave').mockResolvedValue({ path: null }),
    open: vi.spyOn(api.gdsfab, 'open').mockResolvedValue(DOC),
    view: vi.spyOn(api.gdsfab, 'view').mockResolvedValue(VIEW),
    close: vi.spyOn(api.gdsfab, 'close').mockResolvedValue({ ok: true }),
    save: vi.spyOn(api.gdsfab, 'save').mockResolvedValue({ ...DOC, dirty: false, saved: 'D:\\chips\\chip.gds' }),
    undo: vi.spyOn(api.gdsfab, 'undo').mockResolvedValue({ ...DOC, changed: false }),
    redo: vi.spyOn(api.gdsfab, 'redo').mockResolvedValue({ ...DOC, changed: true }),
    op: vi.spyOn(api.gdsfab, 'op').mockResolvedValue({ ...DOC, result: null }),
    rulesets: vi.spyOn(api.drc, 'rulesets').mockResolvedValue([]),
    fixList: vi.spyOn(api.drc, 'fixList').mockResolvedValue({ latest: null, start: null, runs: [], counts: { total: 0, open: 0, fixed: 0, new: 0 }, items: [] }),
    record: vi.spyOn(api.drc, 'record').mockResolvedValue(null),
  }
})
afterEach(() => vi.restoreAllMocks())

async function opened() {
  render(<MemoryRouter><GdsFab /></MemoryRouter>)
  fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0])
  await screen.findByTestId('gds-file')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
}
const lastOp = () => m.op.mock.calls.at(-1)
const status = () => screen.getByTestId('gds-cell').closest('footer')
const fit = () => JSON.parse(screen.getByTestId('canvas-fit').textContent)

describe('header and status line', () => {
  it('shows the file name with * for unsaved changes and the database unit in nm', async () => {
    await opened()
    expect(screen.getByTestId('gds-file')).toHaveTextContent('chip.gds * - database unit 1 nm')
  })

  it('shows the cursor position in um, rounded for reading', async () => {
    await opened()
    fireEvent.click(screen.getByText('hover'))
    expect(status()).toHaveTextContent('x 12.35 y -6.5 um')
  })

  it('warns when the view of a large layout was cut short', async () => {
    m.view.mockResolvedValue({ ...VIEW, truncated: true })
    await opened()
    expect(status()).toHaveTextContent('Large layout: only the first shapes are drawn')
  })

  it('passes the snap grid (blank = no snapping) and the path width to the canvas', async () => {
    await opened()
    expect(screen.getByTestId('canvas-grid')).toHaveTextContent('0.5')
    fireEvent.change(screen.getByLabelText('Snap grid (um)'), { target: { value: '' } })
    expect(screen.getByTestId('canvas-grid')).toHaveTextContent(/^0$/)
    fireEvent.click(screen.getByRole('button', { name: /Path/ }))
    fireEvent.change(screen.getByLabelText('Path width (um)'), { target: { value: 'x' } })
    expect(screen.getByTestId('canvas-path-width')).toHaveTextContent(/^1$/)
  })

  it('says which layer a drawing tool draws on', async () => {
    m.open.mockResolvedValue({ ...DOC, layers: [] })
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /Rectangle/ }))
    expect(screen.getByText(/Drawing on layer/)).toHaveTextContent('Drawing on layer (none - pick one)')
    fireEvent.click(screen.getByRole('button', { name: /^Select$/ }))
    expect(screen.queryByText(/Drawing on layer/)).toBeNull()
  })
})

describe('fitting and zooming', () => {
  it('a newly opened layout is fitted to its bounding box; Fit fits it again with a new id', async () => {
    await opened()
    const first = fit()
    expect(first.box).toEqual([0, 0, 10, 10])
    fireEvent.click(screen.getByRole('button', { name: /Fit/ }))
    expect(fit().box).toEqual([0, 0, 10, 10])
    expect(fit().id).toBeGreaterThan(first.id)
  })

  it('an empty cell (no bounding box) is fitted to a 100 um square around the origin', async () => {
    m.view.mockResolvedValue({ ...VIEW, bbox: null, shapes: {} })
    await opened()
    expect(fit().box).toEqual([-50, -50, 50, 50])
  })

  it('Zoom to fits the selection', async () => {
    await opened()
    fireEvent.click(screen.getByText('select-shape'))
    fireEvent.click(screen.getByRole('button', { name: /Zoom to/ }))
    expect(fit().box).toEqual([1, 2, 5, 4])
  })
})

describe('notes after an edit', () => {
  it('deleting a layer says how many shapes went with it', async () => {
    m.op.mockResolvedValue({ ...DOC, result: 5 })
    await opened()
    fireEvent.click(within(screen.getByTestId('layer-1/0')).getByText('1/0'))
    fireEvent.click(screen.getByRole('button', { name: /Delete layer/ }))
    fireEvent.click(screen.getByRole('button', { name: /Delete 2 shapes/ }))
    expect(await within(status()).findByText('Deleted layer 1/0 (5 shapes)')).toBeInTheDocument()
  })

  it('saving the metadata says so', async () => {
    await opened()
    fireEvent.click(within(screen.getByTestId('layer-1/0')).getByText('1/0'))
    fireEvent.click(screen.getByRole('button', { name: 'Save metadata' }))
    expect(await within(status()).findByText('Saved the metadata of layer 1/0')).toBeInTheDocument()
  })

  it('a boolean reports the polygons it made, singular and plural', async () => {
    m.op.mockResolvedValue({ ...DOC, result: 1 })
    await opened()
    const panel = screen.getByRole('region', { name: 'Boolean operations' })
    fireEvent.change(within(panel).getByPlaceholderText('e.g. 7/0'), { target: { value: '7/0' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Run' }))
    expect(await within(status()).findByText('Result: 1 polygon on 7/0')).toBeInTheDocument()
    m.op.mockResolvedValue({ ...DOC, result: 3 })
    fireEvent.click(within(panel).getByRole('button', { name: 'Run' }))
    expect(await within(status()).findByText('Result: 3 polygons on 7/0')).toBeInTheDocument()
  })

  it('Save writes in place and notes where; the * goes away', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await within(status()).findByText('Saved D:\\chips\\chip.gds')).toBeInTheDocument()
    expect(screen.getByTestId('gds-file')).not.toHaveTextContent('*')
  })

  it('canceling Save as writes nothing', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /Save as/ }))
    await waitFor(() => expect(m.pickSave).toHaveBeenCalledWith('D:\\chips', 'chip.gds'))
    expect(m.save).not.toHaveBeenCalled()
  })
})

describe('the edit loop', () => {
  it('a drag with Ctrl is a copy: the new shapes are not selected', async () => {
    await opened()
    fireEvent.click(screen.getByText('select-shape'))
    fireEvent.click(screen.getByText('drag-copy'))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'transform', { cell_name: 'TOP', items: [{ layer: '1/0', i: 0 }], dx: 1, dy: 0, copy: true }]))
    await waitFor(() => expect(screen.getByTestId('canvas-selection')).toHaveTextContent('[]'))
  })

  it('a plain move keeps the selection', async () => {
    await opened()
    fireEvent.click(screen.getByText('select-shape'))
    const panel = screen.getByRole('region', { name: 'Selection' })
    fireEvent.change(within(panel).getByLabelText('dx (um)'), { target: { value: '3' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ dx: 3, dy: 0 }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(screen.getByTestId('canvas-selection')).toHaveTextContent('[{"layer":"1/0","i":0}]')
  })

  it('Delete on the canvas deletes the selection', async () => {
    await opened()
    fireEvent.click(screen.getByText('select-shape'))
    fireEvent.click(screen.getByText('key-delete'))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'delete', { cell_name: 'TOP', items: [{ layer: '1/0', i: 0 }] }]))
  })

  it('a path drawn without its own width takes the page\'s width; a text size that is not a number becomes 1', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /Path/ }))
    fireEvent.change(screen.getByLabelText('Path width (um)'), { target: { value: '2.5' } })
    fireEvent.click(screen.getByText('draw-path-nowidth'))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ kind: 'path', width: 2.5, layer_key: '1/0' }))
    fireEvent.click(screen.getByRole('button', { name: /Text/ }))
    fireEvent.change(screen.getByLabelText('Label size (um)'), { target: { value: '' } })
    fireEvent.click(screen.getByText('draw-text'))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ kind: 'text', text: 'Label', size: 1 }))
  })

  it('the instance tool starts on another cell than the edited one and sends rotation and mirror', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /Instance/ }))
    const pick = screen.getByLabelText('Cell to place')
    expect(pick).toHaveValue('PAD')
    expect([...pick.querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'PAD']) // never the cell itself
    fireEvent.change(screen.getByLabelText('Rotation'), { target: { value: '270' } })
    fireEvent.click(screen.getByLabelText('Mirror'))
    fireEvent.click(screen.getByText('place'))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'instance_add', { cell_name: 'TOP', child: 'PAD', x: 3, y: 4, rot: 270, mirror: true }]))
  })

  it('when the edited cell is gone after an edit the first top cell is shown and fitted', async () => {
    await opened()
    fireEvent.click(screen.getByRole('tab', { name: 'Cells' }))
    fireEvent.click(within(screen.getByTestId('cell-tree')).getByText('PAD'))
    await waitFor(() => expect(screen.getByTestId('gds-cell')).toHaveTextContent('Cell PAD'))
    m.op.mockResolvedValue({ ...DOC, cells: [DOC.cells[0]], result: null })
    const before = fit().id
    fireEvent.click(screen.getByRole('button', { name: /Delete cell/ }))
    fireEvent.click(screen.getByRole('button', { name: /Delete PAD and its placements/ }))
    await waitFor(() => expect(screen.getByTestId('gds-cell')).toHaveTextContent('Cell TOP'))
    expect(m.view).toHaveBeenLastCalledWith('d1', 'TOP')
    expect(fit().id).toBeGreaterThan(before)
  })

  it('a renamed cell stays open under its new name; a renumbered layer stays active under its new key', async () => {
    m.op.mockImplementation(async (id, op) => {
      if (op === 'cell_rename') return { ...DOC, top_cells: ['CHIP'], cells: [{ ...DOC.cells[0], name: 'CHIP' }, DOC.cells[1]], result: 'CHIP' }
      if (op === 'layer_renumber') return { ...DOC, layers: [DOC.layers[0], layer('9/0')], result: '9/0' }
      return { ...DOC, result: null }
    })
    await opened()
    fireEvent.click(within(screen.getByTestId('layer-2/0')).getByText('2/0'))
    fireEvent.change(screen.getByLabelText('Layer number'), { target: { value: '9' } })
    fireEvent.click(screen.getByRole('button', { name: 'Renumber' }))
    await waitFor(() => expect(screen.getByTestId('layer-9/0')).toHaveClass('active'))
    fireEvent.click(screen.getByRole('tab', { name: 'Cells' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('New name for the cell'), { target: { value: 'CHIP' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Rename' }).at(-1))
    await waitFor(() => expect(screen.getByTestId('gds-cell')).toHaveTextContent('Cell CHIP'))
  })

  it('a failing edit shows the backend message without its status code', async () => {
    m.op.mockRejectedValue(new Error('409 Layer 7/0 already exists'))
    await opened()
    fireEvent.change(screen.getByLabelText('New layer number'), { target: { value: '7' } })
    fireEvent.click(screen.getByRole('button', { name: /Add$/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Layer 7\/0 already exists/)
  })

  it('a cell that cannot be loaded shows the error', async () => {
    await opened()
    m.view.mockRejectedValue(new Error('404 No cell PAD'))
    fireEvent.click(screen.getByRole('tab', { name: 'Cells' }))
    fireEvent.click(within(screen.getByTestId('cell-tree')).getByText('PAD'))
    expect(await screen.findByRole('alert')).toHaveTextContent('No cell PAD')
  })

  it('Open starts the file dialog in the folder of the open file', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /^Open$/ }))
    await waitFor(() => expect(m.pickOpen).toHaveBeenLastCalledWith('D:\\chips'))
  })
})

describe('undo / redo keys', () => {
  it('an undo that changed nothing does not reload the view', async () => {
    await opened()
    const views = m.view.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(m.undo).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(m.view).toHaveBeenCalledTimes(views)
  })

  it('Ctrl+Y and Ctrl+Shift+Z redo; the Redo button does too', async () => {
    await opened()
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    await waitFor(() => expect(m.redo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled())
    fireEvent.keyDown(window, { key: 'Z', ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(m.redo).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(m.redo).toHaveBeenCalledTimes(3))
    expect(m.undo).not.toHaveBeenCalled()
  })

  it('the keys do nothing inside a text field or before a layout is open', async () => {
    render(<MemoryRouter><GdsFab /></MemoryRouter>)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(m.undo).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0])
    await screen.findByTestId('gds-file')
    fireEvent.keyDown(screen.getByLabelText('New layer name'), { key: 'z', ctrlKey: true })
    expect(m.undo).not.toHaveBeenCalled()
  })
})

describe('foundry layer library and corner cut-out', () => {
  beforeEach(() => {
    m.rulesets.mockResolvedValue([{ id: 'acme', label: 'Example foundry', library: LIBRARY }, { id: 'plain', label: 'Plain rules' }])
  })

  it('adding a library layer creates it, then writes its metadata (purpose in lower case) and makes it active', async () => {
    m.op.mockImplementation(async (id, op, args) => (op === 'layer_add'
      ? { ...DOC, result: '7/4' }
      : { ...DOC, layers: [...DOC.layers, layer('7/4', { name: 'M1' })], result: args.key }))
    await opened()
    await screen.findByTestId('layer-library')
    fireEvent.change(screen.getByLabelText('Purpose of M1'), { target: { value: '4' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add layer M1' }))
    await waitFor(() => expect(m.op).toHaveBeenCalledTimes(2))
    expect(m.op.mock.calls[0]).toEqual(['d1', 'layer_add', { layer: 7, datatype: 4, name: 'M1' }])
    expect(m.op.mock.calls[1]).toEqual(['d1', 'layer_meta', { key: '7/4', name: 'M1', color: '#ffcc00', description: 'First base metal', purpose: 'fill' }])
    expect(await within(status()).findByText('Added layer M1 (7/4)')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('layer-7/4')).toHaveClass('active'))
  })

  it('when creating the layer fails its metadata is not written', async () => {
    m.op.mockRejectedValue(new Error('400 no'))
    await opened()
    fireEvent.click(await screen.findByRole('button', { name: 'Add layer M1' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('no')
    expect(m.op).toHaveBeenCalledTimes(1)
  })

  it('the corner cut-out runs on the edited cell and reports how many layers it cut, or that there was nothing', async () => {
    m.op.mockResolvedValue({ ...DOC, result: 1 })
    await opened()
    const panel = await screen.findByRole('region', { name: 'Chip corner cut-out' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Cut out corner' }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'corner_cutout', { cell_name: 'TOP', reference: '2/0', layers: ['1/0'], width: 300, height: 150, corner: 'lower-right' }]))
    expect(await within(status()).findByText('Cut the 300 x 150 um corner out of 1 layer')).toBeInTheDocument()
    m.op.mockResolvedValue({ ...DOC, result: 0 })
    fireEvent.click(within(panel).getByRole('button', { name: 'Cut out corner' }))
    expect(await within(status()).findByText('Nothing to cut: no metal in that corner')).toBeInTheDocument()
  })

  it('a rule set without a library offers neither the library nor the cut-out', async () => {
    m.rulesets.mockResolvedValue([{ id: 'plain', label: 'Plain rules' }])
    await opened()
    await waitFor(() => expect(m.rulesets).toHaveBeenCalled())
    expect(screen.queryByTestId('layer-library')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Chip corner cut-out' })).toBeNull()
  })
})

// jsdom does no layout, so the rule itself is checked: the parts of a side column must not shrink, so the
// Layers | Cells tabs (overflow hidden) stay clickable in a short window.
describe('GDS 4 Fab side column layout', () => {
  it('scrolls the column instead of shrinking its parts', async () => {
    const fs = await import('node:fs')
    const css = fs.readFileSync(`${import.meta.dirname}/GdsFab.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\.gf-side\s*\{[^}]*overflow-y:\s*auto/)
    expect(css).toMatch(/\.gf-side\s*>\s*\*\s*\{\s*flex-shrink:\s*0/)
  })
})
