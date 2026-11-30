import { Crop, Loader2, MousePointerClick, RotateCcw, Scissors, X } from 'lucide-react'
import { formatLength } from '../utils/geometry.js'
import './RegionPanel.css'

const SIDES = [
  { key: 'left', label: 'Left' },
  { key: 'right', label: 'Right' },
  { key: 'top', label: 'Top' },
  { key: 'bottom', label: 'Bottom' },
]

function dims(rect, units) {
  if (!rect) return ''
  return `${formatLength(rect[2] - rect[0], units)} × ${formatLength(rect[3] - rect[1], units)}`
}

function objectCount(n) {
  return `${n} object${n > 1 ? 's' : ''}`
}

/** What the applied region simulates: the selected objects, a piece cut from some objects, or a cut-out piece. */
function regionDescription(region) {
  if (region.method === 'objects') return objectCount(region.components.length)
  if (region.within) return `a piece cut from ${objectCount(region.within.components.length)}`
  return 'a cut-out piece'
}

/** The end of the Cut tool hint: what the cut lines run across. */
function cutAcross(cutIn, stack) {
  if (cutIn) return ' the region - only its objects and its ground, its extra ground included - then pick the piece to keep.'
  if (stack) return ' the stack (they cut through every chip), then pick the piece to keep.'
  return ' the chip, then pick the piece to keep.'
}

/**
 * The Simulation region section of the side panel: simulate only part of the chip, plus extra ground on each side.
 *
 * The part is chosen by selected objects or by cut lines.
 *
 * @param {object} props
 * @param {string} props.units The design's length units.
 * @param {object|null} props.region The applied region, or null for the full chip.
 * @param {'objects'|'cut'} props.method How the region is chosen.
 * @param {(method: string) => void} props.setMethod
 * @param {string[]} props.selectedComps The objects selected in the full chip.
 * @param {{ x: number[], y: number[] }} props.cuts The vertical and horizontal cut lines.
 * @param {(axis: 'x'|'y', index: number) => void} props.onRemoveCut
 * @param {() => void} props.onClearCuts
 * @param {boolean} props.pickPiece Whether the next click on the canvas picks the piece to keep.
 * @param {(on: boolean) => void} props.setPickPiece
 * @param {number[]|null} props.pieceRect The piece picked, [x0, y0, x1, y1].
 * @param {{ left: string, right: string, top: string, bottom: string }} props.extend Extra ground per side (µm).
 * @param {(extend: object) => void} props.setExtend
 * @param {'region'|'full'} props.view Whether the canvas shows the region or the full chip.
 * @param {(view: string) => void} props.setView
 * @param {() => void} props.onApply Applies the region.
 * @param {() => void} props.onReset Goes back to the full chip.
 * @param {boolean} props.busy
 * @param {string|null} props.error
 * @param {() => void} props.onUseCutTool Switches the canvas to the Cut tool.
 * @param {boolean|null} [props.cutIn] Cut inside the objects region rather than the whole chip.
 * @param {object|null} [props.cutRegion] The objects region a cut can be made in.
 * @param {(on: boolean) => void} [props.setCutIn]
 * @param {{ bumps: number, hardstops: number }|null} [props.stack] For a chip stack loaded whole, how many bumps and
 *   hardstops it has.
 * @param {{ bumps: boolean, hardstops: boolean }|null} [props.fixtures] Which of them the piece kept includes.
 * @param {(fixtures: object) => void} [props.setFixtures]
 */
