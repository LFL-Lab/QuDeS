import { useEffect, useLayoutEffect, useRef, useState } from 'react'

// Gap in pixels between the button and its popup, and the margin kept to the window edge.
const POPUP_GAP = 4
const WINDOW_MARGIN = 8

/**
 * Popup of a calculator button (the junction calculators, the resonator length calculator).
 *
 * The popup is fixed to the button because the side panel it sits in scrolls and would cut it off. The calculators
 * render it in a portal on document.body, since an ancestor with containment (a table that is a size container)
 * would otherwise become the box it is fixed to and clip it. It opens below the button, or above when there is no
 * room, and stays on screen. A pointer press outside the button and the popup, or Escape, closes it.
 *
 * @param {boolean} open Whether the popup is shown.
 * @param {function(boolean): void} setOpen State setter that opens or closes the popup.
 * @param {*} placeKey Placement is recomputed whenever this changes while the popup is open.
 * @returns {{ref: object, btnRef: object, popRef: object, pos: ?{top: number, left: number}}} `ref` goes on the
 *   element holding the button, `btnRef` on the button, `popRef` on the popup. The popup is placed at
 *   `pos`, which is null until it has been measured.
 */
export function useCalcPopup(open, setOpen, placeKey) {
  const ref = useRef(null)
  const btnRef = useRef(null)
  const popRef = useRef(null)
  const [pos, setPos] = useState(null)

  useLayoutEffect(() => {
    if (!open) return undefined
    const place = () => {
      const buttonRect = btnRef.current?.getBoundingClientRect()
      const popup = popRef.current
      if (!buttonRect || !popup) return
      const width = popup.offsetWidth
      const height = popup.offsetHeight
      const fitsBelow = buttonRect.bottom + POPUP_GAP + height <= window.innerHeight - WINDOW_MARGIN
      const top = fitsBelow ? buttonRect.bottom + POPUP_GAP : Math.max(WINDOW_MARGIN, buttonRect.top - POPUP_GAP - height)
      const left = Math.min(Math.max(WINDOW_MARGIN, buttonRect.right - width), window.innerWidth - width - WINDOW_MARGIN)
      setPos((current) => (current && current.top === top && current.left === left ? current : { top, left }))
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open, placeKey])

  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event) => {
      // The tour card counts as inside, so following a tutorial does not close the popup.
      const insideTour = event.target.closest?.('.tour-layer')
      const inside = ref.current?.contains(event.target) || popRef.current?.contains(event.target)
      if (!inside && !insideTour) setOpen(false)
    }
    const onKeyDown = (event) => event.key === 'Escape' && setOpen(false)
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, setOpen]) // setOpen is a state setter and never changes, so this runs when `open` does

  return { ref, btnRef, popRef, pos }
}

/**
 * Formats a calculator result to a number of decimals, dropping trailing zeros.
 *
 * @param {number} value The result.
 * @param {number} [decimals=4] Decimal places kept.
 * @returns {string} The number as text, or '-' when it is not finite.
 */
export const fmtResult = (value, decimals = 4) => (Number.isFinite(value) ? String(Number(value.toFixed(decimals))) : '-')
