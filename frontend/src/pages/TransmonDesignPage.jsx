import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Check, Plus, Trash2 } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import { CIRCUIT_KEY, fmtTime, loadStore, num, numOrNull, saveStore } from './transmonShared.js'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import './ModulePanels.css'
import './TransmonPages.css'

const STORE = 'qudes.modules.transmonDesign'

// Wait after the last keystroke before the circuit is worked out again (ms).
const SYNTHESIZE_DELAY_MS = 250

const PAIRS = [
  { id: 'f01+alpha', label: 'f01 and α', keys: ['f01_ghz', 'alpha_ghz'] },
  { id: 'f01+ej_ec', label: 'f01 and EJ/EC', keys: ['f01_ghz', 'ej_ec'] },
  { id: 'f01+ec', label: 'f01 and EC', keys: ['f01_ghz', 'ec_ghz'] },
  { id: 'f01+ej', label: 'f01 and EJ', keys: ['f01_ghz', 'ej_ghz'] },
  { id: 'ej+ec', label: 'EJ and EC', keys: ['ej_ghz', 'ec_ghz'] },
  { id: 'alpha+ej_ec', label: 'α and EJ/EC', keys: ['alpha_ghz', 'ej_ec'] },
]
const FIELDS = {
  f01_ghz: { label: 'f01 (GHz)', title: 'The qubit frequency (at the operating flux, for a SQUID)' },
  alpha_ghz: { label: 'α (GHz)', title: 'Anharmonicity f12 - f01: negative, about -EC' },
  ej_ghz: { label: 'EJ (GHz)', title: 'EJ / h (of the SQUID at the operating flux)' },
  ec_ghz: { label: 'EC (GHz)', title: 'EC / h = e² / 2CΣ h' },
  ej_ec: { label: 'EJ/EC', title: 'The transmon ratio (50 or more: little charge dispersion)' },
}
const BASE = {
  pair: 'f01+alpha', f01_ghz: '5.0', alpha_ghz: '-0.22', ej_ghz: '', ec_ghz: '', ej_ec: '',
  squid: false, d: '0.3', phi: '0', jc: '0.5', cj: '50', delta: '180',
  resonators: [{ name: 'readout', f: '7.0', kind: 'quarter', z0: '50', mode: 'g', value: '60', kappa: '0.5' }],
  flux: { mode: 'm', value: '1.0', r: '50' },
}

/**
 * The end of the flux-line sentence: the T1 its resistance allows at the operating flux, or why it allows any.
 *
 * At a sweet spot, with the junction capacitances in proportion to EJ, ∂H/∂Φ has no 0-1 matrix element, so there is
 * no decay through the line.
 */
function fluxLineDecay(fluxLine) {
  if (fluxLine.t1_us == null) {
    return ' no decay through it at this flux (a sweet spot: with the junction capacitances in proportion to EJ, ∂H/∂Φ has no 0-1 matrix element there).'
  }
  let budget = ''
  if (fluxLine.m_max_ph_for_1ms) budget = ` (1 ms needs M ≤ ${num(fluxLine.m_max_ph_for_1ms, 3)} pH)`
  return ` its ${num(fluxLine.r_ohm, 3)} Ω limits T1 to ${fmtTime(fluxLine.t1_us)} here${budget}.`
}

/**
 * Modules > Transmon design (backend services/transmon).
 *
 * As you type target qubit parameters, it works out the circuit to draw: the junction or SQUID (Lj, Ic, Rn, area), CΣ,
 * the coupling to each resonator for a given g or χ, and the flux line's M. "Use in Coherence" hands the circuit to
 * the Coherence page.
 *
 * @returns {JSX.Element}
 */
