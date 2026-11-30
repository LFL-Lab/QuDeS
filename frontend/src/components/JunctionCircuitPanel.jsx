import { useEffect, useRef, useState } from 'react'
import {
  JUNCTION_FIELDS, PAD_FIELDS, TRIANGLE_FIELDS, cutoutText, flipJunction, flipPad, isSet, itemOf, missingOf, missingSettings,
  padSizesOf, parseCutout, removeItem, specOf, updateItem,
} from '../utils/junctionCircuit.js'

// Labels of the junction and pad size fields.
const JUNCTION_LABELS = { width: 'Finger width', finger_length: 'Finger length', taper_length: 'Taper length', gap: 'Gap' }
const PAD_LABELS = { inset: 'inset', back: 'back', side: 'side', shift: 'shift' }
const MODES = [['select', 'Select'], ['pad', 'Pads'], ['wire', 'Wires'], ['junction', 'Junctions']]
const SIDES = ['both', 'island', 'ground', 'none']
const CUTOUT_HINT = 'none, or points u,v (µm): 0,-a -b,-a -b,a 0,a'

/**
 * A number box that keeps the text while it is typed and sends each valid number.
 *
 * An empty box sends undefined. With `positive`, only numbers above 0 are sent. With `missing`, the box is marked as
 * still to be set.
 */
function NumberBox({ label, value, onValue, positive = false, missing = false }) {
  const [text, setText] = useState(null)
  const sent = useRef(value)
  useEffect(() => {
    // The value changed another way (the canvas, undo): show it instead of the typed text.
    if (value !== sent.current) setText(null)
    sent.current = value
  }, [value])
  const shown = text ?? (value === undefined || value === null ? '' : String(value))
  return (
    <label className="lp-field">
      <span className="lp-name">{label}</span>
      <input
        className={`sim-input${missing ? ' invalid' : ''}`}
        type="text"
        inputMode="decimal"
        aria-label={label}
        aria-invalid={missing || undefined}
        value={shown}
        placeholder={missing ? 'set it' : undefined}
        onChange={(e) => {
          setText(e.target.value)
          const t = e.target.value.trim()
          const v = t === '' ? undefined : Number(t)
          if (v !== undefined && !(Number.isFinite(v) && (!positive || v > 0))) return
          sent.current = v
          onValue(v)
        }}
        onBlur={() => setText(null)}
      />
    </label>
  )
}

/**
 * A cut-out typed as text: 'none' or its points.
 *
 * Once the text reads, it sends the ring, 'none', or undefined when the box is emptied.
 */
function CutoutBox({ label, value, onValue, missing = false }) {
  const [text, setText] = useState(null)
  const shown = text ?? cutoutText(value)
  const err = text !== null ? parseCutout(text).error : null
  return (
    <label className="lp-field lp-wide">
      <span className="lp-name">{label}</span>
      <input
        className={`sim-input${missing || err ? ' invalid' : ''}`}
        type="text"
        aria-label={label}
        aria-invalid={missing || Boolean(err) || undefined}
        value={shown}
        placeholder={CUTOUT_HINT}
        title={err ?? 'The cut-out in the pad\'s frame: u out of the metal into the gap, v along the edge; its open side on the edge (u = 0)'}
        onChange={(e) => {
          setText(e.target.value)
          const { value: ring, error } = parseCutout(e.target.value)
          if (!error) onValue(ring ?? undefined)
        }}
        onBlur={() => setText(null)}
      />
      {err && <small className="lp-error">{err}</small>}
    </label>
  )
}

/** What is still to be set, after `what`, or nothing when the list is empty. */
const Missing = ({ what, list }) => (list.length ? <small className="lp-error" role="status">{what} Set these first: {list.join(', ')}.</small> : null)

/** Wraps a NumberBox handler so that an emptied box (undefined) changes nothing. */
const ifNumber = (handler) => (value) => {
  if (value !== undefined) handler(value)
}

