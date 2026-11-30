import { useEffect, useState } from 'react'
import { Loader2, Send } from 'lucide-react'
import { api } from '../api/client.js'
import { apiErrorText } from '../api/errors.js'
import { layout, memoryProblem, parallelHint, sweepParallelism } from '../hpc/parallelism.js'
import { doubleTime } from '../hpc/slurmTime.js'
import { slurmStateLabel } from '../utils/statusLabel.js'

const TYPES = ['Interpolating', 'Fast', 'Discrete']
// Slurm memory: 256G, or 4096 (MB) with no unit.
const MEM_RE = /^\d+[KMGT]?$/i
const DEFAULT_TIME = '04:00:00'

// The first SweepN name (from Sweep2) the setup does not use yet.
function firstFree(existing) {
  for (let i = 2; i < 1000; i += 1) {
    if (!existing.includes(`Sweep${i}`)) return `Sweep${i}`
  }
  return 'NewSweep'
}

// The time limit to start from: twice the last one when a rerun follows a timeout, else the first job's.
function startTime(job, rerun) {
  const doubled = rerun && job.state === 'TIMEOUT' ? doubleTime(job.opts?.time) : null
  return doubled || job.opts?.time || DEFAULT_TIME
}

// The form's starting values. Tasks and CPUs start as the first job's layout.
function initialForm(job, first, rerun) {
  return {
    tasks: String(first.tasks),
    cpus: String(first.cpusPerTask),
    name: 'Sweep2',
    type: 'Interpolating',
    start: '4',
    stop: '8',
    points: '401',
    saveFields: false,
    tol: '0.5',
    maxSol: '250',
    time: startTime(job, rerun),
    // The first job's --mem. It is blank when that job used memory per CPU, which is then kept.
    memPerNode: String(job.opts?.mem ?? ''),
  }
}

// The time limit, and the other Slurm settings that differ from the first job's. Only those are sent.
function slurmChanges(f, first, job, memPerNode) {
  const slurm = {}
  const time = f.time.trim()
  if (time) slurm.time = time
  const tasks = f.tasks.trim()
  const cpus = f.cpus.trim()
  const layoutChanged = tasks !== String(first.tasks) || cpus !== String(first.cpusPerTask)
  if (tasks && cpus && layoutChanged) {
    slurm.ntasks = tasks
    slurm.cpus = cpus
    slurm.ntasks_per_node = ''
  }
  // Slurm takes --mem or --mem-per-cpu, not both, so a typed memory per node replaces the per-CPU one.
  if (memPerNode && memPerNode !== String(job.opts?.mem ?? '')) {
    slurm.mem = memPerNode
    slurm.mem_per_cpu = ''
  }
  return slurm
}

// The memory box's placeholder: what the first job asked for.
function memoryPlaceholder(opts) {
  if (opts?.mem) return `${opts.mem} (first job)`
  if (opts?.mem_per_cpu) return `${opts.mem_per_cpu} per CPU (first job)`
  return 'e.g. 256G'
}

/**
 * Solves a different frequency sweep for a driven-modal project that is already solved on the cluster.
 *
 * The converged mesh and matrices stay in the project there, so nothing is uploaded. One Slurm job adds the sweep to
 * the project in its remote folder and solves only that sweep (services/resweep.py). The panel is shown under the
 * finished job.
 *
 * The first job's tasks x CPUs are kept unless changed. More tasks solve more frequencies at once, but every task
 * rebuilds the mesh and matrices in its own memory, so the panel does not split them for you.
 *
 * @param {object} props
 * @param {object} props.job The finished job. With `rerun`, a finished new-sweep job.
 * @param {boolean} [props.rerun=false] Solve the job's sweep again, for example after a timeout or running out of
 *   memory. The sweep is already in the project on the cluster, so only the Slurm settings are asked for.
 * @param {(request: object) => Promise<void>} props.onSubmit Submits the job.
 * @param {() => void} props.onCancel Closes the panel.
 */
