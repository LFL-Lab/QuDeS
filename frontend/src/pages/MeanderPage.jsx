import { useState } from 'react'
import MeanderChenPage from './MeanderChenPage.jsx'
import MeanderFromDesign from '../components/MeanderFromDesign.jsx'
import { wsStorage } from '../workspace/workspace.js'
import './MeanderPage.css'

const STORE = 'qudes.meanderMode.v1'
const MODES = [
  { id: 'design', label: 'From the design', title: "Take a resonator of the design loaded on the Simulate page: find its meander, fill Chen's inputs from the geometry and solve" },
  { id: 'hand', label: 'By hand', title: "Type Chen's inputs: N, d, s and the per-unit-length matrices" },
]

function readMode() {
  try {
    const m = wsStorage.getItem(STORE)
    return MODES.some((x) => x.id === m) ? m : 'design'
  } catch {
    return 'design'
  }
}

/**
 * Modules > Meander resonator: L. Chen's coupled-line model of a meandered CPW resonator, in two modes.
 *
 * "From the design" reads a resonator of the loaded design and fills Chen's inputs from its geometry (MeanderFromDesign);
 * "By hand" takes the inputs typed (MeanderChenPage). Both use the same network, `backend/services/chen_meander.py`.
 *
 * @returns {JSX.Element}
 */
export default function MeanderPage() {
  const [mode, setMode] = useState(readMode)
  const pick = (id) => {
    setMode(id)
    try {
      wsStorage.setItem(STORE, id)
    } catch {
      // No storage: the choice is just not remembered.
    }
  }
  return (
    <div className="mp-shell">
      <div className="mp-modes" role="tablist" aria-label="Meander resonator mode">
        {MODES.map((m) => (
          <button key={m.id} type="button" role="tab" aria-selected={mode === m.id} title={m.title}
            className={'btn btn-small' + (mode === m.id ? ' active' : '')} onClick={() => pick(m.id)}>
            {m.label}
          </button>
        ))}
      </div>
      <div className="mp-body">{mode === 'design' ? <MeanderFromDesign /> : <MeanderChenPage />}</div>
    </div>
  )
}
