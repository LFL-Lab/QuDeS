import { afterEach, describe, expect, it, vi } from 'vitest'
import { visibleInterval } from './visibleInterval'

const setHidden = (h) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('visibleInterval', () => {
  afterEach(() => {
    setHidden(false)
    vi.useRealTimers()
  })

  it('ticks while visible, skips while hidden, catches up once when shown', () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const stop = visibleInterval(fn, 1000)
    vi.advanceTimersByTime(2000)
    expect(fn).toHaveBeenCalledTimes(2)
    setHidden(true)
    vi.advanceTimersByTime(5000)
    expect(fn).toHaveBeenCalledTimes(2)
    setHidden(false)
    expect(fn).toHaveBeenCalledTimes(3)
    stop()
    vi.advanceTimersByTime(5000)
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('no catch-up tick when nothing was missed', () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const stop = visibleInterval(fn, 1000)
    setHidden(true)
    setHidden(false)
    expect(fn).not.toHaveBeenCalled()
    stop()
  })
})
