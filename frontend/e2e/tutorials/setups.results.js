// Start-state presets of the Results tutorials (see results-demo.js for the demo project they build).
//
// Compose them in `setup: [...]`; the first one must be 'results-demo' (exported project) or
// 'results-demo-unexported' (project that was never exported - the mocked export writes its files):
//
//   results-demo              the demo project is exported; nothing is remembered by the page
//   results-demo-unexported   the .aedt exists, nothing exported yet
//   results-remember          the page already has the project path (what it remembers from last time)
//   results-last-build        the last Simulate build produced this project ("Last build" works)
//   results-export-running    an export is running (never finishes by itself): log, Cancel
//   results-locked            the project is locked: the first export fails with the lock message
//
// What is real and what is mocked: the page talks to the REAL backend for index.json / summary.json / mesh files
// (it reads the files results-demo.js wrote). Mocked, because they need AEDT or a desktop: the native file
// dialog, starting / polling / canceling the export job and "Close background AEDT". The path the tutorials
// tell the user to type (DISPLAY_AEDT) is rewritten to the scratch copy on its way to the backend.
//
// The Palace side of the page (see palace-results-demo.js for the two demo runs):
//   results-palace           two finished Palace runs on disk; the summary comes from the REAL backend (path rewritten),
//                            the mesh and field views are answered here; the page starts on Ansys
//   results-palace-engine    the page remembers Palace (the Ansys | Palace switch)
//   results-palace-remember  ... and the folder of the eigenmode run (it opens at once)
//   results-palace-last-run  "Last local run" finds the electrostatic run (as after a Run here on Simulate)
import { buildResultsDemo, DISPLAY_AEDT, writeDemoExport } from './results-demo.js'
import {
  buildPalaceDemo, EIGEN_DISPLAY, CAP_DISPLAY, FIELDS_INFO, MESH_INFO, fieldSection, fieldSurface, meshSection, meshSurface,
} from './palace-results-demo.js'

const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

const LOCKED_MESSAGE =
  'transmon_chip.aedt is locked (transmon_chip.aedt.lock exists): it is open in AEDT - close it there first. If no AEDT ' +
  'has it open (e.g. AEDT crashed), delete the .lock file next to the project and retry.'

function exportLog() {
  return [
    'Starting AEDT (latest) non-graphical ...',
    'AEDT 2025.1 ready',
    'Design HFSSDesign1',
    '  HFSSDesign1 / Setup1: convergence',
    '  HFSSDesign1 / Setup1: mesh statistics',
    '  HFSSDesign1 / Setup1: solver profile',
    '  HFSSDesign1 / Setup1: S-parameters',
    '    S-parameters Sweep1: 451 point(s), 4 trace(s)',
    '    S-parameters LastAdaptive: 1 point(s), 4 trace(s)',
    '  HFSSDesign1 / Setup1: mesh',
    '    mesh: 10 object(s)',
    'Design Q3DDesign1',
    '  Q3DDesign1 / Setup1: convergence',
    '  Q3DDesign1 / Setup1: mesh',
  ]
}

