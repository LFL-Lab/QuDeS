import { useEffect, useState } from 'react'
import { CircleAlert, CircleCheck, Download, FileLock2, KeyRound, Loader2, Power, Save, ShieldCheck } from 'lucide-react'
import { api } from '../api/client.js'
import { anyErrorText } from '../api/errors.js'
import { downloadText, lyrdbOf } from '../drc/lyrdb.js'
import { dropFolder, setupTitle, unlockHow } from '../drc/serviceText.js'
import usePlatformCaps from '../hooks/usePlatformCaps.js'
import { rulesetFor } from '../utils/foundry.js'
import { DEFAULT_UNIT_UM, gridLabel } from '../utils/gdsGrid.js'
import { MenuButton } from './ToolbarMenu.jsx'
import './DrcPanel.css'

// Violations listed. The counts stay exact.
const SHOWN = 200
// Rules listed by name for each reason they were not checked.
const WAITING_RULES_SHOWN = 6
const fmt = (v) => String(Number(Number(v).toFixed(3)))

/** True when the backend runs on Linux or macOS, where sudo in a terminal asks for rights instead of a Windows prompt. */
const isUnixLike = (os) => os === 'linux' || os === 'macos'

/**
 * The [tone, label, tooltip] of each DRC engine state, in the words of the backend's OS (drc/serviceText.js).
 *
 * A stopped engine is a light switched off (an empty circle). Rules that are not protected are red and bold.
 */
const engineText = (os) => ({
  running: ['ok', 'DRC engine running', 'The DRC service is running and has the rules unlocked. Checks answer with rule codes and regions only.'],
  locked: ['warn', 'DRC rules locked', `The DRC service is running, but the rules are locked until you type your passphrase: ${unlockHow(os)}.`],
  stopped: ['off', 'DRC engine not running', 'The rules are locked for the DRC service, which is not running: Start DRC service in the Design tab.'],
  local: ['alert', 'DRC rules NOT protected', `Security: there is no DRC service yet, so the app reads the rules itself - and so could any AI agent or program running as you. Protect them with Start DRC service in the Design tab (${isUnixLike(os) ? 'sudo asks for your password once' : 'it asks for administrator rights once'}).`],
  builtin: ['ok', 'Built-in DRC rules', `The open QPDK rules that ship with the app check right in the app. They are public, so there is nothing to protect and no service to start. Your own foundry's deck needs the DRC service: copy it into ${dropFolder(os)} and Start DRC service in the Design tab.`],
  none: ['off', 'No DRC rules', `There is no rule deck: copy one into ${dropFolder(os)}, then Start DRC service in the Design tab.`],
})

/**
 * The tooltip when the service runs an older copy of the DRC code than the app (engine.outdated).
 *
 * Its checks miss what the app's code gained since, so the indicator says so instead of "running".
 */
const OUTDATED = (os) => `The DRC service runs an older copy of the DRC code than this app, so its checks miss what was added since. Update it: Stop DRC service, then Start DRC service - it copies the new code in (${isUnixLike(os) ? 'sudo asks for your password' : 'it asks for administrator rights'}). The rules stay encrypted.`

/**
 * The DRC engine's state next to Run DRC: a dot and a word, with the details and what to do in the tooltip.
 *
 * When the rules are not protected, the app also shows DrcSecurityAlert across every page.
 *
 * @param {object} props
 * @param {object|null} props.engine useDrc's `engine` (/api/drc/status): `state` and `outdated`.
 * @returns {JSX.Element|null} nothing while the state is not known yet.
 */
export function DrcEngine({ engine }) {
  const { os } = usePlatformCaps()
  const text = engine && engineText(os)[engine.state]
  if (!text) return null
  const [tone, label, title] = text
  if (engine.outdated && (engine.state === 'running' || engine.state === 'locked')) {
    return (
      <span className="drc-engine warn" data-testid="drc-engine" role="status" title={`${OUTDATED(os)}\n\n${title}`}>
        <span className="drc-engine-dot" aria-hidden="true" /> DRC service out of date
      </span>
    )
  }
  return (
    <span className={`drc-engine ${tone}`} data-testid="drc-engine" role="status" title={title}>
      <span className="drc-engine-dot" aria-hidden="true" /> {label}
    </span>
  )
}

