import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import useNarrow from './useNarrow.js'

let observers = []
class FakeRO {
  constructor(cb) { this.cb = cb; observers.push(this) }
  observe() {}
  disconnect() { this.gone = true }
}

function Probe({ px }) {
  const [ref, narrow] = useNarrow(px)
  return <div ref={ref} data-testid="box" className={narrow ? 'is-narrow' : ''} />
}

describe('useNarrow', () => {
  afterEach(() => {
    observers = []
    vi.unstubAllGlobals()
  })

  it('says narrow when the element itself is narrower than the threshold, and follows its resizes', () => {
    vi.stubGlobal('ResizeObserver', FakeRO)
    const { getByTestId, unmount } = render(<Probe px={760} />)
    const box = getByTestId('box')
    act(() => observers[0].cb([{ contentRect: { width: 600 } }]))
    expect(box).toHaveClass('is-narrow')
    act(() => observers[0].cb([{ contentRect: { width: 1000 } }]))
    expect(box).not.toHaveClass('is-narrow')
    unmount()
    expect(observers[0].gone).toBe(true)
  })

  it('an element not laid out yet (width 0) is not called narrow', () => {
    vi.stubGlobal('ResizeObserver', FakeRO)
    const { getByTestId } = render(<Probe px={760} />)
    act(() => observers[0].cb([{ contentRect: { width: 0 } }]))
    expect(getByTestId('box')).not.toHaveClass('is-narrow')
  })
})
