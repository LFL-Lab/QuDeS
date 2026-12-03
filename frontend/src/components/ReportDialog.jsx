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

/** Where the report and its files go, in a sentence, from the preview. */
function destinationText(p) {
  const issue = `The Issue is opened in ${p.issues_repo} (${p.issues_private ? 'private' : 'public: anyone can read it'}).`
  if (p.upload) return `${issue} ${p.files.length + p.more_files} file(s), ${formatBytes(p.bytes)}, are uploaded to the private repository ${p.attachments_repo}.`
  return `${issue} No files are uploaded: any attachments stay on this computer${p.attachments_repo ? ` (${p.attachments_repo} is not private)` : ''}.`
}

/**
 * The review of a saved report: what exactly is sent and where, and the buttons to send it, keep it or delete it.
 * Nothing leaves the computer until "Send" is pressed, and the backend sends only what this preview showed.
 *
 * @param {object} props
 * @param {string} props.id The report's id.
 * @param {() => void} props.onDone Called after it was sent or deleted.
 */
export function ReportReview({ id, onDone }) {
  const [p, setP] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let stop = false
    let timer
    const load = () =>
      api.reports
        .preview(id)
        .then((res) => {
          if (stop) return
          setP(res)
          if (res.status === 'preparing') timer = setTimeout(load, 1000)
        })
        .catch((e) => !stop && setError(e.message))
    load()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [id])

  async function act(work) {
    setBusy(true)
    setError(null)
    try {
      await work()
      onDone()
    } catch (e) {
      setError(e.message)
      api.reports.preview(id).then(setP).catch(() => {})
    }
    setBusy(false)
  }

  const hidden = p?.redactions ? Object.entries(p.redactions) : []
  return (
    <div className="rpt-review" data-testid="rpt-review">
      {!p && <p className="muted"><Loader2 size={14} className="spin" /> Preparing the preview…</p>}
      {p && !p.ready && <p className="muted" role="status">Not ready to send: {p.reason}</p>}
      {p?.ready && (
        <>
          <p className="rpt-dest">{destinationText(p)}</p>
          {hidden.length > 0 && (
            <p className="muted">
              Credentials replaced by [REDACTED]: {hidden.map(([where, n]) => `${where} (${n})`).join(', ')}.
            </p>
          )}
          <div className="rpt-field">
            <span>Issue title</span>
            <pre className="rpt-pre">{p.title}</pre>
          </div>
          <div className="rpt-field">
            <span>Issue text, exactly as sent</span>
            <pre className="rpt-pre rpt-body-pre">{p.body}</pre>
          </div>
          {p.upload && (
            <details className="rpt-field">
              <summary>Files uploaded ({p.files.length + p.more_files})</summary>
              <ul className="rpt-files">
                {p.files.map(([name, bytes]) => (
                  <li key={name}>
                    {name} <span className="muted">{formatBytes(bytes)}</span>
                  </li>
                ))}
                {p.more_files > 0 && <li className="muted">and {p.more_files} more</li>}
              </ul>
            </details>
          )}
        </>
      )}
      {error && (
        <p className="rpt-err" role="alert">
          {error}
        </p>
      )}
      <div className="rpt-row">
        <button type="button" className="btn" disabled={busy} onClick={() => act(() => api.reports.remove(id))}>
          Delete report
        </button>
        <span className="rpt-spacer" />
        <button type="button" className="btn" disabled={busy} onClick={onDone}>
          Keep on this computer
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !p?.ready}
          onClick={() => act(() => api.reports.send(id, p.fingerprint))}
        >
          {busy && <Loader2 size={14} className="spin" />} Send to GitHub
        </button>
      </div>
    </div>
  )
}

/**
 * The Report a bug and Request a feature dialog of the sidebar.
 *
 * It asks who, which project and what happened, and takes the files and folders a developer needs to reproduce it.
 * They are picked with the computer's own file dialogs and copied into the report. An item over 1 GB (an aedtresults
 * folder, say) is left out unless the user ticks "Include anyway". Submit saves the report on this computer and shows
 * its review (ReportReview); it goes to GitHub only when the user sends it from there. A report kept for later is
 * reviewed from the queue line. An approved report that could not go out yet is retried by the backend; "Sync now"
 * asks it to try again.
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
  // The report under review: the one just saved, or one picked from the queue.
  const [reviewId, setReviewId] = useState(null)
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
      setReviewId(saved.id)
      refreshQueue()
    })

  function reviewed() {
    setReviewId(null)
    refreshQueue()
  }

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

  const waiting = queue ? queue.reports.filter((r) => r.status !== 'synced' && r.status !== 'review') : []
  const toReview = queue ? queue.reports.filter((r) => r.status === 'review') : []

  return (
    <div className="rpt-backdrop" role="dialog" aria-modal="true" aria-label={text.title}>
      <div className="rpt-dialog">
        <header className="rpt-head">
          <h2>{text.title}</h2>
          <button type="button" className="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        {reviewId ? (
          <div className="rpt-body">
            {sent?.id === reviewId && (
              <p className="rpt-ok" role="status" data-testid="rpt-sent">
                <CheckCircle2 size={16} /> Saved on this computer, with a copy of {sent.items} attached item
                {sent.items === 1 ? '' : 's'} ({formatBytes(sent.bytes)}). Nothing has been sent: check below what would
                be sent and where, then send it or keep it here.
              </p>
            )}
            <ReportReview id={reviewId} onDone={reviewed} />
          </div>
        ) : sent ? (
          <div className="rpt-body" data-testid="rpt-done">
            <p className="rpt-ok" role="status">
              <CheckCircle2 size={16} /> Done. Reports you kept stay on this computer; review them from the line below.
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
          {queue && toReview.length > 0 && !reviewId && (
            <span className="rpt-queue" data-testid="rpt-to-review">
              {toReview.length} report{toReview.length === 1 ? '' : 's'} saved here, not sent
              <button type="button" className="btn" onClick={() => setReviewId(toReview[toReview.length - 1].id)}>
                Review
              </button>
            </span>
          )}
          <span className="rpt-spacer" />
          {sent || reviewId ? (
            !reviewId && (
              <button type="button" className="btn btn-primary" onClick={onClose}>
                Close
              </button>
            )
          ) : (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={send} disabled={!canSend}>
                {busy === 'sending' && <Loader2 size={14} className="spin" />} Save and review
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  )
}
