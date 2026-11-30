// Start-state presets for the HPC tutorials (content/hpc.js). There is no cluster: every /api/hpc/* call and the
// terminal WebSocket are answered by mockHpc (e2e/pages-helpers.js); the presets only choose what the fake cluster
// looks like (logged in or not, which jobs exist, how a submitted job progresses).
//
// A preset runs BEFORE the first navigation and may install page.route handlers. The mock controller is `env.hpc`.
// The tour cannot reach the controller in the middle of a run, so state changes that a real cluster does by itself
// (a job starting, a job completing) are tied to something the user does: pressing the Jobs "Refresh" button asks
// "Slurm" for the states, and each press moves the newest unfinished job one step on (PENDING -> RUNNING -> COMPLETED).
import { HPC_SITE_WITH_RESOURCES, hpcJob, mockHpc } from '../pages-helpers.js'

const HOST = 'login.cluster.edu'
const AEDT = 'D:\\chips\\chipA.aedt'
const NOW = () => Math.floor(Date.now() / 1000)

// What a .aedt with one driven-modal setup (and its first sweep) looks like to GET /hpc/aedt-setups.
const SETUPS = {
  designs: [
    {
      name: 'HFSSDesign1', type: 'HFSS', solution_type: 'Modal', optimetrics: [],
      setups: [{ name: 'Setup1', type: 'HfssDriven', enabled: true, sweeps: ['Sweep1'] }],
    },
  ],
  targets: [
    { value: 'HFSSDesign1', design: 'HFSSDesign1', label: 'HFSSDesign1 (Modal) - all setups' },
    { value: 'HFSSDesign1:Nominal:Setup1', design: 'HFSSDesign1', label: 'HFSSDesign1 / Setup1 + sweeps Sweep1' },
  ],
}

// The built project of the Simulate page's last build (Q3D, the default simulation) for "Build & send to HPC".
const SETUPS_BUILT = {
  designs: [{ name: 'Q3D', type: 'Q3D', solution_type: null, optimetrics: [], setups: [{ name: 'Setup1', type: 'Q3D', enabled: true, sweeps: [] }] }],
  targets: [
    { value: 'Q3D', design: 'Q3D', label: 'Q3D - all setups' },
    { value: 'Q3D:Nominal:Setup1', design: 'Q3D', label: 'Q3D / Setup1' },
  ],
}

// What a .out looks like: the lines the job script echoes, then the solver's progress (illustrative: AEDT's own
// wording differs between versions).
const SOLVE_LOG = [
  'AEDT machines: node042:4:32',
  'AEDT batch solve started Mon Jan  5 10:02:11 UTC 2026',
  'Opening chipA.aedt',
  'Solving HFSSDesign1:Nominal:Setup1',
  'Adaptive pass 3 of 8: max delta S = 0.012',
  'Adaptive pass 4 of 8: max delta S = 0.004 (converged)',
  'Frequency sweep: 401 points',
  'AEDT batch solve finished Mon Jan  5 10:43:18 UTC 2026',
].join('\n')

