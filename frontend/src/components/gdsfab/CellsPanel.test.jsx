import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import CellsPanel from './CellsPanel.jsx'

// CellsPanel is the Cells tab of the GDS 4 Fab side bar: the cell hierarchy as a tree. Top cells come first; under each
// cell are the cells it places, once per child with "xN" when it is placed N times, and every cell shows its shape
// count. A child listed by a parent but missing from `cells` is skipped, and a cell already on the way down is not
// expanded again (a loop can never recurse forever). Clicking a cell opens it (onOpen(name)); the open one is marked
// (aria-current). Below: add a cell (name trimmed, blank refused), and for the open cell rename it (inline form,
// blank refused, Cancel backs out) or delete it (asks first; off when it is the only cell).

const CELLS = [
  { name: 'TOP', top: true, shapes: 3, children: [{ name: 'PAD', count: 4 }, { name: 'QUBIT', count: 1 }, { name: 'GHOST', count: 1 }] },
  { name: 'PAD', top: false, shapes: 1, children: [] },
  { name: 'QUBIT', top: false, shapes: 12, children: [{ name: 'JJ', count: 2 }] },
  { name: 'JJ', top: false, shapes: 2, children: [] },
  { name: 'SPARE', top: true, shapes: 0, children: [] },
]

function mount(over = {}) {
  const h = { onOpen: vi.fn(), onAdd: vi.fn(), onRename: vi.fn(), onDelete: vi.fn() }
  render(<CellsPanel cells={CELLS} active="TOP" busy={false} {...h} {...over} />)
  return h
}
const tree = () => screen.getByTestId('cell-tree')
const cellButton = (name) => within(tree()).getByText(name).closest('button')

describe('the hierarchy', () => {
  it('lists the top cells with their children nested and indented, counts and shape numbers', () => {
    mount()
    const names = [...tree().querySelectorAll('button span:not(.muted)')].map((s) => s.textContent)
    expect(names).toEqual(['TOP', 'PAD', 'QUBIT', 'JJ', 'SPARE'])
    expect(cellButton('PAD')).toHaveTextContent('x4')
    expect(cellButton('QUBIT')).not.toHaveTextContent('x1') // placed once: no count
    expect(cellButton('JJ')).toHaveTextContent('x2')
    expect(cellButton('QUBIT')).toHaveTextContent('12 shapes')
    expect(cellButton('TOP')).toHaveStyle({ paddingLeft: '6px' })
    expect(cellButton('JJ')).toHaveStyle({ paddingLeft: '34px' }) // two levels down: 6 + 2 x 14
    expect(within(tree()).queryByText('GHOST')).toBeNull()
  })

  it('a cell that (wrongly) contains itself is listed but not expanded forever', () => {
    mount({ cells: [{ name: 'A', top: true, shapes: 1, children: [{ name: 'A', count: 1 }] }], active: null })
    expect(within(tree()).getAllByText('A')).toHaveLength(2)
  })

  it('marks the open cell and opens another on click', () => {
    const h = mount()
    expect(cellButton('TOP')).toHaveAttribute('aria-current', 'true')
    expect(cellButton('PAD')).not.toHaveAttribute('aria-current')
    fireEvent.click(cellButton('JJ'))
    expect(h.onOpen).toHaveBeenCalledWith('JJ')
  })
})

describe('add, rename, delete', () => {
  it('adds a cell with a trimmed name and clears the field; a blank name is refused', () => {
    const h = mount()
    const add = screen.getByRole('button', { name: /Add cell/ })
    fireEvent.change(screen.getByLabelText('New cell name'), { target: { value: '   ' } })
    expect(add).toBeDisabled()
    fireEvent.submit(screen.getByRole('form', { name: 'Add a cell' }))
    expect(h.onAdd).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('New cell name'), { target: { value: ' RES ' } })
    fireEvent.click(add)
    expect(h.onAdd).toHaveBeenCalledWith('RES')
    expect(screen.getByLabelText('New cell name')).toHaveValue('')
  })

  it('renames the open cell (trimmed); a blank name cannot be sent and Cancel backs out', () => {
    const h = mount({ active: 'PAD' })
    expect(screen.getByText('Cell PAD')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const field = screen.getByLabelText('New name for the cell')
    expect(field).toHaveValue('PAD')
    fireEvent.change(field, { target: { value: ' ' } })
    expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('New name for the cell')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('New name for the cell'), { target: { value: ' BIGPAD ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    expect(h.onRename).toHaveBeenCalledWith('PAD', 'BIGPAD')
    expect(screen.queryByLabelText('New name for the cell')).toBeNull()
  })

  it('delete asks first and No backs out', () => {
    const h = mount({ active: 'PAD' })
    fireEvent.click(screen.getByRole('button', { name: /Delete cell/ }))
    fireEvent.click(screen.getByRole('button', { name: 'No' }))
    expect(h.onDelete).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Delete cell/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete PAD and its placements?' }))
    expect(h.onDelete).toHaveBeenCalledWith('PAD')
  })

  it('the only cell cannot be deleted', () => {
    mount({ cells: [CELLS[1]], active: 'PAD' })
    expect(screen.getByRole('button', { name: /Delete cell/ })).toBeDisabled()
  })

  it('busy turns off rename, delete and add', () => {
    mount({ busy: true })
    fireEvent.change(screen.getByLabelText('New cell name'), { target: { value: 'X' } })
    expect(screen.getByRole('button', { name: /Add cell/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Delete cell/ })).toBeDisabled()
  })

  it('without an open cell there are no rename / delete controls', () => {
    mount({ active: null })
    expect(screen.queryByRole('button', { name: 'Rename' })).toBeNull()
  })
})

describe('re-rendering', () => {
  it('keeps the same cell buttons in the page instead of remounting them', () => {
    const h = { onOpen: vi.fn(), onAdd: vi.fn(), onRename: vi.fn(), onDelete: vi.fn() }
    const { rerender } = render(<CellsPanel cells={CELLS} active="TOP" busy={false} {...h} />)
    const before = cellButton('PAD')
    rerender(<CellsPanel cells={CELLS} active="TOP" busy {...h} />)
    expect(cellButton('PAD')).toBe(before)
    expect(before.isConnected).toBe(true)
  })
})
