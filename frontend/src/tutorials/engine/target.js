// Finding the element a tutorial step points at.
//
// A target "spec" is plain data so tutorial definitions stay JSON-like. The media-capture script reads them in Node
// too.
//   'css selector'                       the first visible match
//   { sel, text, exact, nth }            ... whose text, aria-label or title contains `text`
//   [spec, spec, ...]                    the first spec that matches wins, so later ones are fallbacks

const normalize = (text) => (text || '').replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * Tells whether an element is on the page and not hidden.
 *
 * @param {?Element} element The element.
 * @returns {boolean} True when it is connected and visible.
 */
export function isVisible(element) {
  if (!element || !element.isConnected) return false
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ checkVisibilityCSS: true })
  }
  // jsdom has no layout, so fall back to the style and attribute checks that do work.
  for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
    if (node.hidden) return false
    const style = getComputedStyle(node)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

function labelOf(element) {
  return (
    normalize(element.textContent) + ' ' + normalize(element.getAttribute('aria-label')) + ' ' + normalize(element.getAttribute('title'))
  )
}

// The visible elements one spec matches, and the index of the one it asks for. A selector that is not valid matches
// nothing.
function candidates(spec, root) {
  const { sel, text, exact, nth } = typeof spec === 'string' ? { sel: spec } : spec
  let elements
  try {
    elements = [...root.querySelectorAll(sel)]
  } catch {
    return { els: [], nth: 0 }
  }
  elements = elements.filter(isVisible)
  if (text != null) {
    const wanted = normalize(text)
    elements = elements.filter((element) => {
      if (!exact) return labelOf(element).includes(wanted)
      return normalize(element.textContent) === wanted || normalize(element.getAttribute('aria-label')) === wanted
    })
  }
  return { els: elements, nth: nth || 0 }
}

/**
 * The first visible element for a spec.
 *
 * @param {string|object|Array} spec The target spec, as described at the top of this file.
 * @param {ParentNode} [root=document] Where to search.
 * @returns {?Element} The element, or null.
 */
export function resolveTarget(spec, root = document) {
  if (!spec) return null
  for (const single of Array.isArray(spec) ? spec : [spec]) {
    const { els, nth } = candidates(single, root)
    if (els[nth]) return els[nth]
  }
  return null
}

/**
 * Every visible element matching a spec, used to count list rows.
 *
 * @param {string|object|Array} spec The target spec.
 * @param {ParentNode} [root=document] Where to search.
 * @returns {Element[]} The matches.
 */
export function resolveAll(spec, root = document) {
  if (!spec) return []
  const matches = []
  for (const single of Array.isArray(spec) ? spec : [spec]) matches.push(...candidates(single, root).els)
  return matches
}

/**
 * Tells whether a node, such as an event target, lies inside an element matching a spec.
 *
 * @param {?Node} node The node.
 * @param {string|object|Array} spec The target spec.
 * @param {ParentNode} [root=document] Where to search.
 * @returns {boolean} True when the node is a match or inside one.
 */
export function insideTarget(node, spec, root = document) {
  if (!node || !spec) return false
  return resolveAll(spec, root).some((element) => element === node || element.contains(node))
}
