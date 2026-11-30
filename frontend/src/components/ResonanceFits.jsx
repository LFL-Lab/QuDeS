import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { api } from '../api/client.js'
import LineChart from './LineChart.jsx'
import { fmt } from '../utils/results.js'

// The fit methods of services/schematic/skrf/resfit.py.
//
// Circle fit follows Probst et al., Rev. Sci. Instrum. 86, 024706 (2015): cable delay, algebraic circle fit, phase fit,
// off-resonant point and diameter correction, on the complex trace. Magnitude only fits the same model's |S|^2 with no
// phase, so a scalar measurement still gives fr, Ql, |Qc|, phi and Qi. Conformal map follows Chen, ..., Gao,
// J. Appl. Phys. 137, 044401 (2025): each sample is mapped to 1/Qi + 2i (f - fr)/fr with no regression, taking the
// environment, phi and |Qc| from a circle fit.
export const FIT_METHODS = [
  { value: 'circle', label: 'Circle fit (Probst 2015)' },
  { value: 'magnitude', label: 'Magnitude only (no phase)' },
  { value: 'conformal', label: 'Conformal map (Chen, Gao 2025)' },
]

/**
 * The key a resonance's fit is stored under: its dip frequency (GHz), else its fastest-change frequency, to 9 decimals.
 *
 * @param {{dip_ghz?: number, f_ghz: number}} r A resonance from the result.
 * @returns {string}
 */
export const lineKey = (r) => (r.dip_ghz ?? r.f_ghz).toFixed(9)

// A number to `digits` digits, or ∞ when it is missing or not finite (Qi of a lossless resonator).
function num(value, digits = 5) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '∞'
  return fmt(value, digits)
}

// A number with its error, "v ± e", when both are finite.
function withErr(value, error, digits = 5) {
  if (error && Number.isFinite(error) && value !== null && Number.isFinite(value)) {
    return `${num(value, digits)} ± ${fmt(error, 2)}`
  }
  return num(value, digits)
}

// A fit's linewidth fr / Ql in kHz, with its error carried over from Ql's relative error.
function kappaFitText(fit) {
  const kappaKhz = fit.fr / fit.ql / 1e3
  const errorKhz = fit.errors?.ql ? kappaKhz * (fit.errors.ql / fit.ql) : null
  return withErr(kappaKhz, errorKhz)
}

// Qi's error: the fit's own, else propagated from the error of 1/Qi (conformal map).
function qiError(fit) {
  if (fit.errors?.qi !== null && fit.errors?.qi !== undefined) return fit.errors.qi
  if (fit.inv_qi_err && fit.qi) return fit.qi * fit.qi * fit.inv_qi_err
  return null
}

// The samples of trace i-j within half-width `halfGhz` of `centerGhz`.
function windowOf(res, i, j, centerGhz, halfGhz) {
  const out = { f_ghz: [], s_re: [], s_im: [] }
  res.freq_ghz.forEach((f, k) => {
    if (Math.abs(f - centerGhz) <= halfGhz) {
      out.f_ghz.push(f)
      out.s_re.push(res.s_re[i][j][k])
      out.s_im.push(res.s_im[i][j][k])
    }
  })
  return out
}

/**
 * The resonances of a scikit-rf result and fits of them.
 *
 * Each resonance is where S changes fastest, plus the bottom of its dip. A fit uses the samples of the chosen trace
 * within `settings.half` linewidths of the line. The page keeps `fits` and draws each one over its plot. Clicking a
 * row picks its line, for which the page offers a refinement window. The selected fit is drawn by FitView.
 *
 * @param {object} props
 * @param {object} props.res The scikit-rf result: ports, freq_ghz, s_re, s_im and resonances.
 * @param {Object<string, object>} props.fits The fits so far, keyed by lineKey.
 * @param {(fits: object) => void} props.setFits Replaces the fits.
 * @param {{method: string, trace?: string, half: string|number}} props.settings The fit method, trace ("i-j") and
 *   window half-width (linewidths).
 * @param {(settings: object) => void} props.setSettings Replaces the settings.
 * @param {(ghz: number) => void} props.onPick Picks a line by its frequency (GHz).
 * @param {(ghz: number) => string} props.hoverGhz Formats a frequency (GHz) for display.
 */
