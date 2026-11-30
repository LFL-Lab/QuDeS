import { AlertTriangle, Loader2, Play } from 'lucide-react'
import { fmt } from '../utils/results.js'

/**
 * The junction modes of the scikit-rf engine's circuit (services/schematic/skrf/modes.py).
 *
 * The junction is taken out and the admittance of the rest of the circuit is read across it. The modes are where the
 * total susceptance, with the junction back in as Lj in parallel with Cj, vanishes.
 *
 * @param {object} props
 * @param {{id: string}[]} props.junctions the junctions to choose from.
 * @param {string} props.target the junction chosen.
 * @param {(id: string) => void} props.onTarget chooses a junction.
 * @param {{start: string, stop: string}} props.range the search range in GHz, as typed (empty: the sweep's).
 * @param {(range: object) => void} props.onRange changes it.
 * @param {{start: string, stop: string}} props.sweep the circuit sweep, shown as placeholders.
 * @param {object|null} props.state { status, res, error } of the last search.
 * @param {boolean} props.stale true when the schematic changed since the search.
 * @param {() => void} props.onRun starts a search.
 */
export default function JunctionModes({ junctions, target, onTarget, range, onRange, sweep, state, stale, onRun }) {
  const res = state?.res
  const names = res ? res.modes.map((_, i) => `mode ${i + 1}`) : []
  return (
    <div className={'sch-modes' + (stale ? ' stale' : '')} data-testid="junction-modes">
      <h3>Junction modes</h3>
      <p className="muted">
        The junction is taken out and the admittance of the rest of the circuit is read across it (your ports are terminated in their
        impedance). The modes are where the total susceptance vanishes; the junction goes back in as Lj ∥ Cj.
      </p>
      <div className="sch-modes-bar">
        <label>
          <span className="muted">Junction</span>
          <select className="sim-input" value={target} onChange={(e) => onTarget(e.target.value)} aria-label="Junction">
            {junctions.map((j) => (
              <option key={j.id} value={j.id}>
                {j.id}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="muted">From</span>
          <input
            className="sim-input sch-narrow"
            value={range.start}
            placeholder={sweep.start}
            onChange={(e) => onRange({ ...range, start: e.target.value })}
            aria-label="Mode search start"
          />
        </label>
        <label>
          <span className="muted">to</span>
          <input
            className="sim-input sch-narrow"
            value={range.stop}
            placeholder={sweep.stop}
            onChange={(e) => onRange({ ...range, stop: e.target.value })}
            aria-label="Mode search stop"
          />
          <span className="sim-unit">GHz</span>
        </label>
        <button type="button" className="btn btn-small btn-primary" onClick={onRun} disabled={state?.status === 'running' || !target}>
          {state?.status === 'running' ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Find modes
        </button>
      </div>
      {state?.status === 'error' && (
        <div className="banner banner-error" role="alert">
          <AlertTriangle size={16} /> {state.error}
        </div>
      )}
      {res && stale && <p className="muted">The schematic changed since these modes were found. Find them again.</p>}
      {res && res.modes.length === 0 && (
        <p className="muted">
          No mode between {fmt(res.range_ghz[0], 4)} and {fmt(res.range_ghz[1], 4)} GHz. Lj = {fmt(res.lj_nh, 4)} nH.
        </p>
      )}
      {res && res.modes.length > 0 && (
        <>
          <p className="muted">
            {res.component}: Lj = {fmt(res.lj_nh, 4)} nH · Cj = {fmt(res.cj_ff, 4)} fF · E<sub>J</sub>/h = {fmt(res.ej_ghz, 4)} GHz
          </p>
          <div className="sim-table-scroll">
            <table className="sim-table">
              <thead>
                <tr>
                  <th>Mode</th>
                  <th>f (GHz)</th>
                  <th>Q</th>
                  <th>C_eff (fF)</th>
                  <th>E_C/h (MHz)</th>
                  <th>Anharmonicity (MHz)</th>
                  <th>Junction share</th>
                </tr>
              </thead>
              <tbody>
                {res.modes.map((m, i) => (
                  <tr key={i}>
                    <th>{i + 1}</th>
                    <td>{fmt(m.f_ghz, 6)}</td>
                    <td>{m.q === null ? '∞' : fmt(m.q, 3)}</td>
                    <td>{fmt(m.c_eff_ff, 4)}</td>
                    <td>{fmt(m.ec_mhz, 4)}</td>
                    <td>{fmt(m.anharmonicity_mhz, 4)}</td>
                    <td>{fmt(m.participation, 3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {res.modes.length > 1 && (
            <>
              <h4>Cross-Kerr χ (MHz)</h4>
              <p className="muted">χ_mn = −E_J φ_m² φ_n²; the diagonal is twice the anharmonicity. First order in the cosine expansion.</p>
              <div className="sim-table-scroll">
                <table className="sim-table">
                  <thead>
                    <tr>
                      <th />
                      {names.map((n) => (
                        <th key={n}>{n}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {res.cross_kerr_mhz.map((row, i) => (
                      <tr key={names[i]}>
                        <th>{names[i]}</th>
                        {row.map((v, j) => (
                          <td key={j}>{fmt(v, 4)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
