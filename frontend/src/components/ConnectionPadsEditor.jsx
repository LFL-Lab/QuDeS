import { useState } from 'react'
import { ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react'
import {
  CROSS_ARMS, addPad, detailKeys, locationOf, locations, padAt, padKind, removePad, renamePad, setLocation, setPadOption,
} from '../utils/connectionPads.js'
import './ConnectionPadsEditor.css'

// Names of a pocket cell's horizontal (-1, 0, 1) and vertical (-1, 0, 1) position.
const WORDS = { '-1': 'left', 1: 'right' }
const HIGH = { '-1': 'bottom', 0: 'middle', 1: 'top' }
const cellName = ([across, up]) => `${up === 0 ? 'middle' : HIGH[up]} ${across === 0 ? 'center' : WORDS[across]}`

/**
 * Edits the connection pads of a Qiskit Metal qubit with clicks and boxes instead of a JSON dict.
 *
 * Each connector gets a pad. Clicking a corner of the pocket, or an arm of the cross, places it, and a box for each size
 * shows the default until it is changed. The raw dict stays editable as JSON too.
 *
 * @param {object} props
 * @param {object} props.spec the option's spec: `label`, `default` and `pad_defaults`.
 * @param {object|null} [props.value] the option's dict, {pad name: {options that differ from the defaults}}.
 * @param {(pads: object) => void} props.onChange gets the new dict.
 * @param {string} [props.component] the qubit's class name.
 */
export default function ConnectionPadsEditor({ spec, value, onChange, component = '' }) {
  const defaults = spec.pad_defaults ?? {}
  const kind = padKind(defaults)
  // TransmonPocket6 also puts pads in the middle of a side.
  const middle = /6$/.test(component)
  const pads = value === undefined || value === null ? spec.default ?? {} : value
  // { name, text, error } while a pad is being renamed.
  const [rename, setRename] = useState(null)
  // The pads whose sizes are shown.
  const [open, setOpen] = useState(() => new Set())
  const json = JSON.stringify(pads, null, 1)
  const [badJson, setBadJson] = useState(false)
  const places = locations(kind, middle)
  const details = detailKeys(defaults)

  const commitName = (name, text) => {
    const renamed = renamePad(pads, name, text.trim())
    if (renamed.error) {
      setRename({ name, text, error: renamed.error })
      return
    }
    setRename(null)
    if (renamed.pads !== pads) onChange(renamed.pads)
  }

  const toggleSizes = (name) => setOpen((current) => {
    const next = new Set(current)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    return next
  })

  const commitJson = (event) => {
    try {
      const parsed = JSON.parse(event.target.value)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a dict')
      setBadJson(false)
      if (JSON.stringify(parsed, null, 1) !== json) onChange(parsed)
    } catch {
      setBadJson(true)
    }
  }

  const cellRows = middle ? [1, 0, -1] : [1, -1]
  const cellColumns = middle ? [-1, 0, 1] : [-1, 1]

  return (
    <div className="lp-field cp" data-tour="param-connection_pads" role="group" aria-label="Connection pads">
      <span title={`${kind === 'cross' ? 'Each pad is a claw on one arm of the cross.' : 'Each pad is a connector on a corner of the pocket.'} The qubit has a pin for every pad.`}>
        {spec.label || 'Connection pads'} <span className="muted">({kind === 'cross' ? 'click an arm' : 'click a corner'})</span>
      </span>
      {Object.keys(pads).length === 0 && <p className="muted cp-none">No pads: the qubit has no pins yet.</p>}
      <div className="cp-list">
      {Object.entries(pads).map(([name, pad]) => {
        const here = locationOf(pad, kind, defaults)
        const editing = rename?.name === name ? rename : null
        return (
          <fieldset key={name} className={`cp-pad${open.has(name) ? ' wide' : ''}`} data-pad={name}>
            <div className="cp-head">
              <input
                className="sim-input cp-name"
                aria-label={`Name of pad ${name}`}
                value={editing ? editing.text : name}
                onChange={(e) => setRename({ name, text: e.target.value, error: null })}
                onBlur={() => {
                  if (editing) commitName(name, editing.text)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
              />
              <button type="button" className="icon-btn" aria-label={`Remove pad ${name}`} title="Remove this pad (and its pin)" onClick={() => onChange(removePad(pads, name))}>
                <Trash2 size={13} />
              </button>
            </div>
            {editing?.error && (
              <small className="lp-error" role="alert">
                {editing.error}
              </small>
            )}

            {kind === 'pocket' && (
              <div className={`cp-grid${middle ? ' three' : ''}`} role="group" aria-label={`Where pad ${name} is`}>
                {places.length > 0 &&
                  cellRows.flatMap((h) =>
                    cellColumns.map((w) => {
                      if (w === 0 && h === 0) return <span key={`${w}${h}`} className="cp-pocket" aria-hidden="true" />
                      const on = here[0] === w && here[1] === h
                      const other = !on && padAt(pads, kind, defaults, [w, h], name)
                      return (
                        <button
                          key={`${w}${h}`}
                          type="button"
                          className={`cp-cell${on ? ' on' : ''}${other ? ' taken' : ''}`}
                          aria-pressed={on}
                          aria-label={`Pad ${name}: ${cellName([w, h])}`}
                          title={other ? `${cellName([w, h])}: pad ${other} is there too` : cellName([w, h])}
                          onClick={() => onChange({ ...pads, [name]: setLocation(pad, kind, [w, h]) })}
                        >
                          {on ? name : other || ''}
                        </button>
                      )
                    }),
                  )}
              </div>
            )}

            {kind === 'cross' && (
              <div className="cp-arms" role="group" aria-label={`Where pad ${name} is`}>
                {CROSS_ARMS.map((arm) => {
                  const on = here === arm.angle
                  const other = !on && padAt(pads, kind, defaults, arm.angle, name)
                  return (
                    <button
                      key={arm.angle}
                      type="button"
                      className={`cp-arm cp-arm-${arm.label.toLowerCase()}${on ? ' on' : ''}${other ? ' taken' : ''}`}
                      aria-pressed={on}
                      aria-label={`Pad ${name}: ${arm.label.toLowerCase()} arm`}
                      title={other ? `${arm.label}: pad ${other} is there too` : `${arm.label} arm`}
                      onClick={() => onChange({ ...pads, [name]: setLocation(pad, kind, arm.angle) })}
                    >
                      {on ? name : other || arm.label[0]}
                    </button>
                  )
                })}
                <select
                  className="sim-input cp-type"
                  aria-label={`Connector type of pad ${name}`}
                  value={String(pad.connector_type ?? defaults.connector_type ?? '0')}
                  onChange={(e) => onChange({ ...pads, [name]: { ...pad, connector_type: e.target.value } })}
                >
                  <option value="0">claw</option>
                  <option value="1">gap</option>
                </select>
              </div>
            )}

            {details.length > 0 && (
              <>
                <button
                  type="button"
                  className="cp-sizes"
                  aria-expanded={open.has(name)}
                  onClick={() => toggleSizes(name)}
                >
                  {open.has(name) ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}Sizes
                </button>
                {open.has(name) && (
                  <div className="cp-fields">
                    {details.map((key) => (
                      <label key={key}>
                        <span>{key}</span>
                        <input
                          className="sim-input"
                          type="text"
                          aria-label={`Pad ${name} ${key}`}
                          value={pad[key] ?? ''}
                          placeholder={defaults[key] === null || defaults[key] === undefined ? 'as the other side' : String(defaults[key])}
                          onChange={(e) => onChange(setPadOption(pads, name, key, e.target.value))}
                        />
                      </label>
                    ))}
                  </div>
                )}
              </>
            )}
          </fieldset>
        )
      })}
      </div>
      <div className="cp-foot">
      <button type="button" className="btn btn-small cp-add" onClick={() => onChange(addPad(pads, kind, defaults, middle).pads)}>
        <Plus size={13} aria-hidden="true" /> Add a pad
      </button>
      <details className="cp-json">
        <summary>Edit as JSON</summary>
        <textarea
          key={json}
          className={`sim-input${badJson ? ' invalid' : ''}`}
          aria-label="Connection pads as JSON"
          rows={5}
          spellCheck={false}
          defaultValue={json}
          onBlur={commitJson}
        />
        {badJson && <small className="lp-error">Not a valid dict - the design keeps the last valid value.</small>}
      </details>
      </div>
    </div>
  )
}
