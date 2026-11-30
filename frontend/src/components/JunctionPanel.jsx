import { useState } from 'react'
import { Loader2, Slash, Trash2 } from 'lucide-react'
import { UNITS, quantityIn, rowKeysOf } from '../sim/junctionValues.js'
import { MEASURED, cutoutText, isSet, parseCutout, templateMissing } from '../utils/junctionCircuit.js'
import JunctionCalc from './JunctionCalc.jsx'
import './JunctionPanel.css'


function blurOnEnter(event) {
  if (event.key === 'Enter') event.currentTarget.blur()
}

/**
 * A number box that commits a non-negative number when it loses focus, and reverts on a bad value.
 *
 * With `optional`, an emptied box commits ''. With `positive`, a zero is refused like any other bad value. With
 * `missing`, the box is marked as still to be set.
 */
function NumberCell({ value, onCommit, label, disabled, optional = false, positive = false, placeholder, missing = false }) {
  const shown = value == null ? '' : String(value)
  const [text, setText] = useState(shown)
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(shown)
  }
  function commit() {
    if (optional && text.trim() === '') {
      if (shown !== '') onCommit('')
      return
    }
    const v = Number(text)
    const inRange = positive ? v > 0 : v >= 0
    if (text.trim() !== '' && Number.isFinite(v) && inRange && String(v) !== shown) onCommit(v)
    else setText(shown)
  }
  return (
    <input
      className={'jj-num' + (missing ? ' invalid' : '')}
      type="number"
      min="0"
      step="any"
      value={text}
      aria-label={label}
      aria-invalid={missing || undefined}
      placeholder={placeholder ?? (missing ? 'set it' : undefined)}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={blurOnEnter}
    />
  )
}

/** A name box that commits the trimmed name when it loses focus, and reverts when it is empty or unchanged. */
function NameCell({ value, onCommit, label, disabled }) {
  const [text, setText] = useState(value)
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(value)
  }
  const commit = () => {
    if (text.trim() && text !== value) onCommit(text.trim())
    else setText(value)
  }
  return (
    <input
      className="jj-name"
      value={text}
      aria-label={label}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={blurOnEnter}
    />
  )
}

// The labels of a junction's "As" (point.as: null, 'port' or 'rlc'). Null follows the Driven Modal setting
// `junction_mode`, the `defaultAs` prop.
const AS_LABEL = { port: 'port', rlc: 'RLC' }

const KINDS = [
  { value: 'single', label: 'Single' },
  { value: 'squid_sym', label: 'Sym. SQUID' },
  { value: 'squid_asym', label: 'Asym. SQUID' },
]

/**
 * The integration line of one junction (a SQUID has two).
 *
 * By default it runs from the pad to the ground; one drawn in the viewer counts only by its direction.
 */
function LineCell({ point, arm, label, busy, lineFor, onDrawLine, onReset }) {
  const drawn = !!point.lines_user?.[arm]
  const active = lineFor?.point === point.id && lineFor?.arm === arm
  return (
    <span className="jj-line-cell">
      {label && <span className="jj-arm">{label}</span>}
      <span className="muted" title={drawn ? 'Drawn: its direction is used, across the whole gap'
        : 'Default: across the gap, from the pad side toward the ground plane'}>
        {drawn ? 'drawn' : 'pad → ground'}
      </span>
      <button type="button" className={'btn btn-small' + (active ? ' active' : '')} disabled={busy}
        aria-pressed={active} onClick={() => onDrawLine(point.id, arm)}
        aria-label={`Draw the integration line of ${point.name}${label ? ` ${label}` : ''}`}
        title={active ? 'Stop drawing (Esc)' : 'Draw the integration line in the viewer (two clicks): its direction sets the current direction'}>
        <Slash size={12} /> {active ? 'Drawing…' : 'Draw'}
      </button>
      {drawn && (
        <button type="button" className="link-btn" disabled={busy} data-tour="jj-line-auto" title="Back to pad → ground" onClick={onReset}>
          auto
        </button>
      )}
    </span>
  )
}

