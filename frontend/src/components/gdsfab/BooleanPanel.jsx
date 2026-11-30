import { useEffect, useState } from 'react'
import { layerLabel } from '../../gdsfab/layers.js'

// The operations offered. `two` marks those that take a second layer B.
const OPS = [
  { id: 'and', label: 'A AND B (overlap)', two: true },
  { id: 'or', label: 'A OR B (union)', two: true },
  { id: 'xor', label: 'A XOR B (not shared)', two: true },
  { id: 'not', label: 'A NOT B (A minus B)', two: true },
  { id: 'size', label: 'Size A (grow / shrink)', two: false },
  { id: 'merge', label: 'Merge A (union touching)', two: false },
]

/**
 * Boolean operations between layers, over the whole hierarchy below the cell being edited.
 *
 * The result goes to a target layer, an existing one or any new "layer/datatype". It replaces what that layer holds
 * unless the add option is on.
 *
 * @param {object} props
 * @param {Array<{key: string}>} props.layers Layers of the library, keyed "layer/datatype".
 * @param {(request: object) => void} props.onRun Runs the operation with `{ a, b, op, target, amount, replace }`;
 *   `amount` is the grow or shrink distance in um.
 * @param {boolean} props.busy True while an edit runs.
 * @returns {JSX.Element} The panel.
 */
export default function BooleanPanel({ layers, onRun, busy }) {
  const keys = layers.map((l) => l.key)
  const [f, setF] = useState({ a: '', b: '', op: 'and', target: '', amount: '0.5', replace: true })
  const op = OPS.find((o) => o.id === f.op)

  useEffect(() => {
    // Keep the pickers on layers that exist.
    setF((cur) => {
      const a = keys.includes(cur.a) ? cur.a : keys[0] || ''
      // B starts on a layer other than A, because a layer ANDed with itself is never what was meant.
      const keepB = keys.includes(cur.b) && (cur.b !== a || keys.length < 2)
      const b = keepB ? cur.b : keys.find((k) => k !== a) || a
      return { ...cur, a, b }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys.join('|')])

  const target = f.target.trim()
  const validTarget = /^\d+\/\d+$/.test(target)
  const run = () => {
    const amount = f.op === 'size' ? Number(f.amount) || 0 : 0
    onRun({ a: f.a, b: op.two ? f.b : null, op: f.op, target, amount, replace: f.replace })
  }

  return (
    <section className="gf-panel" aria-label="Boolean operations">
      <div className="gf-panel-head"><h3>Boolean</h3></div>
      <label className="gf-field">Layer A
        <select className="gf-in" data-tour="gdsfab-bool-a" value={f.a} onChange={(e) => setF({ ...f, a: e.target.value })}>
          {layers.map((l) => <option key={l.key} value={l.key}>{layerLabel(l)}</option>)}
        </select>
      </label>
      <label className="gf-field">Operation
        <select className="gf-in" data-tour="gdsfab-bool-op" value={f.op} onChange={(e) => setF({ ...f, op: e.target.value })}>
          {OPS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
      </label>
      {op.two && (
        <label className="gf-field">Layer B
          <select className="gf-in" data-tour="gdsfab-bool-b" value={f.b} onChange={(e) => setF({ ...f, b: e.target.value })}>
            {layers.map((l) => <option key={l.key} value={l.key}>{layerLabel(l)}</option>)}
          </select>
        </label>
      )}
      {f.op === 'size' && (
        <label className="gf-field">Amount (um, negative shrinks)
          <input className="gf-in" data-tour="gdsfab-bool-amount" type="number" step="any" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
        </label>
      )}
      <label className="gf-field">Result layer (layer/datatype)
        <input className="gf-in" data-tour="gdsfab-bool-target" list="gf-target-layers" placeholder="e.g. 7/0" value={f.target} onChange={(e) => setF({ ...f, target: e.target.value })} />
        <datalist id="gf-target-layers">{keys.map((k) => <option key={k} value={k} />)}</datalist>
      </label>
      <label className="gf-check">
        <input type="checkbox" checked={!f.replace} onChange={(e) => setF({ ...f, replace: !e.target.checked })} /> Add to the result layer instead of replacing it
      </label>
      <div className="gf-row">
        <button type="button" className="gf-btn primary" disabled={busy || !f.a || (op.two && !f.b) || !validTarget}
          onClick={run}>
          Run
        </button>
        {!validTarget && target !== '' && <span className="muted">Use the form 7/0</span>}
      </div>
    </section>
  )
}
