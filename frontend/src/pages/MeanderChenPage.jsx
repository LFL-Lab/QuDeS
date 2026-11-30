import { useState } from 'react'
import { Loader2, Play } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import LineChart from '../components/LineChart.jsx'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import useNarrow from '../hooks/useNarrow.js'
import { wsStorage } from '../workspace/workspace.js'
import './SurfaceLossPage.css'

const STORE = 'qudes.meanderChen.v1'
const DEFAULTS = {
  n: '', d_um: '', s_um: '', r_bend: '0.3', end: 'short', L1_nh_m: '', C1_pf_m: '', L: '', C: '',
  f_min_ghz: '1', f_max_ghz: '15',
}
// Below this width of its own area (px), for example with the assistant drawer open, the page uses one column.
const NARROW_BELOW_PX = 740

/** The remembered inputs over the defaults, or the defaults when storage cannot be read. */
function readStore() {
  try {
    return { ...DEFAULTS, ...(JSON.parse(wsStorage.getItem(STORE) || 'null') ?? {}) }
  } catch {
    return DEFAULTS
  }
}

function writeStore(v) {
  try {
    wsStorage.setItem(STORE, JSON.stringify(v))
  } catch {
    // A private window or blocked storage: the inputs are just not remembered.
  }
}

/**
 * Rows of numbers from pasted text: one row per line, entries split by spaces, commas, tabs or semicolons.
 *
 * @param {string} text The pasted matrix.
 * @returns {number[][]} The rows. An entry that is not a number is NaN.
 */
export function parseMatrix(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => r.split(/[\s,;]+/).filter(Boolean).map(Number))
}

/** A number to 4 decimals, or '–' when it is not a number. */
const f4 = (x) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(4))

/**
 * Modules > Meander resonator (backend/services/chen_meander.py).
 *
 * L. Chen's coupled-line model of a meandered CPW resonator, as his PhD thesis (sections 3.4-3.5) gives it. The N x N
 * per-unit-length L and C matrices of the N traces, and the lone CPW's L and C, come from a 2D cross-section solver
 * (the thesis uses Ansys Q2D) and are typed or pasted here. The backend builds the coupled-line 2N-port, joins
 * adjacent ports with the bends (l_bend = π s, a share r_bend of it coupled) and reads the resonances as the poles of
 * the impedance at the open start.
 *
 * @returns {JSX.Element}
 */