// The job script the backend writes (services/hpc.py slurm_script), approximated for the Preview button so that edits
// to the settings show up in it (it does not quote names with shlex as the backend does). The two snippets in the
// middle are copies of the backend's MACHINES_SNIPPET and AEDT_ENV_SNIPPET.
const SCRIPT_MIDDLE = [
  'TASKS_PER_NODE=${SLURM_NTASKS_PER_NODE:-$(( ${SLURM_NTASKS:-1} / ${SLURM_JOB_NUM_NODES:-1} ))}',
  '[ "$TASKS_PER_NODE" -ge 1 ] 2>/dev/null || TASKS_PER_NODE=1',
  'CPUS_PER_TASK=${SLURM_CPUS_PER_TASK:-1}',
  "AEDT_MACHINES=$(scontrol show hostnames \"$SLURM_JOB_NODELIST\" 2>/dev/null | awk -v t=\"$TASKS_PER_NODE\" -v c=\"$CPUS_PER_TASK\" '{printf \"%s%s:%d:%d\", (NR > 1 ? \",\" : \"\"), $1, t, t * c}')",
  '[ -n "$AEDT_MACHINES" ] || AEDT_MACHINES="localhost:$TASKS_PER_NODE:$(( TASKS_PER_NODE * CPUS_PER_TASK ))"',
  'echo "AEDT machines: $AEDT_MACHINES"',
  'if [ "$(( TASKS_PER_NODE * ${SLURM_JOB_NUM_NODES:-1} ))" -le 1 ] && [ "$CPUS_PER_TASK" -ge 16 ]; then',
  '  echo "NOTE: 1 task, so AEDT solves one frequency point at a time ($CPUS_PER_TASK CPUs only speed up each solve). To solve points in parallel give the job several tasks, e.g. 8 tasks x 8 CPUs."',
  'fi',
  'AEDT_BIN=$(command -v ansysedt 2>/dev/null) || AEDT_BIN=""',
  'AEDT_ROOT=""',
  '[ -z "$AEDT_BIN" ] || AEDT_ROOT=$(dirname "$(readlink -f "$AEDT_BIN")")',
  'if [ -n "$AEDT_ROOT" ]; then',
  '  export ANSYSEM_GENERIC_MPI_WRAPPER="$AEDT_ROOT/schedulers/scripts/utils/slurm_srun_wrapper.sh"',
  '  export ANSYSEM_COMMON_PREFIX="$AEDT_ROOT/common"',
  'fi',
  'export ANSOFT_PASS_DEBUG_ENV_TO_REMOTE_ENGINES=1',
  'export ANSYS_LOCK=OFF',
  'AEDT_TEMP="$SLURM_SUBMIT_DIR/.aedt_tmp_${SLURM_JOB_ID:-$$}"',
  'mkdir -p "$AEDT_TEMP"',
  "trap 'rm -rf \"$AEDT_TEMP\"; rm -f ./*.aedt.lock' EXIT",
  'AEDT_LAUNCH=""',
  'AEDT_LAUNCHER="$AEDT_ROOT/schedulers/scripts/utils/ansysedt_launcher.sh"',
  'if [ -n "$AEDT_ROOT" ] && [ -x "$AEDT_LAUNCHER" ] && command -v srun >/dev/null 2>&1; then',
  '  AEDT_LAUNCH="$AEDT_LAUNCHER /usr/bin/env srun --overcommit --export=ALL -n 1 -N 1 --cpu-bind=none --mem-per-cpu=0"',
  'fi',
].join('\n')

const FLAGS = [['nodes', 'nodes'], ['ntasks', 'ntasks'], ['ntasks_per_node', 'ntasks-per-node'], ['cpus', 'cpus-per-task'], ['mem', 'mem'], ['mem_per_cpu', 'mem-per-cpu'], ['gpus', 'gpus'], ['gpus_per_node', 'gpus-per-node']]
function scriptFor(body) {
  const o = body.slurm || {}
  const v = (k) => (o[k] == null ? '' : String(o[k]).trim())
  const lines = ['#!/bin/bash', `#SBATCH --job-name=${v('job_name') || String(body.aedt_name || 'project.aedt').replace(/\.aedt$/i, '')}`]
  if (v('partition')) lines.push(`#SBATCH --partition=${v('partition')}`)
  if (v('account')) lines.push(`#SBATCH --account=${v('account')}`)
  lines.push(`#SBATCH --time=${v('time') || '04:00:00'}`)
  for (const [k, flag] of FLAGS) if (v(k)) lines.push(`#SBATCH --${flag}=${v(k)}`)
  lines.push('#SBATCH --output=slurm-%j.out', '#SBATCH --error=slurm-%j.err')
  for (const e of v('extra_sbatch').split('\n').map((s) => s.trim()).filter(Boolean)) lines.push(e.startsWith('#SBATCH') ? e : `#SBATCH ${e}`)
  lines.push('', 'set -e', 'cd "$SLURM_SUBMIT_DIR"')
  lines.push(...v('setup').split('\n').map((s) => s.trim()).filter(Boolean))
  lines.push(SCRIPT_MIDDLE, 'echo "AEDT batch solve started $(date)"')
  const target = v('solve_target') ? `${v('solve_target')} ` : ''
  const launch = '$AEDT_LAUNCH "${AEDT_BIN:-ansysedt}" -ng -monitor -waitforlicense -distributed "includeTypes=Variations,Frequencies" ' +
    "-machinelist list=\"$AEDT_MACHINES\" -batchoptions \"'Desktop/ProjectDirectory'='$PWD' 'TempDirectory'='$AEDT_TEMP' 'HPCLicenseType'='${AEDT_LICENSE_TYPE:-Pool}'\" " +
    `-batchsolve ${target}${body.aedt_name || 'project.aedt'}`
  const custom = v('command').replace(/\{target\}/g, target).replace(/\{aedt\}/g, body.aedt_name || 'project.aedt')
  lines.push(custom || launch)
  lines.push('echo "AEDT batch solve finished $(date)"')
  return lines.join('\n') + '\n'
}

