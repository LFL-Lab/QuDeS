import { useEffect, useState } from 'react'
import { FolderOpen, Loader2, RefreshCw } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import { wsStorage } from '../workspace/workspace.js'
import './SimSource.css'

const FOLDER_KEY = 'qudes.modules.sourceFolder'
const ENGINE = { ansys: 'Ansys', palace: 'Palace', touchstone: 'Touchstone' }

/** The folder remembered for this workspace, or '' when none is stored or storage is blocked. */
function remembered() {
  try {
    return wsStorage.getItem(FOLDER_KEY) || ''
  } catch {
    return ''
  }
}

function remember(folder) {
  try {
    wsStorage.setItem(FOLDER_KEY, folder)
  } catch {
    // Storage is blocked, so the folder is simply not remembered.
  }
}

/** A short local date and time for a Unix timestamp in seconds, or '' when there is none. */
const when = (t) => (t ? new Date(t * 1000).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '')

/**
 * A picker of the finished simulations of one kind found in a folder, for the LOM, EPR and Black-box modules.
 *
 * The backend (`services/quantum/sources.py`) scans the folder and its subfolders. The kinds are capacitance (Q3D
 * exports, Palace electrostatic runs), eigenmode (Palace runs, participations read from an HFSS eigenmode, AEDT
 * projects to read them from) and driven (Touchstone files, Palace driven runs). All three kinds share one folder,
 * remembered per workspace. The first time, it is the project folder of the last Simulate build.
 *
 * @param {object} props
 * @param {'capacitance'|'eigenmode'|'driven'} props.kind the kind of simulation to list.
 * @param {string} [props.selected] path of the picked item, highlighted in the list.
 * @param {(item: object) => void} props.onPick called with the row the user picks.
 * @param {string} [props.hint] a note shown under the folder field.
 */
export default function SimSource({ kind, selected, onPick, hint }) {
  const [folder, setFolder] = useState(remembered)
  const [items, setItems] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  function scan(path) {
    const target = (path ?? '').trim()
    if (!target) return
    setBusy(true)
    setError(null)
    api.modules
      .sources(target, kind)
      .then((result) => {
        setItems(result.items)
        setFolder(result.folder)
        remember(result.folder)
      })
      .catch((e) => {
        setItems(null)
        setError(stripStatusLoose(e.message))
      })
      .finally(() => setBusy(false))
  }

  // Scan the remembered folder, or else the last build's project folder.
  useEffect(() => {
    if (folder) {
      scan(folder)
      return
    }
    api.modules
      .sourcesDefault()
      .then((result) => result?.folder && scan(result.folder))
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind])

  function browse() {
    api.modules
      .pickSourceFolder(folder || null)
      .then((result) => result?.folder && scan(result.folder))
      .catch((e) => setError(stripStatusLoose(e.message)))
  }

  return (
    <div className="ss-box">
      <div className="ss-folder">
        <input type="text" className="ss-path" value={folder} placeholder="Folder with simulation results" aria-label="Results folder"
          onChange={(e) => setFolder(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && scan(folder)} />
        <button type="button" className="btn btn-small" onClick={() => scan(folder)} disabled={!folder || busy} title="Look in the folder again">
          {busy ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} Scan
        </button>
        <button type="button" className="btn btn-small" onClick={browse} disabled={busy}><FolderOpen size={14} /> Browse…</button>
      </div>
      {hint && <p className="muted ss-hint">{hint}</p>}
      {error && <p className="ss-error">{error}</p>}
      {items && items.length === 0 && <p className="muted ss-hint">Nothing of this kind in the folder or its subfolders.</p>}
      {items && items.length > 0 && (
        <ul className="ss-list" role="listbox" aria-label="Simulation results">
          {items.map((item) => (
            <li key={item.path} role="option" aria-selected={selected === item.path}
              className={'ss-item' + (selected === item.path ? ' active' : '')} title={item.path}
              onClick={() => onPick(item)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onPick(item)} tabIndex={0}>
              <span className={`ss-engine ss-${item.engine}`}>{item.kind === 'aedt' ? 'AEDT' : ENGINE[item.engine] ?? item.engine}</span>{' '}
              <span className="ss-label">{item.label}</span>{' '}
              <span className="muted ss-when">{when(item.mtime)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
