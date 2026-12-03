import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, Box, ChevronDown, ChevronRight, Loader2, Play, Square } from 'lucide-react'
import { api } from '../api/client.js'
import { visibleInterval } from '../utils/visibleInterval.js'
import { anyErrorText } from '../api/errors.js'
import MeshScene from '../components/MeshScene.jsx'
import {
  AXES, PRESETS, VIEWS, axisRange, boundsOfLayers, axisStep, colorOf, decodeF32, decodeU32, defaultVisible, groupTree, namesOf,
  opacityOf, presetNames,
} from '../mesh/meshData.js'
import { FieldRow } from '../components/SimSettings.jsx'
import { MESH_TAB } from '../sim/simSchema.js'
import { designContext, loadSettings, normalizeSettings, saveSettings, validateTab } from '../sim/simSettings.js'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import OptionalToolSetup from '../components/OptionalToolSetup.jsx'
import './MeshViewer.css'
import { formatBytes } from '../utils/formatBytes.js'

const NO_GROUPS = []
const DISPLAYS = [
  { id: 'both', label: 'Solid + mesh' },
  { id: 'mesh', label: 'Mesh only' },
  { id: 'solid', label: 'Solid only' },
]

// Wait after a settings change before asking whether the mesh shown still matches (ms).
const SETTINGS_CHECK_DELAY_MS = 400
// Wait after the section plane moves before the cut is asked for (ms).
const SECTION_DELAY_MS = 150
// Status polling while the mesher runs (ms).
const STATUS_INTERVAL_MS = 1000

/** The one-line summary of a finished mesh: its size, file size, time and fine-mesh regions. */
function meshStats(info, meta) {
  let text = ''
  if (info) {
    text += `${info.points.toLocaleString()} nodes · ${info.tets.toLocaleString()} tetrahedra · ${info.triangles.toLocaleString()} triangles`
  }
  if (meta.mesh_bytes) text += ` · ${formatBytes(meta.mesh_bytes)}`
  if (meta.seconds) text += ` · ${meta.seconds} s`
  if (meta.rules) text += ` · ${meta.rules} fine-mesh region${meta.rules === 1 ? '' : 's'}`
  return text
}

