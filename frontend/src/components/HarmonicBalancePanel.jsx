import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { StopButton } from './SchematicChrome.jsx'
import { AlertTriangle, Download, Loader2, Play, Plus, Trash2 } from 'lucide-react'
import { api, newRunId } from '../api/client.js'
import LineChart from './LineChart.jsx'
import OptionalToolSetup from './OptionalToolSetup.jsx'
import {
  MAX_PUMPS,
  DEFAULT_PUMP,
  MIXING,
  modeOptions,
  modeResult,
  peakGain,
  pumpCurrentUa,
  sweepGainDb,
} from '../utils/harmonicBalance.js'
import { PALETTE, fmt } from '../utils/results.js'
import { TRACE_KINDS, defaultTraceSet, downloadTouchstone, sPairs, traceColor, traceName, traceValues } from '../utils/sparams.js'
import SaveSimulationButton from './SaveSimulation.jsx'

// The quantities of the S-parameters themselves (not those read off a reflection as an impedance).
const KINDS = TRACE_KINDS.filter((k) => !k.reflection)

// A port without a z0 parameter is taken as 50 ohm.
const DEFAULT_Z0_OHM = 50
// A second pump tone starts at this frequency, in GHz, so it does not sit on the first.
const SECOND_PUMP_FREQ_GHZ = '7.3'

function blurOnEnter(event) {
  if (event.key === 'Enter') event.currentTarget.blur()
}

/**
 * The port components in port order, like the backend: ports with a valid number keep it, blank ones take the lowest
 * free numbers in drawing order. A number the backend would refuse (not whole, below 1, used twice) leaves the
 * drawing order, since the solve reports it.
 */
export function portsInOrder(ports) {
  const taken = new Set()
  const numbers = ports.map((port) => {
    const raw = String(port.params?.num ?? '').trim()
    if (raw === '') return null
    const n = Math.trunc(Number(raw))
    return Number.isFinite(n) && n >= 1 && !taken.has(n) ? (taken.add(n), n) : NaN
  })
  if (numbers.some(Number.isNaN)) return ports
  let free = 1
  const numbered = numbers.map((n) => {
    if (n !== null) return n
    while (taken.has(free)) free += 1
    taken.add(free)
    return free
  })
  return ports.map((port, k) => [numbered[k], port]).sort((a, b) => a[0] - b[0]).map(([, port]) => port)
}

/** The number typed, or null for an empty field. */
function numberOrNull(value) {
  return String(value).trim() === '' ? null : Number(value)
}

/** A labeled text field with an optional unit; Enter commits it like leaving it does. */
function Field({ label, unit, value, onChange, onCommit, aria, narrow = false, readOnly = false }) {
  return (
    <label className={'hb-field' + (narrow ? ' narrow' : '')}>
      <span className="muted">{label}</span>
      <span className="hb-field-input">
        <input
          className="sim-input"
          value={value}
          readOnly={readOnly}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onCommit}
          onKeyDown={blurOnEnter}
          aria-label={aria || label}
          spellCheck={false}
        />
        {unit && <span className="sim-unit">{unit}</span>}
      </span>
    </label>
  )
}

/** One checkbox chip per S-parameter pair, in the trace's color, to show or hide it. */
function TraceChips({ pairs, on, onToggle, names, colorOf }) {
  return (
    <div className="sch-chips" role="group" aria-label="Traces">
      {pairs.map(([i, j]) => (
        <label key={`${i}-${j}`} className="sch-chip" style={{ '--chip': colorOf(i, j) }}>
          <input type="checkbox" checked={on.has(`${i}-${j}`)} onChange={() => onToggle(`${i}-${j}`)} />
          {names(i, j)}
        </label>
      ))}
    </div>
  )
}

/**
 * Harmonic balance of the schematic's circuit with JosephsonCircuits.jl.
 *
 * The junctions are nonlinear inductors. The pump tones are solved for, and the circuit is linearized around them.
 * The panel gives the gain, frequency conversion (idler), quantum efficiency and the phase each pump drives across
 * each junction, and sweeps one pump's power to find saturation. It runs only when Run is pressed.
 *
 * @param {object} props
 * @param {object} props.doc the schematic document; its `hb` holds the setup.
 * @param {(doc: object, options: {transient: boolean}) => void} props.onEdit replaces the document. Transient edits
 *   (typing) are committed later by `onCommit`.
 * @param {() => void} props.onCommit commits the transient edits.
 * @param {(component: string|null) => void} props.onProblem marks the component a run failed on, or clears it.
 * @param {(component: string) => void} props.onSelectPart selects a component on the sheet.
 */
