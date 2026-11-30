import { Trash2 } from 'lucide-react'
import { groundPatchesOf, removeGroundPatch } from '../utils/stackDoc.js'

/**
 * The ground patches of the chip shown: the fixes applied from Check ground.
 *
 * Each patch is a piece cut out of the ground or filled with metal (backend/services/layout/ground_patches.py), listed
 * with what it fixed. Clicking one shows it on the canvas, and the bin takes it away again.
 *
 * @param {object} props
 * @param {object} props.doc the layout document.
 * @param {(doc: object) => void} props.setDoc replaces the layout document.
 * @param {string|null} props.chipId the chip shown (null for a single chip).
 * @param {(patch: object) => void} [props.onShow] shows a patch on the canvas.
 * @returns {JSX.Element|null} nothing when there are no patches.
 */
export default function GroundPatchesPanel({ doc, setDoc, chipId, onShow }) {
  const list = groundPatchesOf(doc, chipId)
  if (!list.length) return null
  return (
    <section aria-label="Ground patches" className="layout-ground-fillets">
      <h2>Ground patches</h2>
      <p className="muted">The fixes applied from Check ground: each is part of the design (its script, the GDS and Simulate) until removed here or undone. Outlined on the canvas with View &gt; Ground edits.</p>
      <ul className="layout-ground-fillet-list">
        {list.map((p) => (
          <li key={p.id} className="layout-ground-fillet">
            <button type="button" className="layout-instance" onClick={() => onShow?.(p)} title="Show it on the canvas">
              <strong className="lgp-id">{p.id}</strong> <span className="muted lgp-what">{p.kind === 'cut' ? 'cut' : 'fill'}{p.rule ? ` · ${p.rule}` : ''}{p.note ? ` · ${p.note}` : ''}</span>
            </button>
            <button type="button" className="btn btn-small btn-danger" aria-label={`Remove ${p.id}`} onClick={() => setDoc(removeGroundPatch(doc, p.id))}>
              <Trash2 size={13} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
