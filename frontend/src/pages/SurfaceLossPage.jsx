import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Loader2, Play, Square } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import LineChart from '../components/LineChart.jsx'
import PathText from '../components/PathText.jsx'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import useNarrow from '../hooks/useNarrow.js'
import './SurfaceLossPage.css'

const STORE = 'qudes.surfaceLoss.v1'
const LAYERS = [
  { id: 'ma', label: 'MA', title: 'Metal-air: the oxide on top of and beside the metal' },
  { id: 'ms', label: 'MS', title: 'Metal-substrate: the layer under the metal' },
  { id: 'sa', label: 'SA', title: 'Substrate-air: the bare substrate surface in the gaps' },
]
const DEFAULTS = {
  kind: 'cpw', width_um: '10', gap_um: '6', eps_s: '11.45', freq_ghz: '5',
  layers: Object.fromEntries(LAYERS.map((l) => [l.id, { thickness_nm: '3', eps_r: '10', tan_delta: '2e-3' }])),
  substrate_tan_delta: '1e-7', edge_cutoff_um: '',
  metal_um: '0.2', substrate_um: '500', ground_um: '200', corner_um: '', mesh_min_um: '', order: '2', amr_iterations: '0',
}
const ROWS = [...LAYERS, { id: 'substrate', label: 'Substrate', title: 'The bulk substrate' }]
const COLORS = { q_total: 'var(--color-accent)', q_ma: '#8b5cf6', q_ms: '#e07a2f', q_sa: '#2f9e6e' }

// Below this width of its own area (px), for example with the assistant drawer open, the page uses one column.
const NARROW_BELOW_PX = 740
// The inputs must stay unchanged this long (ms) before the analytic model is asked, because each request is recorded
// as a run in the Simulation Tracker.
const ANALYTIC_DELAY_MS = 600
// Palace status polling: the normal interval, the cap on the backed-off retry delay (ms), and the failed reads in a
// row after which the page stops asking.
const STATUS_INTERVAL_MS = 1000
const MAX_STATUS_RETRY_MS = 15000
const MAX_STATUS_FAILURES = 20

/** A number in exponent form to `d` significant figures, or '–' when it is not a number. */
const fmt = (v, d = 3) => (v == null || !Number.isFinite(v) ? '–' : v.toExponential(d - 1))

/** A number to `d` significant figures, in exponent form outside 1e-2 to 1e4. */
function sci(v, d = 3) {
  if (v == null || !Number.isFinite(v)) return '–'
  if (Math.abs(v) >= 1e-2 && Math.abs(v) < 1e4) return Number(v.toPrecision(d)).toString()
  return v.toExponential(d - 1)
}

function readStore() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || 'null') ?? {}
    return { ...DEFAULTS, ...s, layers: { ...DEFAULTS.layers, ...s.layers } }
  } catch {
    return DEFAULTS
  }
}

function writeStore(v) {
  try {
    localStorage.setItem(STORE, JSON.stringify(v))
  } catch {
    // A private window or blocked storage: the inputs are just not remembered.
  }
}

function Num({ value, onChange, label, placeholder, width = 70, title }) {
  return (
    <input type="number" step="any" className="sl-num" style={{ width }} value={value ?? ''} placeholder={placeholder}
      aria-label={label} title={title} onChange={(e) => onChange(e.target.value)} />
  )
}

/** The request body from the inputs. Blank fields are dropped so the backend's defaults apply. */
function body(v) {
  const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, x]) => x !== '' && x != null))
  const layers = Object.fromEntries(LAYERS.map((l) => [l.id, clean(v.layers[l.id])]))
  return { ...clean({ ...v, layers: undefined }), layers }
}

/**
 * Modules > Surface loss (backend services/surface_loss).
 *
 * It shows how much of a CPW's or a pad pair's electric energy sits in the nm-thin lossy layers at the metal-air (MA),
 * metal-substrate (MS) and substrate-air (SA) interfaces, and the Q and T1 bound that gives.
 *
 * Two methods run side by side so they can be compared with each other:
 * the analytic conformal map, recomputed as you type, and a 2D Palace cross-section with finite metal and substrate,
 * run on this computer as a background job. Both cut the edge field off at the interface-layer thickness.
 *
 * @returns {JSX.Element}
 */
