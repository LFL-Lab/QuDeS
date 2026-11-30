import { useEffect, useMemo, useState } from 'react'
import { Anchor, BringToFront, CopyPlus, Crosshair, Plus, Repeat, SendToBack, Trash2, X } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import * as ops from '../sketch/ops.js'
import { addLength, allSelectionDims, boundParam, groupDim, measureDims, multiSelectionDims, pairGapDims, paramTargets, pinSelection, removeParamKeepingValue, selectionDims, selectionOf, unlinkParam } from '../sketch/bind.js'
import { DraftField, LayerOptions, MultiPick } from './fields.jsx'
import { TARGET_CODE, TARGETS, attachPinNames, evaluate, faceOf, isFlipChip, layerLabel, withDefaults } from '../sketch/model.js'
import CodeView from './CodeView.jsx'
import { askText, identifierError } from '../ui/askText.js'
import { leaderOf, readTable, rowNow, writeCondition, writeFollower } from '../sketch/conditions.js'

// The side panels of the Component Builder.
//
// Each panel edits the definition through two callbacks. `draft(defn)` previews a change while a field is being typed
// in, and `commit(defn)` makes it one undo step.

// A number as the tables show it, rounded to 1e-4. A driven coordinate shows where it is now, not the text it was
// typed as.
const shown = (v) => (v === undefined ? '' : String(Math.round(v * 1e4) / 1e4))

/** The number typed in `t`, or null when it is blank or not a finite number. */
const num = (t) => {
  const n = Number(t)
  if (t.trim() !== '' && Number.isFinite(n)) return n
  return null
}

// A selection of one shape and nothing else.
const pickShape = (sid) => selectionOf([sid])

/**
 * Lists the problems in the sketch, each a link to what it is about.
 *
 * @param {object} props
 * @param {Array<{kind: string, id: string, message: string}>} props.errors the problems
 * @param {(error: object) => void} [props.onPick] called with the problem clicked
 */
export function ErrorList({ errors, onPick }) {
  if (!errors.length) return null
  return (
    <ul className="bp-errors" role="alert" aria-label="Problems in the sketch">
      {errors.map((e, i) => (
        <li key={i}>
          <button type="button" className="link-button" onClick={() => onPick?.(e)}>
            {e.kind} {e.id}
          </button>
          : {e.message}
        </li>
      ))}
    </ul>
  )
}

// Parameters

// With more sizes than this, the corners a parameter drives are listed per shape ("metal1: 12 corners"). An inherited
// parameter can move dozens of them.
const GROUP_OVER = 6

/**
 * Groups what a parameter drives for its list.
 *
 * Each group is shown as a link that selects it on the canvas, with an x that lets go of it.
 *
 * @returns {Array<{label: string, selection: object, items: object[]}>} the groups
 */
function driveGroups(defn, targets) {
  if (targets.length <= GROUP_OVER) return targets.map((t) => ({ label: t.label, selection: t.selection, items: [t] }))
  const out = []
  const byShape = new Map()
  for (const t of targets) {
    const sid = t.selection?.points?.size ? [...t.selection.shapes][0] : null
    if (!sid) {
      out.push({ label: t.label, selection: t.selection, items: [t] })
      continue
    }
    if (!byShape.has(sid)) {
      const g = { sid, items: [], points: new Set() }
      byShape.set(sid, g)
      out.push(g)
    }
    const g = byShape.get(sid)
    g.items.push(t)
    for (const pid of t.selection.points) g.points.add(pid)
  }
  return out.map((g) => {
    if (!g.sid) return g
    const name = defn.shapes.find((x) => x.id === g.sid)?.name ?? g.sid
    const n = g.points.size
    return { label: `${name}: ${n} corner${n === 1 ? '' : 's'}`, selection: { shapes: new Set([g.sid]), points: g.points, edge: null, pin: null }, items: g.items }
  })
}

/**
 * A small dropdown for which end of a distance dimension stays put when its value changes.
 *
 * The choices are the bottom, the middle or the top (left, middle or right along x).
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 * @param {object} props.ev the evaluation
 * @param {string} props.id the distance constraint
 * @param {(defn: object) => void} props.commit
 * @param {(message: string) => void} [props.notify]
 * @param {string} props.label what the dimension is called, for the accessible name
 */
export function KeepSelect({ defn, ev, id, commit, notify, label }) {
  const c = defn.constraints.find((k) => k.id === id)
  const pa = ev.points[c?.a]
  const pb = ev.points[c?.b]
  if (!c || c.type !== 'distance' || !pa || !pb) return null
  const i = c.axis === 'x' ? 0 : 1
  const [low, high] = pa[i] <= pb[i] ? [c.a, c.b] : [c.b, c.a]
  // The choices say what happens as it gets bigger. A size of one shape grows one way or both ways. A distance between
  // two shapes moves one of them, or both by half.
  const shapeOf = (pid) => ops.findPoint(defn, pid)?.shape
  const [sl, sh] = [shapeOf(low), shapeOf(high)]
  const between = sl && sh && sl.id !== sh.id
  const grows = growWords(new Set([c.axis]))
  const words = between ? [`${sh.name} moves`, 'both move by half', `${sl.name} moves`] : grows
  return (
    <select
      className="sim-input bp-keep"
      aria-label={`What stays when ${label} changes`}
      title={between ? 'Which shape moves when the distance changes (or both, by half)' : 'Which way the size grows when it gets bigger (it shrinks back the same way)'}
      value={ops.distanceKeep(c)}
      onChange={(e) => {
        const r = ops.setDistanceKeep(defn, ev, id, e.target.value)
        if (r.error) notify?.(r.error)
        else commit(r.defn)
      }}
    >
      <option value={low}>{words[0]}</option>
      <option value="mid">{words[1]}</option>
      <option value={high}>{words[2]}</option>
    </select>
  )
}

/** What keeping the low end, the middle or the high end does to a size along `axes` as it gets bigger. */
function growWords(axes) {
  if (axes.size > 1) return ['grows right / up', 'grows both ways', 'grows left / down']
  if (axes.has('x')) return ['grows to the right', 'grows both ways', 'grows to the left']
  return ['grows upward', 'grows both ways', 'grows downward']
}

/** What a parameter drives: links that select each size, with an x that unties it (the size keeps its value). */
function Drives({ defn, ev, name, setSelection, commit, notify }) {
  const targets = paramTargets(defn, name)
  if (!targets.length) return <span className="bp-unused">Drives nothing yet</span>
  const value = ev.params[name]
  return (
    <span className="muted bp-drives-list">
      Drives{' '}
      {driveGroups(defn, targets).map((t, i) => (
        <span key={`${t.label}-${i}`} className="bp-drive">
          {t.selection && setSelection ? (
            <button type="button" className="link-button" onClick={() => setSelection(t.selection)}>
              {t.label}
            </button>
          ) : (
            t.label
          )}
          {t.items.length === 1 && t.items[0].constraint && <KeepSelect defn={defn} ev={ev} id={t.items[0].constraint} commit={commit} notify={notify} label={t.label} />}
          <button
            type="button"
            className="bp-unlink"
            aria-label={`Stop ${name} driving ${t.label}`}
            title={`${name} no longer drives ${t.label}: ${t.items.length > 1 ? 'they keep' : 'it keeps'} the size${t.items.length > 1 ? 's' : ''} ${t.items.length > 1 ? 'they have' : `(${shown(value)})`} as plain numbers`}
            disabled={value === null || value === undefined}
            onClick={() => commit(t.items.reduce((d, item) => unlinkParam(d, name, item, value), defn))}
          >
            <X size={11} aria-hidden="true" />
          </button>
        </span>
      ))}
    </span>
  )
}

const TOOL_LABEL = Object.fromEntries(TARGETS.map((t) => [t.id, t.label]))

/** What came of the parameters of the library component the draft was started from ({ tool, component, notes }). */
function Origin({ origin }) {
  const notes = (origin.notes ?? []).filter((n) => !/helper layer|builder may be slow/.test(n))
  return (
    <div className="bp-origin" role="note" aria-label="Parameters from the library">
      <strong>
        From {TOOL_LABEL[origin.tool] ?? origin.tool} {origin.component}
      </strong>
      {notes.length ? (
        <ul>
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : (
        <p className="muted">None of its parameters move the drawing in proportion, so none came along.</p>
      )}
    </div>
  )
}

/**
 * The Parameters tab: the named lengths that drive the drawing, and a form to add one.
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 * @param {object} props.ev the evaluation
 * @param {object} props.selection the canvas selection, whose sizes a new parameter can drive
 * @param {(selection: object) => void} props.setSelection
 * @param {(defn: object) => void} props.draft previews a change
 * @param {(defn: object) => void} props.commit makes a change one undo step
 * @param {(message: string) => void} props.notify shows a notice
 * @param {object | null} [props.origin=null] the library component the draft was started from
 * @param {((name: string | null) => void) | null} [props.onCue=null] shows on the canvas what a parameter stands for
 * @param {string | null} [props.picked=null] the parameter whose cue is held
 * @param {((name: string | null) => void) | null} [props.onPick=null] holds or lets go of a parameter's cue
 * @param {(() => void) | null} [props.onShowShape=null] switches to the Shape tab
 */
export function ParamsPanel({ defn, ev, selection, setSelection, draft, commit, notify, origin = null, onCue = null, picked = null, onPick = null, onShowShape = null }) {
  const [adding, setAdding] = useState({ name: '', value: '10', dims: [], keep: 'auto' })
  // The parameter whose Conditions table (the parameters that follow it) is open.
  const [condOf, setCondOf] = useState(null)
  const dims = selection ? allSelectionDims(defn, ev, selection) : []
  // The sizes the new parameter will drive, checked in a list.
  const targets = dims.filter((d) => adding.dims.includes(d.key))
  const options = dims.map((d) => ({ key: d.key, label: `${d.label} (${shown(d.value)})`, short: d.label }))
  const driveAll = (dd, keys, name) => {
    let out = { defn: dd }
    for (const d of dims.filter((x) => keys.includes(x.key))) {
      out = d.apply(out.defn, name)
      if (out.error) return out
    }
    return out
  }
  const used = (name) => ops.paramUses(defn, name)

  const rename = (from, to) => {
    if (to === from) return
    const r = ops.renameParam(defn, from, to)
    if (r.error) return notify(r.error)
    return commit(r.defn)
  }
  const add = (e) => {
    e.preventDefault()
    const value = num(adding.value)
    if (value === null) return notify('The value must be a number')
    const r = ops.addParam(defn, adding.name.trim(), value)
    if (r.error) return notify(r.error)
    const tied = driveAll(r.defn, adding.dims, adding.name.trim())
    if (tied.error) return notify(tied.error)
    // What stays when it changes is chosen here, as KeepSelect does once it exists: one end of each side, or its middle.
    commitKept(keepNew(defn, tied.defn, keepAxesNow ? adding.keep : 'auto'), commit, notify)
    setAdding({ name: '', value: '10', dims: [], auto: false, keep: 'auto' })
    return undefined
  }
  // When every size the new parameter drives is a distance along x or y, the end of each (or its middle) that stays
  // can be chosen.
  const keepAxesNow = keepAxes(targets)

  return (
    <section aria-label="Parameters" className="bp-section">
      {origin && <Origin origin={origin} />}
      <p className="muted bp-help">
        A parameter is a named length (µm) that drives sizes of the drawing: select a side, corner, circle or path on the canvas and choose
        what the new parameter is for, or pick a parameter next to a size in the Shape tab. It can also be used in a formula - <code>pad_width/2</code>,
        <code>gap + 5</code>. Dragging something it drives changes it. <strong>Option</strong> parameters become the component&apos;s options in Qiskit
        Metal, so they can be changed on every placed copy.
      </p>
      <table className="bp-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Value</th>
            <th title="Shown as an option of the component, editable on each placed copy">Option</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {defn.params.flatMap((p) => {
            // Pointing at a row shows on the canvas what the parameter stands for. Clicking or editing it keeps that
            // shown, and clicking again lets go.
            const cue = {
              onMouseEnter: () => onCue?.(p.name),
              onMouseLeave: () => onCue?.(null),
              onFocus: () => onPick?.(p.name),
              onClick: (e) => {
                if (e.target.closest('input, button, select, a')) return onPick?.(p.name)
                return onPick?.(picked === p.name ? null : p.name)
              },
            }
            const cls = picked === p.name ? 'bp-param-picked' : undefined
            // An option's value is a number, so typing anything else keeps the last one. Other parameters take a
            // number or a formula. A parameter limited to a list of values keeps to them.
            const withValue = (t) => {
              const typed = p.exposed ? (num(t) ?? p.value) : (num(t) ?? t)
              const value = p.choices && !p.choices.includes(typed) ? p.value : typed
              return ops.setParam(defn, p.name, { value })
            }
            return [
            <tr key={p.name} {...cue} data-param={p.name} className={cls} aria-selected={picked === p.name}>
              <td>
                <DraftField ariaLabel={`Name of ${p.name}`} value={p.name} onCommit={(t) => rename(p.name, t.trim())} width="7rem" />
              </td>
              <td>
                <DraftField
                  ariaLabel={`Value of ${p.name}`}
                  value={p.value}
                  onDraft={(t) => draft(withValue(t))}
                  onCommit={(t) => commit(withValue(t))}
                  width="6rem"
                  title={ev.params[p.name] === null ? 'This formula has a problem' : p.exposed ? 'Micrometers' : 'A number or a formula'}
                />
                {(() => {
                  // A parameter that follows another opens that one's table, since it is a column of it.
                  const leader = leaderOf(defn.params, p.name)
                  const target = leader ?? p.name
                  return (
                    <button type="button" className={`btn btn-small bp-tiers-btn${condOf === target ? ' active' : ''}`} aria-pressed={condOf === target}
                      aria-label={leader ? `${p.name} follows ${leader}: its conditions` : `Sizes by condition on ${p.name}`}
                      title={leader ? `${p.name} follows ${leader} by condition: open the table of ${leader}` : `Other parameters by condition on ${p.name}: 4 ≤ ${p.name} ≤ 12 → 60, … - no equation`}
                      onClick={() => setCondOf(condOf === target ? null : target)}>
                      if…
                    </button>
                  )
                })()}
              </td>
              <td>
                <input
                  type="checkbox"
                  aria-label={`${p.name} is an option`}
                  checked={p.exposed}
                  onChange={(e) => {
                    // A parameter that stops being an option loses its list of values too, since only an option is
                    // picked from one.
                    const next = ops.setParam(defn, p.name, { exposed: e.target.checked, value: e.target.checked ? (ev.params[p.name] ?? 0) : p.value, ...(e.target.checked ? {} : { choices: undefined }) })
                    commit(next)
                  }}
                />
              </td>
              <td>
                <button
                  type="button"
                  className="btn-icon"
                  aria-label={`Delete ${p.name}`}
                  title={used(p.name) ? `Used in ${used(p.name)} formula(s): deleting puts its value in them` : 'Delete'}
                  onClick={() => {
                    const n = used(p.name)
                    const value = ev.params[p.name]
                    if (n && value === undefined) return notify(`${p.name} has no value to put in its ${n} formula${n > 1 ? 's' : ''}; fix it first`)
                    if (n && !window.confirm(`${p.name} is used in ${n} formula${n > 1 ? 's' : ''}. Remove it and put its value (${shown(value)}) in them? The drawing stays as it is.`)) return undefined
                    const r = n ? removeParamKeepingValue(defn, p.name, value) : ops.deleteParam(defn, p.name)
                    if (r.error) return notify(r.error)
                    return commit(r.defn)
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </td>
            </tr>,
            ...(condOf === p.name
              ? [
                  <tr key={`${p.name}-conds`} className="bp-tiers-row">
                    <td colSpan={4}>
                      <ConditionsEditor key={p.name} defn={defn} ev={ev} by={p.name} commit={commit} notify={notify} onClose={() => setCondOf(null)} />
                    </td>
                  </tr>,
                ]
              : []),
            <tr key={`${p.name}-drives`} className={`bp-drives${cls ? ` ${cls}` : ''}`} {...cue}>
              <td colSpan={4}>
                {(() => {
                  // A value each side of an attachment has its own of. This one is the first side's.
                  const a = defn.shapes.find((s) => s.kind === 'attach' && (s.own ?? []).includes(p.name))
                  if (!a) return null
                  return (
                    <span className="muted bp-own-note" aria-label={`${p.name} on each side`}>
                      On the side {a.sites[0].name} of {a.name}; the other sides have their own:{' '}
                      {a.sites.slice(1).map((x) => `${x.name} ${shown(x.values?.[p.name])}`).join(', ') || 'none yet'}.{' '}
                    </span>
                  )
                })()}
                {p.exposed && <ValuesField defn={defn} param={p} commit={commit} notify={notify} />}
                <Drives defn={defn} ev={ev} name={p.name} setSelection={setSelection} commit={commit} notify={notify} />
                {dims.length > 0 && <DriveMore name={p.name} options={options} run={(keys) => {
                  const r = driveAll(defn, keys, p.name)
                  if (r.error) notify(r.error)
                  else commit(r.defn)
                }} />}
              </td>
            </tr>,
            ]
          })}
        </tbody>
      </table>
      {defn.params.length === 0 && (
        <p className="muted">
          No parameters yet. Select something on the canvas and add one for one of its sizes.
          {!origin && /^Started from /.test(defn.description)
            ? " This component has no parameters from its library component: start from it again (From library) to have them."
            : ''}
        </p>
      )}
      <form className="bp-new" onSubmit={add} aria-label="New parameter">
        <h4>New parameter</h4>
        <div className="bp-row">
          <span>Drives</span>
          {dims.length ? (
            <MultiPick
              ariaLabel="New parameter drives"
              placeholder="nothing yet (use it in formulas)"
              options={options}
              chosen={adding.dims.filter((k) => dims.some((d) => d.key === k))}
              onChange={(keys) => {
                // Take the first size's value, and a name made from it unless one has been typed.
                const dim = dims.find((d) => d.key === keys[0])
                setAdding({
                  ...adding,
                  dims: keys,
                  value: dim ? String(ops.round(Math.abs(dim.value ?? 0), 4)) : adding.value,
                  name: dim && (!adding.name || adding.auto) ? freeName(defn, dim.suggest) : adding.name,
                  auto: Boolean(dim) && (!adding.name || adding.auto),
                })
              }}
            />
          ) : (
            <span className="bp-new-hint">nothing yet - select a side, corner or circle on the canvas to choose one of its sizes</span>
          )}
        </div>
        <label className="bp-row">
          <span>Name</span>
          <input className="sim-input" aria-label="New parameter name" placeholder="e.g. pad_width" value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value, auto: false })} />
        </label>
        <label className="bp-row">
          <span>Value (µm)</span>
          <input className="sim-input" aria-label="New parameter value" value={adding.value} onChange={(e) => setAdding({ ...adding, value: e.target.value })} />
        </label>
        {keepAxesNow && (
          <label className="bp-row">
            <span>Stays</span>
            <KeepChoice axes={keepAxesNow} value={adding.keep} onChange={(keep) => setAdding({ ...adding, keep })} label="What stays when the new parameter changes" />
          </label>
        )}
        <button type="submit" className="btn btn-small btn-primary" disabled={!adding.name.trim()}>
          <Plus size={13} aria-hidden="true" /> {targets.length > 1 ? `Add, driving ${targets.length} sizes` : targets.length ? `Add, driving ${targets[0].label}` : 'Add'}
        </button>
      </form>
      <SideOptions defn={defn} commit={commit} notify={notify} onEdit={(sid) => {
        setSelection(pickShape(sid))
        onShowShape?.()
      }} />
      <details className="bp-advanced">
        <summary>Qiskit Metal defaults</summary>
        <p className="muted">
          For an option that should default to a design variable (such as <code>cpw_width</code>) type that name here; the editor keeps using the number.
        </p>
        {defn.params.filter((p) => p.exposed).map((p) => (
          <label key={p.name} className="bp-row">
            <span>{p.name}</span>
            <DraftField ariaLabel={`Metal default of ${p.name}`} value={p.metal_default ?? ''} onCommit={(t) => commit(ops.setParam(defn, p.name, { metal_default: t.trim() || null }))} />
          </label>
        ))}
      </details>
    </section>
  )
}

