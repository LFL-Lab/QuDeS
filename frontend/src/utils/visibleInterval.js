/**
 * A setInterval that does not tick while the browser tab is hidden.
 *
 * A background tab polls nothing. When the tab is shown again after a missed tick, `fn` runs once right away so what
 * it shows is fresh.
 *
 * @param {function(): void} fn The callback.
 * @param {number} ms The interval (ms).
 * @returns {function(): void} Stops the interval.
 */
export function visibleInterval(fn, ms) {
  const hasDocument = () => typeof document !== 'undefined'
  const hidden = () => hasDocument() && document.visibilityState === 'hidden'
  let missed = false
  const id = setInterval(() => {
    if (hidden()) {
      missed = true
      return
    }
    fn()
  }, ms)
  const onShow = () => {
    if (!hidden() && missed) {
      missed = false
      fn()
    }
  }
  if (hasDocument()) document.addEventListener('visibilitychange', onShow)
  return () => {
    clearInterval(id)
    if (hasDocument()) document.removeEventListener('visibilitychange', onShow)
  }
}
