import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import GdsFab from './GdsFab.jsx'

// GDS 4 Fab page with the backend mocked: start screen, new / open / save, layers (add, delete, visibility,
// metadata), cells (tree, add, rename, delete, open), booleans, selection actions, undo and error display.

vi.mock('../components/GdsCanvas.jsx', () => ({
  default: (p) => (
    <div data-testid="gds-canvas-mock">
      <button type="button" onClick={() => p.onSelect([{ layer: '1/0', i: 0 }, { inst: 0 }])}>select-all</button>
      <button type="button" onClick={() => p.onDraw('box', [[0, 0], [5, 5]])}>draw-box</button>
      <button type="button" onClick={() => p.onDraw('path', [[0, 0], [5, 5]], 2)}>draw-path</button>
      <button type="button" onClick={() => p.onDraw('text', [[1, 1]])}>draw-text</button>
      <button type="button" onClick={() => p.onPlace([3, 4])}>place</button>
      <button type="button" onClick={() => p.onMove(2, 3, false)}>drag-move</button>
      <span data-testid="tool">{p.tool}</span>
      <span data-testid="canvas-shapes">{Object.keys(p.view?.shapes || {}).join(',')}</span>
      <span data-testid="canvas-markers">{(p.markers || []).length}</span>
      <span data-testid="canvas-focus">{p.focusMarker ? p.focusMarker.message : ''}</span>
      <span data-testid="canvas-fit">{JSON.stringify(p.fit?.box)}</span>
      <span data-testid="canvas-dashed">{[...(p.dashed || [])].join(',')}</span>
      <span data-testid="canvas-handles">{(p.overlay?.handles || []).length}</span>
      <span data-testid="canvas-overlay-metal">{(p.overlay?.shapes?.metal || []).length}</span>
      <button type="button" onClick={() => p.onOverlay({ type: 'drag', key: 'pad:island', at: [1, 2] })}>overlay-drag</button>
      <button type="button" onClick={() => p.onOverlay({ type: 'click', key: 'pt:lead:1', at: [10, 0] })}>overlay-pick-wire</button>
      <button type="button" onClick={() => p.onOverlay({ type: 'wire', points: [[0, 5], [6, 5]] })}>overlay-wire</button>
      <button type="button" onClick={() => p.onOverlay({ type: 'click', at: [3, 5.2] })}>overlay-click</button>
    </div>
  ),
}))

const layer = (key, over = {}) => ({
  key, layer: Number(key.split('/')[0]), datatype: Number(key.split('/')[1]), shapes: 2, name: '', color: '#e6194b',
  description: '', purpose: '', material: '', thickness: null, extra: {}, ...over,
})
const DOC = {
  id: 'd1', path: 'D:\\chips\\chip.gds', name: 'chip.gds', dbu: 0.001, dirty: false, can_undo: true, can_redo: false,
  top_cells: ['TOP'],
  cells: [
    { name: 'TOP', top: true, shapes: 3, bbox: [0, 0, 10, 10], children: [{ name: 'PAD', count: 2 }] },
    { name: 'PAD', top: false, shapes: 1, bbox: [0, 0, 2, 2], children: [] },
  ],
  layers: [layer('1/0', { name: 'Metal', thickness: 0.2, extra: { etch: 'dry' } }), layer('2/0')],
}
const VIEW = { cell: 'TOP', bbox: [0, 0, 10, 10], shapes: { '1/0': [] }, context: {}, instances: [], truncated: false }

const CLEAN = { markers: [], rules: [{ id: 'MET.W.1', name: 'Metal width', severity: 'error', count: 0, skipped: null }], counts: { error: 0, warning: 0 }, truncated: false, elapsed_s: 0.01, layers: ['1/0'] }

let m
beforeEach(() => {
  m = {
    pickOpen: vi.spyOn(api.gdsfab, 'pickOpen').mockResolvedValue({ path: 'D:\\chips\\chip.gds' }),
    pickSave: vi.spyOn(api.gdsfab, 'pickSave').mockResolvedValue({ path: 'D:\\out\\copy.gds' }),
    create: vi.spyOn(api.gdsfab, 'create').mockResolvedValue({ ...DOC, path: null, name: 'untitled.gds' }),
    open: vi.spyOn(api.gdsfab, 'open').mockResolvedValue(DOC),
    view: vi.spyOn(api.gdsfab, 'view').mockResolvedValue(VIEW),
    close: vi.spyOn(api.gdsfab, 'close').mockResolvedValue({ ok: true }),
    save: vi.spyOn(api.gdsfab, 'save').mockResolvedValue({ ...DOC, saved: 'D:\\chips\\chip.gds' }),
    undo: vi.spyOn(api.gdsfab, 'undo').mockResolvedValue({ ...DOC, changed: true }),
    redo: vi.spyOn(api.gdsfab, 'redo').mockResolvedValue({ ...DOC, changed: true }),
    op: vi.spyOn(api.gdsfab, 'op').mockResolvedValue({ ...DOC, result: null }),
    drcCheck: vi.spyOn(api.drc, 'checkDoc').mockResolvedValue(CLEAN),
    fixList: vi.spyOn(api.drc, 'fixList').mockResolvedValue({ latest: null, start: null, runs: [], counts: { total: 0, open: 0, fixed: 0, new: 0 }, items: [] }),
    record: vi.spyOn(api.drc, 'record').mockResolvedValue(null),
  }
})
afterEach(() => vi.restoreAllMocks())

