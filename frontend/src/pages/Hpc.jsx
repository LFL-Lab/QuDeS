import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { AudioWaveform, Ban, Download, FileText, FolderOpen, Loader2, RefreshCw, RotateCcw, Send, Square, Trash2 } from 'lucide-react'
import { api, setHpcHost } from '../api/client.js'
import { visibleInterval } from '../utils/visibleInterval.js'
import { apiErrorText } from '../api/errors.js'
import HpcLogin from '../components/HpcLogin.jsx'
import RemoteBrowser from '../components/RemoteBrowser.jsx'
import HpcResources from '../components/HpcResources.jsx'
import AccountUsage, { accountNote } from '../components/AccountUsage.jsx'
import { HPC_SESSIONS_CHANGED } from '../hpc/sessionsEvent.js'
import { checkSlurm } from '../hpc/checkSlurm.js'
import { countText, fmtDuration, requestedCores, timeLines } from '../hpc/queueTime.js'
import '../components/SimSettings.css'
import './Design.css'
import ResweepPanel from '../components/ResweepPanel.jsx'
import { downloadText, queueText } from '../hpc/duration.js'
import { parallelHint } from '../hpc/parallelism.js'
import { onChanged } from '../workspace/workspace.js'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import { slurmStateLabel, statusLabel } from '../utils/statusLabel.js'
import { formatBytes } from '../utils/formatBytes.js'
import './Hpc.css'

// localStorage key of the page's settings.
const STORE_KEY = 'qudes.hpc.settings.v1'
/** A host name normalized for comparison: trimmed and lower case. */
const lowerHost = (h) => String(h || '').trim().toLowerCase()
const DEFAULTS = {
  // Whether the user has typed in a setup box, so that a cleared box stays empty when the site defaults are read.
  setupEdited: { slurm: false, palace: false },
  host: '',
  port: 22,
  user: '',
  key_path: '',
  // The remote folder is one of the user's storage places on the cluster plus a subfolder, or remote_base as typed
  // when no storage place is found.
  storage: '',
  subfolder: '',
  remote_base: '~/aedt_runs',
  auto_fetch: false,
  slurm: {
    partition: '',
    account: '',
    time: '04:00:00',
    // Each resource is written into the script only when set (see checkSlurm).
    nodes: '',
    ntasks: '',
    ntasks_per_node: '',
    cpus: 8,
    mem: '32G',
    mem_per_cpu: '',
    gpus: '',
    gpus_per_node: '',
    extra_sbatch: '',
    setup: '',
    command: '',
    solve_target: '',
  },
  // Palace jobs: the setup lines (modules, the Python environment with meshwell), the palace command, and the device
  // Palace solves on. GPU needs a GPU build of Palace and runs one MPI task per GPU.
  palace: { setup: '', palace_cmd: '', device: 'CPU' },
}
// Each entry: [settings key, label, #SBATCH flag, placeholder].
const RESOURCE_FIELDS = [
  ['nodes', 'Nodes', 'nodes', 'e.g. 1'],
  ['ntasks', 'Tasks (total)', 'ntasks', 'e.g. 1'],
  ['ntasks_per_node', 'Tasks per node', 'ntasks-per-node', ''],
  ['cpus', 'CPUs per task', 'cpus-per-task', 'e.g. 8'],
  ['mem', 'Memory per node', 'mem', 'e.g. 32G'],
  ['mem_per_cpu', 'Memory per CPU', 'mem-per-cpu', 'e.g. 4G'],
  ['gpus', 'GPUs (total)', 'gpus', 'e.g. 2 or a100:2'],
  ['gpus_per_node', 'GPUs per node', 'gpus-per-node', 'e.g. 4'],
]
/**
 * True for a finished new-sweep job that did not complete (timeout, out of memory, canceled, and so on).
 *
 * Its sweep is already in the project on the cluster, so the button re-runs it with other Slurm settings instead of
 * adding another sweep.
 */
const isRerun = (j) => !!j.resweep && FINAL.has(j.state) && j.state !== 'COMPLETED'
// Slurm (and app) job states after which a job no longer changes.
const FINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT', 'OUT_OF_MEMORY', 'NODE_FAIL', 'PREEMPTED', 'BOOT_FAIL', 'DEADLINE', 'SUBMIT_FAILED'])
const STATE_CLASS = { COMPLETED: 'ok', RUNNING: 'run', PENDING: 'wait', UPLOADING: 'wait' }
// A log box within this many pixels of its bottom keeps following new lines.
const LOG_STICK_PX = 24

/** The stored settings over the defaults; the nested slurm and palace groups are merged one level deep. */
function loadSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
    return {
      ...DEFAULTS,
      ...stored,
      slurm: { ...DEFAULTS.slurm, ...(stored.slurm || {}) },
      palace: { ...DEFAULTS.palace, ...(stored.palace || {}) },
    }
  } catch {
    return DEFAULTS
  }
}

/** A Unix time (s) as a local date and time, or a dash. */
function fmtTime(t) {
  return t ? new Date(t * 1000).toLocaleString() : '—'
}

/**
 * One log file in a scrollable box.
 *
 * The box follows the end of the log while it is scrolled to the bottom, and stays put when the reader scrolls up.
 */
function LogBox({ title, text, tone }) {
  const ref = useRef(null)
  const stick = useRef(true)
  useEffect(() => {
    const box = ref.current
    if (box && stick.current) box.scrollTop = box.scrollHeight
  }, [text])
  const onScroll = (e) => {
    const box = e.currentTarget
    stick.current = box.scrollHeight - box.scrollTop - box.clientHeight < LOG_STICK_PX
  }
  return (
    <div className="hpc-logbox">
      <div className="hpc-logtitle mono">{title}</div>
      <pre ref={ref} className={'code-block hpc-log' + (tone ? ` ${tone}` : '')} tabIndex={0} onScroll={onScroll}>
        {text}
      </pre>
    </div>
  )
}

/** Reads both output files of a job: {log, err (null when there is no .err file), outPath, errPath, at}. */
async function readLog(id) {
  const response = await api.hpc.log(id)
  return {
    log: response.log || '',
    err: response.err ?? null,
    outPath: response.out_path || null,
    errPath: response.err_path || null,
    at: Date.now(),
  }
}

/** The last part of a remote (POSIX) path. */
const baseName = (p) => (p ? p.slice(p.lastIndexOf('/') + 1) : '')

/**
 * The cluster choice shown when logged in to several clusters: which one the job settings below are for and where a
 * job is submitted. It is not shown with a single login, since there is nothing to choose.
 */
function RunOn({ hosts, value, clusters, onChange }) {
  const name = (host) => clusters.find((c) => lowerHost(c.host) === lowerHost(host))?.name
  return (
    <section className="hpc-card hpc-run-on" data-tour="hpc-run-on">
      <span className="hpc-run-on-label" id="hpc-run-on">Run on</span>
      <div className="sch-tabs" role="radiogroup" aria-labelledby="hpc-run-on">
        {hosts.map((h) => (
          <button key={lowerHost(h)} type="button" role="radio" aria-checked={lowerHost(h) === lowerHost(value)}
            className={'sch-tab' + (lowerHost(h) === lowerHost(value) ? ' active' : '')} title={h} onClick={() => onChange(h)}>
            {name(h) ? `${name(h)} (${h})` : h}
          </button>
        ))}
      </div>
      <span className="sim-hint">
        The job settings, queue and storage below are this cluster&apos;s; each job in the list keeps running on its own.
      </span>
    </section>
  )
}

/**
 * Asked before a download starts: how big it is and where it goes.
 *
 * The size comes from one `du` on the cluster, so nothing is copied yet. The destination defaults to the local
 * project's folder, the only place where the download replaces the project's own results.
 */
