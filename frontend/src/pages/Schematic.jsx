import { useState } from 'react'
import { loadEngine, persistEngine } from '../state/schematicState.js'
import SchematicJc from './SchematicJc.jsx'
import SchematicScq from './SchematicScq.jsx'
import SchematicSkrf from './SchematicSkrf.jsx'
import './Design.css'
import '../components/SimSettings.css'
import './Schematic.css'

// The Schematic tab holds three separate engines. Each is a complete schematic editor with its own element library,
// document, undo history, saved files and analysis:
//
//   scikit-rf          circuit-level S-parameters of scikit-rf's elements (lumped parts, line media, couplers,
//                      Touchstone blocks, junctions as linear Lj || Cj), solved when you press Analyze (or as you edit)
//   JosephsonCircuits  harmonic balance of JosephsonCircuits.jl's elements (R, C, L, K, nonlinear Lj, SQUIDs):
//                      gain, idler, quantum efficiency, pump drive
//   scqubits           quantization of circuits (Circuit) and of predefined qubits and resonators (transmon,
//                      fluxonium, 0-π, ...) joined by couplings: spectra, wavefunctions, sweeps, coherence and the
//                      symbolic Hamiltonian
//
// The engines share only the sheet code. A circuit drawn in one is never read by another, with one exception: an
// engine can hand a document it made to another engine (scikit-rf's qubit model goes to scqubits), which opens it as
// a new, unsaved document. This is the fast, circuit-level model; the Design tab lays it out and Simulate does the
// full-wave solve.

const ENGINES = [
  { id: 'skrf', label: 'scikit-rf', hint: 'Circuit S-parameters', Editor: SchematicSkrf },
  { id: 'jc', label: 'JosephsonCircuits', hint: 'Harmonic balance', Editor: SchematicJc },
  { id: 'scq', label: 'scqubits', hint: 'Qubits, circuits and their spectra', Editor: SchematicScq },
]

/** The one-line description shown beside the engine tabs. */
function engineNote(engine) {
  if (engine === 'skrf') return 'scikit-rf: S-parameters of linear circuit elements, solved when you press Analyze (or as you edit, if you tick Solve as I edit).'
  if (engine === 'jc') return 'JosephsonCircuits: nonlinear Josephson circuits by harmonic balance.'
  return 'scqubits: energy levels, wavefunctions and coherence of qubits and circuits, alone or coupled.'
}

/**
 * The Schematic tab: one editor per engine, behind a row of engine tabs.
 *
 * @returns {JSX.Element}
 */
export default function Schematic() {
  const [engine, setEngine] = useState(loadEngine)
  // An engine's editor is mounted when first shown and then kept, so switching leaves its circuit and undo history.
  const [opened, setOpened] = useState(() => new Set([engine]))
  // A document made by another engine, to open there: { engine, doc, n }. n counts hand-offs so the same document
  // can be handed over twice.
  const [handoff, setHandoff] = useState(null)

  function choose(id) {
    setEngine(id)
    setOpened((shown) => (shown.has(id) ? shown : new Set([...shown, id])))
    persistEngine(id)
  }

  function handOff(id, doc) {
    setHandoff((previous) => ({ engine: id, doc, n: (previous?.n ?? 0) + 1 }))
    choose(id)
  }

  return (
    <div className="sch-page">
      <div className="sch-bar sch-engine-bar">
        <h1>Schematic</h1>
        <div className="sch-tabs sch-engines" role="tablist" aria-label="Schematic engine">
          {ENGINES.map((e) => (
            <button
              key={e.id}
              type="button"
              role="tab"
              aria-selected={engine === e.id}
              className={'sch-tab' + (engine === e.id ? ' active' : '')}
              onClick={() => choose(e.id)}
              title={e.hint}
            >
              {e.label}
            </button>
          ))}
        </div>
        <span className="muted sch-engine-note">{engineNote(engine)}</span>
      </div>
      {ENGINES.map(
        ({ id, Editor }) =>
          opened.has(id) && (
            <div key={id} className="sch-engine-slot" hidden={engine !== id}>
              <Editor active={engine === id} onHandoff={handOff} handoff={handoff?.engine === id ? handoff : null} />
            </div>
          ),
      )}
    </div>
  )
}