export default function ResonanceFits({ res, fits, setFits, settings, setSettings, onPick, hoverGhz }) {
  // The key of the line being fitted, or 'all' while all are.
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  // The key of the fit drawn below the table.
  const [shown, setShown] = useState(null)
  const n = res.ports.length
  const traces = []
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) traces.push([i, j])
  }
  const defaultTrace = n > 1 ? '1-0' : '0-0'
  const [ti, tj] = (settings.trace ?? defaultTrace).split('-').map(Number)
  const kind = ti === tj ? 'reflection' : 'notch'
  const lines = [...res.resonances].sort((a, b) => a.f_ghz - b.f_ghz)
  const set = (patch) => setSettings({ ...settings, ...patch })

  async function fitLine(r) {
    const center = r.dip_ghz ?? r.f_ghz
    const half = ((Number(settings.half) || 10) * r.kappa_mhz) / 1000
    const w = windowOf(res, ti, tj, center, half)
    const out = await api.schematic.skrf.fit({ ...w, method: settings.method, kind, center_ghz: null, width_ghz: null })
    return { ...out, trace: `${ti}-${tj}`, window: w, key: lineKey(r) }
  }

  async function run(which) {
    setError(null)
    setBusy(which === 'all' ? 'all' : lineKey(which))
    const todo = which === 'all' ? lines.filter((r) => r.resolved) : [which]
    const next = { ...fits }
    try {
      for (const r of todo) {
        const out = await fitLine(r)
        if (!out.ok) {
          setError(`${hoverGhz(r.dip_ghz ?? r.f_ghz)} GHz: ${out.error}`)
          continue
        }
        next[lineKey(r)] = out
      }
      setFits(next)
      if (which !== 'all') setShown(lineKey(which))
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(null)
    }
  }

  const view = shown && fits[shown]
  return (
    <details className="sch-resonances" open>
      <summary>Resonances ({lines.length})</summary>
      <div className="sch-fit-bar">
        <label>
          <span className="muted">Fit</span>
          <select className="sim-input" value={settings.method} onChange={(e) => set({ method: e.target.value })} aria-label="Fit method">
            {FIT_METHODS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="muted">of</span>
          <select className="sim-input" value={`${ti}-${tj}`} onChange={(e) => set({ trace: e.target.value })} aria-label="Fit trace">
            {traces.map(([i, j]) => (
              <option key={`${i}-${j}`} value={`${i}-${j}`}>
                S{i + 1}{j + 1} ({i === j ? 'reflection' : 'notch'})
              </option>
            ))}
          </select>
        </label>
        <label title="The samples within this many linewidths either side of the line are fitted">
          <span className="muted">±</span>
          <input className="sim-input sch-narrow" value={settings.half} onChange={(e) => set({ half: e.target.value })} aria-label="Fit window (linewidths either side)" />
          <span className="muted">κ</span>
        </label>
        <button type="button" className="btn btn-small btn-primary" onClick={() => run('all')} disabled={busy !== null || !lines.some((r) => r.resolved)}>
          {busy === 'all' ? <Loader2 size={13} className="spin" /> : null} Fit all
        </button>
        {Object.keys(fits).length > 0 && (
          <button type="button" className="btn btn-small" onClick={() => { setFits({}); setShown(null) }}>
            Clear fits
          </button>
        )}
      </div>
      {error && <p className="sch-fit-error" role="alert">{error}</p>}
      <div className="sch-fit-table">
      <table>
        <thead>
          <tr>
            <th title="The bottom of the dip in |S21| (|S11| for one port) when it was sampled round it, else where S changes fastest">f₀ (GHz)</th>
            <th title="The linewidth (full width at half maximum) in kHz, from where S changes fastest: κ/2π with κ in rad/s">κ/2π (kHz)</th>
            <th>Dip (dB)</th>
            <th title="The spacing of the samples at the bottom of the dip">at (Hz)</th>
            <th title="The fitted resonance frequency">fᵣ fit (GHz)</th>
            <th title="The fitted linewidth fᵣ / Q_l, in kHz: κ/2π with κ in rad/s (its error from Q_l's)">κ/2π fit (kHz)</th>
            <th>Q_l</th>
            <th title="|Qc|: the coupling quality factor (its size; phi its phase)">|Q_c|</th>
            <th title="The impedance mismatch (diameter correction), rad">φ</th>
            <th title="1/Qi = 1/Ql - cos(φ)/|Qc|; ∞ for a resonator with no loss">Q_i</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.map((r) => {
            const k = lineKey(r)
            const ft = fits[k]
            return (
              <tr key={k} className={shown === k ? 'shown' : undefined} onClick={() => onPick(r.dip_ghz ?? r.f_ghz)} title="Pick it: add a refinement window around it">
                <td>{hoverGhz(r.dip_ghz ?? r.f_ghz)}</td>
                <td>{r.resolved ? fmt(r.kappa_mhz * 1000, 5) : `< ${fmt(r.kappa_mhz * 1000, 3)} (not resolved)`}</td>
                <td>{Number.isFinite(r.dip_db) ? fmt(r.dip_db, 4) : '-'}</td>
                <td>{Number.isFinite(r.dip_spacing_hz) ? fmt(r.dip_spacing_hz, 3) : '-'}</td>
                <td>{ft ? hoverGhz(ft.fr / 1e9) : ''}</td>
                <td>{ft && ft.ql ? kappaFitText(ft) : ''}</td>
                <td>{ft ? withErr(ft.ql, ft.errors?.ql) : ''}</td>
                <td>{ft ? withErr(ft.qc, ft.errors?.qc) : ''}</td>
                <td>{ft ? fmt(ft.phi, 3) : ''}</td>
                <td>
                  {ft ? withErr(ft.qi, qiError(ft)) : ''}
                  {ft?.ambiguous && (
                    <span className="sch-fit-note" title="A reflection's magnitude cannot tell over- from under-coupled: both fit">
                      {' '}or {num(ft.alternative.qi)} ({ft.alternative.overcoupled ? 'over' : 'under'}-coupled)
                    </span>
                  )}
                </td>
                <td>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={busy !== null || !r.resolved}
                    title={r.resolved ? 'Fit this line' : 'Not resolved: refine round it first'}
                    onClick={(e) => {
                      e.stopPropagation()
                      run(r)
                    }}
                  >
                    {busy === k ? <Loader2 size={13} className="spin" /> : 'Fit'}
                  </button>
                  {ft && (
                    <button
                      type="button"
                      className="btn btn-small"
                      aria-pressed={shown === k}
                      title="Show this fit in the complex plane"
                      onClick={(e) => {
                        e.stopPropagation()
                        setShown(shown === k ? null : k)
                      }}
                    >
                      View
                    </button>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      </div>
      {view && <FitView fit={view} hoverGhz={hoverGhz} />}
    </details>
  )
}

const dB = (m) => m.map((v) => 20 * Math.log10(Math.max(v, 1e-12)))

// The phase in degrees, unwrapped along the window, because the cable delay winds it through many turns.
function phaseDeg(re, im) {
  let prev = null
  let turns = 0
  return re.map((x, k) => {
    const p = (Math.atan2(im[k], x) * 180) / Math.PI
    if (prev !== null) {
      if (p - prev > 180) turns -= 1
      else if (p - prev < -180) turns += 1
    }
    prev = p
    return p + 360 * turns
  })
}

// Moves phase `p` by whole turns onto `ref`. The fit's and the data's phases are each unwrapped on their own.
function alignTurns(p, ref) {
  if (!p.length || !ref.length) return p
  const shift = 360 * Math.round((ref[0] - p[0]) / 360)
  return p.map((v) => v + shift)
}

// What a fit's view can show (one at a time): the complex plane (the circle), |S| (dB) and the phase against frequency,
// and for the conformal map each sample's own 1/Qi against frequency.
const FIT_PLOTS = [
  { value: 'complex', label: 'Complex plane (Re / Im)' },
  { value: 'db', label: 'Magnitude (dB)' },
  { value: 'phase', label: 'Phase (deg)' },
  { value: 'w2', label: 'Re w₂ = 1/Qᵢ (conformal map)' },
]

// Whether a fit made with `method` can draw `plot`: a magnitude fit has no phase for the complex plane, and only the
// conformal map has per-sample 1/Qi.
function canShow(plot, method) {
  if (plot === 'complex') return method !== 'magnitude'
  if (plot === 'w2') return method === 'conformal'
  return true
}

// One fit: its numbers, and the data with the fit over it, in the chosen quantity.
function FitView({ fit, hoverGhz }) {
  const [plot, setPlot] = useState('complex')
  const w = fit.window
  const name = `fit_${hoverGhz(fit.fr / 1e9)}GHz`
  const plots = FIT_PLOTS.filter((p) => canShow(p.value, fit.method))
  const shown = plots.some((p) => p.value === plot) ? plot : plots[0].value
  const fitSeries = (x, y) => (y ? [{ id: 'fit', label: `${fit.method} fit`, color: '#e0508a', x, y, dash: true }] : [])
  const vsFreq = { xLabel: 'Frequency (GHz)', xFormat: (v) => fmt(v, 7), hoverXFormat: hoverGhz }
  let chart
  if (shown === 'complex') {
    chart = {
      series: [{ id: 'data', label: 'data', color: '#3f8fe0', x: w.s_re, y: w.s_im }, ...fitSeries(fit.fit_re, fit.fit_im)],
      xLabel: 'Re S',
      yLabel: 'Im S',
      equalAspect: true,
      xFormat: (v) => fmt(v, 3),
    }
  } else if (shown === 'db') {
    const fitMag = fit.fit_re ? fit.fit_re.map((re, k) => Math.hypot(re, fit.fit_im[k])) : fit.fit_mag
    chart = {
      series: [
        { id: 'data', label: '|S| (dB)', color: '#3f8fe0', x: w.f_ghz, y: dB(w.s_re.map((re, k) => Math.hypot(re, w.s_im[k]))) },
        ...fitSeries(w.f_ghz, fitMag && dB(fitMag)),
      ],
      yLabel: '|S| (dB)',
      ...vsFreq,
    }
  } else if (shown === 'phase') {
    const data = phaseDeg(w.s_re, w.s_im)
    chart = {
      series: [
        { id: 'data', label: 'phase (deg)', color: '#3f8fe0', x: w.f_ghz, y: data },
        ...fitSeries(w.f_ghz, fit.fit_re && alignTurns(phaseDeg(fit.fit_re, fit.fit_im), data)),
      ],
      yLabel: 'Phase (deg, unwrapped)',
      ...vsFreq,
    }
  } else {
    chart = {
      series: [{ id: 'w2', label: 'Re w₂ (each sample: 1/Qi)', color: '#3fb26f', x: w.f_ghz.filter((_, k) => fit.used[k]), y: fit.w2_re.filter((_, k) => fit.used[k]) }],
      yLabel: 'Re w₂ = 1/Qᵢ',
      ...vsFreq,
    }
  }
  return (
    <div className="sch-fit-view">
      <p className="muted">
        {fit.method === 'circle' && `Circle fit: cable delay ${fmt((fit.tau ?? 0) * 1e9, 4)} ns, environment |a| ${fmt(fit.a, 4)}; `}
        {fit.method === 'magnitude' && `Magnitude fit: background |a| ${fmt(fit.a, 4)}, slope ${fmt(fit.background_slope ?? 0, 3)}; `}
        {fit.method === 'conformal' &&
          `Conformal map: 1/Qi from ${fit.points} samples within a linewidth (spread ${fmt(fit.inv_qi_std ?? 0, 3)}), with the circle fit's environment, φ and |Qc|; `}
        κ/2π = fᵣ/Q_l = {fit.ql ? fmt(fit.fr / fit.ql / 1e3, 5) : '-'} kHz.
      </p>
      <div className="sch-trace-bar">
        <label>
          <span className="muted">Show</span>
          <select className="sim-input" value={shown} onChange={(e) => setPlot(e.target.value)} aria-label="Fit plot">
            {plots.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <LineChart {...chart} tools toolsSide="right" width={560} height={330} className="sch-fit-chart" exportName={`${name}_${shown}`} />
    </div>
  )
}
