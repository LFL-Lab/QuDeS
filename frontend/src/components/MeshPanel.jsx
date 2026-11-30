import { useState } from 'react'
import { Lock, Pencil, RotateCcw, Slash, Trash2, X } from 'lucide-react'
import { BAND_PROFILES, DEFAULT_ELEMENTS, autoFrom, autoMesh, autoSteps, clampDivisions, metalStepsOf, regionBandOf, resize, stepsOf, totalWidth, withRanges } from '../sim/bandSteps.js'
import './MeshPanel.css'

// A typed count of the elements across each division of an automatic band.
const elementsOf = (v) => Math.max(1, Math.min(10, Math.round(v)))

// A band's divisions as set by hand: each one's width and mesh length, kept as edited.
const editedSteps = (steps) => steps.map((st) => ({ width_um: st.width_um, mesh_um: st.mesh_um, mesh_edited: true }))

// A rule's shapes, one per line, for its label's hover text.
const shapesTitle = (rule) => rule.shapes.map(([a, b]) => `${a} · ${b}`).join('\n')

// The smallest mesh length proposed from the geometry (µm).
const MIN_PROPOSED_LENGTH_UM = 0.5

/** A length in µm rounded to the nm. */
function roundToNm(um) {
  return Math.round(um * 1000) / 1000
}

// The proposed mesh length of a width: half of it, at least 0.5 µm, to the nm.
const half = (w) => roundToNm(Math.max(MIN_PROPOSED_LENGTH_UM, w / 2))

function proposedLength(rule) {
  return rule.feature_um ? half(rule.feature_um) : null
}

/** The row classes shared by every entry: highlighted on hover, selected when pinned. */
function rowClass(base, highlighted, selectedHere) {
  return base + (highlighted ? ' highlight' : '') + (selectedHere ? ' selected' : '')
}

/**
 * A positive number field, committed on blur or Enter.
 *
 * With `optional`, clearing the field commits null, and the placeholder then shows what applies instead. With
 * `allowZero`, zero is accepted too.
 */
function NumberInput({ value, onCommit, label, disabled, optional = false, placeholder, allowZero = false }) {
  const shown = value == null ? '' : String(value)
  const [text, setText] = useState(shown)
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(shown)
  }
  function commit() {
    if (optional && text.trim() === '') {
      if (value != null) onCommit(null)
      return
    }
    const number = Number(text)
    const inRange = allowZero ? number >= 0 : number > 0
    if (text.trim() !== '' && Number.isFinite(number) && inRange && number !== value) onCommit(number)
    else setText(shown)
  }
  return (
    <input
      className="jj-num"
      type="number"
      min="0"
      step="any"
      value={text}
      placeholder={placeholder}
      aria-label={label}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  )
}

/** A mesh length shown locked. Edit unlocks it, and Reset goes back to the proposed `auto`. */
function LengthEditor({ value, edited, auto, busy, label, why, onCommit }) {
  const [editing, setEditing] = useState(false)
  return (
    <>
      <span className="mesh-cell">
        {editing ? (
          <NumberInput value={value} label={label} disabled={busy} onCommit={(v) => onCommit(v, true)} />
        ) : (
          <input className="jj-num locked" value={value} readOnly aria-label={label} tabIndex={-1} />
        )}
        <span className="mesh-unit">µm</span>
        <button type="button" className="icon-btn" disabled={busy} onClick={() => setEditing((e) => !e)}
          title={editing ? 'Lock' : 'Edit the mesh length'} aria-label={editing ? `Lock ${label.toLowerCase()}` : `Edit ${label.toLowerCase()}`}>
          {editing ? <Lock size={13} /> : <Pencil size={13} />}
        </button>
        {edited && auto && (
          <button type="button" className="icon-btn" disabled={busy} title={`Back to the proposed ${auto} µm`}
            aria-label={`Reset ${label.toLowerCase()}`} onClick={() => {
              onCommit(auto, false)
              setEditing(false)
            }}>
            <RotateCcw size={13} />
          </button>
        )}
      </span>
      {!edited && why && <span className="hint mesh-why">{why}</span>}
    </>
  )
}

// Slack when comparing the band's reach with the width it must fill (µm), for rounding in the sums.
const FILL_SLACK_UM = 1e-9

/**
 * What a metal or gap rule's own mesh length still meshes once its metal or gap is split (backend mesh_rules.plan).
 *
 * The strips of the band inside the metal or gap, and the cut regions with a length of their own, take theirs.
 * Everything else, the middle past the band and the regions without their own length, keeps the rule's.
 *
 * @param {object} rule The fine-mesh rule.
 * @returns {{ used: boolean, note: string }|null} null when nothing is split and the length is for all of it.
 *   `used` is false when nothing is left for it: the band reaches the middle from both edges, or every region has its
 *   own length.
 */
export function mainLengthScope(rule) {
  const what = rule.kind === 'gap' ? 'gap' : 'metal'
  const band = rule.metal_band ? totalWidth(metalStepsOf(rule)) : 0
  const regions = (rule.cuts ?? []).length > 0 ? rule.pieces_preview ?? [] : []
  if (!band && !regions.length) return null
  const free = regions.filter((r) => !r.overridden).length
  if (regions.length && free === 0) return { used: false, note: 'not used: every region has its own length' }
  const across = Number(rule.feature_um) || 0
  if (band && across && 2 * band >= across - FILL_SLACK_UM && !(rule.region_bands ?? []).length) {
    const acrossName = what === 'gap' ? 'gap' : 'width'
    return { used: false, note: `not used: the band inside the ${what} (${band} µm from each edge) fills the ${across} µm ${acrossName}` }
  }
  const middle = band ? `the middle of the ${what}, past the band's ${band} µm from each edge` : null
  let some = null
  if (regions.length) {
    const plural = regions.length > 1 ? 's' : ''
    const owner = free > 1 ? 'their' : 'its'
    some = `${free} of ${regions.length} region${plural} without a length of ${owner} own`
  }
  let where
  if (middle && some) where = `${middle}, in the ${some}`
  else if (middle) where = middle
  else where = `the ${some}`
  return { used: true, note: `used for ${where}` }
}

function ScopeNote({ scope }) {
  if (!scope) return null
  return <span className={'hint mesh-scope' + (scope.used ? '' : ' mesh-scope-unused')} data-testid="mesh-scope">{scope.note}</span>
}

// The last cell of a rule's row: its delete button.
function DeleteCell({ rule, busy, onDelete }) {
  return (
    <td className="mesh-center">
      <button type="button" className="icon-btn" disabled={busy} onClick={onDelete} aria-label={`Delete ${rule.name}`} data-tour="mesh-rule-delete"
        title="Remove this fine-mesh rule">
        <Trash2 size={13} />
      </button>
    </td>
  )
}

/**
 * A click handler that pins an entry's highlight; a second click lets it go.
 *
 * Clicks on the entry's inputs, buttons, labels and links are left alone.
 */
function pinClick(key, selected, onSelect) {
  return (e) => {
    if (e.target.closest('input, button, label, a')) return
    onSelect(selected === key ? null : key)
  }
}

/** The hint under a width class's proposed length. */
function pieceWhy(k, piece) {
  if (k === 0 && piece.feature_um) return `${piece.feature_um} µm width ÷ 2`
  if (k > 0) return 'width ÷ 2'
  return null
}