// How long the button waits for the engine to change after each kind of service action, in ms. A setup waits for the
// person at the computer, so it gets up to 15 minutes.
const WAIT_MS = { setup: 15 * 60 * 1000, started: 2 * 60 * 1000, elevate: 5 * 60 * 1000, stopped: 30 * 1000, 'elevate-stop': 0 }
// The wait after an action WAIT_MS does not list, in ms.
const DEFAULT_WAIT_MS = 60000
// How often the engine state is asked again while the button waits, in ms.
const ENGINE_POLL_MS = 2000

/** The tooltip of the Start / Stop DRC service button. */
function serviceButtonTitle(engine, up, none, os) {
  if (up) {
    if (engine.outdated) return 'Stop the DRC service, then Start it again to update its out-of-date copy of the DRC code.'
    return 'Stop the DRC service. Run DRC then cannot check against the foundry rules until it is started again.'
  }
  if (engine.state === 'builtin') return `Not needed for the built-in QPDK rules. Start it to protect a foundry deck of your own: copy the deck into ${dropFolder(os)} first.`
  if (none) return `There is no rule deck: copy one into ${dropFolder(os)} first.`
  if (engine.setup) return setupTitle(os)
  return 'Start the DRC service. If the rules are locked, a window asks for your passphrase.'
}

/** What the button says while it waits for the engine to change, or null when it is not waiting. */
function waitingText(busy, os) {
  if (!busy) return busy
  if (busy.action === 'setup') return `Setting up ... (${isUnixLike(os) ? 'see the terminal' : 'see the message box'})`
  if (busy.verb === 'start') return 'Starting ...'
  return 'Stopping ...'
}

/**
 * Start DRC service / Stop DRC service, in the Design tab next to DrcEngine.
 *
 * Start sets the service up first when it must (engine.setup). Windows then shows a message box and asks for
 * administrator rights; Linux and macOS open a terminal where sudo asks. Otherwise Start runs the service, and a window
 * asks for the passphrase if the rules are locked. Stop ends the service. While the service runs with its rules
 * locked, Unlock rules opens that passphrase window again, the same way on every OS, so nobody has to look for a Start
 * menu entry or a script.
 *
 * Once the service is set up, the DRC rules menu edits a deck, changes the passphrase, recovers the decks with the
 * administrators' recovery key when the passphrase is forgotten, or starts over without them. Each opens a window of
 * its own that says what it does before the OS asks for administrator rights (services/drc_service_ctl.py
 * rules_action). While the button waits for the engine to change, it says so and asks again every ENGINE_POLL_MS.
 *
 * @param {object} props
 * @param {object} props.drc useDrc(): its `engine` and `refreshEngine`.
 * @param {string} [props.className] the page's button class.
 * @returns {JSX.Element|null} nothing while the engine state is not known.
 */
