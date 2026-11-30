import { useEffect, useMemo, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { api } from '../../api/client.js'
import { apiErrorText } from '../../api/errors.js'
import MeshViewer from '../MeshViewer.jsx'
import { useDarkTheme } from '../../hooks/useThemeChange.js'
import { fmt, MESH_PICKS, objectColor, objectKind, readableOn } from '../../utils/results.js'

// Number of objects ticked when the tab opens.
const DEFAULT_SHOWN = 8
// Above this many triangles MeshViewer draws a wireframe even in solid mode.
const SOLID_MAX_TRIANGLES = 60000
const MIN_Z_STRETCH = 0.1
const VIEW_PRESETS = ['top', 'iso', 'front', 'side']
const STYLES = [
  ['wire', 'Wireframe'],
  ['solid', 'Solid'],
]

/** Tooltip of an object in the list: its export error, or why it has no mesh. */
function objectTitle(o) {
  if (o.error) return o.error
  if (o.skipped) return 'A line or wire: it has no surface to mesh-plot'
  return ''
}

/** Short note after an object's name: its triangle count, or why it has no mesh. */
function objectCountText(o) {
  if (o.file) return `${fmt(o.triangles, 6)} tri`
  if (o.skipped) return 'no surface'
  return 'failed'
}

/**
 * The mesh of the objects the user ticks, drawn natively.
 *
 * Each object's mesh is a separate export file, fetched the first time the object is ticked. The vacuum (air) box is
 * exported but starts unticked because it would dwarf the chip.
 *
 * @param {object} props
 * @param {string} props.aedtPath Path of the AEDT project.
 * @param {string} props.design Design name in the project.
 * @param {string} props.setup Setup name.
 * @param {object} props.data The setup's results, with `mesh` holding `objects` and `units`.
 * @returns {JSX.Element} The tab content.
 */
export default function MeshTab({ aedtPath, design, setup, data }) {
  const all = useMemo(() => data.mesh?.objects || [], [data])
  const meshed = useMemo(() => all.filter((o) => o.file), [all])
  const [checked, setChecked] = useState(
    () => new Set(meshed.filter((o) => objectKind(o) !== 'vacuum').slice(0, DEFAULT_SHOWN).map((o) => o.name)),
  )
  const [loaded, setLoaded] = useState({}) // name -> { vertices, triangles, bbox }
  const [loading, setLoading] = useState(() => new Set())
  const [failed, setFailed] = useState({})
  const [filter, setFilter] = useState('')
  const [mode, setMode] = useState('wire')
  const dark = useDarkTheme()
  const [zStretch, setZStretch] = useState(1)
  const [preset, setPreset] = useState('iso')
  const [presetKey, setPresetKey] = useState(0)
  const requested = useRef(new Set())

  useEffect(() => {
    for (const name of checked) {
      if (requested.current.has(name)) continue
      requested.current.add(name)
      setLoading((l) => new Set(l).add(name))
      api.results
        .mesh(aedtPath, design, setup, name)
        .then((m) => setLoaded((cur) => ({ ...cur, [name]: m })))
        .catch((err) => setFailed((cur) => ({ ...cur, [name]: apiErrorText(err) })))
        .finally(() =>
          setLoading((l) => {
            const next = new Set(l)
            next.delete(name)
            return next
          }),
        )
    }
  }, [checked, aedtPath, design, setup])

  if (!data.mesh) return <p className="muted">No mesh was exported for this setup.</p>

  // Each object keeps its AEDT color, made readable on the view's background. The list's swatches match the lines.
  const colorOf = (o) => readableOn(objectColor(o, all.indexOf(o)), dark)

  const shownObjects = meshed
    .filter((o) => checked.has(o.name) && loaded[o.name])
    .map((o) => ({ ...o, ...loaded[o.name], color: colorOf(o) }))
  const materials = [...new Set(all.map((o) => o.material || 'unknown'))].sort()
  const visibleList = all.filter((o) => o.name.toLowerCase().includes(filter.trim().toLowerCase()))
  const triangles = shownObjects.reduce((a, o) => a + o.triangles.length / 3, 0)

  function setMany(names, on) {
    setChecked((c) => {
      const next = new Set(c)
      for (const n of names) {
        if (on) next.add(n)
        else next.delete(n)
      }
      return next
    })
  }

  // Every request counts, even for the preset already shown, so the viewer turns back to it.
  function lookFrom(name) {
    setPreset(name)
    setPresetKey((k) => k + 1)
  }

  // A quick pick shows exactly the exported objects of its kinds, and turns to its own view if it has one.
  function pick(p) {
    setChecked(new Set(meshed.filter((o) => p.kinds.includes(objectKind(o))).map((o) => o.name)))
    if (p.view) lookFrom(p.view)
  }

  return (
    <div className="results-split">
      <aside className="results-side">
        <div className="results-quick" aria-label="Show" data-tour="mesh-picks">
          {MESH_PICKS.map((p) => (
            <button key={p.id} type="button" className="btn btn-small" onClick={() => pick(p)}
              disabled={!meshed.some((o) => p.kinds.includes(objectKind(o)))}>
              {p.label}
            </button>
          ))}
        </div>
        <div className="results-quick">
          <button type="button" className="btn btn-small" onClick={() => setMany(meshed.map((o) => o.name), true)} data-tour="mesh-all">
            All
          </button>
          <button type="button" className="btn btn-small" onClick={() => setChecked(new Set())} data-tour="mesh-none">
            None
          </button>
        </div>
        <div className="results-quick" aria-label="By material">
          {materials.map((m) => {
            const names = meshed.filter((o) => (o.material || 'unknown') === m).map((o) => o.name)
            if (!names.length) return null
            const on = names.every((n) => checked.has(n))
            return (
              <button
                key={m}
                type="button"
                className={'btn btn-small' + (on ? ' active' : '')}
                aria-pressed={on}
                onClick={() => setMany(names, !on)}
                title={`${names.length} object(s)`}
              >
                {m}
              </button>
            )
          })}
        </div>
        <input
          className="sim-input"
          placeholder="Filter objects…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter objects"
        />
        <ul className="results-list results-tall" aria-label="Objects">
          {visibleList.map((o) => (
            <li key={o.name} className={o.file ? '' : 'results-off'}>
              <label title={objectTitle(o)}>
                <input
                  type="checkbox"
                  disabled={!o.file}
                  checked={checked.has(o.name)}
                  onChange={(e) => setMany([o.name], e.target.checked)}
                />
                <span className="results-swatch" style={{ background: colorOf(o) }} />
                <span className="results-objname">{o.name}</span>
                {loading.has(o.name) && <Loader2 size={12} className="spin" aria-label="Loading" />}
                <span className="muted results-count">
                  {objectCountText(o)}
                </span>
              </label>
              {failed[o.name] && <div className="results-err">{failed[o.name]}</div>}
            </li>
          ))}
        </ul>
      </aside>
      <div className="results-main">
        <div className="results-toolbar">
          <span className="results-seg" role="group" aria-label="View">
            {VIEW_PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className={'btn btn-small' + (preset === p ? ' active' : '')}
                onClick={() => lookFrom(p)}
              >
                {p[0].toUpperCase() + p.slice(1)}
              </button>
            ))}
          </span>
          <span className="results-seg" role="group" aria-label="Style">
            {STYLES.map(([v, label]) => (
              <button
                key={v}
                type="button"
                className={'btn btn-small' + (mode === v ? ' active' : '')}
                onClick={() => setMode(v)}
              >
                {label}
              </button>
            ))}
          </span>
          <label className="results-inline">
            Z stretch
            <input
              className="sim-input results-num"
              type="number"
              min="0.1"
              step="any"
              value={zStretch}
              onChange={(e) => setZStretch(Math.max(MIN_Z_STRETCH, Number(e.target.value) || 1))}
              aria-label="Z stretch"
            />
          </label>
          <span className="muted" data-tour="mesh-readout">
            {shownObjects.length} object(s), {fmt(triangles, 6)} triangles ({data.mesh.units})
          </span>
        </div>
        <MeshViewer objects={shownObjects} mode={mode} zStretch={zStretch} preset={preset} presetKey={presetKey} />
        {mode === 'solid' && triangles > SOLID_MAX_TRIANGLES && (
          <p className="sim-hint">Solid shading is skipped above 60,000 triangles - showing the wireframe.</p>
        )}
      </div>
    </div>
  )
}