// Sizes and the parameters that drive them

// Select values for "make a new parameter" and "one parameter for each". The NUL prefix keeps them apart from any
// parameter name.
const NEW_PARAM = '\u0000new'
const EACH = '\u0000each'

/** The "+ drive sizes of the selection" list: check one or several sizes, then drive them with this parameter. */
function DriveMore({ name, options, run }) {
  const [chosen, setChosen] = useState([])
  return (
    <MultiPick
      className="bp-drive-more"
      ariaLabel={`Drive a size with ${name}`}
      placeholder="+ drive sizes of the selection…"
      options={options}
      chosen={chosen.filter((k) => options.some((o) => o.key === k))}
      onChange={setChosen}
      action={{
        label: `Drive with ${name}`,
        run: (keys) => {
          run(keys)
          setChosen([])
        },
      }}
    />
  )
}

/** A parameter name made from `base` that is a valid identifier and not taken, with _2, _3, ... added when needed. */
function freeName(defn, base) {
  const clean = base.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, '') || 'param'
  const taken = new Set(defn.params.map((p) => p.name))
  if (!taken.has(clean)) return clean
  let i = 2
  while (taken.has(`${clean}_${i}`)) i += 1
  return `${clean}_${i}`
}

// What stays when a size changes, chosen while a parameter is made for it

/**
 * The axes of the sizes (a group counts as its members) when every one is a distance along x or y, so which end stays
 * can be chosen. Null otherwise.
 */
function keepAxes(dims) {
  const flat = dims.flatMap((d) => d.members ?? [d])
  if (!flat.length || !flat.every((d) => d.axis)) return null
  return new Set(flat.map((d) => d.axis))
}

/** The choice of what stays when a size changes: as usual, the low end (left / bottom), the middle or the high end. */
function KeepChoice({ axes, value, onChange, label }) {
  const [low, mid, high] = growWords(axes)
  return (
    <select className="sim-input bp-keep" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}
      title="Which way the size grows when its parameter gets bigger (it can be changed later too); 'either way' leaves it to the builder: the end that is free to move">
      <option value="auto">grows either way</option>
      <option value="low">{low}</option>
      <option value="mid">{mid}</option>
      <option value="high">{high}</option>
    </select>
  )
}

/**
 * Keeps the middle of centered sizes at the origin.
 *
 * Of the sizes `ids` (distance dimensions), those whose two ends sit on either side of the origin at the same distance
 * from it keep their middle there. A component is placed by its origin, so a centered cross stays centered when its arm
 * length changes. Sizes that cannot keep their middle (an end placed by something else) are left as they are.
 *
 * @param {object} defn the sketch definition
 * @param {string[]} ids distance constraint ids
 * @returns {object} the new definition
 */
export function keepMiddlesAtOrigin(defn, ids) {
  let cur = defn
  const at = evaluate(cur).points
  for (const id of ids) {
    const c = cur.constraints.find((k) => k.id === id)
    if (!c || c.type !== 'distance' || ops.distanceKeep(c) === 'mid') continue
    const i = c.axis === 'x' ? 0 : 1
    const a = at[c.a]?.[i]
    const b = at[c.b]?.[i]
    if (a === undefined || b === undefined || Math.abs(a + b) > 1e-9 || Math.abs(a - b) < 1e-9) continue
    const r = ops.setDistanceKeep(cur, { points: at }, id, 'mid')
    if (!r.error) cur = r.defn
  }
  return cur
}

/**
 * Sets what stays on the sizes that tying a parameter made or changed.
 *
 * Applies `keep` ('low', 'mid' or 'high'; 'auto' leaves them as they are) to every distance dimension in `after` that
 * is new or has another value than in `before`. A size whose end something else places (a gap placing an island's
 * side) cannot grow both ways or from that end. It grows the way it can and is named in `notes`, rather than the whole
 * parameter being refused.
 *
 * @returns {{defn: object, notes: string[]}}
 */
function keepNew(before, after, keep) {
  const was = new Map(before.constraints.map((c) => [c.id, String(c.value)]))
  const ids = after.constraints.filter((c) => c.type === 'distance' && was.get(c.id) !== String(c.value)).map((c) => c.id)
  if (keep === 'auto') return { defn: keepMiddlesAtOrigin(after, ids), notes: [] }
  const notes = []
  let cur = after
  // Use the ends as they were before, so the end or middle that stays is where it was. A group's parameter takes the
  // first size's value, so the other sizes jump to it.
  const at = evaluate(before).points
  for (const id of ids) {
    const c = cur.constraints.find((k) => k.id === id)
    const i = c.axis === 'x' ? 0 : 1
    const [low, high] = (at[c.a]?.[i] ?? 0) <= (at[c.b]?.[i] ?? 0) ? [c.a, c.b] : [c.b, c.a]
    let kept = high
    if (keep === 'mid') kept = 'mid'
    else if (keep === 'low') kept = low
    const r = ops.setDistanceKeep(cur, { points: at }, id, kept)
    if (r.error) {
      const shape = ops.findPoint(cur, c.a)?.shape
      notes.push(`${shape ? `${shape.name} ` : ''}${c.axis === 'x' ? 'width' : 'height'}`)
      continue
    }
    cur = r.defn
  }
  return { defn: cur, notes }
}

/** Commits a parameter just tied (keepNew's result), saying which sizes could not grow the way chosen. */
function commitKept(kept, commit, notify) {
  commit(kept.defn)
  const n = [...new Set(kept.notes ?? [])]
  if (n.length) notify(`${n.join(', ')} ${n.length === 1 ? 'grows' : 'grow'} the way ${n.length === 1 ? 'it' : 'they'} can: one end is placed by something else (a gap or another size). Change it under the parameter if you like.`)
}

/** Makes a parameter from a size's current value and ties the size to it. { defn } | { error } */
function newParamFor(defn, dim, name) {
  const added = ops.addParam(defn, name, ops.round(Math.abs(dim.value ?? 0), 4))
  if (added.error) return added
  return dim.apply(added.defn, name)
}

const paramNames = (defn) => defn.params.map((p) => p.name)

/** Asks for a name, then makes a parameter from the size `dim` and ties the size to it. */
function askNewParam(defn, dim, commit, notify, keep = 'auto') {
  askText({ title: 'New parameter', label: `Name of the parameter for ${dim.label}`, initial: freeName(defn, dim.suggest),
    validate: (v) => identifierError(v, paramNames(defn)), okLabel: 'Make parameter' }, (name) => {
    if (!name) return
    const r = newParamFor(defn, dim, name)
    if (r.error) notify(r.error)
    else commitKept(keepNew(defn, r.defn, keep), commit, notify)
  })
}

/** "Name it": turns a dimension's plain number into a named parameter. */
function nameDimension(defn, c, commit, notify) {
  askText({ title: 'Name this dimension', label: 'Name for the parameter', initial: `dim_${c.id}`,
    validate: (v) => identifierError(v, paramNames(defn)), okLabel: 'Make parameter' }, (name) => {
    if (!name) return
    const r = ops.promoteDimension(defn, c.id, name)
    if (r.error) notify(r.error)
    else commit(r.defn)
  })
}

/**
 * Gives every member of a group of sizes a parameter of its own, made from its value (fillet of p1 becomes
 * shape1_p1_fillet, and so on). A member that already has a parameter no other member shares keeps it.
 *
 * @returns {{defn: object} | {error: string}}
 */
function paramEach(defn, dim) {
  const bound = dim.members.map((m) => boundParam(defn, m.text))
  let cur = defn
  for (const [i, m] of dim.members.entries()) {
    if (bound[i] && bound.filter((b) => b === bound[i]).length === 1) continue
    const r = newParamFor(cur, m, freeName(cur, m.suggest))
    if (r.error) return r
    cur = r.defn
  }
  return { defn: cur }
}

/**
 * One size of the selection: its value and the parameter that drives it, if any. A parameter can be picked for it, or
 * made from its value.
 */
function SizeRow({ defn, ev, dim, commit, notify }) {
  const bound = boundParam(defn, dim.text)
  const formula = !bound && !dim.mixed && !ops.isNumberText(dim.text)
  // For a side along x or y that is not driven yet, which end stays when its parameter changes is chosen before the
  // parameter is picked or made.
  const axes = bound ? null : keepAxes([dim])
  const [keep, setKeep] = useState('auto')
  const tied = (r) => {
    if (r.error) return notify(r.error)
    return commitKept(keepNew(defn, r.defn, axes ? keep : 'auto'), commit, notify)
  }
  const choose = (v) => {
    if (v === NEW_PARAM) return askNewParam(defn, dim, commit, notify, axes ? keep : 'auto')
    if (v === EACH) return tied(paramEach(defn, dim))
    if (v === '') {
      if (!bound) return undefined
      // Let go of the parameter and keep the size as a plain number.
      const r = dim.apply(defn, String(ops.round(dim.value ?? 0, 4)))
      if (r.error) return notify(r.error)
      return commit(r.defn)
    }
    return tied(dim.apply(defn, v))
  }
  return (
    <div className="bp-size">
      <span className="bp-size-label">{dim.label}</span>
      <span className="muted bp-size-value">{shown(dim.value)}</span>
      <select className="sim-input" aria-label={`Parameter for ${dim.label}`} value={bound ?? ''} onChange={(e) => choose(e.target.value)}>
        <option value="">{dim.mixed ? 'different for each' : formula ? `formula: ${dim.text}` : 'no parameter'}</option>
        {defn.params.map((p) => (
          <option key={p.name} value={p.name}>
            {p.name} ({shown(ev.params[p.name])})
          </option>
        ))}
        <option value={NEW_PARAM}>{dim.members ? 'New parameter for all…' : 'New parameter…'}</option>
        {dim.members && <option value={EACH}>One parameter each ({dim.members.length})</option>}
      </select>
      {axes && <KeepChoice axes={axes} value={keep} onChange={setKeep} label={`What stays when ${dim.label} changes`} />}
    </div>
  )
}

