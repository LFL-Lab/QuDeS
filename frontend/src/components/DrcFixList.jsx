import { Circle, CircleCheck, CircleSlash, History, ListChecks, Loader2, RotateCcw } from 'lucide-react'
import { useState } from 'react'

// Items listed per part of the list. The counts stay exact.
const SHOWN = 200
const fmt = (v) => String(Number(Number(v).toFixed(3)))
/** The center of a bounding box [x0, y0, x1, y1], as "(x, y)". */
const at = (b) => `(${fmt((b[0] + b[2]) / 2)}, ${fmt((b[1] + b[3]) / 2)})`

/**
 * A run's time as saved, without the seconds.
 *
 * @param {string} iso the local ISO time, such as "2026-11-20T14:02:31".
 * @returns {string} "2026-11-20 14:02", or '' when there is no time.
 */
export const when = (iso) => (iso ? iso.replace('T', ' ').slice(0, 16) : '')

function plural(count) {
  return count === 1 ? '' : 's'
}

/** The tooltip of an open item's button. */
function openItemTitle(marker, isFocused) {
  if (!marker) return 'Run DRC to see it on the canvas'
  if (isFocused) return 'Click again to deselect'
  return 'Show on the canvas'
}

/** The line that sums up the list: nothing to fix, all done, or how many of the findings are fixed. */
function FixSummary({ counts, waivedCount }) {
  if (counts.total === 0) {
    return <span className="drc-ok"><CircleCheck size={14} aria-hidden="true" /> Nothing to fix</span>
  }
  if (counts.open === 0) {
    const allDone = waivedCount > 0
      ? `All ${counts.total} done: ${counts.fixed} fixed, ${waivedCount} waived`
      : `All ${counts.total} fixed`
    return <span className="drc-ok"><CircleCheck size={14} aria-hidden="true" /> {allDone}</span>
  }
  return (
    <span>{counts.fixed} of {counts.total} fixed{waivedCount > 0 && `, ${waivedCount} waived`}{counts.new > 0 && <span className="muted"> ({counts.new} new since the start)</span>}</span>
  )
}

/**
 * The design's DRC fix list (backend/services/drc_runs.py fix_list).
 *
 * It follows every violation found since the list started from run to run. A violation is open while it is still
 * there, fixed once a later check no longer finds it (ticked off, with the check that showed it), or new when it was
 * found after the list started. The list is read from the runs kept beside the design, so it outlives a reload and a
 * rebuild, which clears the DRC panel's result; "Run DRC" then says what the changes fixed.
 *
 * An open finding can be waived, kept as it is for a reason the person types. The backend refuses waivers from the
 * assistant. Waived findings are listed apart with their reason.
 *
 * @param {object} props
 * @param {object|null} props.list the fix list.
 * @param {object[]|null} [props.markers] the result shown on the page when the list's latest run is that result. An
 *   open item then points at its marker: clicking it shows it on the canvas, clicking again deselects it.
 * @param {object|null} [props.focused] the marker focused now, as in the DRC panel.
 * @param {(marker: object|null) => void} props.onFocus focuses a marker, as in the DRC panel.
 * @param {() => Promise<void>} props.onRestart starts the list again from the latest run.
 * @param {(item: object, reason: string) => Promise<boolean>} [props.onWaive] waives an open finding; resolves to true
 *   when it was saved. Without it, open items have no Waive button.
 * @param {(waiverId: string) => void} [props.onUnwaive] takes a waiver back.
 * @param {boolean} [props.unsaved] true when the design has no folder yet, so nothing is kept: a hint replaces the list.
 * @param {string|null} [props.error] why the history could not be read.
 * @param {string} [props.what] what is checked, for the hint ('design', or 'layout' in GDS 4 Fab).
 */