const renderPage = () => render(<MemoryRouter><GdsFab /></MemoryRouter>)
async function opened() {
  renderPage()
  fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0])
  await screen.findByTestId('gds-file')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()) // the view is loaded, nothing is busy
}
const lastOp = () => m.op.mock.calls.at(-1)

describe('start and files', () => {
  it('starts with Open / New and no editor', () => {
    renderPage()
    expect(screen.getByTestId('gds-start')).toBeInTheDocument()
    expect(screen.queryByTestId('gds-canvas-mock')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('Open asks for a file, then shows its name, layers and cells and loads the top cell', async () => {
    await opened()
    expect(m.open).toHaveBeenCalledWith('D:\\chips\\chip.gds')
    expect(m.view).toHaveBeenCalledWith('d1', 'TOP')
    expect(screen.getByTestId('gds-file')).toHaveTextContent('chip.gds')
    expect(screen.getByTestId('gds-cell')).toHaveTextContent('Cell TOP')
    expect(within(screen.getByTestId('layer-1/0')).getByText('Metal')).toBeInTheDocument()
  })

  it('canceling the file dialog changes nothing', async () => {
    m.pickOpen.mockResolvedValue({ path: null })
    renderPage()
    fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0])
    await waitFor(() => expect(m.pickOpen).toHaveBeenCalled())
    expect(m.open).not.toHaveBeenCalled()
    expect(screen.getByTestId('gds-start')).toBeInTheDocument()
  })

  it('New starts an empty layout, and opening another closes the first on the backend', async () => {
    renderPage()
    fireEvent.click(screen.getAllByRole('button', { name: /New/ })[0])
    await screen.findByTestId('gds-file')
    expect(screen.getByTestId('gds-file')).toHaveTextContent('untitled.gds')
    fireEvent.click(screen.getByRole('button', { name: /^Open$/ }))
    await waitFor(() => expect(m.close).toHaveBeenCalledWith('d1'))
  })

  it('Save writes in place when the file has a path, Save as asks where first', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.save).toHaveBeenCalledWith('d1'))
    fireEvent.click(screen.getByRole('button', { name: /Save as/ }))
    await waitFor(() => expect(m.save).toHaveBeenLastCalledWith('d1', 'D:\\out\\copy.gds'))
    expect(m.pickSave).toHaveBeenCalledWith('D:\\chips', 'chip.gds')
  })

  it('says when Save left an unchanged file alone, and where the replaced version is kept', async () => {
    await opened()
    m.save.mockResolvedValueOnce({ ...DOC, saved: 'D:\\chips\\chip.gds', unchanged: true, backup: null })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Nothing changed since D:\\chips\\chip\.gds was opened or saved/)).toBeInTheDocument()
    m.save.mockResolvedValueOnce({ ...DOC, saved: 'D:\\chips\\chip.gds', unchanged: false, backup: 'D:\\chips\\chip.gds.bak' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/kept as D:\\chips\\chip\.gds\.bak/)).toBeInTheDocument()
  })

  it('a file without a path goes through Save as even for Save', async () => {
    m.open.mockResolvedValue({ ...DOC, path: null, name: 'untitled.gds' })
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.pickSave).toHaveBeenCalled())
  })

  it('shows the backend error and lets it be dismissed', async () => {
    m.open.mockRejectedValue(new Error('400 bad.gds could not be read as GDS/OASIS'))
    renderPage()
    fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0])
    expect(await screen.findByRole('alert')).toHaveTextContent('bad.gds could not be read as GDS/OASIS')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('undo and redo call the backend and redraw; Ctrl+Z works outside text fields', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(m.undo).toHaveBeenCalledWith('d1'))
    expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled() // can_redo is false in the mocked answer
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    await waitFor(() => expect(m.undo).toHaveBeenCalledTimes(2))
  })
})

