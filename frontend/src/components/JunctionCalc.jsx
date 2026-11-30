import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Calculator, X } from 'lucide-react'
import { cjFromJc, ljFromJc } from '../sim/junctionValues.js'
import { fmtResult as fmt, useCalcPopup } from '../hooks/useCalcPopup.js'
import './JunctionCalc.css'

// The calculators' inputs, shared by both and remembered in this browser as a convenience (not settings).
const STORE_KEY = 'qudes.jjCalc'
const EMPTY = { length: '', width: '', jc: '', p1jc: '', p1c: '', p2jc: '', p2c: '' }

function loadInputs() {
  try {
    return { ...EMPTY, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') }
  } catch {
    return { ...EMPTY }
  }
}

function saveInputs(v) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(v))
  } catch {
    // A private window or blocked storage: the inputs are just not remembered.
  }
}

/** A number field with its unit in the label. */
function Field({ label, unit, value, onChange }) {
  return (
    <label className="jjc-field">
      <span>
        {label} <span className="muted">({unit})</span>
      </span>
      <input type="number" step="any" value={value} aria-label={`${label} (${unit})`}
        onChange={(e) => onChange(e.target.value)} />
    </label>
  )
}

/**
 * The Lj or Cj calculator next to a junction's value box, as a popup.
 *
 * Lj comes from the junction size and the critical current density; Cj from the size and a capacitance per area read
 * off a straight line through two (Jc, C/A) points. Lengths are in µm, currents in µA, Jc in µA/µm² and capacitance
 * per area in fF/µm².
 *
 * @param {object} props
 * @param {'lj'|'cj'} props.kind which value to calculate.
 * @param {string} props.label the value's name, for the button and popup labels.
 * @param {boolean} props.disabled disables the button.
 * @param {(value: number) => void} props.onApply puts the result (nH or fF) in the box.
 */
export default function JunctionCalc({ kind, label, disabled, onApply }) {
  const [open, setOpen] = useState(false)
  const [v, setV] = useState(loadInputs)
  // The popup is fixed to the button and placed again when the kind or a value changes: the result line that appears
  // makes it taller, so it stays inside the window as it grows.
  const { ref, btnRef, popRef, pos } = useCalcPopup(open, setOpen, `${kind}|${JSON.stringify(v)}`)
  const set = (k) => (x) => setV((cur) => ({ ...cur, [k]: x }))
  useEffect(() => {
    if (open) saveInputs(v)
  }, [open, v])

  const r = kind === 'lj' ? ljFromJc(v) : cjFromJc(v)
  const filled = kind === 'lj' ? ['length', 'width', 'jc'] : Object.keys(EMPTY)
  const ready = filled.every((k) => String(v[k]).trim() !== '')

  function apply() {
    if (r.error) return
    onApply(kind === 'lj' ? r.lj : r.cj)
    setOpen(false)
  }

  function toggle() {
    // The other calculator may have changed the shared inputs.
    if (!open) setV(loadInputs())
    setOpen(!open)
  }

  let result
  if (!ready) {
    result = <span className="muted">Fill in the fields.</span>
  } else if (r.error) {
    result = <span className="shape-error">{r.error}</span>
  } else if (kind === 'lj') {
    result = (
      <span>
        Area {fmt(r.area)} µm² · Ic = Jc × area = <strong>{fmt(r.ic, 6)} µA</strong> · Lj = Φ₀ / 2πIc ={' '}
        <strong>{fmt(r.lj)} nH</strong>
      </span>
    )
  } else {
    result = (
      <span>
        C/A at this Jc = <strong>{fmt(r.perArea)} fF/µm²</strong> · area {fmt(r.area)} µm² · Cj ={' '}
        <strong>{fmt(r.cj)} fF</strong>
      </span>
    )
  }

  return (
    <span className="jjc" ref={ref}>
      <button type="button" ref={btnRef} className="icon-btn" disabled={disabled} aria-expanded={open}
        aria-label={`${label} calculator`} title={kind === 'lj' ? 'Calculate Lj from the junction size and Jc'
          : 'Calculate Cj from the junction size and Jc (capacitance per area from two points)'}
        onClick={toggle}>
        <Calculator size={13} />
      </button>
      {open && createPortal(
        <div className="jjc-pop" data-tour="jj-calc" data-floating role="dialog" aria-label={`${label} calculator`} ref={popRef}
          style={pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden' }}>
          <div className="jjc-head">
            <strong>{kind === 'lj' ? 'Lj from Jc' : 'Cj from Jc'}</strong>
            <button type="button" className="icon-btn" aria-label="Close" onClick={() => setOpen(false)}>
              <X size={13} />
            </button>
          </div>
          <div className="jjc-grid">
            <Field label="Length" unit="µm" value={v.length} onChange={set('length')} />
            <Field label="Width" unit="µm" value={v.width} onChange={set('width')} />
            <Field label="Jc" unit="µA/µm²" value={v.jc} onChange={set('jc')} />
          </div>
          {kind === 'cj' && (
            <>
              <p className="jjc-sub">Capacitance per area at two Jc values (a straight line through them):</p>
              <div className="jjc-grid">
                <Field label="Point 1: Jc" unit="µA/µm²" value={v.p1jc} onChange={set('p1jc')} />
                <Field label="Point 1: C/A" unit="fF/µm²" value={v.p1c} onChange={set('p1c')} />
                <Field label="Point 2: Jc" unit="µA/µm²" value={v.p2jc} onChange={set('p2jc')} />
                <Field label="Point 2: C/A" unit="fF/µm²" value={v.p2c} onChange={set('p2c')} />
              </div>
            </>
          )}
          <div className="jjc-result" aria-live="polite">
            {result}
          </div>
          <div className="jjc-actions">
            <button type="button" className="btn btn-small btn-primary" disabled={!ready || !!r.error} onClick={apply}>
              Calculate
            </button>
          </div>
        </div>,
        document.body,
      )}
    </span>
  )
}
