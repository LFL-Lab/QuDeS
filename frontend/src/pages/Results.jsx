import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, ChartLine, FolderOpen, History, Loader2, RefreshCw, Square, X } from 'lucide-react'
import { api } from '../api/client.js'
import { apiErrorText } from '../api/errors.js'
import usePlatformCaps from '../hooks/usePlatformCaps.js'
import SParamsTab from '../components/results/SParamsTab.jsx'
import ConvergenceTab from '../components/results/ConvergenceTab.jsx'
import MeshTab from '../components/results/MeshTab.jsx'
import MeshStatsTab from '../components/results/MeshStatsTab.jsx'
import ProfileTab from '../components/results/ProfileTab.jsx'
import PalaceResults from '../components/results/PalaceResults.jsx'
import '../components/SimSettings.css'
import '../components/SimBuild.css'
import './Design.css'
import './Results.css'
import { wsStorage } from '../workspace/workspace.js'
import EmptyState from '../ui/EmptyState.jsx'
import { toast } from '../ui/toast.js'
import { statusLabel } from '../utils/statusLabel.js'

const PATH_KEY = 'qudes.results.path'
// Export job polling interval (ms).
const POLL_MS = 1000
// A request error for a job the backend no longer knows.
const NOT_FOUND = /^404\b/
const TABS = [
  { id: 'sparams', label: 'S-parameters' },
  { id: 'convergence', label: 'Convergence' },
  { id: 'mesh', label: 'Mesh' },
  { id: 'meshstats', label: 'Mesh statistics' },
  { id: 'profile', label: 'Profile' },
]

function rememberedPath() {
  try {
    return wsStorage.getItem(PATH_KEY) || ''
  } catch {
    return ''
  }
}

/**
 * The AEDT results export job: picked back up if one is running, and polled while it runs.
 *
 * @param {Function} onFinished Called with the job when it stops running.
 * @returns {{ job: object|null, running: boolean, start: Function, cancel: Function, clear: Function }}
 */
