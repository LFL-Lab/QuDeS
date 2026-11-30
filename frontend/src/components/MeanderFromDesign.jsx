import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, Loader2, Play, Square } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import DesignViewer from './DesignViewer.jsx'
import LineChart from './LineChart.jsx'
import MeanderCuts from './MeanderCuts.jsx'
import SaveSimulationButton from './SaveSimulation.jsx'
import GdsSourcePanel from './GdsSourcePanel.jsx'
import useGdsSource from '../hooks/useGdsSource.js'
import designState from '../state/designState.js'
import { bodiesDesign } from '../utils/gdsSource.js'
import { designContext, loadSettings, normalizeSettings } from '../sim/simSettings.js'
import useNarrow from '../hooks/useNarrow.js'
import { wsStorage } from '../workspace/workspace.js'
import './MeanderFromDesign.css'

const STORE = 'qudes.meanderDesign.v1:'
const SOURCE_KEY = 'qudes.meanderDesign.source.v1'
// Where the layout comes from: the design loaded on the Simulate page, or the cell open in GDS 4 Fab.
const SOURCES = [
  ['simulate', 'Simulate page'],
  ['gds', 'GDS 4 Fab'],
]
const DEFAULTS = { r_bend: '0.3', f_min_ghz: '2', f_max_ghz: '12' }
const VIEW_TOOLS = ['component', 'measure']
// Below this width of its own area (px), for example with the assistant drawer open, the page uses one column.
const NARROW_BELOW_PX = 760
// Status polling while a job runs: the interval, the cap on the backed-off retry (ms) and the failed reads in a row
// after which the page gives up because the backend is gone.
const STATUS_INTERVAL_MS = 1000
const MAX_STATUS_RETRY_MS = 15000
const MAX_STATUS_FAILURES = 20
// Wait after the last change to the inputs before the mapping is asked for (ms).
const PREVIEW_DELAY_MS = 200

/** A number to `d` significant digits, or an en dash when it is missing or not finite. */
const fmt = (v, d = 5) => (v == null || !Number.isFinite(v) ? '–' : Number(v.toPrecision(d)).toString())

function readStore(script) {
  try {
    return { ...DEFAULTS, ...(JSON.parse(wsStorage.getItem(STORE + script) || 'null') ?? {}) }
  } catch {
    return { ...DEFAULTS }
  }
}

function readSource() {
  try {
    return wsStorage.getItem(SOURCE_KEY) === 'gds' ? 'gds' : 'simulate'
  } catch {
    return 'simulate'
  }
}

function writeStore(script, value) {
  try {
    wsStorage.setItem(STORE + script, JSON.stringify(value))
  } catch {
    // A private window or blocked storage: the inputs are just not remembered.
  }
}

/** How a free end is read, for the table. */
function endText(e) {
  if (e.kind === 'short') return 'short to ground'
  if (e.kind === 'load') return `open, on ${e.meets || 'metal'} (its capacitance is not in the model)`
  return 'open'
}

/** The lone-CPW connecting lines of one end as text: "310 µm (w 12, g 7)". */
function linesText(list) {
  if (!list?.length) return 'none'
  return list.map((x) => `${fmt(x.length_um, 5)} µm (w ${fmt(x.w_um, 4)}, g ${fmt(x.g_um, 4)})`).join(' + ')
}

function NumIn({ value, onChange, label, width = 56 }) {
  return (
    <input type="number" step="any" className="md-num" style={{ width }} value={value ?? ''} aria-label={label}
      onChange={(e) => onChange(e.target.value)} />
  )
}

/**
 * Modules > Meander resonator > From the design (backend/services/meander_design, /api/meander-design).
 *
 * Takes a CPW resonator of the design loaded on the Simulate page, or of the cell open in GDS 4 Fab, and maps it onto
 * L. Chen's coupled-line profile:
 * the meander's N parallel straights are the N-port coupled block, and the rest of the line (the lead-in, the tail, the
 * bends) is connecting line. The model is Chen's, unchanged (`chen_meander.py`); the page only measures the design to
 * fill Chen's inputs (N, d, s, w, g, the far end, and L, C from 2D cross-sections solved with Palace) and says where the drawn line differs
 * from Chen's profile. The drawing shows which part is which on the layout.
 *
 * @returns {JSX.Element}
 */
