import { useState } from 'react'
import { layerLabel } from '../../gdsfab/layers.js'
import { partOf } from '../../gdsfab/circuitEdit.js'
import { useOpenWhile } from '../JunctionPanel.jsx'
import {
  JUNCTION_FIELDS, MEASURED, PAD_FIELDS, TRIANGLE_FIELDS, cutoutText, isSet, missingOf, padSizesOf, parseCutout, templateMissing,
} from '../../utils/junctionCircuit.js'

// Junction directions in degrees, named by where the island lies.
const DIRECTIONS = [[0, 'Island left, ground right'], [180, 'Island right, ground left'], [90, 'Island below, ground above'], [270, 'Island above, ground below']]
// Directions a new pad points, in degrees.
const PAD_DIRS = [[0, 'into the gap to the right'], [180, 'to the left'], [90, 'up'], [270, 'down']]
const EDIT_TOOLS = [['move', 'Move / pick'], ['wire', 'Add wire'], ['junction', 'Add junction'], ['pad', 'Add pad']]
const TRIANGLE_SIDE_CHOICES = ['both', 'island', 'ground', 'none']
// An example cut-out, shown as the field's placeholder.
const CUTOUT_HINT = 'none, or points u,v (µm): 0,-a -b,-a -b,a 0,a'
const label = (k) => k.replace(/_/g, ' ')

/**
 * A labeled number box for one size, in um, marked when it still has to be set.
 *
 * A `positive` box passes on an emptied box or a number above 0, and shows a 0 or a negative number as invalid
 * without passing it on.
 */
function Num({ name, value, onChange, step = 'any', missing = false, positive = false }) {
  const [text, setText] = useState(null)
  const shown = text ?? value ?? ''
  const bad = positive && text !== null && text !== '' && !(Number(text) > 0)
  const flagged = missing || bad
  return (
    <label className="gf-inline">{label(name)}
      <input className={'gf-in narrow' + (flagged ? ' invalid' : '')} type="number" step={step} value={shown} aria-invalid={flagged || undefined}
        placeholder={missing ? 'set it' : undefined} aria-label={label(name)}
        title={bad ? 'Must be above 0' : undefined}
        onChange={(e) => {
          const v = e.target.value
          setText(v)
          if (!positive || v === '' || Number(v) > 0) onChange(v)
        }} onBlur={() => setText(null)} />
    </label>
  )
}

/**
 * A pad's cut-out as text: 'none' or its points u,v.
 *
 * The points are in um in the pad's frame: u out of the metal into the gap, v along the edge. `value` is what is
 * stored (text, a ring, 'none' or nothing); `onChange` gets the text as typed, once it parses.
 */
function Cutout({ name, value, onChange, missing = false }) {
  const [text, setText] = useState(null)
  const shown = text ?? (Array.isArray(value) || value === 'none' ? cutoutText(value) : (value ?? ''))
  const err = parseCutout(shown).error
  return (
    <label className="gf-field">{name}
      <input className={'gf-in' + (missing || err ? ' invalid' : '')} value={shown} placeholder={CUTOUT_HINT} aria-label={name}
        aria-invalid={missing || Boolean(err) || undefined} title={err ?? 'In the pad\'s frame: u out of the metal into the gap, v along the edge; its open side on the edge (u = 0)'}
        onChange={(e) => {
          setText(e.target.value)
          if (!parseCutout(e.target.value).error) onChange(e.target.value)
        }} onBlur={() => setText(null)} />
      {err && <span className="gf-error">{err}</span>}
    </label>
  )
}

/** The list of what is still to be set, or nothing when the list is empty. */
const Missing = ({ list }) => (list.length ? <p className="gf-error" role="status">Set these first: {list.join(', ')}.</p> : null)

