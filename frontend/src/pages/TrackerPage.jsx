import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Clock, Download, FolderOpen, Loader2, Pin, PinOff, RefreshCw, Save, Sparkles, Trash2, X } from 'lucide-react'
import { api } from '../api/client.js'
import { visibleInterval } from '../utils/visibleInterval.js'
import { statusLabel } from '../utils/statusLabel.js'
import { apiErrorText } from '../api/errors.js'
import { SaveDialog, bytes } from '../components/SaveSimulation.jsx'
import './Design.css'
import './TrackerPage.css'

const UNSAVED = '__unsaved__'
const ALL_SAVED = '__saved__'
const STATUS_LABEL = { running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Canceled', interrupted: 'Interrupted' }

// How long the backend keeps an unsaved run, in days, when it does not say.
const UNSAVED_RETENTION_DAYS = 30
const SECONDS_PER_DAY = 86400
const MS_PER_DAY = 86400000
// Background refresh while a run goes or a save copies files (ms).
const REFRESH_INTERVAL_MS = 4000
// Refresh of a saved simulation's copy progress (ms).
const COPY_PROGRESS_INTERVAL_MS = 1500
// Characters of a failed run's first error line shown in the list.
const ERROR_PREVIEW_CHARS = 90

/**
 * A badge on a run the sidebar assistant started through its tools (services/actor.py). Its inputs and outputs are
 * kept like any other run's.
 */
function ByAssistant({ rec }) {
  if (rec?.actor !== 'assistant') return null
  return (
    <span className="trk-actor" title="Run by the sidebar assistant through the app's tools">
      <Sparkles size={11} aria-hidden="true" /> Assistant
    </span>
  )
}

const STATUS_CLASS = { running: 'status-warn', done: 'status-ok', failed: 'status-error', cancelled: '', interrupted: 'status-error' }
const STATE_LABEL = { copying: 'Copying files', done: 'Saved', failed: 'Copy failed' }
const FROM_LABEL = {
  simulate: 'the design loaded in Simulate',
  'design-doc': 'the Design tab document',
  gdsfab: 'the layout open in GDS 4 Fab',
  pinned: 'the pinned design',
  none: 'no design was known',
}

/**
 * A local date and time as 'YYYY-MM-DD HH:MM'.
 *
 * @param {number} t Seconds since the epoch.
 * @returns {string} '' when there is no time.
 */
export function when(t) {
  if (!t) return ''
  const d = new Date(t * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * A run time in the unit that reads best: ms, s, min and s, or h and min.
 *
 * @param {number|null} s The time in seconds.
 * @returns {string} '' when there is no time.
 */
export function duration(s) {
  if (s == null) return ''
  if (s < 1) return `${Math.round(s * 1000)} ms`
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`
  const whole = Math.round(s)
  if (whole < 3600) return `${Math.floor(whole / 60)} min ${whole % 60} s`
  const minutes = Math.round(whole / 60)
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

const daysLeft = (t) => Math.max(0, Math.ceil((t * 1000 - Date.now()) / MS_PER_DAY))

/** A value for display: a number to five significant figures, in exponent form when very large or small. */
function num(v) {
  if (typeof v !== 'number') return String(v)
  if (Math.abs(v) >= 1e4 || (v !== 0 && Math.abs(v) < 1e-3)) return v.toExponential(3)
  return +v.toPrecision(5)
}

const shortKey = (k) => k.split('.').slice(-2).join('.')

/** A table cell's value for display; empty for a missing value. */
function cellText(value) {
  if (value == null) return ''
  if (typeof value === 'number') return num(value)
  return String(value)
}

/** The badge class of a saved simulation's copy state. */
function stateClass(state) {
  if (state === 'failed') return 'status-error'
  if (state === 'copying') return 'status-warn'
  return 'status-ok'
}

/** The heading of the list for the view picked on the left. */
function viewTitle(view) {
  if (view === UNSAVED) return 'Unsaved runs'
  if (view === ALL_SAVED) return 'All saved simulations'
  return view
}

function download(name, data) {
  const blob = new Blob([typeof data === 'string' ? data : JSON.stringify(data, null, 1)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

function Json({ label, value, open = false }) {
  if (value == null) return null
  return (
    <details className="trk-json" open={open}>
      <summary>{label}</summary>
      <pre>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>
    </details>
  )
}

/** A text kept with the run, shown on demand and saved to a file. */
function Shown({ label, load, file }) {
  const [text, setText] = useState(null)
  const [err, setErr] = useState(null)
  const toggle = () => {
    if (text != null) {
      setText(null)
      return
    }
    load().then(setText, (e) => setErr(apiErrorText(e)))
  }
  return (
    <div className="trk-snap">
      <button type="button" className="btn btn-small" onClick={toggle}>{text != null ? `Hide ${label}` : `Show ${label}`}</button>
      {text != null && <button type="button" className="btn btn-small" onClick={() => download(file, text)}><Download size={14} /> Save</button>}
      {err && <span className="trk-error">{err}</span>}
      {text != null && <pre>{text}</pre>}
    </div>
  )
}

const snapText = (s) => (s.kind === 'text' ? s.value : JSON.stringify(s.value, null, 2))

function Reveal({ path, onError }) {
  return (
    <button type="button" className="btn btn-small btn-icon" title="Show in the file manager" aria-label={`Show ${path}`}
      onClick={() => api.sim.reveal(path).catch((e) => onError(apiErrorText(e)))}><FolderOpen size={14} /></button>
  )
}

function Panel({ title, onClose, children, label }) {
  return (
    <aside className="trk-detail" aria-label={label}>
      <div className="trk-detail-head">
        <h2>{title}</h2>
        <button type="button" className="btn btn-small btn-icon" onClick={onClose} aria-label="Close the details"><X size={14} /></button>
      </div>
      {children}
    </aside>
  )
}

/**
 * The details of an unsaved run.
 *
 * `status` is the run's status in the list, which is polled while something runs. When it changes (running to done)
 * the details are read again, so a run that finishes while its panel is open shows its results.
 */
function RunDetail({ id, status, retentionDays, onClose, onChanged, onSave }) {
  const [rec, setRec] = useState(null)
  const [err, setErr] = useState(null)
  useEffect(() => {
    let live = true
    api.tracker.run(id).then(
      (r) => {
        if (live) setRec(r)
      },
      (e) => {
        if (live) setErr(apiErrorText(e))
      },
    )
    return () => {
      live = false
    }
  }, [id, status])
  const remove = async () => {
    if (!window.confirm('Delete this unsaved run now? Its files on disk are not touched.')) return
    try {
      await api.tracker.removeRun(id)
      onChanged(true)
    } catch (e) {
      setErr(apiErrorText(e))
    }
  }
  if (!rec) {
    return <Panel title="Run" onClose={onClose} label="Run details">{err ? <p className="trk-error">{err}</p> : <p className="muted"><Loader2 size={14} className="spin" /> Reading…</p>}</Panel>
  }
  const d = rec.design || {}
  return (
    <Panel title={rec.label} onClose={onClose} label="Run details">
      <dl className="trk-meta">
        <dt>Status</dt>
        <dd><span className={`status-badge ${STATUS_CLASS[rec.status] || ''}`}>{STATUS_LABEL[rec.status] || rec.status}</span></dd>
        <dt>Started</dt>
        <dd>{when(rec.started_at)}</dd>
        <dt>Run by</dt>
        <dd>{rec.actor === 'assistant' ? <ByAssistant rec={rec} /> : 'You'}</dd>
        <dt>Took</dt>
        <dd>{duration(rec.elapsed_s) || '—'}</dd>
        <dt>Design</dt>
        <dd>
          {d.name}{d.chip ? ` · chip ${d.chip}` : ''}{d.cell ? ` · cell ${d.cell}` : ''}<span className="muted">, from {FROM_LABEL[d.from] || d.from}</span>
          {(d.script || d.file) && <div className="trk-path">{d.script || d.file}</div>}
        </dd>
        <dt>Kept until</dt>
        <dd>{when(rec.started_at + (retentionDays ?? UNSAVED_RETENTION_DAYS) * SECONDS_PER_DAY)} <span className="muted">unless saved</span></dd>
        {rec.saved?.length > 0 && (<><dt>Saved</dt><dd>{rec.saved.map((s) => `${s.design} (${s.mode})`).join(', ')}</dd></>)}
      </dl>
      {rec.error && <pre className="trk-error-box">{rec.error}</pre>}
      <div className="trk-row">
        <button type="button" className="btn btn-small btn-primary" onClick={() => onSave(id)}><Save size={14} /> Save simulation results…</button>
        <button type="button" className="btn btn-small btn-danger" onClick={remove}><Trash2 size={14} /> Delete</button>
      </div>
      {err && <p className="trk-error">{err}</p>}
      {rec.raw_files?.length > 0 && (
        <>
          <h3>Files it made</h3>
          <ul className="trk-files">
            {rec.raw_files.map((f) => <li key={f}><Reveal path={f} onError={setErr} /><span className="trk-path">{f}</span></li>)}
          </ul>
        </>
      )}
      {(rec.snapshots?.doc || rec.snapshots?.script) && (
        <>
          <h3>As it was when it ran</h3>
          {rec.snapshots.doc && <Shown label="the document" file="document.json" load={() => api.tracker.snapshot(rec.snapshots.doc).then(snapText)} />}
          {rec.snapshots.script && <Shown label="the Simulate script" file="script.py" load={() => api.tracker.snapshot(rec.snapshots.script).then(snapText)} />}
        </>
      )}
      <h3>Settings and results</h3>
      <Json label="Inputs" value={rec.inputs} />
      <Json label="Results (summary)" value={rec.outputs} open={rec.status === 'done'} />
    </Panel>
  )
}

/** A kept result: a number, a text, an array, a matrix `{ rows, cols, values }` or a table `{ columns, rows }`. */
function ResultValue({ r, v }) {
  if (r.type === 'file') return <span className="muted">file · {r.preview}</span>
  if (r.type === 'matrix' && v?.values) {
    return (
      <table className="trk-matrix">
        <thead><tr><th />{v.cols.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{v.values.map((row, i) => <tr key={v.rows[i]}><th>{v.rows[i]}</th>{row.map((x, j) => <td key={v.cols[j]}>{x == null ? '' : num(x)}</td>)}</tr>)}</tbody>
      </table>
    )
  }
  if (r.type === 'table' && v?.rows) {
    return (
      <table className="trk-matrix">
        <thead><tr>{v.columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{v.rows.map((row, i) => <tr key={i}>{v.columns.map((c) => <td key={c}>{cellText(row[c])}</td>)}</tr>)}</tbody>
      </table>
    )
  }
  if (r.type === 'array') return <details><summary>{r.preview}</summary><pre>{JSON.stringify(v)}</pre></details>
  if (typeof v === 'number') return num(v)
  if (v == null) return r.preview
  if (typeof v === 'string') return v
  return JSON.stringify(v)
}

/** The details of a saved simulation, with its title, notes and design editable. */
function SavedDetail({ id, designs, onClose, onChanged }) {
  const [e, setE] = useState(null)
  const [err, setErr] = useState(null)
  const [title, setTitle] = useState('')
  const [notes, setNotes] = useState('')
  const [move, setMove] = useState('')
  const load = useCallback(() => api.tracker.savedOne(id).then((x) => {
    setE(x)
    setTitle(x.title || '')
    setNotes(x.notes || '')
  }, (x) => setErr(apiErrorText(x))), [id])
  useEffect(() => {
    load()
  }, [load])
  useEffect(() => {
    if (e?.state !== 'copying') return undefined
    return visibleInterval(() => api.tracker.savedOne(id).then(setE, () => {}), COPY_PROGRESS_INTERVAL_MS)
  }, [e?.state, id])
  const patch = async (fields) => {
    try {
      const x = await api.tracker.updateSaved(id, fields)
      setE(x)
      onChanged()
    } catch (x) {
      setErr(apiErrorText(x))
    }
  }
  const remove = async () => {
    const what = e.mode === 'full' ? 'the saved simulation and its copied files' : 'the saved results'
    if (!window.confirm(`Delete ${what} for good? This cannot be undone. (The run's own files where it ran are not touched.)`)) return
    try {
      await api.tracker.removeSaved(id)
      onChanged(true)
    } catch (x) {
      setErr(apiErrorText(x))
    }
  }
  if (!e) {
    return <Panel title="Saved simulation" onClose={onClose} label="Saved simulation">{err ? <p className="trk-error">{err}</p> : <p className="muted"><Loader2 size={14} className="spin" /> Reading…</p>}</Panel>
  }
  const values = e.result_values || {}
  return (
    <Panel title={e.title} onClose={onClose} label="Saved simulation">
      <dl className="trk-meta">
        <dt>Kept</dt>
        <dd>
          <span className={`trk-mode trk-mode-${e.mode}`}>{e.mode === 'full' ? 'Full' : 'Results only'}</span>{' '}
          <span className={`status-badge ${stateClass(e.state)}`}>{STATE_LABEL[e.state]}</span>
          {e.state === 'copying' && <span className="muted"> {bytes(e.copied_bytes)} of {bytes(e.total_bytes)}</span>}
          {e.state !== 'copying' && e.total_bytes > 0 && <span className="muted"> · {bytes(e.total_bytes)} of files</span>}
        </dd>
        <dt>Design</dt>
        <dd>{e.design}</dd>
        <dt>Run</dt>
        <dd>{e.run?.label} <span className="muted">· {when(e.run?.started_at)} · {duration(e.run?.elapsed_s)} · {statusLabel(e.run?.status)}</span></dd>
        <dt>Saved</dt>
        <dd>{when(e.saved_at)}</dd>
        <dt>Folder</dt>
        <dd className="trk-files-inline"><Reveal path={e.folder} onError={setErr} /><span className="trk-path">{e.folder}</span></dd>
      </dl>
      {e.error && <pre className="trk-error-box">{e.error}</pre>}
      {e.run?.error && <pre className="trk-error-box">{e.run.error}</pre>}
      <label className="trk-field">
        Title
        <input value={title} onChange={(x) => setTitle(x.target.value)} onBlur={() => {
          if (title !== e.title) patch({ title })
        }} />
      </label>
      <label className="trk-field">
        Notes
        <textarea value={notes} rows={3} placeholder="What it was for, what it showed…" onChange={(x) => setNotes(x.target.value)}
          onBlur={() => {
            if (notes !== (e.notes || '')) patch({ notes })
          }} />
      </label>
      <div className="trk-row">
        <input className="trk-move" value={move} list="trk-design-names" placeholder="File under another design…" aria-label="Move to design"
          onChange={(x) => setMove(x.target.value)} />
        <button type="button" className="btn btn-small" disabled={!move.trim()} onClick={() => patch({ design: move.trim() }).then(() => setMove(''))}>Move</button>
        <datalist id="trk-design-names">{designs.map((d) => <option key={d} value={d} />)}</datalist>
        <button type="button" className="btn btn-small btn-danger" onClick={remove} disabled={e.state === 'copying'}><Trash2 size={14} /> Delete</button>
      </div>
      {err && <p className="trk-error">{err}</p>}
      <h3>Key results</h3>
      {e.results?.length ? (
        <table className="trk-kv">
          <tbody>
            {e.results.map((r) => (r.type === 'matrix' || r.type === 'table') ? (
              <tr key={r.key}>
                <td colSpan={2} className="trk-kv-block">
                  <div className="trk-kv-named">{r.defined ? r.label : r.key}{r.unit && <span className="muted"> ({r.unit})</span>}</div>
                  <div className="trk-kv-scroll"><ResultValue r={r} v={values[r.key]} /></div>
                </td>
              </tr>
            ) : (
              <tr key={r.key}>
                <th className={r.defined ? 'trk-kv-named' : undefined}>{r.type === 'file' || r.defined ? r.label : r.key}</th>
                <td>
                  <ResultValue r={r} v={values[r.key]} />{r.unit && r.type !== 'file' && <span className="muted"> {r.unit}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <p className="muted">No key results were ticked.</p>}
      {e.files?.length > 0 && (
        <>
          <h3>{e.mode === 'full' ? 'Files copied' : 'Result files'}</h3>
          <ul className="trk-files">
            {e.files.map((f) => (
              <li key={f.dest}><Reveal path={`${e.folder}/${f.dest}`} onError={setErr} /><span className="trk-path">{f.dest}</span><span className="muted trk-path"> from {f.src}</span></li>
            ))}
          </ul>
        </>
      )}
      {e.snapshots?.length > 0 && (
        <>
          <h3>The design as it was</h3>
          {e.snapshots.map((n) => <Shown key={n} label={n === 'script.py' ? 'the Simulate script' : 'the document'} file={n} load={() => api.tracker.savedFile(id, n).then((r) => r.text)} />)}
        </>
      )}
      <h3>Settings</h3>
      <Json label="Inputs" value={e.inputs} />
    </Panel>
  )
}

/**
 * The Simulation Tracker (backend services/tracker), in two tiers.
 *
 * Unsaved holds every simulation run the app made (schematic analyses, fast estimates, AEDT and Palace solves,
 * meshing, post-processing), each recorded on its own and kept 30 days. A run can be saved from here or from its own
 * page.
 *
 * Saved holds the runs saved for a design with "Save simulation results", kept for good. A save is either full (every
 * file copied) or results only (the settings, the design as it was, and the key results ticked).
 *
 * A `?saved=<id>` link, as a Save dialog gives, opens that saved simulation.
 *
 * @returns {JSX.Element}
 */
export default function TrackerPage() {
  const [params, setParams] = useSearchParams()
  const [info, setInfo] = useState(null)
  const [view, setView] = useState(params.get('saved') ? ALL_SAVED : UNSAVED)
  const [runs, setRuns] = useState([])
  const [saved, setSaved] = useState([])
  const [category, setCategory] = useState('')
  const [status, setStatus] = useState('')
  // '' for anyone, 'assistant' or 'user'.
  const [runBy, setRunBy] = useState('')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(params.get('saved') ? { saved: params.get('saved') } : null)
  // The run id the Save dialog is for.
  const [saving, setSaving] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [pinName, setPinName] = useState('')

  // A quiet refresh is the background poll while something runs. It does not spin the Refresh button, skips a tick
  // while the last one is still out, and keeps a list that did not change as the same object so the tables do not
  // re-render.
  const inFlight = useRef(false)
  const refresh = useCallback(async (quiet = false) => {
    if (quiet && inFlight.current) return
    inFlight.current = true
    if (!quiet) setBusy(true)
    try {
      const [i, r, s] = await Promise.all([api.tracker.designs(), api.tracker.runs(), api.tracker.saved()])
      const keep = (next) => (prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next)
      setInfo(keep(i))
      setRuns(keep(r))
      setSaved(keep(s))
      setError(null)
    } catch (e) {
      setError(apiErrorText(e))
    } finally {
      inFlight.current = false
      if (!quiet) setBusy(false)
    }
  }, [])
  useEffect(() => {
    refresh()
  }, [refresh])
  const going = runs.some((r) => r.status === 'running') || saved.some((s) => s.state === 'copying')
  useEffect(() => {
    if (!going) return undefined
    return visibleInterval(() => refresh(true), REFRESH_INTERVAL_MS)
  }, [going, refresh])
  // A Save dialog's link (?saved=<id>) opens that saved simulation, on first mount or while already here; the
  // parameter is then cleared so the address does not keep re-opening it.
  const linked = params.get('saved')
  useEffect(() => {
    if (!linked) return
    setView(ALL_SAVED)
    setCategory('')
    setOpen({ saved: linked })
    setParams({}, { replace: true })
  }, [linked, setParams])

  const categories = info?.categories || {}
  const designNames = useMemo(() => {
    const names = new Set([...(info?.designs || []).map((d) => d.name), ...(info?.run_designs || [])])
    return [...names].filter((n) => n !== 'Unassigned')
  }, [info])
  const q = query.trim().toLowerCase()
  const hit = (...xs) => !q || xs.some((s) => s && String(s).toLowerCase().includes(q))
  const inView = (s) => view === ALL_SAVED || s.design.toLowerCase() === view.toLowerCase()
  const runMatches = (r) => {
    if (category && r.category !== category) return false
    if (status && r.status !== status) return false
    if (runBy && (r.actor === 'assistant') !== (runBy === 'assistant')) return false
    return hit(r.label, r.kind, r.design?.name, r.design?.chip)
  }
  const savedMatches = (s) => {
    if (!inView(s)) return false
    if (category && s.run?.category !== category) return false
    return hit(s.title, s.notes, s.run?.label, s.run?.kind, s.design)
  }
  const shownRuns = runs.filter(runMatches)
  const shownSaved = saved.filter(savedMatches)
  const countsOf = (xs, cat) => xs.reduce((c, x) => ({ ...c, [cat(x)]: (c[cat(x)] || 0) + 1 }), {})
  let counts
  if (view === UNSAVED) counts = countsOf(runs, (r) => r.category)
  else counts = countsOf(saved.filter(inView), (s) => s.run?.category)

  const pick = (v) => {
    setView(v)
    setOpen(null)
    setCategory('')
  }
  const pin = async (name) => {
    try {
      const out = await api.tracker.pin(name)
      setInfo((i) => ({ ...i, pinned: out.pinned }))
      setPinName('')
    } catch (e) {
      setError(apiErrorText(e))
    }
  }
  const closed = (gone) => {
    if (gone) setOpen(null)
    refresh()
  }

  return (
    <div className="trk-page">
      <aside className="trk-designs" aria-label="Designs">
        <h1>Simulation Tracker</h1>
        <ul>
          <li>
            <button type="button" className={`trk-design${view === UNSAVED ? ' active' : ''}`} onClick={() => pick(UNSAVED)}>
              <span className="trk-design-name"><Clock size={13} /> Unsaved runs {info?.running > 0 && <Loader2 size={12} className="spin" aria-label="running" />}</span>
              <span className="trk-design-count">{info?.unsaved ?? ''}</span>
              <span className="trk-design-last muted">every run, kept {info?.retention_days ?? UNSAVED_RETENTION_DAYS} days</span>
            </button>
          </li>
        </ul>
        <h3 className="trk-side-head">Saved, by design</h3>
        <ul>
          <li>
            <button type="button" className={`trk-design${view === ALL_SAVED ? ' active' : ''}`} onClick={() => pick(ALL_SAVED)}>
              <span className="trk-design-name">All saved</span>
              <span className="trk-design-count">{saved.length}</span>
            </button>
          </li>
          {(info?.designs || []).map((d) => (
            <li key={d.name}>
              <button type="button" className={`trk-design${view.toLowerCase() === d.name.toLowerCase() ? ' active' : ''}`} onClick={() => pick(d.name)}>
                <span className="trk-design-name">{info?.pinned === d.name && <Pin size={12} aria-label="pinned" />} {d.name}</span>
                <span className="trk-design-count">{d.saved}</span>
                <span className="trk-design-last muted">last saved {when(d.last_at)}</span>
              </button>
            </li>
          ))}
          {info && !info.designs.length && <li className="muted trk-none">Nothing saved yet: use “Save simulation results” by a run, or on an unsaved run here.</li>}
        </ul>
        <div className="trk-pin">
          <h3>Pinned design</h3>
          <p className="muted">Runs that name no design of their own (a schematic, a file picked in a module) are suggested for it when saved.</p>
          {info?.pinned ? (
            <button type="button" className="btn btn-small" onClick={() => pin(null)}><PinOff size={14} /> Unpin {info.pinned}</button>
          ) : (
            <div className="trk-row">
              <input value={pinName} list="trk-pin-names" placeholder="Design name" aria-label="Design to pin"
                onChange={(e) => setPinName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && pinName.trim() && pin(pinName.trim())} />
              <datalist id="trk-pin-names">{designNames.map((n) => <option key={n} value={n} />)}</datalist>
              <button type="button" className="btn btn-small" disabled={!pinName.trim()} onClick={() => pin(pinName.trim())}><Pin size={14} /> Pin</button>
            </div>
          )}
        </div>
      </aside>

      <section className="trk-main">
        <div className="trk-toolbar">
          <h2>{viewTitle(view)}</h2>
          {view === UNSAVED && <p className="muted trk-sub">Every simulation run is recorded here and deleted after {info?.retention_days ?? UNSAVED_RETENTION_DAYS} days unless you save it.</p>}
          <div className="trk-chips" role="group" aria-label="Kind of simulation">
            <button type="button" className={`trk-chip${!category ? ' active' : ''}`} onClick={() => setCategory('')}>All</button>
            {Object.entries(categories).map(([k, label]) => (
              <button key={k} type="button" className={`trk-chip${category === k ? ' active' : ''}`} onClick={() => setCategory(k)} disabled={!counts[k]}>
                {label} <b>{counts[k] || 0}</b>
              </button>
            ))}
          </div>
          <div className="trk-row">
            <input type="search" value={query} placeholder="Search" aria-label="Search" onChange={(e) => setQuery(e.target.value)} />
            {view === UNSAVED && (
              <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
                <option value="">Any status</option>
                {Object.entries(STATUS_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            )}
            {view === UNSAVED && (
              <select value={runBy} onChange={(e) => setRunBy(e.target.value)} aria-label="Run by">
                <option value="">Run by anyone</option>
                <option value="assistant">Run by the assistant</option>
                <option value="user">Run by you</option>
              </select>
            )}
            <button type="button" className="btn btn-small" onClick={() => refresh()} disabled={busy}><RefreshCw size={14} className={busy ? 'spin' : undefined} /> Refresh</button>
          </div>
        </div>
        {error && <p className="trk-error">{error}</p>}
        <div className="trk-body">
          <div className="trk-table-wrap">
            {view === UNSAVED ? (
              shownRuns.length === 0 ? (
                <p className="muted trk-empty">{runs.length ? 'No run matches the filters.' : `No runs in the last ${info?.retention_days ?? UNSAVED_RETENTION_DAYS} days. Simulations run from the Schematic, Simulate, Modules and HPC pages appear here.`}</p>
              ) : (
                <table className="trk-table" aria-label="Unsaved runs">
                  <thead>
                    <tr><th>When</th><th>Run</th><th className="trk-c-extra">Design</th><th>Status</th><th className="trk-c-extra">Took</th><th>Key results</th><th className="trk-c-narrow">Kept</th><th className="trk-c-narrow" aria-label="Save" /></tr>
                  </thead>
                  <tbody>
                    {shownRuns.map((r) => (
                      <tr key={r.id} className={open?.run === r.id ? 'selected' : undefined} onClick={() => setOpen({ run: r.id })} tabIndex={0}
                        onKeyDown={(e) => e.key === 'Enter' && setOpen({ run: r.id })}>
                        <td className="trk-nowrap">{when(r.started_at)}</td>
                        <td><span className={`trk-cat trk-cat-${r.category}`}>{categories[r.category] || r.category}</span> {r.label}{r.design?.chip && <span className="muted"> · {r.design.chip}</span>} <ByAssistant rec={r} /></td>
                        <td className="trk-c-extra">{r.design?.name}</td>
                        <td><span className={`status-badge ${STATUS_CLASS[r.status] || ''}`}>{r.status === 'running' && <Loader2 size={12} className="spin" />}{STATUS_LABEL[r.status] || r.status}</span></td>
                        <td className="trk-nowrap trk-c-extra">{duration(r.elapsed_s)}</td>
                        <td className="trk-headline">
                          {r.status === 'failed' || r.status === 'interrupted'
                            ? <span className="trk-error">{String(r.error || '').split('\n')[0].slice(0, ERROR_PREVIEW_CHARS)}</span>
                            : r.headline?.map((h) => <span key={h.key}><span className="muted">{shortKey(h.key)}</span> {num(h.value)}</span>)}
                        </td>
                        <td className="trk-nowrap muted trk-c-narrow">{r.saved?.length ? 'saved' : `${daysLeft(r.expires_at)} d`}</td>
                        <td className="trk-c-narrow">
                          <button type="button" className="btn btn-small" aria-label={`Save ${r.label}`} title="Save simulation results"
                            onClick={(e) => { e.stopPropagation(); setSaving(r.id) }}><Save size={13} /></button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )
            ) : shownSaved.length === 0 ? (
              <p className="muted trk-empty">{saved.length ? 'Nothing saved matches.' : 'Nothing saved yet.'}</p>
            ) : (
              <table className="trk-table" aria-label="Saved simulations">
                <thead>
                  <tr><th>Saved</th><th>Title</th><th className="trk-c-narrow">Run</th>{view === ALL_SAVED && <th className="trk-c-extra">Design</th>}<th>Kept</th><th>Key results</th><th className="trk-c-extra">Notes</th></tr>
                </thead>
                <tbody>
                  {shownSaved.map((s) => (
                    <tr key={s.id} className={open?.saved === s.id ? 'selected' : undefined} onClick={() => setOpen({ saved: s.id })} tabIndex={0}
                      onKeyDown={(e) => e.key === 'Enter' && setOpen({ saved: s.id })}>
                      <td className="trk-nowrap">{when(s.saved_at)}</td>
                      <td>{s.title}</td>
                      <td className="trk-c-narrow"><span className={`trk-cat trk-cat-${s.run?.category}`}>{categories[s.run?.category] || s.run?.category}</span> {s.run?.label}</td>
                      {view === ALL_SAVED && <td className="trk-c-extra">{s.design}</td>}
                      <td className="trk-nowrap">
                        <span className={`trk-mode trk-mode-${s.mode}`}>{s.mode === 'full' ? 'Full' : 'Results'}</span>
                        {s.state === 'copying' && <> <Loader2 size={12} className="spin" aria-label="copying" /></>}
                        {s.state === 'failed' && <span className="trk-error"> copy failed</span>}
                        {s.total_bytes > 0 && <span className="muted"> {bytes(s.total_bytes)}</span>}
                      </td>
                      <td className="trk-headline">{s.results?.filter((r) => r.type === 'number').slice(0, 4).map((r) => <span key={r.key}><span className="muted">{shortKey(r.key)}</span> {r.preview}</span>)}</td>
                      <td className="trk-notes trk-c-extra">{s.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {open?.run && <RunDetail key={open.run} id={open.run} status={runs.find((r) => r.id === open.run)?.status} retentionDays={info?.retention_days} onClose={() => setOpen(null)} onChanged={closed} onSave={setSaving} />}
          {open?.saved && <SavedDetail key={open.saved} id={open.saved} designs={designNames} onClose={() => setOpen(null)} onChanged={closed} />}
        </div>
      </section>
      {saving && <SaveDialog runId={saving} onClose={() => { setSaving(null); refresh() }} onSaved={() => refresh()} />}
    </div>
  )
}
