import { api } from '../api/client.js'
import { useAnalysis, usePanelState } from '../hooks/useScqAnalysis.js'
import { bareText, download, matrixRows, toCsv } from '../utils/scqAnalysis.js'
import { fmt } from '../utils/results.js'
import { CsvButton, DataTable, ErrorBanner, Field, ResultSection, RunButton, Select } from './ScqControls.jsx'
import { SquaddsLink } from './SquaddsDialog.jsx'
import SaveSimulationButton from './SaveSimulation.jsx'

const LABELINGS = [
  { value: 'DE', label: 'DE: by dressed energy' },
  { value: 'LX', label: 'LX: lexical order' },
  { value: 'BE', label: 'BE: by bare energy' },
]
const SHOWN_COMPONENTS = 3 // leading basis states listed for each eigenvector

/**
 * The Kerr coefficient of one pair as scqubits' ParameterSweep stores it.
 *
 * An oscillator holds a single value (or a list whose first entry is the one). A qubit holds a matrix of levels:
 * the cross-Kerr of a pair is entry [1][1], and the self-Kerr of one qubit is entry [1][2].
 */
function kerrValue(kerr) {
  if (kerr.osc) {
    const values = Array.isArray(kerr.values) ? kerr.values : [kerr.values]
    return values[0]
  }
  return kerr.values?.[1]?.[kerr.a === kerr.b ? 2 : 1]
}

/** The leading components of a state, as "92.1% label · 6.0% label", with `labelOf` naming each component. */
function componentsText(components, labelOf) {
  return components
    .slice(0, SHOWN_COMPONENTS)
    .map((c) => `${(c.prob * 100).toFixed(1)}% ${labelOf(c)}`)
    .join(' · ')
}

/** The level table columns of the coupled system: dressed energies labeled with their bare states. */
function systemColumns(names) {
  return [
    { key: 'index', label: '#' },
    { key: 'energy', label: 'Energy (GHz)', render: (l) => fmt(l.energy, 8) },
    { key: 'relative', label: 'E − E0 (GHz)', render: (l) => fmt(l.relative, 6) },
    { key: 'bare', label: 'Bare state', render: (l) => bareText(l.bare, names) },
    {
      key: 'comp',
      label: 'Composition',
      render: (l) => (l.components.length ? componentsText(l.components, (c) => bareText(c.bare, names)) : '—'),
    },
  ]
}

/** The level table columns of one subsystem, with the main basis states of each eigenvector. */
const SUBSYSTEM_COLUMNS = [
  { key: 'index', label: '#' },
  { key: 'energy', label: 'Energy (GHz)', render: (l) => fmt(l.energy, 8) },
  { key: 'relative', label: 'E − E0 (GHz)', render: (l) => fmt(l.relative, 6) },
  {
    key: 'comp',
    label: 'Main basis states',
    render: (l) => (l.components ? componentsText(l.components, (c) => c.label) : '—'),
  },
]

