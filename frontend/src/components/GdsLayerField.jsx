import { useEffect, useState } from 'react'
import { gdsLayerOf, setGdsLayer } from '../utils/layoutDoc.js'

// GDS layer and datatype numbers are unsigned 16-bit integers.
const MAX_GDS_NUMBER = 65535

/** The whole number typed, or null when the text is not one a GDS layer or datatype can take. */
const whole = (t) => (/^\s*\d+\s*$/.test(t) && Number(t) <= MAX_GDS_NUMBER ? Number(t) : null)

function blurOnEnter(event) {
  if (event.key === 'Enter') event.currentTarget.blur()
}

/**
 * The GDS layer a component or route is written on for fabrication, when it is not its design layer's.
 *
 * This is metadata only (backend/services/layout/gds_layers.py): the design layer, the ground and the simulation stay
 * as they are, and the Simulate tab's Export GDS puts these shapes on this layer and datatype. The field is folded away
 * and off unless set.
 *
 * @param {object} props
 * @param {object} props.doc the layout document.
 * @param {string} props.id the component or route.
 * @param {(doc: object) => void} props.setDoc replaces the layout document.
 * @param {string[]} [props.parts] the names of its parts, from the build, so that only some of them can go there.
 */
export default function GdsLayerField({ doc, id, setDoc, parts = [] }) {
  const entry = gdsLayerOf(doc, id)
  const [layer, setLayer] = useState(String(entry?.layer ?? ''))
  const [datatype, setDatatype] = useState(String(entry?.datatype ?? 0))
  useEffect(() => {
    setLayer(String(entry?.layer ?? ''))
    setDatatype(String(entry?.datatype ?? 0))
  }, [entry?.layer, entry?.datatype])
  const commit = () => {
    const layerNumber = whole(layer)
    const datatypeNumber = whole(datatype || '0')
    if (layerNumber === null || datatypeNumber === null) {
      setLayer(String(entry?.layer ?? ''))
      setDatatype(String(entry?.datatype ?? 0))
      return
    }
    const changed = !entry || layerNumber !== entry.layer || datatypeNumber !== entry.datatype
    if (changed) setDoc(setGdsLayer(doc, id, { layer: layerNumber, datatype: datatypeNumber, parts: entry?.parts }))
  }
  const togglePart = (part, checked) => {
    const current = entry.parts?.length ? entry.parts : parts
    const next = checked ? [...current, part] : current.filter((x) => x !== part)
    // At least one part must stay on the layer.
    if (!next.length) return
    // All parts selected is stored as no list, and a list keeps the build's part order.
    const stored = next.length === parts.length ? null : parts.filter((x) => next.includes(x))
    setDoc(setGdsLayer(doc, id, { ...entry, parts: stored }))
  }
  return (
    <details className="layout-gds-layer" open={Boolean(entry)}>
      <summary>GDS layer{entry ? ` ${entry.layer}/${entry.datatype}` : ' (optional)'}</summary>
      <p className="muted">
        Write {id} on a GDS layer of its own in a GDS for fabrication (Simulate&apos;s Export GDS). Only metadata: its design layer, the
        ground and the simulation stay as they are.
      </p>
      <div className="layout-selection-row" role="group" aria-label={`GDS layer of ${id}`}>
        <label>
          layer
          <input className="sim-input lp-short" type="text" inputMode="numeric" aria-label={`GDS layer number of ${id}`} placeholder="default" value={layer}
            onChange={(e) => setLayer(e.target.value)} onBlur={commit} onKeyDown={blurOnEnter} />
        </label>
        <label>
          datatype
          <input className="sim-input lp-short" type="text" inputMode="numeric" aria-label={`GDS datatype of ${id}`} value={datatype}
            onChange={(e) => setDatatype(e.target.value)} onBlur={commit} onKeyDown={blurOnEnter} />
        </label>
        {entry && (
          <button type="button" className="btn btn-small" onClick={() => setDoc(setGdsLayer(doc, id, null))} title="Back to the design layer's GDS layer">
            Clear
          </button>
        )}
      </div>
      {entry && parts.length > 1 && (
        <div className="layout-opposite-parts" role="group" aria-label={`Parts of ${id} on GDS layer ${entry.layer}/${entry.datatype}`}>
          <span className="muted">Only</span>
          {parts.map((part) => {
            const on = !entry.parts?.length || entry.parts.includes(part)
            return (
              <label key={part} title={`${part} (and its gap)`}>
                <input
                  type="checkbox"
                  checked={on}
                  onChange={(e) => togglePart(part, e.target.checked)}
                />{' '}
                {part}
              </label>
            )
          })}
        </div>
      )}
    </details>
  )
}