/** The sizes of the selection, each with the parameter that drives it. */
function SizesOfSelection({ defn, ev, selection, commit, notify }) {
  const dims = selectionDims(defn, ev, selection)
  if (!dims.length) return null
  return (
    <div className="bp-sizes" role="group" aria-label="Sizes">
      <h4>Sizes</h4>
      <p className="muted">Drive a size with a parameter, or make a new parameter from it. Click a side or a corner on the canvas for its own sizes; shift-click more sides to give them one length.</p>
      {dims.map((dim) => (
        <SizeRow key={dim.key} defn={defn} ev={ev} dim={dim} commit={commit} notify={notify} />
      ))}
    </div>
  )
}

/** The distance of a measurement: the one it makes, or for two corners the way they are farther apart (across or up). */
function mainDistance(ds) {
  if (ds.length === 1) return ds[0]
  if (Math.abs(ds[0].value ?? 0) >= Math.abs(ds[1].value ?? 0)) return ds[0]
  return ds[1]
}

/**
 * The Measure tool's measurements between parts of the drawing, as sizes a parameter can drive.
 *
 * The last measurement offers its distances (the gap between two sides, a corner to a side, two corners across, up and
 * straight) or says why it has none. After more than one measurement, all of them together are offered too, such as the
 * gap all around a stub.
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 * @param {object} props.ev the evaluation
 * @param {Array<{fa: object | null, fb: object | null}>} props.measured the measurements, the last one last
 * @param {(defn: object) => void} props.commit
 * @param {(message: string) => void} props.notify
 * @param {() => void} props.onClose
 */
export function MeasuredSizes({ defn, ev, measured, commit, notify, onClose }) {
  const last = measured[measured.length - 1]
  const { dims, reason } = measureDims(defn, ev, last.fa, last.fb)
  const each = measured
    .map((m) => measureDims(defn, ev, m.fa, m.fb).dims)
    .filter((ds) => ds.length)
    .map(mainDistance)
  const unique = each.filter((x, i) => each.findIndex((y) => y.key === x.key) === i)
  const all = unique.length >= 2 ? groupDim(`measure:all:${unique.map((x) => x.key).join('|')}`, `All ${unique.length} measured distances`, unique, unique[0].suggest) : null
  return (
    <div className="bp-sizes builder-measured" role="group" aria-label="Measured distance">
      <div className="bp-head">
        <h4>Measured distance</h4>
        <button type="button" className="icon-btn" aria-label="Close the measured distance" onClick={onClose}>
          <X size={13} />
        </button>
      </div>
      {all && (
        <>
          <p className="muted">One parameter for every distance measured (keep measuring to add more; Clear measurements to start again):</p>
          <SizeRow defn={defn} ev={ev} dim={all} commit={commit} notify={notify} />
          <h5 className="bp-subhead">The last one</h5>
        </>
      )}
      {reason ? (
        <p className="muted">{reason}</p>
      ) : (
        <>
          <p className="muted">Pick a parameter for it, or make a new one from it. Measure the other sides for a gap of their own, or the same.</p>
          {dims.map((dim) => (
            <SizeRow key={dim.key} defn={defn} ev={ev} dim={dim} commit={commit} notify={notify} />
          ))}
        </>
      )}
    </div>
  )
}

// Shape

/** The fields of a tangent connection between two circles: straight lines, circular arcs or a spline, all tangent to both. */
function BridgeFields({ defn, shape, set, draft }) {
  const name = (id) => defn.shapes.find((s) => s.id === id)?.name ?? id
  const field = (key, label, aria) => (
    <label className="bp-row" key={key}>
      <span>{label}</span>
      <DraftField ariaLabel={aria} value={shape[key]} onDraft={(t) => draft(ops.setShape(defn, shape.id, { [key]: t }))} onCommit={(t) => set({ [key]: t })} />
    </label>
  )
  return (
    <>
      <p className="muted">
        Joins {name(shape.a)} and {name(shape.b)} with curves that touch both circles tangentially. Drag the filled dots on the
        circles to choose where it leaves them: that sets the arc radius (a straight connection becomes arcs) or the spline angle.
      </p>
      <label className="bp-row">
        <span>Style</span>
        <select className="sim-input" aria-label="Connection style" value={shape.style ?? 'straight'} onChange={(e) => set({ style: e.target.value })}>
          <option value="straight">Straight lines</option>
          <option value="arc">Circular arcs</option>
          <option value="spline">Spline</option>
        </select>
      </label>
      {shape.style === 'arc' && (
        <>
          <label className="bp-row">
            <span>Curve</span>
            <select className="sim-input" aria-label="Arc curve" value={shape.curve ?? 'concave'} onChange={(e) => set({ curve: e.target.value })}>
              <option value="concave">Concave (a neck between the circles)</option>
              <option value="convex">Convex (bulging outwards)</option>
            </select>
          </label>
          {field('radius', 'Arc radius', 'Arc radius')}
        </>
      )}
      {shape.style === 'spline' && (
        <>
          {field('angle', `Angle at ${name(shape.a)}`, 'Spline angle at the first circle')}
          {field('angle_b', `Angle at ${name(shape.b)}`, 'Spline angle at the second circle')}
          {field('tension', 'Tension', 'Spline tension')}
          <p className="muted">The angle is measured from the line between the centers: 90° leaves each circle straight across.</p>
        </>
      )}
    </>
  )
}

// Attachments

/**
 * The options that choose sides, one per attachment (which arms of a cross have the claw).
 *
 * They are listed with the parameters because they are options of the component too. The Design tab shows them as
 * check boxes. A ticked side is on by default.
 */
