import { useEffect, useRef, useState } from 'react'
import { newRunId, withRun } from '../api/client.js'
import { wsStorage } from '../workspace/workspace.js'

// Hooks of the scqubits analysis tabs.

// The analyses running now, as { run id: function that shows it stopped }. The panel's Stop button is there while any
// is running (useScqRunning), and stops them all (stopScq), including one the backend has not started yet.
const running = new Map()
const watchers = new Set()
const changed = () => {
  for (const watcher of watchers) watcher(running.size)
}

/**
 * Stops every running scqubits analysis and shows each one stopped at once.
 *
 * @param {function(?string[]): *} stop Asks the backend to stop the given run ids, or all runs when null.
 * @returns {*} Whatever `stop` returns.
 */
export function stopScq(stop) {
  const ids = [...running.keys()]
  for (const shown of running.values()) shown()
  running.clear()
  changed()
  return stop(ids.length ? ids : null)
}

/**
 * The number of scqubits analyses running now, kept current.
 *
 * @returns {number} Count of running analyses.
 */
export function useScqRunning() {
  const [count, setCount] = useState(running.size)
  useEffect(() => {
    watchers.add(setCount)
    return () => watchers.delete(setCount)
  }, [])
  return count
}

/**
 * Runs a backend analysis and keeps its state. A newer run supersedes an older one still in flight.
 *
 * @param {object} doc The document the analysis is for.
 * @param {function(...*): Promise<{ok: boolean, stopped?: boolean, error?: string, component?: string}>} call The
 *   backend request.
 * @param {object} [options]
 * @param {function(?string): void} [options.onProblem] Called with the offending component name, or null.
 * @returns {[?{status: string, res?: object, error?: string, component?: string, doc: object}, function(...*):
 *   Promise<void>, boolean]} The state, the function that starts a run (its arguments go to `call`), and whether
 *   the document changed since the answer.
 */
export function useAnalysis(doc, call, { onProblem } = {}) {
  const [state, setState] = useState(null)
  const serial = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function run(...args) {
    const thisRun = ++serial.current
    onProblem?.(null)
    setState({ status: 'running', doc })
    let next
    const id = newRunId('scq')
    let stopped = false
    running.set(id, () => {
      stopped = true
      if (mounted.current && thisRun === serial.current) setState({ status: 'stopped', doc })
    })
    changed()
    try {
      const r = await withRun(id, () => call(...args))
      if (stopped) return // Stop already showed it stopped, so its answer is not used
      if (r.stopped) {
        next = { status: 'stopped', doc }
      } else if (r.ok) {
        next = { status: 'ok', res: r, doc }
      } else {
        next = { status: 'error', error: r.error, component: r.component, doc }
        onProblem?.(r.component ?? null)
      }
    } catch (e) {
      next = { status: 'error', error: e.message, doc }
    } finally {
      if (running.delete(id)) changed()
    }
    if (mounted.current && thisRun === serial.current) setState(next)
  }
  return [state, run, !!state && state.doc !== doc]
}

const KEY = 'qudes.schematic.scq.panel.v1'

/**
 * Remembers a panel's text fields across tab switches, page changes and refreshes. They are kept per engine and are
 * never part of the document.
 *
 * @param {string} name The panel's name, the key of its fields in storage.
 * @param {object} initial Default field values.
 * @returns {[object, function(object): void]} The field values and a function that merges a patch into them.
 */
export function usePanelState(name, initial) {
  const [value, setValue] = useState(() => {
    try {
      const all = JSON.parse(wsStorage.getItem(KEY) || '{}')
      return { ...initial, ...(all[name] || {}) }
    } catch {
      return initial
    }
  })
  useEffect(() => {
    try {
      const all = JSON.parse(wsStorage.getItem(KEY) || '{}')
      all[name] = value
      wsStorage.setItem(KEY, JSON.stringify(all))
    } catch {
      // Storage is unavailable, so the fields just start from their defaults next time.
    }
  }, [name, value])
  const merge = (patch) => setValue((current) => ({ ...current, ...patch }))
  return [value, merge]
}