function useExportJob(onFinished) {
  const [job, setJob] = useState(null)
  const timer = useRef(null)
  const jobRef = useRef(null)
  const finished = useRef(onFinished)
  useEffect(() => {
    finished.current = onFinished
  })

  const apply = useCallback((res, reset) => {
    setJob((prev) => {
      const keep = !reset && prev && prev.id === res.id ? prev.log : []
      const next = { ...res, log: [...keep, ...res.log] }
      jobRef.current = next
      return next
    })
  }, [])

  // The backend keeps jobs in memory, so after it restarts the export answers 404 for good. Show the job as lost rather
  // than running forever with a Cancel that can no longer reach it.
  const markLost = useCallback(() => {
    setJob((prev) => {
      if (!prev) return prev
      const next = {
        ...prev,
        status: 'lost',
        result: prev.result ?? {
          ok: false,
          error: 'the backend restarted, so this export is no longer tracked. Export again to get the results.',
        },
      }
      jobRef.current = next
      return next
    })
  }, [])

  // Bumped by each poll chain and on unmount, so an answer still on its way from an older chain does not re-arm the
  // timer.
  const chain = useRef(0)
  const poll = useCallback(() => {
    clearTimeout(timer.current)
    chain.current += 1
    const mine = chain.current
    const tick = async () => {
      const cur = jobRef.current
      if (!cur || cur.status !== 'running' || mine !== chain.current) return
      try {
        // Ask from the count of every line logged so far, dropped ones included (sim_jobs keeps the last 5,000),
        // not from the length of the log kept here.
        const res = await api.sim.job(cur.id, cur.log_total ?? cur.log.length)
        if (mine !== chain.current) return
        apply(res, false)
        if (res.status !== 'running') {
          finished.current?.(res)
          return
        }
      } catch (err) {
        if (NOT_FOUND.test(err.message)) {
          // The backend restarted and the job is gone.
          markLost()
          return
        }
      }
      timer.current = setTimeout(tick, POLL_MS)
    }
    timer.current = setTimeout(tick, POLL_MS)
  }, [apply, markLost])

  useEffect(() => {
    let cancelled = false
    api.results
      .currentExport(0)
      .then((res) => {
        if (!cancelled && res) {
          apply(res, true)
          if (res.status === 'running') poll()
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
      // Stop the chain, so an answer in flight does not re-arm it.
      chain.current += 1
      clearTimeout(timer.current)
    }
  }, [apply, poll])

  return {
    job,
    running: job?.status === 'running',
    async start(aedtPath) {
      apply(await api.results.startExport(aedtPath), true)
      poll()
    },
    async cancel() {
      if (!jobRef.current) return
      try {
        // The cancel answer carries the complete log, so it replaces what is shown.
        apply(await api.sim.cancel(jobRef.current.id), true)
      } catch (err) {
        if (!NOT_FOUND.test(err.message)) throw err
        // Nothing is left to stop: the backend restarted and forgot the export.
        markLost()
      }
    },
    // Forget a finished export and its log. A running one is kept until it is canceled.
    clear() {
      if (jobRef.current?.status === 'running') return
      clearTimeout(timer.current)
      jobRef.current = null
      setJob(null)
    },
  }
}

/**
 * AEDT results shown natively. "Export results" runs a background job (non-graphical AEDT, backend
 * services/results_export.py) that writes everything to files, and the tabs only read those files, so no AEDT window
 * or graphics are needed.
 */
function AnsysResults() {
  const [path, setPath] = useState(rememberedPath)
  const [index, setIndex] = useState(null)
  const [design, setDesign] = useState('')
  const [setup, setSetup] = useState('')
  const [data, setData] = useState(null)
  const [tab, setTab] = useState('sparams')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(null)
  const logEnd = useRef(null)

  const loadIndex = useCallback(async (p) => {
    if (!p.trim()) return
    setBusy(true)
    setError(null)
    try {
      const idx = await api.results.index(p.trim())
      setIndex(idx)
      try {
        wsStorage.setItem(PATH_KEY, p.trim())
      } catch {
        // Storage is unavailable: the path just is not remembered.
      }
      const first = idx.designs.find((d) => d.setups.some((s) => s.solved))
      setDesign((cur) => (idx.designs.some((d) => d.name === cur) ? cur : (first?.name ?? '')))
    } catch (err) {
      setIndex(null)
      setError(apiErrorText(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const exporter = useExportJob((res) => {
    if (res.status === 'succeeded') {
      loadIndex(res.paths.aedt)
      toast('Results exported')
    }
  })
  // No AEDT on this OS (macOS): results already exported elsewhere still open, a new export cannot run here.
  const platform = usePlatformCaps()
  const aedtOff = !platform.aedt_supported

  // Reopen the remembered project's last export.
  useEffect(() => {
    if (path.trim()) loadIndex(path)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const solvedSetups = (index?.designs.find((d) => d.name === design)?.setups || []).filter((s) => s.solved)
  // Keep the setup selection valid when the design changes.
  useEffect(() => {
    setSetup((cur) => (solvedSetups.some((s) => s.name === cur) ? cur : (solvedSetups[0]?.name ?? '')))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [design, index])

  useEffect(() => {
    let cancelled = false
    setData(null)
    if (!index?.exported || !design || !setup) return undefined
    api.results
      .setup(index.project || path.trim(), design, setup)
      .then((summary) => {
        if (!cancelled) setData(summary)
      })
      .catch((err) => {
        if (!cancelled) setError(apiErrorText(err))
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, design, setup])

  useEffect(() => {
    logEnd.current?.scrollIntoView?.({ block: 'nearest' })
  }, [exporter.job?.log.length])

  // A button's action: the error banner is cleared first and shows what went wrong.
  async function attempt(action) {
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(apiErrorText(err))
    }
  }

  const browse = () =>
    attempt(async () => {
      const dir = path ? path.replace(/[\\/][^\\/]*$/, '') : null
      const res = await api.results.pickFile(dir)
      if (res?.path) {
        setPath(res.path)
        loadIndex(res.path)
      }
    })

  const lastBuild = () =>
    attempt(async () => {
      const job = await api.sim.currentJob(0)
      const project = job?.result?.project
      if (!project) {
        setError('The last build has no AEDT project. Browse to one instead.')
        return
      }
      setPath(project)
      loadIndex(project)
    })

  const runExport = () => attempt(() => exporter.start(path.trim()))

  const closeAedt = () =>
    attempt(async () => {
      setNotice(null)
      const r = await api.results.closeAedt(path.trim())
      const parts = [r.killed.length ? `Closed ${r.killed.length} background AEDT session(s).` : 'No background AEDT was running.']
      if (r.lock_removed) parts.push('Removed the stale lock file.')
      if (r.graphical) parts.push(`${r.graphical} AEDT window(s) are still open - close the project there yourself.`)
      else if (r.locked) parts.push('The lock file could not be removed.')
      setNotice(parts.join(' '))
    })

  // Close the project shown here: the page goes back to empty and the project is no longer reopened on the next
  // visit. The exported files stay on disk (Open the project again to see them); background AEDT is not touched.
  const closeResults = () => {
    setPath('')
    setIndex(null)
    setDesign('')
    setSetup('')
    setData(null)
    setError(null)
    setNotice(null)
    exporter.clear()
    try {
      wsStorage.removeItem(PATH_KEY)
    } catch {
      // Storage is unavailable, so nothing was remembered.
    }
  }

  const job = exporter.job
  const projectPath = index?.project || path.trim()

  return (
    <>
      <p className="sim-hint lom-intro">
        Shows the results of an AEDT project here instead of in AEDT: &quot;Export results&quot; opens the project in a
        background (non-graphical) AEDT and writes the convergence, mesh, S-parameters and profile to files, which the
        tabs below display.
      </p>

      <div className="lom-source">
        <input
          className="sim-input"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && loadIndex(path)}
          placeholder="AEDT project (….aedt)"
          aria-label="AEDT project"
        />
        <button type="button" className="btn" onClick={() => loadIndex(path)} disabled={!path.trim() || busy} data-tour="results-open">
          {busy ? <Loader2 size={14} className="spin" /> : null} Open
        </button>
        <button type="button" className="btn" onClick={browse} disabled={busy} data-tour="results-browse">
          <FolderOpen size={14} /> Browse
        </button>
        <button type="button" className="btn" onClick={lastBuild} disabled={busy} title="Use the last build's project" data-tour="results-last-build">
          <History size={14} /> Last build
        </button>
        <button
          type="button"
          className="btn"
          onClick={closeResults}
          disabled={busy || exporter.running || (!path && !index && !job && !error && !notice)}
          title="Close this project's results here (the exported files stay on disk). Background AEDT is not touched."
          data-tour="results-close"
        >
          <X size={14} /> Close results
        </button>
      </div>

      <div className="results-export">
        <button
          type="button"
          className="btn btn-primary"
          onClick={runExport}
          disabled={aedtOff || !path.trim() || exporter.running}
          title={aedtOff ? platform.aedt_note : undefined}
          data-tour="results-export"
        >
          {exporter.running ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}{' '}
          {index?.exported ? 'Re-export results' : 'Export results'}
        </button>
        <button
          type="button"
          className="btn"
          onClick={closeAedt}
          disabled={aedtOff || !path.trim() || exporter.running}
          title="Stop background (non-graphical) AEDT sessions and clear a stale project lock. AEDT windows you opened are left alone."
          data-tour="results-close-aedt"
        >
          <Square size={13} /> Close background AEDT
        </button>
        {exporter.running && (
          <button type="button" className="btn btn-danger" onClick={() => attempt(exporter.cancel)} data-tour="results-cancel-export">
            <Square size={13} /> Cancel
          </button>
        )}
        {index?.exported && (
          <span className="muted" data-tour="results-exported-at">
            Exported {new Date(index.exported_at * 1000).toLocaleString()}
          </span>
        )}
      </div>

      {aedtOff && (
        <div className="banner" data-testid="aedt-unsupported">
          <AlertTriangle size={15} /> {platform.aedt_note} Results exported on another computer open here as usual.
        </div>
      )}

      {notice && (
        <div className="banner" data-tour="results-notice">
          {notice}
        </div>
      )}

      {error && (
        <div className="banner banner-error" data-tour="results-error">
          <AlertTriangle size={15} /> {error}
        </div>
      )}

      {job && (
        <details className="sim-log" open={job.status === 'running' || job.status === 'failed'} data-tour="results-export-log">
          <summary>
            Export {statusLabel(job.status)}
            {job.status !== 'running' && job.result?.ok === false && job.result.error ? ` - ${job.result.error}` : ''}
          </summary>
          <pre>
            {job.log.join('\n')}
            <span ref={logEnd} />
          </pre>
        </details>
      )}

      {index && !index.exported && !exporter.running && (
        <p className="muted">Nothing exported for this project yet - click Export results.</p>
      )}

      {index?.exported && (
        <>
          <div className="results-pickers">
            <label className="results-field results-inline">
              Design
              <select className="sim-input" value={design} onChange={(e) => setDesign(e.target.value)} data-tour="results-design">
                {index.designs.map((d) => (
                  <option key={d.name} value={d.name}>
                    {d.name} {d.type ? `(${d.type})` : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="results-field results-inline">
              Setup
              <select className="sim-input" value={setup} onChange={(e) => setSetup(e.target.value)} data-tour="results-setup">
                {solvedSetups.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            {solvedSetups.length === 0 && design && <span className="muted">No solved setup in this design.</span>}
          </div>

          {data?.errors?.length > 0 && (
            <ul className="sim-warnings" data-tour="results-export-problems">
              {data.errors.map((e, i) => (
                <li key={i}>Export problem - {e}</li>
              ))}
            </ul>
          )}

          <div className="results-tabs" role="tablist" aria-label="Results">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={'results-tab' + (tab === t.id ? ' active' : '')}
                onClick={() => setTab(t.id)}
                data-tour={`results-tab-${t.id}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {!data && setup && (
            <p className="muted">
              <Loader2 size={14} className="spin" /> Loading…
            </p>
          )}
          {data && (
            <div role="tabpanel" key={`${design}/${setup}/${data.exported_at}`} data-tour="results-panel">
              {tab === 'sparams' && <SParamsTab data={data} />}
              {tab === 'convergence' && <ConvergenceTab data={data} />}
              {tab === 'mesh' && <MeshTab aedtPath={projectPath} design={design} setup={setup} data={data} />}
              {tab === 'meshstats' && <MeshStatsTab data={data} />}
              {tab === 'profile' && <ProfileTab data={data} />}
            </div>
          )}
        </>
      )}
      {!index && !error && (
        <EmptyState icon={ChartLine} title="Open an AEDT project to see its results.">
          {aedtOff
            ? 'This computer cannot run AEDT, so a project cannot be exported here. Open a project whose results were exported on another computer.'
            : "Type or browse to a solved .aedt project above, or use the last build's. Export reads its convergence, mesh, S-parameters and solver profile in the background; no AEDT window opens."}
        </EmptyState>
      )}
    </>
  )
}

// The simulator whose results the page shows, remembered across visits: Ansys (an AEDT project's exported results) or
// Palace (a job's answer, mesh and fields).
const ENGINE_KEY = 'qudes.results.engine'

/**
 * The Results page: AEDT results shown natively (Ansys), or a Palace job's results, final mesh and fields
 * (components/results/PalaceResults.jsx).
 *
 * @returns {JSX.Element}
 */
export default function Results() {
  const [engine, setEngine] = useState(() => {
    try {
      return wsStorage.getItem(ENGINE_KEY) === 'palace' ? 'palace' : 'ansys'
    } catch {
      return 'ansys'
    }
  })
  const pick = (e) => {
    setEngine(e)
    try {
      wsStorage.setItem(ENGINE_KEY, e)
    } catch {
      // Storage is unavailable, so only this visit remembers.
    }
  }
  return (
    <div className="results-page">
      <div className="design-toolbar">
        <h1>Results</h1>
        <span className="results-seg" role="group" aria-label="Simulator" data-tour="results-engine">
          {[['ansys', 'Ansys'], ['palace', 'Palace']].map(([id, label]) => (
            <button key={id} type="button" className={'btn btn-small' + (engine === id ? ' active' : '')} onClick={() => pick(id)}>
              {label}
            </button>
          ))}
        </span>
      </div>
      {engine === 'palace' ? <PalaceResults /> : <AnsysResults />}
    </div>
  )
}
