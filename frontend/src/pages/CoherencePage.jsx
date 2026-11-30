import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Download, Plus, Trash2 } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import LineChart from '../components/LineChart.jsx'
import { CIRCUIT_KEY, fmtTime, loadStore, num, numOrNull, saveStore } from './transmonShared.js'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import './ModulePanels.css'
import './TransmonPages.css'

// localStorage key of the page's form.
const STORE = 'qudes.modules.coherence'
// EJ / h (GHz) times LJ (nH) is this constant, so either one gives the other.
const EJ_LJ = 163.4615
// Elementary charge (C) and Planck constant (J s), for EC = e² / 2CΣ.
const ELECTRON_CHARGE = 1.602176634e-19
const PLANCK = 6.62607015e-34
// Debounce (ms) between an edit and the budget request, so typing does not flood the backend.
const BUDGET_DEBOUNCE_MS = 250
// Times longer than this (µs, about 3 h) limit nothing and are left off the flux plot.
const PLOT_TIME_LIMIT_US = 1e10
const LAYERS = [
  { id: 'ma', label: 'MA', title: 'Metal - vacuum (air)' },
  { id: 'ms', label: 'MS', title: 'Metal - substrate' },
  { id: 'sa', label: 'SA', title: 'Substrate - vacuum (air)' },
]
const NOISE = [
  { id: 'a_flux_uphi0', label: 'A_Φ (µΦ0)', title: '1/f flux noise amplitude at 1 Hz (1-5 µΦ0)' },
  { id: 'a_charge_e', label: 'A_ng (e)', title: '1/f charge noise amplitude (about 1e-4 e)' },
  { id: 'a_ic', label: 'A_Ic (rel.)', title: '1/f critical-current noise, relative, per junction (1e-7 .. 1e-6)' },
  { id: 'x_qp', label: 'x_qp', title: 'Quasiparticle density per Cooper pair (1e-9 well shielded .. 1e-6 poorly)' },
  { id: 'temperature_mk', label: 'T lines (mK)', title: 'Temperature of the resistive baths (lines)' },
  { id: 'resonator_t_mk', label: 'T resonators (mK)', title: "The resonators' photon temperature (thermal photons)" },
  { id: 't_exp_us', label: 't meas. (µs)', title: 'The measurement time in the 1/f logs' },
  { id: 'substrate_tan_delta', label: 'tan δ substrate', title: 'Bulk loss tangent of the substrate (Si 1e-7 .. 3e-7)' },
]
const BASE = {
  c_sum: '90', lj: '12', squid: false, d: '0.3', flux: '0', q_other: '',
  couplings: [],
  m_ph: '', m_r: '50',
  layers: Object.fromEntries(LAYERS.map((l) => [l.id, { thickness_nm: '3', eps_r: '10', tan_delta: '2e-3' }])),
  part: { ma: '', ms: '', sa: '', sub: '' },
  noise: {
    a_flux_uphi0: '2', a_charge_e: '1e-4', a_ic: '1e-7', x_qp: '1e-8', temperature_mk: '20', resonator_t_mk: '50',
    t_exp_us: '10', substrate_tan_delta: '1e-7',
  },
}
const ROLE_LABEL = { none: '—', resonator: 'Resonator' }

// A coupling row's React key must not change while its name is typed, because that remounts the row and drops the
// focus. It must also stay unique when two rows share a name. So rows get an id when made, and a row with no id
// uses its list index.
let nextRowId = 0
const rowId = () => `row-${Date.now().toString(36)}-${(nextRowId++).toString(36)}`
const rowKey = (c, i) => c.id ?? `row-${i}`

/** `value` rounded to `digits` significant digits, as the string the form stores. */
function precisionString(value, digits) {
  return String(Number(value.toPrecision(digits)))
}

/**
 * Fills the form from the circuit the Transmon design page last handed over.
 *
 * EC (GHz) gives CΣ = e² / (2 h EC), and the junction energies give LJ and, for a SQUID, the asymmetry d.
 */
