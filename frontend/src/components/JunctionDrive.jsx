import { useMemo, useState } from 'react'
import { AlertTriangle, Loader2, Play } from 'lucide-react'
import LineChart from './LineChart.jsx'
import { PALETTE, fmt } from '../utils/results.js'

const SWEEP_VARS = [
  { value: 'none', label: 'Nothing' },
  { value: 'power', label: 'Power', unit: 'dBm' },
  { value: 'dc', label: 'DC bias', unit: 'uA' },
]

const JUNCTION_QTY = [
  { value: 'phi_amp', label: 'Phase swing at the tone |φ1| (rad)' },
  { value: 'i_peak', label: 'Peak current / Ic' },
  { value: 'i1', label: 'Current at the tone / Ic' },
  { value: 'lj_tone_nh', label: 'Inductance shown to the tone (nH)' },
  { value: 'lj_small_nh', label: 'Inductance shown to a weak signal (nH)' },
  { value: 'phi_dc', label: 'DC phase φ0 (rad)' },
]

// Sweep points drawn as separate traces; the rest are left out of the charts.
const MAX_SERIES = 12
// Sweep points listed in the pumped-state table.
const MAX_STATE_ROWS = 50
// Defaults sent when the boxes are empty.
const DEFAULT_HARMONICS = 8
const DEFAULT_SIDEBANDS = 3
// The smallest |S| taken before the logarithm, so a zero reads as -240 dB instead of -Infinity.
const MIN_MAGNITUDE = 1e-12

/** A labeled text field with an optional unit. */
function Field({ label, unit, value, onChange, aria, placeholder }) {
  return (
    <label className="hb-field narrow">
      <span className="muted">{label}</span>
      <span className="hb-field-input">
        <input
          className="sim-input"
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          aria-label={aria || label}
          spellCheck={false}
        />
        {unit && <span className="sim-unit">{unit}</span>}
      </span>
    </label>
  )
}

/** A labeled select of { value, label } options. */
function Choice({ label, value, onChange, options, aria }) {
  return (
    <label className="hb-field narrow">
      <span className="muted">{label}</span>
      <select className="sim-input" value={value} onChange={(e) => onChange(e.target.value)} aria-label={aria || label}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  )
}

/** The number typed, null for an empty field, NaN for text that is no number. */
const num = (v) => (String(v).trim() === '' ? null : Number(v))
/** |S| in dB from its real and imaginary parts; null where either part is missing. */
const db = (re, im) => re.map((r, k) => (r === null || im[k] === null ? null : 20 * Math.log10(Math.max(Math.hypot(r, im[k]), MIN_MAGNITUDE))))
/** The phase of S in degrees from its real and imaginary parts; null where either part is missing. */
const phaseDeg = (re, im) => re.map((r, k) => (r === null || im[k] === null ? null : (Math.atan2(im[k], r) * 180) / Math.PI))

/** True when every value is a finite number. */
function allFinite(values) {
  return values.every((v) => v !== null && Number.isFinite(v))
}

/** The label of an idler at fs + m fp, such as "|fs − 2 fp|". */
function idlerLabel(m) {
  return `|fs ${m < 0 ? '−' : '+'} ${Math.abs(m)} fp|`
}

/** " (up)" or " (down)" after a trace name when the run swept both ways, else nothing. */
function directionSuffix(res, direction) {
  return Object.keys(res.runs).length > 1 ? ` (${direction})` : ''
}

/**
 * The harmonic balance request body from the form.
 *
 * @param {object} cfg the form's text fields: analysis, ports, frequency sweep, power, DC bias, the optional power or
 *   bias sweep, harmonics, sidebands and the tone sweep direction.
 * @param {string} target the junction.
 * @returns {{body: object}|{error: string}} the body to send, or a message saying what is missing.
 */
