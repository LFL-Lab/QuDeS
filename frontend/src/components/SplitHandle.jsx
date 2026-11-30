import { useState } from 'react'
import './SplitHandle.css'

const KEY_STEP = 0.05 // fraction of the column moved by one arrow-key press
const DEFAULT_FRACTION = 0.55 // the starting point for arrow keys while no fraction is set

/**
 * A horizontal bar between two stacked panes that sets how much of the column the upper pane gets.
 *
 * Drag it or press the up and down arrow keys to resize; double-click resets it. The fraction itself is kept by
 * `hooks/useSplit.js`.
 *
 * @param {object} props
 * @param {number|null} props.fraction share of the column given to the upper pane (0 to 1), or null for the default.
 * @param {(fraction: number|null) => void} props.onChange receives the new fraction, or null on reset.
 * @param {string} [props.label] accessible name of the separator.
 */
export default function SplitHandle({ fraction, onChange, label = 'Resize the panes' }) {
  const [dragging, setDragging] = useState(false)

  function move(event, bar) {
    const parentBox = bar.parentElement.getBoundingClientRect()
    if (parentBox.height > 0) onChange((event.clientY - parentBox.top) / parentBox.height)
  }

  function handleKeyDown(event) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const current = fraction ?? DEFAULT_FRACTION
    onChange(current + (event.key === 'ArrowDown' ? KEY_STEP : -KEY_STEP))
  }

  return (
    <div
      className={'split-handle' + (dragging ? ' dragging' : '')}
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={15}
      aria-valuemax={85}
      aria-valuenow={fraction === null ? undefined : Math.round(fraction * 100)}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture?.(e.pointerId)
        setDragging(true)
      }}
      onPointerMove={(e) => dragging && move(e, e.currentTarget)}
      onPointerUp={() => setDragging(false)}
      onPointerCancel={() => setDragging(false)}
      onDoubleClick={() => onChange(null)}
      onKeyDown={handleKeyDown}
    >
      <span className="split-grip" />
    </div>
  )
}
