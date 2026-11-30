import { useState } from 'react'
import { ArrowDown, ArrowUp, Circle, Grid3x3, LayoutGrid, MousePointerClick, Plus, RotateCcw, RotateCw, Square, SquareDashed, Trash2 } from 'lucide-react'
import {
  MARKER_LABEL, MATERIALS, PART_CLEARANCE, PART_FILE, PART_STATE, PRESETS, addChip, applyPreset, bumpProblemsOf, chipLabel, chipOwnName, chipsMissing, clearanceOf, colorOfChip, groupOfBump, isStacked, MAX_CHIPS, markerById, mergeUnderbumps, moveChip, partShaped, placeDefaults, placeMissing, placeOf, presetOf, removeChip,
  removeMarkers, rotateMarkers, setBumpPads, setChipCount, setGroupMargins, setHardstopClearance, stackOf, ubmOf, unmergeUnderbumps, updateChip, updateFixtureChecked, updateHole, zLayout,
} from '../utils/stackDoc.js'
import { BUMP_CORNER_ZONE, BUMP_MIN_GAP, BUMP_PADS, minBumpPitch, tidyGroups } from '../utils/bumpRules.js'
import { foundryOf, presetSizes, presetsOf } from '../utils/foundry.js'
import './StackPanel.css'

// What a kind of part keeps between visits of the panel's kind buttons: the sizes typed for it.
const PLACE_KEYS = ['size', 'shape', 'pitchX', 'pitchY', 'margin', 'clearance']

const PRESET_CHIPS = { single: 1, flip: 2, interposer: 3 }

// Whether `text` is a typed number below `min`.
function typedBelow(text, min) {
  if (text == null || text.trim() === '' || !Number.isFinite(Number(text))) return false
  return min !== null && Number(text) < min
}

// A number box that keeps what is typed until it is a good number, so the document only ever holds good ones.
// `minNote` is shown under the box while what is typed is a number below `min`. A value of null is not set yet: the
// box is empty and, with `missing`, marked as one that must be typed.
function Num({ label, value, onCommit, min = null, disabled = false, minNote = null, missing = false }) {
  const [text, setText] = useState(null)
  const below = minNote && typedBelow(text, min)
  const unset = value === null || value === undefined || Number.isNaN(value)
  const input = (
    <input
      className={`sim-input sp-num${missing && unset && !disabled ? ' sp-missing' : ''}`}
      type="text"
      inputMode="decimal"
      aria-label={label}
      aria-invalid={missing && unset && !disabled ? 'true' : undefined}
      placeholder={missing && !disabled ? 'set' : undefined}
      disabled={disabled}
      value={text ?? (unset ? '' : String(value))}
      onChange={(e) => {
        setText(e.target.value)
        const v = Number(e.target.value)
        if (e.target.value.trim() !== '' && Number.isFinite(v) && (min === null || v >= min)) onCommit(v)
      }}
      onBlur={() => setText(null)}
    />
  )
  if (!below) return input
  return (
    <>
      {input}
      <span className="sp-num-note" role="alert">
        {minNote}
      </span>
    </>
  )
}

// mm to µm, rounded to 0.1 nm so the box shows what was typed. Null when no value is set.
const um = (mm) => (mm === null || mm === undefined || mm === '' ? null : Math.round(Number(mm) * 1e7) / 1e4)

// The number of predetermined hardstop positions: every crossing of the grid's x and y lines.
function hardstopPositions(grid) {
  return (grid.x?.length ?? 0) * (grid.y?.length ?? 0)
}

/**
 * The gap box (µm) between a chip and the one under it: the empty space the bumps and hardstops fill.
 *
 * It is shown between the chips in the stack panel and in the 3D view's toolbar.
 *
 * @param {object} props
 * @param {object} props.doc The design document.
 * @param {(doc: object, key?: string) => void} props.setDoc Replaces the document; `key` merges typing into one undo step.
 * @param {object} props.chip The upper chip, which holds the gap (mm).
 * @param {object} props.under The chip below it.
 */
export function ChipGap({ doc, setDoc, chip, under }) {
  const name = (c) => chipLabel(doc, c.id)
  return (
    <label className="stack-gap-field" title={`The vacuum gap between the metal of ${name(chip)} and the metal of ${name(under)} - the height of the bumps between them. In Simulate the substrates are this plus their facing metal's thickness apart (a metal drawn as a 2D sheet adds nothing: the gap is then between the substrates)`}>
      <span>
        Gap {name(chip)} ↕ {name(under)}
      </span>
      <span className="stack-gap-input">
        <Num label={`Gap between ${chip.id} and ${under.id}`} value={um(chip.gap)} min={0} missing onCommit={(v) => setDoc(updateChip(doc, chip.id, { gap: v / 1000 }), `chip-${chip.id}-g`)} /> µm
      </span>
    </label>
  )
}
const KINDS = [
  { id: 'bump', label: 'Indium bump', icon: Circle, stack: true },
  { id: 'hardstop', label: 'Hardstop', icon: Square, stack: true },
  { id: 'hole', label: 'Flux hole', icon: SquareDashed, stack: false },
]