/** The Lamb, ac-Stark and Kerr coefficients of the coupled system, as scqubits' ParameterSweep defines them. */
function Dispersive({ d, names }) {
  if (!d) return null
  return (
    <div className="scq-block" data-testid="scq-dispersive">
      <h4>Lamb, ac-Stark and Kerr coefficients (GHz)</h4>
      <DataTable
        testId="scq-lamb"
        caption="Lamb shift of each subsystem's levels: the dressed level energy minus the bare one, relative to the ground state"
        columns={[{ key: 'sub', label: 'Subsystem' }, ...[1, 2, 3].map((k) => ({ key: `l${k}`, label: `level ${k}`, render: (r) => fmt(r.v[k], 5) }))]}
        rows={Object.entries(d.lamb).map(([sub, v]) => ({ key: sub, sub, v }))}
      />
      {d.ac_stark.length > 0 && (
        <DataTable
          testId="scq-acstark"
          caption="ac-Stark shift χ of the qubit's first excited level per photon number of the resonator"
          columns={[
            { key: 'pair', label: 'Qubit – resonator' },
            ...[1, 2, 3].map((k) => ({ key: `n${k}`, label: `${k} photon${k > 1 ? 's' : ''}`, render: (r) => fmt(r.by_photon[k], 5) })),
          ]}
          rows={d.ac_stark.map((a) => ({ key: `${a.qubit}-${a.oscillator}`, pair: `${a.qubit} – ${a.oscillator}`, by_photon: a.by_photon }))}
        />
      )}
      {d.kerr.length > 0 && (
        <DataTable
          testId="scq-kerr"
          caption="Self- and cross-Kerr coefficients (levels 1, 1 for a pair, 1, 2 within one qubit)"
          columns={[
            { key: 'pair', label: 'Pair' },
            { key: 'value', label: 'K' },
          ]}
          rows={d.kerr.map((k) => ({
            key: `${k.a}-${k.b}`,
            pair: k.a === k.b ? `${k.a} (self)` : `${k.a} – ${k.b}`,
            value: fmt(kerrValue(k), 5),
          }))}
        />
      )}
      <p className="muted">
        Subsystems: {names.join(', ')}. “—” where the system has too few levels to define the coefficient.
      </p>
    </div>
  )
}

/**
 * The Spectrum tab of the scqubits analysis.
 *
 * For one subsystem it gives the eigenvalues, the transition table, the anharmonicity and the leading components of
 * each eigenvector. For the whole system it gives the dressed energies labeled with their bare states (scqubits'
 * spectrum lookup), the composition of each dressed state, the energy by bare label, and the Lamb, ac-Stark and Kerr
 * coefficients.
 *
 * @param {object} props
 * @param {object} props.doc the schematic document.
 * @param {string} props.target what the backend diagonalizes: one subsystem or the whole sheet.
 * @param {object} [props.sub] the selected subsystem, or null for the whole system.
 * @param {boolean} props.ready whether the sheet can be analyzed.
 * @param {(component: ?string) => void} props.onProblem receives the name of the component a problem is about, or null.
 * @param {(id: string) => void} props.onSelectPart selects the component an error names.
 */
