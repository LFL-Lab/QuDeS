import { useCallback } from 'react'

/**
 * Publishes the height of a sticky header as a CSS variable on its parent, so a second sticky row under it can start where the
 * header ends, also when the header wraps onto two lines.
 *
 * @example
 * const stickyTabs = useStickyOffset('--side-tabs-h')
 * return <div className="tabs" ref={stickyTabs}>...</div>
 *
 * @param {string} name The custom property to set, e.g. '--side-tabs-h'.
 * @returns {function(?Element): void} A ref callback for the header.
 */
export default function useStickyOffset(name) {
  return useCallback(
    (node) => {
      const parent = node?.parentElement
      if (!node || !parent) return undefined
      const apply = () => parent.style.setProperty(name, `${node.getBoundingClientRect().height}px`)
      apply()
      if (typeof ResizeObserver === 'undefined') return undefined
      const observer = new ResizeObserver(apply)
      observer.observe(node)
      return () => observer.disconnect()
    },
    [name],
  )
}