export default function MeanderChenPage() {
  const [fitRef, narrow] = useNarrow(NARROW_BELOW_PX)
  const [v, setV] = useState(readStore)
  const [res, setRes] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  // An onChange handler for input `k` that also remembers the inputs.
  const set = (k) => (e) =>
    setV((old) => {
      const next = { ...old, [k]: e.target.value }
      writeStore(next)
      return next
    })

  const run = () => {
    setBusy(true)
    setError(null)
    // The matrices go to the backend as rows of numbers, under their unit names.
    const opts = { ...v, L_nh_m: parseMatrix(v.L), C_pf_m: parseMatrix(v.C) }
    delete opts.L
    delete opts.C
    api.modules
      .meanderChen(opts)
      .then((r) => setRes(r))
      .catch((e) => {
        setRes(null)
        setError(stripStatusLoose(e.message))
      })
      .finally(() => setBusy(false))
  }

  // A labeled number input for `k`, `width` px wide.
  const num = (k, label, title, width = 80) => (
    <label title={title}>
      {label}
      <input type="number" step="any" className="sl-num" style={{ width }} value={v[k]} aria-label={label}
        onChange={set(k)} />
    </label>
  )
  const series = res
    ? [{ id: 'z', label: '|Z_in|', color: 'var(--color-accent)', x: res.sweep.f_ghz, y: res.sweep.abs_z_ohm }]
    : []

  return (
    <div ref={fitRef} className={'sl-page meander-chen' + (narrow ? ' is-narrow' : '')} data-tour="meander-chen">
      <div className="sl-inputs">
        <h2>Meander resonator (L. Chen)</h2>
        <p className="muted">
          A meandered CPW as N coupled lines, as in L. Chen&apos;s PhD thesis (UC Berkeley, 2025), §3.4-3.5: the coupled
          lines&apos; modes, port reduction V<sub>i</sub> = V<sub>i+2</sub>, I<sub>i</sub> = −I<sub>i+2</sub>, bends of
          length π s with a share r<sub>bend</sub> as coupled line, and the resonances as the poles of the impedance at the
          open start. The per-unit-length matrices come from a 2D cross-section of the traces (the thesis uses Ansys Q2D).
        </p>
        <fieldset className="sl-group">
          <legend>Meander</legend>
          <div className="sl-row">
            {num('n', 'N lines', 'The number of straights (coupled lines)', 60)}
            {num('d_um', 'd (µm)', 'The length of each straight')}
            {num('s_um', 's (µm)', 'Center-to-center spacing of neighboring straights')}
          </div>
          <div className="sl-row">
            {num('r_bend', 'r_bend', 'The share of each bend that is coupled line (the thesis fits 0.3 for its device)', 60)}
            <label title="The far end of the meander">
              Far end
              <select value={v.end} onChange={set('end')} aria-label="Far end">
                <option value="short">Short (λ/4)</option>
                <option value="open">Open (λ/2)</option>
              </select>
            </label>
          </div>
        </fieldset>
        <fieldset className="sl-group">
          <legend>Cross-sections (per unit length)</legend>
          <div className="sl-row">
            <label title="L of the N traces, N x N, nH/m: one row per line">
              L of the N traces (nH/m)
              <textarea rows={4} cols={36} value={v.L} onChange={set('L')} aria-label="L matrix" />
            </label>
          </div>
          <div className="sl-row">
            <label title="C (Maxwell) of the N traces, N x N, pF/m: one row per line">
              C of the N traces (pF/m)
              <textarea rows={4} cols={36} value={v.C} onChange={set('C')} aria-label="C matrix" />
            </label>
          </div>
          <div className="sl-row">
            {num('L1_nh_m', 'Lone CPW L (nH/m)', 'The single CPW of the same width and gap: the uncoupled part of each bend')}
            {num('C1_pf_m', 'Lone CPW C (pF/m)', 'The single CPW of the same width and gap')}
          </div>
        </fieldset>
        <fieldset className="sl-group">
          <legend>Search</legend>
          <div className="sl-row">
            {num('f_min_ghz', 'f min (GHz)', 'Lowest frequency searched', 60)}
            {num('f_max_ghz', 'f max (GHz)', 'Highest frequency searched', 60)}
          </div>
        </fieldset>
        <div className="sl-actions">
          <button type="button" className="btn primary" onClick={run} disabled={busy}>
            {busy ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Compute
          </button>
        </div>
        {error && <p className="sl-error" role="alert">{error}</p>}
      </div>
      <div className="sl-results">
        {res && (
          <>
            <div className="sl-actions">
              <SaveSimulationButton kinds={['estimate.meander-chen']} label="Save results" />
            </div>
            <table className="sl-table">
              <tbody>
                {res.modes_ghz.map((f, i) => (
                  <tr key={i}><th>Mode {i}</th><td>{f4(f)} GHz</td></tr>
                ))}
                <tr><th>Total length N d + (N − 1) π s</th><td>{res.length_um.toFixed(1)} µm</td></tr>
                <tr><th>Same length, not meandered</th><td>{f4(res.unmeandered_f0_ghz)} GHz</td></tr>
                <tr><th>Lone CPW Z0, v/c</th><td>{res.z0_single_ohm.toFixed(2)} Ω, {res.v_single_over_c.toFixed(4)}</td></tr>
              </tbody>
            </table>
            {!res.modes_ghz.length && <p className="muted">No resonance in this range.</p>}
            <LineChart series={series} xLabel="Frequency (GHz)" yLabel="|Z_in| (Ω)" logY tools exportName="meander-chen"
              vlines={res.modes_ghz.map((f, i) => ({ x: f, label: `mode ${i}` }))} />
          </>
        )}
      </div>
    </div>
  )
}