export function hbRequest(cfg, target) {
  const f = { start: num(cfg.fStart), stop: num(cfg.fStop), points: num(cfg.fPoints) }
  if (!allFinite([f.start, f.stop, f.points])) return { error: 'Give the frequency sweep: from, to (GHz) and points.' }
  const optional = { power: 'The power', dc: 'The DC bias', harmonics: 'The harmonics', ...(cfg.analysis === 'drive' ? {} : { pump: 'The pump frequency', sidebands: 'The sidebands' }) }
  for (const [key, name] of Object.entries(optional)) {
    if (Number.isNaN(num(cfg[key]))) return { error: `${name} must be a number.` }
  }
  const body = {
    component: target,
    analysis: cfg.analysis,
    port: cfg.port || null,
    freq: f,
    power_dbm: num(cfg.power),
    dc_ua: num(cfg.dc) ?? 0,
    harmonics: num(cfg.harmonics) ?? DEFAULT_HARMONICS,
  }
  if (cfg.sweepVar !== 'none') {
    const s = { var: cfg.sweepVar, start: num(cfg.sStart), stop: num(cfg.sStop), points: num(cfg.sPoints) }
    if (!allFinite([s.start, s.stop, s.points])) return { error: 'Give the sweep: from, to and points.' }
    body.sweep = s
  }
  if (cfg.analysis === 'drive') {
    if (body.power_dbm === null && cfg.sweepVar !== 'power') return { error: 'Give the power of the drive tone (dBm).' }
    body.direction = cfg.direction
  } else {
    body.pump_ghz = num(cfg.pump)
    if (body.pump_ghz === null) return { error: 'Give the pump frequency (GHz).' }
    body.signal_port = cfg.signalPort || null
    body.sidebands = num(cfg.sidebands) ?? DEFAULT_SIDEBANDS
  }
  return { body }
}

/**
 * Harmonic balance of one junction in the scikit-rf engine's circuit (services/schematic/skrf/hb.py).
 *
 * The junction is nonlinear, Ic sin φ in parallel with Cj. The rest of the circuit is the one the S-parameter solve
 * has, lines, CPW and Touchstone blocks included, so a junction anywhere along a line sees the current the line gives
 * it there. Two analyses are offered.
 *
 * Drive sends one tone from a port, swept in frequency and measured at the tone, at several powers or DC biases. It
 * shows the power-dependent shift of a resonance, its bifurcation (up and down sweeps) and the junction's swing.
 *
 * Pumped holds the junction in its state with a pump (or none) and the DC bias, and sweeps a weak signal. It shows
 * gain and idlers, and with the pump off the small-signal response at the DC bias (Lj / cos φ0).
 *
 * @param {object} props
 * @param {{id: string}[]} props.junctions the junctions to choose from.
 * @param {string} props.target the junction chosen.
 * @param {(id: string) => void} props.onTarget chooses a junction.
 * @param {string[]} props.ports the circuit's port ids.
 * @param {{start: string, stop: string}} props.sweep the circuit sweep, the default frequency range (GHz).
 * @param {object|null} props.state { status, res | error } of the last run.
 * @param {boolean} props.stale true when the schematic changed since the run.
 * @param {(body: object) => void} props.onRun runs the analysis; the page holds its state.
 */
