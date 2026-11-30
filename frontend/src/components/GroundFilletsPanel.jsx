import { useEffect, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { groundFilletsOf, removeGroundFillet, setGroundFilletRadius } from '../utils/stackDoc.js'
import { round4 } from '../utils/round.js'

// A corner's radius must be above 0 and at most this, in µm.
const MAX_RADIUS_UM = 100
const UM_PER_MM = 1000

function plural(count) {
  return count === 1 ? '' : 's'
}

function blurOnEnter(event) {
  if (event.key === 'Enter') event.currentTarget.blur()
}

/**
 * The ground fillets of the chip shown, corner by corner (backend/services/layout/ground_fillets.py).
 *
 * Pick corners shows, as diamonds on the canvas, the corners of the chip's ground that a fillet of the radius would
 * round. One is picked with a click, more with Shift-click or a box, and their wedges are previewed. Apply then makes
 * one entry per corner. Each corner is listed with its own radius and a bin. A region entry (every corner
 * inside a polygon) is listed with a button that converts it to corners, using the build's report of which corners it
 * rounds.
 *
 * @param {object} props
 * @param {object} props.doc the layout document.
 * @param {(doc: object) => void} props.setDoc replaces the layout document.
 * @param {string|null} props.chipId the chip shown (null for a single chip).
 * @param {string} props.chipName its name, for the tooltip.
 * @param {boolean} props.picking true while corners are being picked.
 * @param {(on: boolean) => void} props.onPick starts or stops picking.
 * @param {string} props.radiusUm the radius for the corners picked, µm, as typed.
 * @param {(text: string) => void} props.setRadiusUm changes it.
 * @param {{list: object[], loading: boolean, error: string}|null} [props.corners] the corners the page fetched.
 * @param {number} [props.picked] how many corners are picked.
 * @param {() => void} props.onApply rounds the picked corners.
 * @param {() => void} props.onClearPicked unpicks them.
 * @param {string|null} props.selected the entry selected now.
 * @param {(id: string|null) => void} props.onSelect selects an entry, or none.
 * @param {object} props.added the build's report: `cut`, `fill` and `corners` ({ entry }).
 * @param {(id: string) => void} props.onConvert converts a region entry to corners.
 * @param {{on: boolean, set: (on: boolean) => void}|null} [props.marks] marks the rounded corners on the canvas.
 */
export default function GroundFilletsPanel({ doc, setDoc, chipId, chipName, picking, onPick, radiusUm, setRadiusUm, corners = null, picked = 0,
  onApply, onClearPicked, selected, onSelect, added, onConvert, marks = null }) {
  const list = groundFilletsOf(doc, chipId)
  const regionCorners = (id) => (added?.corners ?? []).filter((c) => c.entry === id).length
  const cut = added?.cut?.length ?? 0
  const fill = added?.fill?.length ?? 0
  return (
    <section aria-label="Ground fillets" className="layout-ground-fillets">
      <h2 title={`Round corners of ${chipName}'s ground: where cut-outs meet or end, the corners of pockets, acute tips. Gaps and slots narrower than twice the radius are left as they are.`}>
        Ground fillets
      </h2>
      <div className="lgf-row">
        <button
          type="button"
          className={`btn btn-small${picking ? ' btn-primary' : ''}`}
          aria-pressed={picking}
          title="Show the corners that can be rounded at this radius on the canvas: click one, Shift-click or drag a box for more (Esc stops)"
          onClick={() => onPick(!picking)}
        >
          Pick corners
        </button>
        <label className="lgf-r">
          r
          <input
            className="sim-input"
            type="text"
            inputMode="decimal"
            aria-label="Radius of the corners picked (µm)"
            value={radiusUm}
            onChange={(e) => setRadiusUm(e.target.value)}
          />
          µm
        </label>
      </div>
      {picking && (
        <div className="layout-corner-pick" data-testid="corner-pick">
          <p className="muted lgf-note" title="Click a corner on the canvas, Shift-click or drag a box for more">
            {corners?.loading && 'Finding the corners…'}
            {corners?.error && <span className="lp-error">{corners.error}</span>}
            {!corners?.loading && !corners?.error && corners && `${corners.list.length} corner${plural(corners.list.length)} can be rounded at ${radiusUm} µm: click, Shift-click or box.`}
          </p>
          <div className="lgf-row">
            <button type="button" className="btn btn-small btn-primary" disabled={!picked} onClick={onApply} title="Round the picked corners: one entry each, with this radius">
              Apply to {picked} corner{plural(picked)}
            </button>
            <button type="button" className="btn btn-small" disabled={!picked} onClick={onClearPicked}>
              Clear
            </button>
          </div>
        </div>
      )}
      {list.length > 0 && (
        <ul className="lgf-list">
          {list.map((f) => (
            <FilletRow key={f.id} f={f} active={selected === f.id} onSelect={() => onSelect(selected === f.id ? null : f.id)} setDoc={setDoc} doc={doc}
              convertible={f.within ? regionCorners(f.id) : 0} onConvert={() => onConvert(f.id)} />
          ))}
        </ul>
      )}
      {list.length > 0 && (
        <div className="lgf-row lgf-foot">
          <span className="muted" data-testid="ground-fillet-count"
            title={`${cut} jutting corner${plural(cut)} cut back, ${fill} corner${plural(fill)} of cut-outs filled out`}>
            {cut + fill === 0 ? 'None rounded yet (build to see)' : `${cut + fill} rounded (${cut} cut, ${fill} filled)`}
          </span>
          {marks && (
            <label className="layout-fillet-marks" title="Off: the canvas shows the ground plane as it is, already rounded. On: each rounded corner (and each patch) is marked in teal - click one to pick it here, to change its radius or remove it">
              <input type="checkbox" aria-label="Show ground edits on the canvas" checked={marks.on} onChange={(e) => marks.set(e.target.checked)} />
              <span className="layout-fillet-legend" aria-hidden="true" /> on canvas
            </label>
          )}
        </div>
      )}
    </section>
  )
}

const fmt = (v) => String(Math.round(v * 1e4) / 1e4)

/** One fillet entry: its corner (or "region"), its radius and a bin. */
function FilletRow({ f, active, onSelect, setDoc, doc, convertible, onConvert }) {
  const um = round4(f.radius * UM_PER_MM)
  const [text, setText] = useState(String(um))
  useEffect(() => setText(String(um)), [um])
  const commit = () => {
    const radiusUm = Number(text)
    if (!Number.isFinite(radiusUm) || radiusUm <= 0 || radiusUm > MAX_RADIUS_UM) {
      setText(String(um))
      return
    }
    if (radiusUm !== um) setDoc(setGroundFilletRadius(doc, f.id, radiusUm / UM_PER_MM))
  }
  return (
    <li className={`lgf-item${active ? ' active' : ''}`}>
      <button type="button" className="lgf-name" onClick={onSelect} title="Show it on the canvas">
        <strong>{f.id}</strong>{' '}
        <span className="muted">{f.localAt ? `(${fmt(f.localAt[0])}, ${fmt(f.localAt[1])})` : 'region'}</span>
      </button>
      <label className="lgf-r">
        r
        <input
          className="sim-input"
          type="text"
          inputMode="decimal"
          aria-label={`Radius of ${f.id} (µm)`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={blurOnEnter}
        />
        µm
      </label>
      {f.within && (
        <button type="button" className="btn btn-small" disabled={!convertible} onClick={onConvert}
          title={convertible ? `Replace this region by one entry per corner it rounds (${convertible}): the same rounding, each corner then editable on its own` : 'Build first: the build says which corners the region rounds'}>
          To corners{convertible ? ` (${convertible})` : ''}
        </button>
      )}
      <button type="button" className="btn btn-small btn-danger lgf-bin" aria-label={`Remove ${f.id}`} onClick={() => setDoc(removeGroundFillet(doc, f.id))}>
        <Trash2 size={13} aria-hidden="true" />
      </button>
    </li>
  )
}
