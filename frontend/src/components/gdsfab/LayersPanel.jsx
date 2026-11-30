import { useEffect, useState } from 'react'
import { Eye, EyeOff, Plus, Trash2 } from 'lucide-react'

// Purposes offered for a layer; '' means none.
const PURPOSES = ['', 'drawing', 'label', 'pin', 'blockage', 'boundary', 'fill', 'pad', 'info', 'marker', 'etch', 'liftoff']

/** A layer's free properties as editable `{ k, v }` rows. */
const toRows = (extra) => Object.entries(extra || {}).map(([k, v]) => ({ k, v: String(v) }))

/**
 * The layer list with add and delete, and the metadata of the chosen layer.
 *
 * Each list row shows visibility, color, layer/datatype, name and shape count. The metadata is the name, color,
 * purpose, material, thickness, description and any number of free key/value pairs. GDS itself has no place for it,
 * so it is kept next to the GDS file and also written as a KLayout .lyp.
 *
 * @param {object} props
 * @param {Array<object>} props.layers Layers with `key` ("layer/datatype"), `layer`, `datatype`, `shapes` and metadata.
 * @param {object} props.visible Visibility by layer key; a missing key means visible.
 * @param {(visible: object) => void} props.setVisible Sets the visibility map.
 * @param {string|null} props.active Key of the chosen layer.
 * @param {(key: string) => void} props.onActive Chooses a layer.
 * @param {(layer: number, datatype: number, name: string) => void} props.onAdd Adds a layer.
 * @param {(key: string) => void} props.onDelete Deletes a layer and its shapes.
 * @param {(key: string, meta: object) => void} props.onMeta Saves a layer's metadata; thickness in um.
 * @param {(key: string, layer: number, datatype: number) => void} props.onRenumber Moves a layer to a new number.
 * @param {boolean} props.busy True while an edit runs.
 * @returns {JSX.Element} The panel.
 */