export default function SurfaceLossPage() {
  const [fitRef, narrow] = useNarrow(NARROW_BELOW_PX)
  const [v, setV] = useState(readStore)
  const [analytic, setAnalytic] = useState(null)
  const [aError, setAError] = useState(null)
  // Whether Palace can run here: { ok, detail }.
  const [palace, setPalace] = useState(null)
  const [job, setJob] = useState(null)
  const [error, setError] = useState(null)
  const lastAsked = useRef(null) // the request body last sent, to not send the same one twice in a row

  const update = (patch) =>
    setV((old) => {
      const next = { ...old, ...patch }
      writeStore(next)
      return next
    })
  const set = (k) => (x) => update({ [k]: x })
  const setLayer = (id, k) => (x) => update({ layers: { ...v.layers, [id]: { ...v.layers[id], [k]: x } } })

  // Recompute the analytic model once the inputs have stopped changing, and only when the request differs from the last.
  useEffect(() => {
    let live = true
    const t = setTimeout(() => {
      const request = body(v)
      const asked = JSON.stringify(request)
      if (asked === lastAsked.current) return
      lastAsked.current = asked
      api.modules
        .surfaceLoss(request)
        .then((r) => {
          if (!live) return
          setAnalytic(r)
          setAError(null)
        })
        .catch((e) => {
          if (!live) return
          setAnalytic(null)
          setAError(stripStatusLoose(e.message))
        })
    }, ANALYTIC_DELAY_MS)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [v])

  useEffect(() => {
    let live = true
    api.modules
      .palaceAvailable()
      .then((r) => {
        if (live) setPalace(r)
      })
      .catch((e) => {
        if (live) setPalace({ ok: false, detail: stripStatusLoose(e.message) })
      })
    api.modules
      .palaceStatus()
      .then((s) => {
        if (live && s.state !== 'idle') setJob(s)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])

  // While the Palace run goes, read its status once a second. A failed read (a backend restart) is retried a little
  // later each time, so the page does not show the run as going forever.
  const statusFails = useRef(0)
  useEffect(() => {
    if (job?.state !== 'running') return undefined
    let wait = STATUS_INTERVAL_MS
    if (statusFails.current) wait = Math.min(STATUS_INTERVAL_MS * 2 ** statusFails.current, MAX_STATUS_RETRY_MS)
    const readStatus = () => api.modules.palaceStatus().then((st) => {
      statusFails.current = 0
      setError(null)
      setJob(st)
    }).catch((e) => {
      statusFails.current += 1
      setError(stripStatusLoose(e.message))
      // A fresh copy of the job re-runs this effect, which asks again.
      if (statusFails.current < MAX_STATUS_FAILURES) setJob((cur) => (cur ? { ...cur } : cur))
    })
    const t = setTimeout(readStatus, wait)
    return () => clearTimeout(t)
  }, [job])

  function runPalace() {
    setError(null)
    api.modules.palaceStart(body(v)).then(setJob).catch((e) => setError(stripStatusLoose(e.message)))
  }

  const running = job?.state === 'running'
  const pal = job?.state === 'done' ? job.result : null
  const palStale = pal && JSON.stringify(job.request) !== JSON.stringify(body(v))
  const byName = (r) => Object.fromEntries((r?.interfaces ?? []).map((i) => [i.name, i]))
  const a = byName(analytic)
  const p = byName(pal)

  const series = useMemo(() => {
    const scan = analytic?.scan ?? []
    if (!scan.length) return []
    const x = scan.map((s) => s.width_um)
    return [
      { id: 'q_total', label: 'Total', color: COLORS.q_total, x, y: scan.map((s) => s.q_total) },
      ...LAYERS.map((l) => ({ id: `q_${l.id}`, label: l.label, color: COLORS[`q_${l.id}`], x, y: scan.map((s) => s[`q_${l.id}`]), dash: true })),
    ]
  }, [analytic])

  const cpw = v.kind === 'cpw'
  return (
    <div ref={fitRef} className={'sl-page' + (narrow ? ' is-narrow' : '')}>
      <div className="sl-inputs">
        <h2>Surface loss</h2>
        <p className="muted">
          The share of the field energy in the thin lossy layers at the metal and substrate surfaces (two-level-system
          loss), and the Q and T1 bound it sets: 1/Q = Σ p·tan δ. Analytic (instant) and Palace (a 2D cross-section on this
          computer) side by side - a stand-alone module; it does not feed the Simulate page.
        </p>

        <fieldset className="sl-group">
          <legend>Geometry</legend>
          <div className="sl-radios" role="radiogroup" aria-label="Structure">
            <label><input type="radio" name="sl-kind" checked={cpw} onChange={() => update({ kind: 'cpw' })} /> CPW</label>
            <label><input type="radio" name="sl-kind" checked={!cpw} onChange={() => update({ kind: 'pads' })} /> Two pads</label>
          </div>
          <div className="sl-row">
            <label title={cpw ? 'Center conductor width' : 'Width of each pad'}>
              {cpw ? 'Center width' : 'Pad width'} (µm) <Num value={v.width_um} onChange={set('width_um')} label="Width (µm)" />
            </label>
            <label title={cpw ? 'Gap to ground on each side' : 'Gap between the pads'}>
              Gap (µm) <Num value={v.gap_um} onChange={set('gap_um')} label="Gap (µm)" />
            </label>
            <label>ε substrate <Num value={v.eps_s} onChange={set('eps_s')} label="Substrate permittivity" width={60} /></label>
            <label title="For the T1 bound: T1 = Q / 2πf">f (GHz) <Num value={v.freq_ghz} onChange={set('freq_ghz')} label="Frequency (GHz)" width={60} /></label>
          </div>
        </fieldset>

        <fieldset className="sl-group">
          <legend>Interface layers</legend>
          <table className="sim-table sl-layers">
            <thead>
              <tr><th /><th>Thickness (nm)</th><th>ε</th><th>tan δ</th></tr>
            </thead>
            <tbody>
              {LAYERS.map((l) => (
                <tr key={l.id}>
                  <th title={l.title}>{l.label}</th>
                  <td><Num value={v.layers[l.id].thickness_nm} onChange={setLayer(l.id, 'thickness_nm')} label={`${l.label} thickness (nm)`} width={52} /></td>
                  <td><Num value={v.layers[l.id].eps_r} onChange={setLayer(l.id, 'eps_r')} label={`${l.label} permittivity`} width={52} /></td>
                  <td><Num value={v.layers[l.id].tan_delta} onChange={setLayer(l.id, 'tan_delta')} label={`${l.label} loss tangent`} width={68} /></td>
                </tr>
              ))}
              <tr>
                <th>Substrate</th>
                <td colSpan={2} className="muted">bulk</td>
                <td><Num value={v.substrate_tan_delta} onChange={set('substrate_tan_delta')} label="Substrate loss tangent" width={68} /></td>
              </tr>
            </tbody>
          </table>
          <p className="muted sl-note">The defaults (3 nm, ε 10, tan δ 2·10⁻³) are placeholder values; set your own.</p>
        </fieldset>

        <fieldset className="sl-group">
          <legend>Analytic</legend>
          <div className="sl-row">
            <label title="The edge field diverges; it is cut off this far from each metal edge. Blank: the thinnest layer's thickness (the thin-layer model stops holding closer than that).">
              Edge cutoff (µm) <Num value={v.edge_cutoff_um} onChange={set('edge_cutoff_um')} label="Edge cutoff (µm)" placeholder="auto" />
            </label>
          </div>
          <p className="muted sl-note">Zero-thickness metal on a substrate much thicker than the line; a CPW&apos;s ground is infinite.</p>
        </fieldset>

        <fieldset className="sl-group">
          <legend>Palace cross-section</legend>
          <div className="sl-row">
            <label>Metal (µm) <Num value={v.metal_um} onChange={set('metal_um')} label="Metal thickness (µm)" width={60} /></label>
            <label>Substrate (µm) <Num value={v.substrate_um} onChange={set('substrate_um')} label="Substrate thickness (µm)" width={60} /></label>
            {cpw && <label title="Ground metal beyond each gap">Ground (µm) <Num value={v.ground_um} onChange={set('ground_um')} label="Ground width (µm)" width={60} /></label>}
          </div>
          <div className="sl-row">
            <label title="Element size at the metal's corners. Blank: the thinnest layer's thickness. The result keeps growing as it shrinks (logarithmically), because the edge field never converges, so the layer thickness is the cutoff.">
              Corner mesh (µm) <Num value={v.corner_um} onChange={set('corner_um')} label="Corner mesh (µm)" placeholder="auto" width={60} />
            </label>
            <label title="Element size along the metal. Blank: a quarter of the metal thickness, at most 1/20 of the width or gap.">
              Edge mesh (µm) <Num value={v.mesh_min_um} onChange={set('mesh_min_um')} label="Edge mesh (µm)" placeholder="auto" width={60} />
            </label>
            <label>Order <Num value={v.order} onChange={set('order')} label="Finite-element order" width={44} /></label>
            <label title="Adaptive mesh refinement passes. It refines the corners without limit (no converged value there): 0 keeps the cutoff at the corner mesh.">
              AMR <Num value={v.amr_iterations} onChange={set('amr_iterations')} label="AMR iterations" width={44} />
            </label>
          </div>
          {palace && !palace.ok && (
            <p className="sl-error"><AlertTriangle size={14} /> Palace cannot run here: {palace.detail || 'not found'} (site.json, palace_local).</p>
          )}
          <div className="sl-actions">
            {running ? (
              <button type="button" className="btn" onClick={() => api.modules.palaceCancel().then(setJob).catch((e) => setError(stripStatusLoose(e.message)))}>
                <Square size={14} /> Cancel
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={runPalace} disabled={palace?.ok === false}>
                <Play size={14} /> Run Palace
              </button>
            )}
            {running && <span className="muted"><Loader2 size={14} className="spin" /> {job.stage ?? 'working'}</span>}
            {job?.state === 'error' && <span className="sl-error">{job.error?.split('\n')[0]}</span>}
            {job?.state === 'cancelled' && <span className="muted">Canceled.</span>}
          </div>
          {error && <p className="sl-error">{error}</p>}
        </fieldset>
      </div>

      <div className="sl-results">
        <div className="sl-actions">
          <SaveSimulationButton kinds={['estimate.surface-loss']} label="Save analytic results" />
          {pal && <SaveSimulationButton kinds={['estimate.surface-loss-palace']} label="Save Palace results" />}
        </div>
        {aError && <p className="sl-error">{aError}</p>}
        <div className="sim-table-scroll">
          <table className="sim-table sl-table" aria-label="Participation and Q">
            <thead>
              <tr>
                <th />
                <th title="Participation: the share of the electric energy">p analytic</th>
                <th>Q analytic</th>
                <th>p Palace</th>
                <th>Q Palace</th>
                <th title="Palace over analytic">ratio</th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map((r) => (
                <tr key={r.id}>
                  <th title={r.title}>{r.label}</th>
                  <td>{fmt(a[r.id]?.p)}</td>
                  <td>{fmt(a[r.id]?.q)}</td>
                  <td>{fmt(p[r.id]?.p)}</td>
                  <td>{fmt(p[r.id]?.q)}</td>
                  <td>{a[r.id] && p[r.id] ? sci(p[r.id].p / a[r.id].p) : '–'}</td>
                </tr>
              ))}
              <tr className="sl-total">
                <th>Total Q</th>
                <td />
                <td>{fmt(analytic?.q_total)}</td>
                <td />
                <td>{fmt(pal?.q_total)}</td>
                <td>{analytic?.q_total && pal?.q_total ? sci(pal.q_total / analytic.q_total) : '–'}</td>
              </tr>
              <tr className="sl-total">
                <th title="Q / 2πf at the frequency given">T1 bound (µs)</th>
                <td />
                <td>{sci(analytic?.t1_us)}</td>
                <td />
                <td>{sci(pal?.t1_us)}</td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>
        <p className="muted sl-note">
          {analytic && <>Analytic: edge cutoff {sci(analytic.edge_cutoff_um)} µm, C = {sci(analytic.c_F_per_m * 1e12)} pF/m. </>}
          {pal && (
            <>
              Palace: corner mesh {sci(pal.settings?.corner_um)} µm, edge mesh {sci(pal.settings?.mesh_min_um)} µm, order {pal.settings?.order}
              {pal.c_F_per_m != null && <>, C = {sci(pal.c_F_per_m * 1e12)} pF/m</>}. Run folder: <PathText>{pal.folder}</PathText>
              {palStale && <b> - the inputs have changed since this run.</b>}
            </>
          )}
        </p>

        {pal?.history?.length > 1 && (
          <div className="sim-table-scroll">
            <table className="sim-table sl-table" aria-label="Adaptive mesh iterations">
              <thead>
                <tr><th>AMR pass</th>{ROWS.map((r) => <th key={r.id}>p {r.label}</th>)}</tr>
              </thead>
              <tbody>
                {pal.history.map((h) => (
                  <tr key={h.iteration}><th>{h.iteration}</th>{ROWS.map((r) => <td key={r.id}>{fmt(h[r.id], 4)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {series.length > 0 && (
          <div className="sl-chart">
            <h3>Analytic Q against size (width and gap scaled together)</h3>
            <LineChart series={series} xLabel={cpw ? 'Center width (µm)' : 'Pad width (µm)'} yLabel="Q" logX logY
              vlines={[{ x: Number(v.width_um), label: 'now' }]} />
          </div>
        )}
      </div>
    </div>
  )
}