export default function ScqSpectrum({ doc, target, sub, ready, onProblem, onSelectPart }) {
  const [cfg, setCfg] = usePanelState('spectrum', { evals: '8', labeling: 'DE' })
  const [state, run, stale] = useAnalysis(doc, () => api.schematic.scq.spectrum(doc, target, { evals: Number(cfg.evals), labeling: cfg.labeling }), { onProblem })
  const res = state?.res
  const system = res?.kind === 'system'
  const names = res?.subsystems ?? []

  function csv() {
    if (system) {
      const header = ['index', 'energy_GHz', 'relative_GHz', ...names]
      const rows = res.levels.map((l) => [l.index, l.energy, l.relative, ...(l.bare ?? names.map(() => ''))])
      download(`${doc.name}-spectrum.csv`, toCsv(header, rows))
    } else {
      const rows = res.evals.map((energy, i) => [i, energy, res.relative[i]])
      download(`${doc.name}-${res.target}-spectrum.csv`, toCsv(['index', 'energy_GHz', 'relative_GHz'], rows))
    }
  }

  function csvTransitions() {
    const { header, rows } = matrixRows(res.transitions, (i) => `from ${i}`, (j) => `to ${j}`)
    download(`${doc.name}-${res.target}-transitions.csv`, toCsv(header, rows))
  }

  return (
    <div className="scq-tab">
      <section className="hb-setup">
        <div className="hb-row">
          <Field label="Levels" value={cfg.evals} onChange={(v) => setCfg({ evals: v })} aria="Number of levels" title="Eigenvalues to compute (at most 200)" />
          {sub === null && ready && (
            <Select label="Labeling" value={cfg.labeling} onChange={(v) => setCfg({ labeling: v })} options={LABELINGS} aria="Labeling scheme" title="How dressed states are matched to bare product states" />
          )}
          <RunButton onClick={run} running={state?.status === 'running'} disabled={!ready}>
            Compute spectrum
          </RunButton>
          {res && <CsvButton onClick={csv} />}
          <SaveSimulationButton kinds={['schematic.scq.spectrum']} />
        </div>
        <p className="muted">
          {sub ? `Eigenvalues of ${sub.id} alone.` : 'Eigenvalues of the coupled system, each dressed state labeled by the bare state it overlaps most.'} Energies in GHz (h = 1).
        </p>
      </section>
      <ErrorBanner state={state} onSelectPart={onSelectPart} />

      {res && (
        <ResultSection label="Spectrum" stale={stale} again="Compute again.">
          <div className="hb-summary">
            {!system && res.e01 !== null && (
              <span className="status-badge status-ok" data-testid="scq-e01">
                E01 = {fmt(res.e01, 6)} GHz
              </span>
            )}
            {!system && res.anharmonicity !== null && (
              <span className="status-badge" data-testid="scq-anharm">
                anharmonicity E12 − E01 = {fmt(res.anharmonicity, 5)} GHz
              </span>
            )}
            {!system && res.e01 > 0 && res.anharmonicity < 0 && (
              <SquaddsLink className="btn btn-small" data-testid="scq-squadds"
                targets={{ qubit_frequency_GHz: res.e01, anharmonicity_MHz: res.anharmonicity * 1000 }}
                title="Open the Design tab's From targets (SQuADDS) with this E01 and anharmonicity: the simulated TransmonCross geometries closest to them">
                Find a layout (SQuADDS)
              </SquaddsLink>
            )}
            {system && (
              <span className="status-badge" data-testid="scq-system-dim">
                {names.join(' ⊗ ')} · dimension {res.dim}
              </span>
            )}
            <span className="status-badge">
              {res.evals.length} levels · ground {fmt(res.evals[0], 6)} GHz
            </span>
          </div>

          <DataTable
            testId="scq-levels"
            columns={system ? systemColumns(names) : SUBSYSTEM_COLUMNS}
            rows={
              system
                ? res.levels.map((l) => ({ ...l, key: l.index }))
                : res.evals.map((e, i) => ({ key: i, index: i, energy: e, relative: res.relative[i], components: res.components[i] }))
            }
          />

          {!system && (
            <div className="scq-block">
              <div className="scq-block-head">
                <h4>Transition frequencies E<sub>j</sub> − E<sub>i</sub> (GHz)</h4>
                <CsvButton onClick={csvTransitions} />
              </div>
              <div className="sim-table-scroll">
                <table className="sim-table" data-testid="scq-transitions">
                  <thead>
                    <tr>
                      <th>from \ to</th>
                      {res.transitions.map((_, j) => (
                        <th key={j}>{j}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {res.transitions.map((row, i) => (
                      <tr key={i}>
                        <th>{i}</th>
                        {row.map((v, j) => (
                          <td key={j} className={j <= i ? 'scq-dim' : undefined}>
                            {j <= i ? '' : fmt(v, 6)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {system && res.by_bare.length > 0 && (
            <details className="scq-block">
              <summary>Energy by bare label ({res.by_bare.length} states, {res.labeling})</summary>
              <DataTable
                testId="scq-by-bare"
                columns={[
                  { key: 'bare', label: 'Bare state', render: (r) => bareText(r.bare, names) },
                  { key: 'dressed', label: 'Dressed #' },
                  { key: 'energy', label: 'Energy (GHz)', render: (r) => fmt(r.energy, 8) },
                ]}
                rows={res.by_bare.map((r) => ({ ...r, key: r.bare.join('-') }))}
              />
            </details>
          )}
          {system && <Dispersive d={res.dispersive} names={names} />}
        </ResultSection>
      )}
    </div>
  )
}