// One selected bump, hardstop or flux hole: where it is, its size and shape. A change that would make a bump break the
// bump rules, by moving it into a corner zone or too near another bump, is refused with the reason.
function MarkerEdit({ doc, setDoc, id }) {
  const [refused, setRefused] = useState(null)
  const found = markerById(doc, id)
  if (!found) return null
  const { item, kind } = found
  const stack = stackOf(doc)
  const change = (patch, key) => {
    if (kind === 'hole') {
      setDoc(updateHole(doc, id, patch), key)
      return
    }
    const r = updateFixtureChecked(doc, id, patch)
    setRefused(r.error ?? null)
    if (!r.error) setDoc(r.doc, key)
  }
  return (
    <div className="stack-fixture-edit" role="group" aria-label={`Properties of ${id}`}>
      <p className="muted">
        <strong>{id}</strong> {MARKER_LABEL[kind]}
        {kind === 'hole' && item.chip ? ` in ${chipLabel(doc, item.chip)}` : ''}
        {kind === 'hole' ? ' (its own chip\'s frame)' : ''}
      </p>
      <div className="stack-grid">
        <label>
          x (mm)
          <Num label={`${id} x`} value={item.x} onCommit={(v) => change({ x: v }, `fx-${id}-x`)} />
        </label>
        <label>
          y (mm)
          <Num label={`${id} y`} value={item.y} onCommit={(v) => change({ y: v }, `fx-${id}-y`)} />
        </label>
        <label>
          {item.shape === 'round' ? 'Diameter' : 'Side'} (µm)
          <Num label={`${id} size`} value={um(item.size)} min={0.1} disabled={partShaped(kind)} onCommit={(v) => change({ size: v / 1000 }, `fx-${id}-s`)} />
        </label>
        <label title={partShaped(kind) ? `Every ${MARKER_LABEL[kind]} has the shape of the ${PART_FILE[kind]} component (Component Builder)` : undefined}>
          Shape
          <select className="sim-input" aria-label={`${id} shape`} value={item.shape} disabled={partShaped(kind)} onChange={(e) => change({ shape: e.target.value })}>
            <option value="round">round</option>
            <option value="square">square</option>
          </select>
        </label>
        {kind !== 'hole' && (
          <label>
            Stands on
            <select className="sim-input" aria-label={`${id} stands on`} value={item.chip} onChange={(e) => change({ chip: e.target.value })}>
              {stack.slice(0, -1).map((c) => (
                <option key={c.id} value={c.id}>
                  {chipLabel(doc, c.id)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {refused && (
        <p className="stack-bump-refused" role="alert">
          Not changed: {refused}
        </p>
      )}
    </div>
  )
}

// The bumps that break the bump rules, in a design whose bumps break the current rules. They are listed and drawn in the error color,
// never changed.
function BumpProblems({ doc, onSelection }) {
  const problems = bumpProblemsOf(doc)
  if (!problems.size) return null
  const list = [...problems]
  return (
    <div className="stack-bump-problems" role="alert" aria-label="Bumps that break the bump rules">
      <p>
        <strong>
          {list.length} bump{list.length === 1 ? ' breaks' : 's break'} the bump rules
        </strong>{' '}
        <button type="button" className="link-button" onClick={() => onSelection(new Set(problems.keys()))}>
          Select {list.length === 1 ? 'it' : 'them'}
        </button>
      </p>
      <ul>
        {list.slice(0, 8).map(([id, text]) => (
          <li key={id}>
            {id}: {text}
          </li>
        ))}
        {list.length > 8 && <li>and {list.length - 8} more</li>}
      </ul>
    </div>
  )
}

// The ids of the components on the chips of `stack` from index `from` up. A component with no chip is on the bottom one.
function componentsAbove(doc, stack, from) {
  return doc.instances.filter((i) => stack.slice(from).some((c) => c.id === (i.chip ?? stack[0].id)))
}

/**
 * The design's chip stack panel.
 *
 * It starts from a preset (single chip, flip chip, or flip chip on an interposer), then sets every chip's size,
 * thickness, material, which way its patterned face looks, where it sits over the others and how far above the one
 * below it. Then come the small features placed many at a time: indium bumps and hardstops between two chips, and flux
 * holes in a chip's ground plane, also on a single chip. They go down one per click, as a grid over a rectangle dragged
 * on the canvas, or as a grid over the whole chip. They are selected on the canvas (click, Ctrl or Shift click, or a box
 * drawn with Ctrl or Shift) and removed with Delete.
 *
 * @param {object} props
 * @param {object} props.doc The design document.
 * @param {(doc: object, key?: string) => void} props.setDoc Replaces the document; `key` merges typing into one undo step.
 * @param {string|null} props.activeId The chip shown on the canvas.
 * @param {(id: string|null) => void} props.onActive Shows another chip.
 * @param {{kind: string, on: string, size: number|null, shape: string|null, pitchX: number|null,
 *   pitchY: number|null, margin: number|null, clearance: number|null, useGrid?: boolean, useHardstopGrid?: boolean}}
 *   props.place What the canvas puts down and how (mm). Null is a value not typed yet.
 * @param {(place: object) => void} props.onPlace Replaces `place`.
 * @param {'single'|'area'|null} props.placing How the canvas is putting them down, or null when it is not.
 * @param {(placing: string|null) => void} props.onPlacing Starts or stops placing.
 * @param {() => void} props.onFillChip Puts a grid over the whole chip now.
 * @param {Set<string>} props.selection The selected ids.
 * @param {(selection: Set<string>) => void} props.onSelection Replaces the selection.
 * @param {(kind: string) => void} [props.onDefinePart=null] Opens the Component Builder on a new IndiumBump or HardStop.
 * @param {(kind: string) => void} [props.onEditPart=null] Opens the existing bump or hardstop part in the Component
 *   Builder.
 * @param {boolean} [props.showHardstopGrid=false] Whether the predetermined hardstop positions are drawn.
 * @param {(show: boolean) => void} [props.onShowHardstopGrid=null] Shows or hides them.
 */
export default function StackPanel({ doc, setDoc, activeId, onActive, place: placeRaw, onPlace, placing, onPlacing, onFillChip, selection, onSelection, onDefinePart = null, onEditPart = null, showHardstopGrid = false, onShowHardstopGrid = null }) {
  const place = placeOf(placeRaw) // the size and shape of the IndiumBump / HardStop file, once the user has drawn it
  const foundry = foundryOf(doc)
  // null when there is no foundry: then the stack takes as many chips as wanted.
  const presets = presetsOf(foundry)
  const stack = stackOf(doc)
  const stacked = isStacked(doc)
  const z = stacked ? zLayout(stack) : []
  const kind = place.kind
  const kindInfo = KINDS.find((k) => k.id === kind)
  const usable = (k) => !k.stack || stacked
  // A bump grid's pitch is never below the diameter plus the bump gap, so a larger bump takes a pitch already typed up
  // with it.
  const set = (patch) => {
    const next = { ...placeRaw, ...patch }
    if (next.kind === 'bump' && next.size > 0) {
      const least = Math.round(minBumpPitch(next.size) * 1e7) / 1e7
      if (next.pitchX !== null && next.pitchX !== undefined) next.pitchX = Math.max(next.pitchX, least)
      if (next.pitchY !== null && next.pitchY !== undefined) next.pitchY = Math.max(next.pitchY, least)
    }
    onPlace(next)
  }
  // Picking another kind keeps what was typed for this one, for when it is picked again.
  const pickKind = (k) => {
    const saved = { ...(placeRaw.saved ?? {}), [kind]: Object.fromEntries(PLACE_KEYS.map((key) => [key, placeRaw[key] ?? null])) }
    onPlace({ ...placeRaw, saved, kind: k, ...placeDefaults(k), ...(saved[k] ?? {}) })
  }
  // Bumps go on the predetermined grid, whose spacing replaces the spacing fields.
  const gridOn = kind === 'bump' && Boolean(place.useGrid && doc.bump_grid)
  // Hardstops go on the predetermined hardstop positions.
  const hsGridOn = kind === 'hardstop' && Boolean(place.useHardstopGrid && doc.hardstop_grid)
  // The predetermined bump grid's spacing and the point it goes through are all the user's. They are written to the
  // design once all three are set.
  const [gridDraft, setGridDraft] = useState({})
  const gridNow = { ...(doc.bump_grid ?? {}), ...gridDraft }
  const setGrid = (patch) => {
    const next = { ...gridNow, ...patch }
    if (next.pitch > 0 && Number.isFinite(next.x) && Number.isFinite(next.y)) {
      setGridDraft({})
      setDoc({ ...doc, bump_grid: { pitch: next.pitch, x: next.x, y: next.y } }, 'bump-grid')
    } else setGridDraft(next)
  }
  const leastPitch = kind === 'bump' && place.size > 0 ? um(minBumpPitch(place.size)) : 0.1
  let pitchNote = null
  if (kind === 'bump' && place.size > 0) {
    if (BUMP_MIN_GAP > 0) pitchNote = `At least ${leastPitch} µm: the diameter plus the ${um(BUMP_MIN_GAP)} µm bumps keep apart`
    else pitchNote = `At least ${leastPitch} µm: the diameter (bumps may not overlap)`
  }
  const below = stack.slice(0, -1)
  const counts = { bump: 0, hardstop: 0, hole: (doc.flux_holes ?? []).length }
  for (const f of doc.fixtures ?? []) counts[f.kind] += 1
  const selected = selection ?? new Set()
  const only = selected.size === 1 ? [...selected][0] : null
  const holesChip = stacked ? activeId : null
  const ubm = ubmOf(doc) // the design's UBM square side, else the IndiumBump file's (null: none yet)
  const ubmFromPart = BUMP_PADS.middle > 0 // the IndiumBump file gives it: changed there
  const clearance = clearanceOf(doc) // the design's hardstop clearance, else the HardStop file's (null: none yet)
  const clearanceFromPart = PART_CLEARANCE.hardstop !== null
  // what must still be typed before the canvas can put one down (one at a time / a grid), and the chips' missing sizes
  const missingOne = placeMissing(doc, place, 'single')
  const missingGrid = placeMissing(doc, place, 'grid')
  const chipGaps = chipsMissing(doc)
  const [padsRefused, setPadsRefused] = useState(null)
  const [mergeNote, setMergeNote] = useState(null)
  const setPads = (patch) => {
    const r = setBumpPads(doc, patch)
    setPadsRefused(r.error ?? null)
    if (!r.error) setDoc(r.doc, `bump-pads-${Object.keys(patch)[0]}`)
  }
  const groups = tidyGroups(doc.bump_groups, doc.fixtures)
  const setMargins = (id, patch) => {
    const r = setGroupMargins(doc, id, patch)
    setPadsRefused(r.error ?? null)
    if (!r.error) setDoc(r.doc, `bump-group-${id}-${Object.keys(patch)[0]}`)
  }
  const selectedBumps = [...selected].filter((id) => markerById(doc, id)?.kind === 'bump')
  // The merged groups with a bump selected.
  const groupsOfSelection = new Set(groups.filter((g) => g.members.some((m) => selected.has(m))).map((g) => g.id))
  const holesChipName = stacked ? chipLabel(doc, activeId) : 'the chip'

  // Shows a refused rotate or merge, else applies it.
  const applyMarkerChange = (result) => {
    setMergeNote(result.error ?? null)
    if (!result.error) setDoc(result.doc)
  }

  function changeChipCount(e) {
    const n = Math.round(Number(e.target.value))
    if (!Number.isFinite(n) || n < 1) return
    const now = stacked ? stack.length : 1
    const lost = n < now ? componentsAbove(doc, stack, n).length : 0
    if (lost) {
      const taken = now - n
      const question = `Take ${taken} chip${taken > 1 ? 's' : ''} off the top? ${lost} component${lost > 1 ? 's go' : ' goes'} with them.`
      if (!window.confirm(question)) return
    }
    setDoc(setChipCount(doc, n))
    onActive(null)
    onSelection(new Set())
  }

  function changePreset(e) {
    const id = e.target.value
    if (id === 'custom') return
    const question = 'Start the stack again? Every component goes back to the bottom chip and the bumps are removed.'
    if (doc.instances.length > 0 && stacked && !window.confirm(question)) return
    setDoc(applyPreset(doc, id, presetSizes(foundry, id)))
    onActive(null)
    onSelection(new Set())
  }

  function removeChipAsked(c) {
    const n = doc.instances.filter((x) => (x.chip ?? stack[0].id) === c.id).length
    if (n && !window.confirm(`Remove ${chipLabel(doc, c.id)}? ${n > 1 ? `Its ${n} components go` : 'Its 1 component goes'} with it.`)) return
    setDoc(removeChip(doc, c.id))
    onActive(null)
  }

  // Selects every flux hole of the chip shown, or every bump or hardstop on the chip they stand on.
  function selectAll() {
    let ids
    if (kind === 'hole') ids = (doc.flux_holes ?? []).filter((h) => (h.chip ?? null) === holesChip).map((h) => h.id)
    else ids = (doc.fixtures ?? []).filter((f) => f.kind === kind && f.chip === place.on).map((f) => f.id)
    onSelection(new Set(ids))
  }

  // The merged groups with a selected bump come first.
  const sortedGroups = [...groups].sort((a, b) => Number(groupsOfSelection.has(b.id)) - Number(groupsOfSelection.has(a.id)))

  return (
    <section aria-label="Chip stack" className="stack-panel" data-tour="chip-stack">
      {/* What is selected and what can be done with it, first and pinned while the panel scrolls. */}
      {selected.size > 0 && (
        <div className="stack-selection stack-selection-top" role="group" aria-label="Selected">
          <span>
            <strong>{selected.size}</strong> selected
          </span>
          <button
            type="button"
            className="btn btn-danger btn-small"
            onClick={() => {
              setDoc(removeMarkers(doc, [...selected]))
              onSelection(new Set())
            }}
          >
            <Trash2 size={13} aria-hidden="true" /> Delete
          </button>
          <button type="button" className="btn btn-small" onClick={() => onSelection(new Set())}>
            Clear
          </button>
          <button
            type="button"
            className="btn btn-small"
            aria-label="Rotate selected bumps 90° counter-clockwise"
            title="Turn the selected bumps, hardstops and flux holes 90° counter-clockwise about their middle (R); merged groups turn whole"
            onClick={() => applyMarkerChange(rotateMarkers(doc, [...selected], 90))}
          >
            <RotateCcw size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn btn-small"
            aria-label="Rotate selected bumps 90° clockwise"
            title="Turn them 90° clockwise (Shift+R)"
            onClick={() => applyMarkerChange(rotateMarkers(doc, [...selected], -90))}
          >
            <RotateCw size={13} aria-hidden="true" />
          </button>
          {selectedBumps.length >= 2 && (
            <button
              type="button"
              className="btn btn-small"
              title="One rectangle on each underbump layer around the squares of the selected bumps (each keeps its own circle)"
              onClick={() => applyMarkerChange(mergeUnderbumps(doc, selectedBumps))}
            >
              Merge underbumps
            </button>
          )}
          {selectedBumps.some((b) => groupOfBump(doc, b)) && (
            <button
              type="button"
              className="btn btn-small"
              title="Every selected bump its own underbump squares again"
              onClick={() => {
                setMergeNote(null)
                setDoc(unmergeUnderbumps(doc, selectedBumps))
              }}
            >
              Unmerge
            </button>
          )}
          {mergeNote && (
            <span className="stack-bump-refused" role="alert">
              {mergeNote}
            </span>
          )}
        </div>
      )}
      <h2>Chip stack</h2>
      {presets === null ? (
        <label className="lp-field" title="No foundry: the stack is as many chips as you want, each added on top facing the other way from the one under it">
          <span>Chips in the stack</span>
          <input
            className="sim-input"
            type="number"
            min="1"
            max={MAX_CHIPS}
            step="1"
            aria-label="Chips in the stack"
            value={stacked ? stack.length : 1}
            onChange={changeChipCount}
          />
        </label>
      ) : (
      <label className="lp-field">
        <span>Stack</span>
        <select
          className="sim-input"
          aria-label="Stack preset"
          value={presetOf(doc)}
          title="The kind of stack this design is. Picking another one starts the stack again as that kind."
          onChange={changePreset}
        >
          {PRESETS.filter((p) => presets.includes(p.id)).map((p) => (
            <option key={p.id} value={p.id} title={p.hint}>
              {p.label}
              {PRESET_CHIPS[p.id] > 1 ? ` (${PRESET_CHIPS[p.id]} chips)` : ''}
            </option>
          ))}
          {(presetOf(doc) === 'custom' || !presets.includes(presetOf(doc))) && (
            <option value={presetOf(doc)} disabled>
              Your own stack ({stack.length} chips)
            </option>
          )}
        </select>
      </label>
      )}

      {stacked && (
        <ol className="stack-chips" aria-label="Chips, top of the stack first">
          {[...stack].reverse().map((c, ri) => {
            const i = stack.length - 1 - ri
            const level = z[i]
            const under = i > 0 ? stack[i - 1] : null
            return [
              <li key={c.id} className={`stack-chip${activeId === c.id ? ' active' : ''}`} data-chip={c.id}>
                <div className="stack-chip-head">
                  <button type="button" className="stack-chip-name" aria-pressed={activeId === c.id} onClick={() => onActive(c.id)} title="Design this chip">
                    <span className="stack-swatch" style={{ background: colorOfChip(doc, c.id) }} aria-hidden="true" />
                    <strong>{chipLabel(doc, c.id)}</strong>
                    <span className="muted"> {c.flipped ? 'face down' : 'face up'}</span>
                  </button>
                  <button type="button" className="icon-btn" aria-label={`Move ${c.id} up`} disabled={i === stack.length - 1} onClick={() => setDoc(moveChip(doc, c.id, 1))}>
                    <ArrowUp size={13} />
                  </button>
                  <button type="button" className="icon-btn" aria-label={`Move ${c.id} down`} disabled={i === 0} onClick={() => setDoc(moveChip(doc, c.id, -1))}>
                    <ArrowDown size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove ${c.id}`}
                    onClick={() => removeChipAsked(c)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
                <div className="stack-grid">
                  <label title="Optional: shown after the level (Level 2 · readout). The level follows the chip when the stack is reordered.">
                    Name (optional)
                    <input className="sim-input" aria-label={`${c.id} name`} placeholder="none" value={chipOwnName(c)} onChange={(e) => setDoc(updateChip(doc, c.id, { name: e.target.value }), `chip-${c.id}-name`)} />
                  </label>
                  <label>
                    Material
                    <select className="sim-input" aria-label={`${c.id} material`} value={c.material} onChange={(e) => setDoc(updateChip(doc, c.id, { material: e.target.value }))}>
                      {[...new Set([...MATERIALS, c.material])].map((m) => (
                        <option key={m}>{m}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Width (mm)
                    <Num label={`${c.id} width`} value={c.size_x} min={0.01} onCommit={(v) => setDoc(updateChip(doc, c.id, { size_x: v }), `chip-${c.id}-x`)} />
                  </label>
                  <label>
                    Height (mm)
                    <Num label={`${c.id} height`} value={c.size_y} min={0.01} onCommit={(v) => setDoc(updateChip(doc, c.id, { size_y: v }), `chip-${c.id}-y`)} />
                  </label>
                  <label title="The substrate's thickness: yours to set (there is none built in)">
                    Thickness (mm)
                    <Num label={`${c.id} thickness`} value={c.thickness} min={0.001} missing onCommit={(v) => setDoc(updateChip(doc, c.id, { thickness: v }), `chip-${c.id}-t`)} />
                  </label>
                  <label title="Where the chip's center is, in the frame shared by all the chips">
                    Offset x (mm)
                    <Num label={`${c.id} offset x`} value={c.dx} onCommit={(v) => setDoc(updateChip(doc, c.id, { dx: v }), `chip-${c.id}-dx`)} />
                  </label>
                  <label>
                    Offset y (mm)
                    <Num label={`${c.id} offset y`} value={c.dy} onCommit={(v) => setDoc(updateChip(doc, c.id, { dy: v }), `chip-${c.id}-dy`)} />
                  </label>
                </div>
                <label className="stack-flip" title="The patterned face looks down, towards the chip below: this chip is designed as seen from its own patterned face, which is the mirror image of the shared frame">
                  <input type="checkbox" aria-label={`${c.id} face down`} checked={Boolean(c.flipped)} onChange={(e) => setDoc(updateChip(doc, c.id, { flipped: e.target.checked }))} /> Patterned face down (flipped)
                </label>
                <p className="muted stack-z">
                  {under ? (um(c.gap) === null ? `Set its gap above ${chipLabel(doc, under.id)}; ` : `${um(c.gap)} µm above ${chipLabel(doc, under.id)}; `) : 'The bottom of the stack; '}
                  {c.thickness > 0 ? `z ${level.z_bottom.toFixed(3)} to ${level.z_top.toFixed(3)} mm, patterned face at ${level.z_face.toFixed(3)}` : 'set its thickness for its height'}
                </p>
              </li>,
              under && (
                <li key={`${c.id}-gap`} className="stack-gap" aria-label={`Between ${chipLabel(doc, c.id)} and ${chipLabel(doc, under.id)}`}>
                  <ChipGap doc={doc} setDoc={setDoc} chip={c} under={under} />
                </li>
              ),
            ]
          })}
        </ol>
      )}

      <button
        type="button"
        className="btn btn-small"
        disabled={chipGaps.length > 0}
        onClick={() => {
          const r = addChip(doc)
          setDoc(r.doc)
          onActive(r.id)
        }}
        title={chipGaps.length ? 'Set the thickness and gap of the chips there are first' : 'Add a chip on top of the stack (its thickness and its gap to the chip below are yours to set)'}
      >
        <Plus size={13} aria-hidden="true" /> Add a chip
      </button>
      {chipGaps.length > 0 && (
        <p className="stack-missing" role="note" aria-label="Chip sizes to set">
          To set: {chipGaps.map((m) => `${chipLabel(doc, m.id)} ${m.what.join(' and ')}`).join('; ')}.
        </p>
      )}

      <div className="stack-fixtures" role="group" aria-label="Bumps, hardstops and flux holes">
        <h3>{stacked ? 'Bumps, hardstops and flux holes' : 'Flux holes'}</h3>
        {stacked && (
          <div className="stack-kinds" role="radiogroup" aria-label="What to place">
            {KINDS.map((k) => (
              <button
                key={k.id}
                type="button"
                role="radio"
                aria-checked={kind === k.id}
                className={`btn btn-small${kind === k.id ? ' btn-primary' : ''}`}
                disabled={!usable(k)}
                onClick={() => pickKind(k.id)}
              >
                <k.icon size={13} aria-hidden="true" /> {k.label}
              </button>
            ))}
          </div>
        )}
        <div className="stack-grid">
          {kind === 'hole' ? (
            <label title="Flux holes go in the ground plane of the chip shown on the canvas">
              In
              <input className="sim-input" aria-label="Holes in" value={holesChipName} disabled />
            </label>
          ) : (
            <label className="stack-wide" title="The chip it stands on; it reaches up to the chip above">
              Stands on
              <select className="sim-input" aria-label="Stands on" value={place.on ?? ''} onChange={(e) => set({ on: e.target.value })}>
                {below.map((c) => (
                  <option key={c.id} value={c.id}>
                    {chipLabel(doc, c.id)} (under {chipLabel(doc, stack[stack.indexOf(c) + 1].id)})
                  </option>
                ))}
              </select>
            </label>
          )}
          <label title={partShaped(kind) ? `The shape of every ${MARKER_LABEL[kind]}: the ${PART_FILE[kind]} component (Component Builder)` : `The size of new ${MARKER_LABEL[kind]}s: yours to set`}>
            {place.shape === 'round' ? 'Diameter' : place.shape === 'square' ? 'Side' : 'Size'} (µm)
            <Num key={`size-${kind}`} label="Size of new ones" value={um(place.size)} min={0.1} disabled={partShaped(kind)} missing onCommit={(v) => set({ size: v / 1000 })} />
          </label>
          <label>
            Shape
            <select
              className={`sim-input${!place.shape && !partShaped(kind) ? ' sp-missing' : ''}`}
              aria-label="Shape of new ones"
              aria-invalid={!place.shape && !partShaped(kind) ? 'true' : undefined}
              value={place.shape ?? ''}
              disabled={partShaped(kind)}
              onChange={(e) => set({ shape: e.target.value || null })}
            >
              {!place.shape && <option value="">choose</option>}
              <option value="round">round</option>
              <option value="square">square</option>
            </select>
          </label>
          {kind === 'bump' && (
            <label title={ubmFromPart ? 'The underbump metal square under every bump (UBM), centered on it: the IndiumBump component\'s ubm square' : 'The underbump metal square under every bump of the design (UBM), centered on it: yours to set'}>
              UBM square (µm)
              <Num label="UBM square" value={um(ubm)} min={0.1} disabled={ubmFromPart} missing onCommit={(v) => setPads({ middle: v / 1000 })} />
            </label>
          )}
          {kind === 'hardstop' && (
            <label title={clearanceFromPart ? 'The opening in the metal of the chip below around every hardstop: the HardStop component\'s clearance square' : 'The side of the square opening in the metal of the chip below around every hardstop (a hardstop stands on the substrate); 0: no opening'}>
              Clearance (µm)
              <Num label="Hardstop clearance" value={um(clearance)} min={0} disabled={clearanceFromPart} missing onCommit={(v) => setDoc(setHardstopClearance(doc, v / 1000), 'hardstop-clearance')} />
            </label>
          )}
        </div>
        {stacked && doc.hardstop_grid && (
          // The design's predetermined hardstop positions, only drawn on the canvas; nothing is placed.
          <label className="stack-hardstop-grid" title="Every crossing of the design's hardstop grid lines (hardstop_grid), drawn dashed on the canvas; a hardstop is not placed there">
            <input type="checkbox" checked={showHardstopGrid} onChange={(e) => onShowHardstopGrid?.(e.target.checked)} disabled={!onShowHardstopGrid} />
            Show the predetermined hardstop positions ({hardstopPositions(doc.hardstop_grid)})
          </label>
        )}
        {stacked && !doc.hardstop_grid && kind === 'hardstop' && (
          <p className="muted stack-hardstop-grid">
            This design has no predetermined hardstop positions (hardstop_grid in its file). Reopen the
            design (File, Open) to pick up a hardstop_grid added to its file.
          </p>
        )}
        {PART_FILE[kind] && (
          // Every bump or hardstop can take the shape of a Component Builder file the user draws. Once it is drawn,
          // every one follows it.
          <div className="stack-part-file" role="group" aria-label={`${PART_FILE[kind]} shape`}>
            <p className="muted">
              {PART_STATE[kind].defined
                ? `Shape, size${kind === 'bump' ? ', UBM' : ', clearance'}: the ${PART_FILE[kind]} component you drew.`
                : `No ${PART_FILE[kind]} shape yet: new ${MARKER_LABEL[kind]}s take the size and shape above. Define one to draw it in the Component Builder; every ${MARKER_LABEL[kind]} then takes it.`}
            </p>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => onDefinePart?.(kind)}
              disabled={!onDefinePart || PART_STATE[kind].exists}
              title={PART_STATE[kind].exists ? `${PART_FILE[kind]} is defined: edit it` : `Open the Component Builder on a new, empty ${PART_FILE[kind]} to draw`}
            >
              Define {PART_FILE[kind]} shape
            </button>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => onEditPart?.(kind)}
              disabled={!onEditPart || !PART_STATE[kind].exists}
              title={PART_STATE[kind].exists ? `Edit ${PART_FILE[kind]} in the Component Builder` : `Define the ${PART_FILE[kind]} shape first`}
            >
              Edit {PART_FILE[kind]} shape
            </button>
          </div>
        )}
        {kind === 'bump' && groups.length > 0 && (
          // One short row per merged group, the selected ones first, folded away unless the selection has some of them.
          <details className="stack-groups" open={groupsOfSelection.size > 0} key={groupsOfSelection.size > 0 ? 'sel' : 'all'}>
            <summary>Merged underbumps ({groups.length})</summary>
            <table className="stack-groups-table" aria-label="Merged underbumps">
              <thead>
                <tr>
                  <th scope="col">Group</th>
                  <th scope="col" title="How far its rectangles reach past its bumps' squares, on the left and on the right (0: tight around them)">Margin x (µm)</th>
                  <th scope="col" title="How far its rectangles reach past its bumps' squares, below and above (0: tight around them)">Margin y (µm)</th>
                </tr>
              </thead>
              <tbody>
                {sortedGroups.map((g) => (
                  <tr key={g.id} className={groupsOfSelection.has(g.id) ? 'selected' : undefined}>
                    <td title={`Merged underbumps of ${g.members.join(', ')}`}>
                      {g.id} <span className="muted">· {g.members.length}</span>
                    </td>
                    <td>
                      <Num label={`${g.id} margin x`} value={um(g.margin_x ?? 0)} min={0} onCommit={(v) => setMargins(g.id, { margin_x: v / 1000 })} />
                    </td>
                    <td>
                      <Num label={`${g.id} margin y`} value={um(g.margin_y ?? 0)} min={0} onCommit={(v) => setMargins(g.id, { margin_y: v / 1000 })} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
        {padsRefused && (
          <p className="stack-bump-refused" role="alert">
            Not changed: {padsRefused}
          </p>
        )}

        <div className="stack-place" role="group" aria-label="How to place them">
          <button type="button" className={`btn btn-small${placing === 'single' ? ' btn-primary' : ''}`} aria-pressed={placing === 'single'} disabled={missingOne.length > 0 && placing !== 'single'} onClick={() => onPlacing(placing === 'single' ? null : 'single')} title={missingOne.length ? `Set the ${missingOne.join(', ')} first` : 'Click on the canvas to put one down at a time; Escape stops'}>
            <MousePointerClick size={13} aria-hidden="true" /> One at a time
          </button>
          <button type="button" className={`btn btn-small${placing === 'area' ? ' btn-primary' : ''}`} aria-pressed={placing === 'area'} disabled={missingGrid.length > 0 && placing !== 'area'} onClick={() => onPlacing(placing === 'area' ? null : 'area')} title={missingGrid.length ? `Set the ${missingGrid.join(', ')} first` : 'Drag a rectangle on the canvas: a grid fills it; Escape stops'}>
            <Grid3x3 size={13} aria-hidden="true" /> Grid in an area
          </button>
          <button type="button" className="btn btn-small" disabled={missingGrid.length > 0} onClick={onFillChip} title={missingGrid.length ? `Set the ${missingGrid.join(', ')} first` : kind === 'hole' ? `A grid over the whole ground plane of ${holesChipName}` : 'A grid over where the two chips overlap'}>
            <LayoutGrid size={13} aria-hidden="true" /> Grid over the chip
          </button>
        </div>
        {missingGrid.length > 0 && (
          <p className="stack-missing" role="note" aria-label="Sizes to set">
            {missingOne.length ? `To place one, set the ${missingOne.join(', ')}` : 'One at a time is ready'}
            {missingGrid.length > missingOne.length ? `; for a grid also the ${missingGrid.filter((m) => !missingOne.includes(m)).join(', ')}` : ''}. Nothing is filled in for you.
          </p>
        )}
        {kind === 'bump' && (
          <>
            <label
              className="stack-use-grid"
              title="The design's own bump positions: a square grid, kept with the design. Grid in an area and Grid over the chip put bumps on its points only - none in a corner zone, too near another bump or a structure, or nearer the edge than the distance from edge. Its spacing and the point it goes through are yours to set."
            >
              <input type="checkbox" checked={Boolean(place.useGrid)} onChange={(e) => set({ useGrid: e.target.checked })} />
              Use predetermined grid{doc.bump_grid && <span className="muted"> ({um(doc.bump_grid.pitch)} µm)</span>}
            </label>
            {place.useGrid && (
              <div className="stack-grid" role="group" aria-label="Predetermined grid">
                <label title="From the center of one grid point to the next, along x and y">
                  Grid spacing (µm)
                  <Num label="Grid spacing" value={um(gridNow.pitch)} min={leastPitch} minNote={pitchNote} missing onCommit={(v) => setGrid({ pitch: v / 1000 })} />
                </label>
                <span />
                <label title="The grid goes through this point of the stack (x)">
                  Through x (µm)
                  <Num label="Grid through x" value={um(gridNow.x)} missing onCommit={(v) => setGrid({ x: v / 1000 })} />
                </label>
                <label title="The grid goes through this point of the stack (y)">
                  Through y (µm)
                  <Num label="Grid through y" value={um(gridNow.y)} missing onCommit={(v) => setGrid({ y: v / 1000 })} />
                </label>
              </div>
            )}
          </>
        )}
        {kind === 'hardstop' && stacked && (
          <label
            className="stack-use-grid"
            title="The design's own hardstop positions (hardstop_grid, shown on the canvas while this is ticked). Grid in an area and Grid over the chip put hardstops on those in the area only - not on or near a structure, nor where one stands already; One at a time puts it on the one nearest the click. The distance from edge does not apply: they are where the design says."
          >
            <input type="checkbox" checked={hsGridOn} disabled={!doc.hardstop_grid} onChange={(e) => set({ useHardstopGrid: e.target.checked })} />
            Use predetermined positions{doc.hardstop_grid && <span className="muted"> ({hardstopPositions(doc.hardstop_grid)})</span>}
          </label>
        )}
        <div className="stack-grid" role="group" aria-label="Grid">
          <label title="From the center of one to the center of the next, along x">
            Center spacing x (µm)
            <Num key={`px-${kind}`} label="Center spacing x" disabled={gridOn || hsGridOn} value={um(gridOn ? doc.bump_grid.pitch : place.pitchX)} min={leastPitch} minNote={pitchNote} missing onCommit={(v) => set({ pitchX: v / 1000 })} />
          </label>
          <label title="From the center of one to the center of the next, along y">
            Center spacing y (µm)
            <Num key={`py-${kind}`} label="Center spacing y" disabled={gridOn || hsGridOn} value={um(gridOn ? doc.bump_grid.pitch : place.pitchY)} min={leastPitch} minNote={pitchNote} missing onCommit={(v) => set({ pitchY: v / 1000 })} />
          </label>
          <label title="None nearer than this to the edge of the chip (bumps: to the edge of where the two chips overlap)">
            Distance from edge (µm)
            <Num key={`m-${kind}`} label="Distance from edge" disabled={hsGridOn} value={um(place.margin)} min={0} missing onCommit={(v) => set({ margin: v / 1000 })} />
          </label>
          <label title="The space left between the edge of each one and any structure of the chip (bumps: of either chip they touch)">
            Gap to structures (µm)
            <Num key={`c-${kind}`} label="Gap to structures" value={um(place.clearance)} min={0} missing onCommit={(v) => set({ clearance: v / 1000 })} />
          </label>
        </div>
        {placing === 'single' && <p className="muted">Click on the chip to put one down. Escape stops.</p>}
        {placing === 'area' && <p className="muted">Drag a rectangle on the canvas: a grid of {kindInfo.label.toLowerCase()}s fills it. Escape stops.</p>}
        {kind === 'hole' && <p className="muted">Built into the ground plane layer as a cut-out; grid points on or near a structure are left out. Build first so they keep clear of it.</p>}
        {kind === 'bump' && (BUMP_MIN_GAP > 0 || BUMP_CORNER_ZONE > 0) && (
          <p className="muted stack-bump-rules">
            Bump rules (the foundry&apos;s): {BUMP_MIN_GAP > 0 ? `at least ${um(BUMP_MIN_GAP)} µm between two bumps (edge to edge)` : 'bumps may not overlap'}
            {BUMP_CORNER_ZONE > 0 && <>, and none in the {um(BUMP_CORNER_ZONE)} µm square in each corner of every chip (hatched on the canvas while placing)</>}.
            A bump that would break them is not put down.
          </p>
        )}
        {kind === 'bump' && !(BUMP_MIN_GAP > 0 || BUMP_CORNER_ZONE > 0) && (
          <p className="muted stack-bump-rules">No bump rules: the design names no foundry with bump rules, so bumps only may not overlap.</p>
        )}
        {stacked && <BumpProblems doc={doc} onSelection={onSelection} />}

        <p className="muted stack-counts" aria-label="Counts">
          {stacked && `${counts.bump} bumps, ${counts.hardstop} hardstops, `}
          {counts.hole} flux holes
        </p>
        <div className="stack-select-all">
          <button
            type="button"
            className="link-button"
            onClick={selectAll}
          >
            Select all {kindInfo.label.toLowerCase()}s {kind === 'hole' ? `in ${holesChipName}` : 'on that chip'}
          </button>
        </div>
        {only && <MarkerEdit key={only} doc={doc} setDoc={setDoc} id={only} />}
        <p className="muted stack-note">
          Select on the canvas: click one, Ctrl / Shift click to add or take out, or drag a box with Ctrl / Shift held (or the Select tool). Delete removes the selection.
          {stacked && ' A bump stands on the chip it is set to and reaches the chip above it.'}
        </p>
      </div>
    </section>
  )
}