const VALUE_LABEL = { lj: 'Lj', cj: 'Cj', rj: 'Rj' }

/**
 * The Lj, Cj and Rj cells of a junction point or circuit.
 *
 * `keys` is [[row key, arm label], ...]: a point's come from rowKeysOf, and a circuit passes one per junction.
 */
function ValueCells({ p, keys = rowKeysOf(p), byKey, errors, disabled, onSet }) {
  return ['lj', 'cj', 'rj'].map((col) => (
    <td key={col}>
      <span className="jj-values">
        {keys.map(([key, arm]) => {
          const row = byKey.get(key)
          const err = errors[`junctions.${key}.${col}`]
          const label = `${p.name}${arm ? ` ${arm}` : ''} ${VALUE_LABEL[col]}`
          return (
            <span key={key} className={'jj-value' + (err ? ' invalid' : '')} title={err || undefined}>
              {arm && <span className="jj-arm">{arm}</span>}
              <NumberCell value={row ? quantityIn(row[col], col) : ''} optional={col !== 'cj'} placeholder={col !== 'cj' ? 'none' : undefined}
                label={label}
                disabled={disabled || !row} onCommit={(v) => onSet(key, col, v)} />
              {col !== 'rj' && (
                <JunctionCalc kind={col} label={label}
                  disabled={disabled || !row} onApply={(v) => onSet(key, col, v)} />
              )}
            </span>
          )
        })}
      </span>
    </td>
  ))
}

// Junction circuits (backend junctions.py jj_circuits, jj_circuit.py): templates placed with the viewer's circuit tool
// by a click in a metal gap, or the Design tab's junction components.
const CIRCUIT_TEMPLATES = [
  { value: 'single', label: 'Single junction' },
  { value: 'squid', label: 'Two-pad SQUID' },
]
const TEMPLATE_LABEL = { ...Object.fromEntries(CIRCUIT_TEMPLATES.map((t) => [t.value, t.label])), custom: 'Drawn by hand' }
const CIRCUIT_ANGLES = [0, 90, 180, 270]

/**
 * One template setting: a number (um), a choice (triangle_sides) or the pads' cut-out.
 *
 * The cut-out is 'none' or its points u,v in the pad's frame. With `missing`, the setting is marked as still to be set.
 */
function SettingCell({ name, value, disabled, onCommit, label, missing = false }) {
  if (name === 'triangle_sides') {
    return (
      <select className={missing ? 'invalid' : undefined} value={value ?? ''} disabled={disabled} aria-label={label} aria-invalid={missing || undefined}
        onChange={(e) => onCommit(e.target.value || null)}>
        <option value="">(choose)</option>
        {['both', 'island', 'ground', 'none'].map((v) => <option key={v} value={v}>{v}</option>)}
      </select>
    )
  }
  if (name === 'cutout') return <CutoutCell value={value} label={label} disabled={disabled} missing={missing} onCommit={onCommit} />
  return <SignedNumberCell value={value} label={label} disabled={disabled} missing={missing} onCommit={onCommit} />
}

// A cut-out: 'none' or its points u,v (um, in the pad's frame: u out of the metal into the gap, v along the edge)
function CutoutCell({ value, onCommit, label, disabled, missing = false }) {
  const shown = cutoutText(value)
  const [text, setText] = useState(shown)
  const [prev, setPrev] = useState(shown)
  if (prev !== shown) {
    setPrev(shown)
    setText(shown)
  }
  const err = parseCutout(text).error
  function commit() {
    const { value: v, error } = parseCutout(text)
    if (!error && text.trim() !== shown) onCommit(v)
    else if (error) setText(shown)
  }
  return (
    <input className={'jj-cutout' + (missing || err ? ' invalid' : '')} value={text} aria-label={label} disabled={disabled}
      aria-invalid={missing || Boolean(err) || undefined} placeholder="none, or points u,v (µm): 0,-a -b,-a -b,a 0,a"
      title={err ?? 'The pads\' cut-out in each pad\'s frame: u out of the metal into the gap, v along the edge; none for no cut-out'}
      onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
  )
}

