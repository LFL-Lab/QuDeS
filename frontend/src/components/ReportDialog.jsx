import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, FilePlus2, FolderPlus, Loader2, RefreshCw, X } from 'lucide-react'
import { api } from '../api/client.js'
import './Dialog.css'
import { formatBytes } from '../utils/formatBytes.js'

// The reporter's name and project are remembered in this browser between reports.
const NAME_KEY = 'qudes.report.name'
const PROJECT_KEY = 'qudes.report.project'
const TEXT = {
  bug: { title: 'Report a bug', hint: 'What went wrong, what you did, what you expected.' },
  feature: { title: 'Request a feature', hint: 'What you would like the app to do, and why.' },
}

function remembered(key) {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

function remember(key, value) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // A private window or blocked storage: the value is simply not remembered.
  }
}

/** The paths a file dialog returned: several, one, or none when it was canceled. */
function pickedPaths(picked) {
  if (picked.paths) return picked.paths
  if (picked.path) return [picked.path]
  return []
}

/** What an attached item is: a folder with its file count or a file, with its size, or "not found". */
function itemSummary(item) {
  if (item.link) return 'a link: not attached (add the file or folder it points to)'
  if (!item.exists) return 'not found'
  const what = item.is_dir ? `folder, ${item.files} files` : 'file'
  const links = item.skipped_links ? `; ${item.skipped_links} link${item.skipped_links === 1 ? '' : 's'} inside left out` : ''
  return `${what}, ${formatBytes(item.bytes)}${links}`
}

/** Why the waiting reports are not sent yet, after a colon, or an ellipsis when the reason is not known. */
function waitingReason(queue, waiting) {
  if (queue.sync.reason) return `: ${queue.sync.reason}`
  if (waiting[0].error) return `: ${waiting[0].error}`
  return '…'
}

/**
 * The Report a bug and Request a feature dialog of the sidebar.
 *
 * It asks who, which project and what happened, and takes the files and folders a developer needs to reproduce it.
 * They are picked with the computer's own file dialogs and copied into the report. An item over 1 GB (an aedtresults
 * folder, say) is left out unless the user ticks "Include anyway". The backend keeps the report in a local queue and
 * sends it to GitHub by itself; "Sync now" only asks it to try again.
 *
 * @param {object} props
 * @param {'bug'|'feature'} props.kind Which of the two the dialog is.
 * @param {() => void} props.onClose Closes the dialog.
 */
