// Brings a step's target into view without leaving a heading or a line of text cut in half at the top of its scroll area.
// After the plain scroll, the block that the top edge cuts (a section heading, a label, the first line of a hint) is
// either shown whole, when the target stays in view, or scrolled out whole.

const MAX_ADJUSTMENTS = 3
const STICK_SLACK_PX = 12

/**
 * How far to scroll so that a block cut by the top edge is no longer cut, in pixels (positive scrolls the content up, that
 * is further down the page). All values are viewport coordinates.
 *
 * Showing the block whole is preferred: the content moves down by `visibleTop - blockTop`, which is allowed while the target's
 * bottom stays above `limitBottom`. Otherwise the block is scrolled out whole, which is allowed while the target's top stays
 * below `limitTop`. Returns 0 when the block is not cut or neither choice keeps the target in view.
 *
 * @param {{blockTop: number, blockBottom: number, visibleTop: number, targetTop: number, targetBottom: number,
 *   limitTop: number, limitBottom: number}} geometry
 * @returns {number}
 */
export function adjustToBlock({ blockTop, blockBottom, visibleTop, targetTop, targetBottom, limitTop, limitBottom }) {
  if (!(blockTop < visibleTop - 0.5 && blockBottom > visibleTop + 0.5)) return 0
  const reveal = visibleTop - blockTop
  if (targetBottom + reveal <= limitBottom) return -reveal
  const hide = blockBottom - visibleTop
  if (targetTop - hide >= limitTop) return hide
  return 0
}

function isScrollable(element) {
  const style = getComputedStyle(element)
  return /(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1
}

function scrollParent(element) {
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    if (isScrollable(node)) return node
  }
  return null
}

const px = (value) => {
  const n = parseFloat(value)
  return Number.isFinite(n) ? n : 0
}

// The bottom edge of what is pinned to the top of the scroll area: the sticky bars that are stuck against it.
function stuckBottom(container, containerTop) {
  let bottom = containerTop
  for (const element of container.querySelectorAll('*')) {
    const style = getComputedStyle(element)
    if (style.position !== 'sticky' || style.top === 'auto') continue
    const rect = element.getBoundingClientRect()
    if (rect.height === 0 || rect.width === 0) continue
    // The bar sits against the top edge: stuck there, or in its place at the start of the content (a container's border and padding
    // shift where a sticky box comes to rest by a few pixels).
    if (rect.top <= containerTop + Math.max(parseFloat(style.top) || 0, 0) + STICK_SLACK_PX && rect.bottom > bottom) bottom = rect.bottom
  }
  return bottom
}

// The block (not inline) element that the point just under the pinned bars falls on.
function blockAt(container, visibleTop, containerRect) {
  const x = containerRect.left + containerRect.width / 2
  let element = document.elementFromPoint(x, visibleTop + 2)
  if (!element || element === container || !container.contains(element)) return null
  while (element !== container && getComputedStyle(element).display.startsWith('inline')) element = element.parentElement
  return element === container ? null : element
}

/**
 * Scrolls `target` into view, then moves the scroll position so that no block is cut by the top edge of the scroll area
 * (below its pinned bars) or, where that is not possible, so that the cut block is out of view whole.
 *
 * @param {Element} target
 */
export function scrollTargetIntoView(target) {
  target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  settleColumns(target)
  const container = scrollParent(target)
  if (!container) return
  for (let i = 0; i < MAX_ADJUSTMENTS; i += 1) {
    const containerRect = container.getBoundingClientRect()
    const style = getComputedStyle(container)
    const visibleTop = stuckBottom(container, containerRect.top)
    const block = blockAt(container, visibleTop, containerRect)
    if (!block || block.contains(target)) return
    const blockRect = block.getBoundingClientRect()
    if (blockRect.height > container.clientHeight / 2) return
    const targetRect = target.getBoundingClientRect()
    const delta = adjustToBlock({
      blockTop: blockRect.top,
      blockBottom: blockRect.bottom,
      visibleTop,
      targetTop: targetRect.top,
      targetBottom: targetRect.bottom,
      limitTop: Math.max(visibleTop, containerRect.top + px(style.scrollPaddingTop)),
      limitBottom: containerRect.bottom - px(style.scrollPaddingBottom),
    })
    if (delta === 0) return
    container.scrollTop += delta
  }
}

function scrollParentX(element) {
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 1) return node
  }
  return null
}

// The right edge of the columns that are pinned to the left of the scroll area (the sticky name column of a table).
function stuckRight(container, containerLeft) {
  let right = containerLeft
  for (const element of container.querySelectorAll('td, th')) {
    const style = getComputedStyle(element)
    if (style.position !== 'sticky' || style.left === 'auto') continue
    const rect = element.getBoundingClientRect()
    if (rect.width === 0) continue
    if (rect.left <= containerLeft + Math.max(parseFloat(style.left) || 0, 0) + STICK_SLACK_PX && rect.right > right) right = rect.right
  }
  return right
}

// The same for a table that scrolls sideways: a column cut by the pinned name column is shown whole or scrolled out whole.
function settleColumns(target) {
  const container = scrollParentX(target)
  if (!container) return
  for (let i = 0; i < MAX_ADJUSTMENTS; i += 1) {
    const containerRect = container.getBoundingClientRect()
    const style = getComputedStyle(container)
    const visibleLeft = stuckRight(container, containerRect.left)
    if (visibleLeft <= containerRect.left) return
    const targetRect = target.getBoundingClientRect()
    const at = document.elementFromPoint(visibleLeft + 2, targetRect.top + targetRect.height / 2)
    const cell = at && container.contains(at) ? at.closest('td, th') : null
    if (!cell || cell.contains(target)) return
    const cellRect = cell.getBoundingClientRect()
    const delta = adjustToBlock({
      blockTop: cellRect.left,
      blockBottom: cellRect.right,
      visibleTop: visibleLeft,
      targetTop: targetRect.left,
      targetBottom: targetRect.right,
      limitTop: Math.max(visibleLeft, containerRect.left + px(style.scrollPaddingLeft)),
      limitBottom: containerRect.right,
    })
    if (delta === 0) return
    container.scrollLeft += delta
  }
}

/**
 * Scrolls the side columns that do not hold the target back to their top, so a heading is not left half hidden there.
 *
 * A target in a floating popup (`data-floating`, rendered on document.body and placed at its button) leaves every
 * column alone: the popup's button sits in one of them, and scrolling that column would carry the popup away.
 *
 * @param {Element} target
 */
export function resetOtherColumns(target) {
  if (target.closest?.('[data-floating]')) return
  for (const column of document.querySelectorAll('[data-scroll-home]')) {
    if (!column.contains(target) && column.scrollTop > 0) column.scrollTop = 0
  }
}
