import { useMemo, useState } from 'react'
import { Maximize2 } from 'lucide-react'
import StackScene from './StackScene.jsx'
import { ChipGap } from './StackPanel.jsx'
import { stackOf } from '../utils/stackDoc.js'
import { VIEWS, scenePlan } from '../utils/stackGeometry.js'
import './StackView3D.css'

const AXES = ['x', 'y', 'z']

/** Rounds a length in mm to 0.1 um. */
const roundToTenthMicron = (mm) => Math.round(mm * 1e4) / 1e4

/** A length in mm as micrometers rounded to 0.1 um. */
const toMicrons = (mm) => Math.round(mm * 1e4) / 10

/**
 * The 3D view of the whole chip assembly.
 *
 * Every chip is a slab with its patterned face, with the bumps and hardstops between the chips. Drag to turn the stack about
 * the point looked at, with z kept up, right-drag or Shift-drag to pan and use the wheel to zoom. The buttons look from a named side. Lowering the
 * chips' opacity shows the structures of every chip through the others, like the x-ray of the 2D canvas.
 *
 * @param {object} props
 * @param {object} props.design The built design that `scenePlan()` turns into chips and fixtures.
 * @param {object|null} [props.doc] The stack document. With `setDoc`, the toolbar can set the gaps between chips.
 * @param {Function|null} [props.setDoc] Updates the stack document.
 * @returns {JSX.Element} The toolbar and the scene, or a note while nothing is built.
 */