describe('layers', () => {
  it('lists layers with L/D, name and shape count; the eye toggles visibility', async () => {
    await opened()
    const row = screen.getByTestId('layer-2/0')
    fireEvent.click(within(row).getByRole('button', { name: 'Hide layer 2/0' }))
    expect(within(row).getByRole('button', { name: 'Show layer 2/0' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'None' }))
    expect(within(screen.getByTestId('layer-1/0')).getByRole('button', { name: 'Show layer 1/0' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(within(screen.getByTestId('layer-1/0')).getByRole('button', { name: 'Hide layer 1/0' })).toBeInTheDocument()
  })

  it('adds a layer with its number, datatype and name and makes it the active one', async () => {
    await opened()
    fireEvent.change(screen.getByLabelText('New layer number'), { target: { value: '7' } })
    fireEvent.change(screen.getByLabelText('New layer datatype'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('New layer name'), { target: { value: 'JJ' } })
    fireEvent.click(screen.getByRole('button', { name: /Add$/ }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'layer_add', { layer: 7, datatype: 1, name: 'JJ' }]))
  })

  it('shows the metadata of the active layer, saves edits including free key/value pairs', async () => {
    await opened()
    fireEvent.click(within(screen.getByTestId('layer-1/0')).getByText('1/0'))
    const meta = screen.getByTestId('layer-meta')
    expect(within(meta).getByDisplayValue('Metal')).toBeInTheDocument()
    expect(within(meta).getByDisplayValue('0.2')).toBeInTheDocument()
    expect(within(meta).getByDisplayValue('etch')).toBeInTheDocument()
    fireEvent.change(within(meta).getByDisplayValue('Metal'), { target: { value: 'Base metal' } })
    fireEvent.change(within(meta).getByLabelText('Property 1 value'), { target: { value: 'wet' } })
    fireEvent.click(within(meta).getByRole('button', { name: '+ property' }))
    fireEvent.change(within(meta).getByLabelText('Property 2 key'), { target: { value: 'run' } })
    fireEvent.change(within(meta).getByLabelText('Property 2 value'), { target: { value: '42' } })
    fireEvent.click(within(meta).getByRole('button', { name: 'Save metadata' }))
    await waitFor(() => expect(lastOp()[1]).toBe('layer_meta'))
    expect(lastOp()[2]).toMatchObject({ key: '1/0', name: 'Base metal', thickness: 0.2, extra: { etch: 'wet', run: '42' } })
  })

  it('deleting a layer asks first and says how many shapes go with it', async () => {
    await opened()
    fireEvent.click(within(screen.getByTestId('layer-1/0')).getByText('1/0'))
    fireEvent.click(screen.getByRole('button', { name: /Delete layer/ }))
    expect(m.op).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2 shapes?' }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'layer_delete', { key: '1/0' }]))
  })

  it('renumbers a layer', async () => {
    await opened()
    fireEvent.click(within(screen.getByTestId('layer-2/0')).getByText('2/0'))
    fireEvent.change(screen.getByLabelText('Layer number'), { target: { value: '9' } })
    fireEvent.click(screen.getByRole('button', { name: 'Renumber' }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'layer_renumber', { key: '2/0', layer: 9, datatype: 0 }]))
  })
})

describe('boolean operations', () => {
  it('runs A and B into a new layer on the cell being edited', async () => {
    await opened()
    const panel = screen.getByRole('region', { name: 'Boolean operations' })
    expect(within(panel).getByRole('button', { name: 'Run' })).toBeDisabled() // no result layer yet
    fireEvent.change(within(panel).getByPlaceholderText('e.g. 7/0'), { target: { value: '7/0' } })
    fireEvent.change(within(panel).getByLabelText('Operation'), { target: { value: 'xor' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'boolean', { cell_name: 'TOP', a: '1/0', b: '2/0', op: 'xor', target: '7/0', amount: 0, replace: true }]))
  })

  it('size takes an amount and no second layer; a malformed result layer is refused', async () => {
    await opened()
    const panel = screen.getByRole('region', { name: 'Boolean operations' })
    fireEvent.change(within(panel).getByLabelText('Operation'), { target: { value: 'size' } })
    expect(within(panel).queryByLabelText('Layer B')).toBeNull()
    fireEvent.change(within(panel).getByPlaceholderText('e.g. 7/0'), { target: { value: 'ten' } })
    expect(within(panel).getByRole('button', { name: 'Run' })).toBeDisabled()
    fireEvent.change(within(panel).getByPlaceholderText('e.g. 7/0'), { target: { value: '3/0' } })
    fireEvent.change(within(panel).getByLabelText(/Amount/), { target: { value: '-1.5' } })
    fireEvent.click(within(panel).getByLabelText(/Add to the result layer/))
    fireEvent.click(within(panel).getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ op: 'size', b: null, amount: -1.5, replace: false, target: '3/0' }))
  })
})