/**
 * Width class k of a subdivided rule: the metal at least `min_width_um` wide, meshed at its own length.
 *
 * Piece 0 is the narrowest metal.
 */
function PieceRow({ rule, k, busy, highlight, selected, onSelect, onHighlight, onPieces }) {
  const pieces = rule.pieces
  const p = pieces[k]
  const next = pieces[k + 1]
  const auto = k === 0 ? proposedLength(p) : half(p.min_width_um)
  const set = (patch) => onPieces(pieces.map((q, i) => (i === k ? { ...q, ...patch } : q)))
  const range = next ? `< ${next.min_width_um} µm` : ''
  return (
    <tr
      className={rowClass('mesh-piece', highlight, selected === `${rule.id}#${k}`)}
      onMouseEnter={() => onHighlight(`${rule.id}#${k}`)}
      onMouseLeave={() => onHighlight(null)}
      onClick={pinClick(`${rule.id}#${k}`, selected, onSelect)}
    >
      <td className="mesh-obj mesh-piece-name">
        <span className={`fm-swatch fm-swatch-${k % 4}`} />
        {k === 0 ? (
          <span>narrowest metal {range && <span className="muted">({range} wide)</span>}</span>
        ) : (
          <span className="mesh-cell">
            ≥
            <NumberInput value={p.min_width_um} label={`Piece ${k} width`} disabled={busy}
              onCommit={(v) => set({ min_width_um: v, ...(p.length_edited ? {} : { length_um: half(v) }) })} />
            <span className="mesh-unit">µm wide{range && ` ${range}`}</span>
          </span>
        )}
      </td>
      <td>
        <LengthEditor value={p.length_um} edited={p.length_edited} auto={auto} busy={busy} label={`Piece ${k} mesh length`}
          why={pieceWhy(k, p)}
          onCommit={(v, edited) => set({ length_um: v, length_edited: edited })} />
      </td>
      <td colSpan={3} />
      <td className="mesh-center">
        {k > 0 && (
          <button type="button" className="icon-btn" disabled={busy} aria-label={`Remove piece ${k}`}
            title="Merge this width class into the narrower one" onClick={() => onPieces(pieces.filter((_, i) => i !== k))}>
            <Trash2 size={13} />
          </button>
        )}
      </td>
    </tr>
  )
}

/** The swatch class of a band's divisions: the ground band, the band inside the metal, or the band inside a gap. */
function bandSwatchClass(rule, metal) {
  if (!metal) return 'mesh-band-swatch'
  if (rule.kind === 'gap') return 'mesh-gapband-swatch'
  return 'mesh-metal-swatch'
}

/**
 * Division k of a gradient band: a strip `width_um` wide that starts where the one before it ends.
 *
 * Division 0 starts at the gap's edge. Each is meshed at its own length, by default half the distance to its far edge,
 * so the mesh grows outwards. With `metal` it is a division of the band inside the metal, measured from the metal's
 * edge inward, instead of the ground band. `isAuto`, `isOn`, `hlKey` and `label` describe a cut region's own band inside
 * the metal (its region_bands entry) rather than the rule's.
 */
function BandStepRow({ rule, k, steps, busy, highlight, selected, onSelect, onHighlight, onSteps, metal = false,
  isAuto, isOn, hlKey, label }) {
  const st = steps[k]
  // A band made from a gradient shows its divisions; they are not set here.
  const auto = isAuto ?? !!(metal ? rule.metal_band_auto : rule.band_auto)
  const on = isOn ?? (metal ? !!rule.metal_band : !!rule.band)
  const set = (patch) => onSteps(steps.map((q, i) => (i === k ? { ...q, ...patch } : q)))
  const key = hlKey ?? `${rule.id}${metal ? '<' : '>'}${k}`
  const name = label ?? (metal ? 'Metal division' : 'Division')
  const from = metal ? "the metal's edge" : 'the gap edge'
  return (
    <tr
      className={rowClass('mesh-piece mesh-division', highlight, selected === key)}
      data-tour="mesh-band-step"
      onMouseEnter={() => onHighlight(key)}
      onMouseLeave={() => onHighlight(null)}
      onClick={pinClick(key, selected, onSelect)}
    >
      <td className="mesh-obj mesh-piece-name">
        <span className={`fm-swatch ${bandSwatchClass(rule, metal)}-${Math.min(k, 3)}`} />
        <span className="mesh-cell">
          {name.toLowerCase()} {k + 1}
          {auto ? (
            <strong aria-label={`${name} ${k + 1} width`}>{st.width_um}</strong>
          ) : (
            <NumberInput value={st.width_um} label={`${name} ${k + 1} width`} disabled={busy || !on}
              onCommit={(v) => set({ width_um: v })} />
          )}
          <span className="mesh-unit" title={`${st.from_um} to ${st.to_um} µm from ${from}`}>µm ({st.from_um}–{st.to_um})</span>
        </span>
      </td>
      <td>
        {auto ? (
          <span className="mesh-cell" title="From the gradient (min to max over the divisions)">
            <strong aria-label={`${name} ${k + 1} mesh length`}>{st.mesh_um}</strong>
            <span className="mesh-unit">µm</span>
          </span>
        ) : (
          <LengthEditor value={st.mesh_um} edited={!!st.mesh_edited} auto={autoMesh(st.to_um)} busy={busy || !on}
            label={`${name} ${k + 1} mesh length`} why="far side ÷ 2"
            onCommit={(v, edited) => set({ mesh_um: v, mesh_edited: edited })} />
        )}
      </td>
      <td colSpan={3} />
      <td className="mesh-center">
        {k > 0 && !auto && (
          <button type="button" className="icon-btn" disabled={busy || !on} aria-label={`Remove ${name.toLowerCase()} ${k + 1}`}
            title="Remove this division (the ones after it move in)" onClick={() => onSteps(steps.filter((_, i) => i !== k))}>
            <Trash2 size={13} />
          </button>
        )}
      </td>
    </tr>
  )
}

// A metal rule with its ground band on.
const hasGroundBand = (r) => r.kind !== 'gap' && r.kind !== 'port' && r.band
// Whether rule `r` has a ground band on the other side of join `j`, that is its metal is one of the join's neighbors.
const bandsAcross = (r, j) => hasGroundBand(r) && r.shapes.some(([c]) => (j.neighbors ?? []).includes(c))
// A band inside a rule's metal or gap: its own, or a cut region's own.
const hasInnerBand = (r) => r.metal_band || (r.region_bands ?? []).some((e) => e.mode === 'own')
// A rule's joins as its band_extends entries.
const joinEntries = (joins) => joins.map((q) => ({ at: q.at, extend_um: q.extend_um, merge: !!q.merge }))

/**
 * A join of the rule's metal with another component's metal, where the ground band stops.
 *
 * Each join has its own extension (default 0) that carries the band on past the join along the neighbor, so one end
 * can be extended and the other not. Two buttons make the bands one at the join. Connect smoothly grows the band from
 * both metals together and cuts it at the join line on both rules, so the strips run on through it. Match copies the
 * settings of the band on the other side, so the strips meet edge to edge.
 */
