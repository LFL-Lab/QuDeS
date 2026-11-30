// ShapeSelection: the side panel shown in Metal / Gap mode. It lists the
// selected shapes (in pick order - the first is the Subtract target) and runs
// boolean edits through onBoolean(op, keepTools), which the Design page
// forwards to POST /design/boolean {op, ids, keep_tools}.
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ShapeSelection from './ShapeSelection.jsx'
import { makeDesign } from '../test-utils/designFixtures.js'

function renderPanel(selectedIds, props = {}) {
  const handlers = { onChange: vi.fn(), onBoolean: vi.fn(), onZoom: vi.fn() }
  const utils = render(<ShapeSelection design={makeDesign()} selectedIds={selectedIds} busy={null} error={null} {...handlers} {...props} />)
  return { ...utils, ...handlers }
}

const button = (name) => screen.getByRole('button', { name: new RegExp(name) })

describe('ShapeSelection', () => {
  it('with nothing selected: a hint, and all boolean buttons disabled', () => {
    renderPanel([])
    expect(screen.getByText(/Click shapes in the viewer/)).toBeInTheDocument()
    expect(button('Unite')).toBeDisabled()
    expect(button('Subtract')).toBeDisabled()
    expect(button('Merge into ground')).toBeDisabled()
  })

  it('one shape: its label, layer, area and size stats; only Merge into ground is possible', () => {
    renderPanel([0])
    expect(screen.getByText('(1)')).toBeInTheDocument()
    expect(screen.getByTitle('Q1 · pad')).toHaveTextContent('L1')
    // 0.2 mm x 0.2 mm pad
    expect(screen.getByText('Width').nextSibling).toHaveTextContent('200 µm')
    expect(screen.getByText('Height').nextSibling).toHaveTextContent('200 µm')
    expect(screen.getByText('Polygons').nextSibling).toHaveTextContent('1')
    expect(screen.getByText('Vertices').nextSibling).toHaveTextContent('4') // closing point not counted
    expect(button('Unite')).toBeDisabled()
    expect(button('Merge into ground')).toBeEnabled()
  })

  it('two shapes: the first is the Subtract target; Unite / Subtract send the op and the keep-tools flag', () => {
    const p = renderPanel([2, 0])
    // Row 1 carries the "target" tag; the other row offers a "target" button instead.
    expect(screen.getByTitle('TL · trace').closest('li')).toHaveClass('target')
    expect(screen.getByRole('button', { name: 'target' }).closest('li')).not.toHaveClass('target')
    expect(screen.getByText(/Subtract:/)).toHaveTextContent('Subtract: TL · trace − Q1 · pad')
    fireEvent.click(button('Unite'))
    expect(p.onBoolean).toHaveBeenLastCalledWith('unite', false)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep tool shapes' }))
    fireEvent.click(button('Subtract'))
    expect(p.onBoolean).toHaveBeenLastCalledWith('subtract', true)
  })

  it('Merge into ground never keeps tools', () => {
    const p = renderPanel([0, 2])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep tool shapes' }))
    fireEvent.click(button('Merge into ground'))
    expect(p.onBoolean).toHaveBeenCalledWith('ground', false)
  })

  it('"target" on another shape moves it to the front of the selection', () => {
    const p = renderPanel([2, 0])
    fireEvent.click(screen.getByRole('button', { name: 'target' }))
    expect(p.onChange).toHaveBeenCalledWith([0, 2])
  })

  it('the x on a row removes that shape; the header x clears all; the crosshair zooms to the selection bounds', () => {
    const p = renderPanel([2, 0])
    fireEvent.click(screen.getByRole('button', { name: 'Remove Q1 · pad from selection' }))
    expect(p.onChange).toHaveBeenLastCalledWith([2])
    fireEvent.click(screen.getByTitle('Clear selection (Esc)'))
    expect(p.onChange).toHaveBeenLastCalledWith([])
    fireEvent.click(screen.getByTitle('Zoom to selection'))
    expect(p.onZoom).toHaveBeenCalledWith([0.2, 0.4, 1, 0.6])
  })

  it('a zero-width path cannot take part in Unite / Subtract', () => {
    renderPanel([0, 6])
    expect(button('Unite')).toBeDisabled()
    expect(button('Subtract')).toBeDisabled()
    expect(screen.getByText(/Zero-width paths have no area/)).toBeInTheDocument()
    expect(screen.getByTitle('TL · centerline')).toHaveTextContent('line')
  })

  it('cutouts and Qiskit Metal junction shapes cannot be merged into ground (with a hint for the junction)', () => {
    renderPanel([1])
    expect(screen.getByTitle('Q1 · pocket')).toHaveTextContent('cutout')
    expect(button('Merge into ground')).toBeDisabled()
    renderPanel([4])
    expect(screen.getAllByRole('button', { name: /Merge into ground/ })[1]).toBeDisabled()
    expect(screen.getByText(/Junction shapes can't be merged into ground/)).toBeInTheDocument()
  })

  it('a unite result lists what it was made from', () => {
    const d = makeDesign()
    d.shapes = [...d.shapes, { ...d.shapes[0], id: 9, element: 'united', sources: ['Q1 · pad', 'TL · trace'] }]
    render(<ShapeSelection design={d} selectedIds={[9]} onChange={() => {}} onBoolean={() => {}} onZoom={() => {}} />)
    expect(screen.getByText('Made from').nextSibling).toHaveTextContent('Q1 · pad, TL · trace')
  })

  it('while an op runs all buttons are disabled; the error from the backend is shown', () => {
    renderPanel([2, 0], { busy: 'unite', error: 'Shapes are on different layers' })
    expect(button('Unite')).toBeDisabled()
    expect(button('Subtract')).toBeDisabled()
    expect(screen.getByText('Shapes are on different layers')).toBeInTheDocument()
  })

  it('ids not in the design (e.g. removed by an undo) are ignored', () => {
    renderPanel([0, 42])
    expect(screen.getByText('(1)')).toBeInTheDocument()
  })
})

describe('ShapeSelection Merge into ground', () => {
  const design = {
    units: 'mm',
    shapes: [
      { id: 1, component: 'rec1', element: 'rectangle', kind: 'poly', layer: 1, subtract: false, polygons: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]], lines: [] },
      { id: 2, component: 'Q1', element: 'cut', kind: 'poly', layer: 1, subtract: true, polygons: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]], lines: [] },
    ],
  }
  it('is offered for metal only', () => {
    const onBoolean = vi.fn()
    const { rerender } = render(
      <ShapeSelection design={design} selectedIds={[1]} onChange={() => {}} onBoolean={onBoolean} onZoom={() => {}} />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Merge into ground/ }))
    expect(onBoolean).toHaveBeenCalledWith('ground', false)
    rerender(<ShapeSelection design={design} selectedIds={[2]} onChange={() => {}} onBoolean={onBoolean} onZoom={() => {}} />)
    expect(screen.getByRole('button', { name: /Merge into ground/ })).toBeDisabled()
  })
})
