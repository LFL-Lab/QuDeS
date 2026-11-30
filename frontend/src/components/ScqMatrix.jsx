import { useState } from 'react'
import { api } from '../api/client.js'
import { useAnalysis, usePanelState } from '../hooks/useScqAnalysis.js'
import { download, matrixRows, toCsv } from '../utils/scqAnalysis.js'
import { operatorChoices } from '../utils/scqSheet.js'
import { fmt } from '../utils/results.js'
import { CsvButton, ErrorBanner, Field, ResultSection, RunButton, Select } from './ScqControls.jsx'
import SaveSimulationButton from './SaveSimulation.jsx'

const PARTS = [
  { value: 'abs', label: '|⟨i|A|j⟩|' },
  { value: 're', label: 'Real part' },
  { value: 'im', label: 'Imaginary part' },
]
const MIN_PEAK = 1e-12 // keeps the shading scale finite when every element is zero
const MAX_SHADE_PERCENT = 45 // accent strength of the largest element

/** The part of the result the user chose to show: the real part, the imaginary part or the magnitude. */
function matrixPart(result, part) {
  if (part === 're') return result.matrix.re
  if (part === 'im') return result.matrix.im
  return result.abs
}

/** The largest magnitude in the matrix, used to scale the cell shading. Empty cells count as zero. */
function peakMagnitude(matrix) {
  const magnitudes = matrix.flat().map((v) => (v === null ? 0 : Math.abs(v)))
  return Math.max(...magnitudes, MIN_PEAK)
}

function cellBackground(value, peak) {
  const percent = Math.round(Math.min(1, Math.abs(value ?? 0) / peak) * MAX_SHADE_PERCENT)
  return `color-mix(in srgb, var(--color-accent) ${percent}%, transparent)`
}

/** The complex element ⟨i|A|j⟩ written out as `a ± b i`. */
function complexElementText(result, i, j) {
  const re = result.matrix.re[i][j]
  const im = result.matrix.im[i][j]
  const sign = im < 0 ? '−' : '+'
  return `⟨${i}|${result.operator}|${j}⟩ = ${fmt(re, 6)} ${sign} ${fmt(Math.abs(im), 6)} i`
}

/**
 * The Matrix elements tab of the scqubits analysis: ⟨i|A|j⟩ of an operator between eigenstates.
 *
 * With a subsystem selected, the operator acts between that subsystem's own eigenstates (scqubits'
 * `matrixelement_table`). Without one, any subsystem's operator is written in the dressed eigenbasis of the coupled
 * system (`op_in_dressed_eigenbasis`).
 *
 * @param {object} props
 * @param {object} props.doc the schematic document.
 * @param {object} props.info the backend's description of the sheet.
 * @param {string} props.target what the backend analyzes: one subsystem or the whole sheet.
 * @param {object} [props.sub] the selected subsystem, or null for the whole system.
 * @param {boolean} props.ready whether the sheet can be analyzed.
 * @param {(component: ?string) => void} props.onProblem receives the name of the component a problem is about, or null.
 * @param {(id: string) => void} props.onSelectPart selects the component an error names.
 */
export default function ScqMatrix({ doc, info, target, sub, ready, onProblem, onSelectPart }) {
  const [cfg, setCfg] = usePanelState('matrix', { evals: '6', operator: '', part: 'abs' })
  const choices = operatorChoices(info?.subsystems ?? [], sub)
  const operator = choices.some((c) => c.value === cfg.operator) ? cfg.operator : (choices[0]?.value ?? '')
  const [state, run, stale] = useAnalysis(doc, () => api.schematic.scq.matrix(doc, target, { operator, evals: Number(cfg.evals) }), { onProblem })
  const [shown, setShown] = useState(null)
  const result = state?.res
  // A hover remembered from an earlier result points at cells that may no longer exist.
  const hovered = shown && shown.res === result ? shown : null
  const matrix = result && matrixPart(result, cfg.part)
  const peak = matrix ? peakMagnitude(matrix) : 1

  function csv() {
    const { header, rows } = matrixRows(matrix, (i) => i, (j) => j)
    download(`${doc.name}-${result.target}-${result.operator.replace(':', '-')}.csv`, toCsv(header, rows))
  }

  return (
    <div className="scq-tab">
      <section className="hb-setup">
        <div className="hb-row">
          <Select label="Operator" value={operator} onChange={(v) => setCfg({ operator: v })} options={choices.length ? choices : [{ value: '', label: '—' }]} aria="Operator" />
          <Field label="Levels" value={cfg.evals} onChange={(v) => setCfg({ evals: v })} aria="Levels of the matrix" />
          <Select label="Show" value={cfg.part} onChange={(v) => setCfg({ part: v })} options={PARTS} aria="Part of the matrix element" narrow />
          <RunButton onClick={run} running={state?.status === 'running'} disabled={!ready || !operator}>
            Matrix elements
          </RunButton>
          {result && <CsvButton onClick={csv} />}
          <SaveSimulationButton kinds={['schematic.scq.matrix']} />
        </div>
        <p className="muted">
          {sub ? `Operator of ${sub.id} between its own eigenstates.` : 'The operator of one subsystem written in the dressed eigenbasis of the whole system.'}
        </p>
      </section>
      <ErrorBanner state={state} onSelectPart={onSelectPart} />
      {result && matrix && (
        <ResultSection label="Matrix elements" stale={stale} again="Run again.">
          <div className="sim-table-scroll">
            <table className="sim-table scq-matrix" data-testid="scq-matrix" onMouseLeave={() => setShown(null)}>
              <thead>
                <tr>
                  <th>
                    i \ j
                  </th>
                  {matrix[0].map((_, j) => (
                    <th key={j}>
                      {j}
                      <div className="muted scq-eval">{fmt(result.evals[j], 5)}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrix.map((row, i) => (
                  <tr key={i}>
                    <th>
                      {i}
                      <div className="muted scq-eval">{fmt(result.evals[i], 5)}</div>
                    </th>
                    {row.map((v, j) => (
                      <td key={j} style={{ background: cellBackground(v, peak) }} onMouseEnter={() => setShown({ i, j, res: result })}>
                        {fmt(v, 4)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted" aria-live="polite">
            {hovered
              ? complexElementText(result, hovered.i, hovered.j)
              : 'Row and column headers show the eigenvalue (GHz) of each state. Hover a cell for the complex value.'}
          </p>
        </ResultSection>
      )}
    </div>
  )
}