export default function HarmonicBalancePanel({ doc, onEdit, onCommit, onProblem, onSelectPart }) {
  // { available, version, note } of the Julia install.
  const [julia, setJulia] = useState(null)
  // { status, res, error, component, doc } of the last solve.
  const [run, setRun] = useState(null)
  // The same, for the pump-power sweep.
  const [sweep, setSweep] = useState(null)
  // The run ids in progress, which Stop names.
  const runIds = useRef({ solve: null, sweep: null })
  // Stop tells the solve and the sweep in progress to stop, even when the backend has not started them yet, and shows
  // them stopped at once. Their answers, when they come, are not used.
  const stopJc = () => {
    const ids = [runIds.current.solve, runIds.current.sweep].filter(Boolean)
    runIds.current = { solve: null, sweep: null }
    setRun((r) => (r?.status === 'running' ? { status: 'stopped', doc: r.doc } : r))
    setSweep((s) => (s?.status === 'running' ? { status: 'stopped', doc: s.doc } : s))
    return api.schematic.jc.stop(ids.length ? ids : null)
  }
  const [sweepCfg, setSweepCfg] = useState({ start: '-135', stop: '-115', points: '21', signal: '', tone: '1' })
  const [modeKey, setModeKey] = useState('signal')
  const [kind, setKind] = useState('db')
  const [traceOn, setTraceOn] = useState(() => defaultTraceSet(1))
  const [tracePorts, setTracePorts] = useState(1)
  const [sweepPair, setSweepPair] = useState('0-0')

  const hb = doc.hb
  const ports = portsInOrder(doc.components.filter((c) => c.type === 'port'))
  const portZ0 = (n) => Number(ports[n - 1]?.params?.z0) || DEFAULT_Z0_OHM
  // The ports a pump or the DC bias can drive, numbered from 1 (port 1 even before the sheet has a port).
  const portOptions = Array.from({ length: Math.max(ports.length, 1) }, (_, n) => (
    <option key={n + 1} value={String(n + 1)}>
      {n + 1}
    </option>
  ))

  const loadJulia = useCallback(() => {
    api.schematic.jc
      .status()
      .then(setJulia)
      .catch((e) => setJulia({ available: false, version: null, note: e.message }))
  }, [])
  useEffect(() => {
    loadJulia()
  }, [loadJulia])

  const res = run?.res
  const nports = res?.ports.length ?? 0
  if (nports && nports !== tracePorts) {
    setTracePorts(nports)
    setTraceOn(defaultTraceSet(nports))
  }
  const stale = (state) => state && state.doc !== doc

  // Editing the setup in the document. Typing is transient; picking from a list is committed at once.
  const edit = (fn, transient = true) => onEdit({ ...doc, hb: fn(hb) }, { transient })
  const setSignal = (key) => (v) => edit((h) => ({ ...h, signal: { ...h.signal, [key]: v } }))
  const setPump = (idx, key) => (v) => edit((h) => ({ ...h, pumps: h.pumps.map((p, i) => (i === idx ? { ...p, [key]: v } : p)) }))
  const setTop = (key) => (v) => edit((h) => ({ ...h, [key]: v }))
  const setPumpPort = (idx, port) => edit((h) => ({ ...h, pumps: h.pumps.map((q, i) => (i === idx ? { ...q, port } : q)) }), false)
  const removePump = (idx) => edit((h) => ({ ...h, pumps: h.pumps.filter((_, i) => i !== idx) }), false)
  const addPump = () => edit((h) => {
    const freq = h.pumps.length ? SECOND_PUMP_FREQ_GHZ : DEFAULT_PUMP.freq
    return { ...h, pumps: [...h.pumps, { ...DEFAULT_PUMP, freq }] }
  }, false)
  const pumpCurrentText = (pump) => {
    const currentUa = pumpCurrentUa(pump.power, portZ0(Number(pump.port)))
    return currentUa === null ? '' : `I = ${fmt(currentUa, 4)} µA`
  }

  async function runSolve() {
    onProblem(null)
    setRun({ status: 'running', doc })
    setSweep(null)
    const id = newRunId('jc')
    runIds.current.solve = id
    try {
      const r = await api.schematic.jc.solve(doc, id)
      // Stopped meanwhile: the answer is not used.
      if (runIds.current.solve !== id) return
      runIds.current.solve = null
      if (r.stopped) setRun({ status: 'stopped', doc })
      else if (r.ok) {
        setRun({ status: 'ok', res: r, doc })
        setModeKey('signal')
      } else {
        setRun({ status: 'error', error: r.error, component: r.component, doc })
        onProblem(r.component)
      }
    } catch (e) {
      if (runIds.current.solve === id) setRun({ status: 'error', error: e.message, doc })
    }
  }

  async function runSweep() {
    const startDbm = numberOrNull(sweepCfg.start)
    const stopDbm = numberOrNull(sweepCfg.stop)
    const points = numberOrNull(sweepCfg.points)
    if (startDbm === null || stopDbm === null || !Number.isFinite(startDbm + stopDbm) || !Number.isInteger(points) || points < 2) {
      setSweep({ status: 'error', error: 'The power sweep needs a start and a stop in dBm and at least 2 points.', doc })
      return
    }
    const signalGhz = numberOrNull(sweepCfg.signal)
    if (Number.isNaN(signalGhz)) {
      setSweep({ status: 'error', error: 'The signal frequency must be a number.', doc })
      return
    }
    onProblem(null)
    setSweep({ status: 'running', doc })
    const id = newRunId('jc')
    runIds.current.sweep = id
    try {
      const r = await api.schematic.jc.pumpSweep(doc, {
        startDbm,
        stopDbm,
        points,
        signalGhz,
        // A tone picked while two pumps were there can outlive its pump, and the select is drawn for two or more only.
        tone: Math.min(Math.max(Number(sweepCfg.tone) || 1, 1), Math.max(hb.pumps.length, 1)),
      }, id)
      // Stopped meanwhile: the answer is not used.
      if (runIds.current.sweep !== id) return
      runIds.current.sweep = null
      if (r.stopped) setSweep({ status: 'stopped', doc })
      else if (r.ok) setSweep({ status: 'ok', res: r, doc })
      else {
        setSweep({ status: 'error', error: r.error, component: r.component, doc })
        onProblem(r.component)
      }
    } catch (e) {
      if (runIds.current.sweep === id) setSweep({ status: 'error', error: e.message, doc })
    }
  }

  const shown = res ? modeResult(res, modeKey) : null
  const pairs = useMemo(() => (nports ? sPairs(nports) : []), [nports])
  const colorOf = (i, j) => traceColor(i, j, nports)
  const kindInfo = KINDS.find((k) => k.value === kind)
  const series = useMemo(() => {
    if (!shown) return []
    return pairs
      .filter(([i, j]) => traceOn.has(`${i}-${j}`))
      .map(([i, j]) => ({ id: `${i}-${j}`, label: traceName(shown, i, j), color: colorOf(i, j), x: shown.freq_ghz, y: traceValues(shown, i, j, kind) }))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- colorOf only depends on nports
  }, [shown, pairs, traceOn, kind])
  const toggle = (setter) => (key) =>
    setter((prev) => {
      const next = new Set(prev)
      if (!next.delete(key)) next.add(key)
      return next
    })
  const peak = useMemo(() => (res?.pumped ? peakGain(res) : null), [res])

  const qeSeries = useMemo(() => {
    if (!res?.qe) return []
    return pairs
      .filter(([i, j]) => traceOn.has(`${i}-${j}`))
      .map(([i, j]) => ({ id: `qe${i}-${j}`, label: `QE ${traceName(res, i, j)}`, color: colorOf(i, j), x: res.freq_ghz, y: res.qe[i][j] }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [res, pairs, traceOn])
  const cmSeries = useMemo(
    () => (res?.cm ? res.cm.map((row, i) => ({ id: `cm${i}`, label: `CM port ${i + 1}`, color: PALETTE[(i + 4) % PALETTE.length], x: res.freq_ghz, y: row })) : []),
    [res],
  )

  const sw = sweep?.res
  const swPairs = sw ? sPairs(sw.ports.length) : []
  const [si, sj] = sweepPair.split('-').map(Number)
  const swGain = useMemo(() => (sw && si < sw.ports.length && sj < sw.ports.length ? sweepGainDb(sw, si, sj) : []), [sw, si, sj])
  const swPhase = useMemo(
    () => (sw ? Object.entries(sw.junction_phase).map(([id, y], k) => ({ id, label: `${id} (rad)`, color: PALETTE[k % PALETTE.length], x: sw.power_dbm, y })) : []),
    [sw],
  )

  const blocked = julia && !julia.available
  const running = run?.status === 'running'

  return (
    <div className="hb" data-testid="hb-panel">
      <p className="muted hb-intro">
        Junctions are nonlinear here (Lj / cos φ). The pump tones are solved for by harmonic balance (JosephsonCircuits.jl) and the circuit is
        linearized around them: gain, frequency conversion, quantum efficiency and pump drive. The pump tones and the DC bias are currents driven
        into ports. {julia?.available && <span>{julia.version}.</span>}
      </p>
      {blocked && (
        <div className="banner banner-warn" role="status">
          <AlertTriangle size={16} /> {julia.note}
        </div>
      )}
      {blocked && <OptionalToolSetup tool="josephson" onReady={loadJulia} />}

      <section className="hb-setup" aria-label="Harmonic balance setup">
        <div className="hb-row">
          <h4>Signal</h4>
          <Field label="From" unit="GHz" value={hb.signal.start} onChange={setSignal('start')} onCommit={onCommit} aria="Signal start" narrow />
          <Field label="To" unit="GHz" value={hb.signal.stop} onChange={setSignal('stop')} onCommit={onCommit} aria="Signal stop" narrow />
          <Field label="Points" value={hb.signal.points} onChange={setSignal('points')} onCommit={onCommit} aria="Signal points" narrow />
        </div>

        <div className="hb-pumps">
          <h4>Pump tones</h4>
          {hb.pumps.length === 0 && <p className="muted">No pump: the circuit is solved linearly (a cross-check of the circuit analysis).</p>}
          {hb.pumps.map((p, idx) => (
            <div className="hb-row" key={idx}>
              <span className="hb-tone">{idx + 1}</span>
              <Field label="Frequency" unit="GHz" value={p.freq} onChange={setPump(idx, 'freq')} onCommit={onCommit} aria={`Pump ${idx + 1} frequency`} narrow />
              <label className="hb-field narrow">
                <span className="muted">Port</span>
                <select
                  className="sim-input"
                  value={p.port}
                  onChange={(e) => setPumpPort(idx, e.target.value)}
                  aria-label={`Pump ${idx + 1} port`}
                >
                  {portOptions}
                </select>
              </label>
              <Field label="Power" unit="dBm" value={p.power} onChange={setPump(idx, 'power')} onCommit={onCommit} aria={`Pump ${idx + 1} power`} narrow />
              <span className="muted hb-current">
                {pumpCurrentText(p)}
              </span>
              <button
                type="button"
                className="btn btn-small btn-icon"
                aria-label={`Remove pump ${idx + 1}`}
                onClick={() => removePump(idx)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {hb.pumps.length < MAX_PUMPS && (
            <button type="button" className="btn btn-small" onClick={addPump}>
              <Plus size={14} /> Add pump tone
            </button>
          )}
        </div>

        <div className="hb-row">
          <h4>Mixing</h4>
          <label className="hb-field wide">
            <span className="muted">Processes</span>
            <select className="sim-input" value={hb.mixing} onChange={(e) => edit((h) => ({ ...h, mixing: e.target.value }), false)} aria-label="Mixing">
              {MIXING.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          {hb.mixing === 'both' && (
            <>
              <label className="hb-field narrow">
                <span className="muted">DC port</span>
                <select
                  className="sim-input"
                  value={hb.dc.port}
                  onChange={(e) => edit((h) => ({ ...h, dc: { ...h.dc, port: e.target.value } }), false)}
                  aria-label="DC bias port"
                >
                  {portOptions}
                </select>
              </label>
              <Field
                label="DC bias"
                unit="µA"
                value={hb.dc.current}
                onChange={(v) => edit((h) => ({ ...h, dc: { ...h.dc, current: v } }))}
                onCommit={onCommit}
                aria="DC bias current"
                narrow
              />
            </>
          )}
        </div>

        <div className="hb-row">
          <h4>Accuracy</h4>
          <Field label="Pump harmonics" value={hb.npump} onChange={setTop('npump')} onCommit={onCommit} aria="Pump harmonics" narrow />
          <Field label="Signal harmonics" value={hb.nmod} onChange={setTop('nmod')} onCommit={onCommit} aria="Signal harmonics" narrow />
          <span className="muted hb-hint">more harmonics: slower, closer to the exact solution</span>
        </div>

        <div className="hb-actions">
          <button type="button" className="btn btn-primary" onClick={runSolve} disabled={blocked || running || !ports.length}>
            {running ? <Loader2 size={15} className="spin" /> : <Play size={15} />} Run harmonic balance
          </button>
          {running && <StopButton onStop={stopJc} />}
          <SaveSimulationButton kinds={['schematic.jc.solve', 'schematic.jc.pump']} />
          {running && <span className="muted">Solving… the first run in a session loads Julia and can take a minute.</span>}
          {run?.status === 'stopped' && <span className="muted">Stopped. The next run starts Julia again.</span>}
          {!ports.length && <span className="muted">Add a port to the schematic first.</span>}
        </div>
      </section>

      {run?.status === 'error' && (
        <div className="banner banner-error" role="alert">
          <AlertTriangle size={16} /> {run.error}
          {run.component && (
            <button type="button" className="btn btn-small" onClick={() => onSelectPart(run.component)}>
              Show {run.component}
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

      {res && (
        <section className={'hb-results' + (stale(run) ? ' stale' : '')} aria-label="Harmonic balance results">
          {stale(run) && <p className="muted">The schematic or the setup changed since this result. Run again.</p>}
          <div className="hb-summary">
            {peak ? (
              <span className="status-badge status-ok" data-testid="hb-peak">
                Peak gain {fmt(peak.db, 4)} dB in {traceName(res, peak.pair[0], peak.pair[1])} at {fmt(peak.freq_ghz, 6)} GHz
                {peak.bandwidth_ghz !== null && ` · 3 dB bandwidth ${fmt(peak.bandwidth_ghz * 1000, 3)} MHz${peak.atEdge ? ' (cut by the sweep)' : ''}`}
              </span>
            ) : (
              <span className="status-badge">{res.pumped ? 'No gain over 0 dB in the sweep' : 'Linear solve (no pump)'}</span>
            )}
            {res.pumps.map((p, k) => (
              <span className="status-badge" key={k}>
                Pump {k + 1}: {fmt(p.freq_ghz, 7)} GHz, {fmt(p.dbm, 4)} dBm ({fmt(p.current_ua, 4)} µA) at port {p.port}
              </span>
            ))}
          </div>

          <div className="sch-trace-bar">
            <label>
              <span className="muted">Output</span>
              <select className="sim-input" value={modeKey} onChange={(e) => setModeKey(e.target.value)} aria-label="Output mode">
                {modeOptions(res).map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="muted">Show</span>
              <select className="sim-input" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Quantity to plot">
                {KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
            <TraceChips pairs={pairs} on={traceOn} onToggle={toggle(setTraceOn)} names={(i, j) => traceName(res, i, j)} colorOf={colorOf} />
            <button
              type="button"
              className="btn btn-small sch-export"
              onClick={() => downloadTouchstone(res, doc.name)}
              title="Download the signal-mode S-parameters as a Touchstone file"
            >
              <Download size={14} /> .s{res.ports.length}p
            </button>
          </div>
          <p className="muted sch-portline">
            {modeKey === 'signal' ? 'Signal in → signal out.' : 'Output at the converted frequency, for a signal at the horizontal-axis frequency.'} Ports:{' '}
            {res.ports.map((p, n) => `${n + 1} = ${p.id} (${p.z0} Ω)`).join(' · ')}
          </p>
          <LineChart series={series} xLabel="Signal frequency (GHz)" yLabel={kindInfo.axis} xFormat={(v) => fmt(v, 5)} />

          {res.junction_drive.length > 0 && (
            <div>
              <h4>Pump drive across the junctions</h4>
              <div className="sim-table-scroll">
                <table className="sim-table" data-testid="hb-drive">
                  <thead>
                    <tr>
                      <th>Junction</th>
                      {res.pumps.map((_, k) => (
                        <th key={k}>Pump {k + 1} phase (rad)</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {res.junction_drive.map((j) => (
                      <tr key={j.id}>
                        <th>{j.id}</th>
                        {j.phase.map((v, k) => (
                          <td key={k} className={v > 1 ? 'hb-hot' : undefined}>
                            {fmt(v, 4)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted">Above about 1 rad the junction is strongly driven: the Kerr model of a weakly nonlinear amplifier no longer holds.</p>
            </div>
          )}

          {res.qe && (
            <details className="hb-qe">
              <summary>Quantum efficiency and commutation</summary>
              <p className="muted">
                QE is the quantum efficiency relative to the ideal (1 = no added noise beyond the quantum limit). CM is the commutation relation of each output;
                it should be 1 - if it is not, the result is not a physical amplifier (too few harmonics or modes).
              </p>
              <LineChart series={qeSeries} xLabel="Signal frequency (GHz)" yLabel="QE / ideal" xFormat={(v) => fmt(v, 5)} />
              <LineChart series={cmSeries} xLabel="Signal frequency (GHz)" yLabel="CM" xFormat={(v) => fmt(v, 5)} />
            </details>
          )}
        </section>
      )}

      {hb.pumps.length > 0 && (
        <section className="hb-sweep" aria-label="Pump power sweep">
          <h4>Pump power sweep</h4>
          <p className="muted">The S-parameters at one signal frequency while one pump tone's power is swept: where the gain peaks and where it compresses.</p>
          <div className="hb-row">
            <Field label="From" unit="dBm" value={sweepCfg.start} onChange={(v) => setSweepCfg({ ...sweepCfg, start: v })} aria="Sweep start power" narrow />
            <Field label="To" unit="dBm" value={sweepCfg.stop} onChange={(v) => setSweepCfg({ ...sweepCfg, stop: v })} aria="Sweep stop power" narrow />
            <Field label="Points" value={sweepCfg.points} onChange={(v) => setSweepCfg({ ...sweepCfg, points: v })} aria="Power sweep points" narrow />
            <Field label="Signal at" unit="GHz" value={sweepCfg.signal} onChange={(v) => setSweepCfg({ ...sweepCfg, signal: v })} aria="Sweep signal frequency" narrow />
            {hb.pumps.length > 1 && (
              <label className="hb-field narrow">
                <span className="muted">Tone</span>
                <select className="sim-input" value={sweepCfg.tone} onChange={(e) => setSweepCfg({ ...sweepCfg, tone: e.target.value })} aria-label="Pump tone to sweep">
                  {hb.pumps.map((_, k) => (
                    <option key={k} value={String(k + 1)}>
                      {k + 1}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button type="button" className="btn btn-small" onClick={runSweep} disabled={blocked || sweep?.status === 'running' || !ports.length}>
              {sweep?.status === 'running' ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Sweep power
            </button>
            {sweep?.status === 'running' && <StopButton onStop={stopJc} />}
            {sweep?.status === 'stopped' && <span className="muted">Stopped.</span>}
          </div>
          <p className="muted">Leave "Signal at" empty to use the middle of the signal sweep.</p>
          {sweep?.status === 'error' && (
            <div className="banner banner-error" role="alert">
              <AlertTriangle size={16} /> {sweep.error}
            </div>
          )}
          {sw && (
            <div className={stale(sweep) ? 'stale' : undefined} data-testid="hb-sweep-result">
              <div className="sch-trace-bar">
                <label>
                  <span className="muted">Parameter</span>
                  <select className="sim-input" value={sweepPair} onChange={(e) => setSweepPair(e.target.value)} aria-label="Swept S-parameter">
                    {swPairs.map(([i, j]) => (
                      <option key={`${i}-${j}`} value={`${i}-${j}`}>
                        {traceName(sw, i, j)}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="muted">
                  at {fmt(sw.signal_ghz, 6)} GHz, pump tone {sw.tone}
                </span>
              </div>
              <LineChart
                series={[{ id: 'gain', label: `${traceName(sw, si, sj)} (dB)`, color: PALETTE[0], x: sw.power_dbm, y: swGain }]}
                xLabel="Pump power (dBm)"
                yLabel="|S| (dB)"
                xFormat={(v) => fmt(v, 5)}
              />
              {swPhase.length > 0 && (
                <LineChart series={swPhase} xLabel="Pump power (dBm)" yLabel="Pump phase across the junction (rad)" xFormat={(v) => fmt(v, 5)} />
              )}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
