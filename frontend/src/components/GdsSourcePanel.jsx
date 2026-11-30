import { Link } from 'react-router-dom'
import { Loader2, RefreshCw } from 'lucide-react'
import './GdsSourcePanel.css'

const BACKSLASH = String.fromCharCode(92)
/** The last part of a file path, with either slash as the separator. */
const baseName = (p) => (p ? p.split('/').pop().split(BACKSLASH).pop() : 'a layout that is not saved')

/**
 * The layout and cell GDS 4 Fab has open, with the role of each of its layers, as the input of a module.
 *
 * The roles and their wording are the Import GDS dialog's: Metal, Cut-out and Ignore. A Cut-out is subtracted from
 * every Metal layer, so it is the etched area itself (the gaps), not a polygon that also covers the metal.
 *
 * @param {object} props
 * @param {object} props.src What `useGdsSource` returns.
 * @param {boolean} [props.strip=false] Show the signal strip width (for a CPW that is shorted into the ground).
 * @returns {JSX.Element}
 */
export default function GdsSourcePanel({ src, strip = false }) {
  const { phase, error, doc, cell, table } = src
  if (phase === 'loading') return <p className="muted gsp-pad"><Loader2 size={14} className="spin" /> Reading the layout…</p>
  if (phase === 'none') {
    return (
      <p className="muted gsp-pad">
        No layout is open in GDS 4 Fab. Open a GDS file on the <Link to="/gds4fab">GDS 4 Fab</Link> page, then come back
        here. <button type="button" className="btn btn-small" onClick={src.refresh}>Check again</button>
      </p>
    )
  }
  if (phase === 'error') {
    return (
      <p className="gsp-pad gsp-error" role="alert">
        {error} <button type="button" className="btn btn-small" onClick={src.refresh}>Check again</button>
      </p>
    )
  }
  if (phase !== 'ready' || !table) return null
  const roles = Object.entries(table.roles ?? {})
  return (
    <section className="gsp" aria-label="GDS 4 Fab layout">
      <p className="gsp-head">
        <strong>{baseName(doc?.path)}</strong> <span className="muted">· cell {cell}</span>{' '}
        <button type="button" className="btn btn-small" onClick={src.refresh}
          title="Read the layout open in GDS 4 Fab again, after editing it or opening another one">
          <RefreshCw size={13} aria-hidden="true" /> Reread
        </button>
      </p>
      <table className="gsp-table" aria-label="Layers">
        <thead>
          <tr><th>Layer</th><th>Polygons</th><th>Area (µm²)</th><th>Role</th></tr>
        </thead>
        <tbody>
          {table.layers.map((l) => (
            <tr key={l.key}>
              <td>{l.key}</td>
              <td>{l.polygons}</td>
              <td>{l.area_um2}</td>
              <td>
                <select aria-label={`Role of layer ${l.key}`} value={l.role} onChange={(e) => src.setRole(l.key, e.target.value)}>
                  {roles.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted gsp-note">
        The metal is the Metal layers minus the Cut-out layers. A Cut-out layer holds the etched area (the gaps), so
        a polygon there that also covers a trace removes the trace. Each connected piece of metal is one net; the
        largest one that reaches the edge of the metal is the ground.
      </p>
      {strip && (
        <label className="gsp-strip" title="A CPW whose end is shorted into the ground is part of the ground plane by connectivity. A protrusion of the ground narrower than this width is taken as the signal strip. Leave it empty to keep the ground whole.">
          Signal strip up to (µm){' '}
          <input className="sim-input gsp-short" type="text" inputMode="decimal" aria-label="Signal strip width (µm)"
            value={src.stripUm} onChange={(e) => src.setStripUm(e.target.value)} />
        </label>
      )}
    </section>
  )
}