/**
 * The Junction tool's panel in GDS 4 Fab.
 *
 * A junction circuit, from `backend/services/jj_circuit.py`, is pads on metal edges, wires of their own widths and
 * junctions on the wires. Templates draw the usual ones (a single junction, a two-pad SQUID), and any of them can be
 * edited by hand. No size is built in: every size is the user's.
 *
 * The setup picks the base metal (the cut-outs), the junction and device layers, the direction (where the island is)
 * and the template with its settings. The settings are all empty until set; the missing ones are marked and listed,
 * and a click in a gap is refused until they are set. The pads' cut-out is none or a polygon given as points u,v in
 * each pad's frame, and the triangles are none or on the pads named, with their sizes. A click in a gap shows the
 * template there, not yet in the layout.
 *
 * While a junction is shown (`draft`), its handles can be dragged, and wires, junctions on a wire and pads can be
 * added, each with the sizes set here; a picked part can be resized, flipped or deleted. Adding it to the layout is
 * one Undo step, and a template changed by hand stays a hand-drawn circuit from then on. The junctions already in the
 * cell can be edited again, which replaces the old one when the edit is added, or deleted.
 *
 * @param {object} props
 * @param {object} props.jj Setup: `{ metal, jj_layer, device, device_layer, angle, template, settings }`, where
 *   `settings` maps a template name to its `{ key: value }`.
 * @param {Array<{key: string}>} props.layers Layers of the library.
 * @param {object} props.templates Templates by name, each with `label` and its `settings`.
 * @param {(jj: object) => void} props.onChange Updates the setup.
 * @param {object|null} props.draft The junction being edited: `{ spec, template, settings, replace, tool, selected,
 *   wireWidth, jjSizes, padSizes, padDir, busy }`, or null.
 * @param {(patch: object) => void} props.onDraft Updates the draft.
 * @param {(key: string, value: *) => void} props.onSetting Changes one template setting.
 * @param {() => void} props.onAdd Adds the draft to the layout.
 * @param {() => void} props.onCancel Drops the draft.
 * @param {(kind: string, id: string, key: string, value: *) => void} props.onPart Changes a size of a part.
 * @param {(selected: *) => void} props.onDeletePart Deletes the selected part.
 * @param {(id: string) => void} props.onFlip Flips a junction.
 * @param {Array<object>} [props.circuits] Junction circuits already drawn in this cell.
 * @param {(circuit: object) => void} props.onEdit Opens a drawn circuit for editing.
 * @param {(circuit: object) => void} props.onDelete Deletes a drawn circuit.
 * @param {(circuit: object) => void} props.onZoom Shows a drawn circuit in the canvas.
 * @param {boolean} [props.busy] True while an edit runs.
 * @returns {JSX.Element} The panel.
 */
