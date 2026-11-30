import { useEffect, useRef, useState } from 'react'
import { layerLabel } from '../../gdsfab/layers.js'

// Corner ids the backend takes, with their labels.
const CORNERS = [['upper-left', 'Upper left'], ['upper-right', 'Upper right'], ['lower-left', 'Lower left'], ['lower-right', 'Lower right']]

/**
 * The foundry's chip-corner keep-out.
 *
 * A corner of the chip must not hold base metal, as the foundry deck's library says. The panel cuts a rectangle of
 * that size out of the chosen layers at a corner of the chip-edge layer's bounding box. The layers to cut start on the
 * layout's base metals.
 *
 * @param {object} props
 * @param {object|null} props.corner The library's `chip_corner`: `{ width_um, height_um, corner, reference,
 *   base_metal, note }`.
 * @param {Array<{key: string}>} props.layers Layers of the library, keyed "layer/datatype".
 * @param {(request: object) => void} props.onRun Cuts with `{ reference, layers, width, height, corner }` (um).
 * @param {boolean} props.busy True while an edit runs.
 * @returns {JSX.Element|null} The panel, or nothing when the library has no corner rule.
 */
export default function CornerCutoutPanel({ corner, layers, onRun, busy }) {
  const keys = layers.map((l) => l.key)
  const [f, setF] = useState({ reference: '', width: '', height: '', corner: '', cut: [] })

  // The foundry's size and corner; when they change (another library), the sizes typed for the old one are dropped.
  const cornerSize = corner ? `${corner.width_um}|${corner.height_um}|${corner.corner || ''}` : null
  const shownSize = useRef(cornerSize)

  useEffect(() => {
    if (!corner) return
    const libraryChanged = shownSize.current !== cornerSize
    shownSize.current = cornerSize
    setF((cur) => {
      const keptCut = cur.cut.filter((k) => keys.includes(k))
      const defaultReference = (corner.reference || []).find((k) => keys.includes(k)) || ''
      return {
        ...cur,
        reference: keys.includes(cur.reference) ? cur.reference : defaultReference,
        width: libraryChanged || cur.width === '' ? String(corner.width_um) : cur.width,
        height: libraryChanged || cur.height === '' ? String(corner.height_um) : cur.height,
        corner: libraryChanged || cur.width === '' ? corner.corner || '' : cur.corner,
        cut: keptCut.length ? keptCut : (corner.base_metal || []).filter((k) => keys.includes(k)),
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [corner, keys.join('|')])

  if (!corner) return null
  const toggle = (k) => setF((cur) => ({ ...cur, cut: cur.cut.includes(k) ? cur.cut.filter((x) => x !== k) : [...cur.cut, k] }))
  const w = Number(f.width)
  const h = Number(f.height)
  const ready = f.reference && f.corner && f.cut.length > 0 && w > 0 && h > 0

  return (
    <section className="gf-panel" aria-label="Chip corner cut-out">
      <div className="gf-panel-head"><h3>Corner cut-out</h3></div>
      {corner.note && <p className="muted gf-library-note">{corner.note}</p>}
      <label className="gf-field">Chip edge layer
        <select className="gf-in" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })}>
          <option value="">(choose)</option>
          {layers.map((l) => <option key={l.key} value={l.key}>{layerLabel(l)}</option>)}
        </select>
      </label>
      <div className="gf-field">Cut out of
        <div className="gf-checks">
          {layers.map((l) => (
            <label key={l.key} className="gf-check">
              <input type="checkbox" checked={f.cut.includes(l.key)} onChange={() => toggle(l.key)} /> {layerLabel(l)}
            </label>
          ))}
        </div>
      </div>
      <div className="gf-row">
        <label className="gf-inline">Width (um)
          <input className="gf-in narrow" type="number" min="0" step="any" value={f.width} onChange={(e) => setF({ ...f, width: e.target.value })} aria-label="Cut-out width (um)" />
        </label>
        <label className="gf-inline">Height (um)
          <input className="gf-in narrow" type="number" min="0" step="any" value={f.height} onChange={(e) => setF({ ...f, height: e.target.value })} aria-label="Cut-out height (um)" />
        </label>
      </div>
      <label className="gf-field">Corner
        <select className="gf-in" value={f.corner} onChange={(e) => setF({ ...f, corner: e.target.value })} aria-label="Corner">
          <option value="" disabled>Pick a corner</option>
          {CORNERS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <div className="gf-row">
        <button type="button" className="gf-btn primary" disabled={busy || !ready}
          onClick={() => onRun({ reference: f.reference, layers: f.cut, width: w, height: h, corner: f.corner })}>
          Cut out corner
        </button>
      </div>
    </section>
  )
}