function DownloadPrompt({ entry, palace = false, onDest, onPick, onStart, onReplace, onCancel }) {
  const { info, error, dest, busy, existing } = entry
  const withoutTrailingSlash = (folder) => folder.replace(/[\\/]+$/, '')
  const sameAsProject = info && (!dest.trim() || withoutTrailingSlash(dest.trim()) === withoutTrailingSlash(info.default_dir))
  return (
    <div className="hpc-download" data-testid="download-prompt">
      {!info && !error && <div className="muted hpc-msg">Reading the size of the results on the cluster...</div>}
      {error && <div className="shape-error hpc-msg">{error}</div>}
      {info && (
        <>
          <div>
            <strong>Download size:</strong>{' '}
            {info.bytes == null ? 'could not be read' : formatBytes(info.bytes)}
            <span className="muted hpc-msg"> ({palace ? info.remote_path : `${info.remote_path} and the solved .aedt`})</span>
          </div>
          <label className="hpc-download-dest">
            Save to
            <input className="sim-input" value={dest} aria-label="Download folder" onChange={(e) => onDest(e.target.value)} />
            <button type="button" className="btn btn-small" onClick={onPick} disabled={busy} data-tour="hpc-dl-browse">
              <FolderOpen size={13} /> Browse
            </button>
          </label>
          <div className="muted hpc-msg">
            {palace
              ? 'Saved in this folder: results.json, postpro/, view/ and the Slurm logs. Files of the same name are replaced after you confirm.'
              : sameAsProject
              ? 'This is the local project\'s folder: its .aedtresults is replaced by the HPC one and the solved .aedt replaces the project (the previous one is kept as .aedt.pre_hpc).'
              : 'Saved as a copy in this folder: <name>.aedtresults, <name>.aedt and the Slurm log. The local project is not touched.'}
          </div>
          <div className="muted hpc-msg">Method: SFTP over your SSH login (file by file, no rsync), through the app's backend.</div>
        </>
      )}
      {existing && (
        <div className="hpc-replace" role="alertdialog" aria-label="Replace existing files?">
          <strong>These already exist in {dest.trim() || info?.default_dir}:</strong>
          <ul>
            {existing.map((f) => (
              <li key={f.path}>
                {f.name} ({formatBytes(f.bytes)}, modified {fmtTime(f.modified)})
              </li>
            ))}
          </ul>
          <div>Do you want to replace them with the downloaded results? Pick another folder to keep both.</div>
          <div className="hpc-download-actions">
            <button type="button" className="btn btn-primary btn-small" onClick={onReplace} disabled={busy} data-tour="hpc-dl-replace">
              Replace
            </button>
            <button type="button" className="btn btn-small" onClick={onPick} disabled={busy} data-tour="hpc-dl-other">
              <FolderOpen size={13} /> Choose another folder
            </button>
          </div>
        </div>
      )}
      <div className="hpc-download-actions">
        <button type="button" className="btn btn-primary btn-small" onClick={onStart} data-tour="hpc-dl-start"
          disabled={!info || busy || !dest.trim() || !!existing}>
          <Download size={13} /> Download
        </button>
        <button type="button" className="btn btn-small" onClick={onCancel} data-tour="hpc-dl-cancel">
          Cancel
        </button>
      </div>
    </div>
  )
}

/** The open log of a job: its stdout and stderr files, the last 200 lines of each. */
function JobLogs({ entry }) {
  return (
    <div className="hpc-logs" data-testid="job-logs">
      <LogBox title={baseName(entry.outPath) || 'Slurm output'} text={entry.log || '(empty)'} />
      {entry.err !== null && <LogBox title={baseName(entry.errPath) || 'Slurm errors'} text={entry.err || '(empty)'} tone="hpc-log-err" />}
      {entry.err === null && entry.outPath && (
        <div className="muted hpc-msg">No separate .err file for this job: its errors are in the .out above.</div>
      )}
      <div className="muted hpc-msg">
        Last 200 lines · read {new Date(entry.at).toLocaleTimeString()} · press Refresh to read them again
      </div>
    </div>
  )
}

