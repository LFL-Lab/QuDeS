// Where to put the coach card relative to the highlighted element.
const GAP = 14 // pixels between the card and the element
const MARGIN = 12 // pixels kept between the card and the viewport edge

const clamp = (value, low, high) => Math.max(low, Math.min(value, high))

/**
 * Places the coach card next to the highlighted element, kept fully inside the viewport.
 *
 * @param {?{left: number, top: number, right: number, bottom: number, width: number, height: number}} rect The
 *   target's viewport rectangle, or null to center the card.
 * @param {{width: number, height: number}} card The card's size in pixels.
 * @param {{width: number, height: number}} view The viewport's size in pixels.
 * @param {'auto'|'top'|'bottom'|'left'|'right'} [pref='auto'] The preferred side. Another side is used when the
 *   card does not fit there.
 * @returns {{left: number, top: number, side: string}} The card's position, and the side of the element it is on
 *   ('center' when there is no rectangle).
 */
export function placeCard(rect, card, view, pref = 'auto') {
  if (!rect) {
    return { left: (view.width - card.width) / 2, top: Math.max(MARGIN, (view.height - card.height) / 3), side: 'center' }
  }
  const room = {
    right: view.width - rect.right - GAP - MARGIN,
    left: rect.left - GAP - MARGIN,
    bottom: view.height - rect.bottom - GAP - MARGIN,
    top: rect.top - GAP - MARGIN,
  }
  const need = { right: card.width, left: card.width, bottom: card.height, top: card.height }
  const fits = (candidate) => room[candidate] >= need[candidate]
  let side = pref
  if (side === 'auto' || !fits(side)) {
    const order = ['right', 'left', 'bottom', 'top']
    // The first side with room wins. When none has, take the one that is closest to fitting.
    side = order.find(fits) || order.sort((a, b) => room[b] / need[b] - room[a] / need[a])[0]
  }
  let left
  let top
  if (side === 'right' || side === 'left') {
    left = side === 'right' ? rect.right + GAP : rect.left - GAP - card.width
    top = rect.top + rect.height / 2 - card.height / 2
  } else {
    top = side === 'bottom' ? rect.bottom + GAP : rect.top - GAP - card.height
    left = rect.left + rect.width / 2 - card.width / 2
  }
  // Nothing fits for a huge target such as the whole canvas, so float over its inner corner.
  if (!fits(side)) {
    left = rect.right - card.width - GAP
    top = rect.bottom - card.height - GAP
  }
  return {
    left: clamp(left, MARGIN, Math.max(MARGIN, view.width - card.width - MARGIN)),
    top: clamp(top, MARGIN, Math.max(MARGIN, view.height - card.height - MARGIN)),
    side,
  }
}