describe('cells', () => {
  const openCells = async () => {
    await opened()
    fireEvent.click(screen.getByRole('tab', { name: 'Cells' }))
  }

  it('shows the hierarchy with the instance counts and opens a cell on click', async () => {
    await openCells()
    const tree = screen.getByTestId('cell-tree')
    expect(within(tree).getByText('TOP')).toBeInTheDocument()
    expect(within(tree).getByText('PAD')).toBeInTheDocument()
    expect(within(tree).getByText('x2')).toBeInTheDocument()
    fireEvent.click(within(tree).getByText('PAD'))
    await waitFor(() => expect(m.view).toHaveBeenLastCalledWith('d1', 'PAD'))
    expect(screen.getByTestId('gds-cell')).toHaveTextContent('Cell PAD')
  })

  it('adds, renames and deletes a cell (deleting asks first)', async () => {
    await openCells()
    fireEvent.change(screen.getByLabelText('New cell name'), { target: { value: 'RES' } })
    fireEvent.click(screen.getByRole('button', { name: /Add cell/ }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'cell_add', { name: 'RES' }]))
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('New name for the cell'), { target: { value: 'CHIP' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Rename' }).at(-1))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'cell_rename', { name: 'TOP', new: 'CHIP' }]))
    fireEvent.click(screen.getByRole('button', { name: /Delete cell/ }))
    expect(lastOp()[1]).toBe('cell_rename')
    fireEvent.click(screen.getByRole('button', { name: /Delete TOP and its placements/ }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'cell_delete', { name: 'TOP' }]))
  })
})

