import { useCallback, useEffect, useState } from 'react'

/**
 * Tells whether an element is narrower than a width, measured on the element itself with a ResizeObserver.
 *
 * A page then lays out by the room it really gets: the window minus the sidebar, the Modules list and the assistant
 * drawer when it is open. A media query only sees the window. A CSS size container would do this too, but it would
 * also become the box that the page's position: fixed dialogs are placed in.
 *
 * @example
 * const [ref, narrow] = useNarrow(760)
 * return <div ref={ref} className={'qz-page' + (narrow ? ' is-narrow' : '')}>...</div>
 *
 * @param {number} px Width in pixels below which the element counts as narrow.
 * @returns {[function(?Element): void, boolean]} A ref callback for the element, and whether it is narrow.
 */
export default function useNarrow(px) {
  const [element, setElement] = useState(null)
  const [narrow, setNarrow] = useState(false)
  const ref = useCallback((node) => setElement(node), [])
  useEffect(() => {
    if (!element) return undefined
    const check = (width) => setNarrow(width > 0 && width < px)
    check(element.getBoundingClientRect?.().width ?? 0)
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => check(entries[0]?.contentRect?.width ?? 0))
    observer.observe(element)
    return () => observer.disconnect()
  }, [element, px])
  return [ref, narrow]
}
