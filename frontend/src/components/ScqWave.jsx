import { useState } from 'react'
import { api } from '../api/client.js'
import { useAnalysis, usePanelState } from '../hooks/useScqAnalysis.js'
import { chartSeries, download, mapCsv, toCsv } from '../utils/scqAnalysis.js'
import { circuitVariables, parseStates } from '../utils/scqSheet.js'
import { fmt, PALETTE } from '../utils/results.js'
import Heatmap from './Heatmap.jsx'
import LineChart from './LineChart.jsx'
import { CsvButton, ErrorBanner, Field, ResultSection, RunButton, Select } from './ScqControls.jsx'

const MODES = [
  { value: 'abs-sqr', label: '|ψ|²' },
  { value: 'real', label: 'Re ψ' },
  { value: 'imag', label: 'Im ψ' },
  { value: 'abs', label: '|ψ|' },
]
const POTENTIAL_COLOR = '#7a8594'

/** A number typed in a field, or null when the field is blank so the backend uses its default. */
function optionalNumber(text) {
  return text === '' ? null : Number(text)
}

/** The curves of a 1D result: the potential, then each state drawn at its energy level. */
function lineSeries(result) {
  const potential = result.potential ? [{ id: 'potential', label: 'potential', color: POTENTIAL_COLOR, x: result.x, y: result.potential }] : []
  const states = result.states.map((s, i) => ({
    id: `psi${s.index}`,
    label: `ψ${s.index} (E = ${fmt(s.energy, 6)} GHz)`,
    color: PALETTE[i % PALETTE.length],
    x: result.x,
    y: s.offset,
  }))
  return [...potential, ...states]
}

/** The CSV table of a 1D result: x, the potential when there is one, and every state. */
function lineCsv(result) {
  const hasPotential = !!result.potential
  const header = ['x', ...(hasPotential ? ['potential'] : []), ...result.states.map((s) => `psi_${s.index}`)]
  const rows = result.x.map((x, i) => [x, ...(hasPotential ? [result.potential[i]] : []), ...result.states.map((s) => s.y[i])])
  return toCsv(header, rows)
}

/**
 * The Wavefunctions tab of the scqubits analysis, for one subsystem.
 *
 * It draws 1D curves on the level diagram with the potential (transmon, tunable transmon, fluxonium and circuits),
 * the transmon's wavefunction in the charge basis, and 2D maps (flux qubit, 0-π qubit, and circuits with two
 * variables shown).
 *
 * @param {object} props
 * @param {object} props.doc the schematic document.
 * @param {string} props.target the subsystem the backend analyzes.
 * @param {object} [props.sub] the selected subsystem; wavefunctions need one.
 * @param {boolean} props.ready whether the sheet can be analyzed.
 * @param {(component: ?string) => void} props.onProblem receives the name of the component a problem is about, or null.
 * @param {(id: string) => void} props.onSelectPart selects the component an error names.
 */