function JoinRow({ rule, k, joins, busy, highlight, selected, onSelect, onHighlight, onJoins, allRules = [], onMatch,
  onConnect }) {
  const j = joins[k]
  const key = `${rule.id}^${k}`
  const at = j.at.map(roundToNm)
  const setExtend = (v) => onJoins(joinEntries(joins).map((e, i) => (i === k ? { ...e, extend_um: v } : e)))
  const widths = (r) => stepsOf(r).map((st) => Number(st.width_um)).join(',')
  // The rules on the other side of the join with a ground band of their own.
  const others = allRules.filter((r) => r.id !== rule.id && bandsAcross(r, j))
  return (
    <tr
      className={rowClass('mesh-piece mesh-join', highlight, selected === key)}
      data-tour="mesh-band-join"
      onMouseEnter={() => onHighlight(key)}
      onMouseLeave={() => onHighlight(null)}
      onClick={pinClick(key, selected, onSelect)}
    >
      <td className="mesh-obj mesh-piece-name">
        <span className="mesh-join-mark" />
        <span className="mesh-cell">
          join {k + 1}
          <span className="muted" title="Where the metal meets the next component (design units)">at ({at[0]}, {at[1]})</span>
        </span>
      </td>
      <td colSpan={3}>
        <span className="mesh-cell"
          title="The band stops at this join. A length carries it on that far along the neighbor (0: stop at the join)">
          <NumberInput value={j.extend_um} label={`Join ${k + 1} extension`} allowZero disabled={busy || !rule.band || !!j.merge}
            onCommit={setExtend} />
          <span className="mesh-unit">µm past this join</span>
        </span>
        <span className="mesh-cell mesh-join-fix">
          <button type="button" className={'btn btn-small' + (j.merge ? ' active' : '')} aria-pressed={!!j.merge}
            disabled={busy || !rule.band}
            title={j.merge ? 'Connected smoothly: the band grows from both metals together and stops at the join line - click to stop it at the join again'
              : 'Connect smoothly: the band grows from this metal and the neighbor\'s together, so its strips run on through the join, cut at the join line (the neighbor\'s band too)'}
            onClick={(e) => { e.stopPropagation(); onConnect?.(k, !j.merge) }}>
            {j.merge ? 'Connected smoothly' : 'Connect smoothly'}
          </button>
          {j.merge && others.some((o) => widths(o) !== widths(rule)) && (
            <span className="mesh-unit mesh-join-hint">the strips meet edge to edge only with the same divisions - match them:</span>
          )}
          {others.map((o) => (
            <button key={o.id} type="button" className="btn btn-small" disabled={busy}
              title={`Give this rule the band of ${o.label} (its divisions or gradient), so the strips line up at the join`}
              onClick={(e) => { e.stopPropagation(); onMatch?.(o) }}>
              Match {o.label}&apos;s band
            </button>
          ))}
        </span>
      </td>
      <td colSpan={2} />
    </tr>
  )
}

/** A rule's region_bands with a region's entry removed (`next` null), replaced, or added. */
function withRegionBand(list, found, next) {
  if (next === null) return list.filter((_, i) => i !== found?.index)
  if (found) return list.map((e, i) => (i === found.index ? next : e))
  return [...list, next]
}

/** The divisions of a region's own band inside the metal, or none when it has no band of its own. */
function ownStepsOf(entry) {
  if (entry?.mode !== 'own') return []
  if (entry.metal_band_auto) return autoSteps(entry.metal_band_auto)
  return entry.metal_band_steps ?? []
}

/**
 * A region made by the drawn cuts, meshed at its width class's length unless overridden.
 *
 * A region also chooses its band inside the metal (inside the gap for a gap rule): the rule's, none, or its own. Its own
 * is a rule.region_bands entry, found by the point the region holds.
 */
function RegionRow({ rule, n, region, busy, highlight, selected, onSelect, onHighlight, onChange }) {
  const inWhat = rule.kind === 'gap' ? 'gap' : 'metal'
  const found = regionBandOf(rule, region)
  const entry = found?.entry ?? null
  const bandMode = entry ? entry.mode : 'rule'
  const list = rule.region_bands ?? []
  const setEntry = (next) => onChange({ region_bands: withRegionBand(list, found, next) })
  const ownSteps = ownStepsOf(entry)
  const changeBandMode = (e) => {
    const mode = e.target.value
    if (mode === 'rule') setEntry(null)
    else if (mode === 'off') setEntry({ at: entry?.at ?? region.at, mode: 'off' })
    else setEntry({ at: entry?.at ?? region.at, mode: 'own', metal_band_steps: editedSteps(rule.metal_band ? metalStepsOf(rule) : []) })
  }
  return (
    <>
      <RegionRowMain rule={rule} n={n} region={region} busy={busy} highlight={highlight} selected={selected}
        onSelect={onSelect} onHighlight={onHighlight} onChange={onChange}
        band={(
          <span className="mesh-cell mesh-region-band" title="The band inside the metal of this region: the rule's (as the rule's row sets it), none, or its own">
            <span className="mesh-unit">band inside:</span>
            <select aria-label={`Region ${n + 1} band inside the ${inWhat}`} value={bandMode} disabled={busy}
              onChange={changeBandMode}>
              <option value="rule">as the rule{rule.metal_band ? '' : ' (none)'}</option>
              <option value="off">none</option>
              <option value="own">its own</option>
            </select>
          </span>
        )} />
      {entry?.mode === 'own' && (
        <tr className="mesh-piece mesh-metal-band mesh-region-own">
          <td className="mesh-obj mesh-piece-name"><span className="muted">region {n + 1}: its band inside the metal</span></td>
          <td colSpan={4}>
            <InnerBandControls steps={ownSteps} auto={entry.metal_band_auto ?? null} busy={busy} prefix={`Region ${n + 1} band`}
              onPatch={(patch) => setEntry({ ...entry, ...patch })} />
          </td>
          <td />
        </tr>
      )}
      {entry?.mode === 'own' && ownSteps.map((st, k) => (
        <BandStepRow key={`rm${n}-${k}`} rule={rule} k={k} steps={ownSteps} busy={busy} metal
          isAuto={!!entry.metal_band_auto} isOn hlKey={`${rule.id}<${n}:${k}`} label={`Region ${n + 1} division`}
          highlight={highlight === `${rule.id}<${n}:${k}`} selected={selected} onSelect={onSelect}
          onHighlight={onHighlight} onSteps={(next) => setEntry({ ...entry, metal_band_steps: withRanges(next) })} />
      ))}
    </>
  )
}

/** The hint under a region's length: where its length comes from, unless it is overridden. */
function regionWhy(rule, region) {
  if (region.overridden) return null
  if (rule.kind === 'gap') return "the gap's length"
  return 'its width class'
}

/** A region's own row: its length, and the `band` control the caller passes. */
function RegionRowMain({ rule, n, region, busy, highlight, selected, onSelect, onHighlight, onChange, band }) {
  const overrides = rule.overrides ?? []
  const commit = (v, edited) => {
    if (!edited) {
      onChange({ overrides: overrides.filter((_, i) => i !== region.override) })
    } else if (region.override != null) {
      onChange({ overrides: overrides.map((o, i) => (i === region.override ? { ...o, length_um: v } : o)) })
    } else {
      onChange({ overrides: [...overrides, { at: region.at, length_um: v }] })
    }
  }
  return (
    <tr
      className={rowClass('mesh-piece mesh-region', highlight, selected === `${rule.id}@${n}`)}
      onMouseEnter={() => onHighlight(`${rule.id}@${n}`)}
      onMouseLeave={() => onHighlight(null)}
      onClick={pinClick(`${rule.id}@${n}`, selected, onSelect)}
    >
      <td className="mesh-obj mesh-piece-name">
        <span className={`fm-swatch fm-swatch-${region.k % 4}`} />
        region {n + 1} <span className="muted">({Math.round(region.area_um2)} µm²)</span>
      </td>
      <td>
        <LengthEditor value={region.mesh_um} edited={region.overridden} auto={region.class_mesh_um} busy={busy}
          label={`Region ${n + 1} mesh length`}
          why={regionWhy(rule, region)}
          onCommit={commit} />
      </td>
      <td colSpan={4}>{band}</td>
    </tr>
  )
}