export function DrcServiceButton({ drc, className = 'btn' }) {
  const engine = drc.engine
  const { os } = usePlatformCaps()
  // { verb: 'start' | 'stop', action, from, until } while waiting for the engine to change.
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  const [note, setNote] = useState(null)
  const up = engine?.state === 'running' || engine?.state === 'locked'
  const unix = isUnixLike(os)

  useEffect(() => {
    if (!busy) return undefined
    const changed = engine && engine.state !== busy.from
    if (changed || Date.now() > busy.until) {
      setBusy(null)
      return undefined
    }
    const timer = setTimeout(() => drc.refreshEngine?.(), ENGINE_POLL_MS)
    return () => clearTimeout(timer)
  }, [busy, engine]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!engine) return null
  const none = engine.state === 'none'
  const click = async () => {
    setError(null)
    const verb = up ? 'stop' : 'start'
    try {
      setNote(null)
      const answer = await (up ? api.drc.serviceStop() : api.drc.serviceStart())
      if (answer?.action === 'elevate-stop') {
        // the service hung, and the OS let only an administrator end it
        setNote('The DRC service had stopped answering. Allow the administrator prompt to end it, then press Start DRC service again.')
        drc.refreshEngine?.()
        return
      }
      const waitMs = WAIT_MS[answer?.action] ?? DEFAULT_WAIT_MS
      setBusy({ verb, action: answer?.action, from: engine.state, until: Date.now() + waitMs })
      drc.refreshEngine?.()
    } catch (err) {
      setError(anyErrorText(err))
    }
  }
  const title = serviceButtonTitle(engine, up, none, os)
  const unlock = async () => {
    setError(null)
    try {
      await api.drc.serviceUnlock()
      drc.refreshEngine?.()
    } catch (err) {
      setError(anyErrorText(err))
    }
  }
  const rules = async (action) => {
    setError(null)
    setNote(null)
    if (action === 'start-over' && !window.confirm(
      'Start over without your DRC rules? Try Recover rules first: it gives rules that have a recovery copy a new '
      + 'passphrase without the old one.\n\n'
      + 'The DRC service stops, and the encrypted rule files move to a folder only administrators can open (they stay '
      + `encrypted). Then copy the foundry's deck into ${dropFolder(os)} and press Start DRC service `
      + 'to choose a new passphrase.')) return
    try {
      await api.drc.serviceRules(action)
      setNote(unix ? 'Continue in the terminal that opened (sudo asks for your password).' : 'Continue in the window that opened (Windows then asks for administrator rights).')
      drc.refreshEngine?.()
    } catch (err) {
      setError(anyErrorText(err))
    }
  }
  const setUp = ['running', 'locked', 'stopped'].includes(engine.state)
  const waiting = waitingText(busy, os)
  return (
    <>
      <button type="button" className={className} data-testid="drc-service" disabled={!!busy || (!up && none)} title={title} onClick={click}>
        {busy ? <Loader2 className="spin" size={15} aria-hidden="true" /> : <Power size={15} aria-hidden="true" />}{' '}
        {waiting || (up ? 'Stop DRC service' : 'Start DRC service')}
      </button>
      {engine.state === 'locked' && !busy && (
        <button type="button" className={className} data-testid="drc-unlock" onClick={unlock}
          title="Open the window where you type your passphrase. Type it there only, never into a chat with an agent.">
          <KeyRound size={15} aria-hidden="true" /> Unlock rules
        </button>
      )}
      {setUp && (
        <MenuButton label="DRC rules" icon={<FileLock2 size={15} aria-hidden="true" />} className={className}
          title="Edit the DRC rules, change their passphrase, or recover them if you forgot it"
          items={[
            { label: 'Edit rules…', onSelect: () => rules('edit'), title: 'Open a rule deck in an editor window that decrypts it in memory only (your passphrase, administrator rights)' },
            { label: 'Change passphrase…', onSelect: () => rules('passphrase'), title: 'Encrypt every rule deck again with a new passphrase (your current one, administrator rights)' },
            { label: 'Recover rules…', onSelect: () => rules('recover'), title: 'Forgot the passphrase? Choose a new one: the rules are opened with the recovery key that only administrators can read (administrator rights)' },
            { separator: true },
            { label: 'Start over…', onSelect: () => rules('start-over'), title: "Forgot the passphrase? Set the encrypted rules aside and set them up again from the foundry's deck with a new passphrase" },
          ]} />
      )}
      {error && <span className="drc-error" role="alert">{error}</span>}
      {!error && !busy && !up && engine.start_failed && <span className="drc-error" role="alert">{engine.start_failed}</span>}
      {note && !error && <span className="drc-note" role="status">{note}</span>}
    </>
  )
}

/** A rule set's name in a list, tagged when it ships with the app. */
const setLabel = (set) => (set.builtin ? `${set.label} (built in)` : set.label)

/**
 * The foundry choices: the known foundries, then the backend's other rule sets, then No foundry.
 *
 * The foundries are listed whether or not the backend's rule sets have arrived. The deck a foundry uses (its own, the
 * one its profile names, or its newest versioned one) is that foundry's entry, not one of its own.
 */
function foundryOptions(foundry, sets) {
  const known = foundry.options ?? []
  const used = new Set(known.map((o) => rulesetFor(o.id, sets)).filter(Boolean))
  const otherSets = sets
    .filter((s) => !known.some((o) => o.id === s.id) && !used.has(s.id))
    .map((s) => ({ id: s.id, label: setLabel(s) }))
  const options = [...known.filter((o) => o.id !== 'none'), ...otherSets, { id: 'none', label: 'No foundry' }]
  if (!options.some((o) => o.id === foundry.value)) options.unshift({ id: foundry.value, label: foundry.label ?? foundry.value })
  return options
}

/**
 * The "Run DRC" button, for the page's toolbar, with the rule set or foundry box in front of it.
 *
 * @param {object} props
 * @param {object} props.drc useDrc().
 * @param {() => void} props.check runs the check; the page knows what to check.
 * @param {boolean} props.disabled true when there is nothing to check.
 * @param {string} [props.className] the page's button class.
 * @param {object|null} [props.foundry] { value, onChange, options, label }: the box then picks the design's foundry
 *   (its rule sets, or No foundry with nothing to check against) instead of only a rule set.
 * @param {boolean} [props.engine] show the DRC engine indicator after the button. False when the page shows DrcEngine
 *   elsewhere in its toolbar.
 */