export default function StackView3D({ design, doc = null, setDoc = null }) {
  const plan = useMemo(() => scenePlan(design), [design])
  const [zScale, setZScale] = useState(1)
  const [stretchMetal, setStretchMetal] = useState(true)
  const [opacity, setOpacity] = useState(0.25)
  const [hidden, setHidden] = useState(() => new Set())
  const [showSubstrates, setShowSubstrates] = useState(true)
  const [showMetal, setShowMetal] = useState(true)
  const [showFixtures, setShowFixtures] = useState(true)
  const [view, setView] = useState(null)
  const [fitKey, setFitKey] = useState(0)
  const [cutAxis, setCutAxis] = useState('off') // the section plane: 'off', 'x', 'y' or 'z'
  const [cutPos, setCutPos] = useState(0) // mm
  const [cutFlip, setCutFlip] = useState(false)

  // Frame the stack again when its shape changes (a chip added, a size changed), not on every edit of a component.
  const shapeKey = plan ? JSON.stringify(plan.chips.map((c) => [c.id, c.size, c.center, c.z0, c.z1])) : ''
  const fit = `${shapeKey}|${fitKey}`

  // Every request counts, even for the side already shown, so the scene moves the camera back there.
  const lookFrom = (name) => setView({ name, n: (view?.n ?? 0) + 1 })
  const toggle = (id) =>
    setHidden((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const gaps = doc && setDoc && stackOf(doc).length > 1 && (
    <div className="stack3d-gaps" role="group" aria-label="Gaps between chips">
      {stackOf(doc)
        .map((c, i, all) => i > 0 && <ChipGap key={c.id} doc={doc} setDoc={setDoc} chip={c} under={all[i - 1]} />)
        .reverse()}
    </div>
  )

  const range = (axis) => {
    const k = AXES.indexOf(axis)
    return [plan.bounds[0][k], plan.bounds[1][k]]
  }
  const chooseCut = (axis) => {
    setCutAxis(axis)
    if (axis !== 'off') {
      const [lo, hi] = range(axis)
      setCutPos(roundToTenthMicron((lo + hi) / 2))
    }
  }
  const onCutMicronsChange = (event) => {
    const text = event.target.value
    if (text !== '' && Number.isFinite(Number(text))) setCutPos(Number(text) / 1000)
  }
  const fitStack = () => {
    lookFrom('iso')
    setFitKey((n) => n + 1)
  }
  const section = cutAxis === 'off' ? null : { axis: cutAxis, pos: cutPos, flip: cutFlip }

  if (!plan) {
    return (
      <div className="stack3d-empty">
        {gaps}
        <p className="muted">Nothing to show yet: the chips are built a moment after a component is placed.</p>
      </div>
    )
  }

  let sectionControls = null
  if (cutAxis !== 'off') {
    const [lo, hi] = range(cutAxis)
    sectionControls = (
      <>
        <label className="stack3d-slider" title={cutAxis === 'z' ? 'The height as built (the height stretch does not change it)' : undefined}>
          {cutAxis} = {toMicrons(cutPos)} µm
          <input type="range" min={lo} max={hi} step={(hi - lo) / 1000 || 1e-4} aria-label="Section position" value={cutPos} onChange={(e) => setCutPos(Number(e.target.value))} />
        </label>
        <input
          className="sim-input stack3d-num"
          type="number"
          aria-label="Section position (µm)"
          value={toMicrons(cutPos)}
          onChange={onCutMicronsChange}
        />
        <label title="Keep the other side of the plane">
          <input type="checkbox" checked={cutFlip} onChange={(e) => setCutFlip(e.target.checked)} /> Keep the other side
        </label>
      </>
    )
  }

  return (
    <div className="stack3d" data-testid="stack-view-3d">
      <div className="stack3d-bar" role="toolbar" aria-label="3D view">
        <div className="stack3d-views" role="group" aria-label="View from">
          {Object.entries(VIEWS).map(([name, v]) => (
            <button key={name} type="button" className="btn btn-small" onClick={() => lookFrom(name)}>
              {v.label}
            </button>
          ))}
          <button type="button" className="btn btn-small" aria-label="Fit the stack" title="Frame the whole stack" onClick={fitStack}>
            <Maximize2 size={13} aria-hidden="true" />
          </button>
        </div>
        {gaps}
        <label className="stack3d-slider" title="Only how the view is drawn: stretches the height of everything but the substrates (the gaps, the metal, the underbumps, the bumps) so they can be seen. The real gaps are set on the left">
          Height ×{zScale} (view only)
          <input type="range" min="1" max="500" step="1" aria-label="Height stretch" value={zScale} onChange={(e) => setZScale(Number(e.target.value))} />
        </label>
        <label title="On: the height stretch thickens the chips' metal too (so it can be seen). Off: the metal keeps its own thickness">
          <input type="checkbox" checked={stretchMetal} onChange={(e) => setStretchMetal(e.target.checked)} /> Thicken metal
        </label>
        <label className="stack3d-slider" title="How clear the chips are: see through them to the structures of the others">
          Chip opacity
          <input type="range" min="0" max="1" step="0.05" aria-label="Chip opacity" value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} />
        </label>
        <label title="Off: the substrates are hidden - the metal, the underbumps and the bumps stay">
          <input type="checkbox" checked={showSubstrates} onChange={(e) => setShowSubstrates(e.target.checked)} /> Substrates
        </label>
        <label>
          <input type="checkbox" checked={showMetal} onChange={(e) => setShowMetal(e.target.checked)} /> Metal
        </label>
        <label>
          <input type="checkbox" checked={showFixtures} onChange={(e) => setShowFixtures(e.target.checked)} /> Bumps and hardstops
        </label>
        <ul className="stack3d-chips" aria-label="Chips">
          {[...plan.chips].reverse().map((c) => (
            <li key={c.id}>
              <label>
                <input type="checkbox" aria-label={`Show ${c.label}`} checked={!hidden.has(c.id)} onChange={() => toggle(c.id)} />
                <span className="stack-swatch" style={{ background: c.color }} aria-hidden="true" /> {c.label}
                <span className="muted"> {c.flipped ? 'face down' : 'face up'}</span>
              </label>
            </li>
          ))}
        </ul>
        <div className="stack3d-cut" role="group" aria-label="Section">
          <span className="stack3d-seg">
            {['off', ...AXES].map((a) => (
              <button key={a} type="button" className={`btn btn-small${cutAxis === a ? ' btn-primary' : ''}`} aria-pressed={cutAxis === a} onClick={() => chooseCut(a)}>
                {a === 'off' ? 'No cut' : `Cut ${a}`}
              </button>
            ))}
          </span>
          {sectionControls}
        </div>
        <p className="muted stack3d-help">Drag: turn (z stays up) · right-drag or Shift-drag: pan · wheel: zoom to the pointer · double-click a part: turn about it · triad: x red, y green, z blue</p>
      </div>
      <div className="stack3d-scene-wrap">
        <StackScene plan={plan} zScale={zScale} stretchMetal={stretchMetal} hidden={hidden} opacity={opacity} showSubstrates={showSubstrates} showMetal={showMetal} showFixtures={showFixtures} view={view} fitKey={fit} section={section} />
      </div>
    </div>
  )
}
