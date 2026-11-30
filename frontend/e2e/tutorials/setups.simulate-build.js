// Setup presets of the "Simulate: build, export and save" tutorials (content/simulate-build.js).
//
// There is no Ansys AEDT on the automation machine, so the build JOBS are scripted fakes of the backend's
// /api/sim/jobs endpoints (the same idea as e2e/simulate-build.spec.js, but the job moves on by itself:
// every poll of the page adds log lines, and after a few polls the job finishes). Everything else is real:
// Export GDS, the Palace bundle, saved states, "Delete AEDT" on a dummy project file, the design itself.
//
// Presets (names used in `setup: [...]`):
//   sim-jobs-mock        a build job that runs ~5 polls (about 5 s), then succeeds with a Q3D result
//   sim-jobs-mock-hold   a job that keeps running until it is canceled (for the Cancel tutorial)
//   sim-reveal-mock      "Show in the file manager" clicks are recorded instead of opening a window (also part of the job presets)
//   sim-aedt-project     a (dummy) .aedt project and .aedtresults folder next to the script, so "Delete AEDT" has something to delete
//   sim-job-finished     a job that already finished with a Q3D result (what a user has after a Build & run)
//   sim-job-finished-modes  a finished run with eigenmode (modes, pyEPR) and driven modal (S-parameter files) results
//   sim-state-saved      one saved state ("Baseline") for the load / delete tutorial; needs the design loaded first
//   sim-palace-ready     Simulator = Palace with the Electrostatic type chosen
//   sim-palace-simulator Simulator = Palace, the type left at its default
//   sim-palace-local-mock     "Run here" (Palace on this computer) runs a scripted job that finishes after a few polls
//   sim-palace-local-missing  "Run here" finds no working local Palace (its check says so) and starts nothing
// Combine with the shared 'design-loaded' (and 'hpc-mock' where the tutorial ends on the HPC page).
import fs from 'node:fs'
import path from 'node:path'
import { q3dText } from '../pages-helpers.js'

// What the real worker would answer when the build of the chosen simulation finished.
function resultFor(kind, paths, capFile) {
  if (kind === 'modes') {
    // An eigenmode run (modes, pyEPR) and a driven modal run (S-parameter files) in one finished job.
    const touchstone = path.join(path.dirname(paths.aedt), 'e2e_design_results', 'Sweep1.s2p')
    return {
      ok: true, project: paths.aedt, warnings: [],
      designs: {
        eigenmode: {
          ok: true, design_name: 'HFSS_Eigenmode', junctions: [{ sheet: 'JJ1', lj_var: 'Lj_JJ1' }],
          modes: [{ mode: 1, freq_ghz: 4.8123, q: 15200 }, { mode: 2, freq_ghz: 6.9012, q: 3100 }],
          epr: { f_nd_mhz: [4790.4, 6899.1], chi_nd_mhz: [[-212.6, -3.2], [-3.2, -9.4]] },
        },
        drivenmodal: {
          ok: true, design_name: 'HFSS_DrivenModal', ports: ['Port1', 'Port2'], junctions: [],
          touchstones: [touchstone],
        },
      },
    }
  }
  if (kind === 'eigenmode') {
    return {
      ok: true, project: paths.aedt, warnings: [],
      designs: {
        eigenmode: {
          ok: true, design_name: 'HFSS_Eigenmode', junctions: [{ sheet: 'JJ1', lj_var: 'Lj_JJ1' }],
          modes: [{ mode: 1, freq_ghz: 4.8123, q: 15200 }, { mode: 2, freq_ghz: 6.9012, q: 3100 }],
        },
      },
    }
  }
  return {
    ok: true, project: paths.aedt, warnings: ['Layer 12 has no metal in the GDS - skipped.'],
    designs: {
      q3d: {
        ok: true, design_name: 'Q3D', ports: [],
        nets: { ground: ['ground_plane'], signals: [{ net: 'Q1' }, { net: 'Q1_2' }] },
        capacitance: {
          unit: 'fF', nets: ['Q1', 'Q1_2', 'ground_plane'], file: capFile,
          matrix: [[84.2, -2.31, -81.9], [-2.31, 31.4, -29.1], [-81.9, -29.1, 111.0]],
        },
        convergence: {
          target_percent: 0.05, window: 1, passes: 7, max_passes: 50, hit_max_passes: false, unit: 'fF',
          checkable: true, n_total: 1, n_converged: 0, all_converged: false,
          elements: [{ nets: ['Q1', 'Q1_2'], value: -2.31, previous: -2.3, delta_percent: 0.31, converged: false }],
        },
      },
    },
  }
}

const LOG = [
  'Starting AEDT (latest) graphical ...',
  'AEDT 2025.2 ready',
  'Building Q3D (q3d)',
  '  layer 1: 3 solid(s) as metal_L1_*, pec',
  '  nets: ground = [ground_plane], 2 signal net(s)',
]