/** A number box that takes any finite number, since an offset can be negative. Emptied, it sends null (not set). */
function SignedNumberCell({ value, onCommit, label, disabled, missing = false }) {
  const shown = value == null ? '' : String(value)
  const [text, setText] = useState(shown)
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(shown)
  }
  function commit() {
    const v = Number(text)
    if (text.trim() === '' && shown !== '') onCommit(null)
    else if (text.trim() !== '' && Number.isFinite(v) && String(v) !== shown) onCommit(v)
    else setText(shown)
  }
  return (
    <input className={'jj-num' + (missing ? ' invalid' : '')} type="number" step="any" value={text} aria-label={label} disabled={disabled}
      aria-invalid={missing || undefined} placeholder={missing ? 'set it' : undefined}
      onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={blurOnEnter} />
  )
}

/**
 * The open state of a <details> that opens by itself while something in it still has to be set.
 *
 * Otherwise it stays as the user left it, so it never closes under the user's hand when the last field is filled.
 *
 * @param {boolean} needed Whether something in it still has to be set.
 * @returns {[boolean, (event: Event) => void]} Whether it is open, and its onToggle handler.
 */
export function useOpenWhile(needed) {
  const [open, setOpen] = useState(needed)
  const [was, setWas] = useState(needed)
  if (needed !== was) {
    setWas(needed)
    if (needed && !open) setOpen(true)
  }
  return [open, (e) => setOpen(e.currentTarget.open)]
}

/**
 * The settings of the template to place next.
 *
 * They are all empty until the user sets them; the measured ones, such as the metal gap, are found from the click.
 */
function NewCircuitSettings({ template, keys, given, disabled, onSet, missing }) {
  const [open, onToggle] = useOpenWhile(missing.length > 0)
  if (!keys.length) return null
  return (
    <details className="jj-circuit-settings jj-new-circuit" open={open} onToggle={onToggle}>
      <summary>{TEMPLATE_LABEL[template] ?? template}: settings (µm)</summary>
      <div className="jj-settings-grid">
        {keys.filter((k) => !MEASURED.includes(k)).map((k) => (
          <label key={k} className={k === 'cutout' ? 'jj-wide' : undefined}>
            <span>{k.replaceAll('_', ' ')}</span>
            <SettingCell name={k} value={given[k] ?? null} disabled={disabled} label={`New circuit ${k}`} missing={missing.includes(k)}
              onCommit={(val) => onSet(k, val)} />
          </label>
        ))}
      </div>
    </details>
  )
}

/** A junction circuit's template settings, folded away. */
function CircuitSettings({ circuit, disabled, onSet }) {
  const entries = Object.entries(circuit.settings ?? {})
  if (!entries.length) return <span className="muted">{circuit.template === 'custom' ? 'drawn by hand' : '-'}</span>
  return (
    <details className="jj-circuit-settings">
      <summary>{entries.length} settings</summary>
      <div className="jj-settings-grid">
        {entries.map(([k, v]) => (
          <label key={k} className={k === 'cutout' ? 'jj-wide' : undefined}>
            <span>{k.replaceAll('_', ' ')}</span>
            <SettingCell name={k} value={v} disabled={disabled} label={`${circuit.name} ${k}`}
              onCommit={(val) => onSet({ ...circuit.settings, [k]: val })} />
          </label>
        ))}
      </div>
    </details>
  )
}

