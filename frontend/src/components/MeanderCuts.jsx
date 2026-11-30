import { useEffect, useState } from 'react'
import { cutWindow, pickedCutOverlay, scaleBar } from '../utils/xsecView.js'
import './MeanderCuts.css'

/** A number to `d` significant digits without trailing zeros, or an en dash when it is missing or not finite. */
const fmt = (v, d = 4) => (v == null || !Number.isFinite(v) ? '–' : Number(v.toPrecision(d)).toString())
const W = 560 // drawing width, in SVG units
const PAD = 12 // margin around the drawing, in SVG units

/** SVG drawing of one cut across the line: the substrate, the metal on its surface and a scale bar. */
function CutDrawing({ view, whole }) {
  const [lo, hi] = cutWindow(view, whole)
  const sx = (W - 2 * PAD) / Math.max(hi - lo, 1e-9)
  const X = (x) => PAD + (Math.min(Math.max(x, lo), hi) - lo) * sx
  const top = 18
  const face0 = top + 26 // the chip's surface, where all the metal is
  const H = face0 + 46
  const metal = view.metal.filter((m) => m.x1_um > lo && m.x0_um < hi)
  const bar = scaleBar(hi - lo)
  return (
    <svg className="xc-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="The cut across the line">
      <rect className="xc-sub" x={PAD} y={face0} width={W - 2 * PAD} height={H - face0 - 14} />
      <text className="xc-note" x={W - PAD - 2} y={H - 18} textAnchor="end">
        ε_r {fmt(view.eps_lower, 4)} · finite substrate
      </text>
      {metal.map((m, i) => {
        return (
          <line key={i} className={m.conductor === 0 ? 'xc-ground' : 'xc-trace'} x1={X(m.x0_um)} x2={X(m.x1_um)} y1={face0} y2={face0}>
            <title>{m.conductor === 0 ? 'ground' : `trace ${m.conductor}`}: {fmt(m.x0_um, 5)} to {fmt(m.x1_um, 5)} µm</title>
          </line>
        )
      })}
      {view.traces.map((t, i) => (t.x_um >= lo && t.x_um <= hi) && (
        <text key={i} className="xc-label" x={X(t.x_um)} y={face0 - 7} textAnchor="middle">{i + 1}</text>
      ))}
      <line className="xc-bar" x1={PAD} x2={PAD + bar * sx} y1={H - 5} y2={H - 5} />
      <text className="xc-note" x={PAD + bar * sx + 4} y={H - 2}>{fmt(bar, 3)} µm</text>
    </svg>
  )
}

// What a cut was solved with, as [key of `settings`, label, unit].
const FACTS = [
  ['method', 'Method'],
  ['order', 'Finite-element order'],
  ['mesh_min_um', 'Element size at the metal', 'µm'],
  ['mesh_grow_um', 'Elements grow to their far size over', 'µm'],
  ['ground_past_gaps_um', 'Ground carried past the outer gaps', 'µm'],
  ['eps_r', 'Substrate permittivity'],
  ['thickness_um', 'Substrate thickness', 'µm'],
  ['substrate', 'Substrate'],
  ['vacuum_below_um', 'Vacuum below the substrate', 'µm'],
  ['vacuum_above_um', 'Vacuum above the metal', 'µm'],
  ['metal', 'Metal'],
  ['above', 'Above the line'],
]

/** A table of what a cut was solved with, leaving out what the solver does not have. */
function Facts({ s }) {
  const rows = FACTS.filter(([key]) => s?.[key] != null)
  return (
    <table className="xc-facts">
      <tbody>
        {rows.map(([key, label, unit]) => (
          <tr key={key}>
            <th>{label}</th>
            <td>{String(s[key])}{unit ? ` ${unit}` : ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/**
 * The 2D cuts the Meander resonator module (From the design) solved one resonator on.
 *
 * The data come from `xsec.view` in `backend/services/meander_design`. The panel shows what every cut was solved with,
 * where on the layout it was cut, and the picked cut across the line: its substrate and its metal.
 *
 * @param {object} props
 * @param {string} props.route Name of the resonator.
 * @param {object} props.result The module's result, with `mesh.cuts` and `mesh_settings`.
 * @param {(overlay: object|null) => void} [props.onOverlay] Sends the picked cut's lines, lit up, to the viewer.
 * @returns {JSX.Element|null} The panel, or nothing when there are no cuts.
 */
export default function MeanderCuts({ route, result, onOverlay }) {
  const cuts = result?.mesh?.cuts ?? null
  const [pick, setPick] = useState(0)
  const [viewIx, setViewIx] = useState(0)
  const [whole, setWhole] = useState(false) // draw the whole cut, not only the part around the traces
  useEffect(() => { setPick(0); setViewIx(0) }, [cuts])
  const cut = cuts?.[pick] ?? null
  const view = cut?.views?.[viewIx] ?? cut?.views?.[0] ?? null
  useEffect(() => onOverlay?.(pickedCutOverlay(cut)), [cut, onOverlay])
  useEffect(() => () => { onOverlay?.(null) }, [onOverlay])
  if (!cuts?.length) return null
  return (
    <section className="xc" aria-label={`Cuts of ${route}`}>
      <h3>Cross-sections of {route} <span className="muted">· {cuts.length} solved</span></h3>
      <div className="xc-row">
        <label>
          Cut
          <select className="sim-input" aria-label="Cut shown" value={pick} onChange={(e) => { setPick(Number(e.target.value)); setViewIx(0) }}>
            {cuts.map((c) => (
              <option key={c.index} value={c.index}>
                {c.index + 1}: {c.views[0].label}
              </option>
            ))}
          </select>
        </label>
        {cut.views.length > 1 && (
          <select className="sim-input" aria-label="Cut solved" value={viewIx} onChange={(e) => setViewIx(Number(e.target.value))}>
            {cut.views.map((v, i) => <option key={i} value={i}>{v.label}</option>)}
          </select>
        )}
        <label className="muted"><input type="checkbox" checked={whole} onChange={(e) => setWhole(e.target.checked)} /> Whole cut</label>
      </div>
      <CutDrawing view={view} whole={whole} />
      <p className="muted xc-legend">
        <i className="xc-key xc-key-trace" /> traces (numbered) <i className="xc-key xc-key-ground" /> ground
        <> · Palace meshes this box with its own elements (sizes below)</>
        {' '}· the picked cut is lit up on the layout
      </p>
      <Facts s={view.settings} />
    </section>
  )
}