async function ensure(page, env, { exported = true } = {}) {
  if (env.results) return env.results
  const demo = buildResultsDemo({ exported })
  const ctl = {
    ...demo,
    display: DISPLAY_AEDT,
    exported,
    locked: false,
    hold: false, // a running export that never finishes
    lastBuild: false,
    job: null, // { id, status, full: [lines], shown, started, result, paths }
    jobs: 0,
    requests: [],
    pollsToFinish: 3,
  }
  env.results = ctl
  const paths = () => ({ project_dir: ctl.dir, aedt: ctl.display, gds: '', results_dir: ctl.resultsDir })
  const view = (since = 0) => ({
    id: ctl.job.id,
    action: 'results',
    status: ctl.job.status,
    started_at: ctl.job.started,
    finished_at: ctl.job.status === 'running' ? null : ctl.job.started + 5,
    elapsed_s: 5,
    paths: paths(),
    log: ctl.job.full.slice(0, ctl.job.shown).slice(since),
    log_total: ctl.job.shown,
    result: ctl.job.result,
  })
  const startJob = (opts) => {
    const full = exportLog()
    ctl.job = { id: `rj${++ctl.jobs}`, status: 'running', full, shown: 1, started: Date.now() / 1000, result: null, polls: 0, opts }
  }
  const finish = () => {
    writeDemoExport(ctl.resultsDir)
    ctl.job.full.push(
      '  Q3DDesign1 / Setup1: solver profile',
      'Exported 3 solved setup(s) in 212 s -> ' + ctl.resultsDir,
    )
    ctl.job.shown = ctl.job.full.length
    ctl.job.status = 'succeeded'
    ctl.job.result = { ok: true, project: ctl.display }
    ctl.exported = true
  }

  // Results API: read through the real backend (path rewritten), the rest answered here.
  await page.route(/\/api\/results\//, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname.replace(/^.*\/api\/results/, '')
    ctl.requests.push({ method: req.method(), path: p })
    if (p === '/pick-file') return json(route, { path: ctl.display })
    if (p === '/jobs/current') return json(route, ctl.job ? view(Number(url.searchParams.get('since') || 0)) : null)
    if (p === '/export') {
      const body = req.postDataJSON()
      startJob(body)
      if (ctl.locked) {
        ctl.job.status = 'failed'
        ctl.job.result = { ok: false, error: LOCKED_MESSAGE }
        ctl.job.shown = 0
        ctl.job.full = []
      } else if (ctl.hold) ctl.job.hold = true
      return json(route, view(0))
    }
    if (p === '/close-aedt') {
      if (ctl.job?.status === 'running') return json(route, { detail: 'A job is running - wait for it or cancel it first.' }, 409)
      const killed = ctl.locked ? [8124] : []
      const r = { killed, graphical: 0, lock_removed: ctl.locked, locked: false }
      ctl.locked = false
      return json(route, r)
    }
    // index / setup / mesh: the real backend, on the scratch project.
    if (url.searchParams.get('aedt_path') === ctl.display) {
      url.searchParams.set('aedt_path', ctl.aedt)
      return route.continue({ url: url.toString() })
    }
    return route.fallback()
  })

  // The export job is polled and canceled through /api/sim/jobs/<id>; "Last build" reads /api/sim/jobs/current.
  await page.route(/\/api\/sim\/jobs\//, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname.replace(/^.*\/api\/sim\/jobs\//, '')
    if (p.startsWith('current')) {
      if (!ctl.lastBuild) return route.fallback()
      return json(route, {
        id: 'build1', action: 'build_run', status: 'succeeded', started_at: 1, finished_at: 9, elapsed_s: 8, log: [], log_total: 0,
        paths: paths(), result: { ok: true, project: ctl.display },
      })
    }
    const [id, action] = p.split('/')
    if (!ctl.job || id !== ctl.job.id) return route.fallback()
    if (action === 'cancel') {
      if (ctl.job.status === 'running') {
        ctl.job.status = 'cancelled'
        ctl.job.full.push('Canceled by user - stopping the worker and the AEDT session it started.')
        ctl.job.shown = ctl.job.full.length
      }
      return json(route, view(0))
    }
    const j = ctl.job
    if (j.status === 'running') {
      j.polls++
      if (j.hold) {
        // Looks alive: one more progress line per poll.
        j.full.push(`    mesh: ${Math.min(10 * j.polls, 370)}/370 objects`)
        j.shown = j.full.length
      } else {
        j.shown = Math.min(j.full.length, 1 + Math.ceil((j.full.length * j.polls) / ctl.pollsToFinish))
        if (j.polls >= ctl.pollsToFinish) finish()
      }
    }
    return json(route, view(Number(url.searchParams.get('since') || 0)))
  })
  return ctl
}

// ------------------------------------------------------------------ Palace

