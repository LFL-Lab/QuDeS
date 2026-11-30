import { useState } from 'react'
import { Loader2, Trash2 } from 'lucide-react'
import './JunctionPanel.css'

/** A positive number cell (zero too with `allowZero`), committed on blur or Enter. */
function NumberCell({ value, onCommit, label, disabled, allowZero }) {
  const [text, setText] = useState(String(value))
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(String(value))
  }
  function commit() {
    const number = Number(text)
    const inRange = allowZero ? number >= 0 : number > 0
    if (text.trim() !== '' && Number.isFinite(number) && inRange && number !== value) onCommit(number)
    else setText(String(value))
  }
  return (
    <input
      className="jj-num"
      type="number"
      min="0"
      step="any"
      value={text}
      aria-label={label}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  )
}

/**
 * The open ends of the Model & GDS tab: ground-plane cutouts next to picked metal edges.
 *
 * A CPW cut by the simulation region would otherwise be shorted to the region's extra ground; an open end makes it end
 * open instead. Only the Ansys model changes (backend services/open_ends.py). The gap an open end makes is picked with
 * the Gap tool and fine-meshed like any gap (backend services/virtual_shapes.py).
 *
 * @param {object} props
 * @param {{ id: string, name: string, length_um: number, margin_um: number }[]} props.ends The open ends.
 * @param {boolean} props.busy Disables the controls while the model is updated.
 * @param {string|null} props.error An error to show under the table.
 * @param {(ends: object[]) => void} props.onChange Receives the edited open ends.
 * @param {string|null} props.highlight The open end highlighted in the viewer.
 * @param {(id: string|null) => void} props.onHighlight Sets the highlighted open end.
 * @param {boolean} props.active Whether the Open to ground tool is active in the viewer.
 */
export default function OpenEndsPanel({ ends, busy, error, onChange, highlight, onHighlight, active }) {
  const set = (id, patch) => onChange(ends.map((e) => (e.id === id ? { ...e, ...patch } : e)))
  return (
    <div className="jj-panel jj-section" data-tour="open-ends-panel">
      <div className="jj-panel-head">
        <p className="sim-hint">
          {active
            ? 'Click a metal edge in the viewer - e.g. the end of a CPW trace at the region cut, which the extra ground plane would otherwise short.'
            : 'Use the Open to ground tool (O) in the viewer and click a metal edge.'}
        </p>
        {busy && <Loader2 size={14} className="spin" />}
      </div>
      {ends.length > 0 && (
        <div className="jj-table-scroll">
          <table className="jj-table">
            <thead>
              <tr>
                <th>Name</th>
                <th title="How far the cutout reaches out from the edge">Length (µm)</th>
                <th title="How far the cutout extends past the edge on each side">Side margin (µm)</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {ends.map((o) => (
                <tr
                  key={o.id}
                  data-tour="open-end-row"
                  className={highlight === o.id ? 'highlight' : ''}
                  onMouseEnter={() => onHighlight(o.id)}
                  onMouseLeave={() => onHighlight(null)}
                >
                  <td data-tour="open-end-name">{o.name}</td>
                  <td>
                    <NumberCell value={o.length_um} label="Open-end length" disabled={!!busy}
                      onCommit={(v) => set(o.id, { length_um: v })} />
                  </td>
                  <td>
                    <NumberCell value={o.margin_um} label="Open-end side margin" disabled={!!busy} allowZero
                      onCommit={(v) => set(o.id, { margin_um: v })} />
                  </td>
                  <td>
                    <button type="button" className="icon-btn" disabled={!!busy} aria-label={`Delete ${o.name}`}
                      title="Remove this open end" onClick={() => onChange(ends.filter((e) => e.id !== o.id))}>
                      <Trash2 size={13} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">
        The red dashed box is removed from the ground plane only (never metal), and only in the Ansys model. It starts
        sized to the gap next to the edge; change the length or side margin here. To fine-mesh the gap it makes, pick it
        with the Gap tool (it is listed there as &quot;open end&quot;) and press Fine mesh.
      </p>
      {error && <p className="shape-error">{error}</p>}
    </div>
  )
}