export default function RegionPanel({
  units,
  region,
  method,
  setMethod,
  selectedComps,
  cuts,
  onRemoveCut,
  onClearCuts,
  pickPiece,
  setPickPiece,
  pieceRect,
  extend,
  setExtend,
  view,
  setView,
  onApply,
  onReset,
  busy,
  error,
  onUseCutTool,
  cutIn = null,
  cutRegion = null,
  setCutIn,
  stack = null,
  fixtures = null,
  setFixtures,
}) {
  const nCuts = cuts.x.length + cuts.y.length
  const canApply = !busy && (method === 'objects' ? selectedComps.length > 0 : !!pieceRect)
  const anyExtend = SIDES.some((s) => Number(extend[s.key]) > 0)

  return (
    <section className="region-panel">
      <div className="region-head">
        <h3>Simulation region</h3>
        {region && (
          <div className="region-view" role="group" aria-label="Show">
            <button type="button" className={view === 'region' ? 'on' : ''} onClick={() => setView('region')}>
              Region
            </button>
            <button type="button" className={view === 'full' ? 'on' : ''} onClick={() => setView('full')}>
              Full chip
            </button>
          </div>
        )}
      </div>

      <p className="region-status">
        {region ? (
          <>
            Simulating{' '}
            <strong>
              {regionDescription(region)}
            </strong>
            , {dims(region.outer, units)}
            {region.method === 'objects' && <span className="muted"> ({region.components.join(', ')})</span>}
          </>
        ) : (
          stack ? 'Simulating the whole stack.' : 'Simulating the full chip.'
        )}
      </p>

      <div className="region-methods" role="tablist" aria-label="Region method">
        <button type="button" role="tab" aria-selected={method === 'objects'} className={method === 'objects' ? 'on' : ''}
          onClick={() => setMethod('objects')}>
          <MousePointerClick size={14} /> Selected objects
        </button>
        <button type="button" role="tab" aria-selected={method === 'cut'} className={method === 'cut' ? 'on' : ''}
          onClick={() => setMethod('cut')}>
          <Scissors size={14} /> Cut lines
        </button>
      </div>

      {method === 'objects' ? (
        <div className="region-body">
          <p className="hint">
            With the <strong>Object</strong> select tool, click objects in the full chip; Ctrl/Shift+click adds more.
            Only those objects are simulated, with ground everywhere else in their bounding box
            {stack ? ' - on every chip of the stack.' : '.'}
          </p>
          {selectedComps.length > 0 ? (
            <div className="region-chips">
              {selectedComps.map((c) => (
                <span key={c} className="region-chip">
                  {c}
                </span>
              ))}
            </div>
          ) : (
            <p className="hint muted">No objects selected.</p>
          )}
        </div>
      ) : (
        <div className="region-body">
          {cutRegion && (
            <label className="region-within">
              <input type="checkbox" checked={!!cutIn} onChange={(e) => setCutIn?.(e.target.checked)} />
              <span>
                Cut inside the region of {cutRegion.components.join(', ')}, not the whole
                chip
              </span>
            </label>
          )}
          <p className="hint">
            Use the <strong>Cut</strong> tool (<Scissors size={12} />, key C) to draw horizontal/vertical lines across
            {cutAcross(cutIn, stack)}
          </p>
          <div className="region-actions">
            <button type="button" className="btn btn-small" onClick={onUseCutTool}>
              <Scissors size={14} /> Draw cut lines
            </button>
            <button
              type="button"
              className={'btn btn-small' + (pickPiece ? ' btn-primary' : '')}
              onClick={() => setPickPiece(!pickPiece)}
              disabled={nCuts === 0}
              title={nCuts === 0 ? 'Draw at least one cut line first' : 'Then click the piece to keep'}
            >
              <Crop size={14} /> {pickPiece ? 'Click a piece…' : 'Pick piece to keep'}
            </button>
          </div>
          {nCuts > 0 && (
            <ul className="cut-list">
              {cuts.x.map((v, i) => (
                <li key={`x${i}`}>
                  Vertical at x = {formatLength(v, units)}
                  <button type="button" className="icon-btn" onClick={() => onRemoveCut('x', i)} aria-label="Remove cut">
                    <X size={13} />
                  </button>
                </li>
              ))}
              {cuts.y.map((v, i) => (
                <li key={`y${i}`}>
                  Horizontal at y = {formatLength(v, units)}
                  <button type="button" className="icon-btn" onClick={() => onRemoveCut('y', i)} aria-label="Remove cut">
                    <X size={13} />
                  </button>
                </li>
              ))}
              <li>
                <button type="button" className="link-btn" onClick={onClearCuts}>
                  clear all cuts
                </button>
              </li>
            </ul>
          )}
          {pieceRect && <p className="hint">Keeping a piece of {dims(pieceRect, units)}.</p>}
        </div>
      )}

      <fieldset className="region-extend">
        <legend>Extra ground plane beyond each side (µm)</legend>
        <div className="extend-grid">
          {SIDES.map((s) => (
            <label key={s.key}>
              <span>{s.label}</span>
              <input
                type="number"
                min="0"
                step="any"
                value={extend[s.key]}
                onChange={(e) => setExtend({ ...extend, [s.key]: e.target.value })}
                aria-label={`Extra ground ${s.label.toLowerCase()} (µm)`}
              />
            </label>
          ))}
        </div>
        {anyExtend && method === 'cut' && (
          <p className="hint">Metal cut at an extended side touches the added ground there (that end is shorted).</p>
        )}
        {stack && (
          <p className="hint">
            Added on every chip's ground plane, on each side where the region cuts that chip (not past a chip's own edge).
          </p>
        )}
      </fieldset>

      {stack && fixtures && (
        <fieldset className="region-extend region-fixtures">
          <legend>Between the chips, in the region</legend>
          <label className="region-within">
            <input type="checkbox" checked={!!fixtures.bumps} disabled={!stack.bumps}
              onChange={(e) => setFixtures?.({ ...fixtures, bumps: e.target.checked })} />
            <span>
              Include the bumps <span className="muted">(as the Model &amp; GDS tab models them)</span>
            </span>
          </label>
          <label className="region-within">
            <input type="checkbox" checked={!!fixtures.hardstops} disabled={!stack.hardstops}
              onChange={(e) => setFixtures?.({ ...fixtures, hardstops: e.target.checked })} />
            <span>
              Include the hardstops <span className="muted">(silicon posts)</span>
            </span>
          </label>
          {!stack.bumps && !stack.hardstops && <p className="hint muted">The stack has no bumps or hardstops.</p>}
        </fieldset>
      )}

      <div className="region-actions">
        <button type="button" className="btn btn-primary btn-small" disabled={!canApply} onClick={onApply}>
          {busy ? <Loader2 size={14} className="spin" /> : <Crop size={14} />} Apply region
        </button>
        {region && (
          <button type="button" className="btn btn-small" onClick={onReset} disabled={busy}>
            <RotateCcw size={14} /> Full chip
          </button>
        )}
      </div>
      {error && <p className="region-error">{error}</p>}
    </section>
  )
}
