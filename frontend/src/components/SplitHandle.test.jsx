import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SplitHandle from './SplitHandle.jsx'
import { renderHook, act } from '@testing-library/react'
import { useSplit } from '../hooks/useSplit.js'

describe('SplitHandle', () => {
  it('moves with the arrow keys and resets on double-click', () => {
    const onChange = vi.fn()
    render(<SplitHandle fraction={0.5} onChange={onChange} />)
    const bar = screen.getByRole('separator')
    fireEvent.keyDown(bar, { key: 'ArrowDown' })
    expect(onChange).toHaveBeenLastCalledWith(0.55)
    fireEvent.keyDown(bar, { key: 'ArrowUp' })
    expect(onChange).toHaveBeenLastCalledWith(0.45)
    fireEvent.doubleClick(bar)
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it('reports its position as a percentage', () => {
    render(<SplitHandle fraction={0.4} onChange={() => {}} />)
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '40')
  })
})

describe('useSplit', () => {
  beforeEach(() => localStorage.clear())

  it('clamps, remembers and clears the fraction', () => {
    const first = renderHook(() => useSplit('k'))
    expect(first.result.current[0]).toBeNull()
    act(() => first.result.current[1](0.99))
    expect(first.result.current[0]).toBe(0.85)
    expect(renderHook(() => useSplit('k')).result.current[0]).toBe(0.85)
    act(() => first.result.current[1](null))
    expect(first.result.current[0]).toBeNull()
    expect(localStorage.getItem('k')).toBeNull()
  })

  it('ignores a stored value outside the range', () => {
    localStorage.setItem('k', '5')
    expect(renderHook(() => useSplit('k')).result.current[0]).toBeNull()
  })
})