export default function ResweepPanel({ job, rerun = false, onSubmit, onCancel }) {
  // The project's driven setups, read from the local .aedt the results were downloaded into.
  // null while loading, [] when none were found or the project could not be read.
  const [setups, setSetups] = useState(null)
  const [pick, setPick] = useState(0)
  const [manual, setManual] = useState({ design: '', setup: '' })
  const first = layout(job.opts || {})
  // What the first job's solve used, from its log, or null.
  const [mem, setMem] = useState(null)
  const [f, setF] = useState(initialForm(job, first, rerun))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    // A rerun's sweep is already in the project, so there are no setups to pick.
    if (rerun) return undefined
    let cancelled = false
    api.hpc
      .aedtSetups(job.local_aedt)
      .then((info) => {
        if (cancelled) return
        const rows = []
        for (const d of info.designs || []) {
          for (const s of d.setups || []) {
            if (s.type === 'HfssDriven') rows.push({ design: d.name, setup: s.name, sweeps: s.sweeps || [] })
          }
        }
        setSetups(rows)
        if (rows.length) setF((x) => ({ ...x, name: firstFree(rows[0].sweeps) }))
      })
      .catch(() => !cancelled && setSetups([]))
    return () => {
      cancelled = true
    }
  }, [job.local_aedt, rerun])

  useEffect(() => {
    let cancelled = false
    // The first job's log, from the run that built the mesh.
    const firstJobId = rerun ? job.resweep?.of || job.id : job.id
    api.hpc
      .memory(firstJobId)
      .then((m) => !cancelled && setMem(m))
      .catch(() => !cancelled && setMem(null))
    return () => {
      cancelled = true
    }
  }, [job.id, rerun, job.resweep?.of])

  const set = (k, v) => setF((x) => ({ ...x, [k]: v }))
  // Blank keeps the first job's memory.
  const memPerNode = f.memPerNode.trim()
  const target = setups?.length ? setups[pick] : manual
  const choose = (i) => {
    setPick(i)
    set('name', firstFree(setups[i].sweeps))
  }

  async function submit() {
    setBusy(true)
    setError(null)
    const slurm = slurmChanges(f, first, job, memPerNode)
    try {
      if (rerun) {
        await onSubmit({ slurm })
        return
      }
      await onSubmit({
        design: target.design,
        setup: target.setup,
        sweep: {
          name: f.name.trim(), sweep_type: f.type, start: Number(f.start), stop: Number(f.stop), points: Number(f.points),
          save_fields: f.type === 'Discrete' && f.saveFields,
          ...(f.type === 'Interpolating' ? { interp_tol: Number(f.tol), interp_max_solutions: Number(f.maxSol) } : {}),
        },
        slurm,
      })
    } catch (err) {
      setError(apiErrorText(err))
      setBusy(false)
    }
  }

  // The resources this job will ask for: the first job's, with the edits above.
  const effective = {
    ...(job.opts || {}), ntasks: f.tasks, ntasks_per_node: '', cpus: f.cpus,
    ...(memPerNode ? { mem: memPerNode, mem_per_cpu: '' } : {}),
  }
  // A typed memory must look like Slurm memory. Blank keeps the first job's, which the placeholder shows.
  let memFormat = null
  if (memPerNode && !MEM_RE.test(memPerNode)) memFormat = 'Memory must look like 256G (a whole number, optional K/M/G/T).'
  let ready
  if (rerun) {
    ready = !memFormat
  } else {
    const sweepFilled = f.name.trim() && f.start !== '' && f.stop !== '' && f.points !== ''
    ready = target.design && target.setup && sweepFilled && !memFormat
  }
  const sweepType = rerun ? job.resweep?.sweep?.sweep_type : f.type
  const memoryProblemText = memoryProblem(effective, mem?.adaptive_gb)
  // The time limit sits with the sweep's fields, or with the Slurm ones when the sweep is run again.
  const timeField = (
    <label>Time limit<input className="sim-input" aria-label="Sweep time limit" value={f.time} onChange={(e) => set('time', e.target.value)} /></label>
  )
  return (
    <div className="hpc-download hpc-resweep" data-testid="resweep-panel">
      <strong>{rerun ? `Run the sweep ${job.resweep?.sweep?.name ?? ''} again` : 'Solve a different frequency sweep on the cluster'}</strong>
      {rerun ? (
        <div className="muted hpc-msg" data-testid="rerun-note">
          This job ended <strong>{slurmStateLabel(job.state)}</strong>{job.elapsed ? ` after ${job.elapsed}` : ''}. The project on the cluster already has the sweep{' '}
          {job.resweep?.sweep?.name} ({job.resweep?.design} / {job.resweep?.setup}), so nothing is added or uploaded:
          it is solved again in <code>{job.remote_dir}</code> with the settings below. The converged mesh and matrices are reused.
          {job.state === 'TIMEOUT' && f.time !== (job.opts?.time || '') ? ` The time limit starts at twice the last one (${job.opts?.time}).` : ''}
          {job.state === 'OUT_OF_MEMORY' ? ' It ran out of memory: raise the memory per node (or use fewer tasks per node).' : ''}
        </div>
      ) : (
        <div className="muted hpc-msg">
          The project and its results are already in <code>{job.remote_dir}</code>: nothing is uploaded. The converged mesh and matrices
          are reused, and only the new sweep is solved. A backup of the project is kept there as <code>.aedt.pre_sweep</code>.
        </div>
      )}
      {!rerun && setups === null && <div className="muted hpc-msg">Reading the project&apos;s setups...</div>}
      {!rerun && setups?.length > 0 && (
        <label className="hpc-resweep-row">
          Setup
          <select className="sim-input" aria-label="Setup" value={pick} onChange={(e) => choose(Number(e.target.value))}>
            {setups.map((s, i) => (
              <option key={`${s.design}/${s.setup}`} value={i}>
                {s.design} / {s.setup}{s.sweeps.length ? ` (sweeps: ${s.sweeps.join(', ')})` : ''}
              </option>
            ))}
          </select>
        </label>
      )}
      {!rerun && setups?.length === 0 && (
        <div className="hpc-resweep-row">
          <span className="muted hpc-msg">Could not read the setups from the local project: type them.</span>
          <input className="sim-input" aria-label="Design" placeholder="Design name" value={manual.design}
            onChange={(e) => setManual({ ...manual, design: e.target.value })} />
          <input className="sim-input" aria-label="Setup" placeholder="Setup name" value={manual.setup}
            onChange={(e) => setManual({ ...manual, setup: e.target.value })} />
        </div>
      )}
      {!rerun && (
      <div className="hpc-resweep-fields">
        <label>Name<input className="sim-input" aria-label="Sweep name" value={f.name} onChange={(e) => set('name', e.target.value)} /></label>
        <label>Type
          <select className="sim-input" aria-label="Sweep type" value={f.type} onChange={(e) => set('type', e.target.value)}>
            {TYPES.map((t) => <option key={t}>{t}</option>)}
          </select>
        </label>
        <label>Start (GHz)<input className="sim-input" type="number" step="any" aria-label="Sweep start" value={f.start} onChange={(e) => set('start', e.target.value)} /></label>
        <label>Stop (GHz)<input className="sim-input" type="number" step="any" aria-label="Sweep stop" value={f.stop} onChange={(e) => set('stop', e.target.value)} /></label>
        <label>Points<input className="sim-input" type="number" aria-label="Sweep points" value={f.points} onChange={(e) => set('points', e.target.value)} /></label>
        {f.type === 'Interpolating' && (
          <>
            <label>Interpolation tolerance (%)<input className="sim-input" type="number" step="any" aria-label="Interpolation tolerance" value={f.tol} onChange={(e) => set('tol', e.target.value)} /></label>
            <label>Max solutions<input className="sim-input" type="number" aria-label="Maximum solutions" value={f.maxSol} onChange={(e) => set('maxSol', e.target.value)} /></label>
          </>
        )}
        {f.type === 'Discrete' && (
          <label className="toggle"><input type="checkbox" aria-label="Save fields" checked={f.saveFields} onChange={(e) => set('saveFields', e.target.checked)} />Save fields</label>
        )}
        {timeField}
      </div>
      )}
      <div className="hpc-resweep-fields">
        {rerun && timeField}
        <label>Tasks (frequencies at once)<input className="sim-input" type="number" min="1" aria-label="Tasks" value={f.tasks} onChange={(e) => set('tasks', e.target.value)} /></label>
        <label>CPUs per task<input className="sim-input" type="number" min="1" aria-label="CPUs per task" value={f.cpus} onChange={(e) => set('cpus', e.target.value)} /></label>
        <label>Memory per node
          <input className="sim-input" aria-label="Memory per node" value={f.memPerNode}
            placeholder={memoryPlaceholder(job.opts)}
            onChange={(e) => set('memPerNode', e.target.value)} />
        </label>
      </div>
      {memFormat && <div className="shape-error hpc-msg" data-testid="resweep-memory-format">{memFormat}</div>}
      <div className="muted hpc-msg" data-testid="resweep-parallel">
        {parallelHint({ ...(job.opts || {}), nodes: job.opts?.nodes, ntasks: f.tasks, ntasks_per_node: '', cpus: f.cpus }).text}
        {' '}{sweepParallelism(sweepType)}
        {first.cores !== (Number(f.tasks) || 1) * (Number(f.cpus) || 1) ? ` (The first job had ${first.cores} cores.)` : ''}
      </div>
      {mem && !!(mem.adaptive_gb || mem.sweep_gb) && (
        <div className="muted hpc-msg" data-testid="resweep-memory">
          Memory the first job used (from its log), per process: {mem.adaptive_gb ? `${mem.adaptive_gb} GB while meshing and adapting` : ''}
          {mem.adaptive_gb && mem.sweep_gb ? ', ' : ''}{mem.sweep_gb ? `${mem.sweep_gb} GB during the frequency sweep` : ''}
          {mem.peak_solve_gb ? `; its biggest single solve peaked at ${mem.peak_solve_gb} GB` : ''}. A new sweep starts a fresh AEDT
          process that first rebuilds the mesh and matrices, so each task needs about the larger (meshing) figure, not just the
          sweep&apos;s{mem.node_gb ? `; the node had ${mem.node_gb} GB` : ''}.
        </div>
      )}
      {memoryProblemText ? (
        <div className="shape-error hpc-msg" role="alert" data-testid="resweep-memory-problem">{memoryProblemText}</div>
      ) : null}
      <div className="muted hpc-msg">
        Same partition and account as the first job{job.opts?.partition ? ` (${job.opts.partition})` : ''}; the time limit, tasks × CPUs and memory can be changed here.
      </div>
      {error && <div className="shape-error hpc-msg" role="alert">{error}</div>}
      <div className="hpc-download-actions">
        <button type="button" className="btn btn-primary btn-small" data-tour="hpc-sweep-submit" onClick={submit} disabled={busy || !ready}>
          {busy ? <Loader2 size={13} className="spin" /> : <Send size={13} />} {rerun ? 'Run again on Slurm' : 'Submit sweep to Slurm'}
        </button>
        <button type="button" className="btn btn-small" data-tour="hpc-sweep-cancel" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  )
}