/** The junction circuits: the controls that place a new one, and a table of the circuits with their values. */
function CircuitsSection({
  circuits, previews, busy, onChange, highlight, onHighlight, byKey, errors, onSetValue, defaultAs,
  template, onTemplate, angle, onAngle, placing, onPlace, templateKeys, templateGiven, onTemplateSetting,
}) {
  const disabled = !!busy
  const missing = templateMissing(templateKeys, templateGiven, MEASURED)
  const setCircuit = (id, patch) => onChange(circuits.map((c) => (c.id === id ? { ...c, ...patch } : c)))
  const remove = (id) => onChange(circuits.filter((c) => c.id !== id))
  return (
    <div className="jj-circuits" data-tour="jj-circuits">
      <h4>Junction circuits</h4>
      <div className="jj-circuit-place">
        <label>
          Template{' '}
          <select value={template} aria-label="Junction circuit template" disabled={disabled} onChange={(e) => onTemplate(e.target.value)}>
            {CIRCUIT_TEMPLATES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </label>
        <label title="The way the junctions point, from the island to the ground (degrees)">
          Direction{' '}
          <select value={angle} aria-label="Junction circuit direction" disabled={disabled} onChange={(e) => onAngle(Number(e.target.value))}>
            {CIRCUIT_ANGLES.map((a) => <option key={a} value={a}>{a}°</option>)}
          </select>
        </label>
        <button type="button" className={'btn btn-small' + (placing ? ' active' : '')} aria-pressed={placing} disabled={disabled || (missing.length > 0 && !placing)}
          onClick={onPlace} title={missing.length ? `Set these first: ${missing.join(', ')}` : "Then click in the metal gap in the viewer: behind the click (against the direction) is the island's edge"}>
          {placing ? 'Click in a gap…' : 'Place in viewer'}
        </button>
      </div>
      <NewCircuitSettings template={template} keys={templateKeys} given={templateGiven} disabled={disabled} onSet={onTemplateSetting} missing={missing} />
      {missing.length > 0 && <p className="shape-error" role="status">Set these first: {missing.join(', ')}.</p>}
      {circuits.length > 0 && (
        <div className="jj-table-scroll">
          <table className="jj-table jj-circuits-table" data-tour="jj-circuits-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Template</th>
                <th title="Simulate this circuit: its wiring as metal, each junction a lumped sheet">Simulate</th>
                <th title="How its junctions are simulated in driven modal (eigenmode always uses RLC)">As</th>
                <th>Settings (µm)</th>
                <th>Lj (nH)</th>
                <th>Cj (fF)</th>
                <th title="Optional">Rj (kΩ)</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {circuits.map((c) => {
                const fromDesign = c.source === 'design'
                const err = previews?.[c.id]?.error
                const keys = (c.junctions ?? []).map((j) => [`jj/${j.name}`, j.id])
                return (
                  <tr key={c.id} data-tour="circuit-row"
                    className={(highlight === c.id ? 'highlight' : '') + (c.simulate ? '' : ' off')}
                    onMouseEnter={() => onHighlight(c.id)} onMouseLeave={() => onHighlight(null)}>
                    <td>
                      {fromDesign ? (
                        <span title="From the Design tab: edit it there">{c.name}</span>
                      ) : (
                        <NameCell value={c.name} label="Circuit name" disabled={disabled} onCommit={(v) => setCircuit(c.id, { name: v })} />
                      )}
                      {err && <div className="shape-error">{err}</div>}
                    </td>
                    <td className="muted">
                      {TEMPLATE_LABEL[c.template] ?? c.template}
                      {fromDesign && <div className="hint">Design tab</div>}
                    </td>
                    <td>
                      <input type="checkbox" checked={!!c.simulate} disabled={disabled} aria-label={`Simulate ${c.name}`}
                        onChange={(e) => setCircuit(c.id, { simulate: e.target.checked })} />
                    </td>
                    <td>
                      <select value={c.as ?? ''} aria-label={`${c.name} as`} disabled={disabled}
                        onChange={(e) => setCircuit(c.id, { as: e.target.value || null })}>
                        <option value="">Default ({AS_LABEL[defaultAs] ?? AS_LABEL.port})</option>
                        <option value="port">Port</option>
                        <option value="rlc">RLC</option>
                      </select>
                    </td>
                    <td>
                      <CircuitSettings circuit={c} disabled={disabled || fromDesign} onSet={(settings) => setCircuit(c.id, { settings })} />
                    </td>
                    <ValueCells p={c} keys={keys} byKey={byKey} errors={errors} disabled={disabled || !c.simulate} onSet={onSetValue} />
                    <td>
                      {!fromDesign && (
                        <button type="button" className="icon-btn" disabled={disabled} onClick={() => remove(c.id)}
                          aria-label={`Delete ${c.name}`} title="Delete junction circuit">
                          <Trash2 size={13} />
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/** The hint at the top of the panel, for the Junction tool's mode in the viewer. */
function toolHint(tool) {
  if (tool === 'wire') return 'Draw a wire in the viewer: click from pad to ground (or pad to pad), double-click to finish; then place junction points on it (point tool).'
  if (tool === 'point') return 'Click on a wire in the viewer to place a junction point.'
  if (tool === 'line') return 'Click the two ends of the integration line in the viewer - only its direction is used.'
  if (tool === 'circuit') return 'Click in a metal gap in the viewer to place the junction circuit: the island\'s edge is behind the click, against the direction.'
  return 'Use the Junction tool (J) in the viewer: draw a wire, then place junction points on it, or place a junction circuit in a gap. Only drawn junctions and junction circuits are simulated (not the junction shapes from Qiskit Metal).'
}

/**
 * The Model tab's "Josephson junctions" section.
 *
 * It lists the wires and junction points drawn with the viewer's Junction tool (geometry, saved with the design) next
 * to each junction's Lj, Cj and Rj (simulation settings). There is one value row per settings key: a symmetric SQUID's
 * junctions share one, and an asymmetric SQUID has one per junction, A and B. Junction circuits, placed in the viewer
 * or coming from the Design tab, follow in their own table.
 *
 * No size is filled in. A new wire takes the width set here, a new junction the length set here, a SQUID its loop as
 * set, and a junction circuit's template its settings as set; all are empty until then.
 *
 * @param {object} props
 * @param {object[]} props.wires the drawn wires: { id, name, layer, width_um }.
 * @param {object[]} props.points the junction points: { id, name, wire, kind, as, length_um, loop_w_um, loop_h_um,
 *   lines_user }.
 * @param {number[]} props.layers the metal layers a wire can be on.
 * @param {boolean} props.busy disables editing while the page saves.
 * @param {string} props.error an error to show under the section.
 * @param {(wires: object[], points: object[]) => void} props.onChange gets the edited geometry.
 * @param {string|null} props.highlight the wire, point or circuit highlighted in the viewer.
 * @param {(id: string|null) => void} props.onHighlight highlights one, or none.
 * @param {string} props.tool the Junction tool's mode: 'wire', 'point', 'line' or 'circuit'.
 * @param {{point: string, arm: number}|null} [props.lineFor] the integration line being drawn.
 * @param {(pointId: string, arm: number) => void} [props.onDrawLine] starts or stops drawing one.
 * @param {object[]} [props.rows] the junction value rows: { key, lj, cj, rj } with units.
 * @param {(rows: object[]) => void} [props.setRows] replaces the value rows.
 * @param {object} [props.errors] validation errors by 'junctions.<key>.<column>'.
 * @param {'port'|'rlc'} [props.defaultAs] how junctions are simulated in driven modal by default.
 * @param {object[]} [props.circuits] the junction circuits.
 * @param {object|null} [props.circuitPreviews] the circuits' previews by id, with any `error`.
 * @param {(circuits: object[]) => void} [props.onCircuitsChange] gets the edited circuits.
 * @param {string} [props.circuitTemplate] the template of the next circuit placed.
 * @param {(template: string) => void} [props.onCircuitTemplate] changes it.
 * @param {number} [props.circuitAngle] the direction of the next circuit placed, degrees.
 * @param {(angle: number) => void} [props.onCircuitAngle] changes it.
 * @param {() => void} [props.onPlaceCircuit] starts placing a circuit in the viewer.
 * @param {string[]} [props.circuitTemplateKeys] the setting names of the next circuit's template.
 * @param {object} [props.circuitSettings] what the user set of them.
 * @param {(key: string, value: *) => void} [props.onCircuitSetting] changes one.
 * @param {object} [props.newWire] the sizes of the next wire (width) and junction (length), empty until set.
 * @param {(patch: object) => void} [props.onNewWire] changes them.
 */
export default function JunctionPanel({
  wires, points, layers, busy, error, onChange, highlight, onHighlight, tool, lineFor = null, onDrawLine = () => {},
  rows = [], setRows = () => {}, errors = {}, defaultAs = 'port',
  circuits = [], circuitPreviews = null, onCircuitsChange = () => {}, circuitTemplate = 'single', onCircuitTemplate = () => {},
  circuitAngle = 0, onCircuitAngle = () => {}, onPlaceCircuit = () => {},
  circuitTemplateKeys = [], circuitSettings = {}, onCircuitSetting = () => {},
  newWire = {}, onNewWire = () => {},
}) {
  // A junction turned into a SQUID waits here for its loop's size, since nothing is filled in:
  // { point id: { kind, loop_w_um, loop_h_um } }.
  const [pending, setPending] = useState({})
  const disabled = !!busy
  const setWire = (id, patch) => onChange(wires.map((w) => (w.id === id ? { ...w, ...patch } : w)), points)
  const setPoint = (id, patch) => onChange(wires, points.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  const removeWire = (id) => onChange(wires.filter((w) => w.id !== id), points.filter((p) => p.wire !== id))
  const removePoint = (id) => onChange(wires, points.filter((p) => p.id !== id))
  const wireName = (id) => wires.find((w) => w.id === id)?.name ?? '?'
  // A junction whose type is picked as a SQUID needs its loop's size, kept aside in `pending` until both are set.
  const setKind = (p, kind) => {
    const { [p.id]: _drop, ...rest } = pending
    if (kind === 'single' || (isSet(p.loop_w_um) && isSet(p.loop_h_um))) {
      setPending(rest)
      setPoint(p.id, { kind, lines_user: [] })
    } else {
      setPending({ ...rest, [p.id]: { kind, loop_w_um: p.loop_w_um ?? null, loop_h_um: p.loop_h_um ?? null } })
    }
  }
  const setLoop = (p, field, v) => {
    const waiting = pending[p.id]
    if (!waiting) return setPoint(p.id, { [field]: v })
    const next = { ...waiting, [field]: v }
    if (isSet(next.loop_w_um) && isSet(next.loop_h_um)) {
      const { [p.id]: _drop, ...rest } = pending
      setPending(rest)
      setPoint(p.id, { kind: next.kind, loop_w_um: next.loop_w_um, loop_h_um: next.loop_h_um, lines_user: [] })
    } else {
      setPending({ ...pending, [p.id]: next })
    }
  }
  const resetLine = (p, arm) => {
    const lines = [...(p.lines_user ?? [])]
    lines[arm] = null
    setPoint(p.id, { lines_user: lines })
  }
  const byKey = new Map(rows.map((r) => [r.key, r]))
  const setValue = (key, col, v) =>
    setRows(rows.map((r) => (r.key === key ? { ...r, [col]: v === '' ? '' : `${v}${UNITS[col].unit}` } : r)))

  return (
    <div className="jj-panel jj-section" data-tour="jj-panel">
      <div className="jj-panel-head">
        <p className="sim-hint">
          {toolHint(tool)}
        </p>
        {busy && <Loader2 size={14} className="spin" />}
      </div>
      <div className="jj-new" role="group" aria-label="New junction sizes">
        <label title="The width of the next wire drawn (µm): set it before drawing">
          Width of new wires (µm){' '}
          <NumberCell value={newWire.width_um ?? null} label="Width of new wires" disabled={disabled} positive optional
            missing={!isSet(newWire.width_um)} onCommit={(v) => onNewWire({ width_um: v === '' ? null : v })} />
        </label>
        <label title="The gap length of the next junction placed on a wire (µm): set it before placing">
          Length of new junctions (µm){' '}
          <NumberCell value={newWire.length_um ?? null} label="Length of new junctions" disabled={disabled} positive optional
            missing={!isSet(newWire.length_um)} onCommit={(v) => onNewWire({ length_um: v === '' ? null : v })} />
        </label>
      </div>
      {wires.length > 0 && (
        <>
          <h4>Wires</h4>
          <div className="jj-table-scroll">
            <table className="jj-table" data-tour="jj-wires-table">
              <thead>
                <tr>
                  <th>Name</th>
                  {layers.length > 1 && <th>Layer</th>}
                  <th>Width (µm)</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {wires.map((w) => (
                  <tr
                    key={w.id}
                    data-tour="wire-row"
                    className={highlight === w.id ? 'highlight' : ''}
                    onMouseEnter={() => onHighlight(w.id)}
                    onMouseLeave={() => onHighlight(null)}
                  >
                    <td>
                      <NameCell value={w.name} label="Wire name" disabled={disabled} onCommit={(v) => setWire(w.id, { name: v })} />
                    </td>
                    {layers.length > 1 && (
                      <td>
                        <select value={w.layer} aria-label="Wire layer" disabled={disabled}
                          onChange={(e) => setWire(w.id, { layer: Number(e.target.value) })}>
                          {layers.map((l) => (
                            <option key={l} value={l}>{l}</option>
                          ))}
                        </select>
                      </td>
                    )}
                    <td>
                      <NumberCell value={w.width_um} label="Wire width" disabled={disabled} positive
                        onCommit={(v) => setWire(w.id, { width_um: v })} />
                    </td>
                    <td>
                      <button type="button" className="icon-btn" disabled={disabled} onClick={() => removeWire(w.id)}
                        aria-label={`Delete ${w.name}`} title="Delete wire (and its junctions)">
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h4>Junctions</h4>
          {points.length === 0 ? (
            <p className="hint">Use the point tool and click on a wire.</p>
          ) : (
            <div className="jj-table-scroll">
              <table className="jj-table jj-junctions" data-tour="jj-junctions-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Wire</th>
                    <th>Type</th>
                    <th title="How this junction is simulated in driven modal: a lumped excitation port or an RLC boundary (eigenmode always uses RLC). Default follows the Driven Modal setting 'Junctions as (default)'.">
                      As
                    </th>
                    <th title="Length of each junction gap, along the wire">Gap (µm)</th>
                    <th title="SQUID loop: arm spacing (center to center, across the wire) x length (along the wire)">
                      Loop (µm)
                    </th>
                    <th title="The current direction across each gap">Integration line</th>
                    <th>Lj (nH)</th>
                    <th>Cj (fF)</th>
                    <th title="Optional">Rj (kΩ)</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {points.map((p) => {
                    const wait = pending[p.id]
                    const kind = wait?.kind ?? p.kind ?? 'single'
                    const loopW = wait ? wait.loop_w_um : p.loop_w_um
                    const loopH = wait ? wait.loop_h_um : p.loop_h_um
                    return (
                      <tr
                        key={p.id}
                        data-tour="junction-row"
                        className={highlight === p.id ? 'highlight' : ''}
                        onMouseEnter={() => onHighlight(p.id)}
                        onMouseLeave={() => onHighlight(null)}
                      >
                        <td>
                          <NameCell value={p.name} label="Junction name" disabled={disabled}
                            onCommit={(v) => setPoint(p.id, { name: v })} />
                        </td>
                        <td className="muted">{wireName(p.wire)}</td>
                        <td>
                          <select value={kind} aria-label={`${p.name} type`} disabled={disabled}
                            onChange={(e) => setKind(p, e.target.value)}>
                            {KINDS.map((k) => (
                              <option key={k.value} value={k.value}>{k.label}</option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <select value={p.as ?? ''} aria-label={`${p.name} as`} disabled={disabled}
                            onChange={(e) => setPoint(p.id, { as: e.target.value || null })}>
                            <option value="">Default ({AS_LABEL[defaultAs] ?? AS_LABEL.port})</option>
                            <option value="port">Port</option>
                            <option value="rlc">RLC</option>
                          </select>
                        </td>
                        <td>
                          <NumberCell value={p.length_um} label="Junction gap length" disabled={disabled} positive
                            onCommit={(v) => setPoint(p.id, { length_um: v })} />
                        </td>
                        <td>
                          {kind === 'single' ? (
                            <span className="muted">-</span>
                          ) : (
                            <span className="jj-line-cell jj-loop">
                              <NumberCell value={loopW ?? null} label={`${p.name} loop width`} positive missing={!isSet(loopW)}
                                disabled={disabled} onCommit={(v) => setLoop(p, 'loop_w_um', v)} />
                              ×
                              <NumberCell value={loopH ?? null} label={`${p.name} loop length`} disabled={disabled} positive missing={!isSet(loopH)}
                                onCommit={(v) => setLoop(p, 'loop_h_um', v)} />
                              {wait && <span className="shape-error" role="status">Set the loop&apos;s size to make it a SQUID</span>}
                            </span>
                          )}
                        </td>
                        <td>
                          {(p.kind ?? 'single') === 'single' ? (
                            <LineCell point={p} arm={0} busy={disabled} lineFor={lineFor} onDrawLine={onDrawLine}
                              onReset={() => resetLine(p, 0)} />
                          ) : (
                            <span className="jj-lines">
                              {['A', 'B'].map((lbl, arm) => (
                                <LineCell key={lbl} point={p} arm={arm} label={lbl} busy={disabled} lineFor={lineFor}
                                  onDrawLine={onDrawLine} onReset={() => resetLine(p, arm)} />
                              ))}
                            </span>
                          )}
                        </td>
                        <ValueCells p={p} byKey={byKey} errors={errors} disabled={disabled} onSet={setValue} />
                        <td>
                          <button type="button" className="icon-btn" disabled={disabled} onClick={() => removePoint(p.id)}
                            aria-label={`Delete ${p.name}`} title="Delete junction">
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      <CircuitsSection circuits={circuits} previews={circuitPreviews} busy={busy} onChange={onCircuitsChange}
        highlight={highlight} onHighlight={onHighlight} byKey={byKey} errors={errors} onSetValue={setValue}
        defaultAs={defaultAs} template={circuitTemplate} onTemplate={onCircuitTemplate} angle={circuitAngle}
        onAngle={onCircuitAngle} placing={tool === 'circuit'} onPlace={onPlaceCircuit} templateKeys={circuitTemplateKeys}
        templateGiven={circuitSettings} onTemplateSetting={onCircuitSetting} />
      <p className="hint">
        Junction circuits: the pads, leads, bars and loop arms are metal (PEC) in the base-metal plane, and each
        junction&apos;s taper, finger and gap is one lumped sheet as wide as its wire, with its own Lj / Cj / Rj row.
      </p>
      <p className="hint">
        Wires are metal (PEC) leads of the width you set; each junction cuts a gap of the given length out of its wire,
        bridged by a lumped RLC (eigenmode) or lumped port (driven modal). A SQUID replaces the wire at its point with a
        loop of two arms (A, B), each with its own gap and port; a symmetric SQUID&apos;s values are those of each of
        its junctions, an asymmetric one has values per junction. Lj and Rj are optional: empty is none (Rj alone is a resistor, e.g. a 50 Ω termination).
      </p>
      {error && <p className="shape-error">{error}</p>}
    </div>
  )
}
