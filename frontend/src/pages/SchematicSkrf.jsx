import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Download, Loader2, Play } from 'lucide-react'
import { api, newRunId } from '../api/client.js'
import JunctionDrive from '../components/JunctionDrive.jsx'
import JunctionModes from '../components/JunctionModes.jsx'
import QubitModel from '../components/QubitModel.jsx'
import ResonanceFits from '../components/ResonanceFits.jsx'
import LineChart from '../components/LineChart.jsx'
import SmithChart from '../components/SmithChart.jsx'
import { Notices, Palette, Properties, SheetAndAnalysis, SheetBar, StopButton } from '../components/SchematicChrome.jsx'
import { useSplit } from '../hooks/useSplit.js'
import useSchematicSheet from '../hooks/useSchematicSheet.js'
import { setParams } from '../utils/schematicDoc.js'
import { WINDOW_POINTS, emptyDoc, lorentzianCount, normalizeDoc, sweepDerived, windowAt, windowOf } from '../utils/skrfDoc.js'
import { prettyUnit } from '../utils/schematicSymbols.js'
import { fmt } from '../utils/results.js'
import { TRACE_KINDS, defaultTraceSet, downloadTouchstone, sPairs, smithPoints, traceColor, traceName, traceValues } from '../utils/sparams.js'
import { wsStorage } from '../workspace/workspace.js'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import useNarrow from '../hooks/useNarrow.js'
import { NARROW_BELOW_PX } from './schematicNarrow.js'

// Storage key that holds '1' while Solve as I edit is on.
const AUTO_KEY = 'qudes.schematic.skrf.auto'
// The frequency under the pointer to 1 Hz, as GHz with nine decimals.
const hoverGhz = (v) => v.toFixed(9)

// Wait after an edit before the automatic solve (ms).
const SOLVE_DELAY_MS = 350
const JUNCTIONS = ['jj', 'squid']
const IDLE = { status: 'idle' }
const SKRF = api.schematic.skrf

// Floor on |S| before taking dB, so a perfect zero does not give -Infinity.
const MIN_MAGNITUDE = 1e-10
// Color of resonance fits drawn over the traces.
const FIT_COLOR = '#c026d3'
// The stop the derived last point may miss by before it is mentioned (GHz).
const LAST_POINT_TOLERANCE_GHZ = 1e-9

// A Touchstone block asks for its file when it is picked from the palette.
const ASK = {
  touchstone: async () => {
    const info = await SKRF.pickTouchstone()
    return info.path ? { path: info.path, nports: String(info.nports) } : null
  },
}

const plural = (count, word) => `${word}${count === 1 ? '' : 's'}`

/** The line under the sweep fields that gives the other number of the sweep (points or spacing). */
function sweepSummary(sweep, byStep, derived) {
  if (byStep) {
    if (!derived.points) return 'Give a spacing above 0 and a stop above the start'
    let lastPoint = ''
    if (Math.abs(derived.last - Number(sweep.stop)) > LAST_POINT_TOLERANCE_GHZ) {
      lastPoint = `, the last at ${Number(derived.last.toPrecision(9))} GHz`
    }
    return `${derived.points.toLocaleString()} points${lastPoint}`
  }
  if (sweep.scale === 'log') return 'Logarithmic: the points are spread evenly in decades'
  if (derived.step) return `Spacing ${Number(derived.step.toPrecision(6))} MHz`
  return ''
}

/**
 * The end of the auto-refine description: how many points the refinement adds for the lines of the last result.
 *
 * @param {object} sweep The document's sweep settings.
 * @param {object[]|null} refineHint The last result's resonances.
 * @returns {string} '.' when there is nothing to estimate.
 */
function refineEstimate(sweep, refineHint) {
  const pointsFor = (kappaMhz) => lorentzianCount(Number(sweep.refine_width) * kappaMhz * 1e6, kappaMhz * 1e6, Number(sweep.refine_step))
  const kappas = (refineHint ?? []).filter((r) => r.resolved).map((r) => r.kappa_mhz)
  if (!kappas.length || !(Number(sweep.refine_step) > 0) || !(Number(sweep.refine_width) > 0)) return '.'
  const total = kappas.reduce((sum, kappa) => sum + pointsFor(kappa), 0)
  const fewest = pointsFor(Math.min(...kappas)).toLocaleString()
  const most = pointsFor(Math.max(...kappas)).toLocaleString()
  return ` (for the ${kappas.length} ${plural(kappas.length, 'line')} of the last result: about ${total.toLocaleString()} points (${fewest} to ${most} each)).`
}