/**
 * The Design tab's panel for a JunctionCircuit instance.
 *
 * The component is the app's own part, backend/services/layout/metal_internal/junction_circuit.py. Its template is
 * picked here, and a template's settings are edited as fields in micrometers. They are all empty until the user sets
 * them: the missing ones are marked and listed, and the circuit is not built until they are set. The pads' cut-out is
 * 'none' or a polygon the user types as points u,v in each pad's frame (u out of the metal into the gap, v along the
 * edge), and the triangles are 'none' or on the pads named, with their sizes.
 *
 * "Convert to custom" copies the circuit the build drew into the spec and makes the template custom, so it can be
 * edited by hand. A custom circuit is edited on the canvas (the circuit editor in LayoutCanvas, with the modes Select,
 * Pads, Wires and Junctions); this panel holds the sizes of the next wire, junction and pad, and the fields of the
 * picked pad, wire or junction. No size is filled in.
 *
 * @param {object} props
 * @param {object} props.inst the instance; its `params` hold template, settings and spec.
 * @param {object} props.entry the library entry of the component, with its param specs.
 * @param {object|null} props.info the build's report on the instance; its `spec` is the circuit as built.
 * @param {(patch: object) => void} props.setParams changes the instance's parameters.
 * @param {object|null} props.draw the canvas editor state: { id, mode, picked }.
 * @param {(draw: object|null) => void} props.onDraw changes it, or stops editing.
 * @param {{wireWidth: number, junction: object, pad: object}} props.tool the sizes of the next wire, junction and pad,
 *   µm.
 * @param {(tool: object) => void} props.onTool changes them.
 */
