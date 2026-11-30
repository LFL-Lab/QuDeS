import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SplitHandle from './SplitHandle.jsx'
import { useSplit } from '../hooks/useSplit.js'

// The split bar between two stacked panes (SplitHandle.jsx + hooks/useSplit.js).
//
// - The bar is an ARIA "separator". Its value is the share of the column the UPPER pane holds, as a percentage
//   (aria-valuenow), between 15 and 85; with no remembered share (fraction null, "the page default") it has no value.
// - Dragging: a pointer-down on the bar starts a drag (the bar gets the "dragging" class and captures the pointer);
//   each pointer-move then reports (pointer y - parent top) / parent height to onChange; pointer-up or cancel ends it.
//   A parent with no height (not laid out yet) reports nothing.
// - Keys: ArrowDown grows the upper pane by 5 %, ArrowUp shrinks it; from the default the step starts at 55 %.
//   Other keys do nothing. Double-click resets to the default (onChange(null)).
// - useSplit(key) keeps the fraction per viewer in localStorage under `key`, clamped to 0.15..0.85; a broken
//   storage just means the split is not remembered.
// (SplitHandle.test.jsx covers the basic arrow keys, the reset and the clamping; this file the drag and the edges.)

function renderInParent(props) {
  const utils = render(
    <div data-testid="column">
      <SplitHandle onChange={vi.fn()} fraction={0.5} {...props} />
    </div>,
  )
  const parent = screen.getByTestId('column')
  parent.getBoundingClientRect = () => ({ top: 100, height: 400, left: 0, width: 300, bottom: 500, right: 300 })
  return { ...utils, bar: screen.getByRole('separator'), parent }
}

describe('SplitHandle dragging', () => {
  it('reports the pointer position as a share of the parent while dragging, and only then', () => {
    const onChange = vi.fn()
    const { bar } = renderInParent({ onChange })
    fireEvent.pointerMove(bar, { clientY: 300 })
    expect(onChange).not.toHaveBeenCalled() // no drag yet
    fireEvent.pointerDown(bar, { pointerId: 1 })
    expect(bar).toHaveClass('dragging')
    fireEvent.pointerMove(bar, { clientY: 300 })
    expect(onChange).toHaveBeenLastCalledWith(0.5) // (300 - 100) / 400
    fireEvent.pointerMove(bar, { clientY: 400 })
    expect(onChange).toHaveBeenLastCalledWith(0.75)
    fireEvent.pointerUp(bar)
    expect(bar).not.toHaveClass('dragging')
    fireEvent.pointerMove(bar, { clientY: 200 })
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('a canceled pointer ends the drag too', () => {
    const onChange = vi.fn()
    const { bar } = renderInParent({ onChange })
    fireEvent.pointerDown(bar)
    fireEvent.pointerCancel(bar)
    expect(bar).not.toHaveClass('dragging')
    fireEvent.pointerMove(bar, { clientY: 300 })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('captures the pointer so the drag continues outside the bar', () => {
    const { bar } = renderInParent({})
    bar.setPointerCapture = vi.fn()
    fireEvent.pointerDown(bar, { pointerId: 7 })
    expect(bar.setPointerCapture).toHaveBeenCalled()
  })

  it('reports nothing while the parent has no height', () => {
    const onChange = vi.fn()
    const { bar, parent } = renderInParent({ onChange })
    parent.getBoundingClientRect = () => ({ top: 0, height: 0 })
    fireEvent.pointerDown(bar)
    fireEvent.pointerMove(bar, { clientY: 50 })
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('SplitHandle keys and labels', () => {
  it('from the page default the arrow keys step from 55 %', () => {
    const onChange = vi.fn()
    render(<SplitHandle fraction={null} onChange={onChange} />)
    const bar = screen.getByRole('separator')
    expect(bar).not.toHaveAttribute('aria-valuenow')
    fireEvent.keyDown(bar, { key: 'ArrowDown' })
    expect(onChange.mock.calls[0][0]).toBeCloseTo(0.6)
    fireEvent.keyDown(bar, { key: 'ArrowUp' })
    expect(onChange.mock.calls[1][0]).toBeCloseTo(0.5)
  })

  it('ignores other keys', () => {
    const onChange = vi.fn()
    render(<SplitHandle fraction={0.5} onChange={onChange} />)
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'ArrowLeft' })
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('is a focusable horizontal separator from 15 to 85 with a label that can be named', () => {
    render(<SplitHandle fraction={0.5} onChange={() => {}} label="Resize the plots" />)
    const bar = screen.getByRole('separator', { name: 'Resize the plots' })
    expect(bar).toHaveAttribute('aria-orientation', 'horizontal')
    expect(bar).toHaveAttribute('aria-valuemin', '15')
    expect(bar).toHaveAttribute('aria-valuemax', '85')
    expect(bar).toHaveAttribute('tabindex', '0')
    expect(bar).toHaveAttribute('title', 'Drag to resize · double-click to reset')
  })

  it('has a default label', () => {
    render(<SplitHandle fraction={0.5} onChange={() => {}} />)
    expect(screen.getByRole('separator', { name: 'Resize the panes' })).toBeInTheDocument()
  })
})

describe('useSplit edges', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => vi.restoreAllMocks())

  it('clamps a too-small share up to 15 % and stores it as text', () => {
    const { result } = renderHook(() => useSplit('split.k'))
    act(() => result.current[1](0.01))
    expect(result.current[0]).toBe(0.15)
    expect(localStorage.getItem('split.k')).toBe('0.15')
  })

  it('keeps one remembered share per key', () => {
    localStorage.setItem('a', '0.3')
    localStorage.setItem('b', '0.7')
    expect(renderHook(() => useSplit('a')).result.current[0]).toBe(0.3)
    expect(renderHook(() => useSplit('b')).result.current[0]).toBe(0.7)
  })

  it('a stored value that is not a number is the default', () => {
    localStorage.setItem('k', 'wide')
    expect(renderHook(() => useSplit('k')).result.current[0]).toBeNull()
  })

  it('works without storage: nothing is remembered, but the share still changes', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const { result } = renderHook(() => useSplit('k'))
    expect(result.current[0]).toBeNull()
    act(() => result.current[1](0.4))
    expect(result.current[0]).toBe(0.4)
  })
})