async function ensurePalace(page, env) {
  if (env.palaceResults) return env.palaceResults
  const demo = buildPalaceDemo()
  const ctl = { ...demo, last: null, requests: [] }
  env.palaceResults = ctl
  // A display path (what the user types) -> its real folder, and back for what the backend answers.
  const toReal = (p) => {
    const t = (p || '').trim().replace(/[\\/]+$/, '')
    for (const [display, real] of Object.entries(ctl.folders)) {
      if (t.toLowerCase() === display.toLowerCase()) return real
      if (t.toLowerCase() === `${display}\\results`.toLowerCase()) return `${real}\\results`
    }
    return null
  }
  // in a JSON answer: the real folder (backslashes escaped as JSON writes them) becomes the display path
  const esc = (s) => JSON.stringify(s).slice(1, -1)
  const toDisplay = (text) => {
    let out = text
    for (const [display, real] of Object.entries(ctl.folders)) out = out.split(esc(real)).join(esc(display))
    return out
  }
  const isDemo = (p) => !!toReal(p)

  await page.route(/\/api\/palace\/results/, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname.replace(/^.*\/api\/palace\/results/, '')
    const at = url.searchParams.get('path')
    ctl.requests.push({ path: p, at })
    if (p === '/last') return ctl.last ? json(route, { dir: ctl.last }) : route.fallback()
    if (!isDemo(at)) return route.fallback() // a folder the demo does not have: the real backend's answer (an error)
    const q = url.searchParams
    if (p === '' || p === '/') {
      // the summary: read by the real backend from the demo folder, its paths shown as the display path
      url.searchParams.set('path', toReal(at))
      const res = await route.fetch({ url: url.toString() })
      const text = toDisplay(await res.text())
      return route.fulfill({ status: res.status(), contentType: 'application/json', body: text })
    }
    if (p === '/mesh/info') return json(route, MESH_INFO)
    if (p === '/mesh/surface') {
      const s = meshSurface(q.get('name'))
      return s ? json(route, s) : json(route, { detail: 'Unknown mesh group.' }, 400)
    }
    if (p === '/mesh/section') {
      return json(route, meshSection(q.get('axis'), Number(q.get('pos')), (q.get('groups') || '').split(',').filter(Boolean)))
    }
    if (p === '/fields/info') return json(route, FIELDS_INFO)
    if (p === '/fields/surface') {
      return json(route, fieldSurface(Number(q.get('cycle')), q.get('quantity'), (q.get('groups') || '').split(',').filter(Boolean)))
    }
    if (p === '/fields/section') return json(route, fieldSection(Number(q.get('cycle')), q.get('quantity'), q.get('axis'), Number(q.get('pos'))))
    return json(route, { detail: `unexpected ${p}` }, 500)
  })
  return ctl
}

// What the page itself stores (PalaceResults.jsx / Results.jsx, the main workspace's keys).
async function rememberPalace(page, folder) {
  await page.addInitScript((f) => {
    try {
      if (!localStorage.getItem('qudes.results.engine')) localStorage.setItem('qudes.results.engine', 'palace')
      if (f && !localStorage.getItem('qudes.results.palacePath')) localStorage.setItem('qudes.results.palacePath', f)
    } catch {
      /* storage unavailable */
    }
  }, folder)
}

export default {
  'results-palace': (page, env) => ensurePalace(page, env),
  'results-palace-engine': async (page, env) => {
    await ensurePalace(page, env)
    await rememberPalace(page, null)
  },
  'results-palace-remember': async (page, env) => {
    await ensurePalace(page, env)
    await rememberPalace(page, EIGEN_DISPLAY)
  },
  'results-palace-last-run': async (page, env) => {
    ;(await ensurePalace(page, env)).last = CAP_DISPLAY
  },
  'results-demo': (page, env) => ensure(page, env, { exported: true }),
  'results-demo-unexported': (page, env) => ensure(page, env, { exported: false }),
  'results-remember': async (page, env) => {
    const ctl = await ensure(page, env)
    // What the page itself stored the last time a project was opened (Results.jsx: qudes.results.path).
    await page.addInitScript((p) => {
      try {
        if (!localStorage.getItem('qudes.results.path')) localStorage.setItem('qudes.results.path', p)
      } catch {
        /* storage unavailable */
      }
    }, ctl.display)
  },
  'results-last-build': async (page, env) => {
    ;(await ensure(page, env)).lastBuild = true
  },
  'results-export-running': async (page, env) => {
    const ctl = await ensure(page, env)
    ctl.hold = true
    // The backend is already running an export when the page opens (GET /api/results/jobs/current).
    ctl.job = { id: `rj${++ctl.jobs}`, status: 'running', full: exportLog().slice(0, 9), shown: 9, started: Date.now() / 1000 - 40, result: null, polls: 0, hold: true, opts: {} }
  },
  'results-locked': async (page, env) => {
    const ctl = await ensure(page, env)
    ctl.locked = true
  },
}
