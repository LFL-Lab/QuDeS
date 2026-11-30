import { useState } from 'react'
import { Copy, FlipHorizontal2, Group, RotateCw, ScanSearch, Trash2 } from 'lucide-react'
import { fmtUm, selectionBox } from '../../gdsfab/geometry.js'

/** "2 shapes, 1 instance": the counts that are not zero. */
function selectionCounts(shapes, insts) {
  const parts = []
  if (shapes) parts.push(`${shapes} shape${shapes === 1 ? '' : 's'}`)
  if (insts) parts.push(`${insts} instance${insts === 1 ? '' : 's'}`)
  return parts.join(', ')
}

/**
 * What is selected and what can be done to it.
 *
 * The selection can be moved or copied by an exact amount in um, rotated or mirrored about its center, flattened,
 * deleted, or zoomed to.
 *
 * @param {object} props
 * @param {object|null} props.view The cell view the selection refers to.
 * @param {Array<object>} props.selection Selected shapes and instances; an instance has `inst`.
 * @param {(transform: object) => void} props.onTransform Applies `{ dx, dy, copy }`, `{ rot }` or `{ mirror }`.
 * @param {() => void} props.onDelete Deletes the selection.
 * @param {() => void} props.onFlatten Flattens the selected instances.
 * @param {() => void} props.onZoom Zooms the canvas to the selection.
 * @param {boolean} props.busy True while an edit runs.
 * @returns {JSX.Element} The panel.
 */
export default function SelectionPanel({ view, selection, onTransform, onDelete, onFlatten, onZoom, busy }) {
  const [d, setD] = useState({ dx: '0', dy: '0' })
  const shapes = selection.filter((s) => s.inst === undefined).length
  const insts = selection.length - shapes
  const box = selectionBox(view || {}, selection)
  const dx = Number(d.dx) || 0
  const dy = Number(d.dy) || 0

  return (
    <section className="gf-panel" aria-label="Selection">
      <div className="gf-panel-head"><h3>Selection</h3></div>
      {selection.length === 0 ? (
        <p className="muted gf-empty">Nothing selected. Click a shape, Shift-click to add, or drag a box.</p>
      ) : (
        <>
          <p data-testid="selection-summary">
            {selectionCounts(shapes, insts)}
            {box && <span className="muted"> - {fmtUm(box[2] - box[0])} x {fmtUm(box[3] - box[1])} um at ({fmtUm(box[0])}, {fmtUm(box[1])})</span>}
          </p>
          <div className="gf-row">
            <label className="gf-field">dx (um)
              <input className="gf-in" data-tour="gdsfab-dx" type="number" step="any" value={d.dx} onChange={(e) => setD({ ...d, dx: e.target.value })} />
            </label>
            <label className="gf-field">dy (um)
              <input className="gf-in" type="number" step="any" value={d.dy} onChange={(e) => setD({ ...d, dy: e.target.value })} />
            </label>
          </div>
          <div className="gf-row wrap">
            <button type="button" className="gf-btn" disabled={busy || (!dx && !dy)} onClick={() => onTransform({ dx, dy })}>Move</button>
            <button type="button" className="gf-btn" disabled={busy || (!dx && !dy)} onClick={() => onTransform({ dx, dy, copy: true })}><Copy size={13} /> Copy</button>
            <button type="button" className="gf-btn" disabled={busy} onClick={() => onTransform({ rot: 90 })}><RotateCw size={13} /> Rotate 90</button>
            <button type="button" className="gf-btn" disabled={busy} onClick={() => onTransform({ mirror: true })}><FlipHorizontal2 size={13} /> Mirror</button>
          </div>
          <div className="gf-row wrap">
            <button type="button" className="gf-btn" disabled={busy || insts === 0} onClick={onFlatten}><Group size={13} /> Flatten</button>
            <button type="button" className="gf-btn" onClick={onZoom}><ScanSearch size={13} /> Zoom to</button>
            <button type="button" className="gf-btn danger" disabled={busy} onClick={onDelete}><Trash2 size={13} /> Delete</button>
          </div>
        </>
      )}
    </section>
  )
}
