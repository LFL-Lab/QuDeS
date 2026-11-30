import { AlertTriangle, ExternalLink, Loader2, Play } from 'lucide-react'
import { fmt } from '../utils/results.js'

// The inductance of the modes above the search range is noted once it exceeds this share of the junction's own.
const NOTE_REST_L_FRACTION = 0.05

/**
 * The scikit-rf circuit modeled as a transmon coupled to an oscillator per mode (services/schematic/skrf/qubit.py).
 *
 * The junction's inductance is taken out and what it sees is split into a capacitance in series with one LC section per
 * mode, the series Foster form. That is exactly a transmon (E_J, E_C) charge-coupled (g) to an oscillator per mode.
 * scqubits then gives the qubit's f01 and anharmonicity, and each resonator's dressed frequency and dispersive shift.
 * "Open in scqubits" hands the model to the scqubits engine as a new document for spectra, sweeps and coherence.
 *
 * @param {object} props
 * @param {string|null} props.target The junction modeled.
 * @param {number|null} props.stop The top of the mode search range (GHz).
 * @param {number} props.sweepStop The sweep's top, used when `stop` is not set (GHz).
 * @param {{ status: string, error?: string, res?: object }|null} props.state The model run and its result.
 * @param {boolean} props.stale The schematic changed since the model was made.
 * @param {() => void} props.onRun Models the qubit.
 * @param {(scqDoc: object) => void} props.onOpen Opens the model in the scqubits engine.
 */
export default function QubitModel({ target, stop, sweepStop, state, stale, onRun, onOpen }) {
  const res = state?.res
  const summary = res?.summary
  return (
    <div className={'sch-modes' + (stale ? ' stale' : '')} data-testid="qubit-model">
      <h3>Qubit (scqubits)</h3>
      <p className="muted">
        What {target || 'the junction'} sees, as a transmon coupled to an oscillator for each mode of the circuit below {stop || sweepStop} GHz
        (the top of the mode search range); scqubits gives the qubit and the dispersive shifts.
      </p>
      <div className="sch-modes-bar">
        <button type="button" className="btn btn-small btn-primary" onClick={onRun} disabled={state?.status === 'running' || !target}>
          {state?.status === 'running' ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Model the qubit
        </button>
        {res && (
          <button type="button" className="btn btn-small" onClick={() => onOpen(res.scq_doc)} title="A new scqubits document of this model, in the scqubits engine">
            <ExternalLink size={14} /> Open in scqubits
          </button>
        )}
      </div>
      {state?.status === 'error' && (
        <div className="banner banner-error" role="alert">
          <AlertTriangle size={16} /> {state.error}
        </div>
      )}
      {res && stale && <p className="muted">The schematic changed since this model was made. Model it again.</p>}
      {res && summary && (
        <>
          <p className="muted">
            {res.component}: E<sub>J</sub>/h = {fmt(res.ej_ghz, 5)} GHz · E<sub>C</sub>/h = {fmt(res.ec_ghz * 1e3, 5)} MHz (C<sub>Σ</sub> ={' '}
            {fmt(res.c_sigma_ff, 5)} fF) · E<sub>J</sub>/E<sub>C</sub> = {fmt(res.ej_ghz / res.ec_ghz, 4)}
            {Math.abs(res.l_rest_nh) > NOTE_REST_L_FRACTION * res.lj_nh && ` · the modes above the range add ${fmt(res.l_rest_nh, 3)} nH in series (not modeled)`}
          </p>
          <p>
            <strong>f₀₁ = {fmt(summary.f01_ghz, 7)} GHz</strong> · anharmonicity α/2π = {fmt(summary.alpha_mhz, 5)} MHz
          </p>
          {summary.oscillators.length > 0 && (
            <div className="sch-fit-table">
              <table className="sim-table">
                <thead>
                  <tr>
                    <th>Mode</th>
                    <th title="With the junction open (its inductance out)">Bare f (GHz)</th>
                    <th title="Charge coupling g n (a + a†)">g/2π (MHz)</th>
                    <th title="The resonator with the qubit in |0>">Dressed f, qubit |0⟩ (GHz)</th>
                    <th title="f_r with the qubit in |1> minus with it in |0> (the full splitting: 2χ in the χ a†a σz convention)">χ/2π (MHz)</th>
                    <th title="From the circuit's loss at the mode (your ports terminated)">κ/2π (kHz)</th>
                    <th>Q</th>
                  </tr>
                </thead>
                <tbody>
                  {res.oscillators.map((o, k) => {
                    const d = summary.oscillators[k]
                    return (
                      <tr key={o.id}>
                        <td>{o.id}</td>
                        <td>{fmt(o.f_ghz, 8)}</td>
                        <td>{fmt(o.g_mhz, 5)}</td>
                        <td>{fmt(d.f0_ghz, 8)}</td>
                        <td>{fmt(d.chi_mhz, 4)}</td>
                        <td>{o.kappa_khz === null ? '-' : fmt(o.kappa_khz, 4)}</td>
                        <td>{o.q === null ? '∞' : fmt(o.q, 4)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  )
}