function applyTransmonDesign(form, handover) {
  const ej2 = handover.ej2_ghz || 0
  const ejSum = (handover.ej1_ghz || 0) + ej2
  const cSumFf = 1e15 * (ELECTRON_CHARGE ** 2) / (2 * handover.ec_ghz * 1e9 * PLANCK)
  const resonatorRows = (handover.resonators ?? []).map((resonator) => ({
    id: rowId(), name: resonator.name, src: 'design', role: 'resonator', g: precisionString(resonator.g_mhz, 4),
    f: String(resonator.f_ghz), kind: resonator.kind,
    kappa: resonator.kappa_mhz != null ? String(resonator.kappa_mhz) : '0.5', coupling: '',
  }))
  return {
    ...form,
    c_sum: precisionString(cSumFf, 5),
    lj: precisionString(EJ_LJ / ejSum, 5),
    squid: ej2 > 0,
    d: ej2 > 0 ? precisionString((handover.ej1_ghz - handover.ej2_ghz) / ejSum, 4) : form.d,
    flux: String(handover.flux ?? 0),
    couplings: resonatorRows,
    m_ph: handover.flux_line?.m_ph ? precisionString(handover.flux_line.m_ph, 4) : form.m_ph,
    m_r: handover.flux_line?.r_ohm ? precisionString(handover.flux_line.r_ohm, 4) : form.m_r,
  }
}

/** A resonator coupling row as the coherence backend takes it, coupled by its typed g. */
function resonatorEntry(row) {
  return {
    name: row.name, f_ghz: numOrNull(row.f), kind: row.kind, kappa_mhz: numOrNull(row.kappa), coupling: row.coupling || null,
    g_mhz: numOrNull(row.g),
  }
}

/**
 * The circuit the coherence backend takes, or null without a total capacitance or junction energy.
 *
 * @param {object} form The page's form.
 * @param {number|null} ejSum EJ1 + EJ2 (GHz).
 */
function buildCircuit(form, ejSum) {
  if (!ejSum || !numOrNull(form.c_sum)) return null
  const asymmetry = Number(form.d) || 0
  const layers = Object.fromEntries(LAYERS.map((layer) => [layer.id, form.layers[layer.id]]))
  const interfaces = LAYERS.filter((layer) => numOrNull(form.part[layer.id]) != null).map((layer) => ({
    name: layer.id, p: Number(form.part[layer.id]), tan_delta: numOrNull(layers[layer.id].tan_delta) ?? 0,
  }))
  let fluxLine = null
  if (form.squid && numOrNull(form.m_ph)) fluxLine = { m_ph: Number(form.m_ph), r_ohm: numOrNull(form.m_r) ?? 50 }
  let substrate = []
  if (numOrNull(form.part.sub) != null) substrate = [{ p: Number(form.part.sub) }]
  return {
    c_sum_ff: Number(form.c_sum),
    ej1_ghz: form.squid ? (ejSum * (1 + asymmetry)) / 2 : ejSum,
    ej2_ghz: form.squid ? (ejSum * (1 - asymmetry)) / 2 : 0,
    flux: form.squid ? Number(form.flux) || 0 : 0,
    resonators: form.couplings.filter((row) => row.role === 'resonator').map(resonatorEntry),
    lines: [],
    flux_line: fluxLine,
    participation: { interfaces, substrate },
    q_other: numOrNull(form.q_other),
  }
}

// Traces of the flux-sweep plot: series id, legend label, color, dashed or not, and the sweep point's field.
const SWEEP_TRACES = [
  { id: 't1', label: 'T1', color: 'var(--color-accent)', time: (point) => point.t1_us },
  { id: 't2r', label: 'T2*', color: '#d97706', time: (point) => point.t2_ramsey_us },
  { id: 't2e', label: 'T2 echo', color: '#059669', time: (point) => point.t2_echo_us },
  { id: 'tphi', label: 'Tφ flux 1/f', color: '#9333ea', dash: true, time: (point) => point.tphi_flux_us },
  { id: 'tfl', label: 'T1 flux line', color: '#dc2626', dash: true, time: (point) => point.by_kind.flux_line },
]

/** A time (µs) for the plot, or null when it is so long it limits nothing. */
function plottedTime(timeUs) {
  return timeUs != null && timeUs < PLOT_TIME_LIMIT_US ? timeUs : null
}

/** LineChart series of the budget over flux; empty without a sweep of at least two points. */
function sweepSeries(sweep) {
  if (sweep.length <= 1) return []
  const flux = () => sweep.map((point) => point.flux)
  return SWEEP_TRACES.map(({ id, label, color, dash, time }) => {
    const y = sweep.map((point) => plottedTime(time(point)))
    if (dash) return { id, label, color, dash, x: flux(), y }
    return { id, label, color, x: flux(), y }
  })
}

