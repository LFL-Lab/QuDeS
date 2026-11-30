import { useMemo, useState } from 'react'
import { Crosshair, Layers, Loader2, SquaresSubtract, SquaresUnite, X } from 'lucide-react'
import { boundsOfShapes, formatArea, formatLength, polygonsArea } from '../utils/geometry.js'
import './ShapeSelection.css'

function label(s) {
  return `${s.component} · ${s.element}`
}

/** The number of distinct vertices of a shape's polygons; every ring repeats its first point at the end. */
function vertexCount(polygons) {
  return polygons.reduce((total, polygon) => total + polygon.reduce((sum, ring) => sum + ring.length - 1, 0), 0)
}

/**
 * The side-panel section for selecting single shapes and running boolean operations on them.
 *
 * The order of the selection matters: the first selected shape is the target of Subtract.
 *
 * @param {object} props
 * @param {object} props.design the design, with its `shapes` and `units`.
 * @param {string[]} props.selectedIds ids of the selected shapes, the Subtract target first.
 * @param {(ids: string[]) => void} props.onChange receives the new selection.
 * @param {(operation: 'unite'|'subtract'|'ground', keepTools: boolean) => void} props.onBoolean runs an operation.
 * @param {string|null} props.busy the operation in progress, if any.
 * @param {string} [props.error] the last operation's error.
 * @param {(bounds: number[]) => void} props.onZoom zooms the viewer to [x0, y0, x1, y1].
 */
export default function ShapeSelection({ design, selectedIds, onChange, onBoolean, busy, error, onZoom }) {
  const [keepTools, setKeepTools] = useState(false)
  const units = design.units || 'mm'

  const byId = useMemo(() => new Map(design.shapes.map((s) => [s.id, s])), [design])
  const shapes = selectedIds.map((id) => byId.get(id)).filter(Boolean)
  const single = shapes.length === 1 ? shapes[0] : null
  const bounds = shapes.length ? boundsOfShapes(shapes) : null

  const canBoolean = shapes.length >= 2 && !busy
  const hasLines = shapes.some((s) => s.polygons.length === 0)
  // Only metal polygons can join the ground plane, not cutouts or junctions.
  const isGroundable = (s) => !s.subtract && s.kind !== 'junction' && s.polygons.length > 0
  const canGround = shapes.length > 0 && !busy && shapes.every(isGroundable)

  function makeTarget(id) {
    onChange([id, ...selectedIds.filter((x) => x !== id)])
  }

  return (
    <section className="shape-selection">
      <div className="shape-selection-head">
        <h3>
          Selected shapes <span className="muted">({shapes.length})</span>
        </h3>
        {shapes.length > 0 && (
          <div className="shape-selection-actions">
            <button type="button" className="icon-btn" onClick={() => bounds && onZoom(bounds)} title="Zoom to selection">
              <Crosshair size={15} />
            </button>
            <button type="button" className="icon-btn" onClick={() => onChange([])} title="Clear selection (Esc)">
              <X size={15} />
            </button>
          </div>
        )}
      </div>

      {shapes.length === 0 ? (
        <p className="hint">
          Click shapes in the viewer; Ctrl/Shift+click adds or removes. The first shape you pick is the target for
          Subtract.
        </p>
      ) : (
        <ol className="shape-list">
          {shapes.map((s, i) => (
            <li key={s.id} className={i === 0 && shapes.length > 1 ? 'target' : ''}>
              <span className="shape-index">{i + 1}</span>
              <span className="shape-label" title={label(s)}>
                {label(s)}
                <span className="shape-meta">
                  L{s.layer}
                  {s.subtract ? ' · cutout' : ''}
                  {s.polygons.length ? ` · ${formatArea(polygonsArea(s.polygons), units)}` : ' · line'}
                </span>
              </span>
              {i === 0 && shapes.length > 1 ? (
                <span className="target-tag">target</span>
              ) : (
                shapes.length > 1 && (
                  <button type="button" className="link-btn" onClick={() => makeTarget(s.id)} title="Use as Subtract target">
                    target
                  </button>
                )
              )}
              <button
                type="button"
                className="icon-btn"
                onClick={() => onChange(selectedIds.filter((x) => x !== s.id))}
                aria-label={`Remove ${label(s)} from selection`}
              >
                <X size={13} />
              </button>
            </li>
          ))}
        </ol>
      )}

      {bounds && (
        <dl className="shape-stats">
          <div>
            <dt>Width</dt>
            <dd>{formatLength(bounds[2] - bounds[0], units)}</dd>
          </div>
          <div>
            <dt>Height</dt>
            <dd>{formatLength(bounds[3] - bounds[1], units)}</dd>
          </div>
          {single && (
            <>
              <div>
                <dt>Polygons</dt>
                <dd>{single.polygons.length}</dd>
              </div>
              <div>
                <dt>Vertices</dt>
                <dd>{vertexCount(single.polygons)}</dd>
              </div>
            </>
          )}
          {single?.sources && (
            <div className="wide">
              <dt>Made from</dt>
              <dd>{single.sources.join(', ')}</dd>
            </div>
          )}
        </dl>
      )}

      <div className="boolean-ops">
        <button
          type="button"
          className="btn"
          disabled={!canBoolean || hasLines}
          onClick={() => onBoolean('unite', keepTools)}
          title="Merge the selected shapes into one body (disjoint parts stay separate polygons)"
        >
          {busy === 'unite' ? <Loader2 size={16} className="spin" /> : <SquaresUnite size={16} />} Unite
        </button>
        <button
          type="button"
          className="btn"
          disabled={!canBoolean || hasLines}
          onClick={() => onBoolean('subtract', keepTools)}
          title="Target (first shape) minus all other selected shapes"
        >
          {busy === 'subtract' ? <Loader2 size={16} className="spin" /> : <SquaresSubtract size={16} />} Subtract
        </button>
        <button
          type="button"
          className="btn"
          disabled={!canGround}
          onClick={() => onBoolean('ground', false)}
          title="Make the selected metal part of the ground plane (e.g. a ground extension drawn inside a qubit's cutout)"
        >
          {busy === 'ground' ? <Loader2 size={16} className="spin" /> : <Layers size={16} />} Merge into ground
        </button>
        <label className="toggle keep-tools">
          <input type="checkbox" checked={keepTools} onChange={(e) => setKeepTools(e.target.checked)} />
          Keep tool shapes
        </label>
      </div>
      {shapes.length >= 2 && (
        <p className="hint">
          Subtract: <strong>{label(shapes[0])}</strong> − {shapes.slice(1).map(label).join(', ')}
        </p>
      )}
      {hasLines && <p className="hint">Zero-width paths have no area and can't be used in boolean operations.</p>}
      {shapes.some((s) => s.kind === 'junction') && (
        <p className="hint">
          Junction shapes can't be merged into ground. If you meant the shape underneath (e.g. a ground extension under
          a Metal junction), click the same spot again.
        </p>
      )}
      {error && <p className="shape-error">{error}</p>}
    </section>
  )
}
