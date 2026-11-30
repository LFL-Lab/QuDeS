import { useMemo, useState } from 'react'
import LineChart from '../LineChart.jsx'
import { isReflection, PALETTE, SPARAM_KINDS, sparamValue } from '../../utils/results.js'

/** The y-axis label of a plot kind: its own axis text, else its label with the unit. */
function axisLabel(kindInfo) {
  if (kindInfo.axis) return kindInfo.axis
  if (kindInfo.unit) return `${kindInfo.label} (${kindInfo.unit})`
  return kindInfo.label
}

/**
 * S-parameters of the setup's sweeps, drawn from the exported real and imaginary parts.
 *
 * By default the reflection traces are shown, or the first four traces when there is no reflection trace.
 *
 * @param {object} props
 * @param {object} props.data The setup's results, with `sparams`: sweeps of `{ name, freq_ghz, traces }`.
 * @returns {JSX.Element} The tab content.
 */
export default function SParamsTab({ data }) {
  const sweeps = data.sparams || []
  const [sweepIdx, setSweepIdx] = useState(0)
  const [kind, setKind] = useState('db')
  const [filter, setFilter] = useState('')
  const [logX, setLogX] = useState(false)
  const sweep = sweeps[Math.min(sweepIdx, sweeps.length - 1)]
  const names = useMemo(() => (sweep ? sweep.traces.map((t) => t.name) : []), [sweep])
  const [picked, setPicked] = useState(null) // null means the default selection
  const selected = useMemo(() => {
    if (picked) return new Set(picked)
    const refl = names.filter(isReflection)
    return new Set(refl.length ? refl : names.slice(0, 4))
  }, [picked, names])

  if (!sweep) {
    return (
      <p className="muted">
        No S-parameters were exported for this setup (they exist for HFSS driven solutions with ports).
      </p>
    )
  }

  const colorOf = (name) => PALETTE[names.indexOf(name) % PALETTE.length]
  const series = sweep.traces
    .filter((t) => selected.has(t.name))
    .map((t) => ({
      id: t.name,
      label: t.name,
      color: colorOf(t.name),
      x: sweep.freq_ghz,
      y: t.re.map((re, i) => sparamValue(re, t.im[i], kind)),
    }))
  const kindInfo = SPARAM_KINDS.find((k) => k.value === kind)
  const shown = names.filter((n) => n.toLowerCase().includes(filter.trim().toLowerCase()))
  const set = (list) => setPicked([...list])
  const toggleTrace = (name, checked) => {
    const next = new Set(selected)
    if (checked) next.add(name)
    else next.delete(name)
    set(next)
  }

  return (
    <div className="results-split">
      <aside className="results-side">
        <label className="results-field">
          Solution
          <select className="sim-input" value={sweepIdx} onChange={(e) => { setSweepIdx(Number(e.target.value)); setPicked(null) }} data-tour="sparams-solution">
            {sweeps.map((s, i) => (
              <option key={s.name} value={i}>
                {s.name} ({s.freq_ghz.length} pt{s.freq_ghz.length === 1 ? '' : 's'})
              </option>
            ))}
          </select>
        </label>
        <label className="results-field">
          Plot
          <select className="sim-input" value={kind} onChange={(e) => setKind(e.target.value)} data-tour="sparams-plot-kind">
            {SPARAM_KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <label className="results-check" data-tour="sparams-log-x">
          <input type="checkbox" checked={logX} onChange={(e) => setLogX(e.target.checked)} /> Log frequency axis
        </label>
        <div className="results-quick">
          <button type="button" className="btn btn-small" onClick={() => set(names.filter(isReflection))} data-tour="sparams-pick-reflection">
            Reflection
          </button>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => set(names.filter((n) => !isReflection(n)))}
            data-tour="sparams-pick-transmission"
          >
            Transmission
          </button>
          <button type="button" className="btn btn-small" onClick={() => set(names)} data-tour="sparams-pick-all">
            All
          </button>
          <button type="button" className="btn btn-small" onClick={() => set([])} data-tour="sparams-pick-none">
            None
          </button>
        </div>
        <input
          className="sim-input"
          placeholder="Filter traces…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter traces"
        />
        <ul className="results-list" aria-label="S-parameter traces">
          {shown.map((n) => (
            <li key={n}>
              <label>
                <input
                  type="checkbox"
                  checked={selected.has(n)}
                  onChange={(e) => toggleTrace(n, e.target.checked)}
                />
                <span className="results-swatch" style={{ background: colorOf(n) }} />
                {n}
              </label>
            </li>
          ))}
        </ul>
      </aside>
      <div className="results-main">
        <LineChart
          series={series}
          xLabel="Frequency (GHz)"
          yLabel={axisLabel(kindInfo)}
          logX={logX}
        />
      </div>
    </div>
  )
}
