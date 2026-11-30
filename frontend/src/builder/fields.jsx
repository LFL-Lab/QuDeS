import { useEffect, useRef, useState } from 'react'
import { isFlipChip, LAYER_CHOICES, layerLabel } from '../sketch/model.js'

/**
 * A text field for the builder's formulas and numbers.
 *
 * Typing previews the result live through `onDraft`, which is not undoable. Leaving the field or pressing Enter commits
 * the text as one undo step through `onCommit`. Escape puts the old text back.
 *
 * @param {object} props
 * @param {string | number} props.value the committed value
 * @param {(text: string, reverted?: boolean) => void} [props.onDraft] called on each keystroke, and with the old text
 *   and true when Escape reverts it
 * @param {(text: string) => void} [props.onCommit] called with the text when it is committed and has changed
 * @param {boolean} [props.disabled]
 * @param {string} [props.title]
 * @param {string} [props.className='sim-input']
 * @param {string} [props.ariaLabel]
 * @param {string} [props.type='text'] the input type
 * @param {string | number} [props.width] CSS width of the field
 */
export function DraftField({ value, onDraft, onCommit, disabled, title, className = 'sim-input', ariaLabel, type = 'text', width }) {
  const [text, setText] = useState(String(value ?? ''))
  const editing = useRef(false)
  const original = useRef(String(value ?? ''))

  // Follow the definition while the field is not being edited (a drag, an undo, another selection).
  useEffect(() => {
    if (!editing.current) {
      setText(String(value ?? ''))
      original.current = String(value ?? '')
    }
  }, [value])

  const finish = (commit) => {
    if (!editing.current) return
    editing.current = false
    if (!commit) {
      setText(original.current)
      onDraft?.(original.current, true)
      return
    }
    if (text !== original.current) onCommit?.(text)
  }

  return (
    <input
      className={className}
      type={type}
      step={type === 'number' ? 'any' : undefined}
      value={text}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      style={width ? { width } : undefined}
      spellCheck={false}
      onFocus={() => {
        editing.current = true
        original.current = String(value ?? '')
      }}
      onChange={(e) => {
        editing.current = true
        setText(e.target.value)
        onDraft?.(e.target.value)
      }}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          finish(true)
          e.currentTarget.blur()
        } else if (e.key === 'Escape') {
          finish(false)
          e.currentTarget.blur()
        }
      }}
    />
  )
}

// Up to this many picked options are named on the button; more are counted instead.
const MAX_NAMED_PICKS = 2

/** The button text of a MultiPick: the placeholder, the picked options' names, or how many are picked. */
function pickSummary(picked, placeholder) {
  if (picked.length === 0) return placeholder
  if (picked.length <= MAX_NAMED_PICKS) return picked.map((o) => o.short ?? o.label).join(', ')
  return `${picked.length} sizes`
}

/**
 * A dropdown of checkboxes for picking several options at once.
 *
 * @param {object} props
 * @param {Array<{key: string, label: string, short?: string}>} props.options the choices; `short` names one on the button
 * @param {string[]} props.chosen the picked keys
 * @param {(keys: string[]) => void} props.onChange called with the new picked keys
 * @param {string} props.placeholder button text when nothing is picked
 * @param {string} props.ariaLabel accessible name of the button and the list
 * @param {{label: string, run: (keys: string[]) => void} | null} [props.action=null] adds a button under the list that
 *   runs on the picked keys and closes the list
 * @param {string} [props.className='']
 */
export function MultiPick({ options, chosen, onChange, placeholder, ariaLabel, action = null, className = '' }) {
  const [open, setOpen] = useState(false)
  const box = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const closeOnClickAway = (e) => {
      if (box.current && !box.current.contains(e.target)) setOpen(false)
    }
    const closeOnEscape = (e) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', closeOnClickAway)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('mousedown', closeOnClickAway)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])
  const picked = options.filter((o) => chosen.includes(o.key))
  const summary = pickSummary(picked, placeholder)
  const toggle = (key) => {
    if (chosen.includes(key)) onChange(chosen.filter((k) => k !== key))
    else onChange([...chosen, key])
  }
  return (
    <div className={`multi-pick ${className}`} ref={box}>
      <button type="button" className="sim-input multi-pick-button" aria-label={ariaLabel} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={picked.length ? undefined : 'muted'}>{summary}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="multi-pick-list" role="listbox" aria-multiselectable="true" aria-label={ariaLabel}>
          {options.map((o) => (
            <label key={o.key} className="multi-pick-item">
              <input type="checkbox" checked={chosen.includes(o.key)} onChange={() => toggle(o.key)} />
              <span>{o.label}</span>
            </label>
          ))}
          {action && (
            <div className="multi-pick-foot">
              <button
                type="button"
                className="btn btn-small btn-primary"
                disabled={!chosen.length}
                onClick={() => {
                  action.run(chosen)
                  setOpen(false)
                }}
              >
                {action.label}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * The options of a layer select.
 *
 * A one-chip component offers metal, gap and helper. A component that spans both chips of a flip-chip stack offers each
 * chip's metal and gap, then helper.
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 */
export function LayerOptions({ defn }) {
  const flip = isFlipChip(defn)
  const option = (layer) => (
    <option key={layer.id} value={layer.id} title={layer.title}>
      {layerLabel(layer.id, flip)}
    </option>
  )
  if (!flip) return <>{LAYER_CHOICES.filter((layer) => layer.face === 'own').map(option)}</>
  return (
    <>
      <optgroup label="Chip it is placed on">{LAYER_CHOICES.filter((layer) => layer.face === 'own' && layer.id !== 'helper').map(option)}</optgroup>
      <optgroup label="Facing chip">{LAYER_CHOICES.filter((layer) => layer.face === 'facing').map(option)}</optgroup>
      {option(LAYER_CHOICES.find((layer) => layer.id === 'helper'))}
    </>
  )
}
