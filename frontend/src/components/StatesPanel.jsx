import { useRef, useState } from 'react'
import { AlertTriangle, Bookmark, FolderOpen, Loader2, Trash2 } from 'lucide-react'
import './StatesPanel.css'

/** "1 port", "3 ports": a count with a naively pluralized noun. */
function count(n, what) {
  return `${n} ${what}${n > 1 ? 's' : ''}`
}

/** One-line summary of what a saved state holds, joined with middle dots. */
function summaryText(s) {
  const bits = []
  if (s.simulation) {
    const isNonAnsys = s.simulator && s.simulator !== 'ansys'
    bits.push(isNonAnsys ? `${s.simulator} ${s.simulation}` : s.simulation)
  }
  if (s.mesh_rules) bits.push(count(s.mesh_rules, 'mesh rule'))
  if (s.merged) bits.push(`${s.merged} merged`)
  if (s.junction_wires) bits.push(count(s.junction_wires, 'JJ wire'))
  if (s.open_ends) bits.push(count(s.open_ends, 'open end'))
  if (s.ports) bits.push(count(s.ports, 'port'))
  if (s.region) bits.push('region')
  return bits.join(' · ')
}

/** Short local date and time for a Unix timestamp in seconds, or '' when there is none. */
function when(t) {
  if (!t) return ''
  const date = new Date(t * 1000)
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/**
 * Saved states of the loaded design, from `services/design_states.py`.
 *
 * A state is the design as set up for a simulation, with its geometry and every edit, plus the simulation settings.
 * States are kept next to the script, so Close and Clear saved data never remove them. Load restores one exactly, for
 * example to redo a simulation.
 *
 * @param {object} props
 * @param {Array<object>} props.states Saved states, each with `id`, `name`, `saved_at` (Unix seconds) and `summary`.
 * @param {string|null} props.busy The running action: 'save', `load:<id>`, or a falsy value when idle.
 * @param {string|null} props.error Error text to show under the list.
 * @param {(name: string) => Promise<boolean>} props.onSave Saves the current setup under a name; resolves true on success.
 * @param {(state: object) => void} props.onLoad Replaces the current setup with a state.
 * @param {(state: object) => void} props.onDelete Deletes a state.
 * @returns {JSX.Element} The panel.
 */
export default function StatesPanel({ states, busy, error, onSave, onLoad, onDelete }) {
  const [name, setName] = useState('')
  const inputRef = useRef(null)
  const save = (event) => {
    event.preventDefault()
    if (!name.trim()) {
      // Say what is missing instead of offering a Save button that does nothing.
      window.alert('Type a name for this state in the box next to Save first (e.g. "Q3D - fine claw mesh").')
      inputRef.current?.focus()
      return
    }
    onSave(name.trim()).then((ok) => ok && setName(''))
  }
  return (
    <section className="states-panel">
      <h3>
        Saved states <span className="muted">({states.length})</span>
      </h3>
      <form className="states-save" onSubmit={save}>
        <input
          ref={inputRef}
          type="text"
          value={name}
          placeholder="e.g. Q3D - fine claw mesh"
          aria-label="State name"
          disabled={!!busy}
          onChange={(event) => setName(event.target.value)}
        />
        <button type="submit" className="btn btn-small" disabled={!!busy}
          title="Save the design as set up now (edits, mesh rules, region) and the simulation settings">
          {busy === 'save' ? <Loader2 size={13} className="spin" /> : <Bookmark size={13} />} Save
        </button>
      </form>
      {states.length === 0 ? (
        <p className="hint">
          Save the design as set up for a simulation, to load it again later (e.g. to redo that sim). States are kept
          next to the script - Close and Clear saved data don&apos;t remove them.
        </p>
      ) : (
        <ul className="states-list">
          {states.map((s) => (
            <li key={s.id} className="states-item">
              <div className="states-item-head">
                <strong title={s.note || s.name}>{s.name}</strong>
                <span className="muted states-when">{when(s.saved_at)}</span>
              </div>
              <div className="states-item-sub">
                <span className="muted">{summaryText(s.summary || {})}</span>
                {s.script_changed && (
                  <span className="states-changed" title="The script has changed since this was saved: loading restores the geometry as it was then">
                    <AlertTriangle size={12} /> script changed
                  </span>
                )}
              </div>
              <div className="states-item-actions">
                <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => onLoad(s)}
                  aria-label={`Load ${s.name}`} title="Replace the current setup with this state (design and simulation settings)">
                  {busy === `load:${s.id}` ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />} Load
                </button>
                <button type="button" className="icon-btn" disabled={!!busy} onClick={() => onDelete(s)}
                  aria-label={`Delete ${s.name}`} title="Delete this saved state (its file next to the script)">
                  <Trash2 size={13} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="shape-error">{error}</p>}
    </section>
  )
}
