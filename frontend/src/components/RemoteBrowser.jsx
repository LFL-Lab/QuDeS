import { useEffect, useState } from 'react'
import { ArrowUp, File, Folder, FolderPlus, Loader2, RefreshCw, X } from 'lucide-react'
import { api } from '../api/client.js'
import { apiErrorText } from '../api/errors.js'
import { formatBytes } from '../utils/formatBytes.js'

const inside = (path, root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)

/**
 * A folder browser for the cluster, over the HPC login's SFTP.
 *
 * It starts at `start`, or at `root` when that does not exist yet, and stays inside `root`, the storage place.
 *
 * @param {object} props
 * @param {string} props.root The storage place on the cluster; the browser never leaves it.
 * @param {string|null} props.start The folder to open first.
 * @param {(path: string) => void} props.onPick Receives the chosen folder.
 * @param {() => void} props.onClose Closes the browser.
 */
export default function RemoteBrowser({ root, start, onPick, onClose }) {
  const [listing, setListing] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  // The name of the folder being made, or null when none is.
  const [newName, setNewName] = useState(null)

  async function open(path, fallback) {
    setLoading(true)
    setError(null)
    try {
      const found = await api.hpc.ls(path)
      setListing(inside(found.path, root) ? found : await api.hpc.ls(root))
    } catch (err) {
      if (fallback) return await open(fallback, null)
      setError(apiErrorText(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    open(start || root, root)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const here = listing?.path
  const atRoot = here === root
  const rel = here && here !== root ? here.slice(root.length).replace(/^\//, '') : ''
  const crumbs = rel ? rel.split('/') : []

  async function makeFolder() {
    const name = (newName || '').trim()
    if (!name) {
      setNewName(null)
      return
    }
    setError(null)
    try {
      const { path } = await api.hpc.mkdir(here, name)
      setNewName(null)
      await open(path)
    } catch (err) {
      setError(apiErrorText(err))
    }
  }

  function renderEntries() {
    if (loading) return <p className="muted rb-empty"><Loader2 size={14} className="spin" /> Loading…</p>
    if (!listing) return null
    if (listing.entries.length === 0) return <p className="muted rb-empty">Empty folder.</p>
    return listing.entries.map((e) =>
      e.dir ? (
        <button key={e.name} type="button" className="rb-item dir" onClick={() => open(`${here}/${e.name}`)}>
          <Folder size={14} /> <span>{e.name}</span>
        </button>
      ) : (
        <div key={e.name} className="rb-item file">
          <File size={14} /> <span>{e.name}</span> <span className="muted">{formatBytes(e.size)}</span>
        </div>
      ),
    )
  }

  return (
    <div className="rb-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="rb-dialog" role="dialog" aria-label="Browse the HPC folders">
        <div className="rb-head">
          <strong>Choose a folder on the cluster</strong>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={15} />
          </button>
        </div>
        <div className="rb-bar">
          <button type="button" className="icon-btn" disabled={!listing || atRoot || loading}
            onClick={() => open(listing.parent)} aria-label="Up one folder" title="Up">
            <ArrowUp size={15} />
          </button>
          <nav className="rb-crumbs" aria-label="Folder path">
            <button type="button" className="link-btn" onClick={() => open(root)} disabled={loading}>{root}</button>
            {crumbs.map((c, i) => (
              <span key={i}>
                <span className="muted">/</span>
                <button type="button" className="link-btn" disabled={loading}
                  onClick={() => open(`${root}/${crumbs.slice(0, i + 1).join('/')}`)}>{c}</button>
              </span>
            ))}
          </nav>
          <button type="button" className="icon-btn" onClick={() => open(here || root)} disabled={loading}
            aria-label="Refresh" title="Refresh">
            <RefreshCw size={14} />
          </button>
          <button type="button" className="icon-btn" onClick={() => setNewName('')} disabled={!listing || loading}
            aria-label="New folder" title="New folder here">
            <FolderPlus size={15} />
          </button>
        </div>
        {newName !== null && (
          <div className="rb-new">
            <Folder size={14} />
            <input className="sim-input" autoFocus value={newName} placeholder="New folder name"
              aria-label="New folder name" onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') makeFolder()
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  setNewName(null)
                }
              }} />
            <button type="button" className="btn btn-small" onClick={makeFolder}>Create</button>
          </div>
        )}
        <div className="rb-list">
          {renderEntries()}
          {listing?.truncated && <p className="muted rb-empty">Only the first 2000 entries are shown.</p>}
        </div>
        {error && <p className="shape-error">{error}</p>}
        <div className="rb-foot">
          <span className="mono muted rb-here">{here || ''}</span>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" data-tour="hpc-rb-use" disabled={!here || loading} onClick={() => onPick(here)}>
            Use this folder
          </button>
        </div>
      </div>
    </div>
  )
}
