import { setParam } from '../utils/schematicDoc.js'
import { couplingSides } from '../utils/scqSheet.js'

/** A labeled select of the operators one subsystem offers. */
function OperatorSelect({ sub, value, onChange, label }) {
  return (
    <label className="sch-field">
      <span className="sch-field-label">{label}</span>
      <span className="sch-field-input">
        <select className="sim-input" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
          <option value="">Choose…</option>
          {sub.operators.map((o) => (
            <option key={o.name} value={o.name}>
              {o.label}
            </option>
          ))}
        </select>
      </span>
    </label>
  )
}

/**
 * The operator choices of a coupling element, taken from what the two subsystems it joins actually offer.
 *
 * The subsystems come from the backend's description of the sheet. The `g · A · B` form takes one operator on each
 * side. The expression form instead uses the operator names written in the parameters and the strength g, for example
 * `g*(a+a.dag())*(b+b.dag())`, so this panel only lists the names available.
 *
 * @param {object} props
 * @param {object} props.comp the coupling element of the schematic document.
 * @param {object} props.info the backend's description of the sheet.
 * @param {object} props.doc the schematic document.
 * @param {(doc: object) => void} props.set replaces the document.
 * @param {() => void} props.commit records the change in the undo history.
 */
export default function ScqCouplingEditor({ comp, info, doc, set, commit }) {
  const sides = couplingSides(info, comp.id)
  if (!sides?.a || !sides?.b) {
    return <p className="muted scq-ops">Wire both terminals to a qubit, a resonator or a circuit to choose the operators.</p>
  }

  const choose = (key) => (value) => {
    set(setParam(doc, comp.id, key, value))
    commit()
  }
  const expression = comp.params.mode === 'expression'
  const operatorNames = (side) => side.operators.map((o) => o.name).join(', ')

  return (
    <div className="scq-ops" data-testid="scq-coupling-ops">
      <h3>
        {sides.a.id} ↔ {sides.b.id}
      </h3>
      {!expression && (
        <>
          <OperatorSelect sub={sides.a} value={comp.params.op1} onChange={choose('op1')} label={`Operator on ${sides.a.id}`} />
          <OperatorSelect sub={sides.b} value={comp.params.op2} onChange={choose('op2')} label={`Operator on ${sides.b.id}`} />
          <p className="muted">H<sub>int</sub> = g · A · B{comp.params.add_hc === 'yes' ? ' + h.c.' : ''}</p>
        </>
      )}
      {expression && (
        <p className="muted">
          Operators of {sides.a.id}: {operatorNames(sides.a)}. Operators of {sides.b.id}: {operatorNames(sides.b)}.
          Write each name as <code>name=operator</code>, separated by commas; the expression may use +, −, ×, /, ** and the methods <code>.dag()</code>, <code>.conj()</code>.
        </p>
      )}
    </div>
  )
}