/**
 * The cut lines of a rule: draw more in the viewer, remove one or all.
 *
 * A metal rule's cuts split its metal. A gap rule's cuts split its gap: a line drawn across a gap, the metal in it and
 * the gap beyond cuts both gaps, not the metal.
 */
function CutControls({ rule, busy, cutting, onToggleCut, onChange, highlight, onHighlight, what }) {
  return (
    <span className="mesh-cuts-line">
      <button type="button" className={'btn btn-small mesh-cut-btn' + (cutting ? ' active' : '')} disabled={busy}
        aria-pressed={cutting} onClick={() => onToggleCut(rule.id)}
        title={cutting ? 'Stop drawing (Esc)' : `Draw lines across this ${what} in the viewer to split its mesh regions (snaps like the junction wire tool)`}>
        <Slash size={12} /> {cutting ? 'Done drawing' : 'Draw cut lines'}
      </button>
      {(rule.cuts ?? []).map((c, i) => (
        <span key={i} className={'mesh-cut-chip' + (highlight === `${rule.id}~${i}` ? ' highlight' : '')}
          onMouseEnter={() => onHighlight(`${rule.id}~${i}`)} onMouseLeave={() => onHighlight(rule.id)}>
          cut {i + 1}
          <button type="button" className="mesh-cut-x" disabled={busy} aria-label={`Remove cut ${i + 1}`}
            title={`Remove cut ${i + 1} (${c.length} points) - the regions it made merge back; their overrides stay`}
            onClick={() => onChange({ cuts: rule.cuts.filter((_, j) => j !== i) })}>
            <X size={11} />
          </button>
        </span>
      ))}
      {(rule.cuts ?? []).length > 1 && (
        <button type="button" className="link-btn" disabled={busy} title="Remove all cut lines (and the region overrides)"
          onClick={() => onChange({ cuts: [], overrides: [] })}>clear all</button>
      )}
    </span>
  )
}

/**
 * A gap rule, picked in Gap mode: the empty part of the cutouts meshed at one length.
 *
 * On a solid layer the gap is a vacuum fill as thick as the metal; on a 2D layer it is a sheet in the gap. There is no
 * ground band or subdivision, but cut lines split the gap into regions, each with its own length.
 */
function GapRule({ rule, busy, onChange, onDelete, onHighlight, highlight, selected, onSelect, cutting, onToggleCut,
  pickingEdges = null, onTogglePickEdges = () => {} }) {
  const scope = mainLengthScope(rule)
  return (
    <>
    <tr
      className={rowClass('mesh-rule mesh-gap', highlight === rule.id, selected === rule.id)}
      data-tour="mesh-rule"
      data-kind="gap"
      onMouseEnter={() => onHighlight(rule.id)}
      onMouseLeave={() => onHighlight(null)}
      onClick={pinClick(rule.id, selected, onSelect)}
      title="Click to keep it highlighted in the viewer"
    >
      <td className="mesh-obj">
        <strong data-tour="mesh-rule-label" title={shapesTitle(rule)}>{rule.label}</strong>
        <span className="muted">
          {' '}
          {rule.shapes.length} gap{rule.shapes.length > 1 ? 's' : ''}
        </span>
        <span className="hint mesh-gap-note">
          solid metal: a vacuum fill as thick as the metal · 2D sheet: a sheet in the gap
        </span>
        <CutControls rule={rule} busy={busy} cutting={cutting} onToggleCut={onToggleCut} onChange={onChange}
          highlight={highlight} onHighlight={onHighlight} what="gap (across the metal too: only the gap is cut)" />
      </td>
      <td className={scope && !scope.used ? 'mesh-length-unused' : undefined}>
        <LengthEditor value={rule.length_um} edited={rule.length_edited} auto={proposedLength(rule)} busy={busy}
          label="Gap mesh length" why={rule.feature_um ? `${rule.feature_um} µm gap ÷ 2` : null}
          onCommit={(v, edited) => onChange({ length_um: v, length_edited: edited })} />
        <ScopeNote scope={scope} />
      </td>
      <td colSpan={3} className="muted mesh-center">-</td>
      <DeleteCell rule={rule} busy={busy} onDelete={onDelete} />
    </tr>
    <MetalBandRows rule={rule} busy={busy} onChange={onChange} highlight={highlight} onHighlight={onHighlight}
      selected={selected} onSelect={onSelect} pickingEdges={pickingEdges === rule.id} onTogglePickEdges={onTogglePickEdges} />
    {(rule.cuts ?? []).length > 0 &&
      (rule.pieces_preview ?? []).map((region, n) => (
        <RegionRow key={`r${n}`} rule={rule} n={n} region={region} busy={busy}
          highlight={highlight === `${rule.id}@${n}`} selected={selected} onSelect={onSelect}
          onHighlight={onHighlight} onChange={onChange} />
      ))}
    </>
  )
}

// The margins of the window a wave port's mesh is limited to around its CPW, as [key, name, hover text].
const WINDOW_FIELDS = [
  ['left_um', 'left', 'Past the left-hand ground edge (looking at the port from outside the chip)'],
  ['right_um', 'right', 'Past the right-hand ground edge (looking at the port from outside the chip)'],
  ['above_um', 'above', 'Above the top of the metal'],
  ['below_um', 'below', 'Below the bottom of the metal'],
]
// The window margins when none are set (µm).
const WINDOW_DEFAULT = { left_um: 6, right_um: 6, above_um: 2, below_um: 2 }

/** The hint under a port rule's proposed length: half its feature, the junction's smaller side or the port's line. */
function portWhy(rule) {
  const feature = rule.feature_um
  if (!feature) return null
  if (rule.object_kind === 'junction') return `${feature} µm smaller side ÷ 2`
  return `${feature} µm integration line ÷ 2`
}

/**
 * A port rule, picked in Port mode: a length mesh on the sheet of a wave port, a lumped port or a junction.
 *
 * A wave port can limit the mesh to a window around its CPW, which is the default.
 */