/** The sweep fields that keep the sweep as it was when it switches between being set by points and by spacing. */
function carriedOver(by, derived) {
  if (by === 'step' && derived.step) return { step: String(Number(derived.step.toPrecision(6))) }
  if (by === 'points' && derived.points) return { points: String(derived.points) }
  return {}
}

/** A refinement window with its point spacing switched to 'lorentzian' (dense at a line) or 'even'. */
function withWindowSpacing(window, spacing) {
  if (spacing === 'lorentzian') return { ...window, shape: 'lorentzian', kappa: window.kappa || String(Number(window.span) / 20 || 0.1) }
  return windowOf({ ...window, shape: 'even' })
}

/**
 * The values of a resonance fit in the plotted quantity, or undefined when the fit cannot give that quantity.
 *
 * A complex fit (fit_re, fit_im) gives every quantity; a magnitude-only fit gives dB and magnitude.
 */
function fitValues(fit, kind) {
  const toDb = (magnitude) => 20 * Math.log10(Math.max(magnitude, MIN_MAGNITUDE))
  if (fit.fit_re) {
    const points = fit.fit_re.map((re, k) => [re, fit.fit_im[k]])
    const magnitudes = points.map(([re, im]) => Math.hypot(re, im))
    const byKind = {
      db: magnitudes.map(toDb),
      mag: magnitudes,
      phase: points.map(([re, im]) => (Math.atan2(im, re) * 180) / Math.PI),
      real: points.map((point) => point[0]),
      imag: points.map((point) => point[1]),
    }
    return byKind[kind]
  }
  if (fit.fit_mag) return { db: fit.fit_mag.map(toDb), mag: fit.fit_mag }[kind]
  return null
}

/**
 * A job's state after the backend answered: null when it was stopped, else its result or its error.
 *
 * @param {object} response The backend's answer.
 * @param {object} doc The document the job ran on.
 * @param {boolean} withComponent Whether an error names the part it is about.
 */
function jobOutcome(response, doc, withComponent) {
  if (response.stopped) return null
  if (response.ok) return { status: 'ok', res: response, doc }
  if (withComponent) return { status: 'error', error: response.error, component: response.component, doc }
  return { status: 'error', error: response.error, doc }
}

/** The badge beside Analyze that tells how the last solve went. */
function statusBadgeFor(solved, res, ports) {
  if (solved.status === 'running') {
    return (
      <span className="status-badge">
        <Loader2 size={13} className="spin" /> Solving…
      </span>
    )
  }
  if (solved.status === 'ok') {
    return (
      <span className="status-badge status-ok">
        {res.freq_ghz.length} points · {ports.length} port{ports.length === 1 ? '' : 's'}
      </span>
    )
  }
  if (solved.status === 'error') return <span className="status-badge status-error">Needs attention</span>
  if (solved.status === 'stopped') return <span className="status-badge">Stopped</span>
  return null
}

/**
 * The sweep and substrate settings in the left panel: sweep range and density, refinement windows, auto-refine
 * spacing and the substrate used by CPW and microstrip parts.
 *
 * @param {object} props
 * @param {object} props.catalog The engine's element catalog; its `substrate` lists the substrate fields.
 * @param {object} props.doc The schematic document.
 * @param {Function} props.set Replace the document; `{ transient: true }` while typing.
 * @param {Function} props.commit Record the document in the undo history.
 * @param {object[]|null} [props.refineHint=null] The last result's resonances, for the point estimate.
 */
