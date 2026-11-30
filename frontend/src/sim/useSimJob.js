import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api/client.js'
import { apiErrorText } from '../api/errors.js'
import { onChanged } from '../workspace/workspace.js'

const POLL_MS = 1000

// The backend keeps jobs in memory, so after it restarts a job this page still tracks answers 404. That is final: the
// job is marked 'lost' and polling stops, instead of showing "Running" forever.
function isUnknownJob(err) {
  return /^404\b/.test(err?.message || '')
}

function lostJob(job) {
  return {
    ...job,
    status: 'lost',
    finished_at: job.finished_at ?? Date.now() / 1000,
    result: job.result ?? {
      ok: false,
      error:
        'The backend restarted, so this job is no longer tracked. If AEDT was building, check the project in AEDT - ' +
        'a build that reached "Project saved" in the log above completed.',
    },
  }
}

/**
 * Whether a poll of the same job brought nothing new.
 *
 * Nothing new means no log lines, the same status, progress and message, and the same whole second of elapsed time
 * (which the build panel shows). The job object then stays the same, so nothing re-renders.
 */
function isUnchangedPoll(prev, res) {
  return !res.log?.length && prev.status === res.status && prev.progress === res.progress && prev.message === res.message
    && Math.floor(prev.elapsed_s ?? 0) === Math.floor(res.elapsed_s ?? 0)
}

/**
 * The background Ansys build job: start it, poll it and cancel it.
 *
 * The backend runs one job at a time and keeps it after it finishes, so a page reload picks the current (or last) job
 * back up. A job started elsewhere (another tab, the assistant) is followed here too. The log is fetched
 * incrementally (?since=n).
 *
 * @returns {{job: object|null, error: string|null, setError: function, start: function(object, boolean):
 *   Promise<boolean>, cancel: function(): Promise<void>, running: boolean}}
 */
export function useSimJob() {
  const [job, setJob] = useState(null)
  const [error, setError] = useState(null)
  const timer = useRef(null)
  const jobRef = useRef(null)
  // Bumped by each new poll chain and on unmount, so a request still in flight from an older chain does not re-arm
  // the timer when it resolves.
  const chain = useRef(0)

  const apply = useCallback((res, reset = false) => {
    setJob((prev) => {
      const same = !reset && prev && prev.id === res.id
      if (same && isUnchangedPoll(prev, res)) return prev
      const kept = same ? prev.log : []
      const next = { ...res, log: [...kept, ...(res.log || [])] }
      jobRef.current = next
      return next
    })
  }, [])

  const markLost = useCallback(() => {
    setJob((prev) => {
      if (!prev) return prev
      const next = lostJob(prev)
      jobRef.current = next
      return next
    })
  }, [])

  // Poll every POLL_MS while the job runs. A timeout chain rather than an interval, so slow responses never overlap.
  const poll = useCallback(() => {
    clearTimeout(timer.current)
    const id = ++chain.current
    const tick = async () => {
      const current = jobRef.current
      if (!current || current.status !== 'running') return
      try {
        // log_total counts every line the job logged, dropped ones too (the server keeps the last 5,000). After a page
        // reload the log here holds only the kept lines, so its length would ask for lines already shown.
        const res = await api.sim.job(current.id, current.log_total ?? current.log.length)
        if (id !== chain.current) return
        apply(res)
      } catch (err) {
        if (id !== chain.current) return
        if (isUnknownJob(err)) {
          markLost()
          return
        }
        setError(err.message)
      }
      timer.current = setTimeout(tick, POLL_MS)
    }
    timer.current = setTimeout(tick, POLL_MS)
  }, [apply, markLost])

  useEffect(() => {
    let cancelled = false
    const pickUp = () =>
      api.sim
        .currentJob()
        .then((res) => {
          if (!cancelled && res) {
            apply(res, true)
            poll()
          }
        })
        .catch(() => {})
    pickUp()
    const stop = onChanged('sim-job', pickUp)
    return () => {
      cancelled = true
      stop()
      chain.current++
      clearTimeout(timer.current)
    }
  }, [apply, poll])

  async function start(settings, run) {
    setError(null)
    try {
      apply(await api.sim.startJob(settings, run), true)
      poll()
      return true
    } catch (err) {
      setError(apiErrorText(err))
      return false
    }
  }

  async function cancel() {
    if (!jobRef.current) return
    try {
      // The answer carries the whole log, so it replaces the log rather than appending to it.
      apply(await api.sim.cancel(jobRef.current.id), true)
    } catch (err) {
      if (isUnknownJob(err)) markLost()
      else setError(err.message)
    }
  }

  return { job, error, setError, start, cancel, running: job?.status === 'running' }
}