function PortRule({ rule, busy, onChange, onDelete, onHighlight, highlight, selected, onSelect }) {
  const wave = rule.object_kind === 'wave'
  const local = rule.local ?? true
  const feature = rule.feature_um
  // Unlike the metal and gap rules, a port's proposed length has no 0.5 µm floor.
  const auto = feature ? roundToNm(feature / 2) : null
  const why = portWhy(rule)
  return (
    <tr
      className={rowClass('mesh-rule mesh-port', highlight === rule.id, selected === rule.id)}
      data-tour="mesh-rule"
      data-kind="port"
      onMouseEnter={() => onHighlight(rule.id)}
      onMouseLeave={() => onHighlight(null)}
      onClick={pinClick(rule.id, selected, onSelect)}
      title="Click to keep it highlighted in the viewer"
    >
      <td className="mesh-obj">
        <strong data-tour="mesh-rule-label" title={shapesTitle(rule)}>{rule.label}</strong>
        <span className="hint mesh-gap-note">a length mesh on its sheet</span>
      </td>
      <td>
        <LengthEditor value={rule.length_um} edited={rule.length_edited} auto={auto} busy={busy}
          label="Port mesh length" why={why}
          onCommit={(v, edited) => onChange({ length_um: v, length_edited: edited })} />
      </td>
      <td colSpan={3} className="mesh-center">
        {wave ? (
          <span className="mesh-window">
            <label className="mesh-check" title="Checked: the mesh only on a window of the port around its CPW (ground edge to ground edge, plus the margins). Unchecked: on the whole port.">
              <input type="checkbox" checked={local} disabled={busy} aria-label="Mesh only around the CPW"
                onChange={(e) => onChange({ local: e.target.checked })} />
              around CPW only
            </label>
            {local && WINDOW_FIELDS.map(([key, name, title]) => (
              <label key={key} title={title} className="mesh-window-field">
                <span className="muted">{name}</span>
                <NumberInput value={rule[key] ?? WINDOW_DEFAULT[key]} allowZero label={`Mesh window ${name}`} disabled={busy}
                  onCommit={(v) => onChange({ [key]: v })} />
              </label>
            ))}
          </span>
        ) : (
          <span className="muted">-</span>
        )}
      </td>
      <DeleteCell rule={rule} busy={busy} onDelete={onDelete} />
    </tr>
  )
}

// The band a new automatic gradient inside the metal starts from when there are no divisions yet (µm).
const DEFAULT_INNER_STEPS = [{ width_um: 2, mesh_um: 1, to_um: 2 }]
// The divisions a new automatic gradient inside the metal gets.
const DEFAULT_INNER_DIVISIONS = 2

/**
 * The settings of a band inside the metal: manual divisions or an automatic gradient, and how far in it reaches.
 *
 * Manual divisions set only their count here. An automatic gradient sets its profile, min and max size, divisions and
 * elements across. `onPatch` receives { metal_band_auto, metal_band_steps }.
 */