// Common start: the mock cluster, logged in or not, with optional extras.
async function cluster(page, env, o = {}) {
  const ctl = await mockHpc(page, { ...(o.resources ? { site: HPC_SITE_WITH_RESOURCES } : {}), ...(o.jobs ? { jobs: o.jobs } : {}) })
  env.hpc = ctl
  // The Preview button: a script built from the posted settings, like the backend's.
  await page.route('**/api/hpc/script', (r) => r.fulfill({ json: { script: scriptFor(r.request().postDataJSON() || {}) } }))
  // What the real backend writes on a job record once Slurm has accepted it (the mock only creates the row).
  await page.route(/\/api\/hpc\/jobs(\?|$)/, async (route) => {
    if (route.request().method() === 'GET') {
      for (const j of ctl.jobs) {
        if (j.state !== 'PENDING' || j.message) continue
        j.queued_at ||= NOW()
        j.message = / \(again\)$/.test(j.name)
          ? `Sweep ${j.resweep?.sweep?.name} submitted again as Slurm job ${j.slurm_id} (nothing was uploaded)`
          : / \+ /.test(j.name)
          ? `New sweep ${j.name.split(' + ')[1]} submitted as Slurm job ${j.slurm_id} (nothing was uploaded)`
          : `Submitted as Slurm job ${j.slurm_id}`
      }
    }
    await route.fallback()
  })
  if (o.connected) ctl.status = { type: 'status', state: 'connected', host: HOST, user: 'tutorial' }
  if (o.project) ctl.setups = SETUPS
  if (o.banner) ctl.banner = 'Last login: Mon Jan  5 09:58:02 2026 from 10.1.2.3\r\n[tutorial@login1 ~]$ '
  if (o.logs) {
    // Any job: a Slurm .out with the solver's progress, and an empty .err.
    ctl.logs = new Proxy({}, { get: () => SOLVE_LOG })
    ctl.errs = new Proxy({}, { get: () => '' })
  }
  if (o.pickedFolder) ctl.pickedFolder = o.pickedFolder
  if (o.lastBuild) {
    // The Simulate page's last build: what the "Last build" button reads.
    await page.route('**/api/sim/jobs/current**', (r) =>
      r.fulfill({ json: { id: 'b1', action: 'build', status: 'succeeded', started_at: 1, finished_at: 5, elapsed_s: 4, log: [], log_total: 0, paths: { aedt: AEDT }, result: { ok: true, designs: {} } } }))
  }
  return ctl
}

