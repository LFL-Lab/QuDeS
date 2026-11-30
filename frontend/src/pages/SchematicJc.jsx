import { useState } from 'react'
import { api } from '../api/client.js'
import HarmonicBalancePanel from '../components/HarmonicBalancePanel.jsx'
import { Notices, Palette, Properties, SheetAndAnalysis, SheetBar } from '../components/SchematicChrome.jsx'
import { useSplit } from '../hooks/useSplit.js'
import useSchematicSheet from '../hooks/useSchematicSheet.js'
import { emptyDoc, normalizeDoc } from '../utils/jcDoc.js'
import useNarrow from '../hooks/useNarrow.js'
import { NARROW_BELOW_PX } from './schematicNarrow.js'

const JC = api.schematic.jc

/**
 * The JosephsonCircuits schematic editor.
 *
 * It draws a circuit from the elements of JosephsonCircuits.jl's netlist (ports, R, C, L, mutual inductance K,
 * Josephson junctions Lj, SQUIDs as two Lj) and solves it by harmonic balance on the backend
 * (services/schematic/jc/). The junctions are nonlinear, which gives gain, frequency conversion, quantum efficiency
 * and pump drive. The package has no transmission lines or Touchstone blocks, so neither does this editor.
 *
 * @param {object} props
 * @param {boolean} [props.active=true] Whether this engine's tab is the one shown.
 * @returns {JSX.Element}
 */
export default function SchematicJc({ active = true }) {
  const [fitRef, narrow] = useNarrow(NARROW_BELOW_PX)
  const sheet = useSchematicSheet({ engine: 'jc', api: JC, emptyDoc, normalizeDoc, active })
  const { doc, set, commit, setSelection } = sheet
  const [split, setSplit] = useSplit('qudes.schematic.split.jc')
  // The part the last harmonic-balance run complained about, highlighted on the sheet.
  const [problem, setProblem] = useState(null)

  return (
    <div className="sch-engine" data-testid="engine-jc">
      <SheetBar sheet={sheet} noun="jc" />
      <Notices sheet={sheet} />

      <div ref={fitRef} className={'sch-main' + (narrow ? ' is-narrow' : '')}>
        <aside className="sch-left" aria-label="Components">
          <Palette sheet={sheet} />
        </aside>

        <SheetAndAnalysis sheet={sheet} active={active} split={split} onSplit={setSplit} errorComponent={problem} className="sch-center hb-mode">
          <HarmonicBalancePanel
            doc={doc}
            onEdit={set}
            onCommit={commit}
            onProblem={setProblem}
            onSelectPart={(id) => setSelection({ components: [id], wires: [] })}
          />
        </SheetAndAnalysis>

        <aside className="sch-right" aria-label="Properties">
          <Properties
            sheet={sheet}
            help={
              <section>
                <h2>JosephsonCircuits schematic</h2>
                <p className="muted">
                  Terminals joined by wires are one node; every Ground symbol is the same node. Parameters take engineering suffixes (
                  <code>10n</code>, <code>2.5pF</code>, <code>329nA</code>); a bare number is in the unit shown.
                </p>
                <ul className="sch-help">
                  <li>Click a part in the palette, then the sheet, to place it. R turns it, F mirrors it. Ctrl+C and Ctrl+V copy and paste a selection.</li>
                  <li>Drag from a terminal onto another terminal to wire them, or click one then the other (click blank sheet to end in a junction).</li>
                  <li>Let go of a wire on blank sheet, or on another wire, to end it in a junction dot (a Node on a wire cuts and joins it), then drag from the dot to branch. Wires that cross without a Node are not connected.</li>
                  <li>The pump tones and the DC bias are driven through ports: set them in the harmonic-balance setup below the sheet.</li>
                  <li>A mutual inductance has no terminals: place it, then choose the two inductors it couples.</li>
                  <li>There are no lines in this library: build a distributed element as an LC ladder.</li>
                </ul>
              </section>
            }
          />
        </aside>
      </div>
    </div>
  )
}