export default function JunctionCircuitPanel({ inst, entry, info, setParams, draw, onDraw, tool, onTool }) {
  const params = Object.fromEntries((entry?.params ?? []).map((p) => [p.name, p]))
  const choices = params.template?.choices ?? ['single', 'squid', 'custom']
  const template = String(inst.params.template ?? params.template?.default ?? 'single').toLowerCase()
  const settings = inst.params.settings && typeof inst.params.settings === 'object' ? inst.params.settings : {}
  const keys = params.settings?.template_defaults?.[template] ?? null
  const all = keys ? Object.fromEntries(Object.keys(keys).map((k) => [k, settings[k] ?? null])) : null
  const missing = all ? missingSettings(all) : []
  const spec = specOf(inst.params.spec)
  const drawing = draw?.id === inst.id
  const picked = drawing ? draw.picked : null
  const item = itemOf(spec, picked)
  const setSpec = (next, pickedNext = picked) => {
    setParams({ spec: next })
    if (drawing) onDraw({ ...draw, picked: pickedNext })
  }
  // What the next wire, junction and pad still need.
  const needs = {
    wire: isSet(tool.wireWidth) ? [] : ['new wire width'],
    junction: missingOf(tool.junction, JUNCTION_FIELDS).map((k) => `new junction ${JUNCTION_LABELS[k].toLowerCase()}`),
    pad: padSizesOf(tool.pad).missing.map((k) => `new pad ${k}`),
  }

  function setTemplate(name) {
    // Settings the new template does not have are dropped, because the circuit would not build with them.
    const keep = params.settings?.template_defaults?.[name]
    const kept = keep ? Object.fromEntries(Object.entries(settings).filter(([k]) => k in keep)) : settings
    setParams({ template: name, settings: Object.keys(kept).length ? kept : undefined })
  }
  function setSetting(key, value) {
    const next = { ...settings }
    if (value === undefined || value === '') delete next[key]
    else next[key] = value
    setParams({ settings: Object.keys(next).length ? next : undefined })
  }
  function convert() {
    if (!info?.spec) return
    setParams({ template: 'custom', settings: undefined, spec: info.spec })
  }
  const setPadTool = (patch) => onTool({ ...tool, pad: { ...(tool.pad ?? {}), ...patch } })

  return (
    <div className="lp-jcircuit" role="group" aria-label={`Junction circuit ${inst.id}`}>
      <label className="lp-field">
        <span className="lp-name">Template</span>
        <select className="sim-input" aria-label="Template" value={template} onChange={(e) => setTemplate(e.target.value)}>
          {choices.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      {template !== 'custom' && (
        <>
          <small className="muted">
            The {template} template&apos;s settings, in micrometers: nothing is filled in, set every one (the triangle&apos;s sizes only when
            the pads have a triangle). The cut-out is none, or its points u,v in the pad&apos;s frame. Convert to custom copies the circuit as
            built into the hand-drawn spec, to edit it pad by pad, wire by wire.
          </small>
          <Missing what="The circuit is not built yet." list={missing} />
          <button type="button" className="btn btn-small" disabled={!info?.spec?.pads?.length && !info?.spec?.wires?.length} title={info?.spec ? undefined : 'Build the circuit first'} onClick={convert}>
            Convert to custom
          </button>
          {all && (
            <div className="lp-grid">
              {Object.keys(all).map((key) => {
                const miss = missing.includes(key)
                if (key === 'triangle_sides') {
                  return (
                    <label key={key} className="lp-field">
                      <span className="lp-name">{key}</span>
                      <select className={`sim-input${miss ? ' invalid' : ''}`} aria-label={key} aria-invalid={miss || undefined}
                        value={settings[key] ?? ''} onChange={(e) => setSetting(key, e.target.value || undefined)}>
                        <option value="">(choose)</option>
                        {SIDES.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </label>
                  )
                }
                if (key === 'cutout') return <CutoutBox key={key} label="cutout" value={settings[key]} missing={miss} onValue={(v) => setSetting(key, v)} />
                return <NumberBox key={key} label={key} value={settings[key]} missing={miss} onValue={(v) => setSetting(key, v)} />
              })}
            </div>
          )}
        </>
      )}
      {template === 'custom' && (
        <>
          <small className="muted">
            Drawn by hand: {spec.pads.length} pad{spec.pads.length === 1 ? '' : 's'}, {spec.wires.length} wire{spec.wires.length === 1 ? '' : 's'},{' '}
            {spec.junctions.length} junction{spec.junctions.length === 1 ? '' : 's'}. Set the sizes of the next wire, junction or pad, pick a mode
            and click on the chip; the spec below is the same circuit as JSON.
          </small>
          <div className="lc-row" role="group" aria-label="Circuit editor mode">
            {MODES.map(([m, label]) => {
              const need = needs[m] ?? []
              return (
                <button
                  key={m}
                  type="button"
                  className={`btn btn-small${drawing && draw.mode === m ? ' btn-primary' : ''}`}
                  aria-pressed={Boolean(drawing && draw.mode === m)}
                  disabled={need.length > 0}
                  title={need.length ? `Set these first: ${need.join(', ')}` : undefined}
                  onClick={() => onDraw(drawing && draw.mode === m ? null : { id: inst.id, mode: m, picked })}
                >
                  {label}
                </button>
              )
            })}
          </div>
          <div className="lp-grid">
            <NumberBox label="New wire width (µm)" value={tool.wireWidth} positive missing={needs.wire.length > 0} onValue={(v) => onTool({ ...tool, wireWidth: v })} />
            {JUNCTION_FIELDS.map((k) => (
              <NumberBox key={k} label={`New junction ${JUNCTION_LABELS[k].toLowerCase()} (µm)`} value={tool.junction?.[k]} positive
                missing={!isSet(tool.junction?.[k])} onValue={(v) => onTool({ ...tool, junction: { ...tool.junction, [k]: v } })} />
            ))}
            {PAD_FIELDS.map((k) => (
              <NumberBox key={k} label={`New pad ${PAD_LABELS[k]} (µm)`} value={tool.pad?.[k]}
                missing={!isSet(tool.pad?.[k])} onValue={(v) => setPadTool({ [k]: v })} />
            ))}
            <CutoutBox label="New pad cutout" value={parseCutout(tool.pad?.cutout).value ?? undefined} missing={parseCutout(tool.pad?.cutout).value === null}
              onValue={(v) => setPadTool({ cutout: cutoutText(v) })} />
            {TRIANGLE_FIELDS.map((k) => (
              <NumberBox key={k} label={`New pad triangle ${k} (µm${k === 'overlap' ? '²' : ''})`} value={tool.pad?.triangle?.[k]}
                onValue={(v) => setPadTool({ triangle: { ...(tool.pad?.triangle ?? {}), [k]: v } })} />
            ))}
          </div>
          <small className="muted">A new pad&apos;s triangle is optional: leave its four fields empty for none.</small>
          {Object.entries(needs).map(([m, list]) => <Missing key={m} what={`${{ wire: 'Wires', junction: 'Junctions', pad: 'Pads' }[m]}:`} list={list} />)}
          {item && (
            <div key={`${picked.type}.${item.id}`} className="lp-jcircuit-item" role="group" aria-label={`Picked ${picked.type} ${item.id}`}>
              <strong>{{ pad: 'Pad', wire: 'Wire', junction: 'Junction' }[picked.type]} {item.id}</strong>
              <div className="lp-grid">
                {picked.type === 'wire' && (
                  <NumberBox label="Wire width (µm)" value={item.width} positive missing={!isSet(item.width)} onValue={ifNumber((v) => setSpec(updateItem(spec, picked, { width: v })))} />
                )}
                {picked.type === 'junction' && JUNCTION_FIELDS.map((k) => (
                  <NumberBox key={k} label={`${JUNCTION_LABELS[k]} (µm)`} value={item[k]} positive missing={!isSet(item[k])}
                    onValue={(v) => setSpec(updateItem(spec, picked, { [k]: v }))} />
                ))}
                {picked.type === 'pad' && (
                  <>
                    <NumberBox label="Pad x (µm)" value={item.at?.[0]} onValue={ifNumber((v) => setSpec(updateItem(spec, picked, { at: [v, item.at?.[1] ?? 0] })))} />
                    <NumberBox label="Pad y (µm)" value={item.at?.[1]} onValue={ifNumber((v) => setSpec(updateItem(spec, picked, { at: [item.at?.[0] ?? 0, v] })))} />
                    <NumberBox label="Pad direction (°)" value={item.dir} onValue={ifNumber((v) => setSpec(updateItem(spec, picked, { dir: v })))} />
                    {PAD_FIELDS.map((k) => (
                      <NumberBox key={k} label={`Pad ${PAD_LABELS[k]} (µm)`} value={item[k]} missing={!isSet(item[k])}
                        onValue={(v) => setSpec(updateItem(spec, picked, { [k]: v }))} />
                    ))}
                    <CutoutBox label="Pad cutout" value={item.cutout ?? 'none'} onValue={(v) => setSpec(updateItem(spec, picked, { cutout: Array.isArray(v) ? v : null }))} />
                    {TRIANGLE_FIELDS.map((k) => (
                      <NumberBox key={k} label={`Pad triangle ${k} (µm${k === 'overlap' ? '²' : ''})`} value={item.triangle?.[k]}
                        missing={Boolean(item.triangle) && !isSet(item.triangle[k])}
                        onValue={(v) => {
                          const triangle = { ...(item.triangle ?? {}), [k]: v }
                          const hasTriangle = TRIANGLE_FIELDS.some((f) => isSet(triangle[f]))
                          setSpec(updateItem(spec, picked, { triangle: hasTriangle ? triangle : null }))
                        }} />
                    ))}
                  </>
                )}
              </div>
              <div className="lc-row">
                {picked.type === 'junction' && <button type="button" className="btn btn-small" onClick={() => setSpec(flipJunction(spec, item.id))}>Flip</button>}
                {picked.type === 'pad' && <button type="button" className="btn btn-small" onClick={() => setSpec(flipPad(spec, item.id))}>Turn round</button>}
                <button type="button" className="btn btn-small" onClick={() => setSpec(removeItem(spec, picked), null)}>
                  Delete {picked.type}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