// PENDING -> RUNNING -> COMPLETED, one step per press of the Jobs "Refresh" button (GET /jobs?refresh=true).
async function progressOnRefresh(page, ctl) {
  const plan = {
    PENDING: { state: 'RUNNING', elapsed: '00:03:12', wait_s: 95, message: '' },
    RUNNING: { state: 'COMPLETED', elapsed: '00:41:07', message: '' },
  }
  await page.route(/\/api\/hpc\/jobs(\?|$)/, async (route) => {
    const r = route.request()
    if (r.method() === 'GET' && /refresh=true/.test(r.url())) {
      const job = ctl.jobs.find((j) => plan[j.state])
      if (job) Object.assign(job, plan[job.state])
    }
    await route.fallback()
  })
}

// Login that asks questions of the SSH connection first (an unknown host key, a key passphrase): each prompt is shown
// after the previous one is answered, and the login completes after the last answer.
// A login can be started again after it was canceled (the X in the question box, or Disconnect while connecting):
// the real backend then ends in the "error" state with "Login canceled.".
function askFirst(page, ctl, prompts) {
  const real = ctl.setStatus
  let timer = null
  const stop = () => {
    clearInterval(timer)
    timer = null
  }
  ctl.setStatus = (s) => {
    if (s.state !== 'connected') {
      if (s.state === 'disconnected' || s.state === 'error') stop()
      return real(s)
    }
    if (timer) return real(s)
    real({ state: 'auth', host: s.host, user: s.user })
    ctl.pushPrompt(prompts[0])
    const base = ctl.socketMessages.length
    let seen = 0
    timer = setInterval(() => {
      const mine = ctl.socketMessages.slice(base)
      if (mine.some((m) => m.type === 'cancel')) {
        stop()
        real({ state: 'error', message: 'Login canceled.' })
        return
      }
      const n = mine.filter((m) => m.type === 'answers').length
      if (n <= seen) return
      seen = n
      if (seen < prompts.length) ctl.pushPrompt(prompts[seen])
      else {
        stop()
        real(s)
      }
    }, 80)
  }
  page.on('close', stop)
}

const HOST_KEY = {
  title: 'Unknown host',
  instructions: `The authenticity of host '[${HOST}]:2222' can't be established.\r\nssh-ed25519 key fingerprint is SHA256:9fT2xk4Qw1b7uN0mYc8Zr3LhP5aVdE6s.`,
  prompts: [{ text: 'Continue connecting (yes/no)? ', echo: true }],
}
// A private key protected by a passphrase (backend/services/hpc.py _load_key): one masked prompt.
const PASSPHRASE = {
  title: 'Key passphrase',
  instructions: '',
  prompts: [{ text: 'Passphrase for id_ed25519: ', echo: false }],
}

// A job that is waiting in the queue, submitted 12 minutes ago.
const pendingJob = () =>
  hpcJob({ id: 'q1', name: 'chipB', slurm_id: '1002', state: 'PENDING', elapsed: null, queued_at: NOW() - 725, submitted_at: NOW() - 730,
    local_aedt: 'D:\\chips\\chipB.aedt', remote_dir: '/scratch/alice/aedt_runs/chipB_1', message: 'Submitted as Slurm job 1002',
    opts: { partition: 'main', time: '04:00:00', cpus: 8, mem: '32G' } })

// A finished new-sweep job that ran out of time (its sweep is already in the project on the cluster).
const timedOutSweep = (over = {}) =>
  hpcJob({ id: 's1', name: 'chipA + Sweep2', slurm_id: '3003', state: 'TIMEOUT', elapsed: '01:00:12',
    opts: { partition: 'main', time: '01:00:00', ntasks: 8, cpus: 8, mem: '256G' },
    resweep: { of: 'j1', design: 'HFSSDesign1', setup: 'Setup1', sweep: { name: 'Sweep2', sweep_type: 'Interpolating' } }, ...over })

