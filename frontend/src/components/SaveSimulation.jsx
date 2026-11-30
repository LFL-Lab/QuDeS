import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Loader2, Save, X } from 'lucide-react'
import { api } from '../api/client.js'
import { visibleInterval } from '../utils/visibleInterval.js'
import { statusLabel } from '../utils/statusLabel.js'
import { apiErrorText } from '../api/errors.js'
import './Dialog.css'
import './SaveSimulation.css'

/**
 * A byte count in decimal (SI) units: bytes as a whole number, larger sizes with one decimal.
 *
 * @param {number} n The size (bytes).
 * @returns {string} Such as "0 B", "512 B" or "1.5 MB".
 */
export function bytes(n) {
  if (!n) return '0 B'
  const units = ['B', 'kB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log10(n) / 3))
  return `${(n / 10 ** (3 * i)).toFixed(i ? 1 : 0)} ${units[i]}`
}

// A Unix time (seconds) as local date and time, or '' when there is none.
function when(seconds) {
  if (!seconds) return ''
  return new Date(seconds * 1000).toLocaleString()
}

const TYPE = { number: 'number', text: 'text', array: 'array', matrix: 'matrix', table: 'table', file: 'file' }

// The design names to suggest: the tracker's designs and those runs were made under, without "Unassigned".
function designNames(listing) {
  const names = [...(listing.designs || []).map((x) => x.name), ...(listing.run_designs || [])]
  return [...new Set(names)].filter((n) => n !== 'Unassigned')
}

// A list of key results to tick, each with its type and a preview of its value.
function Choices({ label, items, picked, toggle }) {
  return (
    <ul aria-label={label}>
      {items.map((c) => (
        <li key={c.key}>
          <label>
            <input type="checkbox" checked={picked.has(c.key)} onChange={() => toggle(c.key)} />
            <span className={c.defined ? 'save-sim-name' : 'save-sim-key'}>{c.type === 'file' || c.defined ? c.label : c.key}</span>
            <span className={`save-sim-type t-${c.type}`}>{TYPE[c.type]}</span>
            <span className="save-sim-val">{c.preview}{c.unit ? ` ${c.unit}` : ''}</span>
          </label>
        </li>
      ))}
    </ul>
  )
}

/**
 * The "Save simulation results" dialog: keeps a run for good under a design (backend/services/tracker/saved.py).
 *
 * Every run is recorded on its own as unsaved and kept 30 days. This saves it in one of two modes. "full" copies every
 * file the run made, such as an AEDT project with its solutions and exports or a Palace folder, plus its complete
 * request and answer, so it can be opened or continued later at the cost of the disk space shown. "results" keeps its
 * settings, the design as it was and the key results ticked here: what was run and what it gave.
 *
 * @param {object} props
 * @param {string} props.runId The tracker run to save.
 * @param {() => void} props.onClose Closes the dialog.
 * @param {(entry: object) => void} [props.onSaved] Receives the saved entry.
 */
export function SaveDialog({ runId, onClose, onSaved }) {
  const [pre, setPre] = useState(null)
  const [names, setNames] = useState([])
  const [error, setError] = useState(null)
  const [design, setDesign] = useState('')
  const [title, setTitle] = useState('')
  const [notes, setNotes] = useState('')
  const [mode, setMode] = useState('results')
  const [picked, setPicked] = useState(new Set())
  const [busy, setBusy] = useState(false)
  // What was saved. It is polled while its files copy.
  const [entry, setEntry] = useState(null)

  useEffect(() => {
    let live = true
    Promise.all([api.tracker.savePreview(runId), api.tracker.designs()]).then(
      ([p, d]) => {
        if (!live) return
        setPre(p)
        setNames(designNames(d))
        const name = p.run.design?.name
        setDesign(name && name !== 'Unassigned' ? name : d.pinned || '')
        setTitle(p.run.label || '')
        setPicked(new Set(p.candidates.filter((c) => c.default).map((c) => c.key)))
      },
      (e) => live && setError(apiErrorText(e)),
    )
    return () => {
      live = false
    }
  }, [runId])

  useEffect(() => {
    if (entry?.state !== 'copying') return undefined
    return visibleInterval(() => api.tracker.savedOne(entry.id).then(setEntry, () => {}), 1000)
  }, [entry?.state, entry?.id])

  const resultBytes = useMemo(() => {
    const files = (pre?.candidates || []).filter((c) => c.type === 'file' && picked.has(c.key))
    return files.reduce((total, c) => total + c.bytes, 0)
  }, [pre, picked])
  const toggle = (key) =>
    setPicked((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  // A simulation with its own key results (backend tracker/key_results.py) lists those first. The rest of what it
  // returned is under "Other values".
  const defined = (pre?.candidates || []).filter((c) => c.defined)
  const rest = (pre?.candidates || []).filter((c) => !c.defined)
  const restPicked = rest.filter((c) => picked.has(c.key)).length
  const pickAll = (which) => setPicked(new Set((pre?.candidates || []).filter(which).map((c) => c.key)))

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const e = await api.tracker.save(runId, { mode, design: design.trim(), title: title.trim(), notes, keys: [...picked] })
      setEntry(e)
      onSaved?.(e)
    } catch (e) {
      setError(apiErrorText(e))
    } finally {
      setBusy(false)
    }
  }

  // The values that are not key results: folded under "Other values" when there are key results, else listed as them.
  function renderRest() {
    if (rest.length === 0) return null
    if (defined.length === 0) return <Choices label="Key results" items={rest} picked={picked} toggle={toggle} />
    return (
      <details className="save-sim-other">
        <summary>Other values ({rest.length}{restPicked ? `, ${restPicked} ticked` : ''})</summary>
        <Choices label="Other values" items={rest} picked={picked} toggle={toggle} />
      </details>
    )
  }

  const run = pre?.run
  return (
    <div className="rpt-backdrop" role="dialog" aria-modal="true" aria-label="Save simulation results">
      <div className="rpt-dialog save-sim">
        <header className="rpt-head">
          <h2>Save simulation results</h2>
          <button type="button" className="btn-icon" aria-label="Close" onClick={onClose}><X size={16} /></button>
        </header>
        <div className="rpt-body">
          {!pre && !error && <p className="muted"><Loader2 size={14} className="spin" /> Reading the run…</p>}
          {run && (
            <p className="save-sim-run">
              <b>{run.label}</b> <span className="muted">· {when(run.started_at)} · {statusLabel(run.status)}</span>
              {run.error && <span className="save-sim-error">: {String(run.error).split('\n')[0]}</span>}
            </p>
          )}
          {pre?.saved?.length > 0 && (
            <p className="muted">Already saved {pre.saved.length === 1 ? 'once' : `${pre.saved.length} times`} ({pre.saved.map((s) => `${s.design}, ${s.mode}`).join('; ')}).</p>
          )}
          {pre?.warnings?.map((w) => <p key={w} className="save-sim-warn">{w}</p>)}
          {pre && !entry && (
            <>
              <label className="rpt-field">
                <span>Design</span>
                <input value={design} list="save-sim-designs" onChange={(e) => setDesign(e.target.value)} placeholder="The design (chip stack) this is for" />
                <datalist id="save-sim-designs">{names.map((n) => <option key={n} value={n} />)}</datalist>
              </label>
              <label className="rpt-field">
                <span>Title</span>
                <input value={title} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <label className="rpt-field">
                <span>Notes</span>
                <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What it was for, what it showed…" />
              </label>
              <fieldset className="save-sim-modes">
                <legend>What to keep</legend>
                <label className={mode === 'results' ? 'on' : ''}>
                  <input type="radio" name="save-mode" checked={mode === 'results'} onChange={() => setMode('results')} />
                  <span>
                    <b>Results only</b>: the settings, the design as it was and the key results ticked below
                    {resultBytes > 0 && ` (${bytes(resultBytes)} of result files)`}. You can run it again, but not reopen or continue it.
                  </span>
                </label>
                <label className={mode === 'full' ? 'on' : ''}>
                  <input type="radio" name="save-mode" checked={mode === 'full'} onChange={() => setMode('full')} />
                  <span>
                    <b>Full</b>: also every file the run made, copied: <b>{bytes(pre.full_bytes)}</b>
                    {pre.files.length === 0 && ' (it made no files: its complete answer is kept)'}. Can be reopened and continued.
                  </span>
                </label>
                {mode === 'full' && pre.files.length > 0 && (
                  <ul className="save-sim-files">
                    {pre.files.map((f) => <li key={f.path}><span className="save-sim-path">{f.path}</span> <span className="muted">{bytes(f.bytes)}</span></li>)}
                  </ul>
                )}
              </fieldset>
              <div className="save-sim-keys">
                <div className="save-sim-keys-head">
                  <b>Key results</b> <span className="muted">{picked.size} of {pre.candidates.length} ticked</span>
                  <span className="rpt-spacer" />
                  <button type="button" className="btn btn-small" onClick={() => pickAll((c) => c.default)}>Suggested</button>
                  <button type="button" className="btn btn-small" onClick={() => pickAll(() => true)}>All</button>
                  <button type="button" className="btn btn-small" onClick={() => pickAll(() => false)}>None</button>
                </div>
                {pre.candidates.length === 0 ? (
                  <p className="muted">This run gave no results to pick from.</p>
                ) : (
                  <>
                    {defined.length > 0 && <Choices label="Key results" items={defined} picked={picked} toggle={toggle} />}
                    {renderRest()}
                  </>
                )}
              </div>
            </>
          )}
          {entry && (
            <div className="save-sim-done" role="status">
              {entry.state === 'copying' && (
                <p><Loader2 size={14} className="spin" /> Copying the files: {bytes(entry.copied_bytes)} of {bytes(entry.total_bytes)}…
                  <span className="muted"> You can close this; it goes on.</span></p>
              )}
              {entry.state === 'done' && <p>Saved under <b>{entry.design}</b> ({entry.mode === 'full' ? 'full' : 'results only'}).</p>}
              {entry.state === 'failed' && <p className="save-sim-error">The copy failed: {entry.error}</p>}
              <Link to={`/tracker?saved=${encodeURIComponent(entry.id)}`} onClick={onClose}>Open it in the Simulation Tracker</Link>
            </div>
          )}
          {error && <p className="save-sim-error">{error}</p>}
        </div>
        <footer className="rpt-foot">
          <span className="rpt-spacer" />
          <button type="button" className="btn" onClick={onClose}>{entry ? 'Close' : 'Cancel'}</button>
          {!entry && (
            <button type="button" className="btn btn-primary" disabled={!pre || busy || !design.trim()} onClick={save}>
              {busy ? <Loader2 size={14} className="spin" /> : <Save size={14} />} Save
            </button>
          )}
        </footer>
      </div>
    </div>
  )
}

/**
 * The button each simulation's page shows by its results. It opens SaveDialog for the last run.
 *
 * @param {object} props
 * @param {string[]} props.kinds The tracker kind names to look for, as in backend/api/*.py `@tracked`. The last run of
 *   them made in this browser tab is saved.
 * @param {object|null} [props.job=null] A background job, such as an HPC job's row, whose run is saved instead.
 * @param {boolean} [props.icon=false] Draw an icon button, for a table row.
 * @param {boolean} [props.disabled=false] Disables the button.
 * @param {boolean} [props.small=true] Use the small button style.
 * @param {string} [props.label='Save simulation results'] The button's text and accessible name.
 */
export default function SaveSimulationButton({ kinds, job = null, icon = false, disabled = false, small = true, label = 'Save simulation results' }) {
  const [runId, setRunId] = useState(null)
  const [note, setNote] = useState(null)
  const [busy, setBusy] = useState(false)
  const open = async () => {
    setBusy(true)
    setNote(null)
    try {
      const last = await api.tracker.latest(kinds, job)
      if (last) setRunId(last.id)
      else setNote('No run of this to save yet (runs are kept 30 days).')
    } catch (e) {
      setNote(apiErrorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className="save-sim-button">
      {icon ? (
        <button type="button" className="icon-btn" onClick={open} disabled={disabled || busy} aria-label={label}
          title={`${label}: keep this run for good under its design, whole or its key results only`}>
          {busy ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
        </button>
      ) : (
        <button type="button" className={`btn${small ? ' btn-small' : ''}`} onClick={open} disabled={disabled || busy}
          title="Keep this run for good under its design: whole, or its key results only">
          {busy ? <Loader2 size={14} className="spin" /> : <Save size={14} />} {label}
        </button>
      )}
      {note && <span className="muted save-sim-note">{note}</span>}
      {runId && <SaveDialog runId={runId} onClose={() => setRunId(null)} />}
    </span>
  )
}
