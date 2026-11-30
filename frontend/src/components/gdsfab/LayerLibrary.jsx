import { useState } from 'react'
import { Plus } from 'lucide-react'

/**
 * Whether a layer group may use a purpose (a GDS datatype).
 *
 * A purpose's `used_with` is 'all', 'base_metal' or 'manufactured'.
 */
function allowed(purpose, group) {
  if (purpose.used_with === 'base_metal') return group === 'base_metal'
  if (purpose.used_with === 'manufactured') return group !== 'auxiliary'
  return true
}

/**
 * A foundry's layer conventions, collapsed like the HPC resources card.
 *
 * The conventions are, for example, layer groups, auxiliary layers and purposes. The foundry is chosen
 * here; each has its own layer numbers and rules, and the DRC uses the same choice. Add puts a layer into the open
 * layout with its name, color, description and the chosen purpose (GDS datatype). Layers the layout already has are
 * marked.
 *
 * @param {object} props
 * @param {Array<object>} props.foundries Rule sets that carry a library, from `/api/drc/rulesets`.
 * @param {string} props.foundry Id of the chosen foundry.
 * @param {(id: string) => void} props.onFoundry Chooses a foundry.
 * @param {Array<{key: string}>} props.layers Layers of the open layout.
 * @param {(layer: object, purpose: object|undefined) => void} props.onAdd Adds a library layer with a purpose.
 * @param {boolean} props.busy True while an edit runs.
 * @returns {JSX.Element|null} The library card, or nothing when the foundry has no layer tiers.
 */
export default function LayerLibrary({ foundries, foundry, onFoundry, layers, onAdd, busy }) {
  const [picked, setPicked] = useState({}) // layer name -> purpose datatype
  const current = foundries.find((f) => f.id === foundry) ?? foundries[0]
  const library = current?.library
  if (!library?.tiers?.length) return null
  const purposes = library.purposes ?? []
  const have = new Set(layers.map((l) => l.key))
  return (
    <details className="gf-library" data-testid="layer-library">
      <summary>
        <strong>{library.title || `${current.label} layers`}</strong>
        <span className="muted"> - layer numbers, purposes and notes</span>
      </summary>
      {foundries.length > 1 && (
        <label className="gf-inline">Foundry
          <select className="gf-in" value={current.id} onChange={(e) => onFoundry(e.target.value)} aria-label="Foundry layer convention">
            {foundries.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
        </label>
      )}
      {library.summary && <p className="muted gf-library-note">{library.summary}</p>}
      {library.tiers.map((tier) => (
        <section key={tier.name} className="gf-library-tier">
          <h4>{tier.name}</h4>
          <table className="gf-library-table">
            <thead>
              <tr><th>Layer</th><th>Description</th><th>GDS</th><th>Purpose</th><th>Notes</th><th /></tr>
            </thead>
            <tbody>
              {tier.layers.map((l) => {
                const options = purposes.filter((p) => allowed(p, l.group))
                const dt = picked[l.name] ?? l.datatype ?? 0
                const key = `${l.gds}/${dt}`
                return (
                  <tr key={l.name} className={l.waiver ? 'waiver' : ''}>
                    <td><span className="gf-swatch" style={{ background: l.color }} title={l.color_name} /> <b>{l.name}</b>{l.waiver && <span className="gf-warn" title="The deck marks this layer as needing approval"> waiver</span>}</td>
                    <td>{l.description}</td>
                    <td className="mono">{l.gds}</td>
                    <td>
                      {options.length > 1 ? (
                        <select className="gf-in" value={dt} aria-label={`Purpose of ${l.name}`}
                          onChange={(e) => setPicked({ ...picked, [l.name]: Number(e.target.value) })}>
                          {options.map((p) => <option key={p.datatype} value={p.datatype}>{p.name} ({p.datatype})</option>)}
                        </select>
                      ) : <span className="mono">{dt}</span>}
                    </td>
                    <td>{(l.notes || []).map((n) => <sup key={n} title={library.notes?.[n]}>{n} </sup>)}</td>
                    <td>
                      {have.has(key)
                        ? <span className="muted">in layout</span>
                        : <button type="button" className="gf-mini" disabled={busy} aria-label={`Add layer ${l.name}`}
                          onClick={() => onAdd(l, purposes.find((p) => p.datatype === dt))}><Plus size={12} /> Add</button>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>
      ))}
      {purposes.length > 0 && (
        <section className="gf-library-tier">
          <h4>Purposes</h4>
          {library.purposes_note && <p className="muted gf-library-note">{library.purposes_note}</p>}
          <table className="gf-library-table" data-testid="library-purposes">
            <thead><tr><th>Purpose</th><th>#</th><th>Signifies</th><th>Used with</th></tr></thead>
            <tbody>
              {purposes.map((p) => (
                <tr key={p.datatype}>
                  <td>{p.name}{p.manufactured && <span className="muted"> (manufactured)</span>}</td>
                  <td className="mono">{p.datatype}</td>
                  <td>{p.signifies}</td>
                  <td>{{ all: 'All layers', base_metal: 'Base metals', manufactured: 'Manufactured layers' }[p.used_with] ?? p.used_with}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {Object.keys(library.notes || {}).length > 0 && (
        <ol className="gf-library-notes muted">
          {Object.entries(library.notes).map(([n, text]) => <li key={n} value={n}>{text}</li>)}
        </ol>
      )}
    </details>
  )
}
