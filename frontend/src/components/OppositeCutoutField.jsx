import { useEffect, useState } from 'react'
import { chipLabel, chipOfItem, facingChip, oppositeCutoutOf, setCutoutFillet, setOppositeCutout } from '../utils/stackDoc.js'
import { round4 } from '../utils/round.js'

// The largest fillet radius accepted (µm).
const MAX_FILLET_UM = 100
// The stack document stores lengths in mm; the fields show µm.
const UM_PER_MM = 1000

/**
 * The cut-out opposite a component or route of a chip in a stack.
 *
 * It clears the metal of the chip facing it across the gap, opposite it, with the spacing given all round (see
 * utils/stackDoc.js setOppositeCutout). The cut-out is of all of it, or of the parts ticked; a part's gap goes with it.
 * Nothing is drawn for a chip that faces no other. The app has no spacing of its own: the user types one, then ticks
 * the box.
 *
 * @param {object} props
 * @param {object} props.doc The stack document.
 * @param {string} props.id The component or route.
 * @param {(doc: object) => void} props.setDoc Receives the edited document.
 * @param {string[]} [props.parts] The names of its parts, from the build.
 */
export default function OppositeCutoutField({ doc, id, setDoc, parts = [] }) {
  const chip = chipOfItem(doc, id)
  const other = chip && facingChip(doc, chip)
  const cut = oppositeCutoutOf(doc, id)
  const um = cut ? round4(cut.spacing * UM_PER_MM) : null
  const [text, setText] = useState(um == null ? '' : String(um))
  useEffect(() => {
    if (um != null) setText(String(um))
  }, [um])
  // The spacing typed (µm), or null while the field holds no valid spacing.
  const typedNumber = Number(text)
  const typed = text.trim() !== '' && Number.isFinite(typedNumber) && typedNumber >= 0 ? typedNumber : null
  const filletUm = cut?.fillet ? round4(cut.fillet * UM_PER_MM) : 0
  const [filletText, setFilletText] = useState(filletUm ? String(filletUm) : '')
  useEffect(() => setFilletText(filletUm ? String(filletUm) : ''), [filletUm])
  if (!other) return null

  const commitFillet = () => {
    const radiusUm = filletText.trim() === '' ? 0 : Number(filletText)
    if (!Number.isFinite(radiusUm) || radiusUm < 0 || radiusUm > MAX_FILLET_UM) {
      setFilletText(filletUm ? String(filletUm) : '')
      return
    }
    if (cut && radiusUm !== filletUm) setDoc(setCutoutFillet(doc, id, radiusUm / UM_PER_MM))
  }

  const commit = () => {
    if (typed == null) {
      setText(um == null ? '' : String(um))
      return
    }
    if (cut && typed !== um) setDoc(setOppositeCutout(doc, id, typed / UM_PER_MM))
  }

  const toggleCutout = (e) => {
    setDoc(setOppositeCutout(doc, id, e.target.checked ? typed / UM_PER_MM : null))
  }

  const togglePart = (part, checked) => {
    const current = cut.parts?.length ? cut.parts : parts
    const next = checked ? [...current, part] : current.filter((x) => x !== part)
    if (!next.length) return
    // Every part ticked is stored as no part list, which means the whole component.
    const chosen = next.length === parts.length ? null : parts.filter((x) => next.includes(x))
    setDoc(setOppositeCutout(doc, id, cut.spacing, chosen))
  }

  return (
    <div className="lp-field layout-opposite-cut" role="group" aria-label={`Cut-out opposite ${id}`}>
      <label title={`Clear the metal of ${chipLabel(doc, other.id)} opposite ${id} (its outline, gaps included), grown by the spacing on every side${cut || typed != null ? '' : ' (type the spacing first)'}`}>
        <input
          type="checkbox"
          checked={Boolean(cut)}
          disabled={!cut && typed == null}
          onChange={toggleCutout}
        />{' '}
        Cut out {chipLabel(doc, other.id)}
      </label>
      <label className="layout-opposite-spacing">
        Spacing (µm)
        <input
          className="sim-input"
          type="text"
          inputMode="decimal"
          aria-label={`Cut-out spacing of ${id}`}
          value={text}
          placeholder="set"
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        />
      </label>
      <label className="layout-opposite-spacing" title="Round every corner of the cut-out to this radius - the straight ends of a cut-out over a stretch only too. Empty or 0: sharp corners.">
        Fillet (µm)
        <input
          className="sim-input"
          type="text"
          inputMode="decimal"
          aria-label={`Cut-out fillet of ${id}`}
          value={filletText}
          placeholder="0"
          disabled={!cut}
          onChange={(e) => setFilletText(e.target.value)}
          onBlur={commitFillet}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        />
      </label>
      {cut && parts.length > 1 && (
        <div className="layout-opposite-parts" role="group" aria-label={`Parts of ${id} cut out opposite`}>
          <span className="muted">Opposite</span>
          {parts.map((part) => {
            const on = !cut.parts?.length || cut.parts.includes(part)
            return (
              <label key={part} title={`${part} (and its gap)`}>
                <input
                  type="checkbox"
                  checked={on}
                  onChange={(e) => togglePart(part, e.target.checked)}
                />{' '}
                {part}
              </label>
            )
          })}
        </div>
      )}
    </div>
  )
}