export default {
  // Logged out, with the Preview button answering like the real backend (the script follows the settings).
  'hpc-logged-out': async (page, env) => {
    await cluster(page, env)
  },
  // Arriving from Simulate's "Build & send to HPC": the page is opened the way that button opens it
  // (?aedt=<project>&target=<design:Nominal:setup>), the user is not logged in yet.
  'hpc-from-simulate': async (page, env) => {
    const ctl = await cluster(page, env, { lastBuild: true })
    ctl.setups = SETUPS_BUILT
    await page.addInitScript((aedt) => {
      if (location.pathname === '/hpc' && !location.search) history.replaceState(null, '', '/hpc?aedt=' + encodeURIComponent(aedt) + '&target=' + encodeURIComponent('Q3D:Nominal:Setup1'))
    }, AEDT)
  },
  // Palace mode: the page is opened the way Simulate's "Build & send to HPC" opens it (?palace=<bundle folder>).
  'hpc-palace-bundle': async (page, env) => {
    const ctl = await cluster(page, env, { connected: true })
    await page.addInitScript(() => {
      if (location.pathname === '/hpc' && !location.search) history.replaceState(null, '', '/hpc?palace=' + encodeURIComponent('D:\\chips\\chip_palace'))
    })
    await page.route('**/api/palace/script', (r) =>
      r.fulfill({ json: { script: '#!/bin/bash\n#SBATCH --job-name=chip_palace\n#SBATCH --partition=main\n#SBATCH --time=04:00:00\n#SBATCH --cpus-per-task=8\n#SBATCH --mem=32G\n#SBATCH --output=slurm-%j.out\n#SBATCH --error=slurm-%j.err\n\nset -e\ncd "$SLURM_SUBMIT_DIR"\nmodule load python\necho "Palace job started $(date)"\n"${QUDES_PYTHON:-python3}" qudes_palace_run.py manifest.json\necho "Palace job finished $(date)"\n' } }))
    // What the bundle holds (GET /palace/bundle-info, read from its manifest.json): a capacitance problem meshed on the
    // cluster, every file present.
    await page.route('**/api/palace/bundle-info**', (r) =>
      r.fulfill({ json: { dir: 'D:\\chips\\chip_palace', kind: 'electrostatic', name: 'chip_palace',
        mesh: { prebuilt: false, mesher: 'meshwell' }, signals: ['Q1_pad_top', 'Q1_pad_bot'],
        ports: { lumped: 0, wave: 0, junction: 0 }, solver: {},
        files: { 'design.gds': true, 'manifest.json': true, 'qudes_palace_run.py': true } } }))
    await page.route('**/api/palace/submit-bundle', (r) => {
      ctl.jobs = [hpcJob({ id: 'pal1', name: 'chip_palace', kind: 'palace', slurm_id: '5005', state: 'PENDING', elapsed: null, queued_at: NOW(),
        local_aedt: null, remote_dir: '/home/alice/aedt_runs/chip_palace_1', message: 'Submitted as Slurm job 5005' }), ...ctl.jobs]
      return r.fulfill({ json: { id: 'pal1' } })
    })
  },
  // Logged out, and the login asks the unknown-host question and then a key passphrase.
  'hpc-login-questions': async (page, env) => {
    const ctl = await cluster(page, env)
    askFirst(page, ctl, [HOST_KEY, PASSPHRASE])
  },
  // Logged out; the login asks the unknown-host question, which can be canceled and started again.
  'hpc-login-cancel': async (page, env) => {
    const ctl = await cluster(page, env)
    askFirst(page, ctl, [HOST_KEY])
  },
  // Logged in; the newest job is COMPLETED and its download is running (8 GB, 1.2 GB so far). Stop answers like the
  // backend (services/hpc.py cancel_fetch): the state becomes "cancelled" and nothing local is touched.
  'hpc-job-downloading': async (page, env) => {
    const ctl = await cluster(page, env, {
      connected: true,
      jobs: [hpcJob({ fetch: { state: 'running', done_bytes: 1.2 * 1024 ** 3, total_bytes: 8 * 1024 ** 3, started_at: NOW() - 60, dest_dir: 'D:\\chips', message: 'Downloading' } })],
    })
    await page.route('**/api/hpc/jobs/*/fetch/cancel', (r) => {
      const job = ctl.jobs.find((j) => j.fetch?.state === 'running')
      if (job) job.fetch = { state: 'cancelled', done_bytes: job.fetch.done_bytes, total_bytes: job.fetch.total_bytes, dest_dir: 'D:\\chips', message: 'Download stopped; the partial files were removed and nothing local was changed' }
      return r.fulfill({ json: { id: job?.id } })
    })
  },
  // Logged in; the cluster's reference card is on (site config with a node table) and the terminal prints a banner.
  'hpc-cluster-card': async (page, env) => {
    await cluster(page, env, { connected: true, resources: true })
  },
  'hpc-terminal-ready': async (page, env) => {
    await cluster(page, env, { connected: true, banner: true })
  },
  // The whole journey: logged out, the project of the last build, jobs that move on when
  // the user refreshes them, solver logs, and a folder dialog that answers with another folder.
  'hpc-end-to-end': async (page, env) => {
    const ctl = await cluster(page, env, { project: true, lastBuild: true, logs: true, pickedFolder: 'D:\\chips\\hpc_results' })
    await progressOnRefresh(page, ctl)
  },
  // Logged in, the Simulate page's last build is the practice project and its setups are readable.
  'hpc-project-ready': async (page, env) => {
    await cluster(page, env, { connected: true, project: true, lastBuild: true })
  },
  // Logged in, one finished job with a readable log (solver output in .out, empty .err).
  'hpc-job-logs': async (page, env) => {
    await cluster(page, env, { connected: true, jobs: [hpcJob()], logs: true })
  },
  // Logged in, one COMPLETED job with its results not yet downloaded; the project's own folder already holds an
  // earlier download, so the replace-or-keep question shows up; the folder dialog picks another folder.
  'hpc-job-completed': async (page, env) => {
    const ctl = await cluster(page, env, { connected: true, jobs: [hpcJob()], project: true, pickedFolder: 'D:\\chips\\hpc_results' })
    ctl.existing = {
      'D:\\chips': [
        { name: 'chipA.aedtresults', path: 'D:\\chips\\chipA.aedtresults', kind: 'results', bytes: 1.2 * 1024 ** 3, modified: NOW() - 86400 },
        { name: 'chipA.aedt', path: 'D:\\chips\\chipA.aedt', kind: 'project', bytes: 8 * 1024 ** 2, modified: NOW() - 86400 },
      ],
    }
  },
  // Logged in, a COMPLETED job and a project whose first sweep is readable: the new-sweep panel can be filled in.
  'hpc-job-sweep': async (page, env) => {
    const ctl = await cluster(page, env, {
      connected: true, project: true,
      jobs: [hpcJob({ opts: { partition: 'main', time: '04:00:00', ntasks: 2, cpus: 8, mem: '256G' } })],
    })
    // What the first job's log says it used (the page reads it for its memory advice).
    ctl.memory = { adaptive_gb: 150, sweep_gb: 40, peak_solve_gb: 60, node_gb: 256 }
  },
  // Logged in, a sweep job that hit its time limit.
  'hpc-job-timeout': async (page, env) => {
    await cluster(page, env, { connected: true, jobs: [timedOutSweep(), hpcJob()], project: true })
  },
  // Logged in, several finished/failed jobs and one running (cancel + remove).
  'hpc-job-list': async (page, env) => {
    await cluster(page, env, {
      connected: true,
      jobs: [
        hpcJob({ id: 'r1', name: 'chipC', slurm_id: '1003', state: 'RUNNING', elapsed: '00:12:40', wait_s: 300, opts: { time: '04:00:00' }, remote_dir: '/scratch/alice/aedt_runs/chipC_1' }),
        hpcJob({ id: 'f1', name: 'chipD', slurm_id: '1004', state: 'OUT_OF_MEMORY', elapsed: '00:20:05', wait_s: 60, opts: { time: '04:00:00' }, remote_dir: '/scratch/alice/aedt_runs/chipD_1' }),
        pendingJob(),
        hpcJob(),
      ],
    })
  },
}
