import { api } from '../api/client.js'
import { useAnalysis } from '../hooks/useScqAnalysis.js'
import { ErrorBanner, ResultSection, RunButton } from './ScqControls.jsx'

const MATRIX_COLUMN_WIDTH = 8 // characters per entry of the printed transformation matrix

/** The test id of an expression block, made from its title: lower case, every run of non-letters one dash. */
function exprTestId(title) {
  return `scq-expr-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`
}

/** A comma-separated list of variable names, or a dash when there are none. */
function variableList(names) {
  return names.join(', ') || '—'
}

/** The transformation matrix as aligned plain text, one row per line. */
function matrixText(matrix) {
  return matrix.map((row) => row.map((v) => String(v).padStart(MATRIX_COLUMN_WIDTH)).join(' ')).join('\n')
}

/** One symbolic expression: its plain text, with the LaTeX form folded away below. */
function Expr({ title, e }) {
  if (!e) return null
  return (
    <div className="scq-block">
      <h4>{title}</h4>
      <pre className="scq-pre" data-testid={exprTestId(title)}>
        {e.text}
      </pre>
      {e.latex && (
        <details>
          <summary>LaTeX</summary>
          <pre className="scq-pre">{e.latex}</pre>
        </details>
      )}
    </div>
  )
}

/**
 * The symbolic description of a circuit: Hamiltonian, Lagrangian in node and in transformed variables, potential, the
 * variable transformation scqubits chose, external fluxes and loops, cutoffs and the hierarchy.
 */
function CircuitView({ h }) {
  const t = h.transformation
  return (
    <>
      <div className="hb-summary">
        <span className="status-badge">{h.grounded ? 'grounded' : 'floating (no ground)'}</span>
        <span className="status-badge">{h.harmonic ? 'purely harmonic' : 'nonlinear'}</span>
        <span className="status-badge">extended variables: {h.ext_basis}</span>
        <span className="status-badge">dimension {h.hilbert_dim}</span>
      </div>
      <Expr title="Hamiltonian" e={h.hamiltonian} />
      <Expr title="Lagrangian (node variables)" e={h.lagrangian} />
      <Expr title="Lagrangian (transformed variables)" e={h.lagrangian_new} />
      <Expr title="Potential" e={h.potential} />
      <div className="scq-block">
        <h4>Variable transformation ({t.basis_completion} basis completion)</h4>
        <p className="muted">Periodic variables {variableList(h.variables.periodic)}; extended {variableList(h.variables.extended)}; free {variableList(h.variables.free)}; frozen {variableList(h.variables.frozen)}.</p>
        <pre className="scq-pre" data-testid="scq-transformation">
          {t.new_in_node.join('\n')}
        </pre>
        <details>
          <summary>Node variables in terms of the new ones</summary>
          <pre className="scq-pre">{t.node_in_new.join('\n')}</pre>
        </details>
        <details>
          <summary>Transformation matrix</summary>
          <pre className="scq-pre">{matrixText(t.matrix)}</pre>
        </details>
      </div>
      <div className="scq-block">
        <h4>External fluxes, offset charges and cutoffs</h4>
        {h.external_fluxes.length === 0 ? <p className="muted">No external flux: the circuit has no loop.</p> : null}
        <ul className="sch-help">
          {h.external_fluxes.map((f) => (
            <li key={f.flux}>
              {f.flux} threads the loop {f.loop.join(' – ')} and is placed on {f.branch}
            </li>
          ))}
          {h.offset_charges.length > 0 && <li>Offset charges: {h.offset_charges.join(', ')}</li>}
          {h.free_charges.length > 0 && <li>Free charges: {h.free_charges.join(', ')}</li>}
          {Object.entries(h.cutoffs).map(([k, v]) => (
            <li key={k}>
              {k} = {v}
            </li>
          ))}
        </ul>
        {h.system_hierarchy && <p className="muted">Hierarchical diagonalization with system hierarchy {JSON.stringify(h.system_hierarchy)}.</p>}
        {h.subsystems?.map((s) => (
          <Expr key={s.index} title={`Subsystem ${s.index + 1} (variables ${JSON.stringify(s.variables)}, ${s.dim} levels)`} e={s.hamiltonian} />
        ))}
      </div>
      <details className="scq-block">
        <summary>Branch description handed to scqubits</summary>
        <pre className="scq-pre">{h.description}</pre>
      </details>
    </>
  )
}

/** The Hamiltonian of a library block (a transmon, a resonator and so on) with its parameters. */
function BlockView({ h }) {
  return (
    <div className="scq-block">
      <h4>
        {h.name}: {h.cls}
      </h4>
      <pre className="scq-pre" data-testid="scq-formula">
        {h.formula}
      </pre>
      <p className="muted">{h.description}</p>
      <p className="muted">{Object.entries(h.params).map(([k, v]) => `${k} = ${v ?? 'none'}`).join(' · ')}</p>
    </div>
  )
}

/**
 * The Hamiltonian tab of the scqubits analysis: the symbolic side of the sheet.
 *
 * A circuit shows its full symbolic description, a library block its formula, and a coupled system every subsystem
 * and the interaction terms.
 *
 * @param {object} props
 * @param {object} props.doc the schematic document.
 * @param {string} props.target what the backend describes: one subsystem or the whole sheet.
 * @param {object} [props.sub] the selected subsystem, or null for the whole system.
 * @param {boolean} props.ready whether the sheet can be analyzed.
 * @param {(component: ?string) => void} props.onProblem receives the name of the component a problem is about, or null.
 * @param {(id: string) => void} props.onSelectPart selects the component an error names.
 */
export default function ScqHamiltonian({ doc, target, sub, ready, onProblem, onSelectPart }) {
  const [state, run, stale] = useAnalysis(doc, () => api.schematic.scq.hamiltonian(doc, target), { onProblem })
  const res = state?.res

  return (
    <div className="scq-tab">
      <section className="hb-setup">
        <div className="hb-row">
          <RunButton onClick={run} running={state?.status === 'running'} disabled={!ready}>
            Show Hamiltonian
          </RunButton>
          <span className="muted">{sub ? `${sub.id} (${sub.cls})` : 'The whole system: every subsystem and the interaction terms.'}</span>
        </div>
      </section>
      <ErrorBanner state={state} onSelectPart={onSelectPart} />
      {res && (
        <ResultSection label="Hamiltonian" stale={stale} again="Show it again." testId="scq-hamiltonian">
          {res.kind === 'circuit' && <CircuitView h={res} />}
          {res.kind === 'block' && <BlockView h={res} />}
          {res.kind === 'system' && (
            <>
              <p className="muted">{res.formula}</p>
              {res.subsystems.map((s) => (s.kind === 'circuit' ? <CircuitView key={s.name} h={s} /> : <BlockView key={s.name} h={s} />))}
              <div className="scq-block">
                <h4>Interaction terms</h4>
                {res.interactions.length === 0 ? (
                  <p className="muted">No couplings: the subsystems are independent.</p>
                ) : (
                  <ul className="sch-help" data-testid="scq-interactions">
                    {res.interactions.map((i) => (
                      <li key={i.id}>
                        {i.id}: {i.between.join(' ↔ ')}, {i.text}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </ResultSection>
      )}
    </div>
  )
}