describe('tools, drawing and selection', () => {
  it('switches tools and shows their options', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /Path/ }))
    expect(screen.getByTestId('tool')).toHaveTextContent('path')
    expect(screen.getByLabelText('Path width (um)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Text/ }))
    expect(screen.getByLabelText('Label text')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Instance/ }))
    expect(screen.getByLabelText('Cell to place')).toBeInTheDocument()
  })

  it('draws on the active layer (a path with its width, a text with its string and size)', async () => {
    await opened()
    fireEvent.click(within(screen.getByTestId('layer-2/0')).getByText('2/0'))
    fireEvent.click(screen.getByText('draw-box'))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'draw', { cell_name: 'TOP', layer_key: '2/0', kind: 'box', pts: [[0, 0], [5, 5]] }]))
    fireEvent.click(screen.getByText('draw-path'))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ kind: 'path', width: 2 }))
    fireEvent.click(screen.getByRole('button', { name: /Text/ }))
    fireEvent.change(screen.getByLabelText('Label text'), { target: { value: 'Q1' } })
    fireEvent.change(screen.getByLabelText('Label size (um)'), { target: { value: '8' } })
    fireEvent.click(screen.getByText('draw-text'))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ kind: 'text', text: 'Q1', size: 8 }))
  })

  it('places an instance of the chosen cell, but asks for a cell first', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /Instance/ }))
    fireEvent.change(screen.getByLabelText('Cell to place'), { target: { value: '' } })
    fireEvent.click(screen.getByText('place'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose the cell to place first')
    fireEvent.change(screen.getByLabelText('Cell to place'), { target: { value: 'PAD' } })
    fireEvent.change(screen.getByLabelText('Rotation'), { target: { value: '90' } })
    fireEvent.click(screen.getByText('place'))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'instance_add', { cell_name: 'TOP', child: 'PAD', x: 3, y: 4, rot: 90, mirror: false }]))
  })

  it('places a junction template where clicked once its settings are set, edits it by hand and adds it, then edits and deletes it again', async () => {
    const SPEC = {
      pads: [{ id: 'island', at: [0, 0], dir: 0, inset: 1, back: 3, side: 3, shift: 0, cutout: null, triangle: null }],
      wires: [{ id: 'lead', points: [[0, 0], [10, 0]], width: 1.5 }],
      junctions: [{ id: 'jj', name: 'jj', wire: 'lead', at: [5, 0], angle: 0, width: 0.3, finger_length: 1, taper_length: 0.5, gap: 0.2 }],
    }
    const SHAPES = { metal: [{ hull: [[0, -1], [10, -1], [10, 1], [0, 1]], holes: [] }], device: [], cut: [] }
    // the backend's templates: every setting empty (nothing is filled in)
    vi.spyOn(api.gdsfab, 'junctionTemplates').mockResolvedValue({
      single: { label: 'Single junction', settings: { metal_gap: null, junction_width: null, cutout: null, triangle_sides: null, triangle_base: null } },
      squid: { label: 'SQUID (two pads)', settings: { metal_gap: null, loop_width: null, cutout: null } },
    })
    m.op.mockImplementation(async (id, op) => ({
      ...DOC,
      result: op === 'junction_preview' ? { spec: SPEC, settings: { loop_width: 12.5 }, origin: [3, 4], angle: 90, template: 'squid', shapes: SHAPES }
        : op === 'circuit_shapes' ? SHAPES : op === 'circuit_add' ? { id: 'jjA', shapes: 4 } : null,
    }))
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /^Junction$/ }))
    const panel = screen.getByRole('region', { name: 'Junction' })
    await waitFor(() => expect(within(panel).getByLabelText('Junction template')).toHaveTextContent('two pads'))
    // the single template's settings: empty and listed; the gap is measured, so it is not asked for
    expect(within(panel).getByRole('status')).toHaveTextContent('Set these first: junction_width, cutout, triangle_sides.')
    fireEvent.change(within(panel).getByLabelText('Junction template'), { target: { value: 'squid' } })
    fireEvent.change(within(panel).getByLabelText('Junction direction'), { target: { value: '90' } })
    expect(within(panel).getByLabelText('loop width')).toHaveValue(null)
    expect(within(panel).getByLabelText('loop width')).toHaveAttribute('aria-invalid', 'true')
    // a click with settings still empty places nothing and says what to set
    const calls = m.op.mock.calls.length
    fireEvent.click(screen.getByText('place'))
    expect(await screen.findByRole('alert')).toHaveTextContent("Set the junction template's settings first (Junction panel): loop_width, cutout.")
    expect(m.op.mock.calls).toHaveLength(calls)
    fireEvent.change(within(panel).getByLabelText('loop width'), { target: { value: '14' } })
    fireEvent.change(within(panel).getByLabelText('cutout'), { target: { value: 'none' } })
    expect(within(panel).queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByText('place'))
    await waitFor(() => expect(lastOp()[1]).toBe('junction_preview'))
    expect(lastOp()[2]).toEqual({ cell_name: 'TOP', metal: '1/0', x: 3, y: 4, angle: 90, template: 'squid', settings: { loop_width: 14, cutout: 'none' } })
    // shown with its handles: one pad, two wire points, one junction
    expect(await screen.findByTestId('canvas-handles')).toHaveTextContent('4')
    expect(within(panel).getByRole('heading', { name: /New junction \(SQUID \(two pads/ })).toBeInTheDocument()
    // a template setting changed: shown again at the same place
    fireEvent.change(within(panel).getByLabelText('loop width'), { target: { value: '15' } })
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ x: 3, y: 4, angle: 90, template: 'squid', settings: { loop_width: 15 } }))
    // dragged by hand: drawn by hand from now on
    fireEvent.click(screen.getByText('overlay-drag'))
    await waitFor(() => expect(lastOp()[1]).toBe('circuit_shapes'))
    expect(lastOp()[2].spec.pads[0].at).toEqual([1, 2])
    expect(within(panel).getByRole('heading', { name: /drawn by hand/ })).toBeInTheDocument()
    // pick the wire, change its width; add a wire and a junction on it
    fireEvent.click(screen.getByText('overlay-pick-wire'))
    fireEvent.change(within(panel).getByLabelText('width'), { target: { value: '3' } })
    await waitFor(() => expect(lastOp()[2].spec.wires[0].width).toBe(3))
    // a new wire needs its width first (nothing is filled in)
    fireEvent.click(within(panel).getByRole('button', { name: 'Add wire' }))
    expect(within(panel).getByRole('status')).toHaveTextContent('Set these first: new wire width.')
    fireEvent.click(screen.getByText('overlay-wire'))
    expect(await screen.findByRole('alert')).toHaveTextContent("Set the new wire's width first")
    fireEvent.change(within(panel).getByLabelText('new wire width'), { target: { value: '1.5' } })
    fireEvent.click(screen.getByText('overlay-wire'))
    await waitFor(() => expect(lastOp()[2].spec.wires).toHaveLength(2))
    expect(lastOp()[2].spec.wires[1].width).toBe(1.5)
    // a new junction: its four sizes, then a click on a wire
    fireEvent.click(within(panel).getByRole('button', { name: 'Add junction' }))
    expect(within(panel).getByRole('status')).toHaveTextContent('Set these first: finger width, finger length, taper length, gap.')
    for (const [name, v] of [['finger width', '0.3'], ['finger length', '1'], ['taper length', '0.5'], ['gap', '0.2']]) {
      fireEvent.change(within(panel).getByLabelText(name), { target: { value: v } })
    }
    fireEvent.click(screen.getByText('overlay-click'))
    await waitFor(() => expect(lastOp()[2].spec.junctions).toHaveLength(2))
    expect(lastOp()[2].spec.junctions[1]).toMatchObject({ width: 0.3, finger_length: 1, taper_length: 0.5, gap: 0.2 })
    // a new pad: its sizes and its cut-out (the user's polygon), then a click on the edge
    fireEvent.click(within(panel).getByRole('button', { name: 'Add pad' }))
    for (const [name, v] of [['pad inset', '1'], ['pad back', '3'], ['pad side', '3'], ['pad shift', '0']]) {
      fireEvent.change(within(panel).getByLabelText(name), { target: { value: v } })
    }
    expect(within(panel).getByRole('status')).toHaveTextContent('Set these first: cutout.')
    fireEvent.change(within(panel).getByLabelText('pad cutout'), { target: { value: '0,-0.8 -2,-0.8 -2,0.8 0,0.8' } })
    fireEvent.click(screen.getByText('overlay-click'))
    await waitFor(() => expect(lastOp()[2].spec.pads).toHaveLength(2))
    expect(lastOp()[2].spec.pads[1]).toMatchObject({ inset: 1, back: 3, side: 3, shift: 0, cutout: [[0, -0.8], [-2, -0.8], [-2, 0.8], [0, 0.8]], triangle: null })
    fireEvent.click(within(panel).getByRole('button', { name: 'Add to layout' }))
    await waitFor(() => expect(lastOp()[1]).toBe('circuit_add'))
    expect(lastOp()[2]).toMatchObject({ cell_name: 'TOP', metal: '1/0', jj_layer: '11/0', device_layer: '12/0', template: 'custom', replace: null, place: { x: 3, y: 4, angle: 90 } })
    await waitFor(() => expect(screen.getByTestId('canvas-handles')).toHaveTextContent('0'))
  })

  it('two quick hand edits: the shapes of the older one, answered last, are not drawn', async () => {
    const SPEC = { pads: [{ id: 'island', at: [0, 0], dir: 0 }], wires: [], junctions: [] }
    const shapes = (n) => ({ metal: Array.from({ length: n }, () => ({ hull: [[0, 0], [1, 0], [1, 1]], holes: [] })), device: [], cut: [] })
    vi.spyOn(api.gdsfab, 'junctionTemplates').mockResolvedValue({ single: { label: 'Single junction', settings: {} } })
    const late = []
    m.op.mockImplementation((id, op) => (op === 'circuit_shapes'
      ? new Promise((res) => late.push(res))
      : Promise.resolve({ ...DOC, result: op === 'junction_preview' ? { spec: SPEC, settings: {}, shapes: shapes(1) } : null })))
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /^Junction$/ }))
    fireEvent.click(screen.getByText('place'))
    await waitFor(() => expect(screen.getByTestId('canvas-overlay-metal')).toHaveTextContent('1'))
    fireEvent.click(screen.getByText('overlay-drag'))
    fireEvent.click(screen.getByText('overlay-drag'))
    await waitFor(() => expect(late).toHaveLength(2))
    await act(async () => { late[1]({ ...DOC, result: shapes(3) }) })
    await act(async () => { late[0]({ ...DOC, result: shapes(2) }) })
    expect(screen.getByTestId('canvas-overlay-metal')).toHaveTextContent('3')
  })

  it('lists the junctions drawn in the cell, to edit again or delete', async () => {
    const SPEC = { pads: [], wires: [{ id: 'w', points: [[0, 0], [9, 0]], width: 2 }], junctions: [] }
    const circuit = { id: 'jjA', name: 'jjA', cell: 'TOP', metal: '1/0', jj_layer: '11/0', device_layer: '12/0', template: 'custom', settings: {}, spec: SPEC, bbox: [0, -1, 9, 1], place: null }
    m.open.mockResolvedValue({ ...DOC, circuits: [circuit] })
    vi.spyOn(api.gdsfab, 'junctionTemplates').mockResolvedValue({ single: { label: 'Single junction', settings: {} } })
    m.op.mockImplementation(async (id, op) => ({ ...DOC, circuits: [circuit], result: op === 'circuit_shapes' ? { metal: [], device: [], cut: [] } : { found: 2 } }))
    await opened()
    fireEvent.click(screen.getByRole('button', { name: /^Junction$/ }))
    const list = await screen.findByRole('region', { name: 'Junction' })
    fireEvent.click(within(list).getByRole('button', { name: 'Edit jjA' }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'circuit_shapes', { spec: SPEC }]))
    expect(within(list).getByRole('heading', { name: /Editing a drawn junction/ })).toBeInTheDocument()
    fireEvent.click(within(list).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(list).getByRole('button', { name: 'Delete jjA' }))
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'circuit_delete', { circuit_id: 'jjA' }]))
  })

  it('draws a junction device layer dashed', async () => {
    m.open.mockResolvedValue({ ...DOC, layers: [...DOC.layers, layer('12/0', { name: 'JJ_device', purpose: 'device' })] })
    await opened()
    expect(screen.getByTestId('canvas-dashed')).toHaveTextContent('12/0')
  })

  it('moves the selection: by dragging (canvas), by exact amounts, copy, rotate, mirror, flatten and delete', async () => {
    await opened()
    expect(screen.getByText(/Nothing selected/)).toBeInTheDocument()
    fireEvent.click(screen.getByText('select-all'))
    expect(screen.getByTestId('selection-summary')).toHaveTextContent('1 shape, 1 instance')
    fireEvent.click(screen.getByText('drag-move'))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ cell_name: 'TOP', dx: 2, dy: 3, copy: false, items: [{ layer: '1/0', i: 0 }, { inst: 0 }] }))
    fireEvent.click(screen.getByText('select-all'))
    const panel = screen.getByRole('region', { name: 'Selection' })
    fireEvent.change(within(panel).getByLabelText('dx (um)'), { target: { value: '5' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ dx: 5, dy: 0, copy: true }))
    fireEvent.click(screen.getByText('select-all'))
    fireEvent.click(within(panel).getByRole('button', { name: /Rotate 90/ }))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ rot: 90, dx: 0 }))
    fireEvent.click(screen.getByText('select-all'))
    fireEvent.click(within(panel).getByRole('button', { name: /Mirror/ }))
    await waitFor(() => expect(lastOp()[2]).toMatchObject({ mirror: true }))
    fireEvent.click(screen.getByText('select-all'))
    fireEvent.click(within(panel).getByRole('button', { name: /Flatten/ }))
    await waitFor(() => expect(lastOp()[1]).toBe('flatten'))
    fireEvent.click(screen.getByText('select-all'))
    fireEvent.click(within(panel).getByRole('button', { name: /Delete/ }))
    await waitFor(() => expect(lastOp()[1]).toBe('delete'))
    await waitFor(() => expect(screen.getByText(/Nothing selected/)).toBeInTheDocument()) // the selection is cleared after an edit
  })

  it('refuses to draw without a layer', async () => {
    m.open.mockResolvedValue({ ...DOC, layers: [] })
    await opened()
    fireEvent.click(screen.getByText('draw-box'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Pick (or add) a layer')
    expect(m.op).not.toHaveBeenCalled()
  })
})