export default function LayersPanel({ layers, visible, setVisible, active, onActive, onAdd, onDelete, onMeta, onRenumber, busy }) {
  const [add, setAdd] = useState({ layer: '', datatype: '0', name: '' })
  const current = layers.find((l) => l.key === active) || null
  const [form, setForm] = useState(null)
  const [confirm, setConfirm] = useState(false)
  const [num, setNum] = useState({ layer: '', datatype: '' })

  const signature = current ? JSON.stringify([current.key, current.name, current.color, current.description, current.purpose, current.material, current.thickness, current.extra]) : ''
  useEffect(() => {
    setConfirm(false)
    if (!current) { setForm(null); return }
    setForm({ name: current.name, color: current.color, description: current.description, purpose: current.purpose,
      material: current.material, thickness: current.thickness ?? '', rows: toRows(current.extra) })
    setNum({ layer: String(current.layer), datatype: String(current.datatype) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature])

  const setAll = (v) => setVisible(Object.fromEntries(layers.map((l) => [l.key, v])))
  const set = (patch) => setForm((f) => ({ ...f, ...patch }))
  const setRow = (n, patch) => set({ rows: form.rows.map((r, i) => (i === n ? { ...r, ...patch } : r)) })

  const submitAdd = (e) => {
    e.preventDefault()
    if (add.layer === '') return
    onAdd(Number(add.layer), Number(add.datatype || 0), add.name.trim())
    setAdd({ layer: '', datatype: '0', name: '' })
  }

  const deleteCurrent = () => {
    onDelete(current.key)
    setConfirm(false)
  }

  const saveMeta = () => {
    const extra = {}
    for (const r of form.rows) if (r.k.trim()) extra[r.k.trim()] = r.v
    onMeta(current.key, { name: form.name, color: form.color, description: form.description, purpose: form.purpose,
      material: form.material, thickness: form.thickness === '' ? null : form.thickness, extra })
  }

  return (
    <section className="gf-panel" aria-label="Layers">
      <div className="gf-panel-head">
        <h3>Layers</h3>
        <span className="gf-spacer" />
        <button type="button" className="gf-mini" onClick={() => setAll(true)}>All</button>
        <button type="button" className="gf-mini" onClick={() => setAll(false)}>None</button>
      </div>
      <ul className="gf-layers" data-testid="layer-list">
        {layers.length === 0 && <li className="muted gf-empty">No layers yet - add one below or draw a shape.</li>}
        {layers.map((l) => {
          const on = visible[l.key] !== false
          return (
            <li key={l.key} className={'gf-layer' + (l.key === active ? ' active' : '')} data-testid={`layer-${l.key}`}>
              <button type="button" className="gf-icon" aria-label={`${on ? 'Hide' : 'Show'} layer ${l.key}`} aria-pressed={on}
                onClick={() => setVisible({ ...visible, [l.key]: !on })}>
                {on ? <Eye size={14} /> : <EyeOff size={14} />}
              </button>
              <span className="gf-swatch" style={{ background: l.color, opacity: on ? 1 : 0.3 }} />
              <button type="button" className="gf-layer-name" onClick={() => onActive(l.key)} aria-pressed={l.key === active}>
                <b>{l.key}</b> {l.name && <span>{l.name}</span>}
              </button>
              <span className="muted gf-count">{l.shapes}</span>
            </li>
          )
        })}
      </ul>

      <form className="gf-row" onSubmit={submitAdd} aria-label="Add a layer">
        <input className="gf-in narrow" type="number" min="0" placeholder="Layer" aria-label="New layer number" value={add.layer}
          onChange={(e) => setAdd({ ...add, layer: e.target.value })} />
        <input className="gf-in narrow" type="number" min="0" placeholder="Type" aria-label="New layer datatype" value={add.datatype}
          onChange={(e) => setAdd({ ...add, datatype: e.target.value })} />
        <input className="gf-in" placeholder="Name" aria-label="New layer name" value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} />
        <button type="submit" className="gf-btn" disabled={busy || add.layer === ''}><Plus size={13} /> Add</button>
      </form>

      {current && form && (
        <div className="gf-meta" data-testid="layer-meta">
          <div className="gf-panel-head">
            <h4>Layer {current.key} metadata</h4>
            <span className="gf-spacer" />
            {confirm ? (
              <>
                <button type="button" className="gf-btn danger" onClick={deleteCurrent}>
                  Delete {current.shapes} shape{current.shapes === 1 ? '' : 's'}?
                </button>
                <button type="button" className="gf-mini" onClick={() => setConfirm(false)}>No</button>
              </>
            ) : (
              <button type="button" className="gf-btn danger" onClick={() => setConfirm(true)} disabled={busy}><Trash2 size={13} /> Delete layer</button>
            )}
          </div>
          <label className="gf-field">Name
            <input className="gf-in" data-tour="gdsfab-meta-name" value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </label>
          <div className="gf-row">
            <label className="gf-field">Color
              <input type="color" className="gf-color" value={form.color} onChange={(e) => set({ color: e.target.value })} />
            </label>
            <label className="gf-field">Purpose
              <select className="gf-in" value={form.purpose} onChange={(e) => set({ purpose: e.target.value })}>
                {[...new Set([...PURPOSES, form.purpose])].map((p) => <option key={p} value={p}>{p || '(none)'}</option>)}
              </select>
            </label>
          </div>
          <div className="gf-row">
            <label className="gf-field">Material
              <input className="gf-in" data-tour="gdsfab-meta-material" value={form.material} onChange={(e) => set({ material: e.target.value })} />
            </label>
            <label className="gf-field">Thickness (um)
              <input className="gf-in" data-tour="gdsfab-meta-thickness" type="number" step="any" value={form.thickness} onChange={(e) => set({ thickness: e.target.value })} />
            </label>
          </div>
          <label className="gf-field">Description
            <textarea className="gf-in" rows={2} value={form.description} onChange={(e) => set({ description: e.target.value })} />
          </label>
          <div className="gf-field">Other properties
            {form.rows.map((r, n) => (
              <div className="gf-row" key={n}>
                <input className="gf-in" placeholder="key" aria-label={`Property ${n + 1} key`} value={r.k} onChange={(e) => setRow(n, { k: e.target.value })} />
                <input className="gf-in" placeholder="value" aria-label={`Property ${n + 1} value`} value={r.v} onChange={(e) => setRow(n, { v: e.target.value })} />
                <button type="button" className="gf-icon" aria-label={`Remove property ${n + 1}`} onClick={() => set({ rows: form.rows.filter((_, i) => i !== n) })}>
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            <button type="button" className="gf-mini" onClick={() => set({ rows: [...form.rows, { k: '', v: '' }] })}>+ property</button>
          </div>
          <div className="gf-row">
            <button type="button" className="gf-btn primary" onClick={saveMeta} disabled={busy}>Save metadata</button>
          </div>
          <div className="gf-row gf-renumber">
            <span className="muted">Layer / datatype</span>
            <input className="gf-in narrow" type="number" min="0" aria-label="Layer number" value={num.layer} onChange={(e) => setNum({ ...num, layer: e.target.value })} />
            <input className="gf-in narrow" type="number" min="0" aria-label="Datatype" value={num.datatype} onChange={(e) => setNum({ ...num, datatype: e.target.value })} />
            <button type="button" className="gf-btn" disabled={busy || num.layer === '' || `${num.layer}/${num.datatype || 0}` === current.key}
              onClick={() => onRenumber(current.key, Number(num.layer), Number(num.datatype || 0))}>Renumber</button>
          </div>
        </div>
      )}
    </section>
  )
}