/** A running time as 's' or 'min s', or '' when it is not known. */
function elapsedClock(seconds) {
  if (seconds == null) return ''
  if (seconds < 60) return `${seconds} s`
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`
}

/**
 * Simulate > Mesh: the initial mesh of the loaded design, made here with Meshwell and shown.
 *
 * The mesh does not depend on any solver. The geometry is the Model & GDS tab's, while the sizes, the wavelength
 * limit and the fine-mesh rules are this page's settings (the 'mesh' settings tab, saved with the design's other
 * settings). Palace takes the mesh file as its input.
 *
 * Every group of the mesh can be switched on and off, for example to hide the substrate and the vacuum box or show
 * only the superconducting layer, and a plane cuts the volumes open to show the mesh inside them.
 *
 * @returns {JSX.Element}
 */
export default function MeshViewer() {
  // 'loading' | 'no-design' | 'ready' | 'error'
  const [phase, setPhase] = useState('loading')
  const [error, setError] = useState(null)
  // The design's settings as saved, all tabs: { scriptPath, settings }.
  const [stored, setStored] = useState(null)
  // The answer of /mesh/open: { dir, exists, stale, environment, setup_hint }.
  const [open, setOpen] = useState(null)
  // The answer of /mesh/status.
  const [job, setJob] = useState(null)
  // The answer of /mesh/info.
  const [info, setInfo] = useState(null)
  const [visible, setVisible] = useState(() => new Set())
  // Group name to { name, dim, positions, indices, color, opacity }.
  const [layerMap, setLayerMap] = useState(() => new Map())
  const [loadingGroups, setLoadingGroups] = useState(0)
  const [display, setDisplay] = useState('both')
  const [zScale, setZScale] = useState(1)
  const [axis, setAxis] = useState('off')
  const [pos, setPos] = useState(0)
  const [flip, setFlip] = useState(false)
  const [cut, setCut] = useState(null)
  // What the camera frames, and a key that changes when it should frame it again.
  const [fit, setFit] = useState({ key: 0, bounds: null })
  const [expanded, setExpanded] = useState(() => new Set())
  const [showLog, setShowLog] = useState(false)
  // A standard view asked for: { name, n }.
  const [view, setView] = useState(null)
  // While on, a click on an object in the view shows only its mesh.
  const [picking, setPicking] = useState(false)
  const requested = useRef(new Set())

  const groups = info?.groups ?? NO_GROUPS
  const tree = useMemo(() => groupTree(groups), [groups])

  // ---- opening: the loaded design's settings and the mesh already made for them
  const reload = useCallback(async () => {
    setError(null)
    try {
      const cur = await api.design.current()
      if (!cur?.design) {
        setPhase('no-design')
        return
      }
      const raw = loadSettings(cur.script_path, designContext(cur.design, cur.script_path))
      setStored({ scriptPath: cur.script_path, settings: raw })
      const o = await api.mesh.open(normalizeSettings(raw))
      setOpen(o)
      setJob(o.status)
      setPhase('ready')
    } catch (err) {
      setError(anyErrorText(err))
      setPhase('error')
    }
  }, [])
  useEffect(() => {
    reload()
  }, [reload])

  // ---- the mesh itself: info, then the surfaces of the groups that are shown
  const loadInfo = useCallback(async () => {
    try {
      const i = await api.mesh.info()
      requested.current = new Set()
      setLayerMap(new Map())
      setCut(null)
      setInfo(i)
      setFit((f) => ({ key: f.key + 1, bounds: i.bounds }))
      setVisible(new Set(defaultVisible(i.groups)))
      setAxis('off')
      setPos(0)
    } catch (err) {
      setError(anyErrorText(err))
    }
  }, [])
  const meshReady = open?.exists || job?.state === 'done'
  useEffect(() => {
    if (meshReady && job?.state !== 'running') loadInfo()
  }, [meshReady, job?.state, loadInfo, job?.finished])

  useEffect(() => {
    if (!info) return
    for (const name of visible) {
      if (requested.current.has(name)) continue
      requested.current.add(name)
      setLoadingGroups((n) => n + 1)
      api.mesh
        .surface(name)
        .then((s) => {
          const g = info.groups.find((x) => x.name === name)
          const layer = {
            name, dim: s.dim, positions: decodeF32(s.positions), indices: decodeU32(s.indices),
            color: colorOf(g, info.groups), opacity: opacityOf(g),
          }
          setLayerMap((m) => new Map(m).set(name, layer))
        })
        .catch((err) => setError(anyErrorText(err)))
        .finally(() => setLoadingGroups((n) => n - 1))
    }
  }, [info, visible])

  // ---- the mesh settings, saved with the design's settings. A change re-checks whether the mesh shown still matches.
  const settings = useMemo(() => (stored ? normalizeSettings(stored.settings) : null), [stored])
  const meshValues = stored?.settings.mesh ?? {}
  const meshErrors = useMemo(() => validateTab(MESH_TAB, meshValues), [meshValues])
  const invalid = Object.keys(meshErrors).length > 0
  function setMeshValue(key, value) {
    setStored((cur) => {
      const next = { ...cur.settings, mesh: { ...cur.settings.mesh, [key]: value } }
      saveSettings(cur.scriptPath, next)
      return { ...cur, settings: next }
    })
  }
  useEffect(() => {
    if (!settings || invalid || phase !== 'ready') return undefined
    const t = setTimeout(() => {
      api.mesh.open(settings).then((o) => setOpen((cur) => ({ ...cur, exists: o.exists, stale: o.stale }))).catch(() => {})
    }, SETTINGS_CHECK_DELAY_MS)
    return () => clearTimeout(t)
  }, [meshValues]) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- generating
  async function generate() {
    setError(null)
    try {
      setJob(await api.mesh.start(settings))
      setOpen((o) => ({ ...o, exists: false, stale: false }))
      setInfo(null)
    } catch (err) {
      setError(anyErrorText(err))
    }
  }
  async function cancel() {
    try {
      setJob(await api.mesh.cancel())
    } catch (err) {
      setError(anyErrorText(err))
    }
  }
  useEffect(() => {
    if (job?.state !== 'running') return undefined
    return visibleInterval(() => {
      api.mesh.status().then(setJob).catch(() => {})
    }, STATUS_INTERVAL_MS)
  }, [job?.state])

  // ---- the section
  const volumes = useMemo(() => groups.filter((g) => g.kind === 'volume' && visible.has(g.name)).map((g) => g.name), [groups, visible])
  const range = info && axis !== 'off' ? axisRange(info.bounds, axis) : null
  useEffect(() => {
    if (!info || axis === 'off') {
      setCut(null)
      return undefined
    }
    const [lo, hi] = axisRange(info.bounds, axis)
    const at = Math.min(Math.max(pos, lo), hi)
    if (!volumes.length || !info.is_3d) {
      setCut(null)
      return undefined
    }
    let stale = false
    const t = setTimeout(() => {
      api.mesh
        .section(axis, at, volumes)
        .then((r) => {
          if (stale) return
          const cutByGroup = {}
          for (const [name, c] of Object.entries(r.groups)) {
            const g = groups.find((x) => x.name === name)
            cutByGroup[name] = { triangles: decodeF32(c.triangles), lines: decodeF32(c.lines), color: colorOf(g, groups), cells: c.cells }
          }
          setCut(cutByGroup)
        })
        .catch((err) => {
          if (!stale) setError(anyErrorText(err))
        })
    }, SECTION_DELAY_MS)
    return () => {
      stale = true
      clearTimeout(t)
    }
  }, [info, axis, pos, volumes, groups])

  function chooseAxis(a) {
    setAxis(a)
    if (a !== 'off' && info) {
      const [lo, hi] = axisRange(info.bounds, a)
      setPos((lo + hi) / 2)
    }
  }

  // ---- what is shown
  const layers = useMemo(() => [...layerMap.values()], [layerMap])
  // Memoized because a new object would rebuild the cut on every render.
  const section = useMemo(() => (axis === 'off' ? null : { axis, pos, flip, cut }), [axis, pos, flip, cut])
  const toggle = (names, on) =>
    setVisible((cur) => {
      const next = new Set(cur)
      for (const n of names) {
        if (on) next.add(n)
        else next.delete(n)
      }
      return next
    })
  const solo = (names) => {
    setVisible(new Set(names))
    refit(new Set(names))
  }
  // Frame the camera on the groups that are shown (the vacuum box would otherwise dwarf the chip).
  function refit(names = visible) {
    setFit((f) => ({ key: f.key + 1, bounds: boundsOfLayers(layers, names) ?? info?.bounds ?? f.bounds }))
  }
  const look = (name) => setView({ name, n: Date.now() })
  function preset(p) {
    const names = presetNames(groups, p.id)
    solo(names)
    // Turn to the preset's view after the camera has framed the groups it shows.
    if (p.view) setTimeout(() => look(p.view), 0)
  }
  const toggleExpanded = (name) => setExpanded((current) => {
    const next = new Set(current)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    return next
  })
  const running = job?.state === 'running'

  if (phase === 'loading') return <p className="muted">Loading…</p>
  if (phase === 'no-design') {
    return (
      <div className="mesh-page">
        <h1>Mesh</h1>
        <p className="muted">No design is loaded. Load one on the <Link to="/simulate">Simulate</Link> page to mesh it here.</p>
      </div>
    )
  }

  return (
    <div className="mesh-page">
      <header className="mesh-head">
        <h1><Box size={20} /> Mesh</h1>
        <span className="muted">
          The initial mesh of the loaded design, made here with Meshwell. Palace takes it as its input.
        </span>
      </header>

      {error && <p className="mesh-banner error" role="alert"><AlertTriangle size={14} /> {error}</p>}
      {open && !open.environment && (
        <p className="mesh-banner warn" role="status">
          The mesh environment is not set up, so meshes cannot be made here. {open.setup_hint}
        </p>
      )}
      {open && !open.environment && <OptionalToolSetup tool="mesh-env" onReady={reload} />}
      {open?.exists && open.stale && !running && (
        <p className="mesh-banner warn" role="status">
          This mesh is from before the design or the mesh settings changed. Generate it again; a Palace bundle will not send it to the cluster until you do.
        </p>
      )}

      <div className="mesh-body">
        <aside className="mesh-side">
          <section className="mesh-card" aria-label="Generate">
            <h2>Mesh</h2>
            <div className="mesh-actions">
              {running ? (
                <button type="button" className="btn" onClick={cancel}><Square size={14} /> Cancel</button>
              ) : (
                <button
                  type="button" className="btn btn-primary" onClick={generate} disabled={!open?.environment || invalid}
                  title={invalid ? 'Fix the settings below first' : undefined}
                >
                  <Play size={14} /> {meshReady ? 'Generate again' : 'Generate mesh'}
                </button>
              )}
              <SaveSimulationButton kinds={['em.mesh']} />
            </div>
            {running && <MeshProgress job={job} />}
            <p className="muted mesh-note">
              The geometry of the Simulate page's Model &amp; GDS tab, sized automatically by the settings below: fine at
              each metal edge (from the gap or trace there), coarser away from it, held to the wavelength.
            </p>
            {job?.state === 'error' && <p className="mesh-banner error" role="alert">{job.error}</p>}
            {job?.meta && (
              <p className="mesh-stats" data-testid="mesh-stats">
                {meshStats(info, job.meta)}
              </p>
            )}
            {!!job?.log?.length && (
              <>
                <button type="button" className="mesh-link" onClick={() => setShowLog((v) => !v)}>
                  {showLog ? <ChevronDown size={13} /> : <ChevronRight size={13} />} Log
                </button>
                {showLog && <pre className="mesh-log" aria-label="Meshing log">{job.log.join('\n')}</pre>}
              </>
            )}
          </section>

          <section className="mesh-card mesh-settings" aria-label="Mesh settings" data-tour="mesh-settings">
            <h2>Settings</h2>
            {MESH_TAB.sections.map((sec) => (
              <div key={sec.title} className="mesh-settings-group">
                <h3>{sec.title}</h3>
                {sec.fields.map((f) => (
                  <FieldRow
                    key={f.key} field={f} value={meshValues[f.key] ?? f.default ?? ''}
                    onChange={(v) => setMeshValue(f.key, v)} error={meshErrors[f.key]}
                  />
                ))}
              </div>
            ))}
          </section>

          {info && (
            <>
              <section className="mesh-card" aria-label="Show">
                <h2>Show</h2>
                <div className="mesh-presets">
                  {PRESETS.map((p) => (
                    <button key={p.id} type="button" className="btn" onClick={() => preset(p)}>{p.label}</button>
                  ))}
                  <button type="button" className="btn" onClick={() => refit()} title="Frame the groups that are shown">Fit view</button>
                </div>
                <label className="mesh-check" title="Like plotting the mesh of a selection in AEDT: click an object in the 3D view to show only it and its mesh">
                  <input type="checkbox" checked={picking} onChange={(e) => setPicking(e.target.checked)} /> Pick objects in the view
                </label>
                {picking && <p className="muted mesh-note" data-testid="pick-note">Click an object in the view to show only its mesh; a preset or the list brings the others back.</p>}
                {tree.map((kind) => (
                  <div key={kind.kind} className="mesh-kind">
                    <h3>{kind.title}</h3>
                    {kind.items.map((g) => (
                      <GroupRow
                        key={g.name}
                        item={g}
                        groups={groups}
                        visible={visible}
                        expanded={expanded.has(g.name)}
                        onExpand={() => toggleExpanded(g.name)}
                        onToggle={toggle}
                        onSolo={solo}
                      />
                    ))}
                  </div>
                ))}
                {loadingGroups > 0 && <p className="muted"><Loader2 size={13} className="spin" /> Loading surfaces…</p>}
              </section>

              <section className="mesh-card" aria-label="View">
                <h2>View</h2>
                {info.is_3d && (
                  <div className="mesh-presets" role="group" aria-label="Standard views">
                    {Object.entries(VIEWS).map(([k, v]) => (
                      <button key={k} type="button" className="btn btn-small" onClick={() => look(k)}>{v.label}</button>
                    ))}
                  </div>
                )}
                <p className="muted mesh-note">
                  Left drag rotates, right drag (or Shift + drag) pans, the wheel zooms towards the mouse; double-click an
                  object to rotate about that point.
                </p>
                <div className="mesh-seg" role="radiogroup" aria-label="Display">
                  {DISPLAYS.map((d) => (
                    <label key={d.id} className={display === d.id ? 'on' : ''}>
                      <input type="radio" name="mesh-display" checked={display === d.id} onChange={() => setDisplay(d.id)} /> {d.label}
                    </label>
                  ))}
                </div>
                {info.is_3d && (
                  <label className="mesh-field">
                    Height stretch ×{zScale}
                    <input type="range" min="1" max="30" step="1" value={zScale} aria-label="Height stretch" onChange={(e) => setZScale(Number(e.target.value))} />
                  </label>
                )}
                {info.is_3d && (
                  <div className="mesh-section">
                    <h3>Section</h3>
                    <div className="mesh-seg" role="radiogroup" aria-label="Section plane">
                      {['off', ...AXES].map((a) => (
                        <label key={a} className={axis === a ? 'on' : ''}>
                          <input type="radio" name="mesh-axis" checked={axis === a} onChange={() => chooseAxis(a)} /> {a === 'off' ? 'Off' : a.toUpperCase()}
                        </label>
                      ))}
                    </div>
                    {range && (
                      <>
                        <label className="mesh-field">
                          Position {Number(pos).toLocaleString(undefined, { maximumFractionDigits: 2 })} µm
                          <input
                            type="range" aria-label="Section position" min={range[0]} max={range[1]}
                            step={axisStep(info.bounds, axis)} value={pos} onChange={(e) => setPos(Number(e.target.value))}
                          />
                        </label>
                        <label className="mesh-check" data-tour="mesh-section-flip">
                          <input type="checkbox" checked={flip} onChange={(e) => setFlip(e.target.checked)} /> Keep the other side
                        </label>
                        <p className="muted mesh-note" data-testid="section-note">
                          {volumes.length
                            ? 'The shown volumes are cut open along the plane and show their mesh there; everything beyond the plane is hidden.'
                            : 'Show the substrate or the vacuum to see their mesh in the cut; the other groups are just clipped.'}
                        </p>
                      </>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
        </aside>

        <div className="mesh-stage">
          {info ? (
            <MeshScene
              layers={layers} visible={visible} display={display} section={section} zScale={zScale}
              bounds={fit.bounds} flat={!info.is_3d} fitKey={fit.key} view={view}
              picking={picking} onPick={(name) => solo([name])}
            />
          ) : (
            <div className="mesh-empty">
              {running ? <><Loader2 size={18} className="spin" /> {job?.progress?.stage ?? 'Meshing the design'}…</> : 'No mesh yet. Generate it to look at it here.'}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * The running mesh job's progress: which step it is on, how far along, and how long it has been running.
 *
 * The step and fraction come from status.progress `{ fraction, stage }`, read from the mesher's output.
 */
function MeshProgress({ job }) {
  const fraction = Math.min(Math.max(job.progress?.fraction ?? 0, 0), 1)
  const percent = Math.round(fraction * 100)
  const elapsed = job.started ? Math.max(0, Math.round(Date.now() / 1000 - job.started)) : null
  const clock = elapsedClock(elapsed)
  return (
    <div className="mesh-progress" data-testid="mesh-progress">
      <div className="mesh-progress-head">
        <span><Loader2 size={13} className="spin" /> {job.progress?.stage ?? 'Meshing'}…</span>
        <span className="muted">{percent}%{clock && ` · ${clock}`}</span>
      </div>
      <div className="mesh-progress-track" role="progressbar" aria-label="Meshing progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <div className="mesh-progress-fill" style={{ width: `${percent}%` }} />
      </div>
    </div>
  )
}

/** A mesh group's row in the Show list, with its pieces under it when expanded. */
function GroupRow({ item, groups, visible, expanded, onExpand, onToggle, onSolo }) {
  const names = namesOf(item)
  const on = names.filter((n) => visible.has(n)).length
  const color = colorOf(item, groups)
  return (
    <div className="mesh-group">
      <div className="mesh-row">
        {item.pieces.length ? (
          <button type="button" className="mesh-twirl" aria-label={`${expanded ? 'Collapse' : 'Expand'} ${item.label}`} onClick={onExpand}>
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        ) : (
          <span className="mesh-twirl" />
        )}
        <label>
          <input
            type="checkbox"
            checked={on === names.length}
            ref={(el) => el && (el.indeterminate = on > 0 && on < names.length)}
            onChange={(e) => onToggle(names, e.target.checked)}
            aria-label={item.label}
          />
          <span className="mesh-swatch" style={{ background: color }} />
          <span className="mesh-label">{item.label}</span>
        </label>
        <span className="mesh-count muted">{item.count.toLocaleString()}</span>
        <button type="button" className="mesh-link" onClick={() => onSolo(names)} aria-label={`Only ${item.label}`} title="Show only this">only</button>
      </div>
      {expanded &&
        item.pieces.map((p) => (
          <div key={p.name} className="mesh-row piece">
            <span className="mesh-twirl" />
            <label>
              <input type="checkbox" checked={visible.has(p.name)} onChange={(e) => onToggle([p.name], e.target.checked)} aria-label={p.label} />
              <span className="mesh-swatch" style={{ background: colorOf(p, groups) }} />
              <span className="mesh-label">{p.label}</span>
            </label>
            <span className="mesh-count muted">{p.count.toLocaleString()}</span>
            <button type="button" className="mesh-link" onClick={() => onSolo([p.name])} aria-label={`Only ${p.label}`} title="Show only this">only</button>
          </div>
        ))}
    </div>
  )
}
