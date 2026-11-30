import { useMemo, useState } from 'react'
import { MousePointerClick, Trash2 } from 'lucide-react'
import { airbridgesOf, isAirbridgeClass, linkAirbridges, placeAirbridges, removeAirbridges, routeLine, setParamOn, spanOption, stations, strayAirbridges } from '../utils/airbridges.js'

const STORE = 'qudes.layout.airbridges.v1'
// Lengths in µm. The panel has no sizes of its own: the spacing, end margin, overhang and the straight-stretch rule
// are the user's, and stay empty until set. A null maxShift means half the spacing.
const DEFAULTS = { component: '', spacing: null, margin: null, fitSpan: true, overhang: null, straight: true, minRun: null, clear: null, maxShift: null }

// The panel takes µm; the design and the airbridge helpers work in mm.
const UM_PER_MM = 1000

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) || '{}') }
  } catch {
    return { ...DEFAULTS }
  }
}

/** The number typed in a field, or null when the field is empty or not a number. */
const numberIn = (text) => {
  const value = Number(text)
  return text !== '' && Number.isFinite(value) ? value : null
}

function plural(count) {
  return count === 1 ? '' : 's'
}

/**
 * Places airbridges along a CPW route (Qiskit Metal).
 *
 * An airbridge class is put down along the route's centerline as built, `spacing` µm apart and no nearer an end than
 * `margin` µm. Each one is turned across the route. When the class has a `crossover_length`, the bridge is sized to
 * span the trace and its gaps. With "Prefer straight sections" the airbridges move off the bends onto straight
 * stretches, by at most the max move (half the spacing by default).
 *
 * Afterwards they are ordinary components in the component list and on the canvas. Each remembers its route, so it is
 * placed again, removed or selected with the route. The select buttons pick a route's or the chip's airbridges, which
 * are then moved, turned or removed like any selection in the Components tab (AirbridgeOptions sets one option on all
 * of them).
 *
 * @param {object} props
 * @param {object} props.doc the layout document.
 * @param {(doc: object) => void} props.setDoc replaces the layout document.
 * @param {{id: string, label: string}[]} props.routes the routes of the chip shown.
 * @param {string|null} props.routeId the route worked on (the open route, by default).
 * @param {(id: string|null) => void} props.onRoute picks the route worked on.
 * @param {object} props.design what the canvas shows, in that chip's frame.
 * @param {object[]} props.entries the library's components.
 * @param {string|null} props.chip the chip shown (null when the design has one chip).
 * @param {(instance: object) => string} props.chipOf the chip an instance is on.
 * @param {(ids: string[]) => void} props.onSelect selects those instances.
 */