async function mockJobs(page, env, { finishAfter = 5, hold = false, finished = false, finishedKind = 'q3d' } = {}) {
  const dir = path.dirname(env.scriptPath)
  const paths = { aedt: path.join(dir, 'e2e_design.aedt'), gds: path.join(dir, 'e2e_design.gds') }
  // A real capacitance file, as a finished Q3D build writes.
  const capFile = path.join(dir, 'e2e_design_results', 'Q3D_capacitance.txt')
  fs.mkdirSync(path.dirname(capFile), { recursive: true })
  fs.writeFileSync(capFile, q3dText({ nets: ['Q1', 'Q1_2', 'ground_plane'], matrix: [[84.2, -2.31, -81.9], [-2.31, 31.4, -29.1], [-81.9, -29.1, 111.0]] }), 'utf-8')

  const state = { posts: [], cancels: 0, polls: 0, job: null, paths }
  const view = (since) => ({ ...state.job, log: state.job.log.slice(since), log_total: state.job.log.length })
  await page.route('**/api/sim/jobs**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const since = Number(url.searchParams.get('since') || 0)
    if (req.method() === 'POST' && url.pathname.endsWith('/api/sim/jobs')) {
      const body = req.postDataJSON()
      state.posts.push(body)
      state.polls = 0
      state.run = !!body.run
      state.kind = body.settings?.model?.build_sim || 'q3d'
      state.job = {
        id: 'tut1', action: body.run ? 'build_run' : 'build', status: 'running', started_at: 1, finished_at: null,
        elapsed_s: 0.4, paths, log: [LOG[0]], result: null,
      }
      return route.fulfill({ json: view(0) })
    }
    if (req.method() === 'POST' && url.pathname.endsWith('/cancel')) {
      state.cancels += 1
      state.job = {
        ...state.job, status: 'cancelled', finished_at: 5,
        log: [...state.job.log, 'Canceled by user - stopping the worker and the AEDT session it started.'],
      }
      return route.fulfill({ json: view(0) })
    }
    if (url.pathname.endsWith('/api/sim/jobs/current')) return route.fulfill({ json: state.job ? view(since) : null })
    if (!state.job) return route.fulfill({ status: 404, json: { detail: 'Unknown job.' } })
    if (state.job.status === 'running') {
      state.polls += 1
      const lines = LOG.slice(0, Math.min(state.polls + 1, LOG.length))
      state.job = { ...state.job, elapsed_s: state.polls + 0.4, log: lines }
      if (!hold && state.polls >= finishAfter) {
        state.job = {
          ...state.job, status: 'succeeded', finished_at: state.polls, elapsed_s: state.polls + 0.4,
          log: [...lines, ...(state.run ? ['  solving Q3D / Setup1 ...', '  solved in 4 s'] : []), `Project saved: ${paths.aedt}`],
          result: resultFor(state.kind, paths, capFile),
        }
      }
    }
    return route.fulfill({ json: view(since) })
  })
  if (finished) {
    state.kind = finishedKind
    state.run = true
    state.job = {
      id: 'tut0', action: 'build_run', status: 'succeeded', started_at: 1, finished_at: 40, elapsed_s: 39.6, paths,
      log: [...LOG, '  solving Q3D / Setup1 ...', '  solved in 4 s', `Project saved: ${paths.aedt}`],
      result: resultFor(finishedKind, paths, capFile),
    }
  }
  return state
}

// "Run here" (Palace on this computer): the backend writes the bundle and runs its runner with the local Palace (WSL on
// Windows). The automation has no Palace, so /api/palace/local/* is scripted: the job adds a runner line per poll of the
// page (every 2 s) and then finishes (results in <bundle>\results). With `fail` there is no working
// Palace: the check Run here makes first (/palace/local/available) says so, as local.available() words it, and no job
// starts; a job started anyway stops the way the runner does (code 2 after "Palace exited with code 127").
async function mockLocalPalace(page, env, { fail = false, finishAfter = 3 } = {}) {
  const dir = path.join(path.dirname(env.scriptPath), 'e2e_design_palace')
  const lines = [
    '[qudes-palace] 2 conductor group(s) read from the GDS',
    '[qudes-palace] wrote mesh.msh, mesh_tags.json, palace.json',
    '[qudes-palace] running: wsl.exe -e bash -lc exec palace "$@" -np 8 palace.json',
  ]
  const ctl = { starts: 0, cancels: 0, polls: 0, job: { state: 'idle', dir: null, log: [], error: null, started: null, finished: null } }
  env.palaceLocal = ctl
  await page.route(/\/api\/palace\/local\//, async (route) => {
    const req = route.request()
    const p = new URL(req.url()).pathname.replace(/^.*\/api\/palace\/local\//, '')
    if (p === 'available') return route.fulfill({ json: fail ? { ok: false, detail: 'Palace was not found at palace in WSL (site.json "palace_local"): bash: line 1: palace: command not found' } : { ok: true, detail: 'Palace version: v0.20.0' } })
    if (p === 'start' && req.method() === 'POST') {
      if (ctl.job.state === 'running') return route.fulfill({ status: 400, json: { detail: 'A local Palace job is already running - wait for it or stop it.' } })
      ctl.starts += 1
      ctl.polls = 0
      ctl.job = { state: 'running', dir, log: [], error: null, started: Date.now() / 1000, finished: null }
      return route.fulfill({ json: { ...ctl.job, bundle: { dir, signals: ['Q1', 'Q1_2'] } } })
    }
    if (p === 'cancel') {
      ctl.cancels += 1
      if (ctl.job.state === 'running') ctl.job = { ...ctl.job, state: 'error', error: 'Stopped.', finished: Date.now() / 1000 }
      return route.fulfill({ json: ctl.job })
    }
    if (p === 'status') {
      if (ctl.job.state === 'running') {
        ctl.polls += 1
        ctl.job = { ...ctl.job, log: lines.slice(0, Math.min(ctl.polls, lines.length)) }
        if (ctl.polls > finishAfter) {
          ctl.job = fail
            ? {
                ...ctl.job, state: 'error', finished: Date.now() / 1000,
                log: [...lines, '[qudes-palace] ERROR: Palace exited with code 127'],
                error: `Palace exited with code 127 (code 2, log: ${path.join(dir, 'run.log')})`,
              }
            : { ...ctl.job, state: 'done', finished: Date.now() / 1000, log: [...lines, '[qudes-palace] wrote results.json', `results in ${path.join(dir, 'results')}`] }
        }
      }
      return route.fulfill({ json: ctl.job })
    }
    return route.fulfill({ status: 404, json: { detail: `unexpected ${p}` } })
  })
  return ctl
}