describe('design rule check', () => {
  const FOUND = {
    markers: [{ rule: 'MET.W.1', name: 'Metal width', severity: 'error', kind: 'width', message: 'Width 0.5 um is below 2 um', poly: [], edges: [], bbox: [10, 10, 10.5, 12] }],
    rules: [{ id: 'MET.W.1', name: 'Metal width', severity: 'error', count: 1, skipped: null }], counts: { error: 1, warning: 0 },
    truncated: false, elapsed_s: 0.01, layers: ['1/0'], cell: 'TOP',
  }
  const run = () => fireEvent.click(screen.getByRole('button', { name: 'Run DRC' }))

  it('nothing is checked until the button is pressed', async () => {
    await opened()
    expect(screen.queryByTestId('drc-summary')).toBeNull() // no result box before a check
    fireEvent.click(screen.getByText('draw-box'))
    await new Promise((r) => setTimeout(r, 600))
    expect(m.drcCheck).not.toHaveBeenCalled()
  })

  it('Run DRC checks the cell being edited, shows the count and hands the markers to the canvas', async () => {
    m.drcCheck.mockResolvedValue(FOUND)
    await opened()
    run()
    await waitFor(() => expect(m.drcCheck).toHaveBeenCalledWith('d1', 'TOP', undefined))
    expect(await screen.findByText('1 error')).toBeInTheDocument()
    expect(screen.getByTestId('canvas-markers')).toHaveTextContent('1')
  })

  it('a check is kept beside the GDS file, one fix list per cell, shown under the DRC panel', async () => {
    const found = { ...FOUND, ruleset: 'lab' }
    m.drcCheck.mockResolvedValue(found)
    const list = { latest: { id: 'r1', saved: '2026-11-20T15:00:00' }, start: { id: 'r1', saved: '2026-11-20T15:00:00' }, runs: [{ id: 'r1', saved: '2026-11-20T15:00:00', errors: 1, warnings: 0 }],
      counts: { total: 1, open: 1, fixed: 0, new: 0 }, items: [{ id: 0, rule: 'MET.W.1', severity: 'error', bbox: [10, 10, 10.5, 12], status: 'open', new: false, marker: 0 }] }
    m.record.mockResolvedValue({ folder: 'D:\\chips\\drc\\chip.TOP_DRC_x', id: 'r1', fix_list: list })
    await opened()
    run()
    await waitFor(() => expect(m.record).toHaveBeenCalledWith({ directory: 'D:\\chips', name: 'chip.TOP', ruleset: 'lab', result: found }))
    const box = await screen.findByTestId('drc-fix-list')
    expect(within(box).getByTestId('drc-fix-counts')).toHaveTextContent('0 of 1 fixed')
    expect(within(box).getByText('MET.W.1').closest('button')).toBeEnabled() // the result on the page is the list's last check
  })

  it('checks the cell that is open, and an edit makes the result stale (cleared)', async () => {
    m.drcCheck.mockResolvedValue(FOUND)
    await opened()
    run()
    await screen.findByText('1 error')
    fireEvent.click(screen.getByText('draw-box'))
    await waitFor(() => expect(screen.getByTestId('canvas-markers')).toHaveTextContent('0'))
    expect(screen.queryByTestId('drc-summary')).toBeNull() // the result went away with the edit
    fireEvent.click(screen.getByRole('tab', { name: 'Cells' }))
    fireEvent.click(within(screen.getByTestId('cell-tree')).getByText('PAD'))
    await waitFor(() => expect(m.view).toHaveBeenLastCalledWith('d1', 'PAD'))
    run()
    await waitFor(() => expect(m.drcCheck).toHaveBeenLastCalledWith('d1', 'PAD', undefined))
  })

  it('saving does not throw the result away (the layout did not change)', async () => {
    m.drcCheck.mockResolvedValue(FOUND)
    await opened()
    run()
    await screen.findByText('1 error')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.save).toHaveBeenCalled())
    expect(screen.getByTestId('drc-summary')).toHaveTextContent('1 error')
  })

  it('clicking a violation zooms to it and marks it on the canvas', async () => {
    m.drcCheck.mockResolvedValue(FOUND)
    await opened()
    run()
    fireEvent.click(await screen.findByText(/Width 0.5 um is below 2 um/))
    expect(screen.getByTestId('canvas-focus')).toHaveTextContent('Width 0.5 um is below 2 um')
    const box = JSON.parse(screen.getByTestId('canvas-fit').textContent)
    expect(box[0]).toBeLessThan(10)
    expect(box[2]).toBeGreaterThan(10.5)
    expect(box[2] - box[0]).toBeGreaterThanOrEqual(30) // never closer than 10 um x 3
  })

  it('a backend that has no rules says nothing was checked', async () => {
    m.drcCheck.mockResolvedValue({ ...CLEAN, rules: [] })
    await opened()
    run()
    expect(await screen.findByText(/No DRC rules are defined on the backend/)).toBeInTheDocument()
  })

  it('a rules file the backend cannot use shows the reason', async () => {
    m.drcCheck.mockRejectedValue(new Error('400 The DRC rules in x.json cannot be used: nope'))
    await opened()
    run()
    expect(await screen.findByText(/cannot be used: nope/)).toBeInTheDocument()
  })

  it('the Run DRC button sits in the top bar with the other buttons, and is off until a layout is open', async () => {
    renderPage()
    expect(screen.getByRole('button', { name: 'Run DRC' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Run DRC' }).closest('header')).toBe(screen.getByRole('button', { name: 'Save' }).closest('header'))
    fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0])
    await screen.findByTestId('gds-file')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run DRC' })).toBeEnabled())
  })
})