export default function MeanderFromDesign() {
  const [fitRef, narrow] = useNarrow(NARROW_BELOW_PX)
  const [cur, setCur] = useState(null)
  // 'loading' | 'no-design' | 'ready'
  const [phase, setPhase] = useState('loading')
  const [palace, setPalace] = useState(null)
  const [routes, setRoutes] = useState(null)
  const [showAll, setShowAll] = useState(false)
  const [route, setRoute] = useState(null)
  const [inputs, setInputs] = useState(DEFAULTS)
  const [preview, setPreview] = useState(null)
  const [job, setJob] = useState(null)
  const [error, setError] = useState(null)
  const [cutOverlay, setCutOverlay] = useState(null)
  const [viewMode, setViewMode] = useState('component')
  const [hovered, setHovered] = useState(null)
  const [source, setSourceState] = useState(readSource)
  const fromGds = source === 'gds'
  const gds = useGdsSource(fromGds)
  const gdsRef = gds.ref
  // What the requests carry: the GDS cell with its roles, or nothing (the Simulate design).
  const gdsArg = fromGds ? gdsRef : undefined
  const refKey = gdsRef ? JSON.stringify([gdsRef, gds.stamp]) : null
  const [bodies, setBodies] = useState(null)
  const gdsView = useMemo(() => bodiesDesign(bodies), [bodies])
  const setSource = (next) => {
    try {
      wsStorage.setItem(SOURCE_KEY, next)
    } catch {
      // Blocked storage: the choice is just not remembered.
    }
    setRoutes(null)
    setRoute(null)
    setJob(null)
    setCutOverlay(null)
    setPreview(null)
    setError(null)
    setSourceState(next)
  }

  useEffect(() => {
    let live = true
    api.design
      .current()
      .then((c) => {
        if (!live) return
        if (!c?.design) {
          setPhase('no-design')
          return
        }
        setCur(c)
        setInputs(readStore(c.script_path))
        setPhase('ready')
      })
      .catch((e) => {
        if (!live) return
        setError(stripStatusLoose(e.message))
        setPhase((p) => (p === 'loading' ? 'no-design' : p))
      })
    api.meanderDesign.palace().then((r) => live && setPalace(r)).catch((e) => live && setPalace({ ok: false, detail: stripStatusLoose(e.message) }))
    api.meanderDesign.status().then((s) => { if (live && s.state !== 'idle') setJob(s) }).catch(() => {})
    return () => {
      live = false
    }
  }, [])

  // The bodies of the GDS cell, for the viewer (the strips split off the ground show as components of their own).
  useEffect(() => {
    if (!fromGds || !gdsRef) {
      setBodies(null)
      return undefined
    }
    let live = true
    api.gdsSource.bodies(gdsRef).then((b) => live && setBodies(b)).catch((e) => live && setError(stripStatusLoose(e.message)))
    return () => {
      live = false
    }
  }, [refKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const inputsKey = fromGds ? `gds:${gds.doc?.path ?? ''}` : cur?.script_path
  useEffect(() => {
    if (inputsKey) setInputs(readStore(inputsKey))
  }, [inputsKey])

  useEffect(() => {
    if (fromGds ? !gdsRef : !cur) return undefined
    let live = true
    api.meanderDesign
      .routes(gdsArg)
      .then((r) => {
        if (!live) return
        setRoutes(r.routes)
        setRoute((old) =>
          old && r.routes.some((x) => x.component === old) ? old : ((r.routes.find((x) => x.resonator) ?? r.routes[0])?.component ?? null),
        )
      })
      .catch((e) => live && setError(stripStatusLoose(e.message)))
    return () => {
      live = false
    }
  }, [cur, fromGds, refKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // While a job runs, read its status once a second; a failed read is retried a little later each time.
  const statusFails = useRef(0)
  useEffect(() => {
    if (job?.state !== 'running') return undefined
    let wait = STATUS_INTERVAL_MS
    if (statusFails.current) wait = Math.min(STATUS_INTERVAL_MS * 2 ** statusFails.current, MAX_STATUS_RETRY_MS)
    const t = setTimeout(() => {
      api.meanderDesign.status().then((s) => {
        statusFails.current = 0
        setJob(s)
      }).catch((e) => {
        statusFails.current += 1
        setError(stripStatusLoose(e.message))
        if (statusFails.current < MAX_STATUS_FAILURES) setJob((j) => (j ? { ...j } : j))
      })
    }, wait)
    return () => clearTimeout(t)
  }, [job])

  // The mapping of the picked route onto Chen's profile; it needs no field solve, so it follows the pick at once.
  useEffect(() => {
    if (!route) return undefined
    let live = true
    setPreview(null)
    const t = setTimeout(() => {
      api.meanderDesign
        .preview(route, gdsArg)
        .then((r) => live && setPreview({ route, ...r }))
        .catch((e) => live && setPreview({ route, error: stripStatusLoose(e.message) }))
    }, PREVIEW_DELAY_MS)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [route, refKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k) => (v) => {
    const next = { ...inputs, [k]: v }
    setInputs(next)
    if (inputsKey) writeStore(inputsKey, next)
  }
  const running = job?.state === 'running'
  const result = job?.state === 'done' && job.result?.route === route ? job.result : null
  const mapping = preview?.route === route && !preview.error ? preview : null
  const profile = result?.profile ?? mapping?.profile ?? null

  const run = () => {
    setError(null)
    // A GDS cell has no model settings of its own: the substrate is the default (350 um silicon).
    const settings = fromGds ? { model: {} } : normalizeSettings(loadSettings(cur.script_path, designContext(cur.design, cur.script_path)))
    api.meanderDesign.estimate(settings, { route, ...inputs }, gdsArg).then(setJob).catch((e) => setError(stripStatusLoose(e.message)))
  }

  // Outlines on the layout: the coupled block, the bends and the connecting lines, and the picked cut.
  const overlay = useMemo(() => {
    const out = []
    if (profile?.parts) {
      out.push({ polygons: profile.parts.coupled, tone: 'self' }, { polygons: profile.parts.bends, tone: 'bend' },
        { polygons: profile.parts.connecting, tone: 'single' })
    }
    return [...out, ...(cutOverlay ?? [])]
  }, [profile, cutOverlay])
  const series = result
    ? [{ id: 'z', label: '|Z_in|', color: 'var(--color-accent)', x: result.sweep.f_ghz, y: result.sweep.abs_z_ohm }]
    : []

  const sourceSwitch = (
    <div className="md-model" role="radiogroup" aria-label="Layout source">
      {SOURCES.map(([id, label]) => (
        <label key={id}>
          <input type="radio" name="md-source" value={id} checked={source === id} onChange={() => setSource(id)} /> {label}
        </label>
      ))}
    </div>
  )
  if (!fromGds && phase === 'loading') return <p className="muted md-pad"><Loader2 size={14} className="spin" /> Loading the design…</p>
  if (!fromGds && phase === 'no-design') {
    return (
      <div className="md-pad">
        {sourceSwitch}
        <p className="muted">No design is loaded. Load one on the <Link to="/simulate">Simulate</Link> page, or use the layout open in GDS 4 Fab.</p>
      </div>
    )
  }
  const viewDesign = fromGds ? gdsView : cur?.design
  const shown = (routes ?? []).filter((r) => showAll || r.resonator || r.component === route)

  return (
    <div ref={fitRef} className={'md-page' + (narrow ? ' is-narrow' : '')} data-tour="meander-design">
      <div className="md-view">
        {viewDesign && (
        <DesignViewer
          design={viewDesign}
          fitKey={fromGds ? `${gdsRef?.doc_id}:${gdsRef?.cell}` : (cur.loaded_at ?? cur.script_path)}
          visibility={designState.visibility}
          mode={viewMode}
          onModeChange={setViewMode}
          tools={VIEW_TOOLS}
          hovered={hovered}
          onHover={setHovered}
          onSelect={(name) => name && routes?.some((r) => r.component === name) && setRoute(name)}
          selectedComponents={route ? [route] : []}
          overlay={overlay}
        />
        )}
        <p className="muted md-legend">
          <i className="md-key md-coupled" /> the N-line coupled block <i className="md-key md-bend" /> bends{' '}
          <i className="md-key md-single" /> connecting lines
        </p>
      </div>

      <div className="md-panel">
        {sourceSwitch}
        {fromGds && <GdsSourcePanel src={gds} strip />}
        {fromGds && bodies?.notes?.map((n) => <p key={n} className="muted">{n}</p>)}
        <p className="muted">
          The model is L. Chen&apos;s (thesis §3.4-3.5), as in &quot;By hand&quot;. The app only measures the design to fill
          its inputs: it finds the meander&apos;s N parallel straights, reads their length d, spacing s, width w and gap g and
          the far end, and solves the 2D cross-sections for L and C with Palace. Everything else on the line is a connecting
          lone CPW of its measured length.
        </p>
        {palace && !palace.ok && (
          <p className="md-error">
            <AlertTriangle size={14} /> Palace is not available on this computer, and this mode solves its cross-sections
            with Palace only: {palace.detail || 'not found'}.
          </p>
        )}

        {routes && !routes.length && <p className="muted">No CPW in this design: no strip of signal metal with a gap to the ground plane on both sides.</p>}
        {!!routes?.length && (
          <>
            <div className="sim-table-scroll">
              <table className="sim-table md-table">
                <thead>
                  <tr><th>Route</th><th>Line (µm)</th><th>N</th><th>Ends</th></tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.component} className={r.component === route ? 'picked' : ''} onClick={() => setRoute(r.component)}>
                      <td className="md-name">{r.component}</td>
                      <td>{r.error ? <span className="md-error" title={r.error}>cannot read</span> : fmt(r.line_um, 5)}</td>
                      <td>{r.error ? '–' : r.n}</td>
                      <td>{(r.ends ?? []).map((e) => `${e.which}: ${e.kind}`).join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <label className="md-all">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Show every route
              ({routes.length}), not only the ones that look like resonators
            </label>
          </>
        )}

        <div className="md-model">
          <label title="Share of each bend counted as coupled line, as in the By hand mode (the thesis fits 0.3 for its device)">
            r_bend <NumIn value={inputs.r_bend} onChange={set('r_bend')} label="r_bend" width={52} />
          </label>
          <label>
            Search (GHz) <NumIn value={inputs.f_min_ghz} onChange={set('f_min_ghz')} label="From GHz" width={48} /> –{' '}
            <NumIn value={inputs.f_max_ghz} onChange={set('f_max_ghz')} label="To GHz" width={48} />
          </label>
        </div>

        <div className="md-actions">
          {running ? (
            <button type="button" className="btn" onClick={() => api.meanderDesign.cancel().then(setJob).catch((e) => setError(stripStatusLoose(e.message)))}>
              <Square size={14} /> Stop
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={run} disabled={!mapping || palace?.ok === false}>
              <Play size={14} /> Find the resonances
            </button>
          )}
          {running && (
            <span className="muted"><Loader2 size={14} className="spin" /> {job.progress?.stage ?? 'working'}
              {job.progress?.fraction != null && ` (${Math.round(job.progress.fraction * 100)}%)`}</span>
          )}
          {job?.state === 'error' && <span className="md-error">{job.error?.split('\n')[0]}</span>}
          {job?.state === 'cancelled' && <span className="muted">Stopped.</span>}
          <SaveSimulationButton kinds={['estimate.meander-design']} label="Save results" />
        </div>
        {error && <p className="md-error">{error}</p>}
        {preview?.route === route && preview.error && <p className="md-error">{route}: {preview.error}</p>}

        {profile && (
          <section className="md-map" aria-label={`How ${route} maps onto Chen's profile`}>
            <h3>How the drawn line maps onto Chen&apos;s profile</h3>
            <table className="md-facts">
              <tbody>
                <tr><th>N (straights, the coupled lines)</th><td>{profile.n}</td></tr>
                <tr><th>d, the coupled length of each</th><td>{fmt(profile.d_um, 6)} µm</td></tr>
                <tr><th>s, center-to-center spacing</th><td>{fmt(profile.s_um, 5)} µm{profile.pitch_spread > 0.01 ? ` (spacings differ by ${fmt(100 * profile.pitch_spread, 2)} %)` : ''}</td></tr>
                <tr><th>w, g of the meander</th><td>{fmt(profile.w_um, 4)}, {fmt(profile.g_um, 4)} µm</td></tr>
                {(mapping ?? result) && (
                  <>
                    <tr><th>Probe end (open start of line 0)</th><td>{endText((mapping ?? result).ends[0])}</td></tr>
                    <tr><th>Far end</th><td>{endText((mapping ?? result).ends[1])}</td></tr>
                  </>
                )}
                <tr><th>Lead-in, a lone CPW before line 0</th><td>{linesText(profile.lead_in)}</td></tr>
                <tr><th>Tail, a lone CPW after the last line</th><td>{linesText(profile.tail)}</td></tr>
              </tbody>
            </table>
            {!!profile.bends.length && (
              <details>
                <summary>
                  Bends: drawn length against Chen&apos;s π s = {fmt(Math.PI * profile.s_um, 5)} µm (the model uses π s)
                </summary>
                <table className="sim-table md-bends">
                  <thead><tr><th>Bend</th><th>End</th><th>Drawn (µm)</th><th>Chen π s (µm)</th></tr></thead>
                  <tbody>
                    {profile.bends.map((b, i) => (
                      <tr key={i}><td>{i + 1}</td><td>{b.side}</td><td>{fmt(b.drawn_um, 5)}</td><td>{fmt(b.chen_um, 5)}</td></tr>
                    ))}
                  </tbody>
                </table>
                <p className="muted">
                  A drawn bend is the stretch of line between the coupled parts of two neighboring straights: its
                  fillet plus whatever the two straights have beyond their common length d.
                </p>
              </details>
            )}
            <details>
              <summary>Straights: length, and what lies beyond the common coupled length</summary>
              <table className="sim-table md-bends">
                <thead><tr><th>Line</th><th>Length (µm)</th><th>Beyond d, low end (µm)</th><th>Beyond d, high end (µm)</th></tr></thead>
                <tbody>
                  {profile.straights.map((x, i) => (
                    <tr key={i}><td>{i}</td><td>{fmt(x.length_um, 6)}</td><td>{fmt(x.beyond_low_um, 4)}</td><td>{fmt(x.beyond_high_um, 4)}</td></tr>
                  ))}
                </tbody>
              </table>
            </details>
            <table className="md-facts">
              <tbody>
                <tr><th>Drawn length of the resonator</th><td>{fmt(profile.drawn_um, 7)} µm</td></tr>
                <tr><th>Chen&apos;s N d + (N − 1) π s</th><td>{fmt(profile.meander_chen_um, 7)} µm</td></tr>
                <tr><th>Chen&apos;s length with the connecting lines</th><td>{fmt(profile.chen_um, 7)} µm</td></tr>
                <tr><th>Chen minus drawn</th><td>{fmt(profile.difference_um, 4)} µm</td></tr>
              </tbody>
            </table>
            {!!mapping?.notes?.length && <p className="muted">{mapping.notes.join('; ')}.</p>}
          </section>
        )}

        {result && (
          <section className="md-result" aria-label="Resonances">
            <h3>Resonances</h3>
            <table className="md-facts">
              <tbody>
                {result.modes_ghz.map((f, i) => <tr key={i}><th>Mode {i}</th><td>{fmt(f, 7)} GHz</td></tr>)}
                <tr><th>Same length, not meandered</th><td>{fmt(result.unmeandered_f0_ghz, 6)} GHz</td></tr>
                <tr><th>Lone CPW Z0, v/c</th><td>{fmt(result.z0_single_ohm, 4)} Ω, {fmt(result.v_single_over_c, 4)}</td></tr>
                <tr><th>Lone CPW L, C per length</th><td>{fmt(result.lines.L1_nH_m, 5)} nH/m, {fmt(result.lines.C1_pF_m, 5)} pF/m</td></tr>
              </tbody>
            </table>
            {!result.modes_ghz.length && <p className="muted">No resonance between {job.request?.f_min_ghz} and {job.request?.f_max_ghz} GHz: widen the search range.</p>}
            <LineChart series={series} xLabel="Frequency (GHz)" yLabel="|Z_in| (Ω)" logY tools exportName="meander-design"
              vlines={result.modes_ghz.map((f, i) => ({ x: f, label: `mode ${i}` }))} />
            <MeanderCuts route={route} result={result} onOverlay={setCutOverlay} />
          </section>
        )}
      </div>
    </div>
  )
}
