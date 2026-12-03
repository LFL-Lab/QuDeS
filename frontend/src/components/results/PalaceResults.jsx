import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChartLine, FolderOpen, History, Loader2 } from 'lucide-react'
import { api } from '../../api/client.js'
import { apiErrorText } from '../../api/errors.js'
import { AXES, axisRange, axisStep, colorOf, decodeF32, decodeU32, opacityOf, presetNames } from '../../mesh/meshData.js'
import { PALACE_TABS } from '../../sim/simSchema.js'
import { wsStorage } from '../../workspace/workspace.js'
import '../../pages/MeshViewer.css'

// The 3D view (three.js) loads when a mesh or field is first shown.
const MeshScene = lazy(() => import('../MeshScene.jsx'))

const PATH_KEY = 'qudes.results.palacePath'
const TABS = [
  { id: 'summary', label: 'Summary' },
  { id: 'mesh', label: 'Mesh' },
  { id: 'fields', label: 'Fields' },
]

/** The last opened folder of this workspace, or '' when storage is empty or blocked. */
function remembered() {
  try {
    return wsStorage.getItem(PATH_KEY) || ''
  } catch {
    return ''
  }
}

/**
 * The problem type as the Simulate page names it.
 *
 * The manifest's 'electrostatic' becomes "Electrostatic" and 'mode' becomes "Mode analysis". An unknown kind is shown
 * as it is.
 *
 * @param {string|undefined} kind The manifest's problem kind.
 * @returns {string} The label, or '-' without a kind.
 */
export function problemLabel(kind) {
  return PALACE_TABS.find((t) => t.key === `palace_${kind}`)?.label || kind || '-'
}

// Which mesh the Mesh tab shows, by `results_view.mesh_kind`. The runner exports mesh.msh as the job left it.
const MESH_NOTES = {
  'input-refined':
    "This is the job's input mesh. Palace refined it in its adaptive passes (AMR) and solved on that finer mesh, " +
    'which it does not save, so the element counts here are below the ones Palace solved with.',
  solved: "This is the job's input mesh; there was no mesh refinement, so it is also the mesh Palace solved on.",
}

/** A number to `d` significant digits, or '-' when it is missing. */
const fmt = (v, d = 4) => (v === null || v === undefined || Number.isNaN(v) ? '-' : Number(v).toPrecision(d))

// Values at or below this are clamped before taking log10, so zeros stay finite.
const LOG_FLOOR = 1e-300

/**
 * The Results page's Palace side: a job's answer (results.json), its final mesh and its saved fields.
 *
 * They are read from the folder the job ran in (the bundle, for a local run) or the one its results were downloaded
 * to (<bundle>/results). The runner writes what is shown (view/mesh.npz, view/fields.npz) next to the answer, on the
 * cluster or here, so nothing big has to come back.
 *
 * @returns {JSX.Element} The folder picker and, once a job is open, its tabs.
 */