async function mockReveal(page, env) {
  env.revealed = []
  await page.route('**/api/sim/reveal', async (route) => {
    env.revealed.push(route.request().postDataJSON()?.path)
    await route.fulfill({ status: 204, body: '' })
  })
}

export default {
  'sim-reveal-mock': mockReveal,
  'sim-jobs-mock': async (page, env) => {
    await mockReveal(page, env)
    env.sim = await mockJobs(page, env)
  },
  'sim-jobs-mock-hold': async (page, env) => {
    await mockReveal(page, env)
    env.sim = await mockJobs(page, env, { hold: true })
  },
  // A job that already finished (what a user has after a Build & run).
  'sim-job-finished': async (page, env) => {
    await mockReveal(page, env)
    env.sim = await mockJobs(page, env, { finished: true })
  },
  // A finished run with eigenmode (modes, pyEPR) and driven modal (S-parameter files) results.
  'sim-job-finished-modes': async (page, env) => {
    await mockReveal(page, env)
    env.sim = await mockJobs(page, env, { finished: true, finishedKind: 'modes' })
  },
  // One saved state ("Baseline", Maximum passes 50) for the load / delete tutorial; needs the design loaded first.
  'sim-state-saved': async (page, env) => {
    const res = await page.request.post('/api/design/states', { data: { name: 'Baseline', settings: { q3d: { max_passes: 50 } } } })
    if (!res.ok()) throw new Error(`could not save a state: ${await res.text()}`)
    env.stateName = 'Baseline'
  },
  // Simulator = Palace with the Electrostatic type chosen (the settings the browser keeps for the script).
  'sim-palace-ready': async (page, env) => {
    const key = `ansysSim.simSettings.v1:${env.scriptPath}`
    const stored = JSON.stringify({ version: 1, settings: { model: { simulator: 'palace', palace_sim: 'palace_electrostatic' } } })
    await page.addInitScript(([k, v]) => { if (!localStorage.getItem(k)) localStorage.setItem(k, v) }, [key, stored])
  },
  // Simulator = Palace (the type that is chosen stays the default).
  'sim-palace-simulator': async (page, env) => {
    const key = `ansysSim.simSettings.v1:${env.scriptPath}`
    const stored = JSON.stringify({ version: 1, settings: { model: { simulator: 'palace' } } })
    await page.addInitScript(([k, v]) => { if (!localStorage.getItem(k)) localStorage.setItem(k, v) }, [key, stored])
  },
  // "Run here" with a scripted local Palace: a run that finishes (results in <bundle>\results) / one that fails because
  // Palace cannot be started on this computer.
  'sim-palace-local-mock': async (page, env) => {
    await mockLocalPalace(page, env)
  },
  'sim-palace-local-missing': async (page, env) => {
    await mockLocalPalace(page, env, { fail: true, finishAfter: 2 })
  },
  'sim-aedt-project': async (page, env) => {
    const dir = path.dirname(env.scriptPath)
    fs.writeFileSync(path.join(dir, 'e2e_design.aedt'), '$begin AnsoftProject\n$end AnsoftProject\n')
    fs.mkdirSync(path.join(dir, 'e2e_design.aedtresults'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'e2e_design.aedtresults', 'placeholder.txt'), 'x')
    env.aedtFiles = [path.join(dir, 'e2e_design.aedt'), path.join(dir, 'e2e_design.aedtresults')]
  },
}
