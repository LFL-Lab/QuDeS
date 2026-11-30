import { useMemo, useState } from 'react'
import { api } from '../api/client.js'
import { Notices, Palette, Properties, SheetAndAnalysis, SheetBar } from '../components/SchematicChrome.jsx'
import ScqCouplingEditor from '../components/ScqCouplingEditor.jsx'
import ScqPanel from '../components/ScqPanel.jsx'
import { useSplit } from '../hooks/useSplit.js'
import useSchematicSheet from '../hooks/useSchematicSheet.js'
import useScqInfo from '../hooks/useScqInfo.js'
import { DIAG_OPTIONS, emptyDoc, normalizeDoc } from '../utils/scqDoc.js'
import { couplingParams } from '../utils/scqSheet.js'
import { energyReadouts } from '../utils/scqUnits.js'
import useNarrow from '../hooks/useNarrow.js'
import { NARROW_BELOW_PX } from './schematicNarrow.js'

const SCQ = api.schematic.scq

/**
 * The scqubits schematic editor.
 *
 * It draws circuits from capacitors, inductors and Josephson junctions, which scqubits' Circuit quantizes with its
 * own choice of variables. It also places predefined qubits and resonators (transmon, fluxonium, flux qubit, 0-π,
 * ...) and joins subsystems with couplings, which become HilbertSpace interaction terms. The analyses cover spectra,
 * matrix elements, wavefunctions, sweeps, coherence and the symbolic Hamiltonian (services/schematic/scq/).
 *
 * @param {object} props
 * @param {boolean} [props.active=true] Whether this engine's tab is the one shown.
 * @param {object|null} [props.handoff=null] A document handed over to open here: `{ engine, doc | path, n }`.
 * @returns {JSX.Element}
 */
export default function SchematicScq({ active = true, handoff = null }) {
  const [fitRef, narrow] = useNarrow(NARROW_BELOW_PX)
  const sheet = useSchematicSheet({ engine: 'scq', api: SCQ, emptyDoc, normalizeDoc, active, incoming: handoff })
  const { doc, set, commit, defs, setSelection, selectedComp } = sheet
  const [split, setSplit] = useSplit('qudes.schematic.split.scq')
  // The part the sheet or the last analysis complained about, highlighted on the sheet.
  const [problem, setProblem] = useState(null)
  const info = useScqInfo(doc, setProblem)

  // A selected coupling shows operator pickers instead of its two text fields, and its expression fields only in
  // expression mode, so Properties gets a coupling definition cut to the coupling's mode.
  const propSheet = useMemo(() => {
    if (selectedComp?.type !== 'coupling' || !defs.coupling) return sheet
    const params = couplingParams(defs.coupling.params, selectedComp.params.mode)
    return { ...sheet, defs: { ...defs, coupling: { ...defs.coupling, params } } }
  }, [sheet, defs, selectedComp])
  const derived = selectedComp ? energyReadouts(defs[selectedComp.type], selectedComp) : []

  return (
    <div className="sch-engine" data-testid="engine-scq">
      <SheetBar sheet={sheet} noun="scq">
        <label className="sch-name" title="How scqubits diagonalizes: its own choice, or SciPy's dense or sparse routines">
          <span className="muted">Diagonalization</span>
          <select
            className="sim-input"
            value={doc.settings.diag}
            onChange={(e) => {
              set({ ...doc, settings: { ...doc.settings, diag: e.target.value } })
              commit()
            }}
            aria-label="Diagonalization routine"
          >
            {DIAG_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </SheetBar>
      <Notices sheet={sheet} />

      <div ref={fitRef} className={'sch-main' + (narrow ? ' is-narrow' : '')}>
        <aside className="sch-left" aria-label="Components">
          <Palette sheet={sheet} />
        </aside>

        <SheetAndAnalysis sheet={sheet} active={active} split={split} onSplit={setSplit} errorComponent={problem} className="sch-center hb-mode">
          <ScqPanel
            doc={doc}
            info={info}
            catalog={sheet.catalog}
            onProblem={setProblem}
            onSelectPart={(id) => setSelection({ components: [id], wires: [] })}
          />
        </SheetAndAnalysis>

        <aside className="sch-right" aria-label="Properties">
          <Properties
            sheet={propSheet}
            derived={derived}
            help={
              <section>
                <h2>scqubits schematic</h2>
                <p className="muted">
                  Energies are in GHz (h = 1). A circuit part also takes a physical value with a unit: <code>10fF</code>, <code>2nH</code>, <code>30nA</code>, converted by scqubits to EC = e²/2C, EL = Φ0²/4π²L and EJ = Φ0 Ic/2π.
                </p>
                <ul className="sch-help">
                  <li>Capacitors, inductors and junctions between a Ground and nodes are one circuit, quantized by scqubits. Two circuits that only share the ground are separate subsystems.</li>
                  <li>A Transmon, Fluxonium and the other blocks are subsystems by themselves; their single terminal is only for a Coupling.</li>
                  <li>A Coupling joins two subsystems: wire its terminals to two links (or to a node or part of a circuit) and choose an operator on each side, or write an expression.</li>
                  <li>Circuit settings (optional): choose any part of a circuit to set its truncated dimension, basis, cutoffs, flux allocation and hierarchical diagonalization.</li>
                  <li>Click a part in the palette, then the sheet, to place it. R turns it, F mirrors it. Ctrl+C and Ctrl+V copy and paste a selection.</li>
                  <li>Drag from a terminal onto another terminal to wire them, or click one then the other. Let go on blank sheet or on a wire to end in a junction dot.</li>
                  <li>The analyses below the sheet run when you press their button; they are marked stale when the sheet changes.</li>
                </ul>
              </section>
            }
          />
          {selectedComp?.type === 'coupling' && <ScqCouplingEditor comp={selectedComp} info={info.res} doc={doc} set={set} commit={commit} />}
        </aside>
      </div>
    </div>
  )
}