export default function JunctionPanel({
  jj, layers, templates, onChange, draft, onDraft, onSetting, onAdd, onCancel, onPart, onDeletePart, onFlip,
  circuits = [], onEdit, onDelete, onZoom, busy = false,
}) {
  const set = (patch) => onChange({ ...jj, ...patch })
  const tpl = templates?.[jj.template]
  const given = jj.settings?.[jj.template] || {}
  const keys = Object.keys(tpl?.settings || {})
  const missing = templateMissing(keys, given, MEASURED)
  const [sizesOpen, onSizesToggle] = useOpenWhile(missing.length > 0)
  const sel = draft && partOf(draft.spec, draft.selected)
  const custom = draft && draft.template === 'custom'
  const padFields = draft?.padSizes || {}
  // What each edit tool still needs before a click adds a part.
  const needs = draft ? {
    wire: isSet(draft.wireWidth) ? [] : ['new wire width'],
    junction: missingOf(draft.jjSizes, JUNCTION_FIELDS).map((k) => (k === 'width' ? 'finger width' : label(k))),
    pad: padSizesOf(padFields).missing,
  } : {}
  const setPad = (patch) => onDraft({ padSizes: { ...padFields, ...patch } })

  const settingField = (k) => {
    const miss = missing.includes(k)
    if (k === 'triangle_sides') {
      return (
        <label key={k} className="gf-inline">{label(k)}
          <select className={'gf-in' + (miss ? ' invalid' : '')} value={given[k] ?? ''} onChange={(e) => onSetting(k, e.target.value)} aria-label={label(k)} aria-invalid={miss || undefined}>
            <option value="">(choose)</option>
            {TRIANGLE_SIDE_CHOICES.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
      )
    }
    if (k === 'cutout') return <Cutout key={k} name="cutout" value={given[k]} missing={miss} onChange={(v) => onSetting(k, v)} />
    return <Num key={k} name={k} value={given[k]} missing={miss} onChange={(v) => onSetting(k, v)} />
  }
  return (
    <section className="gf-panel" aria-label="Junction">
      <div className="gf-panel-head"><h3>Junction</h3></div>
      {!draft && (
        <p className="muted gf-library-note">
          {missing.length ? 'Set the template\'s sizes first (nothing is filled in), then click in a gap between metal edges.'
            : 'Click in a gap between metal edges: the template is shown there, then edit it and add it to the layout.'}
        </p>
      )}
      <label className="gf-field">Base metal (the cut-outs)
        <select className="gf-in" value={jj.metal} onChange={(e) => set({ metal: e.target.value })} aria-label="Base metal layer">
          <option value="">(choose)</option>
          {layers.map((l) => <option key={l.key} value={l.key}>{layerLabel(l)}</option>)}
        </select>
      </label>
      <div className="gf-row">
        <label className="gf-inline">Junction layer
          <input className="gf-in narrow" value={jj.jj_layer} onChange={(e) => set({ jj_layer: e.target.value })} aria-label="Junction layer" />
        </label>
        <label className="gf-check"><input type="checkbox" checked={jj.device} onChange={(e) => set({ device: e.target.checked })} /> Device on</label>
        <input className="gf-in narrow" value={jj.device_layer} disabled={!jj.device} onChange={(e) => set({ device_layer: e.target.value })} aria-label="Device layer" />
      </div>
      <label className="gf-field">Direction
        <select className="gf-in" value={jj.angle} onChange={(e) => set({ angle: Number(e.target.value) })} aria-label="Junction direction">
          {DIRECTIONS.map(([a, name]) => <option key={a} value={a}>{name}</option>)}
        </select>
      </label>
      <label className="gf-field">Template
        <select className="gf-in" value={jj.template} onChange={(e) => set({ template: e.target.value })} aria-label="Junction template">
          {Object.entries(templates || {}).map(([k, t]) => <option key={k} value={k}>{t.label}</option>)}
        </select>
      </label>
      {tpl && (
        <details className="gf-jj-sizes" open={sizesOpen && !custom} onToggle={onSizesToggle}>
          <summary>Template settings (um){custom ? ' - not used: this junction is edited by hand' : ''}</summary>
          {!custom && <Missing list={missing} />}
          <div className="gf-jj-group">
            {keys.filter((k) => !MEASURED.includes(k)).map(settingField)}
          </div>
          <p className="muted gf-library-note">The gap&apos;s two edges are found from the click. The cut-out is in each pad&apos;s frame: u out of the metal into the gap, v along the edge.</p>
        </details>
      )}

      {draft && (
        <div className="gf-jj-edit" aria-label="Junction being edited">
          <h4>{draft.replace ? 'Editing a drawn junction' : 'New junction'} ({custom ? 'drawn by hand' : templates?.[draft.template]?.label || draft.template})</h4>
          <div className="gf-row" role="radiogroup" aria-label="Edit tool">
            {EDIT_TOOLS.map(([id, name]) => (
              <button key={id} type="button" className={'gf-btn' + (draft.tool === id ? ' on' : '')} aria-pressed={draft.tool === id} onClick={() => onDraft({ tool: id })}>{name}</button>
            ))}
          </div>
          {draft.tool === 'wire' && (
            <div className="gf-row"><Num name="new wire width" positive value={draft.wireWidth} missing={needs.wire.length > 0} onChange={(v) => onDraft({ wireWidth: v })} />
              <span className="muted">click its points, Enter or double-click finishes</span></div>
          )}
          {draft.tool === 'junction' && (
            <div className="gf-row">
              {JUNCTION_FIELDS.map((k) => <Num key={k} name={k === 'width' ? 'finger width' : k} value={draft.jjSizes?.[k]} positive missing={!isSet(draft.jjSizes?.[k])}
                onChange={(x) => onDraft({ jjSizes: { ...draft.jjSizes, [k]: x } })} />)}
              <span className="muted">click on a wire</span>
            </div>
          )}
          {draft.tool === 'pad' && (
            <div className="gf-jj-group" aria-label="New pad">
              <label className="gf-inline">New pad points
                <select className="gf-in" value={draft.padDir} onChange={(e) => onDraft({ padDir: Number(e.target.value) })} aria-label="New pad direction">
                  {PAD_DIRS.map(([a, n]) => <option key={a} value={a}>{n}</option>)}
                </select>
              </label>
              {PAD_FIELDS.map((k) => <Num key={k} name={`pad ${k}`} value={padFields[k]} missing={!isSet(padFields[k])} onChange={(v) => setPad({ [k]: v })} />)}
              <Cutout name="pad cutout" value={padFields.cutout} missing={parseCutout(padFields.cutout).value === null} onChange={(v) => setPad({ cutout: v })} />
              {TRIANGLE_FIELDS.map((k) => <Num key={k} name={`pad triangle ${k}`} value={padFields.triangle?.[k]}
                onChange={(v) => setPad({ triangle: { ...(padFields.triangle || {}), [k]: v } })} />)}
              <span className="muted">the triangle is optional (all four empty: none); click on the metal edge, where the cut-out&apos;s open side goes</span>
            </div>
          )}
          {needs[draft.tool]?.length > 0 && <Missing list={needs[draft.tool]} />}
          {sel?.part && (
            <fieldset className="gf-jj-group" aria-label="Selected part">
              <legend>{sel.kind} {sel.id}</legend>
              {sel.kind === 'wire' && <Num name="width" positive value={sel.part.width} onChange={(v) => onPart('wire', sel.id, 'width', v)} />}
              {sel.kind === 'junction' && JUNCTION_FIELDS.map((k) => (
                <Num key={k} name={k === 'width' ? 'finger width' : k} value={sel.part[k]} positive onChange={(v) => onPart('junction', sel.id, k, v)} />
              ))}
              {sel.kind === 'pad' && (
                <>
                  {[...PAD_FIELDS, 'dir'].map((k) => (
                    <Num key={k} name={k} value={sel.part[k]} missing={k !== 'dir' && !isSet(sel.part[k])} onChange={(v) => onPart('pad', sel.id, k, v)} />
                  ))}
                  <Cutout key={`cut-${sel.id}`} name="cutout" value={sel.part.cutout || 'none'} onChange={(v) => {
                    const r = parseCutout(v).value
                    onPart('pad', sel.id, 'cutout', Array.isArray(r) ? r : null)
                  }} />
                  {TRIANGLE_FIELDS.map((k) => (
                    <Num key={k} name={`triangle ${k}`} value={sel.part.triangle?.[k]} missing={Boolean(sel.part.triangle) && !isSet(sel.part.triangle[k])}
                      onChange={(v) => {
                        const tri = { ...(sel.part.triangle || {}), [k]: v === '' ? undefined : Number(v) }
                        onPart('pad', sel.id, 'triangle', TRIANGLE_FIELDS.some((f) => isSet(tri[f])) ? tri : null)
                      }} />
                  ))}
                </>
              )}
              <div className="gf-row">
                {sel.kind === 'junction' && <button type="button" className="gf-btn" onClick={() => onFlip(sel.id)}>Flip</button>}
                <button type="button" className="gf-btn" onClick={() => onDeletePart(draft.selected)}>Delete {sel.kind}</button>
              </div>
            </fieldset>
          )}
          <div className="gf-row">
            <button type="button" className="gf-btn primary" disabled={busy || draft.busy} onClick={onAdd}>{draft.replace ? 'Save the junction' : 'Add to layout'}</button>
            <button type="button" className="gf-btn" onClick={onCancel}>Cancel</button>
          </div>
        </div>
      )}

      {circuits.length > 0 && (
        <div className="gf-jj-list" aria-label="Junctions in this cell">
          <h4>Junctions in this cell</h4>
          {circuits.map((c) => (
            <div key={c.id} className="gf-row">
              <span>{c.name} <span className="muted">({templates?.[c.template]?.label || (c.template === 'custom' ? 'drawn by hand' : c.template)})</span></span>
              <button type="button" className="gf-btn" onClick={() => onZoom(c)} aria-label={`Show ${c.name}`}>Show</button>
              <button type="button" className="gf-btn" disabled={busy || !!draft} onClick={() => onEdit(c)} aria-label={`Edit ${c.name}`}>Edit</button>
              <button type="button" className="gf-btn" disabled={busy || !!draft} onClick={() => onDelete(c)} aria-label={`Delete ${c.name}`}>Delete</button>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
