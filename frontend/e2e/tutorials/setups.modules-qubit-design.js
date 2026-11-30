// Start-state presets of the "Modules: design a qubit and its losses" tutorials (content/modules-qubit-design.js).
//
//   surface-loss-palace-mock   the Surface loss subtab's Palace cross-section is answered here instead of by Palace:
//                              "available" says yes, Run Palace starts a job that walks through the real stages
//                              (one per status poll, about a second each) and finishes with numbers derived from the
//                              REAL analytic answer for the same inputs, scaled by fixed illustrative factors (the mock
//                              only needs numbers that differ from the analytic ones). Cancel cancels it.
//
// What is real: the analytic model (/api/modules/surface-loss/analytic) and everything on the Transmon design and
// Coherence subtabs. What is mocked: /api/modules/surface-loss/palace* (availability, start, status, cancel), so no
// tutorial ever starts Palace, not even its version check.

const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

// Illustrative Palace over analytic factors, one per interface: made up for the demonstration, not measured.
const RATIO = { ma: 1.5, ms: 1.1, sa: 1.2, substrate: 1.0 }
const STAGES = ['Meshing the cross-section', 'Palace', 'Reading the results']

const idle = () => ({ state: 'idle', error: null, started: null, finished: null, stage: null, result: null, request: null })

function palaceResult(analytic, opts) {
  const rows = analytic.interfaces.map((r) => {
    const p = r.p * (RATIO[r.name] ?? 1)
    const loss = p * r.tan_delta
    return { ...r, p, q: loss > 0 ? 1 / loss : null }
  })
  const inv = rows.reduce((s, r) => s + r.p * r.tan_delta, 0)
  const qTotal = inv > 0 ? 1 / inv : null
  const f = Number(opts.freq_ghz)
  const metal = Number(opts.metal_um ?? 0.2)
  const thinnest = Math.min(...['ma', 'ms', 'sa'].map((k) => Number(opts.layers?.[k]?.thickness_nm ?? 3))) * 1e-3
  const meshMin = Math.min(metal / 4, Math.min(Number(opts.width_um), Number(opts.gap_um)) / 20)
  const p = Object.fromEntries(rows.map((r) => [r.name, r.p]))
  return {
    kind: opts.kind, width_um: Number(opts.width_um), gap_um: Number(opts.gap_um), metal_um: metal, eps_s: Number(opts.eps_s),
    interfaces: rows,
    p_surface: rows.filter((r) => r.name !== 'substrate').reduce((s, r) => s + r.p, 0),
    q_total: qTotal,
    freq_ghz: Number.isFinite(f) ? f : null,
    t1_us: qTotal && f > 0 ? (qTotal / (2 * Math.PI * f * 1e9)) * 1e6 : null,
    history: [{ iteration: 1, ...p }],
    c_F_per_m: analytic.c_F_per_m != null ? analytic.c_F_per_m * 0.99 : null,
    folder: 'user_data\\surface_loss_runs\\20261112-101500',
    settings: {
      mesh_min_um: Number(opts.mesh_min_um) || meshMin, corner_um: Number(opts.corner_um) || thinnest,
      order: Number(opts.order ?? 2), amr_iterations: Number(opts.amr_iterations ?? 0),
      substrate_um: Number(opts.substrate_um ?? 500), ground_um: Number(opts.ground_um ?? 200),
    },
  }
}

export default {
  'surface-loss-palace-mock': async (page, env) => {
    const ctl = { job: idle(), polls: 0, pending: null, starts: 0 }
    env.surfaceLoss = ctl
    await page.route(/\/api\/modules\/surface-loss\/palace/, async (route) => {
      const req = route.request()
      const p = new URL(req.url()).pathname.replace(/^.*\/surface-loss\/palace/, '')
      if (p === '/available') return json(route, { ok: true, detail: 'Palace v0.18.1' })
      if (p === '/status') {
        const j = ctl.job
        if (j.state === 'running') {
          ctl.polls++
          if (ctl.polls <= STAGES.length) j.stage = STAGES[ctl.polls - 1]
          else Object.assign(j, { state: 'done', stage: 'Done', finished: Date.now() / 1000, result: ctl.pending })
        }
        return json(route, j)
      }
      if (p === '/cancel' && req.method() === 'POST') {
        if (ctl.job.state === 'running') Object.assign(ctl.job, { state: 'cancelled', finished: Date.now() / 1000, error: 'Canceled.' })
        return json(route, ctl.job)
      }
      if (p === '' && req.method() === 'POST') {
        if (ctl.job.state === 'running') {
          return json(route, { detail: 'A Palace surface-loss run is already going - wait for it or cancel it.' }, 409)
        }
        const opts = req.postDataJSON()?.opts ?? {}
        // bad input is refused by the real analytic model with its own message, as the real start would refuse it
        const a = await page.request.post('/api/modules/surface-loss/analytic', { data: { opts } })
        const body = await a.json()
        if (!a.ok()) return json(route, body, a.status())
        ctl.starts++
        ctl.polls = 0
        ctl.pending = palaceResult(body, opts)
        ctl.job = { ...idle(), state: 'running', started: Date.now() / 1000, stage: 'Starting', request: opts }
        return json(route, ctl.job)
      }
      return route.fallback()
    })
  },
}