describe('recent layouts and coming back to the tab', () => {
  afterEach(() => {
    localStorage.removeItem('qudes.gdsfab.recent.v1')
    sessionStorage.removeItem('qudes.gdsfab.open')
  })

  it('a layout opened is listed under Recent layouts and opens again from there without a file dialog', async () => {
    const first = renderPage()
    fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0])
    await screen.findByTestId('gds-file')
    first.unmount()
    sessionStorage.removeItem('qudes.gdsfab.open') // a new browser tab: nothing open
    renderPage()
    const recent = screen.getByRole('region', { name: 'Recent layouts' })
    m.pickOpen.mockClear()
    fireEvent.click(within(recent).getByRole('button', { name: 'chip.gds' }))
    await screen.findByTestId('gds-file')
    expect(m.open).toHaveBeenLastCalledWith(DOC.path)
    expect(m.pickOpen).not.toHaveBeenCalled()
  })

  it('leaving the tab and coming back shows the layout that was open, while the backend still has it', async () => {
    const describe_ = vi.spyOn(api.gdsfab, 'describe').mockResolvedValue(DOC)
    const first = renderPage()
    fireEvent.click(screen.getAllByRole('button', { name: /Open/ })[0])
    await screen.findByTestId('gds-file')
    first.unmount()
    renderPage()
    await screen.findByTestId('gds-file')
    expect(describe_).toHaveBeenCalledWith('d1')
    expect(m.close).not.toHaveBeenCalled()
  })

  it('a layout the backend no longer has (it restarted) leaves the start page', async () => {
    sessionStorage.setItem('qudes.gdsfab.open', JSON.stringify({ id: 'gone', cell: 'TOP' }))
    vi.spyOn(api.gdsfab, 'describe').mockRejectedValue(new Error('400 No such layout'))
    renderPage()
    await waitFor(() => expect(sessionStorage.getItem('qudes.gdsfab.open')).toBeNull())
    expect(screen.getByTestId('gds-start')).toBeInTheDocument()
  })
})

describe('GDS 4 Fab: the GDS grid', () => {
  it('shows the layout unit and sets a two-step snap for the save', async () => {
    await opened()
    await waitFor(() => expect(screen.getByLabelText('Database unit (nm)')).toHaveValue('1'))
    m.op.mockResolvedValueOnce({ ...DOC, grid_um: [0.005, 0.001], dirty: true, result: [0.005, 0.001] })
    fireEvent.change(screen.getByLabelText('GDS grid kind'), { target: { value: 'two' } })
    await waitFor(() => expect(lastOp()).toEqual(['d1', 'grid_set', { grid_um: [0.005, 0.001] }]))
    await waitFor(() => expect(screen.getByLabelText('Coarse step (nm)')).toHaveValue('5'))
    await waitFor(() => expect(screen.getByLabelText('GDS grid in use')).toHaveTextContent('5 nm, then 1 nm'))
    await waitFor(() => expect(screen.getByLabelText('Fine step (nm)')).toHaveValue('1'))
  })
})