/** Time allocated to the jobs ahead and the estimated wait, all upper bounds. */
function QueueTimes({ q }) {
  const t = timeLines(q)
  const jobs = q.jobs || []
  const total = q.ahead + q.running
  const listed = total > jobs.length ? ` of ${total}` : ''
  return (
    <div className="hpc-queue-times" data-testid="queue-times">
      {t.start && <div className="hpc-queue-eta">{t.start}{t.done && <span className="muted"> · {t.done}</span>}</div>}
      {t.allocated && <div className="muted">{t.allocated}</div>}
      {(t.start || t.allocated) && (
        <div className="muted hpc-queue-note">
          Upper bounds: every job is assumed to run for its whole time limit, and most end sooner; the real order also depends on priority.
        </div>
      )}
      {jobs.length > 0 && (
        <details className="hpc-queue-jobs">
          <summary>Time allocated to each job ({jobs.length}{listed})</summary>
          <ul>
            {jobs.map((j, i) => (
              <li key={i}>
                {j.state === 'RUNNING' ? 'running' : 'waiting'} · {j.cpus} core{j.cpus === 1 ? '' : 's'} ·{' '}
                {j.limit_s == null ? 'no time limit' : `limit ${fmtDuration(j.limit_s)}`}
                {j.state === 'RUNNING' && j.left_s != null && ` · ${fmtDuration(j.left_s)} left`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

const PALACE_KINDS = { electrostatic: 'Electrostatic (capacitance matrix)', eigenmode: 'Eigenmode', driven: 'Driven (S-parameters)',
  mode: 'Mode analysis (2D cross-section)', magnetostatic: 'Magnetostatic', transient: 'Transient' }

/**
 * What the chosen Palace bundle holds (GET /palace/bundle-info): the problem, the mesh, the conductors, ports and
 * junctions, and any of its files that are missing.
 */
function BundleSummary({ bundle }) {
  if (!bundle) return null
  if (bundle.error) return <span className="hpc-remote-path bad">{bundle.error}</span>
  const missing = Object.entries(bundle.files || {}).filter(([, ok]) => !ok).map(([n]) => n)
  const p = bundle.ports || {}
  const s = bundle.solver || {}
  return (
    <span className="hpc-remote-path" data-testid="bundle-summary">
      {PALACE_KINDS[bundle.kind] || bundle.kind}
      {bundle.kind === 'driven' && s.min_ghz != null && ` ${s.min_ghz}-${s.max_ghz} GHz`}
      {bundle.kind === 'eigenmode' && s.target_ghz != null && `, ${s.n_modes} modes near ${s.target_ghz} GHz`}
      {' · '}
      {bundle.signals?.length || 0} conductor(s), {p.lumped || 0} lumped / {p.wave || 0} wave port(s), {p.junction || 0} junction(s)
      {' · '}
      {bundle.mesh?.prebuilt ? `mesh from the Mesh page (${bundle.mesh.mesher})` : `meshed on the cluster (${bundle.mesh?.mesher})`}
      {missing.length > 0 && <strong> · missing: {missing.join(', ')}</strong>}
    </span>
  )
}

// Pause (ms) after typing a path before it is read on the backend.
const TYPING_PAUSE_MS = 300
// Interval (ms) of the job-list poll and of the "waiting" clock while jobs are in flight.
const JOB_POLL_MS = 5000
const JOB_KINDS = [['aedt', 'AEDT project'], ['palace', 'Palace bundle']]
const PALACE_PARALLEL_NOTE = 'Palace runs one MPI process per task (Tasks; 1 when blank) - on GPUs one task per GPU. CPUs per task speed up only the meshing on the cluster; memory must hold the mesh and the solver for every task on a node.'

/** CSS class of a job's state badge: its own class, else 'bad' for another final state, else none. */
function jobStateClass(state) {
  if (STATE_CLASS[state]) return STATE_CLASS[state]
  return FINAL.has(state) ? 'bad' : ''
}

/** CSS class of a download's state badge. */
function fetchStateClass(state) {
  if (state === 'done') return 'ok'
  if (state === 'failed') return 'bad'
  return 'wait'
}

/** A copy of `object` without `key`. */
function withoutKey(object, key) {
  const { [key]: _removed, ...rest } = object
  return rest
}

/** The last part of a local path, ignoring trailing slashes of either kind. */
function lastPathPart(path) {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
}

/** The job type the page opens on: what the link asks for (a Palace bundle or an AEDT project), else the last one. */
function initialJobKind(params, settings) {
  if (params.get('palace')) return 'palace'
  if (params.get('aedt')) return 'aedt'
  return settings.job_kind || 'aedt'
}

/**
 * The settings with a cluster's site defaults filled in.
 *
 * The site's host and port fill an empty Host box only when `offerHost` is set (the first config read), because a
 * box emptied later ("New host…" or cleared) is empty on purpose. A remembered partition the site does not list gives
 * way to the site default, and an empty setup box takes the site's module loads until the user has edited that box.
 */
function withSiteDefaults(settings, site, offerHost) {
  const slurm = { ...settings.slurm }
  if (site.partitions?.length && !site.partitions.some((q) => q.name === settings.slurm.partition)) {
    slurm.partition = site.default_partition
  }
  if (site.default_setup && !settings.setupEdited?.slurm && !settings.slurm.setup) slurm.setup = site.default_setup
  const palace = { ...settings.palace }
  if (site.palace?.default_setup && !settings.setupEdited?.palace && !settings.palace.setup) palace.setup = site.palace.default_setup
  if (site.palace?.palace_cmd && !settings.palace.palace_cmd) palace.palace_cmd = site.palace.palace_cmd
  const keepPort = settings.host || !offerHost
  return {
    ...settings,
    host: settings.host || (offerHost ? site.host : settings.host),
    port: keepPort ? settings.port : site.port || 22,
    subfolder: settings.subfolder || site.default_subfolder,
    slurm,
    palace,
  }
}

/**
 * The settings checked against what the cluster says about the user after login.
 *
 * A remembered storage place or account that no longer exists gives way to the first place and the default account.
 * The partitions are the cluster's: a remembered one it does not have gives way to the site's default when the
 * cluster has it, else to the cluster's own default, else to its first.
 */
function withUserInfo(settings, info, sitePartition) {
  const storage = info.storage.some((x) => x.name === settings.storage) ? settings.storage : info.storage[0]?.name || ''
  const accountGone = info.accounts.length && !info.accounts.includes(settings.slurm.account)
  const slurm = { ...settings.slurm, account: accountGone ? info.default_account || info.accounts[0] : settings.slurm.account }
  if (info.partitions?.length && !info.partitions.includes(settings.slurm.partition)) {
    if (info.partitions.includes(sitePartition)) slurm.partition = sitePartition
    else slurm.partition = info.default_partition || info.partitions[0]
  }
  return { ...settings, storage, slurm }
}

/**
 * The logged-in cluster the job settings are for and where a job is submitted.
 *
 * With one login it is that cluster. With several it is the one chosen under the login (remembered), else the one in
 * the login form, else the first. Empty when no cluster is logged in.
 */
function pickRunHost(connectedHosts, settings) {
  const matches = (host, wanted) => lowerHost(host) === lowerHost(wanted)
  if (connectedHosts.length > 1) {
    const chosen = connectedHosts.find((h) => matches(h, settings.run_host))
    if (chosen) return chosen
  }
  return connectedHosts.find((h) => matches(h, settings.host)) || connectedHosts[0] || ''
}

/** The placeholder of the Account box when there is no account list to pick from. */
function accountPlaceholder(connected, userInfo) {
  if (!connected) return 'listed after you connect'
  return userInfo ? 'no Slurm accounts found' : 'looking…'
}

/** A download's state as its badge says it: the progress while it runs, else the state. */
function fetchLabel(fetch, nowMs) {
  if (fetch.state === 'running') return `downloading ${downloadText(fetch, nowMs, formatBytes)}`
  return statusLabel(fetch.state)
}

/** A labeled form field of the job settings; `hidden` leaves it out. */
function Field({ label, children, wide, hidden }) {
  if (hidden) return null
  return (
    <label className={'hpc-field' + (wide ? ' wide' : '')}>
      <span>{label}</span>
      {children}
    </label>
  )
}

/**
 * HPC: run AEDT projects and Palace bundles on a Slurm cluster.
 *
 * One SSH login (a password or key, in HpcLogin) carries the whole cycle: upload, sbatch, polling, and
 * downloading the .aedtresults next to the local project. The host and the partitions come from the site config
 * (config/site.json), not from the code; the user's Slurm accounts and storage places (home, scratch, the accounts'
 * project folders) are read on the cluster after login.
 *
 * @returns {JSX.Element}
 */
export default function Hpc() {
  const [params] = useSearchParams()
  // Coming from a build (Simulate page, Ansys + HPC), the built design's setup is the one solved.
  const [settings, setSettings] = useState(() => {
    const s = loadSettings()
    const target = params.get('target')
    return target ? { ...s, slurm: { ...s.slurm, solve_target: target } } : s
  })
  const [aedtPath, setAedtPathState] = useState(() => params.get('aedt') || settings.aedt_path || '')
  // The job type switch picks what is submitted: an AEDT project or a Palace bundle. Coming from a Palace build on the
  // Simulate page, the bundle is the folder written there.
  const [palaceDir, setPalaceDir] = useState(params.get('palace') || settings.palace?.bundle_dir || '')
  const [jobKind, setJobKind] = useState(() => initialJobKind(params, settings))
  const palaceMode = jobKind === 'palace'
  // What the bundle folder holds (its manifest.json), read again when the folder changes.
  const [bundle, setBundle] = useState(null)
  useEffect(() => {
    const dir = palaceDir.trim()
    if (!palaceMode || !dir) {
      setBundle(null)
      return undefined
    }
    let cancelled = false
    const timer = setTimeout(() => {
      api.palace
        .bundleInfo(dir)
        .then((info) => !cancelled && setBundle(info))
        .catch((e) => !cancelled && setBundle({ error: apiErrorText(e) }))
    }, TYPING_PAUSE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [palaceDir, palaceMode])
  // The project's setups, read from the .aedt: {targets, designs} or {error}.
  const [projectSetups, setProjectSetups] = useState(null)
  useEffect(() => {
    const path = aedtPath.trim().replace(/^"|"$/g, '')
    if (!/\.aedt$/i.test(path)) {
      setProjectSetups(null)
      return undefined
    }
    let cancelled = false
    const timer = setTimeout(() => {
      api.hpc
        .aedtSetups(path)
        .then((setups) => !cancelled && setProjectSetups(setups))
        .catch((err) => !cancelled && setProjectSetups({ error: apiErrorText(err) }))
    }, TYPING_PAUSE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [aedtPath])
  // The login status of every cluster, keyed by lower-case host. Several clusters can be logged in at once.
  const [statuses, setStatuses] = useState({})
  const onStatus = useCallback((host, event) => {
    setStatuses((previous) => ({ ...previous, [lowerHost(host || event.host)]: { ...event, host: event.host || host } }))
    window.dispatchEvent(new Event(HPC_SESSIONS_CHANGED))
  }, [])
  useEffect(() => {
    let cancelled = false
    api.hpc
      .sessions()
      .then((list) => {
        if (cancelled) return
        list.forEach((session) => {
          if (session.host) onStatus(session.host, session)
        })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [onStatus])
  const connectedHosts = Object.values(statuses).filter((st) => st.state === 'connected' && st.host).map((st) => st.host)
  const runHost = pickRunHost(connectedHosts, settings)
  // Set during render so it is in place before the effects below ask the cluster anything.
  setHpcHost(runHost)
  const status = (runHost && statuses[lowerHost(runHost)]) || statuses[lowerHost(settings.host)] || { state: 'disconnected' }
  const hostUp = (host) => connectedHosts.some((h) => lowerHost(h) === lowerHost(host))
  const [jobs, setJobs] = useState([])
  // With jobs on more than one cluster, or several logins, each job says where it runs.
  const manyHosts = connectedHosts.length > 1 || new Set(jobs.map((j) => lowerHost(j.host)).filter(Boolean)).size > 1
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(null)
  const [script, setScript] = useState(null)
  const [logs, setLogs] = useState({})
  // A clock for the "waiting ..." text of pending jobs. It ticks every 5 s, and only while a job is pending or downloading.
  const [nowMs, setNowMs] = useState(() => Date.now())
  // Job ids with the "new frequency sweep" panel open.
  const [resweeps, setResweeps] = useState({})
  // Job id -> {info, dest, error, busy} while its download prompt is open.
  const [downloads, setDownloads] = useState({})
  const [site, setSite] = useState({ host: '', port: 22, default_subfolder: 'aedt_runs', partitions: [], clusters: [] })
  // {accounts, default_account, storage} once logged in.
  const [userInfo, setUserInfo] = useState(null)
  // A cluster may run only some job types (site.json "jobs"; a GPU cluster without AEDT, say). The page opens on
  // one it runs, and the other type's tab says where to log in for it.
  const runsAedt = !site.jobs || site.jobs.includes('aedt')
  const aedtClusters = (site.clusters || []).filter((c) => !c.jobs || c.jobs.includes('aedt'))
  useEffect(() => {
    if (!runsAedt && !params.get('aedt')) setJobKind('palace')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per cluster, then the user's tab choice stands
  }, [site.host, runsAedt])
  const [browsing, setBrowsing] = useState(false)

  // The site defaults (partitions, setup commands) of the cluster on the host, or of the site's first cluster until a
  // host is set. They are read again when the host changes, since each of the site's clusters has its own.
  const hostKey = runHost || (settings.host || '').trim()
  // The site's host fills an empty Host box only on the first config read; see withSiteDefaults.
  const siteHostOffered = useRef(false)
  useEffect(() => {
    let cancelled = false
    api.hpc
      .config(hostKey)
      .then((c) => {
        if (cancelled) return
        setSite(c)
        const offerHost = !siteHostOffered.current
        siteHostOffered.current = true
        setSettings((previous) => withSiteDefaults(previous, c, offerHost))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [hostKey])

  useEffect(() => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(settings))
    } catch {
      // Storage unavailable: the settings last for this page only.
    }
  }, [settings])

  const set = (key, value) => setSettings((previous) => ({ ...previous, [key]: value }))
  // The project typed or picked is kept with the settings, as the bundle folder is, so it survives leaving the page.
  const setAedtPath = (path) => {
    setAedtPathState(path)
    set('aedt_path', path)
  }
  // The script shown must match the settings, so any change hides it until it is shown again; otherwise it would look
  // current. Settings are compared by value because the config and account refreshes set an equal copy.
  const settingsJson = JSON.stringify(settings)
  const scriptFor = useRef(settingsJson)
  useEffect(() => {
    if (scriptFor.current === settingsJson) return
    scriptFor.current = settingsJson
    setScript((current) => (current ? '' : current))
  }, [settingsJson])
  const setSlurm = (key, value) => setSettings((previous) => ({ ...previous, slurm: { ...previous.slurm, [key]: value } }))
  const connected = status.state === 'connected'

  // Once logged in, the user's accounts and storage places are read on the cluster. Remembered choices stay when they
  // still exist; otherwise the default account and the first place (home) are used.
  const [infoError, setInfoError] = useState(null)
  useEffect(() => {
    if (!connected) {
      setUserInfo(null)
      return undefined
    }
    let cancelled = false
    setInfoError(null)
    api.hpc
      .userInfo()
      .then((info) => {
        if (cancelled) return
        setUserInfo(info)
        setSettings((previous) => withUserInfo(previous, info, site.default_partition))
      })
      .catch((err) => !cancelled && setInfoError(apiErrorText(err)))
    return () => {
      cancelled = true
    }
  }, [connected, runHost])

  // Jobs waiting in the chosen partition, that is, ahead of a job submitted now. Read once per partition choice or
  // login and on the Refresh button, never polled.
  const partition = settings.slurm.partition
  // {partition, ahead, running}, {partition, error}, or null.
  const [queue, setQueue] = useState(null)
  const [queueBusy, setQueueBusy] = useState(false)
  // Who uses the user's accounts (now and the last days), read once the accounts are known and again on Refresh.
  const [usage, setUsage] = useState(null)
  const [usageBusy, setUsageBusy] = useState(false)
  const [usageError, setUsageError] = useState(null)
  const [usageTick, setUsageTick] = useState(0)
  const accountList = (userInfo?.accounts ?? []).join(',')
  useEffect(() => {
    setUsage(null)
    setUsageError(null)
    if (!connected || !accountList) {
      setUsageBusy(false)
      return undefined
    }
    let cancelled = false
    setUsageBusy(true)
    api.hpc
      .accountUsage(accountList.split(','))
      .then((report) => !cancelled && setUsage(report))
      .catch((err) => !cancelled && setUsageError(apiErrorText(err)))
      .finally(() => !cancelled && setUsageBusy(false))
    return () => {
      cancelled = true
    }
  }, [connected, runHost, accountList, usageTick])

  const [queueTick, setQueueTick] = useState(0)
  const cores = requestedCores(settings.slurm)
  // The wait estimate is for the cores requested when it was asked; a change of cores does not ask again.
  const coresRef = useRef(cores)
  useEffect(() => {
    coresRef.current = cores
  }, [cores])
  useEffect(() => {
    if (!connected || !partition.trim()) {
      setQueue(null)
      setQueueBusy(false)
      return undefined
    }
    let cancelled = false
    setQueueBusy(true)
    api.hpc
      .queue(partition.trim(), coresRef.current)
      .then((answer) => !cancelled && setQueue(answer))
      .catch((err) => !cancelled && setQueue({ partition: partition.trim(), error: apiErrorText(err) }))
      .finally(() => !cancelled && setQueueBusy(false))
    return () => {
      cancelled = true
    }
  }, [connected, runHost, partition, queueTick])

  const places = userInfo?.storage || []
  // The partitions are read from the cluster after login: those of the user's associations (a group-owned cluster's group
  // partitions), else every one sinfo lists. The site config only describes them, and stands in before login.
  const purposes = Object.fromEntries((site.partitions || []).map((q) => [q.name, q.purpose]))
  // The nodes of the user's partitions as the cluster describes them, read once per login.
  const [nodes, setNodes] = useState(null)
  const [nodesError, setNodesError] = useState('')
  const userParts = (userInfo?.partitions || []).join(',')
  useEffect(() => {
    if (!connected || !userParts) {
      setNodes(null)
      setNodesError('')
      return undefined
    }
    let cancelled = false
    setNodesError('')
    api.hpc
      .nodes(userParts.split(','))
      .then((answer) => !cancelled && setNodes(answer.nodes))
      .catch((e) => {
        if (cancelled) return
        setNodes(null)
        setNodesError(apiErrorText(e))
      })
    return () => {
      cancelled = true
    }
  }, [connected, runHost, userParts])
  const partitionList = userInfo?.partitions?.length
    ? userInfo.partitions.map((name) => ({ name, purpose: purposes[name] || '' }))
    : site.partitions || []
  // Before the user info arrives, and on clusters with storage places, the remote folder is a storage place plus a
  // subfolder; otherwise it is remote_base as typed. With storage but none chosen it is null.
  const useStorage = !userInfo || places.length > 0
  const place = places.find((x) => x.name === settings.storage)
  const subfolder = (settings.subfolder || '').replace(/^\/+|\/+$/g, '')
  let remoteBase = null
  if (place) remoteBase = `${place.path}${subfolder ? `/${subfolder}` : ''}`
  else if (!useStorage) remoteBase = settings.remote_base

  const loadJobs = useCallback(async (refresh = false) => {
    try {
      const next = await api.hpc.jobs(refresh)
      // The 5 s poll mostly brings the same list; keeping the old object then avoids a re-render.
      setJobs((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next))
    } catch (err) {
      setError(apiErrorText(err))
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    api.hpc
      .jobs(false)
      .then((list) => !cancelled && setJobs(list))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  // While anything is in flight, poll the job list. The backend itself polls Slurm once a minute and auto-fetches
  // finished jobs.
  const anyPending = jobs.some((j) => j.state === 'PENDING' || j.fetch?.state === 'running')
  useEffect(() => {
    if (!anyPending) return undefined
    return visibleInterval(() => setNowMs(Date.now()), JOB_POLL_MS)
  }, [anyPending])
  const active = jobs.some((j) => !FINAL.has(j.state) || j.fetch?.state === 'running')
  useEffect(() => {
    if (!active) return undefined
    return visibleInterval(() => loadJobs(false), JOB_POLL_MS)
  }, [active, loadJobs])
  // Jobs submitted, canceled or fetched elsewhere (by the assistant, say) are listed at once.
  useEffect(() => onChanged('hpc-jobs', () => loadJobs(false)), [loadJobs])

  async function act(name, fn) {
    setBusy(name)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(apiErrorText(err))
    } finally {
      setBusy(null)
    }
  }

  // The login's states arrive over its host's events socket (HpcLogin), open while the host is in the form.
  const connect = (password) =>
    act('connect', () =>
      api.hpc.connect({
        host: settings.host.trim(),
        port: Number(settings.port) || 22,
        user: settings.user.trim(),
        key_path: settings.key_path,
        password: password || null,
      }),
    )
  const disconnect = (host) =>
    act('disconnect', async () => {
      const answer = await api.hpc.disconnect(host)
      if (answer?.state) onStatus(host, answer)
    })
  // The Slurm settings are checked here first, and Preview and Submit wait until they make sense.
  const problems = checkSlurm(settings.slurm, { resources: site.resources, partition: settings.slurm.partition })
  // What the resources mean for AEDT's parallelism, the line under the Resources fields.
  const hint = parallelHint(settings.slurm)

  // A Palace job's Slurm options: the shared resources with the Palace setup lines and command. The job is named after
  // the bundle folder unless a name is set.
  const palaceSlurm = () => ({
    ...settings.slurm,
    setup: settings.palace.setup,
    palace_cmd: settings.palace.palace_cmd,
    device: settings.palace.device || 'CPU',
    mesh_only: !!settings.palace.mesh_only,
    job_name: settings.slurm.job_name || lastPathPart(palaceDir.trim()),
  })
  const submit = () =>
    act('submit', async () => {
      if (palaceMode) {
        await api.palace.submitBundle({
          bundle_dir: palaceDir,
          remote_base: remoteBase,
          slurm: palaceSlurm(),
          auto_fetch: settings.auto_fetch,
        })
      } else {
        await api.hpc.submit({ aedt_path: aedtPath, remote_base: remoteBase, slurm: settings.slurm, auto_fetch: settings.auto_fetch })
      }
      await loadJobs(false)
    })
  const preview = () =>
    act('preview', async () => {
      if (palaceMode) {
        setScript((await api.palace.script(palaceSlurm())).script)
        return
      }
      const name = aedtPath.split(/[\\/]/).pop() || 'project.aedt'
      setScript((await api.hpc.script(name, settings.slurm)).script)
    })

  // Opens the native file dialog on this computer, starting in the current project's folder.
  const browse = () =>
    act('browse', async () => {
      const folder = aedtPath.trim() ? aedtPath.trim().replace(/[\\/][^\\/]*$/, '') : null
      const { path } = await api.hpc.pickAedt(folder)
      if (path) setAedtPath(path)
    })

  async function latestBuild() {
    try {
      const job = await api.sim.currentJob(0)
      if (job?.paths?.aedt) setAedtPath(job.paths.aedt)
      else setError('No build yet - build a project on the Simulate page first, or type its path.')
    } catch (err) {
      setError(apiErrorText(err))
    }
  }

  // Patches an open download prompt; a prompt closed meanwhile stays closed.
  const setDownload = (id, patch) =>
    setDownloads((current) => {
      if (!current[id]) return current
      return { ...current, [id]: { ...current[id], ...patch } }
    })

  async function askDownload(id) {
    if (downloads[id]) return
    setDownloads((current) => ({ ...current, [id]: { info: null, dest: '', error: null, busy: false } }))
    try {
      const info = await api.hpc.fetchInfo(id)
      setDownload(id, { info, dest: info.default_dir })
    } catch (err) {
      setDownload(id, { error: apiErrorText(err) })
    }
  }

  async function pickDownloadFolder(id) {
    setDownload(id, { busy: true })
    try {
      const { path } = await api.hpc.pickFolder(downloads[id]?.dest)
      if (path) setDownload(id, { dest: path, existing: null })
    } catch (err) {
      setDownload(id, { error: apiErrorText(err) })
    } finally {
      setDownload(id, { busy: false })
    }
  }

  // A download first looks at the chosen folder. Anything already there, such as an earlier download of this job, is
  // listed and the user decides to replace it or pick another folder. An empty folder needs no question.
  async function startDownload(id, replace = false) {
    const { dest } = downloads[id]
    setDownload(id, { busy: true, error: null })
    try {
      if (!replace) {
        const { existing } = await api.hpc.fetchInfo(id, dest.trim())
        if (existing?.length) {
          setDownload(id, { busy: false, existing })
          return
        }
      }
      await api.hpc.fetch(id, dest.trim())
      setDownloads((current) => withoutKey(current, id))
      await loadJobs()
    } catch (err) {
      setDownload(id, { busy: false, error: apiErrorText(err) })
    }
  }

  const toggleResweep = (id) =>
    setResweeps((current) => (current[id] ? withoutKey(current, id) : { ...current, [id]: true }))

  // Runs a different sweep on the cluster from the solution already there. The new job shares the first job's folder,
  // so downloading it brings back the project with the new sweep.
  async function submitResweep(id, { design, setup, sweep, slurm }, rerun = false) {
    // A rerun's sweep is already in the project, so only the Slurm settings change.
    if (rerun) await api.hpc.rerun(id, slurm)
    else await api.hpc.resweep(id, design, setup, sweep, slurm)
    setResweeps((current) => withoutKey(current, id))
    await loadJobs(true)
  }

  // A job's Slurm output files (slurm-<id>.out and .err) are shown or hidden under it by its log button; the Jobs
  // Refresh button re-reads the open ones.
  async function toggleLog(id) {
    if (logs[id]) {
      setLogs((current) => withoutKey(current, id))
      return
    }
    try {
      const entry = await readLog(id)
      setLogs((current) => ({ ...current, [id]: entry }))
    } catch (err) {
      setError(apiErrorText(err))
    }
  }

  // Re-reads every open log; a log closed while it was being read stays closed. The first failure is rethrown.
  async function refreshLogs() {
    const ids = Object.keys(logs)
    const results = await Promise.allSettled(ids.map(readLog))
    setLogs((current) => {
      const next = { ...current }
      results.forEach((result, i) => {
        if (result.status === 'fulfilled' && next[ids[i]]) next[ids[i]] = result.value
      })
      return next
    })
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  const chooseJobKind = (kind) => {
    setJobKind(kind)
    set('job_kind', kind)
    setScript('')
  }
  const changeBundleDir = (dir) => {
    setPalaceDir(dir)
    set('palace', { ...settings.palace, bundle_dir: dir })
  }
  const browseBundle = () =>
    act('browse-bundle', async () => {
      const { path } = await api.hpc.pickFolder(palaceDir.trim() || null)
      if (path) changeBundleDir(path)
    })
  // The clusters offered at login: the site's list, else its single host, else none.
  let loginClusters = []
  if (site.clusters?.length) loginClusters = site.clusters
  else if (site.host) loginClusters = [{ name: '', host: site.host, port: site.port }]
  // Memory per node and memory per CPU exclude each other in Slurm, so filling one disables the other.
  const resourceDisabled = (key) => {
    if (key === 'mem') return !!String(settings.slurm.mem_per_cpu ?? '').trim()
    if (key === 'mem_per_cpu') return !!String(settings.slurm.mem ?? '').trim()
    return false
  }
  // The line under the remote folder: what is missing before it is known, else the folder itself.
  const remoteFolderNote = () => {
    if (!connected) return 'Your home, scratch and project folders are listed after you connect.'
    if (infoError) return `Could not read your folders and accounts: ${infoError}`
    if (!userInfo) return 'Looking up your folders and accounts…'
    if (!place) return 'Pick a place.'
    if (place.exists) return remoteBase
    return `${place.name} not found on the cluster (tried ${place.path}).`
  }
  const submitPath = palaceMode ? palaceDir : aedtPath
  const remoteFolderMissing = !remoteBase || (useStorage && !place?.exists)
  const submitBlocked = !connected || !submitPath.trim() || !!busy || remoteFolderMissing || problems.length > 0
  const submitTitle = () => {
    if (!connected) return 'Connect first'
    if (problems.length) return 'Fix the job settings first'
    return palaceMode ? 'Upload the bundle and sbatch it' : 'Upload the project and sbatch it'
  }
  // A folder picked on the cluster is stored as the storage place plus the folder inside it, because the storage path
  // can differ per user.
  const pickRemoteFolder = (path) => {
    set('subfolder', path === place.path ? '' : path.slice(place.path.length).replace(/^\/+/, ''))
    setBrowsing(false)
  }
  const refreshJobs = () =>
    act('refresh', async () => {
      await loadJobs(true)
      await refreshLogs()
    })
  const closeDownload = (id) => setDownloads((current) => withoutKey(current, id))
  const stopDownload = (job) =>
    act('stop-download', async () => {
      await api.hpc.cancelFetch(job.id)
      await loadJobs(true)
    })
  // A job may have run for hours, so canceling (scancel) asks first and names it.
  const cancelJob = (job) => {
    const state = String(job.state || '').toLowerCase()
    const question = `Cancel ${job.name || job.id} (Slurm job ${job.slurm_id}, ${state})? scancel stops it on the cluster; what it has written stays.`
    if (!window.confirm(question)) return
    act('cancel', async () => {
      await api.hpc.cancel(job.id)
      await loadJobs(true)
    })
  }
  const forgetJob = (job) =>
    act('forget', async () => {
      await api.hpc.forget(job.id)
      await loadJobs()
    })
  const queueNote = () => {
    if (!connected) return 'Connect to see the queue'
    if (queueBusy) return 'Checking…'
    if (queue?.error) return queue.error
    if (queue) return countText(queue)
    return '—'
  }
  // A job's Results cell: the download's state and size, a stop button while it runs, and where it is saved.
  const renderFetch = (j) => (
    <>
      <span className={`hpc-state ${fetchStateClass(j.fetch.state)}`} title={j.fetch.message}>
        {fetchLabel(j.fetch, nowMs)}
        {j.fetch.state === 'done' && j.fetch.done_bytes > 0 && ` · ${formatBytes(j.fetch.done_bytes)}`}
      </span>
      {j.fetch.state === 'running' && (
        <button type="button" className="icon-btn" data-testid="download-stop" title="Stop the download (partial files are removed)"
          aria-label="Stop the download" onClick={() => stopDownload(j)}>
          <Ban size={13} />
        </button>
      )}
      {j.fetch.dest_dir && !['failed', 'cancelled'].includes(j.fetch.state) && (
        <div className="muted hpc-msg" title={j.fetch.message}>
          {j.fetch.state === 'done' ? 'saved in' : 'saving to'} {j.fetch.dest_dir}
        </div>
      )}
    </>
  )

  return (
    <div className="hpc-page">
      <div className="design-toolbar">
        <h1>HPC</h1>
      </div>

      <HpcLogin settings={settings} set={set} statuses={statuses} onStatus={onStatus} busy={busy} onConnect={connect}
        onDisconnect={disconnect}
        clusters={loginClusters} />

      {connectedHosts.length > 1 && (
        <RunOn hosts={connectedHosts} value={runHost} clusters={site.clusters || []} onChange={(h) => set('run_host', h)} />
      )}

      {/* The site's reference card, once logged in to that cluster. */}
      {connected && lowerHost(status.host) === lowerHost(site.host) && (site.resources || nodes?.length > 0 || nodesError) && (
        <HpcResources resources={site.resources} partitions={partitionList} partition={settings.slurm.partition} nodes={nodes}
          nodesError={nodesError}
          title={`${site.name || site.host} resources`} />
      )}

      {error && <div className="banner banner-error">{error}</div>}

      <section className="hpc-card" data-tour="hpc-submit-card">
        <div className="sch-tabs hpc-kind" role="tablist" aria-label="Job type">
          {JOB_KINDS.map(([kind, label]) => (
            <button key={kind} type="button" role="tab" aria-selected={jobKind === kind}
              className={'sch-tab' + (jobKind === kind ? ' active' : '')} onClick={() => chooseJobKind(kind)}>
              {label}
            </button>
          ))}
        </div>
        <h2>{palaceMode ? 'Submit a Palace job' : 'Submit an AEDT project'}</h2>
        {palaceMode && (
          <p className="sim-hint">
            A Palace bundle is written on the Simulate page (Palace): the GDS, the manifest (problem, ports, junctions, solver
            settings), the runner and - while it matches - the mesh made on the Mesh page. The job uploads it, meshes on the
            cluster when no mesh came along, writes palace.json and runs Palace; Download brings back results.json, the
            postprocessing tables and, for a driven run, the Touchstone file.{!connected && ' Connect above first.'}
          </p>
        )}
        {params.get('aedt') && (
          <p className="sim-notice sim-notice-ok">
            Built on the Simulate page and ready to submit{params.get('target') ? ` (solving ${params.get('target')})` : ''}.
            {!connected && ' Connect above first.'}
          </p>
        )}
        {!palaceMode && !runsAedt ? (
          <p className="sim-notice" data-testid="aedt-elsewhere">
            {site.name || site.host} does not run AEDT jobs - its nodes are for Palace (the Palace bundle tab).
            {aedtClusters.length
              ? <> To submit an AEDT project, log in to {aedtClusters.map((c) => `${c.name} (${c.host})`).join(' or ')} above.</>
              : ' To submit an AEDT project, log in to a cluster that has AEDT above.'}
          </p>
        ) : (
          <>
            <div className="hpc-form">
              {palaceMode && (
                <Field label="Local Palace bundle folder" wide>
                  <span className="hpc-row">
                    <input className="sim-input mono" value={palaceDir} onChange={(e) => changeBundleDir(e.target.value)}
                      placeholder="D:\...\chip_palace" aria-label="Palace bundle folder" />
                    <button type="button" className="btn btn-small" disabled={!!busy} title="Choose the bundle folder in a folder dialog"
                      onClick={browseBundle}>
                      <FolderOpen size={13} /> Browse
                    </button>
                  </span>
                  <BundleSummary bundle={bundle} />
                </Field>
              )}
              <Field label="Local .aedt project" wide hidden={palaceMode}>
                <span className="hpc-row">
                  <input className="sim-input mono" data-tour="hpc-aedt-path" value={aedtPath} onChange={(e) => setAedtPath(e.target.value)} placeholder="D:\...\chip.aedt" />
                  <button type="button" className="btn btn-small" onClick={browse} disabled={!!busy} data-tour="hpc-aedt-browse"
                    title="Choose the .aedt project in a file dialog">
                    {busy === 'browse' ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />} Browse
                  </button>
                  <button type="button" className="btn btn-small" onClick={latestBuild} data-tour="hpc-last-build" title="The project of the last build">
                    Last build
                  </button>
                </span>
              </Field>
              {useStorage ? (
                <Field label="Remote folder" wide>
                  <span className="hpc-row">
                    <select className="sim-input hpc-storage" value={place ? settings.storage : ''} aria-label="Storage"
                      disabled={!places.length} onChange={(e) => set('storage', e.target.value)}>
                      {!places.length && <option value="">{connected ? 'Looking…' : 'Connect first'}</option>}
                      {places.map((x) => (
                        <option key={x.name} value={x.name} title={x.path}>
                          {x.name}{x.kind === 'project' ? ' (project)' : ''}
                        </option>
                      ))}
                    </select>
                    <span className="muted">/</span>
                    <input className="sim-input mono" value={settings.subfolder} aria-label="Subfolder"
                      placeholder={site.default_subfolder} onChange={(e) => set('subfolder', e.target.value)} />
                    <button type="button" className="btn btn-small" onClick={() => setBrowsing(true)} data-tour="hpc-remote-browse"
                      disabled={!connected || !place?.exists}
                      title={connected ? 'Browse the folders on the cluster' : 'Connect first'}>
                      <FolderOpen size={13} /> Browse
                    </button>
                  </span>
                  <span className={'hpc-remote-path' + (infoError || (place && !place.exists) ? ' bad' : '')}>
                    {remoteFolderNote()}
                  </span>
                </Field>
              ) : (
                <Field label="Remote folder">
                  <input className="sim-input mono" value={settings.remote_base} onChange={(e) => set('remote_base', e.target.value)} />
                </Field>
              )}
              <Field label="Partition">
                {partitionList.length ? (
                  <select className="sim-input" data-tour="hpc-partition" value={settings.slurm.partition} aria-label="Partition"
                    title={partitionList.find((q) => q.name === settings.slurm.partition)?.purpose}
                    onChange={(e) => setSlurm('partition', e.target.value)}>
                    {partitionList.map((q) => (
                      <option key={q.name} value={q.name} title={q.purpose}>
                        {q.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input className="sim-input" data-tour="hpc-partition" value={settings.slurm.partition} onChange={(e) => setSlurm('partition', e.target.value)} />
                )}
              </Field>
              <div className="hpc-field hpc-queue wide" role="group" aria-label="Jobs ahead in the queue">
                <span>Queue on {partition || 'the partition'}</span>
                <div className="hpc-row hpc-queue-row">
                  <span className="hpc-queue-text" aria-live="polite">
                    {queueNote()}
                  </span>
                  <button type="button" className="btn btn-small" aria-label="Refresh queue"
                    onClick={() => setQueueTick((n) => n + 1)} disabled={!connected || queueBusy || !partition.trim()}
                    title={connected ? 'Ask Slurm how many jobs are waiting in this partition' : 'Connect first'}>
                    <RefreshCw size={13} />
                  </button>
                </div>
                {connected && !queueBusy && queue && !queue.error && <QueueTimes q={queue} />}
              </div>
              <Field label="Account">
                {userInfo?.accounts?.length ? (
                  <select className="sim-input" value={settings.slurm.account} aria-label="Account"
                    onChange={(e) => setSlurm('account', e.target.value)}>
                    {userInfo.accounts.map((a) => (
                      <option key={a} value={a}>
                        {a}{a === userInfo.default_account ? ' (default)' : ''}{accountNote(userInfo, a)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input className="sim-input" value={settings.slurm.account} aria-label="Account"
                    placeholder={accountPlaceholder(connected, userInfo)}
                    onChange={(e) => setSlurm('account', e.target.value)} />
                )}
              </Field>
              {connected && (
                <AccountUsage info={userInfo} usage={usage} busy={usageBusy} error={usageError} selected={settings.slurm.account}
                  onPick={(a) => setSlurm('account', a)} onRefresh={() => setUsageTick((n) => n + 1)} />
              )}
              <Field label="Time limit">
                <input className="sim-input" data-tour="hpc-time" value={settings.slurm.time} onChange={(e) => setSlurm('time', e.target.value)} />
              </Field>
              <div className="hpc-field wide hpc-resources-group">
                <span>Resources <span className="muted">(leave blank what you don't need)</span></span>
                <div className="hpc-form">
                  {RESOURCE_FIELDS.map(([key, label, flag, placeholder]) => (
                    <Field key={key} label={label}>
                      <input className="sim-input" value={settings.slurm[key] ?? ''} placeholder={placeholder}
                        aria-label={label} title={`#SBATCH --${flag}`} disabled={resourceDisabled(key)}
                        onChange={(e) => setSlurm(key, e.target.value)} />
                    </Field>
                  ))}
                </div>
                <p className={`hpc-parallel${hint.warn && !palaceMode ? ' warn' : ''}`} data-testid="parallel-hint">
                  {palaceMode ? PALACE_PARALLEL_NOTE : hint.text}
                </p>
              </div>
              <Field label="Solve" wide hidden={palaceMode}>
                {projectSetups?.targets ? (
                  <select className="sim-input" value={settings.slurm.solve_target || ''} aria-label="Solve"
                    onChange={(e) => setSlurm('solve_target', e.target.value)}>
                    <option value="">Every setup in the project</option>
                    {projectSetups.targets.map((t) => (
                      <option key={t.value} value={t.value}>{t.label}</option>
                    ))}
                    {settings.slurm.solve_target &&
                      !projectSetups.targets.some((t) => t.value === settings.slurm.solve_target) && (
                      <option value={settings.slurm.solve_target}>
                        {settings.slurm.solve_target} (not in this project)
                      </option>
                    )}
                  </select>
                ) : (
                  <input className="sim-input" value={settings.slurm.solve_target} aria-label="Solve"
                    placeholder={projectSetups?.error ? 'Design:Nominal:Setup1' : 'choose the .aedt project first'}
                    title={projectSetups?.error || 'Blank = every setup'}
                    onChange={(e) => setSlurm('solve_target', e.target.value)} />
                )}
              </Field>
              <Field label="Setup commands (before the solve)" wide hidden={palaceMode}>
                <textarea className="sim-input mono" data-tour="hpc-setup-commands" rows={5} value={settings.slurm.setup}
                  onChange={(e) => setSettings((previous) => ({ ...previous, setupEdited: { ...previous.setupEdited, slurm: true }, slurm: { ...previous.slurm, setup: e.target.value } }))} />
              </Field>
              <Field label="Setup commands (modules, the Python environment with meshwell, gdstk, shapely, meshio)" wide hidden={!palaceMode}>
                <textarea className="sim-input mono" rows={5} value={settings.palace.setup} aria-label="Palace setup commands"
                  onChange={(e) => setSettings((previous) => ({ ...previous, setupEdited: { ...previous.setupEdited, palace: true }, palace: { ...previous.palace, setup: e.target.value } }))} />
              </Field>
              <Field label="Palace command (blank = palace on the PATH, e.g. apptainer exec palace.sif palace)" wide hidden={!palaceMode}>
                <input className="sim-input mono" value={settings.palace.palace_cmd} aria-label="Palace command"
                  onChange={(e) => set('palace', { ...settings.palace, palace_cmd: e.target.value })} />
              </Field>
              {palaceMode && (
                <p className="sim-hint hpc-field wide hpc-palace-note">
                  Palace on the cluster - the setup commands and the Palace command start from the site config (site.json,
                  hpc.palace: default_setup, palace_cmd) until changed here. GPU: a GPU build of Palace, GPUs in the resources
                  above and one MPI task per GPU (Tasks = the GPU count); the build must match the nodes' CPU (x86_64 or
                  aarch64, e.g. an Arm node).
                </p>
              )}
              <Field label="Palace solves on" hidden={!palaceMode}>
                <select className="sim-input" value={settings.palace.device || 'CPU'} aria-label="Palace device"
                  title="GPU needs a GPU build of Palace (CUDA or HIP) and GPUs in the resources above: one MPI task per GPU (Tasks = the GPU count)"
                  onChange={(e) => set('palace', { ...settings.palace, device: e.target.value })}>
                  <option value="CPU">CPU</option>
                  <option value="GPU">GPU (a GPU build of Palace)</option>
                </select>
              </Field>
              <div className="hpc-field wide" hidden={!palaceMode}>
                <label className="toggle">
                  <input type="checkbox" checked={!!settings.palace.mesh_only} aria-label="Mesh only"
                    onChange={(e) => set('palace', { ...settings.palace, mesh_only: e.target.checked })} />
                  Mesh only - make the mesh and palace.json on the cluster, do not run Palace (to check a large mesh first)
                </label>
              </div>
              <Field label="Extra #SBATCH lines" wide>
                <textarea className="sim-input mono" data-tour="hpc-extra-sbatch" rows={5} value={settings.slurm.extra_sbatch} placeholder="--exclusive" onChange={(e) => setSlurm('extra_sbatch', e.target.value)} />
              </Field>
              <Field label="Solve command (blank = default; {aedt}, {target} are filled in)" wide hidden={palaceMode}>
                <input className="sim-input mono" data-tour="hpc-solve-command" value={settings.slurm.command} onChange={(e) => setSlurm('command', e.target.value)} />
              </Field>
              <label className="toggle">
                <input type="checkbox" data-tour="hpc-auto-fetch" checked={settings.auto_fetch} onChange={(e) => set('auto_fetch', e.target.checked)} />
                Download the results automatically when the job completes (next to the local project, no questions asked)
              </label>
            </div>
            <div className="hpc-actions">
              <button type="button" className="btn" onClick={preview} disabled={!!busy || problems.length > 0} data-tour="hpc-preview"
                title={problems.length ? 'Fix the job settings first' : 'Show the Slurm script'}>
                <FileText size={14} /> Preview job script
              </button>
              <button type="button" className="btn btn-primary" onClick={submit} data-tour="hpc-submit"
                disabled={submitBlocked} title={submitTitle()}>
                {busy === 'submit' ? <Loader2 size={14} className="spin" /> : <Send size={14} />} Submit to Slurm
              </button>
            </div>
            {problems.length > 0 && (
              <ul className="hpc-problems" role="alert" aria-label="Job settings to fix">
                {problems.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            )}
            {script && <pre className="code-block hpc-script" data-tour="hpc-script">{script}</pre>}
          </>
        )}
        {browsing && place?.exists && (
          <RemoteBrowser root={place.path} start={remoteBase} onClose={() => setBrowsing(false)}
            onPick={pickRemoteFolder} />
        )}
      </section>

      <section className="hpc-card" data-tour="hpc-jobs-card">
        <div className="hpc-head">
          <h2>Jobs</h2>
          <button type="button" className="btn btn-small" data-tour="hpc-jobs-refresh" onClick={refreshJobs} disabled={!connectedHosts.length || !!busy}
            title={connectedHosts.length ? 'Ask Slurm for the current states and re-read the open logs' : 'Connect to refresh'}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
        {jobs.length === 0 ? (
          <p className="sim-hint">No HPC jobs yet.</p>
        ) : (
          <div className="sim-table-scroll">
            <table className="sim-table hpc-jobs">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Slurm id</th>
                  <th>State</th>
                  <th>Elapsed</th>
                  <th>Submitted</th>
                  <th>Results</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => (
                  <tr key={j.id}>
                    <td title={`${j.local_aedt || j.local_dir}\n${j.user}@${j.host}:${j.remote_dir || ''}`}>
                      {j.name}
                      {manyHosts && j.host && <div className="muted hpc-msg">on {j.host}</div>}
                      {j.message && <div className="muted hpc-msg">{j.message}</div>}
                      {logs[j.id] && <JobLogs entry={logs[j.id]} />}
                      {resweeps[j.id] && (
                        <ResweepPanel job={j} rerun={isRerun(j)} onSubmit={(req) => submitResweep(j.id, req, isRerun(j))} onCancel={() => toggleResweep(j.id)} />
                      )}
                      {downloads[j.id] && (
                        <DownloadPrompt entry={downloads[j.id]} palace={j.kind === 'palace'}
                          onDest={(v) => setDownload(j.id, { dest: v, existing: null })}
                          onPick={() => pickDownloadFolder(j.id)}
                          onStart={() => startDownload(j.id)}
                          onReplace={() => startDownload(j.id, true)}
                          onCancel={() => closeDownload(j.id)} />
                      )}
                    </td>
                    <td>{j.slurm_id || '—'}</td>
                    <td>
                      <span className={`hpc-state ${jobStateClass(j.state)}`}>
                        {slurmStateLabel(j.state)}
                        {j.state === 'UPLOADING' && ` ${Math.round((j.progress || 0) * 100)}%`}
                      </span>
                      {queueText(j, nowMs) && <div className="muted hpc-wait" data-testid="queue-wait">{queueText(j, nowMs)}</div>}
                    </td>
                    <td>{j.elapsed || '—'}</td>
                    <td>{fmtTime(j.submitted_at)}</td>
                    <td data-tour="hpc-job-results">
                      {j.fetch ? renderFetch(j) : '—'}
                    </td>
                    <td className="hpc-job-actions">
                      <button type="button" className="icon-btn" data-tour="hpc-job-log" onClick={() => toggleLog(j.id)} disabled={!hostUp(j.host) || !j.slurm_id}
                        aria-pressed={!!logs[j.id]} title={logs[j.id] ? 'Hide the Slurm log' : 'Show the Slurm log'}>
                        <FileText size={14} />
                      </button>
                      {isRerun(j) ? (
                        <button type="button" className="icon-btn" data-tour="hpc-job-sweep" onClick={() => toggleResweep(j.id)} aria-pressed={!!resweeps[j.id]}
                          disabled={!hostUp(j.host) || !j.remote_dir}
                          title="Run this sweep again with a different time limit, cores or memory (nothing is uploaded)">
                          <RotateCcw size={14} />
                        </button>
                      ) : (
                        <button type="button" className="icon-btn" data-tour="hpc-job-sweep" onClick={() => toggleResweep(j.id)} aria-pressed={!!resweeps[j.id]}
                          disabled={!hostUp(j.host) || !j.remote_dir || j.kind === 'palace' || j.state !== 'COMPLETED' || j.fetch?.state === 'running'}
                          title="Solve a different frequency sweep on the cluster (no upload)">
                          <AudioWaveform size={14} />
                        </button>
                      )}
                      <button type="button" className="icon-btn" data-tour="hpc-job-download" onClick={() => askDownload(j.id)}
                        disabled={!hostUp(j.host) || !j.remote_dir || j.fetch?.state === 'running'} title="Download the results (asks where first)">
                        <Download size={14} />
                      </button>
                      <SaveSimulationButton kinds={['em.aedt-hpc', 'em.palace-hpc']} job={j.id} icon />
                      <button type="button" className="icon-btn" data-tour="hpc-job-cancel" onClick={() => cancelJob(j)}
                        disabled={!hostUp(j.host) || !j.slurm_id || FINAL.has(j.state)} title="Cancel the job on the cluster (scancel; asks first)" aria-label="Cancel the job">
                        <Square size={14} />
                      </button>
                      <button type="button" className="icon-btn" data-tour="hpc-job-forget" onClick={() => forgetJob(j)}
                        disabled={!FINAL.has(j.state)} title="Remove from this list (files are not touched)">
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="sim-hint">
          The download button shows the size and asks where to save. In the local project's own folder the HPC{' '}
          <code>&lt;name&gt;.aedtresults</code> replaces the local one and the solved <code>&lt;name&gt;.aedt</code> replaces
          the project (the previous one is kept as <code>.aedt.pre_hpc</code>), so opening it in AEDT shows the solution;
          anywhere else the files are saved as a copy. Files are copied over SFTP on your SSH login.
        </p>
      </section>
    </div>
  )
}