export default function DrcFixList({ list, markers = null, focused = null, onFocus, onRestart, onWaive, onUnwaive, unsaved = false, error = null, what = 'design' }) {
  const [restarting, setRestarting] = useState(false)
  // { id, reason, busy } of the open item a reason is being typed for.
  const [waiving, setWaiving] = useState(null)
  if (unsaved) {
    return <p className="muted drc-where" data-testid="drc-fix-unsaved">Save the {what} to keep a history of its DRC runs and a fix list.</p>
  }
  if (error) return <p className="drc-error" role="alert">DRC history: {error}</p>
  if (!list?.latest) return null
  const { counts, items, start, latest, runs } = list
  const open = items.filter((it) => it.status === 'open')
  const fixed = items.filter((it) => it.status === 'fixed')
  const waived = items.filter((it) => it.status === 'waived')
  const nWaived = counts.waived ?? 0
  const saveWaiver = async (it) => {
    const reason = waiving?.reason?.trim()
    if (!reason) return
    setWaiving((w) => ({ ...w, busy: true }))
    const saved = await onWaive?.(it, reason)
    if (saved) setWaiving(null)
    else setWaiving((w) => ({ ...w, busy: false }))
  }
  const runOf = new Map(runs.map((r) => [r.id, r]))
  const restart = async () => {
    setRestarting(true)
    try {
      await onRestart?.()
    } finally {
      setRestarting(false)
    }
  }

  const openRow = (it) => {
    const m = markers?.[it.marker] ?? null
    const on = m && focused === m
    const submitWaiver = (event) => {
      event.preventDefault()
      saveWaiver(it)
    }
    return (
      <li key={it.id}>
        <button type="button" className={`drc-marker drc-fix-item${on ? ' on' : ''}`} disabled={!m} aria-pressed={!!on}
          title={openItemTitle(m, on)}
          onClick={() => onFocus?.(on ? null : m)}>
          <Circle size={12} aria-hidden="true" className={`drc-fix-mark ${it.severity}`} /> {it.message ?? it.rule}{' '}
          <span className="muted">at {at(it.bbox)}</span>
          {it.new && <span className="drc-fix-new" title={`Found in the check of ${when(runOf.get(it.first_seen)?.saved)}, after the list started`}>new</span>}
        </button>
        {onWaive && waiving?.id !== it.id && (
          <button type="button" className="drc-fix-waive" onClick={() => setWaiving({ id: it.id, reason: '' })}
            title="Keep this one as it is (a foundry exception, a deliberate feature): you give the reason, and it moves to Waived">
            Waive…
          </button>
        )}
        {waiving?.id === it.id && (
          <form className="drc-fix-reason" onSubmit={submitWaiver}>
            <input type="text" aria-label="Reason for the waiver" placeholder="Why it stays (required)" autoFocus
              value={waiving.reason} disabled={waiving.busy} onChange={(e) => setWaiving({ ...waiving, reason: e.target.value })} />
            <button type="submit" className="btn btn-small btn-primary" disabled={waiving.busy || !waiving.reason.trim()}>Waive</button>
            <button type="button" className="btn btn-small" onClick={() => setWaiving(null)}>Cancel</button>
          </form>
        )}
      </li>
    )
  }

  return (
    <section className="drc drc-fix" aria-label="DRC fix list" data-testid="drc-fix-list">
      <div className="drc-head">
        <h2><ListChecks size={15} aria-hidden="true" /> Fix list</h2>
        <button type="button" className="drc-export" onClick={restart} disabled={restarting || !onRestart}
          title="Start the list again from the last check: what it found becomes the list, and what was ticked off is cleared">
          {restarting ? <Loader2 className="spin" size={13} aria-hidden="true" /> : <RotateCcw size={13} aria-hidden="true" />} Start again
        </button>
      </div>
      <p className="drc-summary" data-testid="drc-fix-counts">
        <FixSummary counts={counts} waivedCount={nWaived} />
      </p>
      {counts.total > 0 && <progress className="drc-fix-progress" max={counts.total} value={counts.fixed + nWaived} aria-label="Done so far" />}
      <p className="muted drc-where">
        Since the check of {when(start.saved)}; last check {when(latest.saved)}.{!markers && ' Run DRC to see what your changes fixed.'}
      </p>

      {open.length > 0 && (
        <ul className="drc-fix-open" data-testid="drc-fix-open">{open.slice(0, SHOWN).map(openRow)}</ul>
      )}
      {open.length > SHOWN && <p className="muted drc-where">and {open.length - SHOWN} more</p>}
      {waived.length > 0 && (
        <details className="drc-fix-done" data-testid="drc-fix-waived">
          <summary>Waived ({waived.length})</summary>
          <ul>
            {waived.slice(0, SHOWN).map((it) => (
              <li key={it.id} className="drc-fix-item done">
                <CircleSlash size={12} aria-hidden="true" className="drc-fix-mark waived" /> {it.message ?? it.rule}{' '}
                <span className="muted">at {at(it.bbox)}: {it.waiver?.reason} ({when(it.waiver?.at)})</span>
                {onUnwaive && (
                  <button type="button" className="drc-fix-waive" title="Take the waiver back: the finding is open again"
                    onClick={() => onUnwaive(it.waiver.id)}>Remove</button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {fixed.length > 0 && (
        <details className="drc-fix-done" data-testid="drc-fix-done">
          <summary>Fixed ({fixed.length})</summary>
          <ul>
            {fixed.slice(0, SHOWN).map((it) => (
              <li key={it.id} className="drc-fix-item done">
                <CircleCheck size={12} aria-hidden="true" className="drc-fix-mark done" /> <s>{it.message ?? it.rule}</s>{' '}
                <span className="muted">at {at(it.bbox)}, gone in the check of {when(runOf.get(it.fixed_in)?.saved)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <details className="drc-fix-runs" data-testid="drc-fix-runs">
        <summary><History size={12} aria-hidden="true" /> Checks in this list ({runs.length})</summary>
        <ul>
          {[...runs].reverse().map((r) => (
            <li key={r.id} title={r.folder}>
              {when(r.saved)} <span className="muted">{r.errors} error{plural(r.errors)}{r.warnings > 0 && `, ${r.warnings} warning${plural(r.warnings)}`}{r.truncated && ', cut short'}</span>
              {r.full && <span className="drc-fix-new" title="Saved with Save result: the design as checked and the built layout, so it can be run again">saved</span>}
            </li>
          ))}
        </ul>
      </details>
    </section>
  )
}