function SetupFields({ catalog, doc, set, commit, refineHint = null }) {
  const sub = catalog?.substrate ?? []
  const field = (label, value, onChange, unit, aria) => (
    <label className="sch-field" key={label}>
      <span className="sch-field-label">{label}</span>
      <span className="sch-field-input">
        <input
          className="sim-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          aria-label={aria || label}
          spellCheck={false}
        />
        {unit && <span className="sim-unit">{unit}</span>}
      </span>
    </label>
  )
  const setSweep = (key) => (v) => set({ ...doc, sweep: { ...doc.sweep, [key]: v } }, { transient: true })
  const byStep = doc.sweep.by === 'step' && doc.sweep.scale !== 'log'
  const derived = sweepDerived({ ...doc.sweep, by: byStep ? 'step' : 'points' })
  const setSub = (key) => (v) => set({ ...doc, substrate: { ...doc.substrate, [key]: v } }, { transient: true })
  return (
    <div className="sch-setup-body">
      {field('Start', doc.sweep.start, setSweep('start'), 'GHz', 'Sweep start')}
      {field('Stop', doc.sweep.stop, setSweep('stop'), 'GHz', 'Sweep stop')}
      <label className="sch-field">
        <span className="sch-field-label">Scale</span>
        <select
          className="sim-input"
          value={doc.sweep.scale}
          onChange={(e) => set({ ...doc, sweep: { ...doc.sweep, scale: e.target.value, ...(e.target.value === 'log' ? { by: 'points' } : {}) } })}
          aria-label="Sweep scale"
        >
          <option value="linear">Linear</option>
          <option value="log">Logarithmic</option>
        </select>
      </label>
      <label className="sch-field">
        <span className="sch-field-label">Set by</span>
        <select
          className="sim-input"
          value={byStep ? 'step' : 'points'}
          onChange={(e) => {
            const by = e.target.value
            set({ ...doc, sweep: { ...doc.sweep, by, ...carriedOver(by, derived) } })
          }}
          aria-label="Sweep set by"
          disabled={doc.sweep.scale === 'log'}
          title={doc.sweep.scale === 'log' ? 'A logarithmic sweep is set by its number of points' : 'Give the number of points, or their spacing'}
        >
          <option value="points">Number of points</option>
          <option value="step">Frequency spacing</option>
        </select>
      </label>
      {byStep
        ? field('Spacing', doc.sweep.step, setSweep('step'), 'MHz', 'Sweep frequency spacing')
        : field('Points', doc.sweep.points, setSweep('points'), '', 'Sweep points')}
      <p className="muted sch-sweep-derived" data-testid="sweep-derived">
        {sweepSummary(doc.sweep, byStep, derived)}
      </p>
      <h4>Auto-refine windows</h4>
      {field('Spacing at the dip', doc.sweep.refine_step ?? '200', setSweep('refine_step'), 'Hz', 'Auto-refine spacing')}
      {field('Width', doc.sweep.refine_width ?? '20', setSweep('refine_width'), 'κ', 'Auto-refine width')}
      <p className="muted sch-sweep-derived" data-testid="refine-estimate">
        Around each resolved line (and one picked on the plot): {doc.sweep.refine_width || '?'} linewidths wide, spaced as the line: {doc.sweep.refine_step || '?'} Hz
        apart at the dip, wider in the tails (evenly around the resonance circle); then the bottom of each dip is polished, 10 times finer each round, until its depth settles
        {refineEstimate(doc.sweep, refineHint)}
      </p>
      <h4>Refinement windows</h4>
      <p className="muted sch-sweep-derived">Dense stretches always in the sweep (click the plot to add one around a line).</p>
      {(doc.sweep.windows ?? []).map((w, k) => {
        const setW = (key) => (v) => {
          const windows = doc.sweep.windows.map((x, i) => (i === k ? { ...x, [key]: v } : x))
          set({ ...doc, sweep: { ...doc.sweep, windows } }, { transient: true })
        }
        return (
          <div key={k} className="sch-window" data-testid="refine-window">
            {field(`Center ${k + 1}`, w.center, setW('center'), 'GHz', `Window ${k + 1} center`)}
            {field(`Span ${k + 1}`, w.span, setW('span'), 'MHz', `Window ${k + 1} span`)}
            {field(`Points ${k + 1}`, w.points, setW('points'), '', `Window ${k + 1} points`)}
            <label className="sch-field">
              <span className="sch-field-label">Spacing {k + 1}</span>
              <select
                className="sim-input"
                value={w.shape === 'lorentzian' ? 'lorentzian' : 'even'}
                aria-label={`Window ${k + 1} spacing`}
                onChange={(e) =>
                  set({
                    ...doc,
                    sweep: {
                      ...doc.sweep,
                      windows: doc.sweep.windows.map((x, i) => (i === k ? withWindowSpacing(x, e.target.value) : x)),
                    },
                  })
                }
              >
                <option value="even">Even</option>
                <option value="lorentzian">As a line (dense at its center)</option>
              </select>
            </label>
            {w.shape === 'lorentzian' && field(`Linewidth ${k + 1}`, w.kappa, setW('kappa'), 'MHz', `Window ${k + 1} linewidth`)}
            <button
              type="button"
              className="btn btn-small"
              aria-label={`Remove window ${k + 1}`}
              onClick={() => set({ ...doc, sweep: { ...doc.sweep, windows: doc.sweep.windows.filter((_, i) => i !== k) } })}
            >
              Remove
            </button>
          </div>
        )
      })}
      <button
        type="button"
        className="btn btn-small"
        onClick={() => {
          const mid = (Number(doc.sweep.start) + Number(doc.sweep.stop)) / 2
          const w = { center: String(Number.isFinite(mid) ? Number(mid.toPrecision(9)) : 1), span: '10', points: WINDOW_POINTS }
          set({ ...doc, sweep: { ...doc.sweep, windows: [...(doc.sweep.windows ?? []), w] } })
        }}
      >
        Add a window
      </button>
      <h4>Substrate (CPW, microstrip)</h4>
      {sub.map((p) => field(p.label, doc.substrate[p.key] ?? p.default, setSub(p.key), prettyUnit(p.unit), /^(Substrate|Metal)/.test(p.label) ? p.label : `Substrate ${p.label.toLowerCase()}`))}
    </div>
  )
}