/**
 * One CSV cell: a number as it is, text in double quotes with the inner quotes doubled.
 *
 * @param {string|number} value The cell.
 * @returns {string} The cell as CSV text.
 */
export function csvCell(value) {
  return typeof value === 'number' ? String(value) : `"${String(value).replace(/"/g, '""')}"`
}

/** Downloads the T1 and dephasing channels of a budget as coherence_budget.csv. */
function downloadBudgetCsv(budget) {
  const rows = [
    ['channel', 'kind', 'T (us)', 'share of 1/T1'],
    ...budget.t1.map((channel) => [channel.name, 'T1', channel.t_us ?? '', channel.share ?? '']),
    ...budget.tphi.map((channel) => [channel.name, `Tphi ${channel.kind}`, channel.t_us ?? '', '']),
  ]
  const blob = new Blob([rows.map((row) => row.map(csvCell).join(',')).join('\n')], { type: 'text/csv' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'coherence_budget.csv'
  link.click()
}

/**
 * Modules > Coherence: a fast T1 / T2 budget of a transmon (backend/services/transmon/coherence.py).
 *
 * The circuit comes from the Transmon design page or is typed in: CΣ, the junction or junctions, the resonators by g
 * (f and κ, for Purcell decay and thermal-photon dephasing), a SQUID's flux line M, and the surface participations
 * (MA, MS and SA, from the Surface loss page or a Palace solve). Every number can be edited and the budget follows as
 * you type; a SQUID's budget is also swept over flux.
 *
 * @returns {JSX.Element}
 */
export default function CoherencePage() {
  const [form, setForm] = useState(() => loadStore(STORE, BASE))
  const [res, setRes] = useState(null)
  const [resError, setResError] = useState(null)

  useEffect(() => saveStore(STORE, form), [form])
  const set = (patch) => setForm((f) => ({ ...f, ...patch }))
  const setCoupling = (index, patch) => setForm((f) => ({
    ...f, couplings: f.couplings.map((row, k) => (k === index ? { ...row, ...patch } : row)),
  }))
  const setLayer = (id, patch) => setForm((f) => ({ ...f, layers: { ...f.layers, [id]: { ...f.layers[id], ...patch } } }))
  const setNoise = (patch) => setForm((f) => ({ ...f, noise: { ...f.noise, ...patch } }))

  const loadFromDesign = () => {
    const handover = loadStore(CIRCUIT_KEY, null)
    if (!handover) return
    setForm((f) => applyTransmonDesign(f, handover))
  }

  const ejSum = numOrNull(form.lj) ? EJ_LJ / Number(form.lj) : null
  // Without these inputs there is no circuit, and the last budget belongs to another circuit, so it is hidden.
  const missing = [!numOrNull(form.c_sum) && 'CΣ (fF)', !ejSum && 'LJ (nH)'].filter(Boolean)
  const circuit = useMemo(() => buildCircuit(form, ejSum), [form, ejSum])
  const opts = useMemo(
    () => Object.fromEntries(Object.entries(form.noise).map(([key, value]) => [key, numOrNull(value)])),
    [form.noise],
  )

  useEffect(() => {
    if (!circuit) return undefined
    let live = true
    const timer = setTimeout(() => {
      api.modules
        .transmonCoherence(circuit, opts, true)
        .then((budget) => {
          if (!live) return
          setRes(budget)
          setResError(null)
        })
        .catch((e) => live && setResError(stripStatusLoose(e.message)))
    }, BUDGET_DEBOUNCE_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [circuit, opts])

  const exportCsv = () => {
    if (!res) return
    downloadBudgetCsv(res)
  }
  const addResonatorRow = () => {
    const row = {
      id: rowId(), name: `resonator ${form.couplings.length + 1}`, src: 'manual', role: 'resonator', g: '50', f: '7',
      kind: 'quarter', kappa: '0.5', coupling: '',
    }
    set({ couplings: [...form.couplings, row] })
  }
  const series = sweepSeries(res?.sweep ?? [])
  const maxShare = Math.max(...(res?.t1 ?? []).map((channel) => channel.share ?? 0), 0)

  return (
    <div className="td-page">
      <div className="panel-head">
        <h2>Coherence</h2>
      </div>
      <p className="muted">
        A T1 / T2 budget of a transmon in seconds: Purcell, flux line, dielectric surface loss, quasiparticles, 1/f
        flux / charge / critical-current noise and thermal photons. Take the circuit from{' '}
        <Link to="/modules/transmon">Transmon design</Link>, or type it in.
      </p>

      <section className="cap-panel" aria-label="Qubit">
        <h3>Qubit</h3>
        <div className="cap-row">
          <label title="CΣ: the metal's plus the junctions' own">
            CΣ (fF)
            <input className="sim-input lp-short" inputMode="decimal" aria-label="Total capacitance" value={form.c_sum} onChange={(e) => set({ c_sum: e.target.value })} />
          </label>
          <label title={form.squid ? 'The SQUID at zero flux: both junctions in parallel' : 'The junction'}>
            <span>L<sub>J</sub> (nH)</span>
            <input className="sim-input lp-short" inputMode="decimal" aria-label="Junction inductance" value={form.lj} onChange={(e) => set({ lj: e.target.value })} />
          </label>
          <label className="cap-choice">
            <input type="checkbox" checked={form.squid} onChange={(e) => set({ squid: e.target.checked })} aria-label="SQUID" /> SQUID
          </label>
          {form.squid && (
            <>
              <label title="(EJ1 - EJ2) / (EJ1 + EJ2)">
                d
                <input className="sim-input lp-short" inputMode="decimal" aria-label="Asymmetry" value={form.d} onChange={(e) => set({ d: e.target.value })} />
              </label>
              <label>
                <span>Φ/Φ<sub>0</sub></span>
                <input className="sim-input lp-short" inputMode="decimal" aria-label="Flux" value={form.flux} onChange={(e) => set({ flux: e.target.value })} />
              </label>
            </>
          )}
        </div>
        {missing.length > 0 && (
          <p className="cap-error" role="alert">Type {missing.join(' and ')} (a number other than 0) to get a budget.</p>
        )}
        {circuit && res?.qubit && (
          <p className="cap-meta">
            f01 {num(res.qubit.f01_ghz, 5)} GHz · α {num(res.qubit.alpha_ghz * 1e3, 4)} MHz · EJ/EC {num(res.qubit.ej_ec, 3)}
            {res.qubit.squid ? ` · ∂f/∂Φ ${num(res.qubit.df01_dphi_ghz, 3)} GHz/Φ0` : ''}
          </p>
        )}
        <button type="button" className="btn btn-small" onClick={loadFromDesign} disabled={!loadStore(CIRCUIT_KEY, null)}
          title="The circuit last handed over from the Transmon design page">
          From Transmon design
        </button>
      </section>

      <section className="cap-panel" aria-label="Couplings">
        <h3>Couplings</h3>
        <table className="sim-table td-table" aria-label="Couplings">
          <thead><tr><th>Name</th><th>g</th><th>Role</th><th /></tr></thead>
          <tbody>
            {form.couplings.map((c, i) => (
              <tr key={rowKey(c, i)}>
                <td><input className="sim-input td-name" aria-label={`Coupling ${i + 1} name`} value={c.name} onChange={(e) => setCoupling(i, { name: e.target.value })} /></td>
                <td>
                  <label>g (MHz) <input className="sim-input lp-short" inputMode="decimal" aria-label={`Coupling ${i + 1} g`} value={c.g ?? ''} onChange={(e) => setCoupling(i, { g: e.target.value })} /></label>
                </td>
                <td className="td-target">
                  <select className="sim-input" aria-label={`Coupling ${i + 1} role`} value={c.role} onChange={(e) => setCoupling(i, { role: e.target.value })}>
                    {['none', 'resonator'].map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                  </select>
                  {c.role === 'resonator' && (
                    <>
                      <input className="sim-input lp-short" inputMode="decimal" aria-label={`Coupling ${i + 1} frequency`} title="f (GHz)" placeholder="f GHz" value={c.f} onChange={(e) => setCoupling(i, { f: e.target.value })} />
                      <select className="sim-input" aria-label={`Coupling ${i + 1} type`} value={c.kind} onChange={(e) => setCoupling(i, { kind: e.target.value })}>
                        <option value="quarter">λ/4</option>
                        <option value="half">λ/2</option>
                      </select>
                      <input className="sim-input lp-short" inputMode="decimal" aria-label={`Coupling ${i + 1} kappa`} title="κ/2π (MHz)" placeholder="κ MHz" value={c.kappa} onChange={(e) => setCoupling(i, { kappa: e.target.value })} />
                      <select className="sim-input" aria-label={`Coupling ${i + 1} feed coupling`} value={c.coupling} onChange={(e) => setCoupling(i, { coupling: e.target.value })}
                        title="How the resonator loses to the feedline: sets how its loss scales from ω_r to ω_q in the Purcell rate">
                        <option value="">feed: default</option>
                        <option value="inductive">inductive</option>
                        <option value="capacitive">capacitive</option>
                        <option value="resistive">flat</option>
                      </select>
                    </>
                  )}
                </td>
                <td>
                  <button type="button" className="btn btn-small btn-icon" aria-label={`Remove coupling ${i + 1}`} onClick={() => set({ couplings: form.couplings.filter((_, k) => k !== i) })}>
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <button type="button" className="btn btn-small" onClick={addResonatorRow}>
          <Plus size={13} aria-hidden="true" /> Resonator by g
        </button>
        {form.squid && (
          <div className="cap-row">
            <label title="Mutual inductance from the flux line to the SQUID">
              Flux line M (pH)
              <input className="sim-input lp-short" inputMode="decimal" aria-label="Flux line mutual inductance" value={form.m_ph} onChange={(e) => set({ m_ph: e.target.value })} />
            </label>
            <label>
              R (Ω)
              <input className="sim-input lp-short" inputMode="decimal" aria-label="Flux line impedance" value={form.m_r} onChange={(e) => set({ m_r: e.target.value })} />
            </label>
          </div>
        )}
      </section>

      <section className="cap-panel" aria-label="Losses and noise">
        <h3>Dielectric loss</h3>
        <table className="sim-table td-table" aria-label="Surface layers">
          <thead><tr><th>Layer</th><th>Participation p</th><th title="Kept with the layer; the budget uses p as typed, so t does not change it">t (nm)</th><th title="Kept with the layer; the budget uses p as typed, so εr does not change it">ε<sub>r</sub></th><th>tan δ</th></tr></thead>
          <tbody>
            {LAYERS.map((l) => (
              <tr key={l.id} title={l.title}>
                <td>{l.label}</td>
                <td>
                  <input className="sim-input lp-short" inputMode="decimal" aria-label={`${l.label} participation`} value={form.part[l.id]} onChange={(e) => set({ part: { ...form.part, [l.id]: e.target.value } })} />
                </td>
                <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`${l.label} thickness`} value={form.layers[l.id].thickness_nm} onChange={(e) => setLayer(l.id, { thickness_nm: e.target.value })} /></td>
                <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`${l.label} permittivity`} value={form.layers[l.id].eps_r} onChange={(e) => setLayer(l.id, { eps_r: e.target.value })} /></td>
                <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`${l.label} loss tangent`} value={form.layers[l.id].tan_delta} onChange={(e) => setLayer(l.id, { tan_delta: e.target.value })} /></td>
              </tr>
            ))}
            <tr>
              <td>Substrate</td>
              <td><input className="sim-input lp-short" inputMode="decimal" aria-label="Substrate participation" value={form.part.sub} onChange={(e) => set({ part: { ...form.part, sub: e.target.value } })} /></td>
              <td colSpan={2} className="muted">bulk</td>
              <td><input className="sim-input lp-short" inputMode="decimal" aria-label="Substrate loss tangent" value={form.noise.substrate_tan_delta} onChange={(e) => setNoise({ substrate_tan_delta: e.target.value })} /></td>
            </tr>
          </tbody>
        </table>
        <p className="muted cap-hint">The budget uses p tan δ per layer, with p as typed, so t and ε<sub>r</sub> do not change it. p for the layers given here (from <Link to="/modules/surface-loss">Surface loss</Link> or a Palace solve). Placeholder layers: 3 nm, ε 10, tan δ 2e-3 - replace with your process&apos;s.</p>
        <div className="cap-row">
          <label title="Any other loss, as a Q (radiation, packaging, junction TLS)">
            Other Q
            <input className="sim-input lp-short" inputMode="decimal" aria-label="Other Q" value={form.q_other} onChange={(e) => set({ q_other: e.target.value })} />
          </label>
        </div>
        <h3>Noise</h3>
        <div className="cap-row td-wrap">
          {NOISE.filter((n) => n.id !== 'substrate_tan_delta').map((n) => (
            <label key={n.id} title={n.title}>
              {n.label}
              <input className="sim-input lp-short" inputMode="decimal" aria-label={n.label} value={form.noise[n.id]} onChange={(e) => setNoise({ [n.id]: e.target.value })} />
            </label>
          ))}
        </div>
      </section>

      {circuit && resError && <p className="cap-error" role="alert">{resError}</p>}
      {circuit && res && (
        <section className="cap-panel" aria-label="Coherence budget">
          <div className="panel-head">
            <h3>Budget</h3>
            <button type="button" className="btn btn-small" onClick={exportCsv} title="The channels as CSV"><Download size={13} aria-hidden="true" /> CSV</button>
            <SaveSimulationButton kinds={['estimate.coherence']} />
          </div>
          <div className="tile-row">
            <div className="tile"><span className="tile-label">T1</span><span className="tile-value">{fmtTime(res.t1_us)}</span><span className="tile-sub">2T1 {fmtTime(res.t2_limit_us)}</span></div>
            <div className="tile"><span className="tile-label">T2* (Ramsey)</span><span className="tile-value">{fmtTime(res.t2_ramsey_us)}</span></div>
            <div className="tile"><span className="tile-label">T2 echo</span><span className="tile-value">{fmtTime(res.t2_echo_us)}</span></div>
          </div>
          <table className="sim-table tile-details" aria-label="T1 channels">
            <thead><tr><th>Relaxation</th><th>T1</th><th>Share</th></tr></thead>
            <tbody>
              {[...res.t1].sort((a, b) => (b.share ?? 0) - (a.share ?? 0)).map((c) => (
                <tr key={c.name}>
                  <td title={JSON.stringify(c.detail)}>{c.name}{c.detail?.g_mhz != null ? <span className="muted"> · g {num(c.detail.g_mhz, 3)} MHz, χ {num(c.detail.chi_mhz, 3)} MHz</span> : ''}</td>
                  <td>{fmtTime(c.t_us)}</td>
                  <td className="co-share"><span className="co-bar" style={{ width: `${maxShare ? ((c.share ?? 0) / maxShare) * 100 : 0}%` }} />{c.share != null ? `${(c.share * 100).toFixed(1)} %` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <table className="sim-table tile-details" aria-label="Dephasing channels">
            <thead><tr><th>Dephasing</th><th>Tφ (Ramsey)</th><th>Tφ (echo)</th></tr></thead>
            <tbody>
              {res.tphi.map((c) => (
                <tr key={c.name}>
                  <td>{c.name}{c.kind === '1/f' ? <span className="muted"> · Gaussian</span> : <span className="muted"> · exponential</span>}</td>
                  <td>{fmtTime(c.t_us)}</td>
                  <td>{c.kind === '1/f' ? fmtTime(c.t_echo_us) : fmtTime(c.t_us)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {series.length > 0 && (
            <div className="co-chart">
              <div className="co-legend" aria-label="Legend">
                {series.map((x) => (
                  <span key={x.id}><i style={{ borderTopColor: x.color, borderTopStyle: x.dash ? 'dashed' : 'solid' }} />{x.label}</span>
                ))}
              </div>
              <LineChart series={series} xLabel="Φ / Φ0" yLabel="Time (µs)" logY vlines={[{ x: Number(form.flux) || 0, label: 'here' }]}
                tools exportName="coherence_vs_flux" />
            </div>
          )}
          <details>
            <summary>Models</summary>
            <ul className="cap-assumptions">
              <li>Purcell: single-mode circuit with the counter-rotating terms, κ(g/Δ)² (ω<sub>q</sub>/ω<sub>r</sub>)(2ω<sub>q</sub>/(ω<sub>q</sub>+ω<sub>r</sub>))² times the feed coupling&apos;s frequency scaling; no Purcell filter.</li>
              <li>Flux line: M with ∂H/∂Φ in the irrotational gauge (You, Sauls, Koch 2019), resistor noise 2ħωR(1+n).</li>
              <li>Dielectric: Σ p tan δ with the participations given.</li>
              <li>Quasiparticles: Catelani et al. 2011 (eqs. 55, 126), non-equilibrium density x<sub>qp</sub>.</li>
              <li>1/f: Gaussian decay, first and second order (Groszkowski et al. 2018); echo first order only. Charge noise at the worst offset charge.</li>
              <li>Thermal photons: Clerk &amp; Utami 2007, n<sub>th</sub> at the resonator temperature.</li>
            </ul>
          </details>
        </section>
      )}
    </div>
  )
}