function SideOptions({ defn, commit, notify, onEdit }) {
  const attaches = defn.shapes.filter((s) => s.kind === 'attach')
  if (!attaches.length) return null
  return (
    <div className="bp-sizes" role="group" aria-label="Options that choose sides">
      <h4>Options that choose sides</h4>
      <p className="muted">
        A part the component can have on several sides (an attachment) makes an option of the component: which sides have it. The Design tab shows it as check boxes; ticked here
        is the default. Add or remove sides, or change where each is, in the attachment.
      </p>
      {attaches.map((a) => (
        <div key={a.id} className="bp-side-option">
          <div>
            <code>{a.option}</code>{' '}
            <span className="muted">
              ({a.of.map((sid) => defn.shapes.find((s) => s.id === sid)?.name ?? sid).join(', ')})
            </span>{' '}
            <button type="button" className="link-button" onClick={() => onEdit(a.id)}>
              edit {a.name}
            </button>
          </div>
          <div className="bp-attach-pins">
            {a.sites.map((site, i) => (
              <label key={site.name}>
                <input
                  type="checkbox"
                  aria-label={`${a.option}: ${site.name} on by default`}
                  checked={Boolean(site.on) && !site.blocked}
                  disabled={Boolean(site.blocked)}
                  onChange={(e) => {
                    const r = ops.setSite(defn, a.id, i, { on: e.target.checked })
                    if (r.error) notify?.(r.error)
                    else commit(r.defn)
                  }}
                />{' '}
                {site.blocked ? <s>{site.name}</s> : site.name}
                {i > 0 && (
                  <button
                    type="button"
                    className="link-button"
                    aria-label={`${a.option}: ${site.name} ${site.blocked ? 'possible' : 'not possible'}`}
                    title={site.blocked ? 'Allow this side again' : 'Mark this side not possible (something else is there): the Design tab shows it grayed out, and it has no options'}
                    onClick={() => {
                      const r = ops.setSite(defn, a.id, i, site.blocked ? { blocked: false } : { blocked: true, on: false })
                      if (r.error) notify?.(r.error)
                      else commit(r.defn)
                    }}
                  >
                    {site.blocked ? 'allow' : '✕'}
                  </button>
                )}
              </label>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

/** "Make attachment": turns the selected shapes into a part the component can have on any of several sides. */
function makeAttachment(defn, ev, ids, commit, notify, setSelection) {
  askText({ title: 'Make attachment', label: 'Name of the attachment (its option is <name>_sides: the sides that have it)',
    initial: 'claw', okLabel: 'Make attachment',
    validate: (v) => (/^[0-9_]/.test(v.trim()) ? 'Start with a letter' : identifierError(v, defn.shapes.map((s) => s.name))) }, (name) => {
    if (name === null) return undefined
    const clean = name.trim()
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(clean)) return notify('A name uses letters, digits and underscores, starting with a letter')
    if (defn.shapes.some((s) => s.name === clean)) return notify(`There is already a shape named ${clean}`)
    const r = ops.addAttach(defn, [...ids], ev, clean)
    if (r.error) return notify(r.error)
    commit(r.defn)
    setSelection(pickShape(r.shapeId))
    return undefined
  })
}

const SITE_COLUMNS = [
  ['angle', 'Turn (°)'],
  ['cx', 'About x'],
  ['cy', 'About y'],
  ['dx', 'Move x'],
  ['dy', 'Move y'],
]

/** The fields of an attachment: what it is made of, the pins that go with it, its sides and the option that chooses them. */
function AttachFields({ defn, ev, shape, draft, commit, notify, setSelection }) {
  const entry = ev.shapes.find((s) => s.id === shape.id)
  const defaults = shape.sites.filter((x) => x.on).map((x) => x.name).join(',')
  const others = new Set(defn.shapes.filter((s) => s.kind === 'attach' && s.id !== shape.id).flatMap((s) => s.pins))
  const apply = (r) => (r.error ? notify(r.error) : commit(r.defn))
  const pinNames = (site) => (shape.pins.length ? attachPinNames({ pins: shape.pins, sites: [site] }).join(', ') : '-')
  const own = shape.own ?? []
  // Its own parameters, which only its drawing uses, can be made separate per side. Those the rest of the drawing uses
  // too (the cross's length, which places the claw) sit behind a toggle, since they are made separate per side only on
  // purpose.
  const { inside, alone } = ops.attachParams(defn, shape.id)
  const shared = inside.filter((q) => !alone.includes(q))
  const [showShared, setShowShared] = useState(false)
  const ownList = [...new Set([...alone, ...own, ...(showShared ? shared : [])])]
  // What a pin of the drawing is called in the component: one per side, named after the side.
  const finalNames = (pn) => {
    const pins = shape.pins.includes(pn) ? shape.pins : [...shape.pins, pn]
    return shape.sites.map((site) => attachPinNames({ pins, sites: [site] })[pins.indexOf(pn)])
  }
  return (
    <div className="bp-attach" role="group" aria-label="Attachment">
      <p className="muted">
        Drawn once, on the first side. Every placed copy of the component has it on the sides its option names; the other sides are its drawing turned (and
        flipped, and moved) as they say. Its pins are copied to each side and named after it. Ticked sides are the default.
      </p>
      <label className="bp-row">
        <span>Option</span>
        <DraftField ariaLabel="Attachment option" value={shape.option} onCommit={(t) => apply(ops.setAttachOption(defn, shape.id, t.trim()))} />
      </label>
      <p className="muted bp-attach-default">
        By default <code>{shape.option} = &apos;{defaults}&apos;</code> - a comma-separated list of sides, &apos;all&apos;, or &apos;&apos; for none.
      </p>
      <div className="bp-row">
        <span>Made of</span>
        <span>
          {shape.of.map((sid, i) => (
            <span key={sid}>
              {i > 0 && ', '}
              <button type="button" className="link-button" onClick={() => setSelection(pickShape(sid))}>
                {defn.shapes.find((s) => s.id === sid)?.name ?? sid}
              </button>
            </span>
          ))}
        </span>
      </div>
      <div className="bp-row">
        <span>Pins</span>
        <span className="bp-attach-pins">
          {defn.pins.filter((p) => !others.has(p.name)).map((p) => (
            <label key={p.name}>
              <input type="checkbox" aria-label={`Pin ${p.name} goes with the attachment`} checked={shape.pins.includes(p.name)}
                onChange={(e) => commit(ops.setAttachPin(defn, shape.id, p.name, e.target.checked))} />{' '}
              {shape.pins.includes(p.name) ? (
                <span title={`Pin ${p.name} of the drawing: in the component, one on each side, named after it`}>
                  {finalNames(p.name).join(', ')}
                </span>
              ) : (
                <span title={`Tick to copy pin ${p.name} to each side: ${finalNames(p.name).join(', ')}`}>{p.name}</span>
              )}
            </label>
          ))}
          {defn.pins.length === 0 && <span className="muted">no pins - add one on the drawing for the copies to have one each</span>}
        </span>
      </div>
      {inside.length > 0 && (
        <div className="bp-row bp-attach-own" role="group" aria-label="Separate on each side">
          <span title="Each side has its own value of these: changing one side leaves the others as they are. The first side uses the parameter itself.">Separate on each side</span>
          <span className="bp-attach-pins">
            {ownList.map((q) => (
              <label key={q} className={shared.includes(q) ? 'bp-shared-param' : undefined}>
                <input
                  type="checkbox"
                  aria-label={`${q} separate on each side`}
                  checked={own.includes(q)}
                  onChange={(e) => apply(ops.setAttachOwn(defn, shape.id, q, e.target.checked, ev.params[q]))}
                />{' '}
                {q}
              </label>
            ))}
            {ownList.length === 0 && <span className="muted">none of its own - its formulas only use parameters the rest of the drawing uses too</span>}
            <span className="muted bp-own-hint">
              A ticked parameter becomes one option per side, named with the side added at the end: <code>&lt;parameter&gt;_&lt;side&gt;</code>
              {shape.sites.length ? <> - e.g. <code>{(ownList[0] ?? 'size')}_{shape.sites[0].name}</code></> : null}.
            </span>
            {shared.length > 0 && (
              <button type="button" className="link-button bp-shared-toggle" onClick={() => setShowShared(!showShared)}
                title="Parameters the attachment uses that the rest of the drawing uses too (where the claw sits on the cross, say): separate per side only on purpose">
                {showShared ? 'hide the shared ones' : `+ ${shared.length} shared with the rest`}
              </button>
            )}
          </span>
        </div>
      )}
      <table className="bp-table bp-sites">
        <thead>
          <tr>
            <th title="On by default">On</th>
            <th>Side</th>
            {SITE_COLUMNS.map(([f, label]) => (
              <th key={f}>{label}</th>
            ))}
            <th>Flip</th>
            {own.map((q) => (
              <th key={q} title={`The value of ${q} on each side (the first side: the parameter itself)`}>{q}</th>
            ))}
            <th>Pins</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {shape.sites.map((site, i) => (
            <tr key={`${i}-${site.name}`} className={site.on ? 'on' : ''}>
              <td>
                <input type="checkbox" aria-label={`${site.name} on by default`} checked={Boolean(site.on)} onChange={(e) => apply(ops.setSite(defn, shape.id, i, { on: e.target.checked }))} />
              </td>
              <td>
                <DraftField ariaLabel={`Side ${i + 1} name`} value={site.name} width="5rem" onCommit={(t) => apply(ops.setSite(defn, shape.id, i, { name: t.trim() }))} />
              </td>
              {i === 0 ? (
                <td colSpan={SITE_COLUMNS.length + 1} className="muted">
                  as drawn
                </td>
              ) : (
                <>
                  {SITE_COLUMNS.map(([f, label]) => (
                    <td key={f}>
                      <DraftField ariaLabel={`${site.name} ${label}`} value={site[f] ?? '0'} width="3.6rem"
                        onDraft={(t) => { const r = ops.setSite(defn, shape.id, i, { [f]: t }); if (!r.error) draft(r.defn) }}
                        onCommit={(t) => apply(ops.setSite(defn, shape.id, i, { [f]: t }))} />
                    </td>
                  ))}
                  <td>
                    <select className="sim-input" aria-label={`${site.name} flip`} value={site.mirror ?? 'none'} onChange={(e) => apply(ops.setSite(defn, shape.id, i, { mirror: e.target.value }))}
                      title="Flip across the horizontal (x) or vertical (y) line through the turn's center, before the turn">
                      <option value="none">-</option>
                      <option value="x">across x</option>
                      <option value="y">across y</option>
                    </select>
                  </td>
                </>
              )}
              {own.map((q) => (
                <td key={q}>
                  {i === 0 ? (
                    <span className="muted" title={`The first side uses the parameter ${q} itself`}>{shown(ev.params[q])}</span>
                  ) : (
                    <DraftField ariaLabel={`${q} on ${site.name}`} value={site.values?.[q] ?? ''} width="3.6rem"
                      onDraft={(t) => { const r = ops.setSiteValue(defn, shape.id, i, q, t); if (!r.error) draft(r.defn) }}
                      onCommit={(t) => apply(ops.setSiteValue(defn, shape.id, i, q, t))} />
                  )}
                </td>
              ))}
              <td className="muted">{pinNames(site)}</td>
              <td>
                {i > 0 && (
                  <button type="button" className="btn-icon" aria-label={`Remove side ${site.name}`} onClick={() => commit(ops.removeSite(defn, shape.id, i))}>
                    <X size={13} aria-hidden="true" />
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {entry === undefined && <p className="lp-error">A side has a formula with a problem (see the list above).</p>}
      <div className="bp-corner">
        <button type="button" className="btn btn-small" onClick={() => commit(ops.addSite(defn, shape.id))} title="One more side: a further quarter turn - change its turn, center, flip and move as needed">
          <Plus size={13} aria-hidden="true" /> Side
        </button>
        <button type="button" className="btn btn-small" onClick={() => commit(ops.addQuarterTurns(defn, shape.id))} title="The drawing turned 90, 180 and 270 degrees about the origin: the four arms of a cross">
          The other quarter turns
        </button>
      </div>
    </div>
  )
}

// Booleans

/** The boolean operations as the Shape tab names them. */
export const OP_LABELS = { union: 'Unite (A and B)', subtract: 'Cut B out of A', intersect: 'Overlap of A and B', xor: 'Either, not both' }

/**
 * The area of a shape's bounding box (for a boolean, the largest of what it combines). The biggest shape becomes the A
 * that a cut keeps.
 */
function boxArea(defn, ev, sid) {
  const s = defn.shapes.find((x) => x.id === sid)
  if (s?.kind === 'boolean') return [...s.a, ...s.b].reduce((t, o) => Math.max(t, boxArea(defn, ev, o)), 0)
  const e = ev.shapes.find((x) => x.id === sid)
  const pts = e?.polygon ?? e?.outline ?? ev.shapes.find((x) => x.id === e?.of)?.polygon ?? []
  if (!pts.length) return 0
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys))
}

/** Combines several picked shapes. A is one of them (the biggest to start with) and B the others. */
function Combine({ defn, ev, selection, commit, notify, setSelection }) {
  const picked = [...selection.shapes].filter((sid) => defn.shapes.some((s) => s.id === sid))
  const tops = [...new Set(picked.map((sid) => ops.combinedAs(defn, sid)))]
  const biggest = [...tops].sort((p, q) => boxArea(defn, ev, q) - boxArea(defn, ev, p))[0]
  const [chosen, setChosen] = useState(null)
  if (tops.length < 2 || tops.some((sid) => defn.shapes.find((s) => s.id === sid)?.kind === 'attach')) return null
  const a = tops.includes(chosen) ? chosen : biggest
  const others = tops.filter((x) => x !== a)
  const nameOf = (sid) => defn.shapes.find((s) => s.id === sid)?.name ?? sid
  const make = (aIds, bIds, op) => {
    const r = ops.addBoolean(defn, aIds, bIds, op)
    if (r.error) return notify(r.error)
    commit(r.defn)
    return setSelection(pickShape(r.shapeId))
  }
  // Uniting metal shapes with gaps of the same chip gives the metal with the gaps cut out of it, not one solid polygon
  // over both. A gap inside a pad makes it a hollow strip.
  const layerOf = (sid) => defn.shapes.find((s) => s.id === sid)?.layer
  const metal = tops.filter((sid) => layerOf(sid) === 'metal' || layerOf(sid) === 'facing_metal')
  const face = metal.length ? faceOf(layerOf(metal[0])) : null
  const gaps = tops.filter((sid) => (layerOf(sid) === 'gap' || layerOf(sid) === 'facing_gap') && faceOf(layerOf(sid)) === face)
  const cutsGaps = metal.length > 0 && gaps.length > 0 && metal.every((sid) => faceOf(layerOf(sid)) === face)
  // Unite gives one polygon when they are polygons that touch, and otherwise keeps the shapes, united as a boolean.
  // Metal and gaps give the metal (first made one polygon, when it is several that touch) with the gaps cut out.
  const unite = () => {
    if (cutsGaps) {
      let d = defn
      let keep = metal
      if (metal.length > 1) {
        const m = ops.mergePolygons(defn, ev, metal)
        if (!m.error) {
          d = m.defn
          keep = [m.shapeId]
        }
      }
      const r = ops.addBoolean(d, keep, gaps, 'subtract')
      if (r.error) return notify(r.error)
      commit(r.defn)
      notify(`The ${gaps.length > 1 ? 'gaps are' : 'gap is'} cut out of the metal: a gap united with metal is a hole in it`)
      return setSelection(pickShape(r.shapeId))
    }
    const ids = [a, ...others]
    const r = ops.mergePolygons(defn, ev, ids)
    if (!r.error) {
      commit(r.defn)
      return setSelection(pickShape(r.shapeId))
    }
    notify(`Kept as separate shapes, united: ${r.error}`)
    return make(ids, [], 'union')
  }
  return (
    <div className="bp-sizes" role="group" aria-label="Combine">
      <h4>Combine</h4>
      <label className="bp-row">
        <span>A</span>
        <select className="sim-input" aria-label="Shape A" value={a} onChange={(e) => setChosen(e.target.value)}>
          {tops.map((sid) => (
            <option key={sid} value={sid}>
              {nameOf(sid)}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">B: {others.map(nameOf).join(', ')}</p>
      <div className="bp-corner">
        <button type="button" className="btn btn-small" onClick={unite}
          title={cutsGaps ? 'The metal with the gaps cut out of it: a gap inside the metal becomes a hole (a hollow strip)' : 'One shape: their outline together (polygons become one polygon; anything else is kept and united)'}>
          Unite
        </button>
        <button type="button" className="btn btn-small" onClick={() => make([a], others, 'subtract')} title={`${nameOf(a)} with the others cut out of it`}>
          A − B
        </button>
        <button type="button" className="btn btn-small" onClick={() => make(others, [a], 'subtract')} title={`The others with ${nameOf(a)} cut out of them`}>
          B − A
        </button>
        <button type="button" className="btn btn-small" onClick={() => make([a], others, 'intersect')} title="Only where A and B overlap">
          Overlap
        </button>
        <button type="button" className="btn btn-small" onClick={() => make([a], others, 'xor')} title="Where A or B is, but not both">
          Either, not both
        </button>
      </div>
      <p className="muted">
        Unite makes polygons one polygon; metal with a gap inside it becomes metal with that gap cut out (a hollow strip). For a cut, overlap or either-not-both, the shapes stay, editable (drawn as outlines); only the result is drawn
        and goes into the component, on A&apos;s layer - metal, or the gap cut out of the ground.
      </p>
    </div>
  )
}

/**
 * Rounds the combined shape at selected corners of shapes combined in a boolean.
 *
 * A junction where two shapes meet is filled in, and a corner pointing out is rounded off. A shape's own fillet cannot
 * do this, because it rounds the shape before it is combined.
 */
function ResultCorners({ defn, selection, commit, notify }) {
  const [size, setSize] = useState('10')
  const under = [...selection.points].filter((pid) => {
    const f = ops.findPoint(defn, pid)
    return f && ops.combinedAs(defn, f.shape.id) !== f.shape.id
  })
  if (!under.length) return null
  const names = [...new Set(under.map((pid) => defn.shapes.find((s) => s.id === ops.combinedAs(defn, ops.findPoint(defn, pid).shape.id))?.name))]
  const round = () => {
    const r = ops.roundBooleanCorners(defn, under, size.trim() || '0')
    if (r.error) return notify(r.error)
    return commit(r.defn)
  }
  return (
    <div className="bp-sizes" role="group" aria-label="Corners of the combined shape">
      <h4>Corners of {names.join(', ')}</h4>
      <p className="muted">
        Rounds the combined shape at {under.join(', ')}: where shapes meet, the inside corner is filled in; a corner pointing out is rounded off. (Fillet
        selected rounds the shape&apos;s own corner before it is combined.)
      </p>
      <div className="bp-corner">
        <DraftField ariaLabel="Combined corner radius" value={size} onCommit={setSize} onDraft={setSize} width="5rem" />
        <button type="button" className="btn btn-small btn-primary" onClick={round}>
          Round {names.join(', ')} here
        </button>
      </div>
    </div>
  )
}

/** Fillets or chamfers the corners of several shapes selected together. */
function SelectedCorners({ defn, selection, commit }) {
  const [size, setSize] = useState('10')
  const pids = [...selection.points].filter((pid) => ops.findPoint(defn, pid))
  if (!pids.length) return null
  const rounded = pids.filter((pid) => ops.isRounded(ops.findPoint(defn, pid).point))
  const corner = (kind) => {
    let out = defn
    for (const pid of pids) out = ops.setCorner(out, pid, kind, size)
    commit(out)
  }
  return (
    <div className="bp-sizes" role="group" aria-label="Selected corners">
      <h4>Corners {pids.join(', ')}</h4>
      <div className="bp-corner">
        <DraftField ariaLabel="Corner size" value={size} onCommit={setSize} onDraft={setSize} width="5rem" />
        <button type="button" className="btn btn-small" onClick={() => corner('fillet')}>
          Fillet selected
        </button>
        <button type="button" className="btn btn-small" onClick={() => corner('chamfer')}>
          Chamfer selected
        </button>
        <button type="button" className="btn btn-small" onClick={() => commit(ops.clearCorners(defn, rounded))} disabled={!rounded.length}>
          Remove fillet / chamfer{rounded.length ? ` (${rounded.length})` : ''}
        </button>
      </div>
    </div>
  )
}

/** The fields of a boolean: its operation, and which shapes are A and which are B. */
function BooleanFields({ defn, ev, shape, commit, notify, setSelection }) {
  const apply = (r) => (r.error ? notify(r.error) : commit(r.defn))
  const nameOf = (sid) => defn.shapes.find((s) => s.id === sid)?.name ?? sid
  const first = defn.shapes.find((s) => s.id === shape.a[0])
  return (
    <div className="bp-attach" role="group" aria-label="Boolean">
      <label className="bp-row">
        <span>Operation</span>
        <select className="sim-input" aria-label="Boolean operation" value={shape.op} onChange={(e) => apply(ops.setBooleanOp(defn, shape.id, e.target.value))}>
          {Object.entries(OP_LABELS).map(([op, label]) => (
            <option key={op} value={op}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <table className="bp-table bp-sites">
        <thead>
          <tr>
            <th>Shape</th>
            <th>Side</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {[...shape.a, ...shape.b].map((sid) => (
            <tr key={sid}>
              <td>
                <button type="button" className="link-button" onClick={() => setSelection(pickShape(sid))}>
                  {nameOf(sid)}
                </button>
              </td>
              <td>
                <select className="sim-input" aria-label={`${nameOf(sid)} side`} value={shape.a.includes(sid) ? 'a' : 'b'}
                  onChange={(e) => apply(ops.setOperandSide(defn, shape.id, sid, e.target.value))}>
                  <option value="a">A</option>
                  <option value="b">B</option>
                </select>
              </td>
              <td>
                <button type="button" className="btn-icon" aria-label={`Take ${nameOf(sid)} out`} title="Take it out: drawn on its own again"
                  onClick={() => apply(ops.releaseOperand(defn, shape.id, sid))}>
                  <X size={13} aria-hidden="true" />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {(shape.rounds ?? []).length > 0 && (
        <table className="bp-table bp-sites" aria-label="Rounded corners">
          <thead>
            <tr>
              <th>Rounded at</th>
              <th>Radius</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shape.rounds.map((r) => (
              <tr key={r.at}>
                <td>{r.at}</td>
                <td>
                  <DraftField ariaLabel={`Radius at ${r.at}`} value={r.r} width="5rem" onCommit={(t) => commit(ops.setBooleanRound(defn, shape.id, r.at, t.trim() || '0'))} />
                </td>
                <td>
                  <button type="button" className="btn-icon" aria-label={`Sharp at ${r.at}`} title="No rounding here" onClick={() => commit(ops.setBooleanRound(defn, shape.id, r.at, null))}>
                    <X size={13} aria-hidden="true" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="bp-corner">
        {shape.op === 'union' && (
          <button
            type="button"
            className="btn btn-small btn-primary"
            title="One polygon with their outline instead of the shapes kept apart (its rounded corners become fillets)"
            onClick={() => {
              const r = ops.mergeBoolean(defn, ev, shape.id)
              if (r.error) return notify(r.error)
              commit(r.defn)
              return setSelection(pickShape(r.shapeId))
            }}
          >
            Make one shape
          </button>
        )}
        <button type="button" className="btn btn-small" onClick={() => apply(ops.swapBoolean(defn, shape.id))} title="A and B change places: A − B becomes B − A">
          Swap A and B
        </button>
      </div>
      <p className="muted">
        On the {layerLabel(first?.layer ?? shape.layer, isFlipChip(defn)).toLowerCase()} layer, as its first A shape ({first?.name}). Edit the shapes themselves to change it; Delete gives them back as
        they are. To add a shape, select it with this one and combine them. To round a corner of the result - the junction
        where two shapes meet - select the corner of one of its shapes there.
      </p>
    </div>
  )
}

/** Several shapes selected with Shift-click: what they are, and Connect when they are two circles. */
function MultiShape({ defn, ev, selection, setSelection, onConnect, onDuplicate, onRestack, commit, notify }) {
  const picked = defn.shapes.filter((s) => selection.shapes.has(s.id))
  const c = ops.connectable(defn, selection.shapes)
  return (
    <section aria-label="Selected shapes" className="bp-section">
      <div className="bp-head">
        <h3>{picked.length} shapes</h3>
        {onDuplicate && (
          <button type="button" className="btn btn-small" onClick={onDuplicate} title="Copies of these shapes beside them, with the constraints among them (Ctrl+D; Ctrl+C / Ctrl+V to copy and paste)">
            <CopyPlus size={13} aria-hidden="true" /> Duplicate
          </button>
        )}
        <RestackButtons onRestack={onRestack} />
        <CenterButton defn={defn} ev={ev} ids={selection.shapes} commit={commit} notify={notify} />
      </div>
      <ul className="bp-list">
        {picked.map((s) => (
          <li key={s.id}>
            <button type="button" className="link-button" onClick={() => setSelection(pickShape(s.id))}>
              {s.name}
            </button>{' '}
            <span className="muted">{s.kind}, {layerLabel(s.layer, isFlipChip(defn)).toLowerCase()}{s.gds ? `, GDS ${s.gds}` : ''}</span>
          </li>
        ))}
      </ul>
      {!picked.some((s) => s.kind === 'attach' || ops.attachmentOf(defn, s.id)) && (
        <button type="button" className="btn btn-small" onClick={() => makeAttachment(defn, ev, selection.shapes, commit, notify, setSelection)}
          title="These shapes as a part the component can have on any of several sides - the claw of a cross; which sides is an option of the component">
          Make attachment
        </button>
      )}
      <ResultCorners defn={defn} selection={selection} commit={commit} notify={notify} />
      <SelectedCorners defn={defn} selection={selection} commit={commit} />
      <Combine defn={defn} ev={ev} selection={selection} commit={commit} notify={notify} setSelection={setSelection} />
      {c.ok ? (
        <>
          <button type="button" className="btn btn-small btn-primary" onClick={onConnect}>
            Connect
          </button>
          <p className="muted">Joins the two circles with tangent straight lines; change it to circular arcs or a spline afterwards.</p>
        </>
      ) : c.existing ? (
        <p className="muted">
          {c.reason}:{' '}
          <button type="button" className="link-button" onClick={() => setSelection(pickShape(c.existing))}>
            edit it
          </button>
        </p>
      ) : picked.some((s) => s.kind === 'circle') ? (
        <p className="muted">{c.reason ?? 'Shift-click two circles to connect them.'}</p>
      ) : null}
      {pairGapDims(defn, ev, selection).length > 0 && (
        <div className="bp-sizes" role="group" aria-label="Gaps between them">
          <h4>Gaps between them</h4>
          <p className="muted">A parameter for each side, or one for every side. The smaller shape places the bigger one.</p>
          {pairGapDims(defn, ev, selection).map((dim) => (
            <SizeRow key={dim.key} defn={defn} ev={ev} dim={dim} commit={commit} notify={notify} />
          ))}
        </div>
      )}
      {multiSelectionDims(defn, ev, selection).length > 0 && (
        <div className="bp-sizes" role="group" aria-label="Sizes in common">
          <h4>Sizes in common</h4>
          <p className="muted">One parameter for all of them, or one each.</p>
          {multiSelectionDims(defn, ev, selection).map((dim) => (
            <SizeRow key={dim.key} defn={defn} ev={ev} dim={dim} commit={commit} notify={notify} />
          ))}
        </div>
      )}
    </section>
  )
}

/**
 * The Shape tab: the fields of the selected shape, or the actions on several selected shapes.
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 * @param {object} props.ev the evaluation
 * @param {object} props.selection the canvas selection
 * @param {(selection: object) => void} props.setSelection
 * @param {(defn: object) => void} props.draft previews a change
 * @param {(defn: object) => void} props.commit makes a change one undo step
 * @param {(message: string) => void} props.notify shows a notice
 * @param {() => void} [props.onConnect] joins two selected circles
 * @param {() => void} [props.onDuplicate] duplicates the selection
 * @param {(front: boolean) => void} [props.onRestack] brings the selection to the front or sends it to the back
 */
export function ShapePanel({ defn, ev, selection, setSelection, draft, commit, notify, onConnect, onDuplicate, onRestack }) {
  const sid = [...selection.shapes][0]
  const shape = defn.shapes.find((s) => s.id === sid)
  const [allSize, setAllSize] = useState('10')

  if (selection.shapes.size > 1) return <MultiShape defn={defn} ev={ev} selection={selection} setSelection={setSelection} onConnect={onConnect} onDuplicate={onDuplicate} onRestack={onRestack} commit={commit} notify={notify} />

  if (!shape) {
    return (
      <section aria-label="Shape" className="bp-section">
        {defn.shapes.length === 0 ? (
          <p className="muted">Nothing drawn yet. Use the tools on the left to draw a rectangle, polygon, circle or path.</p>
        ) : (
          <>
            <p className="muted">Click a shape on the canvas, or pick one:</p>
            <ul className="bp-list">
              {defn.shapes.map((s) => (
                <li key={s.id}>
                  <button type="button" className="link-button" onClick={() => setSelection(pickShape(s.id))}>
                    {s.name}
                  </button>{' '}
                  <span className="muted">{s.kind}, {layerLabel(s.layer, isFlipChip(defn)).toLowerCase()}{s.gds ? `, GDS ${s.gds}` : ''}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    )
  }

  const driven = (pid, axis) => defn.constraints.find((c) => ops.isDriven({ constraints: [c] }, pid, axis))
  const set = (patch) => commit(ops.setShape(defn, shape.id, patch))
  const selectedPoints = [...selection.points].filter((p) => shape.points?.some((q) => q.id === p))
  const roundedSelected = selectedPoints.filter((pid) => ops.isRounded(shape.points.find((q) => q.id === pid)))
  const corner = (kind, value) => {
    let out = defn
    for (const pid of selectedPoints) out = ops.setCorner(out, pid, kind, value)
    commit(out)
  }

  return (
    <section aria-label={`Shape ${shape.name}`} className="bp-section">
      <div className="bp-head">
        <h3>{shape.name}</h3>
        <span className="muted">{shape.kind}</span>
        {shape.kind !== 'attach' && !ops.attachmentOf(defn, shape.id) && !ops.booleanOf(defn, shape.id) && (
          <button type="button" className="btn btn-small" onClick={() => makeAttachment(defn, ev, [shape.id], commit, notify, setSelection)}
            title="This shape as a part the component can have on any of several sides - the claw of a cross; which sides is an option of the component">
            Make attachment
          </button>
        )}
        {shape.kind !== 'repeat' && shape.kind !== 'attach' && shape.kind !== 'boolean' && !ops.booleanOf(defn, shape.id) && (
          <button
            type="button"
            className="btn btn-small"
            title="Copies of this shape in a row, one step apart - their number and step can be parameters (the fingers of an interdigital capacitor)"
            onClick={() => {
              const r = ops.addRepeat(defn, shape.id, {}, ev)
              if (r.error) return notify(r.error)
              commit(r.defn)
              return setSelection(pickShape(r.shapeId))
            }}
          >
            <Repeat size={13} aria-hidden="true" /> Repeat
          </button>
        )}
        {onDuplicate && (
          <button type="button" className="btn btn-small" onClick={onDuplicate} title="A copy of this shape beside it, a shape of its own (Ctrl+D; Ctrl+C / Ctrl+V to copy and paste, also into another component)">
            <CopyPlus size={13} aria-hidden="true" /> Duplicate
          </button>
        )}
        <RestackButtons onRestack={onRestack} />
        <CenterButton defn={defn} ev={ev} ids={new Set([shape.id])} commit={commit} notify={notify} />
        <button
          type="button"
          className="btn btn-small btn-danger"
          onClick={() => {
            commit(ops.deleteShape(defn, ev, shape.id))
            setSelection(selectionOf())
          }}
        >
          <Trash2 size={13} aria-hidden="true" /> Delete
        </button>
      </div>
      <label className="bp-row">
        <span>Name</span>
        <DraftField
          ariaLabel="Shape name"
          value={shape.name}
          onCommit={(t) => {
            if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(t.trim())) return notify('A shape name uses letters, digits and underscores')
            if (defn.shapes.some((s) => s.name === t.trim() && s.id !== shape.id)) return notify(`There is already a shape named ${t.trim()}`)
            return set({ name: t.trim() })
          }}
        />
      </label>
      {ops.attachmentOf(defn, shape.id) && (
        <p className="muted">
          Part of the attachment{' '}
          <button type="button" className="link-button" onClick={() => setSelection(pickShape(ops.attachmentOf(defn, shape.id)))}>
            {defn.shapes.find((s) => s.id === ops.attachmentOf(defn, shape.id))?.name}
          </button>
          : edit it here, and its copies on the other sides follow.
        </p>
      )}
      {ops.booleanOf(defn, shape.id) && (() => {
        const b = defn.shapes.find((s) => s.id === ops.booleanOf(defn, shape.id))
        return (
          <p className="muted">
            {b.a.includes(shape.id) ? 'A' : 'B'} of the boolean{' '}
            <button type="button" className="link-button" onClick={() => setSelection(pickShape(b.id))}>
              {b.name}
            </button>
            : only the result is drawn.{' '}
            <button type="button" className="link-button" onClick={() => { const r = ops.releaseOperand(defn, b.id, shape.id); if (r.error) notify(r.error); else commit(r.defn) }}>
              Take it out
            </button>
          </p>
        )
      })()}
      {shape.kind === 'attach' && <AttachFields defn={defn} ev={ev} shape={shape} draft={draft} commit={commit} notify={notify} setSelection={setSelection} />}
      {shape.kind === 'boolean' && <BooleanFields defn={defn} ev={ev} shape={shape} commit={commit} notify={notify} setSelection={setSelection} />}
      {shape.kind !== 'attach' && shape.kind !== 'boolean' && <label className="bp-row">
        <span>Layer</span>
        <select className="sim-input" aria-label="Shape layer" value={shape.layer} onChange={(e) => set({ layer: e.target.value })}>
          <LayerOptions defn={defn} />
        </select>
      </label>}
      {shape.kind !== 'attach' && (() => {
        // A shape combined in a boolean is written as part of the result, so the GDS layer is the outermost boolean's.
        const owner = defn.shapes.find((s) => s.id === ops.combinedAs(defn, shape.id)) ?? shape
        const own = owner.id === shape.id
        return (
          <label className="bp-row" title={`The GDS layer ${own ? 'this shape is' : `${owner.name} (the combined shape this one is part of) is`} written on for fabrication, layer or layer/datatype (7 or 7/0). Empty: the standard layer of its metal / gap. It stays metal or gap for the drawing, the ground, DRC and the simulation.`}>
            <span>{own ? 'GDS layer' : `GDS layer (of ${owner.name})`}</span>
            <DraftField
              ariaLabel="Shape GDS layer"
              value={owner.gds ?? ''}
              onCommit={(t) => {
                const text = t.trim()
                if (!text) {
                  const { gds: _gone, ...rest } = owner
                  return commit({ ...defn, shapes: defn.shapes.map((s) => (s.id === owner.id ? rest : s)) })
                }
                const m = /^(\d+)\s*(?:\/\s*(\d+))?$/.exec(text)
                if (!m || Number(m[1]) > 65535 || Number(m[2] ?? 0) > 65535) return notify('A GDS layer is a layer number, or layer/datatype (7 or 7/0)')
                return commit(ops.setShape(defn, owner.id, { gds: `${Number(m[1])}/${Number(m[2] ?? 0)}` }))
              }}
            />
          </label>
        )
      })()}

      <SizesOfSelection defn={defn} ev={ev} selection={selection} commit={commit} notify={notify} />

      {shape.kind === 'circle' && (
        <>
          {['cx', 'cy', 'r'].map((f) => (
            <label key={f} className="bp-row">
              <span>{f === 'r' ? 'Radius' : f === 'cx' ? 'Center x' : 'Center y'}</span>
              <DraftField ariaLabel={`Circle ${f}`} value={shape[f]} onDraft={(t) => draft(ops.setShape(defn, shape.id, { [f]: t }))} onCommit={(t) => set({ [f]: t })} />
            </label>
          ))}
        </>
      )}

      {shape.kind === 'bridge' && <BridgeFields defn={defn} shape={shape} set={set} draft={draft} />}

      {shape.kind === 'repeat' && (
        <>
          <p className="muted">
            Copies of{' '}
            <button type="button" className="link-button" onClick={() => setSelection(pickShape(shape.of))}>
              {defn.shapes.find((x) => x.id === shape.of)?.name ?? shape.of}
            </button>
            , each one step on from the last; the shape itself is the first. Use a parameter for the number (in Sizes, above) to set it on every placed copy.
          </p>
          {[
            ['count', 'Number in all', 'Repeat count'],
            ['dx', 'Step x (µm)', 'Repeat step x'],
            ['dy', 'Step y (µm)', 'Repeat step y'],
          ].map(([f, label, aria]) => (
            <label key={f} className="bp-row">
              <span>{label}</span>
              <DraftField ariaLabel={aria} value={shape[f]} onDraft={(t) => draft(ops.setShape(defn, shape.id, { [f]: t }))} onCommit={(t) => set({ [f]: t })} />
            </label>
          ))}
        </>
      )}

      {shape.kind === 'path' && (
        <label className="bp-row">
          <span>Width</span>
          <DraftField ariaLabel="Path width" value={shape.width} onDraft={(t) => draft(ops.setShape(defn, shape.id, { width: t }))} onCommit={(t) => set({ width: t })} />
        </label>
      )}

      <ResultCorners defn={defn} selection={selection} commit={commit} notify={notify} />
      {shape.points && (
        <>
          <h4>Corners</h4>
          <div className="bp-corner">
            <DraftField ariaLabel="Corner size" value={allSize} onCommit={setAllSize} onDraft={setAllSize} width="5rem" />
            <button type="button" className="btn btn-small" onClick={() => corner('fillet', allSize)} disabled={!selectedPoints.length} title="Round the selected corners">
              Fillet selected
            </button>
            <button type="button" className="btn btn-small" onClick={() => corner('chamfer', allSize)} disabled={!selectedPoints.length}>
              Chamfer selected
            </button>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => commit(ops.setAllCorners(defn, shape.id, 'fillet', allSize))}
              title="Fillet every corner of this shape"
            >
              All corners
            </button>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => commit(ops.clearCorners(defn, roundedSelected))}
              disabled={!roundedSelected.length}
              title={roundedSelected.length ? `Make ${roundedSelected.join(', ')} sharp again: no fillet or chamfer` : 'Select a rounded or cut corner'}
            >
              Remove fillet / chamfer{roundedSelected.length ? ` (${roundedSelected.length})` : ''}
            </button>
          </div>
          <table className="bp-table bp-points">
            <thead>
              <tr>
                <th />
                <th>x</th>
                <th>y</th>
                <th title="Fillet radius">fillet</th>
                <th title="Chamfer distance">chamfer</th>
              </tr>
            </thead>
            <tbody>
              {shape.points.map((p, i) => (
                <tr key={p.id} className={selection.points.has(p.id) ? 'selected' : ''}>
                  <td>
                    <button
                      type="button"
                      className="link-button"
                      onClick={(e) => setSelection(selectionOf([shape.id], e.shiftKey ? [...selection.points, p.id] : [p.id]))}
                    >
                      {p.id}
                    </button>
                    {ops.isFixed(defn, p.id) && <Anchor size={11} aria-label="fixed" />}
                  </td>
                  {['x', 'y'].map((axis) => {
                    const by = driven(p.id, axis)
                    return (
                      <td key={axis}>
                        <DraftField
                          ariaLabel={`${p.id} ${axis}`}
                          value={by ? shown(ev.points[p.id]?.[axis === 'x' ? 0 : 1]) : p[axis]}
                          disabled={Boolean(by)}
                          title={by ? `Driven by ${by.type} ${by.id}: the value shown is the current one` : undefined}
                          onDraft={(t) => draft(ops.setPointField(defn, p.id, axis, t))}
                          onCommit={(t) => commit(ops.setPointField(defn, p.id, axis, t))}
                          width="5.5rem"
                        />
                      </td>
                    )
                  })}
                  {['fillet', 'chamfer'].map((f) => (
                    <td key={f}>
                      <DraftField
                        ariaLabel={`${p.id} ${f}`}
                        value={p[f]}
                        onDraft={(t) => draft(ops.setCorner(defn, p.id, f, t))}
                        onCommit={(t) => commit(ops.setCorner(defn, p.id, f, t))}
                        width="4rem"
                        disabled={shape.kind === 'path' && (i === 0 || i === shape.points.length - 1)}
                        title={shape.kind === 'path' && (i === 0 || i === shape.points.length - 1) ? 'The ends of a path are not rounded' : undefined}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  )
}

// Constraints

// The Constraints tab lists constraints by kind. The sizes come first, since they have a value to set, then what keeps
// corners level, upright or mirrored. The many level and upright ones are grouped by shape.
const CONSTRAINT_GROUPS = [
  { id: 'size', label: 'Sizes', note: 'distances and lengths, newest first' },
  { id: 'horizontal', label: 'Horizontal', note: 'the second corner keeps the first one\'s y' },
  { id: 'vertical', label: 'Vertical', note: 'the second corner keeps the first one\'s x' },
  { id: 'symmetric', label: 'Symmetric', note: 'mirrored across a line' },
  { id: 'other', label: 'Other', note: '' },
]
/** The CONSTRAINT_GROUPS id a constraint is listed under. */
const constraintGroup = (c) => {
  if (c.type === 'distance' || c.type === 'length') return 'size'
  if (['horizontal', 'vertical', 'symmetric'].includes(c.type)) return c.type
  return 'other'
}
/** [shape name, constraints] pairs in the order of the shapes. A constraint goes under the shape of its first corner. */
function byShape(defn, list) {
  const out = new Map()
  for (const c of list) {
    const name = ops.findPoint(defn, c.a)?.shape.name ?? 'other'
    if (!out.has(name)) out.set(name, [])
    out.get(name).push(c)
  }
  return [...out.entries()]
}

/**
 * The Constraints tab: adds constraints between the selected corners and lists the existing ones by kind.
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 * @param {object} props.ev the evaluation
 * @param {object} props.selection the canvas selection
 * @param {(defn: object) => void} props.draft previews a change
 * @param {(defn: object) => void} props.commit makes a change one undo step
 * @param {(message: string) => void} props.notify shows a notice
 */
export function ConstraintsPanel({ defn, ev, selection, draft, commit, notify }) {
  const pts = [...selection.points]
  const [about, setAbout] = useState('0')
  const add = (spec) => {
    const r = spec.type === 'length' ? addLength(defn, ev, spec.a, spec.b) : ops.addConstraint(defn, ev, spec)
    if (r.error) return notify(r.error)
    return commit(r.defn)
  }
  const two = pts.length === 2
  const [a, b] = pts
  // The definition with one field of constraint `id` changed.
  const withField = (id, field, t) => ({ ...defn, constraints: defn.constraints.map((k) => (k.id === id ? { ...k, [field]: t } : k)) })

  return (
    <section aria-label="Constraints" className="bp-section">
      <p className="muted bp-help">
        Select vertices (shift-click for more), then add a relation. With two points the <strong>second</strong> follows the first:
        it moves when the first does. To keep a part on an edge of another as that edge moves with a parameter (a stub on the end of
        an arm whose length changes), pick a corner of that edge first, then the part&apos;s corner, and use <strong>Vertical</strong>{' '}
        (same x) or <strong>Horizontal</strong> (same y); build the rest of the part, and its gap, from that corner.
      </p>
      <div className="bp-buttons">
        <button type="button" className="btn btn-small" disabled={!two} onClick={() => add({ type: 'horizontal', a, b })} title="Second point gets the same y, and keeps following it">Horizontal</button>
        <button type="button" className="btn btn-small" disabled={!two} onClick={() => add({ type: 'vertical', a, b })} title="Second point gets the same x, and keeps following it">Vertical</button>
        <button type="button" className="btn btn-small" disabled={!two} onClick={() => add({ type: 'coincident', a, b })}>Coincident</button>
        <button type="button" className="btn btn-small" disabled={!two} onClick={() => add({ type: 'distance', a, b, axis: 'x' })} title="Fix the horizontal distance">Distance x</button>
        <button type="button" className="btn btn-small" disabled={!two} onClick={() => add({ type: 'distance', a, b, axis: 'y' })} title="Fix the vertical distance">Distance y</button>
        <button type="button" className="btn btn-small" disabled={!two} onClick={() => add({ type: 'length', a, b })} title="Fix the length (and the angle, unless the two are held upright or level already)">Length</button>
        <button type="button" className="btn btn-small" disabled={pts.length !== 1} onClick={() => add({ type: 'fixed', a })} title="Lock this point in place">Fix</button>
      </div>
      <div className="bp-buttons">
        <span className="muted">Mirror about</span>
        <DraftField ariaLabel="Mirror line" value={about} onCommit={setAbout} onDraft={setAbout} width="4rem" />
        <button type="button" className="btn btn-small" disabled={!two} onClick={() => add({ type: 'symmetric', a, b, axis: 'y', about })} title="Mirror across the vertical line x = value">Symmetric (x = …)</button>
        <button type="button" className="btn btn-small" disabled={!two} onClick={() => add({ type: 'symmetric', a, b, axis: 'x', about })} title="Mirror across the horizontal line y = value">Symmetric (y = …)</button>
      </div>
      {CONSTRAINT_GROUPS.map((g) => {
        // Sizes are listed newest first, so the one just added sits right under the buttons that added it.
        const all = defn.constraints.filter((c) => constraintGroup(c) === g.id)
        const list = g.id === 'size' ? [...all].reverse() : all
        if (!list.length) return null
        const chips = g.id === 'horizontal' || g.id === 'vertical'
        return (
          <details key={g.id} className="bp-cgroup" open={!chips} data-group={g.id}>
            <summary>
              {g.label} <span className="muted">({list.length})</span> <span className="muted bp-cgroup-note">{g.note}</span>
            </summary>
            {g.id === 'size' ? (
              // A compact table of sizes: corners, axis, value (a formula shown in full), what stays, and remove.
              <table className="bp-sizes-table">
                <thead>
                  <tr>
                    <th>Between</th>
                    <th title="x / y: along that axis; a length: straight, at the angle given">Along</th>
                    <th>Value</th>
                    <th title="Which end stays where it is when the value changes">Stays</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {list.map((c) => (
                    <tr key={c.id} data-constraint={c.id}>
                      <td><code>{c.a} → {c.b}</code></td>
                      <td>{c.type === 'distance' ? c.axis : 'length'}</td>
                      <td className="bp-sizes-value">
                        <DraftField
                          ariaLabel={`Value of ${c.id}`}
                          value={c.value}
                          onDraft={(t) => draft(withField(c.id, 'value', t))}
                          onCommit={(t) => commit(withField(c.id, 'value', t))}
                          width="100%"
                        />
                        {c.type === 'length' && !c.axis && (
                          <DraftField
                            ariaLabel={`Angle of ${c.id}`}
                            value={c.angle}
                            onDraft={(t) => draft(withField(c.id, 'angle', t))}
                            onCommit={(t) => commit(withField(c.id, 'angle', t))}
                            width="3.5rem"
                          />
                        )}
                        {ops.isNumberText(c.value) && (
                          <button
                            type="button"
                            className="btn btn-small"
                            title="Make this dimension a named parameter"
                            onClick={() => nameDimension(defn, c, commit, notify)}
                          >
                            Name it
                          </button>
                        )}
                      </td>
                      <td>{c.type === 'distance' && <KeepSelect defn={defn} ev={ev} id={c.id} commit={commit} notify={notify} label={c.id} />}</td>
                      <td>
                        <button type="button" className="bp-unlink" aria-label={`Remove ${c.id}`} title={`Remove ${c.id}`} onClick={() => commit(ops.removeConstraint(defn, ev, c.id))}>
                          <X size={12} aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : chips ? (
              // Level and upright constraints are many (four with every rectangle), so each shape's are a row of small
              // chips.
              <ul className="bp-chip-rows">
                {byShape(defn, list).map(([shape, items]) => (
                  <li key={shape}>
                    <span className="bp-chip-shape">{shape}</span>
                    {items.map((c) => (
                      <span key={c.id} className="bp-chip" title={`${c.id}: ${c.b} keeps the same ${g.id === 'horizontal' ? 'y' : 'x'} as ${c.a}`}>
                        <code>{c.a} → {c.b}</code>
                        <button type="button" className="bp-unlink" aria-label={`Remove ${c.id}`} onClick={() => commit(ops.removeConstraint(defn, ev, c.id))}>
                          <X size={11} aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="bp-list">
                {list.map((c) => (
                  <li key={c.id}>
                    <strong>{c.type}</strong> <code>{c.a}{c.b ? ` → ${c.b}` : ''}</code>
                    {c.type === 'distance' && <span> {c.axis}</span>}
                    {c.type === 'distance' && <KeepSelect defn={defn} ev={ev} id={c.id} commit={commit} notify={notify} label={c.id} />}
                    {'value' in c && (
                      <DraftField
                        ariaLabel={`Value of ${c.id}`}
                        value={c.value}
                        onDraft={(t) => draft(withField(c.id, 'value', t))}
                        onCommit={(t) => commit(withField(c.id, 'value', t))}
                        width="5rem"
                      />
                    )}
                    {c.type === 'length' && !c.axis && (
                      <DraftField
                        ariaLabel={`Angle of ${c.id}`}
                        value={c.angle}
                        onDraft={(t) => draft(withField(c.id, 'angle', t))}
                        onCommit={(t) => commit(withField(c.id, 'angle', t))}
                        width="4rem"
                      />
                    )}
                    {c.type === 'symmetric' && (
                      <span className="muted"> about {c.axis === 'y' ? 'x' : 'y'} = {c.about}</span>
                    )}
                    {'value' in c && ops.isNumberText(c.value) && (
                      <button
                        type="button"
                        className="btn btn-small"
                        title="Make this dimension a named parameter"
                        onClick={() => nameDimension(defn, c, commit, notify)}
                      >
                        Name it
                      </button>
                    )}
                    <button type="button" className="btn-icon" aria-label={`Remove ${c.id}`} onClick={() => commit(ops.removeConstraint(defn, ev, c.id))}>
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </details>
        )
      })}
      {defn.constraints.length === 0 && <p className="muted">No constraints. Rectangles come with horizontal and vertical ones.</p>}
      <FixedCorners defn={defn} />
    </section>
  )
}

// Pins

/**
 * The Pins tab: the component's pins, where they are, which way they point and how wide they are.
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 * @param {object} props.ev the evaluation
 * @param {object} props.selection the canvas selection
 * @param {(selection: object) => void} props.setSelection
 * @param {(defn: object) => void} props.draft previews a change
 * @param {(defn: object) => void} props.commit makes a change one undo step
 * @param {(message: string) => void} props.notify shows a notice
 */
export function PinsPanel({ defn, ev, selection, setSelection, draft, commit, notify }) {
  const rename = (from, to) => {
    if (to === from) return
    const r = ops.renamePin(defn, from, to)
    if (r.error) return notify(r.error)
    return commit(r.defn)
  }
  return (
    <section aria-label="Pins" className="bp-section">
      <p className="muted bp-help">
        Pins are where other components connect. Use the Pin tool and click an edge to put a pin on it facing outwards, or add one and type its position. The angle is the
        direction it faces (0° = +x).
      </p>
      <ul className="bp-pins">
        {defn.pins.map((p) => (
          <li key={p.name} className={selection.pin === p.name ? 'selected' : ''}>
            <div className="bp-pin-head">
              <button type="button" className="link-button" onClick={() => setSelection(pinSelection(p.name))}>
                {p.name}
              </button>
              <button type="button" className="btn-icon" aria-label={`Delete pin ${p.name}`} onClick={() => commit(ops.deletePin(defn, p.name))}>
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </div>
            <label className="bp-row">
              <span>Name</span>
              <DraftField ariaLabel={`Name of pin ${p.name}`} value={p.name} onCommit={(t) => rename(p.name, t.trim())} />
            </label>
            {(() => {
              // A pin of an attachment is copied to each side and named after it. Show what the component calls it.
              const own = defn.shapes.find((s) => s.kind === 'attach' && s.pins.includes(p.name))
              if (!own) return null
              const names = own.sites.map((site) => attachPinNames({ pins: own.pins, sites: [site] })[own.pins.indexOf(p.name)])
              return (
                <p className="muted bp-pin-final" aria-label={`Pin ${p.name} in the component`}>
                  In the component: <strong>{names.join(', ')}</strong> - one on each side of {own.name}, named after it.
                </p>
              )
            })()}
            {['x', 'y', 'angle', 'width'].map((f) => (
              <label key={f} className="bp-row">
                <span>{f === 'angle' ? 'Angle (°)' : f}</span>
                <DraftField
                  ariaLabel={`Pin ${p.name} ${f}`}
                  value={p[f]}
                  onDraft={(t) => draft(ops.setPin(defn, p.name, { [f]: t }))}
                  onCommit={(t) => commit(ops.setPin(defn, p.name, { [f]: t }))}
                />
              </label>
            ))}
            {ev.pins.find((q) => q.name === p.name) === undefined && <p className="lp-error">This pin has a problem in its formulas.</p>}
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="btn btn-small"
        onClick={() => {
          const r = ops.addPin(defn, { x: 0, y: 0 })
          if (r.error) notify(r.error)
          else {
            commit(r.defn)
            setSelection(pinSelection(r.name))
          }
        }}
      >
        <Plus size={13} aria-hidden="true" /> Add pin
      </button>
    </section>
  )
}

// Route taper

// The size roles of a taper and the labels their selects show.
const TAPER_FIELDS = [
  ['trace_width_start', 'Trace width at the start'],
  ['trace_gap_start', 'Gap at the start'],
  ['trace_width_end', 'Trace width at the end'],
  ['trace_gap_end', 'Gap at the end'],
  ['length', 'Length'],
]

/**
 * The component as a route taper.
 *
 * The Design tab's Smooth connect puts a taper between a route and a pin of another CPW size: its start pin on the
 * pin, with the pin's trace width and gap, and the route on its end pin, with the route's. Ticking the box writes
 * QUDES_TAPER = True into the class. The selects say which exposed parameters hold the sizes and the length, and
 * which pins are the ends. A pin's width is what it is drawn with; its gap is the gap parameter of that end.
 *
 * @param {object} props
 * @param {object} props.defn The component definition.
 * @param {Function} props.commit Saves a changed definition.
 * @returns {JSX.Element}
 */
export function TaperPanel({ defn, commit }) {
  const on = Boolean(defn.taper)
  const metal = defn.target === 'metal'
  const exposed = defn.params.filter((p) => p.exposed).map((p) => p.name)
  const pins = defn.pins.map((p) => p.name)
  // A first guess at each role: a parameter or pin of that name, else the first pins in order.
  const guess = () => ({
    ...Object.fromEntries(ops.TAPER_PARAM_ROLES.map((role) => [role, exposed.includes(role) ? role : ''])),
    pin_start: pins.includes('start') ? 'start' : pins[0] ?? '',
    pin_end: pins.includes('end') ? 'end' : pins[1] ?? '',
  })
  const toggle = (checked) => {
    if (checked) return commit({ ...defn, taper: guess() })
    const { taper: _gone, ...rest } = defn
    return commit(rest)
  }
  const set = (role, value) => commit({ ...defn, taper: { ...defn.taper, [role]: value } })
  let missing = 0
  if (on) missing = [...ops.TAPER_PARAM_ROLES, ...ops.TAPER_PIN_ROLES].filter((role) => !defn.taper[role]).length
  const pick = (role, label, names, none) => (
    <label key={role} className="bp-row">
      <span>{label}</span>
      <select className="sim-input" aria-label={`Taper: ${label}`} value={defn.taper[role] ?? ''} onChange={(e) => set(role, e.target.value)}>
        <option value="">{names.length ? 'Choose' : none}</option>
        {names.map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
    </label>
  )
  return (
    <section aria-label="Route taper" className="bp-section">
      <label className="bp-row builder-check" title={metal ? undefined : 'A route taper is a Qiskit Metal component: set Code for to Qiskit Metal'}>
        <input type="checkbox" aria-label="Route taper" checked={on} disabled={!metal && !on} onChange={(e) => toggle(e.target.checked)} /> Route taper
      </label>
      <p className="muted bp-help">
        Smooth connect in the Design tab can put this component between a route and a pin of another CPW size: its start pin on the pin, with the pin&apos;s trace width and gap,
        and the route on its end pin, with the route&apos;s. Say which exposed parameters hold the sizes and the length, and which pins are the ends.
      </p>
      {on && (
        <>
          {TAPER_FIELDS.map(([role, label]) => pick(role, label, exposed, 'No exposed parameter'))}
          {pick('pin_start', 'Pin at the start', pins, 'No pin')}
          {pick('pin_end', 'Pin at the end', pins, 'No pin')}
          {missing > 0 && <p className="lp-error">Choose all of these before saving ({missing} still open).</p>}
        </>
      )}
    </section>
  )
}

// Generated code

const CODE_HELP = {
  metal: 'The Qiskit Metal class that Save writes - the same thing you would write by hand.',
  gdsfactory: 'The gdsfactory cell that Save writes: the exposed parameters are its arguments, the shapes go on (layer, 0) and (layer, 1), the pins become ports.',
  gdswell: 'The gdswell cell that Save writes: the exposed parameters are its arguments, the shapes go on (layer, 0) and (layer, 1), the pins become CPW ports.',
}

const cleanError = (e) => stripStatusLoose(String(e?.message ?? e))

/**
 * The Code tab: the Python that Save writes and the sketch's JSON.
 *
 * Both are highlighted and read-only until Edit. The JSON is the drawing itself, so applying it replaces the drawing as
 * one undo step. The Python is the saved file. Saving an edit writes it, marked as edited by hand, and from then on Save
 * leaves it alone (it cannot be turned back into a drawing) until you go back to the generated code.
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 * @param {((defn: object) => void) | null} [props.commit=null] applies an edited JSON definition
 * @param {((message: string) => void) | null} [props.notify=null] shows a notice
 * @param {boolean} [props.saved=false] the component is saved under this name, with no changes since
 * @param {object} [props.editing] the text being edited, held by the page so that it survives a visit to another tab
 *   (the panel is unmounted then)
 * @param {(editing: object | null) => void} [props.setEditing] stores `editing` on the page
 */
export function CodePanel({ defn, commit = null, notify = null, saved = false, editing: heldEditing, setEditing: setHeldEditing }) {
  // Coming back to the tab opens the view the edit was in.
  const [view, setView] = useState(() => heldEditing?.view ?? 'python')
  const [state, setState] = useState({ source: '', error: null })
  // The saved file: { source, path, exists, edited }.
  const [file, setFile] = useState(null)
  // { view, text } while editing, when the page does not hold it.
  const [ownEditing, setOwnEditing] = useState(null)
  const editing = setHeldEditing ? heldEditing ?? null : ownEditing
  const setEditing = setHeldEditing ?? setOwnEditing
  const [problem, setProblem] = useState(null)
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let live = true
    const t = setTimeout(() => {
      api.sketch
        .codegen(defn)
        .then((r) => live && setState({ source: r.source, error: null }))
        .catch((e) => live && setState({ source: '', error: cleanError(e) }))
    }, 300)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [defn])
  // Show code edited by hand as it is on disk.
  useEffect(() => {
    let live = true
    setFile(null)
    if (saved && defn.name) {
      api.sketch
        .code(defn.name, defn.target)
        .then((r) => live && setFile(r))
        .catch(() => live && setFile(null))
    }
    return () => {
      live = false
    }
  }, [saved, defn.name, defn.target, reload])

  const json = useMemo(() => JSON.stringify(defn, null, 2), [defn])
  const handEdited = Boolean(file?.exists && file.edited)
  const python = handEdited ? file.source : state.source
  const shown = view === 'json' ? json : python
  const isEditing = editing?.view === view
  const startEdit = () => {
    setProblem(null)
    setEditing({ view, text: shown })
  }
  const cancel = () => {
    setEditing(null)
    setProblem(null)
  }

  const applyJson = () => {
    let parsed
    try {
      parsed = JSON.parse(editing.text)
    } catch (e) {
      return setProblem(`Not valid JSON: ${e.message}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.shapes ?? [])) return setProblem('The JSON must be a component definition: an object with shapes, params, pins, constraints')
    commit?.(withDefaults(parsed))
    setEditing(null)
    setProblem(null)
    return undefined
  }

  const savePython = async (source) => {
    if (source !== null && !handEdited && !window.confirm('Save your edits to the code? The file then counts as yours: Save in the builder no longer replaces it (it cannot be turned back into a drawing) until you go back to the generated code here.')) return
    setBusy(true)
    try {
      const r = await api.sketch.writeCode(defn.name, defn.target, source)
      setFile(r)
      setEditing(null)
      setProblem(null)
      notify?.(source === null ? `${defn.name}: the generated code is back in ${r.path}` : `Saved your code to ${r.path}`)
    } catch (e) {
      setProblem(cleanError(e))
    } finally {
      setBusy(false)
      setReload((k) => k + 1)
    }
  }

  const label = view === 'json' ? `${defn.name || 'component'}.sketch.json` : TARGET_CODE[defn.target] ?? TARGET_CODE.metal
  const pythonEditable = saved && Boolean(defn.name)
  return (
    <section aria-label="Generated code" className="bp-section">
      <div className="bp-code-tabs" role="tablist" aria-label="Code shown">
        {[['python', 'Python'], ['json', 'JSON']].map(([id, text]) => (
          <button key={id} type="button" role="tab" aria-selected={view === id} className={view === id ? 'active' : ''} onClick={() => setView(id)}>
            {text}
          </button>
        ))}
        <span className="bp-code-actions">
          {!isEditing && (
            <button
              type="button"
              className="btn btn-small"
              onClick={startEdit}
              disabled={view === 'python' && !pythonEditable}
              title={view === 'json' ? 'Edit the definition directly; Apply puts it in the drawing' : pythonEditable ? 'Edit the saved code directly' : 'Save the component first: the code you edit is the saved file'}
            >
              Edit
            </button>
          )}
          {isEditing && view === 'json' && (
            <button type="button" className="btn btn-small btn-primary" onClick={applyJson}>
              Apply
            </button>
          )}
          {isEditing && view === 'python' && (
            <button type="button" className="btn btn-small btn-primary" disabled={busy} onClick={() => savePython(editing.text)}>
              Save code
            </button>
          )}
          {isEditing && (
            <button type="button" className="btn btn-small" onClick={cancel}>
              Cancel
            </button>
          )}
        </span>
      </div>
      <p className="muted bp-help">
        {view === 'json'
          ? 'The definition the builder saves as <name>.sketch.json: shapes, parameters, constraints, pins. Edit it to change the drawing directly; Apply replaces the drawing (Undo takes it back).'
          : CODE_HELP[defn.target] ?? CODE_HELP.metal}
      </p>
      {view === 'python' && handEdited && (
        <p className="bp-code-note" role="note">
          This file was edited by hand, so Save in the builder leaves it alone; the drawing no longer makes it.{' '}
          <button type="button" className="link-button" disabled={busy} onClick={() => window.confirm('Replace your edits with the code the drawing makes?') && savePython(null)}>
            Go back to the generated code
          </button>
        </p>
      )}
      {view === 'python' && state.error && !handEdited && <p className="lp-error" role="alert">{state.error}</p>}
      {problem && <p className="lp-error" role="alert">{problem}</p>}
      {isEditing ? (
        <CodeView text={editing.text} language={view} ariaLabel={`Edit ${label}`} onChange={(text) => setEditing({ view, text })} />
      ) : (
        <CodeView text={shown} language={view} ariaLabel={label} />
      )}
    </section>
  )
}

// A plain number, with optional sign, decimals and exponent.
const NUMBER = /^\s*-?\d+(\.\d+)?(e-?\d+)?\s*$/i

/** The [point, axis] coordinates a constraint drives. */
function drivenBy(c) {
  if (c.type === 'horizontal') return [[c.b, 'y']]
  if (c.type === 'vertical') return [[c.b, 'x']]
  if (c.type === 'distance') return c.mid != null ? [[c.a, c.axis], [c.b, c.axis]] : [[c.b, c.axis]]
  if (c.type === 'fixed') return []
  return [[c.b, 'x'], [c.b, 'y']]
}
/**
 * Finds corners that stay put whatever the parameters.
 *
 * These are coordinates that are a plain nonzero number no constraint drives. They are the usual cause of a part that
 * does not follow the shape it is attached to, such as a stub left at x = 200 when the arm is made 100 long. Corners
 * fixed on purpose, and sketches without parameters, give none.
 *
 * @param {object} defn the sketch definition
 * @returns {Array<{shape: string, point: string, axis: string, value: string}>}
 */
export function fixedCorners(defn) {
  if (!(defn.params ?? []).length) return []
  const driven = new Set(defn.constraints.flatMap((c) => drivenBy(c).map(([p, axis]) => `${p}.${axis}`)))
  const fixedOnPurpose = new Set(defn.constraints.filter((c) => c.type === 'fixed').map((c) => c.a))
  const out = []
  for (const s of defn.shapes) {
    for (const p of s.points ?? []) {
      if (fixedOnPurpose.has(p.id)) continue
      for (const axis of ['x', 'y']) {
        const v = p[axis]
        if (!driven.has(`${p.id}.${axis}`) && NUMBER.test(String(v ?? '')) && Number(v) !== 0) out.push({ shape: s.name, point: p.id, axis, value: String(v).trim() })
      }
    }
  }
  return out
}
/** A note listing the corners at a fixed number, from fixedCorners. */
function FixedCorners({ defn }) {
  const list = fixedCorners(defn)
  if (!list.length) return null
  return (
    <div className="bp-fixed-corners" role="note" aria-label="Corners at a fixed number">
      <strong>At a fixed number</strong> <span className="muted">(they follow no parameter - relate them, or give them a formula):</span>{' '}
      {list.map((f) => (
        <code key={`${f.point}.${f.axis}`} title={`in ${f.shape}`}>
          {f.point} {f.axis} = {f.value}
        </code>
      )).reduce((acc, el, i) => (i ? [...acc, ', ', el] : [el]), [])}
    </div>
  )
}

/** The bounding box [x0, y0, x1, y1] of the drawn shapes `ids` (as evaluated now), or null. */
export function boxOfShapes(ev, ids) {
  let b = null
  for (const sh of ev.shapes || []) {
    if (!ids.has(sh.id)) continue
    for (const [x, y] of sh.polygon || sh.outline || []) {
      b = b ? [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)] : [x, y, x, y]
    }
  }
  return b
}

/**
 * The Center on origin button.
 *
 * Moves the selected shapes together so the middle of what they cover is at (0, 0), the point a placed component is
 * positioned by. Corners fixed by constraints stay where those put them.
 */
function CenterButton({ defn, ev, ids, commit, notify }) {
  const box = boxOfShapes(ev, ids)
  if (!box) return null
  const dx = ops.round(-(box[0] + box[2]) / 2)
  const dy = ops.round(-(box[1] + box[3]) / 2)
  const centered = Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9
  // Their sizes driven by a parameter grow both ways from now on, so they stay centered.
  const keepCentered = (d) => {
    const own = new Set(d.shapes.filter((x) => ids.has(x.id)).flatMap((x) => (x.points ?? []).map((p) => p.id)))
    const sizes = d.constraints.filter((c) => c.type === 'distance' && own.has(c.a) && own.has(c.b) && !ops.isNumberText(c.value)).map((c) => c.id)
    return keepMiddlesAtOrigin(d, sizes)
  }
  const nothingToDo = centered && keepCentered(defn) === defn
  return (
    <button type="button" className="btn btn-small" aria-label="Center on origin" disabled={nothingToDo}
      title={nothingToDo ? 'Centered on the origin, and its parameter sizes grow both ways'
        : centered ? 'Centered already: make its parameter sizes grow both ways, so it stays centered'
          : `Move so the middle is at the origin (by ${dx}, ${dy} µm), its parameter sizes growing both ways: a placed component is positioned by its origin`}
      onClick={() => {
        let d = defn
        if (!centered) {
          for (const id of ids) d = ops.translateShape(d, id, dx, dy)
          if (d === defn) return notify('These shapes are held where they are by constraints')
        }
        return commit(keepCentered(d))
      }}>
      <Crosshair size={13} aria-hidden="true" />
    </button>
  )
}

/** Bring to front and Send to back. They set which overlapping shape the canvas draws on top; the component is unchanged. */
function RestackButtons({ onRestack }) {
  if (!onRestack) return null
  return (
    <>
      <button type="button" className="btn btn-small" aria-label="Bring to front" onClick={() => onRestack(true)}
        title="Draw on top of the shapes it overlaps (Ctrl+]) - the view only: the component is not changed">
        <BringToFront size={13} aria-hidden="true" />
      </button>
      <button type="button" className="btn btn-small" aria-label="Send to back" onClick={() => onRestack(false)}
        title="Draw under the shapes it overlaps (Ctrl+[) - the view only: the component is not changed">
        <SendToBack size={13} aria-hidden="true" />
      </button>
    </>
  )
}

// Sizes by condition

// A row's condition is typed like a range: [min] (< or ≤) name (<, ≤ or =) [max]. An empty limit means none, and =
// means one value, in the right-hand box. These helpers turn the clauses of a condition (sketch/conditions.js) into
// those cells and back.
const rangeOf = (clauses) => {
  const lo = clauses.find((c) => c.op === '>' || c.op === '>=')
  const hi = clauses.find((c) => c.op === '<' || c.op === '<=' || c.op === '==')
  return {
    lo: lo ? String(lo.value) : '',
    loOp: lo?.op === '>' ? '<' : '<=',
    hiOp: hi?.op ?? '<=',
    hi: hi ? String(hi.value) : '',
  }
}
const numOrNull = (v) => (ops.isNumberText(v) ? Number(v) : null)
const clausesOfRange = (r) => {
  if (r.hiOp === '==') {
    if (!r.hi.trim()) return []
    return [{ op: '==', value: numOrNull(r.hi) }]
  }
  const clauses = []
  // The lower limit is typed as "min < name", which is the clause "name > min".
  if (r.lo.trim()) clauses.push({ op: r.loOp === '<' ? '>' : '>=', value: numOrNull(r.lo) })
  if (r.hi.trim()) clauses.push({ op: r.hiOp, value: numOrNull(r.hi) })
  return clauses
}

/**
 * The table of parameters whose values follow parameter `by`, by conditions on its value.
 *
 * There is a row per condition, read as a range (4 ≤ by ≤ 12, by > 24 with the min left empty, by = 40), a column per
 * parameter it sets, and the values used when no row matches. Rows are checked from the top and the first match wins.
 * Each column is written as the formula when(condition, value, ..., otherwise) of that parameter, which stays readable
 * and editable as text too. A parameter that follows another is not an option of the component, since it is worked out
 * from that one.
 */
function ConditionsEditor({ defn, ev, by, commit, notify, onClose }) {
  const start = () => {
    const t = readTable(defn.params, by)
    const num = (v) => (v === undefined || v === null ? '' : String(v))
    return {
      followers: t.followers,
      rows: t.rows.map((r) => ({ ...rangeOf(r.clauses), values: Object.fromEntries(t.followers.map((f) => [f, num(r.values[f])])) })),
      otherwise: Object.fromEntries(t.followers.map((f) => [f, num(t.otherwise[f])])),
      // New parameters made for a column. They are created when the table is applied.
      added: [],
    }
  }
  const [t, setT] = useState(start)
  const before = useMemo(() => readTable(defn.params, by).followers, [defn.params, by])
  const x = ev.params[by]
  const asTable = {
    rows: t.rows.map((r) => ({ clauses: clausesOfRange(r), values: Object.fromEntries(Object.entries(r.values).map(([k, v]) => [k, v.trim() === '' ? null : numOrNull(v)])) })),
    otherwise: Object.fromEntries(Object.entries(t.otherwise).map(([k, v]) => [k, numOrNull(v)])),
  }
  const complete = (r) => r.clauses.length && r.clauses.every((c) => c.value !== null)
  const nowRow = typeof x === 'number' ? asTable.rows.findIndex((r) => complete(r) && rowNow({ rows: [r] }, x) === 0) : -1
  const candidates = defn.params.filter((q) => q.name !== by && !t.followers.includes(q.name))
  const setRow = (i, patch) => setT({ ...t, rows: t.rows.map((r, k) => (k === i ? { ...r, ...patch } : r)) })
  const valueNow = (name) => (typeof ev.params[name] === 'number' ? shown(ev.params[name]) : '')

  const addColumn = (name) => {
    if (!name) return undefined
    if (name === NEW_PARAM) {
      return askText({ title: 'New parameter', label: `Name of the new parameter that ${by} sets`, initial: freeName(defn, `${by}_size`),
        validate: (v) => identifierError(v, [...paramNames(defn), ...t.followers]) }, (typed) => {
        if (!typed) return undefined
        if (t.followers.includes(typed) || defn.params.some((q) => q.name === typed)) return notify(`${typed} is a parameter already`)
        return addFollower(typed, [...t.added, typed])
      })
    }
    return addFollower(name, t.added)
  }
  const addFollower = (col, added) => {
    // A parameter it already sets keeps its rows. Another starts with its current value in every row.
    setT({ ...t, followers: [...t.followers, col], added, rows: t.rows.map((r) => ({ ...r, values: { ...r.values, [col]: valueNow(col) } })), otherwise: { ...t.otherwise, [col]: valueNow(col) || '0' } })
  }
  const dropColumn = (name) => {
    const strip = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== name))
    setT({ ...t, followers: t.followers.filter((f) => f !== name), added: t.added.filter((f) => f !== name), rows: t.rows.map((r) => ({ ...r, values: strip(r.values) })), otherwise: strip(t.otherwise) })
  }
  const addRow = () => {
    // The next range starts where the last one ended.
    const last = t.rows[t.rows.length - 1]
    const from = last ? (last.hiOp === '==' ? last.hi : last.hi || last.lo) : typeof x === 'number' ? shown(x) : ''
    const loOp = last && last.hiOp === '<=' ? '<' : '<='
    setT({ ...t, rows: [...t.rows, { lo: from, loOp, hiOp: '<=', hi: '', values: Object.fromEntries(t.followers.map((f) => [f, last?.values[f] ?? t.otherwise[f] ?? ''])) }] })
  }

  const apply = () => {
    for (const [i, r] of asTable.rows.entries()) {
      if (!r.clauses.length) return notify(`Row ${i + 1}: give a min, a max or both`)
      const c = writeCondition(r.clauses, by)
      if (c.error) return notify(`Row ${i + 1}: ${c.error}`)
      for (const f of t.followers) if (t.rows[i].values[f]?.trim() && r.values[f] === null) return notify(`${f} in row ${i + 1} is not a number`)
    }
    for (const f of t.followers) if (asTable.otherwise[f] === null) return notify(`${f} needs a number for "otherwise"`)
    let next = defn
    for (const name of t.added) {
      const r = ops.addParam(next, name, asTable.otherwise[name] ?? 0)
      if (r.error) return notify(r.error)
      next = r.defn
    }
    for (const f of t.followers) {
      const w = writeFollower(asTable, by, f)
      if (w.error) return notify(w.error)
      next = ops.setParam(next, f, { value: numOrNull(w.text) ?? w.text, exposed: false, choices: undefined })
    }
    // A parameter taken out of the table keeps its current value, as a plain number.
    for (const f of before.filter((b) => !t.followers.includes(b))) {
      const v = ev.params[f]
      next = ops.setParam(next, f, { value: typeof v === 'number' ? v : (asTable.otherwise[f] ?? 0) })
    }
    const loop = evaluate(next).errors.find((e) => /depends on itself/.test(String(e.message ?? e)))
    if (loop) return notify(`These cannot follow ${by}: ${by} depends on one of them`)
    commit(next)
    const options = t.followers.filter((f) => defn.params.find((q) => q.name === f)?.exposed)
    if (options.length) notify(`${options.join(', ')} follow${options.length === 1 ? 's' : ''} ${by} now, so ${options.length === 1 ? 'it is' : 'they are'} no longer an option of the component - set ${by} instead`)
    return onClose()
  }

  const opSelect = (value, onChange, label, choices) => (
    <select className="sim-input bp-cond-op" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {choices.map(([op, sym]) => (
        <option key={op} value={op}>{sym}</option>
      ))}
    </select>
  )
  const LO = [['<', '<'], ['<=', '≤']]
  const HI = [['<', '<'], ['<=', '≤'], ['==', '=']]
  const addPicker = (
    <select className="sim-input bp-cond-add" aria-label={`Add a parameter that ${by} sets`} value="" onChange={(e) => addColumn(e.target.value)}>
      <option value="">{t.followers.length ? '+ another parameter it sets…' : `Choose a parameter ${by} sets…`}</option>
      {candidates.map((q) => (
        <option key={q.name} value={q.name}>{q.name}</option>
      ))}
      <option value={NEW_PARAM}>New parameter…</option>
    </select>
  )

  return (
    <div className="bp-tiers bp-conds" role="group" aria-label={`Sizes by condition on ${by}`}>
      <p className="bp-conds-lead">
        Set other parameters from the value of <strong>{by}</strong>, by range. Rows are checked from the top; the first that
        matches is used. Leave min or max empty for no limit.
      </p>
      {!t.followers.length ? (
        addPicker
      ) : (
        <>
          <div className="bp-conds-scroll">
            <table className="bp-table bp-conds-table">
              <thead>
                <tr>
                  <th>If {by} is</th>
                  {t.followers.map((f) => (
                    <th key={f} className="bp-conds-col">
                      {f}
                      <button type="button" className="bp-unlink" aria-label={`${f} no longer follows ${by}`} title={`${by} no longer sets ${f}: it keeps the value it has now`} onClick={() => dropColumn(f)}>
                        <X size={11} aria-hidden="true" />
                      </button>
                    </th>
                  ))}
                  <th />
                </tr>
              </thead>
              <tbody>
                {t.rows.map((r, i) => (
                  <tr key={i} className={nowRow === i ? 'bp-tiers-now' : undefined}>
                    <td className="bp-cond">
                      {r.hiOp !== '==' && (
                        <>
                          <input className="sim-input" aria-label={`Row ${i + 1} min`} placeholder="no min" value={r.lo} onChange={(e) => setRow(i, { lo: e.target.value })} />
                          {opSelect(r.loOp, (loOp) => setRow(i, { loOp }), `Row ${i + 1} min comparison`, LO)}
                        </>
                      )}
                      <span className="bp-cond-name">{by}</span>
                      {opSelect(r.hiOp, (hiOp) => setRow(i, { hiOp }), `Row ${i + 1} max comparison`, HI)}
                      <input className="sim-input" aria-label={r.hiOp === '==' ? `Row ${i + 1} value` : `Row ${i + 1} max`} placeholder={r.hiOp === '==' ? 'value' : 'no max'} value={r.hi} onChange={(e) => setRow(i, { hi: e.target.value })} />
                    </td>
                    {t.followers.map((f) => (
                      <td key={f}>
                        <input className="sim-input" aria-label={`${f} in row ${i + 1}`} placeholder="—" title="Empty: this row does not set it" value={r.values[f] ?? ''} onChange={(e) => setRow(i, { values: { ...r.values, [f]: e.target.value } })} />
                      </td>
                    ))}
                    <td>
                      <button type="button" className="bp-unlink" aria-label={`Remove row ${i + 1}`} title="Remove this row" onClick={() => setT({ ...t, rows: t.rows.filter((_, k) => k !== i) })}>
                        <X size={11} aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                ))}
                <tr className={nowRow === -1 && typeof x === 'number' ? 'bp-tiers-now' : undefined}>
                  <td className="bp-cond-otherwise">{t.rows.length ? 'otherwise' : 'always'}</td>
                  {t.followers.map((f) => (
                    <td key={f}>
                      <input className="sim-input" aria-label={`${f} otherwise`} value={t.otherwise[f] ?? ''} onChange={(e) => setT({ ...t, otherwise: { ...t.otherwise, [f]: e.target.value } })} />
                    </td>
                  ))}
                  <td />
                </tr>
              </tbody>
            </table>
          </div>
          <div className="bp-buttons">
            <button type="button" className="btn btn-small" onClick={addRow}>
              <Plus size={13} aria-hidden="true" /> Add row
            </button>
            {addPicker}
          </div>
        </>
      )}
      {typeof x === 'number' && t.followers.length > 0 && (
        <p className="muted">
          {by} is {shown(x)} now, so {nowRow >= 0 ? `row ${nowRow + 1} is used` : 'no row matches and "otherwise" is used'}.
        </p>
      )}
      <div className="bp-buttons">
        <button type="button" className="btn btn-small btn-primary" onClick={apply}>Apply</button>
        <button type="button" className="btn btn-small" onClick={onClose}>Cancel</button>
      </div>
    </div>
  )
}

/**
 * The list of values an option is limited to, such as a list of allowed lengths.
 *
 * Each placed copy picks one from a drop-down in the Design tab, and an empty list allows any value. The parameter's own
 * value is kept one of them (the nearest, when the list changes). Values are added one at a time (Add value, or Enter)
 * and removed with their x. A single value waits here until a second one is added, because a placed copy picks one of
 * at least two.
 */
function ValuesField({ defn, param, commit, notify }) {
  const [typed, setTyped] = useState('')
  // A single value, not yet a list.
  const [waiting, setWaiting] = useState(null)
  const list = param.choices ?? (waiting === null ? [] : [waiting])
  const save = (next) => {
    if (next.length < 2) {
      setWaiting(next.length ? next[0] : null)
      if (!param.choices) return undefined
      const { choices: _gone, ...rest } = param
      return commit({ ...defn, params: defn.params.map((q) => (q.name === param.name ? rest : q)) })
    }
    setWaiting(null)
    const value = next.includes(param.value) ? param.value : next.reduce((a, b) => (Math.abs(b - param.value) < Math.abs(a - param.value) ? b : a))
    if (value !== param.value) notify(`${param.name} is ${value} now, the nearest of its values`)
    return commit(ops.setParam(defn, param.name, { choices: next, value }))
  }
  const add = () => {
    const t = typed.trim()
    if (!t) return undefined
    if (!ops.isNumberText(t)) return notify(`A value of ${param.name} is a number`)
    const v = Number(t)
    if (list.includes(v)) return notify(`${v} is a value of ${param.name} already`)
    setTyped('')
    return save([...list, v].sort((a, b) => a - b))
  }
  return (
    <span className="bp-values" role="group" aria-label={`Values of ${param.name}`}
      title="The values a placed copy can pick from (a drop-down in the Design tab). None: any value.">
      <span className="muted">Values</span>
      {list.length === 0 && <span className="muted">any</span>}
      {list.map((v) => (
        <span key={v} className="bp-value-chip">
          {shown(v)}
          <button type="button" className="bp-unlink" aria-label={`Remove ${shown(v)} from the values of ${param.name}`} onClick={() => save(list.filter((x) => x !== v))}>
            <X size={11} aria-hidden="true" />
          </button>
        </span>
      ))}
      <input className="sim-input bp-value-new" aria-label={`New value of ${param.name}`} value={typed} placeholder="value"
        onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add() } }} />
      <button type="button" className="btn btn-small" onClick={add} aria-label={`${param.name}: add the value`}>
        <Plus size={12} aria-hidden="true" /> Add value
      </button>
      {waiting !== null && !param.choices && <span className="muted">add one more: a copy picks one of at least two</span>}
    </span>
  )
}
