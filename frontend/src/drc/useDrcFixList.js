import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api/client.js'
import { anyErrorText } from '../api/errors.js'

const placeKeyOf = (place) => `${place.directory}|${place.name}`

/**
 * Keeps a page's DRC history and fix list (backend/services/drc_runs.py) for the checks of useDrc().
 *
 * Every result is recorded once in `place`, however many callers ask (Save result asks again). The list shown
 * belongs to the last check's rule set, else to the picked one. It is read again when the place or the rule set
 * changes and when the result is cleared by an edit, so it always says what is still to fix.
 *
 * @param {object} drc The state from useDrc().
 * @param {{directory: string, name: string}|null} place Where the record is kept: the saved design's folder and name,
 *   or a GDS file's folder and "<file>.<cell>". null when the design is not saved, and then nothing is kept.
 * @returns {object} `{ list, error, markers, record, restart, reload, waive, unwaive }`:
 *   - `markers` are the markers of the result shown when it is the list's latest run, since its items point into it.
 *   - `record(result, ruleset)` resolves to `{ folder, id, fix_list }`, or null.
 *   - `waive(item, reason)` keeps a finding as it is, for a reason. Only a person may waive; the backend refuses the
 *     assistant. `unwaive(waiverId)` removes a waiver. Both resolve to true when stored, and a failure shows as `error`.
 */
export function useDrcFixList(drc, place) {
  const where = useRef(null)
  where.current = place?.directory && place?.name ? place : null
  const placeKey = where.current ? placeKeyOf(where.current) : ''
  // place key -> WeakMap(result -> its record promise), so a result is recorded once per place.
  const records = useRef(new Map())
  const [list, setList] = useState(null)
  const [error, setError] = useState(null)
  // { result, id }: the recorded run of the result shown.
  const [shown, setShown] = useState(null)
  // The newest list request. An older answer, for another place or rule set, is dropped.
  const seq = useRef(0)

  const record = useCallback((res, ruleset) => {
    const at = where.current
    if (!res || !at || !ruleset) return Promise.resolve(null)
    const key = placeKeyOf(at)
    if (!records.current.has(key)) records.current.set(key, new WeakMap())
    const recorded = records.current.get(key)
    let pending = recorded.get(res)
    if (!pending) {
      pending = api.drc.record({ directory: at.directory, name: at.name, ruleset, result: res })
        .catch((err) => {
          setError(anyErrorText(err))
          return null
        })
      recorded.set(res, pending)
    }
    return pending
  }, [])

  const checkedSet = drc.checked?.ruleset ?? drc.result?.ruleset
  // The rule set of the last check is kept after an edit clears the result, so a ground check's list stays the list
  // shown until another rule set is picked.
  const lastChecked = useRef(null)
  if (checkedSet) lastChecked.current = { ruleset: checkedSet, picked: drc.ruleset }
  let ruleset = checkedSet
  if (ruleset == null) {
    const keepLast = lastChecked.current && lastChecked.current.picked === drc.ruleset
    ruleset = keepLast ? lastChecked.current.ruleset : drc.ruleset
  }

  // A check is recorded in the place it was made for, and again when the place changes while it is shown (Save as, a
  // first save). A check marked checked.noRecord is not kept.
  useEffect(() => {
    const res = drc.result
    setShown(null)
    if (!res || !checkedSet || drc.checked?.noRecord || !where.current) return undefined
    let live = true
    const mine = ++seq.current
    record(res, checkedSet).then((saved) => {
      if (!live || !saved || mine !== seq.current) return
      setError(null)
      setList(saved.fix_list)
      setShown({ result: res, id: saved.id })
    })
    return () => {
      live = false
    }
  }, [drc.result, placeKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const reload = useCallback(() => {
    const at = where.current
    const mine = ++seq.current
    if (!at || !ruleset) return Promise.resolve(setList(null))
    return api.drc.fixList(at.directory, at.name, ruleset)
      .then((fixList) => {
        if (mine !== seq.current) return
        setError(null)
        setList(fixList)
      })
      .catch((err) => {
        if (mine === seq.current) setError(anyErrorText(err))
      })
  }, [ruleset])

  // Another place's list is never shown under this one.
  useEffect(() => {
    setList(null)
  }, [placeKey])

  useEffect(() => {
    // A result that gets recorded brings its own list.
    if (drc.result && !drc.checked?.noRecord && where.current) return
    reload()
  }, [placeKey, ruleset, drc.result, reload]) // eslint-disable-line react-hooks/exhaustive-deps

  const restart = useCallback(async () => {
    const at = where.current
    if (!at || !ruleset) return
    try {
      setList(await api.drc.restartFixList({ directory: at.directory, name: at.name, ruleset }))
      setError(null)
    } catch (err) {
      setError(anyErrorText(err))
    }
  }, [ruleset])

  const change = useCallback(async (call, body) => {
    const at = where.current
    if (!at || !ruleset) return false
    try {
      setList(await call({ directory: at.directory, name: at.name, ruleset, ...body }))
      setError(null)
      return true
    } catch (err) {
      setError(anyErrorText(err))
      return false
    }
  }, [ruleset])
  const waive = useCallback((item, reason) => change(api.drc.waive, { rule: item.rule, bbox: item.bbox, reason }), [change])
  const unwaive = useCallback((waiver) => change(api.drc.unwaive, { waiver }), [change])

  const showsLatestRun = shown && shown.result === drc.result && list?.latest?.id === shown.id
  const markers = showsLatestRun ? drc.result.markers : null
  return { list: where.current ? list : null, error, markers, record, restart, reload, waive, unwaive }
}

/**
 * Returns a GDS file's place for the fix list: its folder, and "<file name without extension>.<cell>".
 *
 * There is one list per cell checked.
 *
 * @param {string} path The GDS file's path.
 * @param {string} cell The cell checked.
 * @returns {{directory: string, name: string}|null} The place, or null when the path or cell is missing.
 */
export function gdsFixPlace(path, cell) {
  if (!path || !cell) return null
  const directory = path.replace(/[\\/][^\\/]*$/, '')
  const stem = path.slice(directory.length + 1).replace(/\.[^.]*$/, '')
  if (!directory || !stem) return null
  return { directory, name: `${stem}.${cell}` }
}