export default function PalaceResults() {
  const [path, setPath] = useState(remembered)
  const [summary, setSummary] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState('summary')

  const open = useCallback(async (p) => {
    const target = (p ?? '').trim()
    if (!target) return
    setBusy(true)
    setError(null)
    try {
      const s = await api.palace.results(target)
      setSummary(s)
      try {
        wsStorage.setItem(PATH_KEY, target)
      } catch {
        /* remembering the folder is a convenience only */
      }
    } catch (err) {
      setSummary(null)
      setError(apiErrorText(err))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    if (path) open(path)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  async function lastRun() {
    try {
      const r = await api.palace.resultsLast()
      if (!r?.dir) {
        setError('No Palace job has run on this computer since the app started - type or paste a folder.')
        return
      }
      setPath(r.dir)
      open(r.dir)
    } catch (err) {
      setError(apiErrorText(err))
    }
  }

  return (
    <div className="results-stack" data-tour="palace-results">
      <p className="sim-hint lom-intro">
        A Palace job&apos;s results: the folder it ran in (Run here: the bundle folder) or its downloaded results folder
        (&lt;bundle&gt;/results). The mesh and the saved fields come with the job (save modes / frequencies on the
        Palace tab to get fields).
      </p>
      <div className="lom-source">
        <input
          className="sim-input"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && open(path)}
          placeholder="Palace bundle or results folder"
          aria-label="Palace results folder"
        />
        <button type="button" className="btn" onClick={() => open(path)} disabled={!path.trim() || busy} data-tour="palace-results-open">
          {busy ? <Loader2 size={14} className="spin" /> : <FolderOpen size={14} />} Open
        </button>
        <button type="button" className="btn" onClick={lastRun} disabled={busy} title="The last Palace job run on this computer" data-tour="palace-results-last">
          <History size={14} /> Last local run
        </button>
      </div>
      {error && (
        <div className="banner banner-error">
          <AlertTriangle size={15} /> {error}
        </div>
      )}
      {summary && (
        <>
          <div className="results-cards" data-tour="palace-results-cards">
            <Card label="Problem" value={problemLabel(summary.kind)} />
            {summary.name && <Card label="Design" value={summary.name} />}
            <Card label="Folder" value={summary.dir} />
          </div>
          <div className="results-tabs" role="tablist" aria-label="Palace results">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={'results-tab' + (tab === t.id ? ' active' : '')}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div role="tabpanel" key={summary.dir}>
            {tab === 'summary' && <Summary summary={summary} />}
            {tab === 'mesh' &&
              (summary.mesh ? (
                <>
                  {MESH_NOTES[summary.mesh_kind] && <p className="muted palace-mesh-note">{MESH_NOTES[summary.mesh_kind]}</p>}
                  <MeshView path={summary.dir} />
                </>
              ) : (
                <p className="muted">This job brought back no mesh view (view/mesh.npz).</p>
              ))}
            {tab === 'fields' &&
              (summary.fields ? (
                <FieldsView path={summary.dir} />
              ) : (
                <p className="muted">
                  No saved fields: set &quot;Modes whose fields are saved&quot; (Eigenmode) or &quot;Save fields every&quot;
                  (Driven) in the Palace simulation settings on Simulate and run the job again.
                </p>
              ))}
          </div>
        </>
      )}
      {!summary && !error && (
        <p className="muted">
          <ChartLine size={14} /> Open a Palace job&apos;s folder to see its results.
        </p>
      )}
    </div>
  )
}

/** One summary card: a label over a value. */
function Card({ label, value }) {
  return (
    <div className="results-card">
      <span className="results-card-label">{label}</span>
      <span className="results-card-value palace-card-value">{value}</span>
    </div>
  )
}

// ------------------------------------------------------------------ summary

/** The job's answer, laid out for its problem type. */
function Summary({ summary }) {
  const r = summary.results || {}
  return (
    <div className="results-stack" data-tour="palace-results-summary">
      {r.kind === 'eigenmode' && <Modes r={r} />}
      {r.kind === 'driven' && <Driven r={r} />}
      {r.kind === 'mode' && <LineModes r={r} />}
      {r.kind === 'maxwell' || r.matrix_F ? <Capacitance r={r} /> : null}
    </div>
  )
}

/** Eigenmode results: frequency, Q, junction participations and, with EPR, the anharmonicity. */
function Modes({ r }) {
  const jj = Object.keys(r.participation || {})
  return (
    <table className="sim-table lom-num">
      <thead>
        <tr>
          <th>Mode</th>
          <th>f (GHz)</th>
          <th>Q</th>
          {jj.map((j) => (
            <th key={j}>p {j}</th>
          ))}
          {r.epr && <th>α (MHz)</th>}
        </tr>
      </thead>
      <tbody>
        {r.modes.map((m, i) => (
          <tr key={m.index}>
            <td>{m.index}</td>
            <td>{fmt(m.f_ghz, 7)}</td>
            <td>{fmt(m.q, 4)}</td>
            {jj.map((j) => (
              <td key={j}>{fmt(r.participation[j][i], 4)}</td>
            ))}
            {r.epr && <td>{fmt(r.epr.anharmonicity_mhz[i], 4)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** Driven results: the ports, the frequency sweep and the Touchstone file. */
function Driven({ r }) {
  const f = r.freq_ghz || []
  return (
    <div className="results-stack">
      <p className="muted">
        {(r.ports || []).length} port(s): {(r.ports || []).map((p) => p.name).join(', ')} - {f.length} frequencies,{' '}
        {fmt(f[0])} to {fmt(f[f.length - 1])} GHz{r.touchstone ? `, Touchstone file ${r.touchstone}` : ''}.
      </p>
    </div>
  )
}

/**
 * Mode-analysis results from `runner.mode_results`.
 *
 * Per mode it shows the effective index and the propagation constant kn = beta - j alpha. When the impedance was asked
 * for, it adds each signal conductor's Z, L and C per unit length, by Palace's power-voltage definition.
 */
function LineModes({ r }) {
  const modes = r.modes || []
  const nets = [...new Set(modes.flatMap((m) => Object.keys(m.impedance || {})))]
  const freqText = r.freq_ghz === null || r.freq_ghz === undefined ? '-' : +Number(r.freq_ghz).toPrecision(6)
  return (
    <div className="results-stack">
      <p className="muted">
        {modes.length} mode(s) of the cross-section at {freqText} GHz.
      </p>
      <table className="sim-table lom-num">
        <thead>
          <tr>
            <th>Mode</th>
            <th>n_eff</th>
            <th>Im n_eff</th>
            <th>β (1/m)</th>
            <th>α (1/m)</th>
            {nets.map((n) => (
              <th key={`z-${n}`}>Z {n} (Ω)</th>
            ))}
            {nets.map((n) => (
              <th key={`l-${n}`}>L {n} (nH/m)</th>
            ))}
            {nets.map((n) => (
              <th key={`c-${n}`}>C {n} (pF/m)</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {modes.map((m) => {
            const z = (n, k, scale) => {
              const v = m.impedance?.[n]?.[k]
              return v === null || v === undefined ? '-' : fmt(v * scale, 4)
            }
            return (
              <tr key={m.index}>
                <td>{m.index}</td>
                <td>{fmt(m.n_eff_re, 7)}</td>
                <td>{fmt(m.n_eff_im, 3)}</td>
                <td>{fmt(m.kn_re_per_m, 4)}</td>
                <td>{m.kn_im_per_m === null || m.kn_im_per_m === undefined ? '-' : fmt(Math.abs(m.kn_im_per_m), 3)}</td>
                {nets.map((n) => (
                  <td key={`z-${n}`}>{z(n, 'Z_PV', 1)}</td>
                ))}
                {nets.map((n) => (
                  <td key={`l-${n}`}>{z(n, 'L_PV', 1e9)}</td>
                ))}
                {nets.map((n) => (
                  <td key={`c-${n}`}>{z(n, 'C_PV', 1e12)}</td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** The Maxwell capacitance matrix in fF (stored in F). */
function Capacitance({ r }) {
  const nets = r.nets || []
  return (
    <table className="sim-table lom-num">
      <thead>
        <tr>
          <th>C (fF)</th>
          {nets.map((n) => (
            <th key={n}>{n}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {(r.matrix_F || []).map((row, i) => (
          <tr key={nets[i]}>
            <th>{nets[i]}</th>
            {row.map((v, j) => (
              <td key={j}>{fmt(v * 1e15, 5)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

// ------------------------------------------------------------------ shared view controls

/**
 * Buttons that pick the section plane's axis, with a slider and a number box for its position in um.
 *
 * Choosing an axis puts the plane in the middle of the bounds along it.
 *
 * @param {object} props
 * @param {Array<Array<number>>} props.bounds The model's [min, max] corners, in um.
 * @param {'off'|'x'|'y'|'z'} props.axis The cut axis.
 * @param {(axis: string) => void} props.setAxis Sets the cut axis.
 * @param {number} props.pos The plane's position, in um.
 * @param {(pos: number) => void} props.setPos Sets the plane's position.
 * @returns {JSX.Element} The section toolbar.
 */
function SectionControls({ bounds, axis, setAxis, pos, setPos }) {
  const [lo, hi] = axis === 'off' ? [0, 1] : axisRange(bounds, axis)
  const chooseAxis = (a) => {
    setAxis(a)
    if (a !== 'off') {
      const [l, h] = axisRange(bounds, a)
      setPos(+((l + h) / 2).toFixed(3))
    }
  }
  return (
    <div className="results-toolbar" data-tour="palace-section">
      <span className="results-seg" role="group" aria-label="Section">
        {['off', ...AXES].map((a) => (
          <button
            key={a}
            type="button"
            className={'btn btn-small' + (axis === a ? ' active' : '')}
            onClick={() => chooseAxis(a)}
          >
            {a === 'off' ? 'No cut' : `Cut ${a}`}
          </button>
        ))}
      </span>
      {axis !== 'off' && (
        <label className="results-inline palace-slider">
          {axis} =
          <input type="range" min={lo} max={hi} step={axisStep(bounds, axis)} value={pos} onChange={(e) => setPos(+e.target.value)} />
          <input className="sim-input results-num" type="number" value={pos} onChange={(e) => setPos(+e.target.value)} /> um
        </label>
      )}
    </div>
  )
}

/**
 * The value, updated only after it has stayed the same for `ms` milliseconds.
 *
 * @param {*} value The changing value, such as a slider position.
 * @param {number} [ms] Quiet time in milliseconds.
 * @returns {*} The debounced value.
 */
function useDebounced(value, ms = 250) {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

// ------------------------------------------------------------------ the mesh

/** The job's final mesh by group, with a section plane. */
function MeshView({ path }) {
  const [info, setInfo] = useState(null)
  const [error, setError] = useState(null)
  const [visible, setVisible] = useState(() => new Set())
  const [layers, setLayers] = useState(() => new Map())
  const [display, setDisplay] = useState('both')
  const [zScale, setZScale] = useState(1)
  const [axis, setAxis] = useState('off')
  const [pos, setPos] = useState(0)
  const [cut, setCut] = useState(null)
  const requested = useRef(new Set())
  const at = useDebounced(pos)

  useEffect(() => {
    api.palace
      .resultsMeshInfo(path)
      .then((i) => {
        setInfo(i)
        setVisible(new Set(presetNames(i.groups, 'no-volumes').filter((n) => !n.startsWith('wall_'))))
      })
      .catch((err) => setError(apiErrorText(err)))
  }, [path])

  useEffect(() => {
    if (!info) return
    for (const name of visible) {
      if (requested.current.has(name)) continue
      requested.current.add(name)
      const g = info.groups.find((x) => x.name === name)
      api.palace
        .resultsMeshSurface(path, name)
        .then((s) =>
          setLayers((m) =>
            new Map(m).set(name, {
              name, dim: s.dim, positions: decodeF32(s.positions), indices: decodeU32(s.indices),
              color: colorOf(g, info.groups), opacity: opacityOf(g),
            }),
          ),
        )
        .catch((err) => setError(apiErrorText(err)))
    }
  }, [info, visible, path])

  const volumes = useMemo(() => (info ? info.groups.filter((g) => g.dim === 3).map((g) => g.name) : []), [info])
  useEffect(() => {
    if (axis === 'off' || !info) {
      setCut(null)
      return
    }
    const names = volumes.filter((v) => visible.has(v))
    if (!names.length) {
      setCut(null)
      return
    }
    // Dragging the slider sends many requests, so only the newest one's answer is shown.
    let live = true
    api.palace
      .resultsMeshSection(path, axis, at, names)
      .then((s) => {
        if (!live) return
        const out = {}
        for (const [name, c] of Object.entries(s.groups)) {
          const g = info.groups.find((x) => x.name === name)
          out[name] = { triangles: decodeF32(c.triangles), lines: decodeF32(c.lines), color: colorOf(g, info.groups) }
        }
        setCut(out)
      })
      .catch((err) => { if (live) setError(apiErrorText(err)) })
    return () => { live = false }
  }, [axis, at, visible, volumes, info, path])

  // New objects only when the inputs change, so MeshScene does not rebuild the cut and re-upload it to the GPU on
  // every render.
  const shown = useMemo(() => [...layers.values()], [layers])
  const section = useMemo(() => (cut ? { axis, pos: at, flip: false, cut } : null), [cut, axis, at])

  if (error) return <p className="results-err">{error}</p>
  if (!info) return <p className="muted"><Loader2 size={14} className="spin" /> Loading the mesh…</p>
  const toggle = (name) =>
    setVisible((v) => {
      const next = new Set(v)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })

  return (
    <div className="results-split">
      <aside className="results-side">
        <p className="muted">
          {info.tets.toLocaleString()} tetrahedra, {info.points.toLocaleString()} nodes
        </p>
        <ul className="results-list results-tall" aria-label="Mesh groups">
          {info.groups.map((g) => (
            <li key={g.name}>
              <label>
                <input type="checkbox" checked={visible.has(g.name)} onChange={() => toggle(g.name)} />
                <span className="results-swatch" style={{ background: colorOf(g, info.groups) }} />
                <span className="results-objname">{g.label || g.name}</span>
                <span className="muted results-count">{g.count}</span>
              </label>
            </li>
          ))}
        </ul>
      </aside>
      <div className="results-main">
        <div className="results-toolbar">
          <span className="results-seg" role="group" aria-label="Display">
            {[['both', 'Solid + mesh'], ['mesh', 'Mesh only'], ['solid', 'Solid only']].map(([id, label]) => (
              <button key={id} type="button" className={'btn btn-small' + (display === id ? ' active' : '')} onClick={() => setDisplay(id)}>
                {label}
              </button>
            ))}
          </span>
          <ZStretch zScale={zScale} setZScale={setZScale} />
        </div>
        <SectionControls bounds={info.bounds} axis={axis} setAxis={setAxis} pos={pos} setPos={setPos} />
        <div className="mesh-stage palace-stage" data-tour="palace-mesh-stage">
          <Suspense fallback={<p className="muted">Loading the 3D view…</p>}>
            <MeshScene
              layers={shown}
              visible={visible}
              display={display}
              section={section}
              zScale={zScale}
              bounds={info.bounds}
              fitKey={path}
            />
          </Suspense>
        </div>
      </div>
    </div>
  )
}

/**
 * Number box for the view's z stretch, from 1 to 100.
 *
 * @param {object} props
 * @param {number} props.zScale The stretch factor.
 * @param {(zScale: number) => void} props.setZScale Sets the stretch factor.
 * @returns {JSX.Element} The labeled box.
 */
function ZStretch({ zScale, setZScale }) {
  return (
    <label className="results-inline" data-tour="palace-z-stretch">
      z stretch
      <input className="sim-input results-num" type="number" min={1} max={100} value={zScale} onChange={(e) => setZScale(Math.max(1, +e.target.value || 1))} />
    </label>
  )
}

// ------------------------------------------------------------------ the fields

// Stops of viridis, a perceptual color scale, as [r, g, b] in 0..1.
const STOPS = [[0.267, 0.005, 0.329], [0.229, 0.322, 0.546], [0.128, 0.567, 0.551], [0.369, 0.789, 0.383], [0.993, 0.906, 0.144]]

/**
 * Viridis color of a value on a 0..1 scale, interpolated linearly between the stops.
 *
 * @param {number} t Position on the scale; values outside 0..1 are clamped.
 * @returns {Array<number>} [r, g, b] in 0..1.
 */
export function colormap(t) {
  const x = Math.min(Math.max(t, 0), 1) * (STOPS.length - 1)
  const i = Math.min(Math.floor(x), STOPS.length - 2)
  const f = x - i
  return STOPS[i].map((a, k) => a + f * (STOPS[i + 1][k] - a))
}

/**
 * Per-value viridis colors between `lo` and `hi`, on a linear or log scale.
 *
 * @param {ArrayLike<number>} values The values to color.
 * @param {number} lo Value at the bottom of the scale.
 * @param {number} hi Value at the top of the scale.
 * @param {boolean} log True for a log10 scale.
 * @returns {Float32Array} Interleaved [r, g, b] in 0..1 per value.
 */
export function colorize(values, lo, hi, log) {
  const out = new Float32Array(values.length * 3)
  const l0 = log ? Math.log10(Math.max(lo, LOG_FLOOR)) : lo
  const l1 = log ? Math.log10(Math.max(hi, LOG_FLOOR)) : hi
  const span = l1 - l0 || 1
  for (let i = 0; i < values.length; i++) {
    const v = log ? Math.log10(Math.max(values[i], LOG_FLOOR)) : values[i]
    const [r, g, b] = colormap((v - l0) / span)
    out[i * 3] = r
    out[i * 3 + 1] = g
    out[i * 3 + 2] = b
  }
  return out
}

// Faces of the outer box. Shown, they would hide everything inside, so they start off.
const OUTER_FACES = /^(wall_|vacuum|substrate|air)/i

/** The job's saved fields on chosen surfaces and on a section plane. */
function FieldsView({ path }) {
  const [info, setInfo] = useState(null)
  const [error, setError] = useState(null)
  const [cycle, setCycle] = useState(0)
  const [quantity, setQuantity] = useState('E')
  const [log, setLog] = useState(true)
  const [decades, setDecades] = useState(4)
  const [shown, setShown] = useState(() => new Set())
  const [surfaces, setSurfaces] = useState({}) // name -> {positions, indices, values}
  const [axis, setAxis] = useState('z')
  const [pos, setPos] = useState(0)
  const [cutData, setCutData] = useState(null)
  const [zScale, setZScale] = useState(1)
  const at = useDebounced(pos)

  useEffect(() => {
    api.palace
      .resultsFieldsInfo(path)
      .then((i) => {
        setInfo(i)
        setShown(new Set(i.boundary_groups.filter((g) => !OUTER_FACES.test(g.name)).map((g) => g.name)))
        const [l, h] = axisRange(i.bounds, 'z')
        // Start just above the metal plane at z = 0, when that is inside the box.
        setPos(+Math.min(Math.max(0.5, l), h).toFixed(3))
        if (!i.volume.includes('E') && i.volume.length) setQuantity(i.volume[0])
      })
      .catch((err) => setError(apiErrorText(err)))
  }, [path])

  const onBoundary = info?.boundary.includes(quantity)
  useEffect(() => {
    if (!info || !onBoundary || !shown.size) {
      setSurfaces({})
      return
    }
    let live = true
    api.palace
      .resultsFieldsSurface(path, cycle, quantity, [...shown])
      .then((s) => {
        if (!live) return
        const out = {}
        for (const [name, g] of Object.entries(s.groups)) {
          out[name] = { positions: decodeF32(g.positions), indices: decodeU32(g.indices), values: decodeF32(g.values) }
        }
        setSurfaces(out)
      })
      .catch((err) => { if (live) setError(apiErrorText(err)) })
    return () => { live = false }
  }, [info, path, cycle, quantity, shown, onBoundary])

  const inVolume = quantity === 'indicator' ? !!info?.indicator : info?.volume.includes(quantity)
  useEffect(() => {
    if (!info || axis === 'off' || !inVolume) {
      setCutData(null)
      return
    }
    // A dragged slider sends many requests, so only the newest slice's answer is shown.
    let live = true
    api.palace
      .resultsFieldsSection(path, cycle, quantity, axis, at)
      .then((s) => { if (live) setCutData({ triangles: decodeF32(s.triangles), lines: decodeF32(s.lines), values: decodeF32(s.values) }) })
      .catch((err) => { if (live) setError(apiErrorText(err)) })
    return () => { live = false }
  }, [info, path, cycle, quantity, axis, at, inVolume])

  const range = info?.ranges?.[quantity] || [0, 1]
  const hi = range[1]
  const lo = log ? Math.max(range[0], hi * 10 ** -decades) : range[0]
  const layers = useMemo(
    () =>
      Object.entries(surfaces).map(([name, s]) => ({
        name, dim: 2, positions: s.positions, indices: s.indices, color: '#ffffff', opacity: 1, colors: colorize(s.values, lo, hi, log),
      })),
    [surfaces, lo, hi, log],
  )
  const section = useMemo(() => {
    if (!cutData || axis === 'off') return null
    const field = {
      triangles: cutData.triangles,
      lines: new Float32Array(0),
      color: '#ffffff',
      colors: colorize(cutData.values, lo, hi, log),
    }
    return { axis, pos: at, flip: false, cut: { __field: field } }
  }, [cutData, axis, at, lo, hi, log])
  const visible = useMemo(() => new Set([...Object.keys(surfaces), '__field']), [surfaces])

  if (error) return <p className="results-err">{error}</p>
  if (!info) return <p className="muted"><Loader2 size={14} className="spin" /> Loading the fields…</p>
  const quantities = [...new Set([...info.volume, ...info.boundary])]
  const toggle = (name) =>
    setShown((v) => {
      const next = new Set(v)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })

  return (
    <div className="results-split">
      <aside className="results-side">
        <label className="results-field">
          Field
          <select className="sim-input" value={cycle} onChange={(e) => setCycle(+e.target.value)} aria-label="Saved field">
            {info.cycles.map((c) => (
              <option key={c.index} value={c.index}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className="results-field">
          Quantity
          <select className="sim-input" value={quantity} onChange={(e) => setQuantity(e.target.value)} aria-label="Quantity">
            {quantities.map((q) => (
              <option key={q} value={q}>
                {info.labels[q] || q}
              </option>
            ))}
            {info.indicator && <option value="indicator">error indicator (per element)</option>}
          </select>
        </label>
        <label className="results-check" data-tour="palace-fields-log">
          <input type="checkbox" checked={log} onChange={(e) => setLog(e.target.checked)} /> log scale
        </label>
        {log && (
          <label className="results-inline">
            decades
            <input className="sim-input results-num" type="number" min={1} max={12} value={decades} onChange={(e) => setDecades(Math.max(1, +e.target.value || 1))} />
          </label>
        )}
        <span className="muted">Surfaces {onBoundary ? '' : '(this quantity is not on the boundary)'}</span>
        <ul className="results-list" aria-label="Boundary groups">
          {info.boundary_groups.map((g) => (
            <li key={g.name}>
              <label>
                <input type="checkbox" checked={shown.has(g.name)} onChange={() => toggle(g.name)} />
                <span className="results-objname">{g.name}</span>
                <span className="muted results-count">{g.faces}</span>
              </label>
            </li>
          ))}
        </ul>
      </aside>
      <div className="results-main">
        <SectionControls bounds={info.bounds} axis={axis} setAxis={setAxis} pos={pos} setPos={setPos} />
        <div className="results-toolbar">
          <ZStretch zScale={zScale} setZScale={setZScale} />
          <ColorBar lo={lo} hi={hi} log={log} label={quantity === 'indicator' ? 'error indicator' : info.labels[quantity] || quantity} />
        </div>
        <div className="mesh-stage palace-stage" data-tour="palace-fields-stage">
          <Suspense fallback={<p className="muted">Loading the 3D view…</p>}>
            <MeshScene layers={layers} visible={visible} display="solid" section={section} zScale={zScale} bounds={info.bounds} fitKey={path} />
          </Suspense>
        </div>
        <p className="muted">
          Palace&apos;s values, not redimensionalized (relative); a field that jumps across a material face is averaged
          there.
        </p>
      </div>
    </div>
  )
}

/**
 * The viridis color bar with its end values and the quantity's name.
 *
 * @param {object} props
 * @param {number} props.lo Value at the left end.
 * @param {number} props.hi Value at the right end.
 * @param {boolean} props.log True when the scale is log10.
 * @param {string} props.label Name of the quantity.
 * @returns {JSX.Element} The color bar.
 */
function ColorBar({ lo, hi, log, label }) {
  const stops = STOPS.map((s, i) => `rgb(${s.map((c) => Math.round(c * 255)).join(',')}) ${(i / (STOPS.length - 1)) * 100}%`)
  return (
    <span className="palace-colorbar" aria-label="Color scale">
      <span>{fmt(lo, 3)}</span>
      <span className="palace-colorbar-ramp" style={{ background: `linear-gradient(to right, ${stops.join(',')})` }} />
      <span>{fmt(hi, 3)}</span>
      <span className="muted">
        {label}
        {log ? ' (log)' : ''}
      </span>
    </span>
  )
}
