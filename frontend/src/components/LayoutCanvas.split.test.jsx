import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LayoutCanvas from './LayoutCanvas.jsx'

// The Split body tool of the Design canvas (components/LayoutCanvas.jsx):
//   - its button is there only when the page passes onSplit, and it is a mode of its own like Terminate end;
//   - each click puts a point of the line down, drawn as a polyline with a square per point; a right-click takes the last back;
//   - Enter, or a click on the last point again, ends the line and calls onSplit with the points (mm); a line of one point is
//     not sent; what onSplit answers (an error text) is shown in the hint, and the points are cleared either way;
//   - Esc clears the points first, a second Esc leaves the tool.

const doc = { tool: 'gdsfactory', name: 'd', chip: { size_x: 6, size_y: 4 }, instances: [], connections: [] }
const design = { bounds: [-3, -2, 3, 2], chips: [{ name: 'main', bounds: [-3, -2, 3, 2] }], ground: [], shapes: [] }

function renderCanvas(props = {}) {
  const handlers = { onSelect: vi.fn(), onPinClick: vi.fn(), onMove: vi.fn() }
  const utils = render(<LayoutCanvas design={design} instances={{}} doc={doc} selected={null} pending={null} {...handlers} {...props} />)
  return { ...handlers, ...utils }
}
const svg = () => screen.getByRole('img', { name: 'Layout preview' })
// the client point of a point of the chip (mm): the canvas box is at 0, 0 in jsdom
function client(x, y) {
  const el = document.querySelector('.layout-canvas')
  const [cx, cy, scale] = el.dataset.cam.split(',').map(Number)
  const [w, h] = el.dataset.size.split(',').map(Number)
  return { clientX: w / 2 + (x - cx) * scale, clientY: h / 2 - (y - cy) * scale }
}
const click = (x, y) => {
  fireEvent.mouseDown(svg(), { ...client(x, y), button: 0 })
  fireEvent.mouseUp(window, { ...client(x, y), button: 0 })
}
const tool = () => screen.getByRole('button', { name: 'Split body' })
const points = () => screen.queryAllByTestId('split-point')
const hint = () => screen.getByTestId('split-hint')

beforeEach(() => localStorage.setItem('qudes.layout.grid.v1', JSON.stringify({ show: false, snap: false, spacing: 0.01, unit: 'um' })))
afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('the Split body tool', () => {
  it('is offered only when the page can split, and is a mode of its own', () => {
    renderCanvas()
    expect(screen.queryByRole('button', { name: 'Split body' })).toBeNull()
    cleanup()
    renderCanvas({ onSplit: vi.fn() })
    expect(tool()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(tool())
    expect(tool()).toHaveAttribute('aria-pressed', 'true')
    expect(hint()).toHaveTextContent('Split body: click the first point')
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }))
    expect(tool()).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('split-hint')).toBeNull()
  })

  it('clicks put the points of a line down, drawn with the piece to the pointer, and make no ruler', () => {
    renderCanvas({ onSplit: vi.fn() })
    fireEvent.click(tool())
    click(-1, 0)
    click(0, 1)
    expect(points()).toHaveLength(2)
    fireEvent.mouseMove(svg(), client(1, 0))
    const line = screen.getByTestId('split-line').querySelector('polyline').getAttribute('points').split(' ')
    expect(line).toHaveLength(3) // the two points and the pointer
    expect(document.querySelector('.lc-ruler-label')).toBeNull()
    expect(hint()).toHaveTextContent('the last point again')
  })

  it('Enter ends the line and sends its points (mm)', async () => {
    const onSplit = vi.fn(async () => null)
    renderCanvas({ onSplit })
    fireEvent.click(tool())
    click(-1, 0)
    click(0, 1)
    click(1, 0)
    await act(async () => { fireEvent.keyDown(window, { key: 'Enter' }) })
    expect(onSplit).toHaveBeenCalledTimes(1)
    const sent = onSplit.mock.calls[0][0]
    expect(sent).toHaveLength(3)
    ;[[-1, 0], [0, 1], [1, 0]].forEach(([x, y], k) => {
      expect(sent[k][0]).toBeCloseTo(x, 6)
      expect(sent[k][1]).toBeCloseTo(y, 6)
    })
    expect(points()).toHaveLength(0) // a new line can be drawn
    expect(tool()).toHaveAttribute('aria-pressed', 'true')
  })

  it('a click on the last point again ends the line', async () => {
    const onSplit = vi.fn(async () => null)
    renderCanvas({ onSplit })
    fireEvent.click(tool())
    click(-1, 0.5)
    click(1, 0.5)
    await act(async () => { click(1, 0.5) })
    expect(onSplit).toHaveBeenCalledTimes(1)
    expect(onSplit.mock.calls[0][0]).toHaveLength(2)
  })

  it('a line of one point is not sent', async () => {
    const onSplit = vi.fn(async () => null)
    renderCanvas({ onSplit })
    fireEvent.click(tool())
    click(-1, 0.5)
    await act(async () => { fireEvent.keyDown(window, { key: 'Enter' }) })
    await act(async () => { click(-1, 0.5) })
    expect(onSplit).not.toHaveBeenCalled()
    expect(points()).toHaveLength(1)
  })

  it('shows what the page answers when nothing was split', async () => {
    const onSplit = vi.fn(async () => 'The line does not separate any imported body. Nothing was changed.')
    renderCanvas({ onSplit })
    fireEvent.click(tool())
    click(-1, 0.5)
    click(1, 0.5)
    await act(async () => { fireEvent.keyDown(window, { key: 'Enter' }) })
    expect(hint()).toHaveTextContent('Nothing was changed')
    expect(hint()).toHaveAttribute('role', 'alert')
    click(0, 0) // a new line starts and the message goes
    expect(hint()).not.toHaveTextContent('Nothing was changed')
  })

  it('a right-click takes the last point back', () => {
    renderCanvas({ onSplit: vi.fn() })
    fireEvent.click(tool())
    click(-1, 0)
    click(0, 1)
    fireEvent.contextMenu(svg(), client(0, 0))
    expect(points()).toHaveLength(1)
  })

  it('Clear takes the line away too', () => {
    renderCanvas({ onSplit: vi.fn() })
    fireEvent.click(tool())
    click(-1, 0)
    click(0, 1)
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(points()).toHaveLength(0)
    expect(screen.queryByTestId('split-line')).toBeNull()
  })

  it('Esc clears the points first, and a second Esc leaves the tool', () => {
    const onSplit = vi.fn()
    renderCanvas({ onSplit })
    fireEvent.click(tool())
    click(-1, 0)
    click(0, 1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(points()).toHaveLength(0)
    expect(tool()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(tool()).toHaveAttribute('aria-pressed', 'false')
    expect(onSplit).not.toHaveBeenCalled()
  })
})