export default function ReportDialog({ kind, onClose }) {
  const text = TEXT[kind] || TEXT.bug
  const [name, setName] = useState(() => remembered(NAME_KEY))
  const [project, setProject] = useState(() => remembered(PROJECT_KEY))
  const [description, setDescription] = useState('')
  // The inspect() results, each with `include`: for a large item, the user's decision.
  const [items, setItems] = useState([])
  // What the dialog is waiting for: 'picking', 'sending' or null.
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  const [sent, setSent] = useState(null)
  const [queue, setQueue] = useState(null)
  const [syncing, setSyncing] = useState(false)

  function refreshQueue() {
    return api.reports
      .list()
      .then(setQueue)
      .catch(() => {})
  }

  useEffect(() => {
    refreshQueue()
  }, [])

  // Picking files and sending: the buttons wait while `work` runs, and what went wrong is shown under the form.
  async function whileBusy(kind, work) {
    setBusy(kind)
    setError(null)
    try {
      await work()
    } catch (e) {
      setError(e.message)
    }
    setBusy(null)
  }

  const add = (pickFn) =>
    whileBusy('picking', async () => {
      const picked = await pickFn()
      const paths = pickedPaths(picked).filter((p) => !items.some((i) => i.path === p))
      if (paths.length) {
        const { items: info } = await api.reports.inspect(paths)
        setItems((cur) => [...cur, ...info.map((i) => ({ ...i, include: !i.large }))])
      }
    })

  function setInclude(path, include) {
    setItems((cur) => cur.map((i) => (i.path === path ? { ...i, include } : i)))
  }

  const included = items.filter((i) => i.exists && !i.link && i.include)
  const leftOut = items.filter((i) => i.large && !i.include)
  const canSend = name.trim() && description.trim() && busy === null

  const send = () =>
    whileBusy('sending', async () => {
      remember(NAME_KEY, name.trim())
      remember(PROJECT_KEY, project.trim())
      const saved = await api.reports.create({
        kind,
        name: name.trim(),
        project: project.trim(),
        description,
        items: included.map((i) => ({ path: i.path, include_large: i.large })),
        page: window.location.pathname,
      })
      setSent(saved)
      refreshQueue()
    })

  async function syncNow() {
    setSyncing(true)
    try {
      await api.reports.sync()
    } catch (e) {
      setError(e.message)
    }
    await refreshQueue()
    setSyncing(false)
  }

  const waiting = queue ? queue.reports.filter((r) => r.status !== 'synced') : []

  return (
    <div className="rpt-backdrop" role="dialog" aria-modal="true" aria-label={text.title}>
      <div className="rpt-dialog">
        <header className="rpt-head">
          <h2>{text.title}</h2>
          <button type="button" className="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        {sent ? (
          <div className="rpt-body" data-testid="rpt-sent">
            <p className="rpt-ok" role="status">
              <CheckCircle2 size={16} /> {queue?.sync?.repo ? `Saved. It is sent to ${queue.sync.repo} on GitHub automatically; nothing more to do.` : 'Saved on this computer. No GitHub repository is set for reports (site.json reports.repo), so it stays here.'}
            </p>
            <p className="muted">
              The report and a copy of {sent.items} attached item{sent.items === 1 ? '' : 's'} ({formatBytes(sent.bytes)}) are
              kept on this computer until they are sent. Copying large folders can take a moment in the background.
            </p>
          </div>
        ) : (
          <div className="rpt-body">
            <label className="rpt-field">
              <span>Name of user</span>
              <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
            </label>
            <label className="rpt-field">
              <span>Related project name</span>
              <input value={project} onChange={(e) => setProject(e.target.value)} placeholder="e.g. my_chip" />
            </label>
            <label className="rpt-field">
              <span>Description</span>
              <textarea
                rows={10}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={text.hint}
              />
            </label>

            <div className="rpt-field">
              <span>Related files / folders</span>
              <div className="rpt-row">
                <button type="button" className="btn" disabled={busy !== null} onClick={() => add(() => api.reports.pickFiles())}>
                  {busy === 'picking' ? <Loader2 size={16} className="spin" /> : <FilePlus2 size={16} />} Add files…
                </button>
                <button type="button" className="btn" disabled={busy !== null} onClick={() => add(() => api.reports.pickFolder())}>
                  <FolderPlus size={16} /> Add folder…
                </button>
                <span className="muted">Copied into the report so a developer can reproduce the problem.</span>
              </div>
              {items.length > 0 && (
                <ul className="rpt-items" aria-label="Attached items">
                  {items.map((i) => (
                    <li key={i.path} className={i.large ? 'rpt-item rpt-large' : 'rpt-item'}>
                      <div className="rpt-item-main">
                        <strong>{i.name || i.path}</strong>
                        <span className="muted">
                          {itemSummary(i)}
                        </span>
                        <span className="rpt-path muted">{i.path}</span>
                        <button
                          type="button"
                          className="btn-icon"
                          aria-label={`Remove ${i.name}`}
                          onClick={() => setItems((cur) => cur.filter((x) => x.path !== i.path))}
                        >
                          <X size={14} />
                        </button>
                      </div>
                      {i.large && (
                        <div className="rpt-warn">
                          <AlertTriangle size={14} /> Over 1 GB
                          {i.big_children.length > 0 &&
                            ` (${i.big_children.map((c) => `${c.name}: ${formatBytes(c.bytes)}`).join(', ')})`}
                          . Uploading takes a while and it is skipped unless you include it.
                          <label>
                            <input
                              type="checkbox"
                              checked={i.include}
                              onChange={(e) => setInclude(i.path, e.target.checked)}
                            />{' '}
                            Include anyway
                          </label>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {leftOut.length > 0 && (
                <p className="muted">
                  Not included: {leftOut.map((i) => i.name).join(', ')} (over 1 GB; tick "Include anyway" to add).
                </p>
              )}
            </div>
            {error && (
              <p className="rpt-err" role="alert">
                {error}
              </p>
            )}
          </div>
        )}

        <footer className="rpt-foot">
          {queue && waiting.length > 0 && (
            <span className="rpt-queue" data-testid="rpt-queue">
              {waiting.length} report{waiting.length === 1 ? '' : 's'} waiting to be sent
              {waitingReason(queue, waiting)}
              <button type="button" className="btn" onClick={syncNow} disabled={syncing}>
                {syncing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} Sync now
              </button>
            </span>
          )}
          <span className="rpt-spacer" />
          {sent ? (
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Close
            </button>
          ) : (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={send} disabled={!canSend}>
                {busy === 'sending' && <Loader2 size={14} className="spin" />} Submit
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  )
}