export default function TransmonDesignPage() {
  const [form, setForm] = useState(() => {
    const f = loadStore(STORE, BASE)
    return typeof f.flux === 'object' && f.flux ? f : { ...f, flux: BASE.flux }
  })
  const [circ, setCirc] = useState(null)
  const [circError, setCircError] = useState(null)
  const [handed, setHanded] = useState(false)

  useEffect(() => saveStore(STORE, form), [form])
  const set = (patch) => setForm((f) => ({ ...f, ...patch }))
  const setRes = (i, patch) => setForm((f) => ({ ...f, resonators: f.resonators.map((r, k) => (k === i ? { ...r, ...patch } : r)) }))
  const setFlux = (patch) => setForm((f) => ({ ...f, flux: { ...f.flux, ...patch } }))

  const pair = PAIRS.find((p) => p.id === form.pair) ?? PAIRS[0]
  const spec = useMemo(() => {
    const s = { squid: form.squid, d: numOrNull(form.d), flux: numOrNull(form.phi), jc_ua_um2: numOrNull(form.jc),
      cj_ff_um2: numOrNull(form.cj), delta_uev: numOrNull(form.delta) }
    for (const k of pair.keys) s[k] = numOrNull(form[k])
    s.resonators = form.resonators.map((r) => ({ name: r.name, f_ghz: numOrNull(r.f), kind: r.kind, z0: numOrNull(r.z0),
      [r.mode === 'chi' ? 'chi_mhz' : 'g_mhz']: numOrNull(r.value), kappa_mhz: numOrNull(r.kappa) }))
    if (form.squid) s.flux_line = { [form.flux.mode === 'i' ? 'i_phi0_ma' : 'm_ph']: numOrNull(form.flux.value), r_ohm: numOrNull(form.flux.r) }
    return s
  }, [form, pair])

  useEffect(() => {
    let live = true
    const t = setTimeout(() => {
      api.modules
        .transmonSynthesize(spec)
        .then((r) => {
          if (!live) return
          setCirc(r)
          setCircError(null)
        })
        .catch((e) => {
          if (live) setCircError(stripStatusLoose(e.message))
        })
    }, SYNTHESIZE_DELAY_MS)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [spec])

  const handToCoherence = () => {
    const j = circ.junctions
    saveStore(CIRCUIT_KEY, {
      source: 'Transmon design', ec_ghz: circ.qubit.ec_ghz, ej1_ghz: j[0].ej_ghz, ej2_ghz: j[1]?.ej_ghz ?? 0,
      flux: circ.qubit.flux,
      resonators: circ.resonators.map((r) => ({ name: r.name, f_ghz: r.f_ghz, kind: r.kind, z0: r.z0, g_mhz: r.g_mhz, kappa_mhz: r.kappa_mhz ?? null })),
      flux_line: circ.flux_line ? { m_ph: circ.flux_line.m_ph, r_ohm: circ.flux_line.r_ohm } : null,
    })
    setHanded(true)
  }

  const q = circ?.qubit
  // After a refused spec the last good circuit stays up to compare with, but it belongs to other targets. It is marked
  // as the previous result and is not handed to Coherence.
  const stale = circ != null && circError != null

  return (
    <div className="td-page">
      <div className="panel-head">
        <h2>Transmon design</h2>
      </div>
      <p className="muted">Give the qubit you want; the circuit that makes it follows as you type.</p>

      <section className="cap-panel" aria-label="Qubit targets">
        <h3>Qubit</h3>
        <div className="cap-row">
          <label>
            Given
            <select className="sim-input" aria-label="Given parameters" value={form.pair} onChange={(e) => set({ pair: e.target.value })}>
              {PAIRS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          {pair.keys.map((k) => (
            <label key={k} title={FIELDS[k].title}>
              {FIELDS[k].label}
              <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label={FIELDS[k].label} value={form[k]} onChange={(e) => set({ [k]: e.target.value })} />
            </label>
          ))}
        </div>
        <div className="cap-row">
          <label className="cap-choice" title="Two junctions in a loop: the frequency tunes with flux">
            <input type="checkbox" checked={form.squid} onChange={(e) => set({ squid: e.target.checked })} aria-label="SQUID" /> SQUID
          </label>
          {form.squid && (
            <>
              <label title="d = (EJ1 - EJ2) / (EJ1 + EJ2); 0 symmetric">
                Asymmetry d
                <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Asymmetry" value={form.d} onChange={(e) => set({ d: e.target.value })} />
              </label>
              <label title="The flux (Φ0) at which f01 (and EJ) are the targets; 0 is the top sweet spot">
                <span>At Φ/Φ<sub>0</sub></span>
                <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Operating flux" value={form.phi} onChange={(e) => set({ phi: e.target.value })} />
              </label>
            </>
          )}
        </div>
        <div className="cap-row">
          <label title="Critical-current density of the junction process">
            <span>J<sub>c</sub> (µA/µm²)</span>
            <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Critical current density" value={form.jc} onChange={(e) => set({ jc: e.target.value })} />
          </label>
          <label title="Junction capacitance per area (Al/AlOx 45-60 fF/µm²)">
            <span>C<sub>J</sub> (fF/µm²)</span>
            <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Junction capacitance per area" value={form.cj} onChange={(e) => set({ cj: e.target.value })} />
          </label>
          <label title="Superconducting gap (Al films 180-210 µeV), for Rn (Ambegaokar-Baratoff)">
            Δ (µeV)
            <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Superconducting gap" value={form.delta} onChange={(e) => set({ delta: e.target.value })} />
          </label>
        </div>

        <h3>Couplings</h3>
        <table className="sim-table td-table" aria-label="Resonators">
          <thead>
            <tr><th>Resonator</th><th>f (GHz)</th><th>Type</th><th>Target</th><th>κ/2π (MHz)</th><th /></tr>
          </thead>
          <tbody>
            {form.resonators.map((r, i) => (
              <tr key={i}>
                <td><input className="sim-input td-name" aria-label={`Resonator ${i + 1} name`} value={r.name} onChange={(e) => setRes(i, { name: e.target.value })} /></td>
                <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`Resonator ${i + 1} frequency`} value={r.f} onChange={(e) => setRes(i, { f: e.target.value })} /></td>
                <td>
                  <select className="sim-input" aria-label={`Resonator ${i + 1} type`} value={r.kind} onChange={(e) => setRes(i, { kind: e.target.value })}>
                    <option value="quarter">λ/4</option>
                    <option value="half">λ/2</option>
                  </select>
                </td>
                <td className="td-target">
                  <select className="sim-input" aria-label={`Resonator ${i + 1} target kind`} value={r.mode} onChange={(e) => setRes(i, { mode: e.target.value })}
                    title="g: the coupling; χ: half the resonator's shift between |0> and |1> (negative below the resonator)">
                    <option value="g">g/2π (MHz)</option>
                    <option value="chi">χ/2π (MHz)</option>
                  </select>
                  <input className="sim-input lp-short" inputMode="decimal" aria-label={`Resonator ${i + 1} target`} value={r.value} onChange={(e) => setRes(i, { value: e.target.value })} />
                </td>
                <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`Resonator ${i + 1} kappa`} value={r.kappa} onChange={(e) => setRes(i, { kappa: e.target.value })} /></td>
                <td>
                  <button type="button" className="btn btn-small btn-icon" aria-label={`Remove resonator ${i + 1}`} onClick={() => set({ resonators: form.resonators.filter((_, k) => k !== i) })}>
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <button type="button" className="btn btn-small" onClick={() => set({ resonators: [...form.resonators, { ...BASE.resonators[0], name: `resonator ${form.resonators.length + 1}` }] })}>
          <Plus size={13} aria-hidden="true" /> Resonator
        </button>
        {form.squid && (
          <div className="cap-row">
            <label>
              Flux line
              <select className="sim-input" aria-label="Flux line target kind" value={form.flux.mode} onChange={(e) => setFlux({ mode: e.target.value })}>
                <option value="m">M (pH)</option>
                <option value="i">I for Φ0 (mA)</option>
              </select>
              <input className="sim-input lp-short" inputMode="decimal" aria-label="Flux line target" value={form.flux.value} onChange={(e) => setFlux({ value: e.target.value })} />
            </label>
            <label title="The line's impedance (its 50 Ω source)">
              R (Ω)
              <input className="sim-input lp-short" inputMode="decimal" aria-label="Flux line impedance" value={form.flux.r} onChange={(e) => setFlux({ r: e.target.value })} />
            </label>
          </div>
        )}
      </section>

      {circError && <p className="cap-error" role="alert">{circError}</p>}
      {circ && q && (
        <section className={stale ? 'cap-panel td-stale' : 'cap-panel'} aria-label="Circuit">
          <h3>Circuit</h3>
          {stale && (
            <p className="cap-error" role="note">
              Previous result: the circuit for the last targets that worked, kept to compare. It does not match the
              targets above until they give a circuit again.
            </p>
          )}
          <div className="tile-row">
            <div className="tile"><span className="tile-label">f01</span><span className="tile-value">{num(q.f01_ghz, 5)} GHz</span><span className="tile-sub">α {num(q.alpha_ghz * 1e3, 4)} MHz</span></div>
            <div className="tile"><span className="tile-label">EJ / EC</span><span className="tile-value">{num(q.ej_ghz, 4)} / {num(q.ec_ghz * 1e3, 4)}</span><span className="tile-sub">GHz / MHz · ratio {num(q.ej_ec, 3)}</span></div>
            <div className="tile"><span className="tile-label">CΣ</span><span className="tile-value">{num(circ.c_sum_ff, 4)} fF</span><span className="tile-sub">to draw (less the junctions): {num(circ.c_shunt_ff, 4)} fF</span></div>
            {circ.squid && <div className="tile"><span className="tile-label">Tuning</span><span className="tile-value">{num(circ.squid.f_max_ghz, 4)} – {num(circ.squid.f_min_ghz, 4)} GHz</span><span className="tile-sub">∂f/∂Φ {num(q.df01_dphi_ghz, 3)} GHz/Φ0 here</span></div>}
          </div>
          <table className="sim-table tile-details" aria-label="Junctions">
            <thead><tr><th>Junction</th><th>EJ (GHz)</th><th>L<sub>J</sub> (nH)</th><th>I<sub>c</sub> (nA)</th><th>R<sub>n</sub> (kΩ)</th><th>Area (µm²)</th><th>C<sub>J</sub> (fF)</th></tr></thead>
            <tbody>
              {circ.junctions.map((j, i) => (
                <tr key={i}><td>{circ.junctions.length > 1 ? `JJ${i + 1}` : 'JJ'}</td><td>{num(j.ej_ghz, 4)}</td><td>{num(j.lj_nh, 4)}</td><td>{num(j.ic_na, 4)}</td><td>{num(j.rn_ohm / 1e3, 4)}</td><td>{num(j.area_um2, 3)}</td><td>{num(j.cj_ff, 3)}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="muted cap-hint">Charge dispersion of f01: {num(q.dispersion01_ghz * 1e9, 3)} Hz.</p>
          {circ.resonators.length > 0 && (
            <table className="sim-table tile-details" aria-label="Couplings">
              <thead><tr><th>Resonator</th><th>g/2π (MHz)</th><th>χ/2π (MHz)</th><th>Δ (GHz)</th><th title="The share of the resonator's open-end voltage across the junction">β</th><th title="For a grounded qubit: β CΣ">C<sub>g</sub> (fF)</th><th>Purcell T1</th></tr></thead>
              <tbody>
                {circ.resonators.map((r) => (
                  <tr key={r.name}><td>{r.name}</td><td>{num(r.g_mhz, 4)}</td><td>{num(r.chi_mhz, 3)}</td><td>{num(r.delta_ghz, 3)}</td><td>{num(r.beta, 3)}</td><td>{num(r.cg_ff, 3)}</td><td>{r.t1_purcell_us != null ? fmtTime(r.t1_purcell_us) : '—'}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          {circ.flux_line && (
            <p className="cap-meta">
              Flux line: M {num(circ.flux_line.m_ph, 3)} pH, {num(circ.flux_line.i_phi0_ma, 3)} mA per Φ0;
              {fluxLineDecay(circ.flux_line)}
            </p>
          )}
          {circ.notes?.length > 0 && <p className="cap-error">{circ.notes.join(' ')}</p>}
          <button type="button" className="btn btn-small" onClick={handToCoherence} disabled={stale}
            title={stale ? 'The targets above give no circuit: fix them first' : 'Open this circuit on the Coherence page (its T1 / T2 budget)'}>
            {handed ? <Check size={13} aria-hidden="true" /> : null} Use in Coherence
          </button>
          {handed && <span className="muted"> · on the <Link to="/modules/coherence">Coherence</Link> page</span>}
          <SaveSimulationButton kinds={['estimate.transmon-targets']} />
        </section>
      )}
    </div>
  )
}
