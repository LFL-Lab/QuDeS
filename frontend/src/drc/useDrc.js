import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api/client.js'
import { visibleInterval } from '../utils/visibleInterval.js'
import { anyErrorText } from '../api/errors.js'
import { rulesetFor } from '../utils/foundry.js'
import { useStoredSwitch } from '../utils/storedSwitch.js'

// How often the DRC engine's state is asked again (ms).
const STATUS_MS = 10000

/**
 * Keeps the result of a page's DRC button.
 *
 * The rule sets are the backend's, the built-in QPDK decks and those in the DRC vault, and the user picks one; nothing here edits rules.
 *
 * @returns {object} The DRC state:
 *   - `run(fn, input)` calls fn(ruleset), which checks what the page knows to check and returns the backend's answer,
 *     and keeps the result. A run overtaken by a newer one or by `clear` is dropped. `input` (an object, or
 *     ruleset => object) is what was checked. It is kept with the result as `checked`, so the result can be saved
 *     with it (the Design tab's Save result).
 *   - `clear()` is for when the checked layout changed and the markers would be stale.
 *   - `rulesets`, `ruleset` and `setRuleset(id)`: the backend's rule sets and the one in use (the first by default).
 *   - `engine` is the DRC engine's state from /api/drc/status (running, locked, stopped, local, builtin, none), asked again
 *     every STATUS_MS. When it changes, the rule sets are read again, since a service that came up has its own.
 *     `refreshEngine()` asks now, for the Start and Stop DRC service button while it waits for the change.
 *   - `highlight` ({ error, warning }) says whether the canvas draws the violations of each severity.
 *     `setHighlight(severity, on)` switches one, remembered in this browser. Hidden ones stay listed.
 *   - `onCanvas(markers, focus)` returns the markers to draw: those of a highlighted severity, plus the one clicked in
 *     the list (`focus`), so a click still shows it.
 */
export function useDrc() {
  const [result, setResult] = useState(null)
  const [checked, setChecked] = useState(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState(null)
  const [rulesets, setRulesets] = useState([])
  const [picked, setPicked] = useState(null)
  const [engine, setEngine] = useState(null)
  const readEngineRef = useRef(() => {})
  const seq = useRef(0)
  const [showErrors, setShowErrors] = useStoredSwitch('qudes.drc.highlightErrors')
  const [showWarnings, setShowWarnings] = useStoredSwitch('qudes.drc.highlightWarnings')
  const highlight = { error: showErrors, warning: showWarnings }

  const setHighlight = (severity, on) => {
    if (severity === 'warning') return setShowWarnings(on)
    return setShowErrors(on)
  }

  const onCanvas = (markers, focus = null) => {
    const list = markers ?? []
    if (showErrors && showWarnings) return list
    const isShown = (marker) => (marker.severity === 'warning' ? showWarnings : showErrors)
    return list.filter((marker) => marker === focus || isShown(marker))
  }

  useEffect(() => {
    let live = true
    let lastState = null
    const readSets = () => Promise.resolve()
      .then(() => api.drc.rulesets())
      .then((list) => {
        if (live && Array.isArray(list)) setRulesets(list)
      })
      // Without a list, the backend's default set is checked.
      .catch(() => {})
    const readEngine = () => Promise.resolve()
      .then(() => api.drc.status())
      .then((status) => {
        if (!live || !status?.state) return
        setEngine(status)
        if (lastState !== null && lastState !== status.state) readSets()
        lastState = status.state
      })
      .catch(() => {
        if (live) setEngine(null)
      })
    readEngineRef.current = readEngine
    readSets()
    readEngine()
    const stop = visibleInterval(readEngine, STATUS_MS)
    return () => {
      live = false
      stop()
    }
  }, [])

  // The picked set. A foundry maps to the deck its profile names, else to its own deck or its newest versioned one.
  // With nothing picked, the first set is used.
  const ruleset = rulesetFor(picked, rulesets) ?? rulesets[0]?.id ?? undefined

  const run = useCallback(async (fn, input = null) => {
    const mine = ++seq.current
    setRunning(true)
    setError(null)
    try {
      const answer = await fn(ruleset)
      if (mine === seq.current) {
        setResult(answer)
        setChecked(typeof input === 'function' ? input(ruleset) : input)
      }
    } catch (err) {
      if (mine === seq.current) {
        setResult(null)
        setChecked(null)
        setError(anyErrorText(err))
      }
    } finally {
      if (mine === seq.current) setRunning(false)
    }
  }, [ruleset])

  const clear = useCallback(() => {
    seq.current += 1
    setResult(null)
    setChecked(null)
    setError(null)
    setRunning(false)
  }, [])

  const setRuleset = useCallback((id) => {
    setPicked(id)
    // A result of the other set is stale.
    clear()
  }, [clear])

  const refreshEngine = useCallback(() => readEngineRef.current(), [])

  return { result, checked, running, error, run, clear, rulesets, ruleset, setRuleset, engine, refreshEngine, highlight, setHighlight, onCanvas }
}
