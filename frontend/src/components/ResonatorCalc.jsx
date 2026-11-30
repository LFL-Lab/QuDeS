import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Calculator, X } from 'lucide-react'
import { resonatorLength } from '../utils/cpwCalc.js'
import { fmtResult as fmt, useCalcPopup } from '../hooks/useCalcPopup.js'
import './ResonatorCalc.css'

// The inputs are remembered in this browser as a convenience. They are not part of the design.
const STORE_KEY = 'qudes.resonatorCalc'
// Lengths in um, frequency in GHz. 11.45 is the relative permittivity of silicon at cryogenic temperature.
const DEFAULTS = { freq: '', width: '10', gap: '6', epsR: '11.45', tanDelta: '1e-7', mode: 'quarter', thickness: '' }

function load() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') }
  } catch {
    return { ...DEFAULTS }
  }
}

// A typed number, or NaN for an empty box.
function num(text) {
  if (String(text).trim() === '') return NaN
  return Number(text)
}

/**
 * A calculator button that gives the length a CPW resonator needs for a frequency.
 *
 * It sits next to a total length box and opens a popup like the junction calculators of the Simulate tab. The length
 * follows from the center trace width and gap and the substrate.
 *
 * @param {object} props
 * @param {boolean} [props.disabled=false] Disables the button.
 * @param {(lengthMm: number) => void} [props.onApply] Puts the length (mm, rounded to 0.1 um) in the box.
 */
export default function ResonatorCalc({ disabled = false, onApply }) {
  const [open, setOpen] = useState(false)
  const [v, setV] = useState(load)
  // The popup is placed again whenever its inputs change. The result appears with the first frequency and makes the
  // popup taller, which could push "Use as total length" below the window when the popup sat below the button.
  const { ref, btnRef, popRef, pos } = useCalcPopup(open, setOpen, v)
  const set = (patch) => setV((cur) => ({ ...cur, ...patch }))
  useEffect(() => {
    if (!open) return
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(v))
    } catch {
      // A private window or blocked storage: the inputs are just not remembered.
    }
  }, [open, v])

  const result = resonatorLength({
    freqGHz: num(v.freq),
    width: num(v.width),
    gap: num(v.gap),
    epsR: num(v.epsR),
    tanDelta: num(v.tanDelta) || 0,
    mode: v.mode,
    thickness: v.thickness.trim() === '' ? null : num(v.thickness),
  })
  const field = (name, label, unit, placeholder) => (
    <label className="rc-field">
      <span>
        {label} {unit && <span className="muted">({unit})</span>}
      </span>
      <input type="text" inputMode="decimal" aria-label={unit ? `${label} (${unit})` : label} value={v[name]} placeholder={placeholder} onChange={(e) => set({ [name]: e.target.value })} />
    </label>
  )

  return (
    <span className="rc" ref={ref}>
      <button
        type="button"
        ref={btnRef}
        className="icon-btn"
        disabled={disabled}
        aria-expanded={open}
        aria-label="Resonator length calculator"
        title="Calculate the length of a resonator from its frequency, the trace width and gap, and the substrate"
        onClick={() => {
          if (!open) setV(load())
          setOpen(!open)
        }}
      >
        <Calculator size={13} />
      </button>
      {open && createPortal(
        <div className="rc-pop" data-floating role="dialog" aria-label="Resonator length calculator" ref={popRef} style={pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden' }}>
          <div className="rc-head">
            <strong>Resonator length</strong>
            <button type="button" className="icon-btn" aria-label="Close" onClick={() => setOpen(false)}>
              <X size={13} />
            </button>
          </div>
          <div className="rc-grid">
            {field('freq', 'Frequency', 'GHz')}
            <label className="rc-field">
              <span>Resonator</span>
              <select aria-label="Resonator type" value={v.mode} onChange={(e) => set({ mode: e.target.value })}>
                <option value="quarter">quarter wave</option>
                <option value="half">half wave</option>
              </select>
            </label>
            {field('width', 'Center trace width', 'µm')}
            {field('gap', 'Gap', 'µm')}
            {field('epsR', 'Substrate permittivity', '')}
            {field('tanDelta', 'Loss tangent', '')}
            {field('thickness', 'Substrate thickness', 'µm', 'infinite')}
          </div>
          <div className="rc-result" aria-live="polite">
            {result ? (
              <dl aria-label="Result">
                <dt>Length</dt>
                <dd>
                  <strong>{fmt(result.lengthMm)} mm</strong>
                </dd>
                <dt>Wavelength</dt>
                <dd>{fmt(result.wavelengthMm)} mm</dd>
                <dt>Effective permittivity</dt>
                <dd>{fmt(result.epsEff)}</dd>
                <dt>Impedance</dt>
                <dd>{fmt(result.z0, 1)} Ω</dd>
                <dt>Dielectric-limited Q</dt>
                <dd>{result.qDielectric ? result.qDielectric.toExponential(2) : '-'}</dd>
              </dl>
            ) : (
              <span className="muted">Enter a frequency, a width and a gap.</span>
            )}
          </div>
          <p className="rc-note muted">
            The whole line: its leads and the secondary trace of a coupled line tee count towards the total length. The loss tangent only limits the quality
            factor, not the length.
          </p>
          <div className="rc-actions">
            <button
              type="button"
              className="btn btn-small btn-primary"
              disabled={!result}
              onClick={() => {
                onApply?.(Math.round(result.lengthMm * 1e4) / 1e4)
                setOpen(false)
              }}
            >
              Use as total length
            </button>
          </div>
        </div>,
        document.body,
      )}
    </span>
  )
}
