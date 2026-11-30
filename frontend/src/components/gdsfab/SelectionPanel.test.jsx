import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import SelectionPanel from './SelectionPanel.jsx'

// SelectionPanel (GDS 4 Fab, right side bar) says what is selected on the canvas - "2 shapes, 1 instance" and the
// selection's bounding box ("40 x 20 um at (0, 0)") - and offers the edits for it: Move or Copy by an exact dx / dy
// (both off while the offset is zero; a non-number counts as 0), Rotate 90, Mirror (about the selection's center),
// Flatten (only when instances are selected), Zoom to, and Delete. It only reports intents:
// onTransform({dx, dy} | {dx, dy, copy: true} | {rot: 90} | {mirror: true}), onFlatten(), onZoom(), onDelete().

const VIEW = {
  shapes: { '1/0': [{ i: 0, k: 'box', hull: [[0, 0], [40, 0], [40, 20], [0, 20]] }, { i: 1, k: 'box', hull: [[50, 0], [60, 0], [60, 10], [50, 10]] }] },
  instances: [{ i: 0, cell: 'PAD', bbox: [100, 100, 110, 130] }],
}

function mount(over = {}) {
  const h = { onTransform: vi.fn(), onDelete: vi.fn(), onFlatten: vi.fn(), onZoom: vi.fn() }
  render(<SelectionPanel view={VIEW} selection={[]} busy={false} {...h} {...over} />)
  return h
}

describe('SelectionPanel', () => {
  it('with nothing selected it explains how to select', () => {
    mount()
    expect(screen.getByText('Nothing selected. Click a shape, Shift-click to add, or drag a box.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Move' })).toBeNull()
  })

  it('counts shapes and instances (singular / plural) and gives the size and corner of their bounding box', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    expect(screen.getByTestId('selection-summary')).toHaveTextContent('1 shape - 40 x 20 um at (0, 0)')
  })

  it('a mixed selection lists both counts and the union box', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }, { layer: '1/0', i: 1 }, { inst: 0 }] })
    expect(screen.getByTestId('selection-summary')).toHaveTextContent('2 shapes, 1 instance - 110 x 130 um at (0, 0)')
  })

  it('a selection of things not in the view has no box', () => {
    mount({ selection: [{ layer: '9/0', i: 5 }] })
    expect(screen.getByTestId('selection-summary')).toHaveTextContent(/^1 shape$/)
  })

  it('Move and Copy wait for a non-zero offset, then send it (Copy with copy: true)', () => {
    const h = mount({ selection: [{ layer: '1/0', i: 0 }] })
    expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('dy (um)'), { target: { value: '-2.5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    expect(h.onTransform).toHaveBeenLastCalledWith({ dx: 0, dy: -2.5 })
    fireEvent.change(screen.getByLabelText('dx (um)'), { target: { value: '4' } })
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(h.onTransform).toHaveBeenLastCalledWith({ dx: 4, dy: -2.5, copy: true })
  })

  it('a blank offset field counts as zero', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    fireEvent.change(screen.getByLabelText('dx (um)'), { target: { value: '' } })
    expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled()
  })

  it('Rotate 90 and Mirror ask for those transforms', () => {
    const h = mount({ selection: [{ layer: '1/0', i: 0 }] })
    fireEvent.click(screen.getByRole('button', { name: /Rotate 90/ }))
    expect(h.onTransform).toHaveBeenLastCalledWith({ rot: 90 })
    fireEvent.click(screen.getByRole('button', { name: /Mirror/ }))
    expect(h.onTransform).toHaveBeenLastCalledWith({ mirror: true })
  })

  it('Flatten is only possible with an instance selected', () => {
    const h = mount({ selection: [{ layer: '1/0', i: 0 }] })
    expect(screen.getByRole('button', { name: /Flatten/ })).toBeDisabled()
    document.body.innerHTML = ''
    const h2 = mount({ selection: [{ inst: 0 }] })
    fireEvent.click(screen.getByRole('button', { name: /Flatten/ }))
    expect(h2.onFlatten).toHaveBeenCalled()
    expect(h.onFlatten).not.toHaveBeenCalled()
  })

  it('Zoom to and Delete report; while busy every edit is off but zooming still works', () => {
    const h = mount({ selection: [{ inst: 0 }], busy: true })
    for (const name of [/Rotate 90/, /Mirror/, /Flatten/, /Delete/]) expect(screen.getByRole('button', { name })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Zoom to/ }))
    expect(h.onZoom).toHaveBeenCalled()
    document.body.innerHTML = ''
    const h2 = mount({ selection: [{ inst: 0 }] })
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }))
    expect(h2.onDelete).toHaveBeenCalled()
  })
})