export default function JunctionDrive({ junctions, target, onTarget, ports, sweep, state, stale, onRun }) {
  const [cfg, setCfg] = useState(() => ({
    analysis: 'drive',
    port: '',
    signalPort: '',
    fStart: sweep.start,
    fStop: sweep.stop,
    fPoints: '201',
    pump: '',
    power: '-130',
    dc: '0',
    sweepVar: 'power',
    sStart: '-140',
    sStop: '-110',
    sPoints: '4',
    harmonics: '8',
    sidebands: '3',
    direction: 'both',
  }))
  const [problem, setProblem] = useState(null)
  // The output port p of S_pq.
  const [pair, setPair] = useState(0)
  const [kind, setKind] = useState('db')
  const [qty, setQty] = useState('phi_amp')
  const [idlerM, setIdlerM] = useState(-2)
  const [harm, setHarm] = useState(3)
  const set = (k) => (v) => setCfg((c) => ({ ...c, [k]: v }))
  const res = state?.res
  const portOptions = [{ value: '', label: 'First port' }, ...ports.map((p) => ({ value: p, label: p }))]

  function run() {
    const { body, error } = hbRequest(cfg, target)
    setProblem(error || null)
    if (body) onRun(body)
  }

  const sweepLabel = (v) => {
    if (!res) return ''
    const sweepVar = SWEEP_VARS.find((s) => s.value === res.sweep.var)
    if (res.sweep.var !== 'none') return `${fmt(v, 4)} ${sweepVar?.unit ?? ''}`
    return res.analysis === 'drive' ? 'tone' : 'signal'
  }
  const outIdx = res && pair < res.ports.length ? pair : 0
  const qIdx = res ? res.ports.findIndex((p) => p.id === (res.analysis === 'drive' ? res.port : res.signal_port)) : 0
  const sName = res ? `S${outIdx + 1}${qIdx + 1}` : ''

  const sSeries = useMemo(() => {
    if (!res) return []
    const values = res.sweep.values.slice(0, MAX_SERIES)
    const conv = kind === 'db' ? db : phaseDeg
    if (res.analysis === 'drive') {
      return Object.entries(res.runs).flatMap(([dir, r]) =>
        values.map((v, o) => ({
          id: `${dir}-${o}`,
          label: `${sName} ${sweepLabel(v)}${directionSuffix(res, dir)}`,
          color: PALETTE[o % PALETTE.length],
          dash: dir === 'down',
          x: res.freq_ghz,
          y: conv(r.s_re[o][outIdx], r.s_im[o][outIdx]),
        })),
      )
    }
    return values.map((v, o) => ({
      id: `p-${o}`,
      label: `${sName} ${sweepLabel(v)}`,
      color: PALETTE[o % PALETTE.length],
      x: res.freq_ghz,
      y: conv(res.s_re[o][outIdx], res.s_im[o][outIdx]),
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [res, kind, outIdx, sName])

  const jSeries = useMemo(() => {
    if (!res || res.analysis !== 'drive') return []
    return Object.entries(res.runs).flatMap(([dir, r]) =>
      res.sweep.values.slice(0, MAX_SERIES).map((v, o) => ({
        id: `${dir}-${o}`,
        label: `${sweepLabel(v)}${directionSuffix(res, dir)}`,
        color: PALETTE[o % PALETTE.length],
        dash: dir === 'down',
        x: res.freq_ghz,
        y: r.junction[qty][o],
      })),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [res, qty])

  const harmK = res?.harmonic_orders?.includes(harm) ? harm : res?.harmonic_orders?.[0]
  const harmSeries = useMemo(() => {
    if (!res || res.analysis !== 'drive' || !harmK) return []
    const k = res.harmonic_orders.indexOf(harmK)
    return Object.entries(res.runs).flatMap(([dir, r]) =>
      res.sweep.values.slice(0, MAX_SERIES).map((v, o) => ({
        id: `${dir}-${o}`,
        label: `${harmK}f out of ${res.ports[outIdx].id} ${sweepLabel(v)}${directionSuffix(res, dir)}`,
        color: PALETTE[o % PALETTE.length],
        dash: dir === 'down',
        x: res.freq_ghz,
        y: r.harmonics_db[o][k][outIdx],
      })),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [res, harmK, outIdx])

  const idler = res?.analysis === 'pumped' ? res.idlers.find((i) => i.m === idlerM) || res.idlers[0] : null
  const idlerSeries = useMemo(() => {
    if (!idler) return []
    return res.sweep.values.slice(0, MAX_SERIES).map((v, o) => ({
      id: `i-${o}`,
      label: `port ${res.ports[outIdx].id} at ${idlerLabel(idler.m)} ${sweepLabel(v)}`,
      color: PALETTE[o % PALETTE.length],
      x: res.freq_ghz,
      y: idler.db[o][outIdx],
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [res, idler, outIdx])

  const pumpedState = res?.analysis === 'pumped' && res.sweep.var !== 'none' && res.sweep.values.length > 1
  const swUnit = res ? SWEEP_VARS.find((s) => s.value === res.sweep.var)?.unit : ''

  return (
    <div className={'sch-modes' + (stale ? ' stale' : '')} data-testid="junction-drive">
      <h3>Junction harmonic balance</h3>
      <p className="muted">
        The junction is nonlinear (Ic sin φ ∥ Cj); the rest of the circuit is the one solved above, lines and Touchstone blocks included, so a junction
        anywhere along a line carries the current the line gives it there. Drive: one tone swept in frequency and measured at the tone, at several
        powers or DC biases. Pumped: a pump holds the junction in its state and a weak signal is swept.
      </p>
      <div className="hb-row">
        <Choice label="Junction" value={target} onChange={onTarget} options={junctions.map((j) => ({ value: j.id, label: j.id }))} aria="Harmonic balance junction" />
        <Choice
          label="Analysis"
          value={cfg.analysis}
          onChange={set('analysis')}
          options={[
            { value: 'drive', label: 'Drive tone' },
            { value: 'pumped', label: 'Pump + weak signal' },
          ]}
        />
        <Choice label={cfg.analysis === 'drive' ? 'Drive port' : 'Pump port'} value={cfg.port} onChange={set('port')} options={portOptions} aria="Drive port" />
        {cfg.analysis === 'pumped' && <Choice label="Signal port" value={cfg.signalPort} onChange={set('signalPort')} options={portOptions} />}
      </div>
      <div className="hb-row">
        <Field label={cfg.analysis === 'drive' ? 'Tone from' : 'Signal from'} unit="GHz" value={cfg.fStart} onChange={set('fStart')} aria="Frequency from" />
        <Field label="to" unit="GHz" value={cfg.fStop} onChange={set('fStop')} aria="Frequency to" />
        <Field label="Points" value={cfg.fPoints} onChange={set('fPoints')} aria="Frequency points" />
        {cfg.analysis === 'pumped' && <Field label="Pump at" unit="GHz" value={cfg.pump} onChange={set('pump')} aria="Pump frequency" />}
        <Field
          label={cfg.analysis === 'drive' ? 'Power' : 'Pump power'}
          unit="dBm"
          value={cfg.power}
          onChange={set('power')}
          aria="Power"
          placeholder={cfg.analysis === 'pumped' ? 'off' : ''}
        />
        <Field label="DC bias" unit="uA" value={cfg.dc} onChange={set('dc')} aria="DC bias" />
      </div>
      <div className="hb-row">
        <Choice label="Sweep" value={cfg.sweepVar} onChange={set('sweepVar')} options={SWEEP_VARS} aria="Sweep variable" />
        {cfg.sweepVar !== 'none' && (
          <>
            <Field label="from" unit={SWEEP_VARS.find((s) => s.value === cfg.sweepVar).unit} value={cfg.sStart} onChange={set('sStart')} aria="Sweep from" />
            <Field label="to" unit={SWEEP_VARS.find((s) => s.value === cfg.sweepVar).unit} value={cfg.sStop} onChange={set('sStop')} aria="Sweep to" />
            <Field label="Points" value={cfg.sPoints} onChange={set('sPoints')} aria="Sweep points" />
          </>
        )}
        <Field label="Harmonics" value={cfg.harmonics} onChange={set('harmonics')} />
        {cfg.analysis === 'pumped' ? (
          <Field label="Sidebands" value={cfg.sidebands} onChange={set('sidebands')} />
        ) : (
          <Choice
            label="Tone sweep"
            value={cfg.direction}
            onChange={set('direction')}
            options={[
              { value: 'both', label: 'Up and down' },
              { value: 'up', label: 'Up' },
              { value: 'down', label: 'Down' },
            ]}
            aria="Tone sweep direction"
          />
        )}
        <button type="button" className="btn btn-small btn-primary" onClick={run} disabled={state?.status === 'running' || !target}>
          {state?.status === 'running' ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Run harmonic balance
        </button>
      </div>
      {(problem || state?.status === 'error') && (
        <div className="banner banner-error" role="alert">
          <AlertTriangle size={16} /> {problem || state.error}
        </div>
      )}
      {res && stale && <p className="muted">The schematic changed since this run. Run it again.</p>}
      {res && (
        <div data-testid="junction-drive-result">
          <p className="muted">
            {res.component}: Ic = {fmt(res.ic_na, 4)} nA · Lj = {fmt(res.lj_nh, 4)} nH · Cj = {fmt(res.cj_ff, 4)} fF ·{' '}
            {res.l_dc_nh === null ? 'no DC path across it (the bias flows through the junction)' : `DC path across it ${fmt(res.l_dc_nh, 4)} nH`} ·{' '}
            {res.harmonics} harmonics{res.analysis === 'pumped' ? `, ${res.sidebands} sidebands, pump ${fmt(res.pump_ghz, 6)} GHz` : ''}
            {res.sweep.values.length > MAX_SERIES ? ` · the first ${MAX_SERIES} sweep points are drawn` : ''}
          </p>
          {res.warnings.map((w) => (
            <p key={w} className="muted">
              <AlertTriangle size={12} /> {w}
            </p>
          ))}
          <div className="hb-row">
            <Choice
              label="Output port"
              value={String(outIdx)}
              onChange={(v) => setPair(Number(v))}
              options={res.ports.map((p, i) => ({ value: String(i), label: `${p.id} (S${i + 1}${qIdx + 1})` }))}
            />
            <Choice
              label="Show"
              value={kind}
              onChange={setKind}
              options={[
                { value: 'db', label: '|S| (dB)' },
                { value: 'phase', label: 'Phase (deg)' },
              ]}
            />
          </div>
          <LineChart
            series={sSeries}
            xLabel={res.analysis === 'drive' ? 'Tone frequency (GHz)' : 'Signal frequency (GHz)'}
            yLabel={kind === 'db' ? `|${sName}| (dB)` : `∠${sName} (deg)`}
            xFormat={(v) => fmt(v, 6)}
            tools
            exportName={`${res.component}_hb_${res.analysis}`}
          />
          {res.analysis === 'drive' && (
            <>
              <h4>The junction</h4>
              <Choice label="Quantity" value={qty} onChange={setQty} options={JUNCTION_QTY} aria="Junction quantity" />
              <LineChart
                series={jSeries}
                xLabel="Tone frequency (GHz)"
                yLabel={JUNCTION_QTY.find((q) => q.value === qty).label}
                xFormat={(v) => fmt(v, 6)}
                tools
                exportName={`${res.component}_hb_junction`}
              />
              {Object.keys(res.runs).length > 1 && <p className="muted">Dashed: the downward sweep. Where the two differ the resonance is bistable.</p>}
              {harmK && (
                <>
                  <h4>Harmonics</h4>
                  <p className="muted">
                    The power the port sends out at a harmonic of the tone, per power in at the tone. In a lossless circuit this is where |S| below 0 dB at
                    the tone goes.
                  </p>
                  <Choice
                    label="Harmonic"
                    value={String(harmK)}
                    onChange={(v) => setHarm(Number(v))}
                    options={res.harmonic_orders.map((k) => ({ value: String(k), label: `${k}f` }))}
                    aria="Harmonic order"
                  />
                  <LineChart series={harmSeries} xLabel="Tone frequency (GHz)" yLabel="Out at the harmonic / in at the tone (dB)" xFormat={(v) => fmt(v, 6)} tools />
                </>
              )}
            </>
          )}
          {res.analysis === 'pumped' && (
            <>
              {idler && (
                <>
                  <h4>Idlers</h4>
                  <Choice
                    label="Idler"
                    value={String(idler.m)}
                    onChange={(v) => setIdlerM(Number(v))}
                    options={res.idlers.map((i) => ({ value: String(i.m), label: idlerLabel(i.m) }))}
                    aria="Idler"
                  />
                  <LineChart series={idlerSeries} xLabel="Signal frequency (GHz)" yLabel="Idler out per signal in (dB)" xFormat={(v) => fmt(v, 6)} tools />
                </>
              )}
              <h4>The junction in the pumped state</h4>
              {pumpedState ? (
                <LineChart
                  series={JUNCTION_QTY.filter((q) => ['phi_amp', 'i_peak', 'phi_dc'].includes(q.value)).map((q, k) => ({
                    id: q.value,
                    label: q.label,
                    color: PALETTE[k],
                    x: res.sweep.values,
                    y: res.junction[q.value],
                  }))}
                  xLabel={`${SWEEP_VARS.find((s) => s.value === res.sweep.var).label} (${swUnit})`}
                  yLabel="rad, or I / Ic"
                  xFormat={(v) => fmt(v, 5)}
                />
              ) : null}
              <div className="sim-table-scroll">
                <table className="sim-table" data-testid="junction-drive-state">
                  <thead>
                    <tr>
                      <th>{res.sweep.var === 'none' ? '' : `${SWEEP_VARS.find((s) => s.value === res.sweep.var).label} (${swUnit})`}</th>
                      <th>φ0 (rad)</th>
                      <th>|φ1| (rad)</th>
                      <th>Peak I / Ic</th>
                      <th>L to a weak signal (nH)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {res.sweep.values.slice(0, MAX_STATE_ROWS).map((v, o) => (
                      <tr key={o}>
                        <th>{res.sweep.var === 'none' ? 'state' : fmt(v, 5)}</th>
                        <td>{fmt(res.junction.phi_dc[o], 4)}</td>
                        <td>{fmt(res.junction.phi_amp[o], 4)}</td>
                        <td>{fmt(res.junction.i_peak[o], 4)}</td>
                        <td>{fmt(res.junction.lj_small_nh[o], 5)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