export default function AirbridgePanel({ doc, setDoc, routes, routeId, onRoute, design, entries, chip, chipOf, onSelect }) {
  const [settings, setSettings] = useState(loadSettings)
  const shown = (value) => (value == null ? '' : String(value))
  const [text, setText] = useState(() => ({
    spacing: shown(settings.spacing),
    margin: shown(settings.margin),
    overhang: shown(settings.overhang),
    minRun: shown(settings.minRun),
    clear: shown(settings.clear),
    maxShift: shown(settings.maxShift),
  }))
  const [note, setNote] = useState(null)

  const classes = entries.filter((entry) => isAirbridgeClass(entry.name))
  const component = classes.some((c) => c.name === settings.component) ? settings.component : (classes[0]?.name ?? '')
  const entry = classes.find((c) => c.name === component)
  const hasSpan = (entry?.params ?? []).some((param) => param.name === 'crossover_length')

  const change = (patch) => {
    const next = { ...settings, ...patch }
    setSettings(next)
    try {
      localStorage.setItem(STORE, JSON.stringify(next))
    } catch {
      // Storage is unavailable: the settings last for this visit only.
    }
  }
  const typed = (key) => (event) => {
    setText({ ...text, [key]: event.target.value })
    const value = numberIn(event.target.value)
    if (value != null && value >= 0) change({ [key]: value })
    // An empty field is not set. For Max move that means half the spacing.
    else if (event.target.value.trim() === '') change({ [key]: null })
  }

  // what still has to be set before anything can be placed (no sizes of our own)
  const missing = [
    settings.spacing == null || !(settings.spacing > 0) ? 'the spacing' : null,
    settings.margin == null ? 'the end margin' : null,
    settings.straight && settings.minRun == null ? 'the shortest straight' : null,
    settings.straight && settings.clear == null ? 'the distance in from a straight\'s ends' : null,
    hasSpan && settings.fitSpan && settings.overhang == null ? 'the overhang' : null,
  ].filter(Boolean)
  const ready = missing.length === 0
  const route = routes.find((r) => r.id === routeId) ?? null
  const routeKey = route ? route.id : null
  const built = useMemo(() => (routeKey == null ? null : routeLine(design, routeKey)), [design, routeKey])
  const places = useMemo(
    () => {
      if (!built || !ready) return []
      return stations(built.line, {
        spacing: settings.spacing / UM_PER_MM,
        margin: settings.margin / UM_PER_MM,
        straight: settings.straight,
        minRun: settings.straight ? settings.minRun / UM_PER_MM : null,
        clear: settings.straight ? settings.clear / UM_PER_MM : null,
        maxShift: settings.maxShift == null ? null : settings.maxShift / UM_PER_MM,
      })
    },
    [built, ready, settings.spacing, settings.margin, settings.straight, settings.minRun, settings.clear, settings.maxShift],
  )
  const onRouteNow = route ? airbridgesOf(doc, route.id) : []
  // Airbridges over the route that are not linked to it (put down by hand or by the assistant) are offered a link.
  const strays = route ? strayAirbridges(doc, design, route.id, { chip, chipOf }) : []
  const onChip = airbridgesOf(doc).filter((instance) => !chip || chipOf(instance) === chip)

  const place = () => {
    let params = {}
    if (hasSpan && settings.fitSpan && built?.span) {
      params = { crossover_length: spanOption(built.span, settings.overhang / UM_PER_MM) }
    }
    const placed = placeAirbridges(doc, route.id, component, places, { params, chip })
    if (placed.error) {
      setNote(placed.error)
      return
    }
    setDoc(placed.doc)
    const spanNote = params.crossover_length ? `, each spanning ${params.crossover_length}` : ''
    setNote(`${placed.ids.length} airbridge${plural(placed.ids.length)} on ${route.id}${spanNote}.`)
  }

  const removeFromRoute = () => {
    setDoc(removeAirbridges(doc, route.id))
    setNote(null)
  }

  const linkStrays = () => {
    setDoc(linkAirbridges(doc, strays, route.id))
    setNote(`${strays.join(', ')} linked to ${route.id}.`)
  }

  return (
    <section aria-label="Airbridges" className="layout-airbridges">
      <h2>Airbridges</h2>
      {classes.length === 0 ? (
        <p className="muted">No airbridge class in the library (a component whose name has "airbridge" in it).</p>
      ) : (
        <>
          <div className="lp-row">
            <label className="lp-field">
              <span>Route</span>
              <select className="sim-input" aria-label="Airbridge route" value={route?.id ?? ''} onChange={(e) => onRoute(e.target.value || null)}>
                <option value="">pick a route…</option>
                {routes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="lp-field">
              <span>Class</span>
              <select className="sim-input" aria-label="Airbridge class" value={component} onChange={(e) => change({ component: e.target.value })}>
                {classes.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="lp-row">
            <label className="lp-field" title="Center to center, along the route's centerline (around its bends too)">
              <span>Spacing (µm)</span>
              <input className="sim-input" type="text" inputMode="decimal" aria-label="Airbridge spacing (µm)" value={text.spacing} onChange={typed('spacing')} />
            </label>
            <label className="lp-field" title="No airbridge nearer either end of the route than this; the row is centered, so both ends are left the same">
              <span>End margin (µm)</span>
              <input className="sim-input" type="text" inputMode="decimal" aria-label="Airbridge end margin (µm)" value={text.margin} onChange={typed('margin')} />
            </label>
          </div>
          <div className="lp-row">
            <label className="lp-field lp-check" title="The row first slides along the route (its spacing kept) to put the fewest on a bend; one still on a bend goes to the nearest straight stretch at least the Shortest straight long (the Distance in from its ends), moved by at most the Max move; with no straight that near it stays on the bend">
              <input type="checkbox" aria-label="Prefer straight sections" checked={settings.straight} onChange={(e) => change({ straight: e.target.checked })} />
              <span>Prefer straight sections</span>
            </label>
            <label className="lp-field" title="How far one may be moved off its even spacing to get off a bend (empty: half the spacing)">
              <span>Max move (µm)</span>
              <input className="sim-input" type="text" inputMode="decimal" aria-label="Airbridge max move (µm)" disabled={!settings.straight} placeholder={settings.spacing > 0 ? String(settings.spacing / 2) : ''} value={text.maxShift} onChange={typed('maxShift')} />
            </label>
          </div>
          {settings.straight && (
            <div className="lp-row">
              <label className="lp-field" title="The shortest straight stretch an airbridge may be moved onto (your process's rule)">
                <span>Shortest straight (µm)</span>
                <input className="sim-input" type="text" inputMode="decimal" aria-label="Airbridge shortest straight (µm)" value={text.minRun} onChange={typed('minRun')} />
              </label>
              <label className="lp-field" title="How far in from the ends of a straight stretch an airbridge must stand (your process's rule)">
                <span>Distance in from its ends (µm)</span>
                <input className="sim-input" type="text" inputMode="decimal" aria-label="Airbridge distance in from a straight's ends (µm)" value={text.clear} onChange={typed('clear')} />
              </label>
            </div>
          )}
          {hasSpan && (
            <div className="lp-row">
              <label className="lp-field lp-check" title="Sets each airbridge's crossover_length to the route's trace and both gaps, plus this much on each side">
                <input type="checkbox" aria-label="Span the trace and gaps" checked={settings.fitSpan} onChange={(e) => change({ fitSpan: e.target.checked })} />
                <span>Span the trace and gaps{built?.span ? ` (${(built.span * UM_PER_MM).toFixed(1)} µm)` : ''} +</span>
              </label>
              <label className="lp-field">
                <span>each side (µm)</span>
                <input className="sim-input" type="text" inputMode="decimal" aria-label="Airbridge overhang (µm)" disabled={!settings.fitSpan} value={text.overhang} onChange={typed('overhang')} />
              </label>
            </div>
          )}
          {route && !built && <p className="muted">{route.id} is not built yet (or is not a CPW route): its line comes from the build.</p>}
          {!ready && <p className="muted" role="note">Set {missing.join(', ')} to place airbridges: there are no sizes by default.</p>}
          <div className="layout-inspector-actions">
            <button type="button" className="btn btn-small btn-primary" disabled={!built || !places.length} onClick={place}
              title={onRouteNow.length ? `Takes ${route.id}'s ${onRouteNow.length} airbridges away and puts them down again` : 'Puts the airbridges down along the route'}>
              {onRouteNow.length ? 'Place again' : 'Place'}{built ? ` (${places.length})` : ''}
            </button>
            <button type="button" className="btn btn-small" disabled={!onRouteNow.length} onClick={() => onSelect(onRouteNow.map((i) => i.id))} title="Select this route's airbridges: move, turn or remove them together, or set an option on all of them">
              <MousePointerClick size={13} aria-hidden="true" /> Select ({onRouteNow.length})
            </button>
            <button type="button" className="btn btn-small btn-danger" disabled={!onRouteNow.length} aria-label="Remove the route's airbridges" onClick={removeFromRoute}>
              <Trash2 size={13} aria-hidden="true" /> {onRouteNow.length}
            </button>
          </div>
          {strays.length > 0 && (
            <div className="layout-inspector-actions">
              <span className="muted">{strays.length} airbridge{plural(strays.length)} over {route.id} {strays.length === 1 ? 'is' : 'are'} not linked to it.</span>
              <button type="button" className="btn btn-small" onClick={linkStrays}
                title="Link them to this route: they are selected, placed again and removed with it, as if this tool had put them down">
                Link {strays.length}
              </button>
            </div>
          )}
          {note && <p className="muted" role="status">{note}</p>}
        </>
      )}
      {onChip.length > 0 && (
        <div className="layout-inspector-actions">
          <button type="button" className="btn btn-small" onClick={() => onSelect(onChip.map((i) => i.id))} title="Select every airbridge on the chip shown">
            <MousePointerClick size={13} aria-hidden="true" /> Select all airbridges{chip ? ' on this chip' : ''} ({onChip.length})
          </button>
        </div>
      )}
    </section>
  )
}

/**
 * Sets one option on all the selected airbridges, inside the selection's box.
 *
 * The option list comes from the airbridges' class, so they must all be of one class.
 *
 * @param {object} props
 * @param {object} props.doc the layout document.
 * @param {(doc: object) => void} props.setDoc replaces the layout document.
 * @param {object[]} props.entries the library's components.
 * @param {string[]} props.ids the selected instance ids.
 * @returns {JSX.Element|null} nothing when no airbridge is selected.
 */
export function AirbridgeOptions({ doc, setDoc, entries, ids }) {
  const [bulk, setBulk] = useState({ param: '', value: '' })
  const chosen = doc.instances.filter((i) => ids.includes(i.id) && i.on_route)
  if (!chosen.length) return null
  const chosenClass = chosen.every((i) => i.component === chosen[0].component) ? chosen[0].component : null
  const chosenSpecs = entries.find((e) => e.name === chosenClass)?.params ?? []
  const bulkSpec = chosenSpecs.find((p) => p.name === bulk.param) ?? chosenSpecs[0] ?? null
  // An empty value sets the class's default.
  const valueOrDefault = () => bulk.value || String(bulkSpec.default ?? '')
  return (
    <div className="lp-row" role="group" aria-label="Set an option on the selected airbridges">
      {chosenClass && bulkSpec ? (
        <>
          <label className="lp-field">
            <span>Option</span>
            <select className="sim-input" aria-label="Airbridge option" value={bulkSpec.name} onChange={(e) => setBulk({ param: e.target.value, value: '' })}>
              {chosenSpecs.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="lp-field">
            <span>Value</span>
            {bulkSpec.choices ? (
              <select className="sim-input" aria-label="Airbridge option value" value={valueOrDefault()} onChange={(e) => setBulk({ param: bulkSpec.name, value: e.target.value })}>
                {bulkSpec.choices.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            ) : (
              <input className="sim-input" type="text" aria-label="Airbridge option value" placeholder={String(bulkSpec.default ?? '')} value={bulk.value} onChange={(e) => setBulk({ param: bulkSpec.name, value: e.target.value })} />
            )}
          </label>
          <button type="button" className="btn btn-small" onClick={() => setDoc(setParamOn(doc, chosen.map((i) => i.id), bulkSpec.name, valueOrDefault(), bulkSpec.default))}
            title="Sets it on every selected airbridge (empty: back to the class's default)">
            Set on {chosen.length} selected
          </button>
        </>
      ) : (
        <p className="muted">The selected airbridges are of different classes: select one class's to set an option on them.</p>
      )}
    </div>
  )
}