/**
 * The scikit-rf schematic editor.
 *
 * It draws a circuit from scikit-rf's own elements (lumped parts, terminations, networks, line media, couplers,
 * Josephson junctions as Lj || Cj, Touchstone blocks) and shows its S-parameters, solved by scikit-rf on the backend
 * (services/schematic/skrf/). Junction modes give the qubit and resonator frequencies, Q, anharmonicity and cross-Kerr
 * terms of the linearized circuit. It knows nothing of JosephsonCircuits, which is the other engine.
 *
 * @param {object} props
 * @param {boolean} [props.active=true] Whether this engine's tab is the one shown.
 * @param {Function|null} [props.onHandoff=null] Called as `(engine, doc)` to open a document in another engine.
 * @returns {JSX.Element}
 */
export default function SchematicSkrf({ active = true, onHandoff = null }) {
  const [fitRef, narrow] = useNarrow(NARROW_BELOW_PX)
  const sheet = useSchematicSheet({ engine: 'skrf', api: SKRF, emptyDoc, normalizeDoc, active, ask: ASK })
  const { doc, set, commit, catalog, setSelection, selectedComp, setNotice, selection } = sheet
  // A frequency picked on the plot (GHz), around which a refinement window can be added.
  const [pick, setPick] = useState(null)
  // Fits of the result's resonances by line (components/ResonanceFits.jsx), drawn over the plot. A new result clears
  // them.
  const [fits, setFits] = useState({})
  const [fitSettings, setFitSettings] = useState({ method: 'circle', trace: null, half: '10' })
  // Add refinement windows to the sweep, skipping any whose center is already a window's center.
  const addWindows = (ws) => {
    const have = doc.sweep.windows ?? []
    const fresh = ws.map(windowOf).filter((w) => !have.some((h) => Number(h.center) === Number(w.center)))
    if (fresh.length) set({ ...doc, sweep: { ...doc.sweep, windows: [...have, ...fresh] } })
    setPick(null)
  }
  const hasSelection = selection.components.length > 0 || selection.wires.length > 0
  // Solve as I edit is off until turned on, and then remembered. While it is off, Analyze solves.
  const [auto, setAutoState] = useState(() => {
    try {
      return wsStorage.getItem(AUTO_KEY) === '1'
    } catch {
      return false
    }
  })
  const setAuto = (on) => {
    setAutoState(on)
    try {
      wsStorage.setItem(AUTO_KEY, on ? '1' : '0')
    } catch {
      // Storage is unavailable: the choice is just not remembered.
    }
  }
  const [split, setSplit] = useSplit('qudes.schematic.split.skrf')
  // { status, res, error, component }
  const [solvedState, setSolved] = useState(IDLE)
  const [kind, setKind] = useState('db')
  // The traces shown, as "i-j" keys, and the port count they were chosen for.
  const [traceOn, setTraceOn] = useState(() => defaultTraceSet(1))
  const [tracePorts, setTracePorts] = useState(1)
  const [modeJunction, setModeJunction] = useState('')
  const [modeRange, setModeRange] = useState({ start: '', stop: '' })
  // The junction-mode search, Model the qubit and the junction's harmonic balance each keep
  // { status, res, error, doc } and the run id that Stop names.
  const [modes, setModes] = useState(null)
  const solveSeq = useRef(0)
  // The run of the solve in progress, which is what Stop names.
  const solveRun = useRef(null)
  const modesRun = useRef(null)
  const [qubitState, setQubit] = useState(null)
  const qubitRun = useRef(null)
  const [hbState, setHb] = useState(null)
  const hbRun = useRef(null)
  // The solve that "Solve as I edit" has scheduled after an edit and not sent yet.
  const autoSolve = useRef(null)
  // Stop tells every run in progress to stop, also those the backend has not started yet, and shows them stopped at
  // once. Their answers, when they come, are ignored. A solve scheduled by an edit is dropped too, so none starts after
  // Stop.
  const stopAll = () => {
    clearTimeout(autoSolve.current)
    const runs = [solveRun.current, modesRun.current, qubitRun.current, hbRun.current].filter(Boolean)
    solveRun.current = null
    modesRun.current = null
    qubitRun.current = null
    hbRun.current = null
    solveSeq.current += 1
    setSolved((s) => (s.status === 'running' ? { ...s, status: 'stopped' } : s))
    setModes((m) => (m?.status === 'running' ? null : m))
    setQubit((m) => (m?.status === 'running' ? null : m))
    setHb((m) => (m?.status === 'running' ? null : m))
    return SKRF.stop(runs.length ? runs : null)
  }

  // ---- solving
  const runSolve = useCallback((d) => {
    clearTimeout(autoSolve.current) // Analyze solves now: the scheduled solve would only repeat it
    solveSeq.current += 1
    const seq = solveSeq.current
    const run = newRunId('skrf')
    solveRun.current = run
    setSolved((s) => ({ ...s, status: 'running' }))
    SKRF.solve(d, run)
      .then((r) => {
        if (seq !== solveSeq.current) return
        if (r.stopped) {
          // The result solved before stays shown.
          setSolved((s) => ({ ...s, status: 'stopped' }))
        } else if (r.ok) {
          setSolved({ status: 'ok', res: r })
        } else {
          setSolved({ status: 'error', error: r.error, component: r.component, res: null })
        }
      })
      .catch((e) => {
        if (seq === solveSeq.current) setSolved({ status: 'error', error: e.message, component: null, res: null })
      })
  }, [])

  useEffect(() => {
    if (!active || !auto || !doc.components.length) return undefined
    const t = setTimeout(() => runSolve(doc), SOLVE_DELAY_MS)
    autoSolve.current = t
    return () => clearTimeout(t)
  }, [doc, auto, active, runSolve])

  const count = doc.components.length
  const solved = count ? solvedState : IDLE
  const res = solved.res
  const ports = useMemo(() => res?.ports ?? [], [res])

  // A result with a different number of ports goes back to the default traces: every S-parameter up to four ports,
  // else the reflections and S21.
  const portCount = ports.length
  if (portCount && portCount !== tracePorts) {
    setTracePorts(portCount)
    setTraceOn(defaultTraceSet(portCount))
  }

  const kindInfo = TRACE_KINDS.find((k) => k.value === kind)
  const traceList = useMemo(() => (portCount ? sPairs(portCount).filter(([i, j]) => !kindInfo?.reflection || i === j) : []), [portCount, kindInfo])
  const isOn = (i, j) => traceOn.has(`${i}-${j}`)
  const toggleTrace = (i, j) =>
    setTraceOn((prev) => {
      const next = new Set(prev)
      const key = `${i}-${j}`
      if (!next.delete(key)) next.add(key)
      return next
    })

  useEffect(() => setFits({}), [res])
  const series = useMemo(() => {
    if (!res || kind === 'smith') return []
    // Each fit is drawn dashed over its trace, in the quantity shown.
    const fitted = Object.values(fits).flatMap((ft) => {
      const [i, j] = ft.trace.split('-').map(Number)
      if (!traceOn.has(ft.trace)) return []
      const y = fitValues(ft, kind)
      if (!y) return []
      const label = `fit ${traceName(res, i, j)} ${(ft.fr / 1e9).toFixed(6)} GHz`
      return [{ id: `fit-${ft.key}-${ft.trace}`, label, color: FIT_COLOR, x: ft.window.f_ghz, y, dash: true }]
    })
    return [...traceList
      .filter(([i, j]) => traceOn.has(`${i}-${j}`))
      .map(([i, j]) => ({
        id: `${i}-${j}`,
        label: traceName(res, i, j),
        color: traceColor(i, j, portCount),
        x: res.freq_ghz,
        y: traceValues(res, i, j, kind),
      })), ...fitted]
  }, [res, kind, traceList, traceOn, portCount, fits])

  const smithSeries = useMemo(() => {
    if (!res || kind !== 'smith') return []
    return ports
      .map((_, i) => i)
      .filter((i) => traceOn.has(`${i}-${i}`))
      .map((i) => ({ id: `${i}`, label: traceName(res, i, i), color: traceColor(i, i, portCount), points: smithPoints(res, i) }))
  }, [res, kind, traceOn, ports, portCount])

  // ---- editing
  async function chooseTouchstone(id) {
    try {
      const info = await SKRF.pickTouchstone()
      if (info.path) set(setParams(doc, id, { path: info.path, nports: String(info.nports) }))
    } catch (e) {
      setNotice({ kind: 'error', text: e.message })
    }
  }

  // ---- junction modes
  const junctions = doc.components.filter((c) => JUNCTIONS.includes(c.type))
  const modeTarget = junctions.some((j) => j.id === modeJunction) ? modeJunction : junctions[0]?.id || ''

  async function findModes() {
    const range = (v) => (String(v).trim() === '' ? null : Number(v))
    const lo = range(modeRange.start)
    const hi = range(modeRange.stop)
    if ((lo !== null && !(lo > 0)) || (hi !== null && !(hi > 0)) || (lo !== null && hi !== null && hi <= lo)) {
      setModes({ status: 'error', error: 'The mode search range needs a start above 0 and a stop above the start (GHz).', doc })
      return
    }
    setModes({ status: 'running', doc })
    try {
      const run = newRunId('skrf')
      modesRun.current = run
      const r = await SKRF.modes(doc, modeTarget, lo, hi, run)
      if (modesRun.current !== run) return // stopped meanwhile
      modesRun.current = null
      setModes(jobOutcome(r, doc, true))
    } catch (e) {
      setModes({ status: 'error', error: e.message, doc })
    }
  }

  // ---- the qubit (scqubits): every mode below the top of the mode search range
  async function modelQubit() {
    const top = String(modeRange.stop).trim() === '' ? null : Number(modeRange.stop)
    if (top !== null && !(top > 0)) {
      setQubit({ status: 'error', error: 'The top of the mode search range must be above 0 GHz.', doc })
      return
    }
    setQubit({ status: 'running', doc })
    try {
      const run = newRunId('skrf')
      qubitRun.current = run
      const r = await SKRF.qubit(doc, modeTarget, top, run)
      if (qubitRun.current !== run) return // stopped meanwhile
      qubitRun.current = null
      setQubit(jobOutcome(r, doc, false))
    } catch (e) {
      setQubit({ status: 'error', error: e.message, doc })
    }
  }

  // ---- harmonic balance of the junction (one junction nonlinear, the rest of the circuit as solved)
  async function runHarmonicBalance(body) {
    setHb({ status: 'running', doc, res: hbState?.res })
    try {
      const run = newRunId('skrf')
      hbRun.current = run
      const r = await SKRF.hb(doc, body, run)
      if (hbRun.current !== run) return // stopped meanwhile
      hbRun.current = null
      setHb(jobOutcome(r, doc, true))
    } catch (e) {
      setHb({ status: 'error', error: e.message, doc })
    }
  }
  const docPorts = doc.components.filter((c) => c.type === 'port').map((c) => c.id)

  // ---- render
  const statusBadge = statusBadgeFor(solved, res, ports)
  // The window a refinement at the picked frequency would add.
  let pickWindow = null
  if (res && pick !== null) {
    pickWindow = windowAt(res, pick, { stepHz: Number(doc.sweep.refine_step), width: Number(doc.sweep.refine_width) || 20 })
  }

  return (
    <div className="sch-engine" data-testid="engine-skrf">
      <SheetBar sheet={sheet} noun="skrf">
        <div className="sch-actions sch-actions-right">
          <label className="sch-auto">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Solve as I edit
          </label>
          <label className="sch-solver" title="Hybrid: the circuit solved node by node (fast for long sweeps), and with scikit-rf's Circuit when a part has no admittance (an ideal tee, splitter or short). scikit-rf Circuit: scikit-rf's own solve throughout. Both give the same S-parameters.">
            <span className="muted">Solver</span>
            <select
              className="sim-input"
              value={doc.sweep.solver ?? 'hybrid'}
              onChange={(e) => set({ ...doc, sweep: { ...doc.sweep, solver: e.target.value } })}
              aria-label="Solver"
            >
              <option value="hybrid">Hybrid (node by node)</option>
              <option value="circuit">scikit-rf Circuit</option>
            </select>
          </label>
          <label className="sch-solver" title="Single pass: the sweep as set (its windows included). Auto-refine: after it, a window around each resonance found (as wide as Width, spaced as set under Auto-refine windows) and only those new points solved - again for a line that needs it, up to four passes. A line much narrower than the sweep's spacing can fall between two points and not be found: then add a window where it is.">
            <span className="muted">Passes</span>
            <select
              className="sim-input"
              value={doc.sweep.mode ?? 'single'}
              onChange={(e) => set({ ...doc, sweep: { ...doc.sweep, mode: e.target.value } })}
              aria-label="Analysis passes"
            >
              <option value="single">Single pass</option>
              <option value="auto">Auto-refine</option>
            </select>
          </label>
          <button type="button" className="btn btn-primary btn-small" onClick={() => runSolve(doc)} disabled={!count || solved.status === 'running'}>
            <Play size={14} /> Analyze
          </button>
          <SaveSimulationButton kinds={['schematic.skrf.solve', 'schematic.skrf.modes', 'schematic.skrf.qubit', 'schematic.skrf.fit', 'schematic.skrf.hb']} />
          {(solved.status === 'running' || modes?.status === 'running' || qubitState?.status === 'running' || hbState?.status === 'running') && (
            <StopButton onStop={stopAll} />
          )}
          {statusBadge}
        </div>
      </SheetBar>
      <Notices sheet={sheet} />

      <div ref={fitRef} className={'sch-main' + (hasSelection ? '' : ' no-right') + (narrow ? ' is-narrow' : '')}>
        <aside className="sch-left" aria-label="Components">
          <details className="sch-setup" open>
            <summary>Sweep and substrate</summary>
            <SetupFields catalog={catalog} doc={doc} set={set} commit={commit} refineHint={res?.resonances ?? null} />
          </details>
          <Palette sheet={sheet} />
        </aside>

        <SheetAndAnalysis
          sheet={sheet}
          active={active}
          split={split}
          onSplit={setSplit}
          errorComponent={solved.status === 'error' ? solved.component : null}
          className="sch-center"
        >
          {solved.status === 'error' && (
            <div className="banner banner-error" role="alert">
              <AlertTriangle size={16} /> <span className="banner-text">{solved.error}</span>
              {solved.component && (
                <button type="button" className="btn btn-small" onClick={() => setSelection({ components: [solved.component], wires: [] })}>
                  Show {solved.component}
                </button>
              )}
            </div>
          )}
          {res?.warnings?.length > 0 && (
            <div className="banner banner-warn" role="status">
              <AlertTriangle size={16} />
              <ul className="sch-warnings">
                {res.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          {!count && <p className="muted">Pick a component on the left and click the sheet to place it. Add at least one Port and a Ground.</p>}
          {count > 0 && solved.status === 'idle' && !auto && <p className="muted">Press Analyze to solve the circuit.</p>}

          {res && (
            <>
              <div className="sch-trace-bar">
                <label>
                  <span className="muted">Show</span>
                  <select className="sim-input" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Quantity to plot">
                    {TRACE_KINDS.map((k) => (
                      <option key={k.value} value={k.value}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="sch-chips" role="group" aria-label="Traces">
                  {traceList.map(([i, j]) => (
                    <label key={`${i}-${j}`} className="sch-chip" style={{ '--chip': traceColor(i, j, portCount) }}>
                      <input type="checkbox" checked={isOn(i, j)} onChange={() => toggleTrace(i, j)} />
                      {traceName(res, i, j)}
                    </label>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn btn-small sch-export"
                  onClick={() => downloadTouchstone(res, doc.name)}
                  title="Download the S-parameters as a Touchstone file"
                >
                  <Download size={14} /> .s{ports.length}p
                </button>
              </div>
              <p className="sch-portline muted">Ports: {ports.map((p, n) => `${n + 1} = ${p.id} (${p.z0} Ω)`).join(' · ')}</p>
              {kind === 'smith' ? (
                <SmithChart series={smithSeries} />
              ) : (
                <LineChart
                  fit
                  tools
                  className="sch-skrf-chart"
                  exportName={`${doc.name || 'schematic'}_${kind}`}
                  series={series}
                  xLabel="Frequency (GHz)"
                  yLabel={kindInfo?.axis}
                  logX={doc.sweep.scale === 'log'}
                  xFormat={(v) => fmt(v, 4)}
                  hoverXFormat={hoverGhz}
                  onPick={setPick}
                  vlines={pick === null ? [] : [{ x: pick }]}
                />
              )}
              {pickWindow && (
                <div className="sch-refine-pick" role="status">
                  <span>
                    {hoverGhz(pick)} GHz
                    {pickWindow.kappaFound
                      ? ` · a resonance at ${hoverGhz(Number(pickWindow.center))} GHz, κ ≈ ${fmt(pickWindow.kappaFound * 1000, 4)} kHz`
                      : ''}
                  </span>
                  <button type="button" className="btn btn-small btn-primary" onClick={() => addWindows([pickWindow])}>
                    Add a refinement window ({fmt(Number(pickWindow.span), 4)} MHz, {pickWindow.points} points
                    {pickWindow.shape === 'lorentzian' ? ', dense at the line' : ''})
                  </button>
                  <button type="button" className="btn btn-small" onClick={() => setPick(null)} aria-label="Clear the picked frequency">
                    ×
                  </button>
                </div>
              )}
              {res.refined?.length > 0 && (
                <div className="sch-refine-auto" role="status">
                  <span className="muted">
                    Auto-refine: {res.passes} passes, a window around {res.refined.length} resonance{res.refined.length === 1 ? '' : 's'}
                    {res.dip_rounds ? `, ${res.dip_rounds} round${res.dip_rounds === 1 ? '' : 's'} polishing the dips` : ''} ({res.freq_ghz.length.toLocaleString()} points in all).
                  </span>
                  <button type="button" className="btn btn-small" onClick={() => addWindows(res.refined)}>
                    Keep them as refinement windows
                  </button>
                </div>
              )}
              {res.resonances?.length > 0 && (
                <ResonanceFits
                  res={res}
                  fits={fits}
                  setFits={setFits}
                  settings={fitSettings}
                  setSettings={setFitSettings}
                  onPick={setPick}
                  hoverGhz={hoverGhz}
                />
              )}
            </>
          )}

          {junctions.length > 0 && (
            <JunctionModes
              junctions={junctions}
              target={modeTarget}
              onTarget={setModeJunction}
              range={modeRange}
              onRange={setModeRange}
              sweep={doc.sweep}
              state={modes}
              stale={modes?.doc !== undefined && modes.doc !== doc}
              onRun={findModes}
            />
          )}
          {junctions.length > 0 && (
            <QubitModel
              target={modeTarget}
              stop={modeRange.stop}
              sweepStop={doc.sweep.stop}
              state={qubitState}
              stale={qubitState?.doc !== undefined && qubitState.doc !== doc}
              onRun={modelQubit}
              onOpen={(d) => onHandoff?.('scq', d)}
            />
          )}
          {junctions.length > 0 && (
            <JunctionDrive
              junctions={junctions}
              target={modeTarget}
              onTarget={setModeJunction}
              ports={docPorts}
              sweep={doc.sweep}
              state={hbState}
              stale={hbState?.doc !== undefined && hbState.doc !== doc}
              onRun={runHarmonicBalance}
            />
          )}
        </SheetAndAnalysis>

        {/* the part(s) selected - nothing is shown while nothing is, so the sheet and the plot have the room */}
        {hasSelection && (
          <aside className="sch-right" aria-label="Properties">
            <Properties sheet={sheet} derived={selectedComp ? (res?.derived?.[selectedComp.id] ?? []) : []} onPick={chooseTouchstone} />
          </aside>
        )}
      </div>
    </div>
  )
}