export function DrcButton({ drc, check, disabled, className = 'btn', foundry = null, engine = true }) {
  const sets = drc.rulesets ?? []
  const runButton = (off, title) => (
    <button type="button" className={className} data-tour="run-drc" onClick={check} disabled={off} title={title}>
      {drc.running ? <Loader2 className="spin" size={15} aria-hidden="true" /> : <ShieldCheck size={15} aria-hidden="true" />} Run DRC
    </button>
  )
  if (foundry) {
    const options = foundryOptions(foundry, sets)
    const none = foundry.value === 'none'
    return (
      <>
        <select className="drc-ruleset" aria-label="Foundry" value={foundry.value} disabled={drc.running} onChange={(e) => foundry.onChange(e.target.value)}
          title="The foundry the design is made for: its standard chip, the stacks and port layouts on offer, and the design rules Run DRC checks">
          {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
        {runButton(disabled || drc.running || none, none ? 'No foundry: there are no design rules to check against' : 'Check the layout against the selected design rules')}
        {engine && <DrcEngine engine={drc.engine} />}
      </>
    )
  }
  return (
    <>
      {sets.length > 0 && (
        <select className="drc-ruleset" aria-label="DRC rule set" value={drc.ruleset ?? ''} disabled={drc.running}
          onChange={(e) => drc.setRuleset(e.target.value)} title="The design rules to check against">
          {sets.map((s) => <option key={s.id} value={s.id}>{setLabel(s)}</option>)}
        </select>
      )}
      {runButton(disabled || drc.running, 'Check the layout against the selected design rules')}
      {engine && <DrcEngine engine={drc.engine} />}
    </>
  )
}

/**
 * What the DRC check found: the summary and the violations, each clickable to see it on the canvas.
 *
 * The panel is there only once a check was run (or failed), and goes away when the layout changes and the result goes
 * stale. The rules are the backend's, so there is nothing to edit here. A foundry check names each violation by its
 * rule code only, because the DRC service gives codes and regions, never the rules' wording or values. Check ground's
 * findings have messages.
 *
 * A finding may come with fixes (the Design tab's Check ground). Each is a button, and nothing is ever fixed unless one
 * is pressed: it is previewed first, then applied or canceled. Findings marked `tiny` (polygon-resolution specks under
 * 10 nm) are listed apart and folded away, so they are not mixed in with real defects.
 *
 * @param {object} props
 * @param {object} props.drc useDrc().
 * @param {(marker: object|null) => void} props.onFocus shows a finding on the canvas, or clears it.
 * @param {object|null} props.focused the finding shown now.
 * @param {string} [props.cell] the GDS cell named in the KLayout report.
 * @param {(marker: object, fix: object) => void} [props.onFix] previews a fix from `marker.fixes` ([{ label, kind,
 *   polygon }]).
 * @param {{marker: object, fix: object}|null} [props.pending] the fix being previewed.
 * @param {(marker: object, fix: object) => void} [props.onApply] applies the previewed fix.
 * @param {() => void} [props.onCancel] drops the previewed fix.
 * @param {{on: boolean, set: (on: boolean) => void}|null} [props.groundFlags] shows or hides Check ground's marks on
 *   the canvas. Hidden findings stay listed here.
 * @param {{run: () => Promise<{folder: string}>, blocked: string|null}|null} [props.save] the Save result button.
 *   `run` keeps the result with what was checked; `blocked` says why it cannot be saved now.
 */
export default function DrcPanel({ drc, onFocus, focused, cell = 'TOP', onFix, pending = null, onApply, onCancel, groundFlags = null, save = null }) {
  const { result, running, error } = drc
  // { busy }, { folder } or { error } of the Save result button.
  const [saveState, setSaveState] = useState(null)
  useEffect(() => { setSaveState(null) }, [result])
  const saveResult = async () => {
    setSaveState({ busy: true })
    try {
      setSaveState({ folder: (await save.run()).folder })
    } catch (err) {
      setSaveState({ error: anyErrorText(err) })
    }
  }
  const counts = result?.counts
  const total = counts ? counts.error + counts.warning : 0
  const defined = result ? result.rules.length : 0
  // A rule that is switched off, waits for a value or has no shapes to check is skipped.
  const checked = result ? result.rules.filter((r) => !r.skipped).length : 0
  const grouped = (result?.rules ?? [])
    .map((rule) => {
      const found = result.markers.filter((m) => m.rule === rule.id && !m.tiny)
      return { rule, found, count: rule.count - result.markers.filter((m) => m.rule === rule.id && m.tiny).length }
    })
    .filter((g) => g.count > 0)
  const specks = (result?.markers ?? []).filter((m) => m.tiny)
  // Rules that did not run, by reason (a layer not drawn yet, a value not entered, switched off). A design in progress
  // lacks many layers, so the panel says which rules wait for what instead of calling the layout clean.
  const waiting = new Map()
  for (const r of result?.rules ?? []) {
    if (r.skipped) waiting.set(r.skipped, [...(waiting.get(r.skipped) ?? []), r])
  }
  const listed = grouped.reduce((sum, g) => sum + g.found.length, 0)
  let budget = SHOWN
  for (const g of grouped) {
    g.found = g.found.slice(0, budget)
    budget -= g.found.length
  }

  if (!running && !result && !error) return null

  // One finding: where it is, and its fix buttons, or Apply and Cancel while a fix is previewed. Clicking a finding
  // again deselects it, so with the Highlight switches off the canvas can be cleared.
  const row = (m, i) => (
    <li key={i}>
      <button type="button" className={`drc-marker${focused === m ? ' on' : ''}`} aria-pressed={focused === m}
        title={focused === m ? 'Click again to deselect' : 'Show on the canvas'} onClick={() => onFocus?.(focused === m ? null : m)}>
        {m.message ?? m.rule} <span className="muted">at ({fmt((m.bbox[0] + m.bbox[2]) / 2)}, {fmt((m.bbox[1] + m.bbox[3]) / 2)})</span>
      </button>
      {onFix && (m.fixes?.length > 0 || m.note) && (
        <div className="drc-fixes" role="group" aria-label={`Fixes for ${m.message ?? m.rule}`}>
          {pending?.marker === m ? (
            <>
              <span className="muted">{pending.fix.label}: shown on the canvas</span>
              <button type="button" className="btn btn-small btn-primary" onClick={() => onApply?.(m, pending.fix)}>Apply</button>
              <button type="button" className="btn btn-small" onClick={() => onCancel?.()}>Cancel</button>
            </>
          ) : (
            (m.fixes ?? []).map((f) => (
              <button key={f.label} type="button" className="btn btn-small" title={`Show what this ${f.kind === 'cut' ? 'cuts out of' : 'fills into'} the ground, then Apply or Cancel`} onClick={() => onFix(m, f)}>
                {f.label}
              </button>
            ))
          )}
          {m.note && <span className="muted drc-fix-note">{m.note}</span>}
        </div>
      )}
    </li>
  )

  return (
    <section className="drc" aria-label="Design rule check">
      <div className="drc-head">
        <h2><ShieldCheck size={15} aria-hidden="true" /> DRC</h2>
        {result?.markers?.length > 0 && (
          <button type="button" className="drc-export" title="Save the violations as a KLayout marker database (.lyrdb) to browse them on the GDS in KLayout"
            onClick={() => downloadText('drc.lyrdb', lyrdbOf(result, { cell }))}>
            <Download size={13} aria-hidden="true" /> KLayout report
          </button>
        )}
        {save && result && !running && (
          <button type="button" className="drc-export" disabled={!!save.blocked || saveState?.busy || !!saveState?.folder}
            title={save.blocked ?? 'Keep this result in the design\'s folder (drc/<design>_DRC_<date>_<time>/) with the design as checked, the built layout, the rules and a KLayout report, so it can be run again'}
            onClick={saveResult}>
            {saveState?.busy ? <Loader2 className="spin" size={13} aria-hidden="true" /> : <Save size={13} aria-hidden="true" />} {saveState?.folder ? 'Saved' : 'Save result'}
          </button>
        )}
      </div>
      {saveState?.folder && <p className="muted drc-where" data-testid="drc-saved" title={saveState.folder}>Saved in <span className="mono">{saveState.folder}</span></p>}
      {saveState?.error && <p className="drc-error" role="alert">Could not save the result: {saveState.error}</p>}

      {!running && total > 0 && drc.setHighlight && (
        <div className="drc-ground-view" role="group" aria-label="Highlight on canvas" data-testid="drc-highlight">
          <span className="muted">Highlight on canvas:</span>
          {['error', 'warning'].filter((s) => counts[s] > 0).map((s) => (
            <label key={s} className={`drc-highlight ${s}`} title={`Draw the ${s}s on the canvas (they stay listed here either way; one clicked in the list is still shown)`}>
              <input type="checkbox" checked={drc.highlight[s]} onChange={(e) => drc.setHighlight(s, e.target.checked)} /> {s === 'error' ? 'Errors' : 'Warnings'} ({counts[s]})
            </label>
          ))}
        </div>
      )}

      {groundFlags && (
        <div className="drc-ground-view">
          <label title="Draw Check ground's findings and a fix being previewed on the canvas (they stay listed here either way)">
            <input type="checkbox" checked={groundFlags.on} onChange={(e) => groundFlags.set(e.target.checked)} /> Show on canvas
          </label>
          <span className="muted">Rings: findings · orange / green: a fix being previewed (cut / fill)</span>
        </div>
      )}
      <p className="drc-summary" data-testid="drc-summary" aria-live="polite">
        {running && <>Checking…</>}
        {!running && result && defined === 0 && <span className="muted">No DRC rules are defined on the backend, so nothing was checked.</span>}
        {!running && result && defined > 0 && total === 0 && (
          <span className="drc-ok">
            <CircleCheck size={14} aria-hidden="true" /> Clean: {checked} rule{checked === 1 ? '' : 's'} checked{defined > checked && `, ${defined - checked} skipped`} ({result.elapsed_s}s)
          </span>
        )}
        {!running && result && total > 0 && (
          <span className="drc-bad">
            <CircleAlert size={14} aria-hidden="true" /> {counts.error} error{counts.error === 1 ? '' : 's'}{counts.warning > 0 && `, ${counts.warning} warning${counts.warning === 1 ? '' : 's'}`}
          </span>
        )}
      </p>
      {!running && result?.gds && (
        <p className="muted drc-where" data-testid="drc-gds" title={result.gds}>
          Checked on a GDS written on the design&apos;s GDS grid ({gridLabel(result.grid_um ?? [DEFAULT_UNIT_UM])}): <span className="mono">{result.gds}</span>
        </p>
      )}
      {!running && result?.unmapped?.length > 0 && (
        <p className="drc-error" data-testid="drc-unmapped">
          Design layer{result.unmapped.length === 1 ? '' : 's'} {result.unmapped.join(', ')} {result.unmapped.length === 1 ? 'has' : 'have'} no place in this rule set's layers, so {result.unmapped.length === 1 ? 'it was' : 'they were'} not checked.
        </p>
      )}
      {error && <p className="drc-error" role="alert">{error}</p>}
      {result?.truncated && <p className="drc-error">Many violations: only the first ones are drawn and listed.</p>}
      {listed > SHOWN && <p className="muted drc-note">Showing the first {SHOWN} violations of {listed}; the counts above are exact.</p>}
      {!running && result?.notes?.length > 0 && (
        <ul className="muted drc-notes" data-testid="drc-notes">
          {result.notes.map((n) => <li key={n}>{n}</li>)}
        </ul>
      )}

      {!running && result && waiting.size > 0 && (
        <details className="drc-waiting" data-testid="drc-waiting">
          <summary>{defined - checked} rule{defined - checked === 1 ? '' : 's'} not checked</summary>
          <ul>
            {[...waiting].map(([reason, rules]) => (
              <li key={reason}><b>{reason}</b> <span className="muted">({rules.length}): {rules.slice(0, WAITING_RULES_SHOWN).map((r) => r.id).join(', ')}{rules.length > WAITING_RULES_SHOWN ? ', ...' : ''}</span></li>
            ))}
          </ul>
        </details>
      )}

      {(grouped.length > 0 || specks.length > 0) && (
        <div className="drc-list" data-testid="drc-violations">
          {grouped.map(({ rule, found, count }) => (
            <details key={rule.id} open={grouped.length === 1}>
              <summary className={`drc-rule ${rule.severity}`}>
                {rule.name ?? rule.id} {rule.class && <span className="muted" title="Rule class, as the rule deck defines it (M: a requirement)">[{rule.class}]</span>} <span className="muted">{count}</span>
              </summary>
              <ul>
                {found.map((m, i) => row(m, i))}
              </ul>
            </details>
          ))}
          {specks.length > 0 && (
            <details data-testid="drc-specks">
              <summary className="drc-rule warning">
                Below 10 nm <span className="muted">{specks.length} - specks of polygon resolution</span>
              </summary>
              <ul>{specks.map((m, i) => row(m, i))}</ul>
            </details>
          )}
        </div>
      )}
    </section>
  )
}