function InnerBandControls({ steps, auto, busy, onPatch, prefix = 'Metal band' }) {
  const setAuto = (patch) => onPatch({ metal_band_auto: { ...auto, ...patch } })
  const changeMode = (e) => {
    if (e.target.value === 'auto') {
      onPatch({ metal_band_auto: autoFrom(steps.length ? steps : DEFAULT_INNER_STEPS, DEFAULT_INNER_DIVISIONS) })
    } else {
      onPatch({ metal_band_auto: null, metal_band_steps: editedSteps(steps) })
    }
  }
  return (
    <span className="mesh-cell mesh-band-mode">
      <select aria-label={`${prefix} mode`} value={auto ? 'auto' : 'manual'} disabled={busy}
        onChange={changeMode}>
        <option value="manual">Manual divisions</option>
        <option value="auto">Automatic gradient</option>
      </select>
      {auto ? (
        <>
          <select aria-label={`${prefix} gradient`} value={auto.profile} disabled={busy}
            onChange={(e) => setAuto({ profile: e.target.value })}>
            {BAND_PROFILES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
          <NumberInput value={auto.min_um} label={`${prefix} min mesh size`} disabled={busy}
            onCommit={(v) => setAuto({ min_um: v })} />
          <span className="mesh-unit">to</span>
          <NumberInput value={auto.max_um} label={`${prefix} max mesh size`} disabled={busy}
            onCommit={(v) => setAuto({ max_um: v })} />
          <span className="mesh-unit">µm,</span>
          <NumberInput value={steps.length} label={`${prefix} divisions`} disabled={busy}
            onCommit={(v) => setAuto({ divisions: clampDivisions(v) })} />
          <span className="mesh-unit">divisions,</span>
          <NumberInput value={auto.elements ?? DEFAULT_ELEMENTS} label={`${prefix} elements across`} disabled={busy}
            onCommit={(v) => setAuto({ elements: elementsOf(v) })} />
          <span className="mesh-unit">elements across each</span>
        </>
      ) : (
        <>
          <NumberInput value={steps.length} label={`${prefix} divisions`} disabled={busy || !steps.length}
            onCommit={(v) => onPatch({ metal_band_steps: withRanges(resize(steps, v)) })} />
          <span className="mesh-unit">division{steps.length === 1 ? '' : 's'}</span>
        </>
      )}
      <span className="mesh-unit" title="How far into the metal the band reaches from its edge">
        · {totalWidth(steps)} µm in from the edge
      </span>
    </span>
  )
}

/**
 * The band inside the metal, on top of the rule's own meshing: strips along the metal's edge, measured inward.
 *
 * The band refines where the current crowds. Each strip is meshed at its own size, with divisions set by hand or an
 * automatic gradient like the ground band's. The rest of the metal keeps the rule's length, or its width classes and cut
 * regions. For a gap rule it is the band inside the gap, along both its edges (the metal's side and the ground's).
 */
function MetalBandRows({ rule, busy, onChange, highlight, onHighlight, selected, onSelect, pickingEdges = false,
  onTogglePickEdges = () => {} }) {
  const gap = rule.kind === 'gap'
  const inWhat = gap ? 'gap' : 'metal'
  const on = !!rule.metal_band
  const steps = metalStepsOf(rule)
  const auto = rule.metal_band_auto ?? null
  const setSteps = (next) => onChange({ metal_band_steps: withRanges(next) })
  const excluded = rule.metal_band_exclude ?? []
  // The cut lines with a band along them; by default they have none.
  const included = rule.metal_band_include ?? []
  const anyBand = hasInnerBand(rule)
  const key = `${rule.id}<`
  return (
    <>
      <tr className={'mesh-piece mesh-metal-band' + (highlight === key ? ' highlight' : '')} data-tour="mesh-metal-band"
        onMouseEnter={() => on && onHighlight(key)} onMouseLeave={() => onHighlight(null)}>
        <td className="mesh-obj mesh-piece-name">
          <label className="mesh-check" title={gap
            ? 'Strips along the inside of the gap, from both its edges (the metal and the ground), each meshed at its own size; the middle of the gap keeps the length above. No band outside a gap: the metal rules have that'
            : "Strips along the inside of the metal's edge, each meshed at its own size; the rest of the metal keeps the length above"}>
            <input type="checkbox" checked={on} disabled={busy} aria-label={`Band inside the ${inWhat}`}
              onChange={(e) => onChange({ metal_band: e.target.checked })} />
            {gap ? 'Band inside the gap (along its edges)' : 'Band inside the metal (along its edge)'}
          </label>
        </td>
        <td colSpan={4}>
          {on && <InnerBandControls steps={steps} auto={auto} busy={busy} onPatch={onChange} prefix={gap ? 'Gap band' : 'Metal band'} />}
          {anyBand && (
            <span className="mesh-cell mesh-band-edges" title="Edges of the metal the band leaves out: it runs along the others and ends square where a left-out edge starts">
              <button type="button" className={'btn btn-small' + (pickingEdges ? ' active' : '')} disabled={busy}
                aria-pressed={pickingEdges} onClick={() => onTogglePickEdges(rule.id)}>
                {pickingEdges ? 'Done picking' : 'Pick edges to leave out'}
              </button>
              <span className="mesh-unit">{excluded.length} edge{excluded.length === 1 ? '' : 's'} left out</span>
              {(rule.cuts ?? []).length > 0 && (
                <span className="mesh-unit" title="Cut lines get no band unless picked: click one in Pick edges mode to run the band along it">
                  · {included.length} cut line segment{included.length === 1 ? '' : 's'} with a band
                </span>
              )}
              {excluded.length > 0 && (
                <button type="button" className="link-btn" disabled={busy} onClick={() => onChange({ metal_band_exclude: [] })}>
                  put all back
                </button>
              )}
            </span>
          )}
        </td>
        <td />
      </tr>
      {on && steps.map((st, k) => (
        <BandStepRow key={`m${k}`} rule={rule} k={k} steps={steps} busy={busy} metal label={gap ? 'Gap division' : undefined}
          highlight={highlight === `${rule.id}<${k}`} selected={selected} onSelect={onSelect}
          onHighlight={onHighlight} onSteps={setSteps} />
      ))}
    </>
  )
}

/** Whether the highlight is on a metal rule or on one of its width classes, ground band divisions or joins. */
function ownsHighlight(ruleId, highlight) {
  if (typeof highlight !== 'string') return false
  if (highlight === ruleId) return true
  return highlight.startsWith(`${ruleId}#`) || highlight.startsWith(`${ruleId}>`) || highlight.startsWith(`${ruleId}^`)
}

/** The min width of the next wider width class of a subdivided rule (µm). */
function nextPieceWidth(last) {
  if (last.min_width_um > 0) return last.min_width_um * 2
  return Math.max(1, (last.feature_um || 2 * last.length_um) * 4)
}

/** A rule's ground band as it is, kept to go back to after a Match. */
function bandSnapshot(rule) {
  return {
    band: !!rule.band,
    band_auto: rule.band_auto ?? null,
    band_steps: stepsOf(rule).map((st) => ({ width_um: st.width_um, mesh_um: st.mesh_um, mesh_edited: !!st.mesh_edited })),
  }
}

/**
 * One fine-mesh rule's rows. Port and gap rules have their own; this draws a metal rule.
 *
 * A metal rule gives the chosen metal bodies a surface length mesh: one for all of it, or with Subdivide by width one
 * per width class (a launch pad's pad, taper and CPW stub, say). It can add a band of ground plane along the edge of
 * the gap round the metal: one strip with its own width and mesh length, or several divisions for a gradient from fine
 * next to the metal to coarse towards the plane. Below the rule come its ground band divisions, its band inside the
 * metal, its joins, its width classes and its cut regions.
 */
function Rule({ rule, busy, onChange, onDelete, onHighlight, highlight, selected, onSelect, cutting, onToggleCut,
  pickingEdges = null, onTogglePickEdges = () => {}, allRules = [], onConnectJoin }) {
  if (rule.kind === 'port') {
    return <PortRule rule={rule} busy={busy} onChange={onChange} onDelete={onDelete} onHighlight={onHighlight}
      highlight={highlight} selected={selected} onSelect={onSelect} />
  }
  if (rule.kind === 'gap') {
    return <GapRule rule={rule} busy={busy} onChange={onChange} onDelete={onDelete} onHighlight={onHighlight}
      highlight={highlight} selected={selected} onSelect={onSelect} cutting={cutting} onToggleCut={onToggleCut}
      pickingEdges={pickingEdges} onTogglePickEdges={onTogglePickEdges} />
  }
  const subdivided = rule.subdivide && rule.pieces?.length > 0
  const addPiece = () => {
    const last = rule.pieces[rule.pieces.length - 1]
    const width = nextPieceWidth(last)
    onChange({ pieces: [...rule.pieces, { min_width_um: roundToNm(width), length_um: half(width), length_edited: false }] })
  }
  const scope = mainLengthScope(rule)
  const steps = stepsOf(rule)
  const gradient = steps.length > 1
  const setSteps = (next) => onChange({ band_steps: withRanges(next) })
  // An automatic band holds the gradient's settings; its divisions are made from them.
  const auto = rule.band_auto ?? null
  const setAuto = (patch) => onChange({ band_auto: { ...auto, ...patch } })
  const changeBandMode = (e) => {
    if (e.target.value === 'auto') onChange({ band_auto: autoFrom(steps) })
    else onChange({ band_auto: null, band_steps: editedSteps(steps) })
  }
  // Copy the band of the rule on the other side of a join. The rule's own band is kept from the first match, so Undo
  // match goes back to it even after matching again.
  const matchBand = (other) => onChange({
    band: true,
    band_auto: other.band_auto ?? null,
    band_steps: editedSteps(stepsOf(other)),
    band_before: rule.band_before ?? bandSnapshot(rule),
    band_matched: other.label,
  })

  function renderBandLength() {
    if (auto) {
      return (
        <span className="mesh-cell mesh-band-range" title="The mesh size next to the gap (min) and at the band's outer edge (max)">
          <NumberInput value={auto.min_um} label="Band min mesh size" disabled={busy || !rule.band}
            onCommit={(v) => setAuto({ min_um: v })} />
          <span className="mesh-unit">to</span>
          <NumberInput value={auto.max_um} label="Band max mesh size" disabled={busy || !rule.band}
            onCommit={(v) => setAuto({ max_um: v })} />
          <span className="mesh-unit">µm</span>
        </span>
      )
    }
    if (gradient) return <span className="muted">per division ↓</span>
    return (
      <LengthEditor value={steps[0].mesh_um} edited={!!steps[0].mesh_edited}
        auto={autoMesh(steps[0].to_um)} busy={busy || !rule.band} label="Band mesh length" why="band width ÷ 2"
        onCommit={(v, edited) => setSteps([{ ...steps[0], mesh_um: v, mesh_edited: edited }])} />
    )
  }

  return (
    <>
      <tr
        className={rowClass('mesh-rule', ownsHighlight(rule.id, highlight), selected === rule.id)}
        data-tour="mesh-rule"
        data-kind="metal"
        onMouseEnter={() => onHighlight(rule.id)}
        onMouseLeave={() => onHighlight(null)}
        onClick={pinClick(rule.id, selected, onSelect)}
        title="Click to keep it highlighted in the viewer"
      >
        <td className="mesh-obj">
          <strong data-tour="mesh-rule-label" title={shapesTitle(rule)}>{rule.label}</strong>
          <span className="muted">
            {' '}
            {rule.shapes.length} shape{rule.shapes.length > 1 ? 's' : ''}
          </span>
          <label className="mesh-check mesh-subdivide" title="Split the metal by local width, each part with its own mesh length">
            <input type="checkbox" checked={!!rule.subdivide} disabled={busy} aria-label="Subdivide by width"
              onChange={(e) => onChange({ subdivide: e.target.checked })} />
            Subdivide by width
          </label>
          <CutControls rule={rule} busy={busy} cutting={cutting} onToggleCut={onToggleCut} onChange={onChange}
            highlight={highlight} onHighlight={onHighlight} what="metal" />
          {/* Where its bands clash with another band or structure (backend mesh_rules.band_conflicts). */}
          {(rule.warnings ?? []).map((w) => (
            <span key={w} className="mesh-warning" role="alert">{w}</span>
          ))}
        </td>
        <td className={!subdivided && scope && !scope.used ? 'mesh-length-unused' : undefined}>
          {subdivided ? (
            <span className="muted">per part ↓</span>
          ) : (
            <>
              <LengthEditor value={rule.length_um} edited={rule.length_edited} auto={proposedLength(rule)} busy={busy}
                label="Mesh length" why={rule.feature_um ? `${rule.feature_um} µm width ÷ 2` : null}
                onCommit={(v, edited) => onChange({ length_um: v, length_edited: edited })} />
              <ScopeNote scope={scope} />
            </>
          )}
        </td>
        <td className="mesh-center">
          <input type="checkbox" checked={rule.band} disabled={busy} aria-label="Surrounding band"
            title="Refine a band of ground plane along the edge of the gap around this metal"
            onChange={(e) => onChange({ band: e.target.checked })} />
        </td>
        <td>
          <span className="mesh-cell mesh-band-mode" title="Manual: each division's width and mesh length set here. Automatic: a gradient - divisions of equal width, their mesh growing from the min size to the max size with the distance from the gap (linearly or quadratically)">
            <select aria-label="Band mode" value={auto ? 'auto' : 'manual'} disabled={busy || !rule.band}
              onChange={changeBandMode}>
              <option value="manual">Manual divisions</option>
              <option value="auto">Automatic gradient</option>
            </select>
            {auto && (
              <select aria-label="Band gradient" value={auto.profile} disabled={busy || !rule.band}
                onChange={(e) => setAuto({ profile: e.target.value })}>
                {BAND_PROFILES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
            )}
          </span>
          {rule.band_before && (
            <span className="mesh-cell mesh-band-matched" title="This band was copied from another rule at a join (Match): Undo match gives this rule back the band it had">
              <span className="mesh-unit">Band matched to {rule.band_matched || 'another rule'}</span>
              <button type="button" className="link-btn" disabled={busy}
                onClick={(e) => { e.stopPropagation(); onChange({ ...rule.band_before, band_before: null, band_matched: null }) }}>
                Undo match
              </button>
            </span>
          )}
          {auto && (
            <span className="mesh-cell" title="How many elements of its own mesh size fit across each division: each division is this many times its mesh size wide, so the band's width follows from the sizes">
              <NumberInput value={auto.elements ?? DEFAULT_ELEMENTS} label="Band elements across" disabled={busy || !rule.band}
                onCommit={(v) => setAuto({ elements: elementsOf(v) })} />
              <span className="mesh-unit">elements across each division</span>
            </span>
          )}
          <span className="mesh-cell">
            {gradient || auto ? (
              <strong className="mesh-total" aria-label="Band width">{totalWidth(steps)}</strong>
            ) : (
              <NumberInput value={steps[0].width_um} label="Band width" disabled={busy || !rule.band}
                onCommit={(v) => setSteps([{ ...steps[0], width_um: v }])} />
            )}
            <span className="mesh-unit" title={`${totalWidth(steps)} µm of ground beyond every gap edge - on both sides of a CPW`}>
              µm each side
            </span>
          </span>
          <span className="mesh-cell mesh-divisions" title="A gradient: several strips one after the other, each with its own width and mesh length">
            <NumberInput value={steps.length} label="Band divisions" disabled={busy || !rule.band}
              onCommit={(v) => (auto ? setAuto({ divisions: clampDivisions(v) }) : setSteps(resize(steps, v)))} />
            <span className="mesh-unit">division{steps.length === 1 ? '' : 's'}</span>
          </span>
        </td>
        <td>
          {renderBandLength()}
        </td>
        <DeleteCell rule={rule} busy={busy} onDelete={onDelete} />
      </tr>
      {rule.band && (gradient || auto) &&
        steps.map((st, k) => (
          <BandStepRow key={`b${k}`} rule={rule} k={k} steps={steps} busy={busy}
            highlight={highlight === `${rule.id}>${k}`} selected={selected} onSelect={onSelect}
            onHighlight={onHighlight} onSteps={setSteps} />
        ))}
      <MetalBandRows rule={rule} busy={busy} onChange={onChange} highlight={highlight} onHighlight={onHighlight}
        selected={selected} onSelect={onSelect} pickingEdges={pickingEdges === rule.id} onTogglePickEdges={onTogglePickEdges} />
      {rule.band &&
        (rule.band_joins ?? []).map((j, k) => (
          <JoinRow key={`j${k}`} rule={rule} k={k} joins={rule.band_joins} busy={busy}
            highlight={highlight === `${rule.id}^${k}`} selected={selected} onSelect={onSelect}
            onHighlight={onHighlight} onJoins={(band_extends) => onChange({ band_extends })} allRules={allRules}
            onConnect={(joinIndex, on) => onConnectJoin?.(rule.id, joinIndex, on)}
            onMatch={matchBand} />
        ))}
      {subdivided &&
        rule.pieces.map((p, k) => (
          <PieceRow key={k} rule={rule} k={k} busy={busy} highlight={highlight === `${rule.id}#${k}`}
            selected={selected} onSelect={onSelect}
            onHighlight={onHighlight} onPieces={(pieces) => onChange({ pieces })} />
        ))}
      {(rule.cuts ?? []).length > 0 &&
        (rule.pieces_preview ?? []).map((region, n) => (
          <RegionRow key={`r${n}`} rule={rule} n={n} region={region} busy={busy}
            highlight={highlight === `${rule.id}@${n}`} selected={selected} onSelect={onSelect}
            onHighlight={onHighlight} onChange={onChange} />
        ))}
      {subdivided && (
        <tr className="mesh-piece mesh-piece-add">
          <td colSpan={6}>
            <button type="button" className="link-btn" disabled={busy} onClick={addPiece} data-tour="mesh-add-piece">
              + Add a wider width class
            </button>
          </td>
        </tr>
      )}
    </>
  )
}

// The smallest distance within which a neighbor's join counts as the same join (design units).
const MIN_JOIN_MATCH = 1e-9

/**
 * The fine-mesh rules of the Model & GDS tab, the one place any fine meshing is set.
 *
 * Rules are added with the toolbar's Fine mesh button after picking things in the viewer: metal (junction wires
 * included), gaps (open-end gaps included), or ports and junctions in Port mode. Lengths are proposed from the geometry
 * and shown locked; Edit unlocks them. Nothing else gets a length mesh, because AEDT refines the rest adaptively.
 *
 * @param {object} props
 * @param {object[]} props.rules The fine-mesh rules.
 * @param {boolean} props.busy Disables every control while the rules are being applied.
 * @param {string|null} props.error An error to show under the table.
 * @param {(rules: object[]) => void} props.onChange Receives the edited rules.
 * @param {string|null} props.highlight The entry hovered, highlighted in the viewer.
 * @param {(key: string|null) => void} props.onHighlight Sets the hovered entry.
 * @param {string|null} [props.selected] The entry pinned by a click.
 * @param {(key: string|null) => void} [props.onSelect] Pins an entry, or lets it go with null.
 * @param {string|null} [props.cutting] The rule whose cut lines are being drawn.
 * @param {(ruleId: string) => void} [props.onToggleCut] Starts or stops drawing cut lines on a rule.
 * @param {boolean} [props.showAllBands] Whether every ground band is shown at once.
 * @param {((on: boolean) => void)|null} [props.onShowAllBands] Shows every ground band; without it the toggles are hidden.
 * @param {boolean} [props.showAllInner] Whether every band inside the metal is shown at once.
 * @param {((on: boolean) => void)|null} [props.onShowAllInner] Shows every band inside the metal.
 * @param {boolean} [props.showAllGap] Whether every band inside a gap is shown at once.
 * @param {((on: boolean) => void)|null} [props.onShowAllGap] Shows every band inside a gap.
 * @param {string|null} [props.pickingEdges] The rule whose left-out band edges are being picked.
 * @param {(ruleId: string) => void} [props.onTogglePickEdges] Starts or stops picking edges on a rule.
 */
export default function MeshPanel({
  rules, busy, error, onChange, highlight, onHighlight, selected = null, onSelect = () => {},
  cutting = null, onToggleCut = () => {}, showAllBands = false, onShowAllBands = null, showAllInner = false,
  onShowAllInner = null, showAllGap = false, onShowAllGap = null,
  pickingEdges = null, onTogglePickEdges = () => {},
}) {
  const update = (id, patch) => onChange(rules.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  const entriesOf = (r) => joinEntries(r.band_joins ?? [])
  const mergedAt = (entries, index, on) => entries.map((e, i) => (i === index ? { ...e, extend_um: 0, merge: on } : e))
  // Connect smoothly at join k of a rule, and at the same join of every rule on the other side with a band, so both
  // bands grow through it and meet at the join line. Turning it off stops both bands at the join again.
  function connectJoin(id, k, on) {
    const rule = rules.find((r) => r.id === id)
    const join = rule?.band_joins?.[k]
    if (!join) return
    const joinLength = Math.hypot(join.line[1][0] - join.line[0][0], join.line[1][1] - join.line[0][1])
    onChange(rules.map((r) => {
      if (r.id === id) return { ...r, band_extends: mergedAt(entriesOf(r), k, on) }
      if (!bandsAcross(r, join)) return r
      const theirs = entriesOf(r)
      const near = theirs.findIndex((e) => Math.hypot(e.at[0] - join.at[0], e.at[1] - join.at[1]) <= Math.max(joinLength, MIN_JOIN_MATCH))
      if (near < 0) return r
      return { ...r, band_extends: mergedAt(theirs, near, on) }
    }))
  }
  function deleteAll() {
    if (!window.confirm(`Delete all ${rules.length} fine-mesh rule${rules.length > 1 ? 's' : ''}? Undo brings them back.`)) return
    onSelect(null)
    onHighlight?.(null)
    // Stop drawing cut lines or picking edges on a rule that is going away.
    if (cutting) onToggleCut(cutting)
    if (pickingEdges) onTogglePickEdges(pickingEdges)
    onChange([])
  }
  const banded = rules.filter(hasGroundBand).length
  // Rules with a band inside their metal or inside their gap, their own or a cut region's own.
  const inner = rules.filter((r) => r.kind !== 'port' && r.kind !== 'gap' && hasInnerBand(r)).length
  const innerGap = rules.filter((r) => r.kind === 'gap' && hasInnerBand(r)).length
  const clashing = rules.filter((r) => r.warnings?.length).length
  return (
    <div className="mesh-panel" data-tour="mesh-panel">
      {onShowAllBands && (
        <div className="mesh-show-all">
          {onShowAllInner && (
            <label className="mesh-check" data-tour="mesh-show-all-inner"
              title={inner ? 'Show the band inside the metal of every rule that has one at once (magenta), each division shaded'
                : 'No rule has a band inside its metal'}>
              <input type="checkbox" checked={showAllInner} disabled={!inner} onChange={(e) => onShowAllInner(e.target.checked)} />
              Show all inner metal bands ({inner})
            </label>
          )}
          {onShowAllGap && (
            <label className="mesh-check" data-tour="mesh-show-all-gap"
              title={innerGap ? 'Show the band inside the gap of every gap rule that has one at once (orange), each division shaded'
                : 'No gap rule has a band inside its gap'}>
              <input type="checkbox" checked={showAllGap} disabled={!innerGap} onChange={(e) => onShowAllGap(e.target.checked)} />
              Show all inner gap bands ({innerGap})
            </label>
          )}
          <label className="mesh-check" data-tour="mesh-show-all-bands"
            title={banded ? 'Show the ground band of every rule with its band on at once (green), each division shaded - to see where bands meet, overlap or leave a gap'
              : 'No rule has its band on'}>
            <input type="checkbox" checked={showAllBands} disabled={!banded} onChange={(e) => onShowAllBands(e.target.checked)} />
            Show all outer ground bands ({banded})
          </label>
        </div>
      )}
      {clashing > 0 && (
        <p className="mesh-warning mesh-warning-sum" data-tour="mesh-warnings">
          {clashing} rule{clashing > 1 ? 's have' : ' has'} a band that clashes with another band or structure - see the red
          notes below.
        </p>
      )}
      <div className="fm-head">
        <p className="sim-hint">
          All fine meshing is set here. Pick things in the viewer and press Fine mesh in the toolbar: metal (Metal mode,
          or whole components in Object mode; drawn junction wires are metal too), gaps (Gap mode; the gap an open end
          makes is one) or wave ports, lumped ports and junctions (Port mode). Anything without a rule gets no length
          mesh - AEDT refines it adaptively. A metal rule's band is ground plane along every edge of the gap around the
          metal (a CPW gets it on both sides): one strip, or several divisions for a gradient - the first as wide as you
          set next to the gap, each next one starting where the one before ends - each meshed at half the distance to its far
          edge (so the mesh grows away from the metal) unless you edit it. Where the metal continues into another component
          the band stops at the join; each join is listed under the rule, with its own extension to carry the band on past it
          by the length you give, or Connect smoothly to make the two bands one there (hover a join to see where it is). A gap rule meshes the empty part of the chosen gaps: filled with vacuum as thick as the
          metal on a solid layer, a sheet on a 2D layer. A port rule meshes the sheet of the port or junction (a wave
          port: by default only a window around its CPW). Click an entry to keep it highlighted in the viewer.
        </p>
        <button type="button" className="btn btn-small mesh-add" disabled={!!busy || rules.length === 0} data-tour="mesh-delete-all"
          title={rules.length ? 'Delete every fine-mesh rule (Undo brings them back)' : 'No fine-mesh rules to delete'}
          onClick={deleteAll}>
          Delete all
        </button>
      </div>
      {rules.length > 0 && (
        <div className="jj-table-scroll">
          <table className="mesh-table">
            <thead>
              <tr>
                <th>Object</th>
                <th>Mesh length</th>
                <th>Band</th>
                <th title="Ground beyond each gap edge - a CPW gets this on both sides">Band width (per edge)</th>
                <th>Band mesh length</th>
                <th aria-label="Delete" />
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => (
                <Rule
                  key={r.id}
                  rule={r}
                  allRules={rules}
                  onConnectJoin={connectJoin}
                  busy={!!busy}
                  highlight={highlight ?? selected}
                  selected={selected}
                  onSelect={onSelect}
                  onHighlight={onHighlight}
                  onChange={(patch) => update(r.id, patch)}
                  onDelete={() => onChange(rules.filter((x) => x.id !== r.id))}
                  cutting={cutting === r.id}
                  onToggleCut={onToggleCut}
                  pickingEdges={pickingEdges}
                  onTogglePickEdges={onTogglePickEdges}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && <p className="shape-error">{error}</p>}
    </div>
  )
}