export default function ScqWave({ doc, target, sub, ready, onProblem, onSelectPart }) {
  const [cfg, setCfg] = usePanelState('wave', { which: '0, 1, 2', mode: 'abs-sqr', basis: 'phi', min: '', max: '', points: '', v1: '', v2: '' })
  const vars = circuitVariables(sub)
  const varOptions = vars.map((v) => ({ value: String(v.index), label: `θ${v.index} (${v.kind})` }))
  const twoD = sub?.wave === 'phi2d' || (sub?.wave === 'circuit' && cfg.v2 !== '' && cfg.v1 !== '')
  const states = parseStates(cfg.which)
  const options = {
    which: twoD ? states.slice(0, 1) : states,
    mode: cfg.mode,
    basis: cfg.basis,
    grid: { min: optionalNumber(cfg.min), max: optionalNumber(cfg.max), points: optionalNumber(cfg.points) },
    variables: sub?.wave === 'circuit' ? [cfg.v1, cfg.v2].filter((v) => v !== '').map(Number) : null,
  }
  const [state, run, stale] = useAnalysis(doc, () => api.schematic.scq.wavefunction(doc, target, options), { onProblem })
  const res = state?.res
  const supported = !!sub?.wave
  const charge = cfg.basis === 'charge'
  const hasBasis = sub?.type === 'transmon' || sub?.type === 'tunable_transmon' || sub?.wave === 'circuit'
  // The plot keeps the basis it was computed in: the one the answer names, else the one asked for. Choosing another
  // basis since then marks the plot out of date.
  const [asked, setAsked] = useState(null)
  const plot = () => {
    setAsked(cfg.basis)
    run()
  }
  const plotted = res ? (res.basis ?? asked) : null
  const basisChanged = !!res && hasBasis && plotted !== cfg.basis

  function csv() {
    if (res.dim === 1) {
      download(`${doc.name}-${target}-wavefunctions.csv`, lineCsv(res))
    } else {
      download(`${doc.name}-${target}-wavefunction-${res.state}.csv`, mapCsv(res.x, res.y, res.z))
    }
  }

  const series = res?.dim === 1 ? lineSeries(res) : []
  const statesValid = states.length > 0 && !states.some((s) => !Number.isInteger(s) || s < 0)

  return (
    <div className="scq-tab">
      <section className="hb-setup">
        {!sub && <p className="muted">Wavefunctions belong to one subsystem: choose a qubit or a circuit in “Analyze”.</p>}
        {sub && !supported && (
          <p className="muted">
            scqubits has no wavefunction for {sub.cls}; its spectrum, matrix elements, sweeps and coherence are available. Wavefunctions exist for the transmon, tunable transmon, fluxonium,
            flux qubit, 0-π qubit and circuits.
          </p>
        )}
        {sub && supported && (
          <>
            <div className="hb-row">
              <Field label={twoD ? 'State' : 'States'} value={cfg.which} onChange={(v) => setCfg({ which: v })} aria="States to plot" title="Eigenstate numbers, 0 is the ground state" />
              <Select label="Amplitude" value={cfg.mode} onChange={(v) => setCfg({ mode: v })} options={MODES} aria="Amplitude shown" narrow />
              {hasBasis && (
                <Select
                  label="Basis"
                  value={cfg.basis}
                  onChange={(v) => setCfg({ basis: v })}
                  options={[
                    { value: 'phi', label: 'Phase φ' },
                    { value: 'charge', label: 'Charge n' },
                  ]}
                  aria="Basis"
                  narrow
                />
              )}
              {!charge && <Field label="Grid min" value={cfg.min} onChange={(v) => setCfg({ min: v })} aria="Grid minimum" title="Blank: the subsystem's default grid" />}
              {!charge && <Field label="Grid max" value={cfg.max} onChange={(v) => setCfg({ max: v })} aria="Grid maximum" />}
              {!charge && <Field label="Points" value={cfg.points} onChange={(v) => setCfg({ points: v })} aria="Grid points" />}
            </div>
            {sub.wave === 'circuit' && (
              <div className="hb-row">
                <Select
                  label="Variable 1"
                  value={cfg.v1}
                  onChange={(v) => setCfg({ v1: v })}
                  options={[{ value: '', label: 'first variable' }, ...varOptions]}
                  aria="First variable"
                />
                <Select
                  label="Variable 2 (map)"
                  value={cfg.v2}
                  onChange={(v) => setCfg({ v2: v })}
                  options={[{ value: '', label: 'none (curve)' }, ...varOptions]}
                  aria="Second variable"
                />
                <span className="muted scq-hint-inline">The other variables are summed over (the marginal distribution).</span>
              </div>
            )}
            <div className="hb-row">
              <RunButton onClick={plot} running={state?.status === 'running'} disabled={!ready || !statesValid}>
                Plot wavefunction{states.length > 1 && !twoD ? 's' : ''}
              </RunButton>
              {res && <CsvButton onClick={csv} />}
            </div>
          </>
        )}
      </section>
      <ErrorBanner state={state} onSelectPart={onSelectPart} />
      {res && (
        <ResultSection
          label="Wavefunctions"
          stale={stale || basisChanged}
          why={!stale && basisChanged ? 'The basis changed since this result.' : undefined}
          again="Plot again."
          testId="scq-wave-result"
        >
          {res.dim === 1 ? (
            <LineChart
              series={series.length ? series : chartSeries(res.x, [])}
              xLabel={res.xlabel}
              yLabel={plotted === 'charge' ? 'ψ(n)' : 'Energy (GHz); ψ drawn at its level'}
              xFormat={(v) => fmt(v, 4)}
            />
          ) : (
            <div className="scq-maps">
              <Heatmap x={res.x} y={res.y} z={res.z} xLabel={res.xlabel} yLabel={res.ylabel} zLabel={res.mode === 'abs-sqr' ? '|ψ|²' : 'ψ'} diverging={cfg.mode === 'real' || cfg.mode === 'imag'} title={`State ${res.state}, E = ${fmt(res.energy, 6)} GHz`} />
              {res.potential && <Heatmap x={res.potential.x} y={res.potential.y} z={res.potential.z} xLabel={res.xlabel} yLabel={res.ylabel} zLabel="V (GHz)" title="Potential energy" />}
            </div>
          )}
        </ResultSection>
      )}
    </div>
  )
}
