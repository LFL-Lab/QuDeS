// Shared helpers for the page specs and tutorial presets that need a scratch folder, a Q3D export or the fake HPC
// backend (hpc-*, navigation, tutorials/setups.*). Not a spec itself (no .spec.js suffix).
//
// Three kinds of helpers live here:
//  * q3dText(): a Q3D capacitance export in the format Ansys writes, used by the Simulate build tutorial presets.
//  * scratchDir(): a scratch folder for specs that write files the real backend reads by path (the schematic spec).
//  * mockHpc(): a complete fake of the HPC backend. There is no cluster in
//    the test environment, so every /api/hpc/* call is answered by
//    page.route and the login/terminal WebSocket (/api/hpc/terminal) by
//    page.routeWebSocket. Nothing ever reaches a real host.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ---------------------------------------------------------------- Q3D fixture and scratch folder

// One Q3D export in the exact format Ansys writes (see
// backend/tests/unit/test_lom_more.py): first line = solution name, a
// "C Units" line, then a tab separated "Capacitance Matrix" block.
export function q3dText({ nets, matrix, unit = 'fF', solution = 'Setup1:LastAdaptive' }) {
  const rows = matrix.map((row, i) => `${nets[i]}\t${row.join('\t')}`)
  return `${solution}\nProblem Type:  C\nC Units:${unit}, G Units:mSie\n\nCapacitance Matrix\n\t${nets.join('\t')}\n${rows.join('\n')}\n`
}

let dirCounter = 0
export function scratchDir(tag = 'lom') {
  const dir = path.join(os.tmpdir(), `sim-e2e-pages-${process.pid}-${Date.now()}-${dirCounter++}-${tag}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ---------------------------------------------------------------- HPC mock

export const HPC_SITE = {
  host: 'login.cluster.edu',
  port: 2222,
  default_subfolder: 'aedt_runs',
  default_partition: 'main',
  partitions: [
    { name: 'main', purpose: 'General CPU jobs' },
    { name: 'gpu', purpose: 'GPU nodes' },
    { name: 'bigmem', purpose: 'Up to 1 TB per node' },
  ],
}

export const HPC_SITE_WITH_RESOURCES = {
  ...HPC_SITE,
  resources: {
    title: 'Cluster specs',
    summary: 'Nodes and partitions of the cluster.',
    source: 'https://example.invalid/specs',
    updated: '2026-01-01',
    tables: [
      { title: 'Partitions', partitions: true },
      {
        title: 'Nodes',
        columns: ['Partition', 'CPUs/node', 'Memory/node'],
        partition_column: 0,
        rows: [['main', 16, '64 GB'], ['bigmem', 64, '1024 GB']],
        note: 'Memory is per node.',
      },
    ],
  },
}

export const HPC_USER_INFO = {
  accounts: ['acct_a', 'acct_b'],
  default_account: 'acct_b',
  storage: [
    { name: 'home', kind: 'home', path: '/home/alice', exists: true },
    { name: 'scratch', kind: 'scratch', path: '/scratch/alice', exists: true },
    { name: 'proj_x', kind: 'project', path: '/project/proj_x/alice', exists: false },
  ],
}

export function hpcJob(over = {}) {
  return {
    id: 'j1', name: 'chipA', slurm_id: '1001', state: 'COMPLETED', elapsed: '01:02:03', submitted_at: 1700000000,
    local_aedt: 'D:\\chips\\chipA.aedt', user: 'alice', host: 'login.cluster.edu',
    remote_dir: '/scratch/alice/aedt_runs/chipA_1', fetch: null, message: '', ...over,
  }
}

// A tiny remote file system for the folder browser: folder -> entries.
const FS = {
  '/home/alice': [{ name: 'notes', dir: true }, { name: 'readme.txt', dir: false, size: 2048 }],
  '/home/alice/notes': [],
  '/scratch/alice': [{ name: 'aedt_runs', dir: true }, { name: 'old', dir: true }, { name: 'log.txt', dir: false, size: 5 }],
  '/scratch/alice/aedt_runs': [{ name: 'chipA_1', dir: true }, { name: 'summary.csv', dir: false, size: 3 * 1024 * 1024 }],
  '/scratch/alice/aedt_runs/chipA_1': [],
  '/scratch/alice/old': [],
}
const parentOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/'

const json = (route, body, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

/**
 * Fakes the whole HPC backend for one page. Returns a controller:
 *   ctl.requests      every {method, path, query, body} the page made, in order
 *   ctl.calls(path)   the requests to one endpoint, e.g. ctl.calls('/connect')
 *   ctl.jobs          the job list served by GET /jobs (mutable)
 *   ctl.site / ctl.userInfo  what /config and /user-info answer (or {error})
 *   ctl.queues        per-partition {ahead, running} served by GET /queue; ctl.queueError: a message -> 400
 *   ctl.connectError  a message: POST /connect answers 400 with it
 *   ctl.forbidden     true: every endpoint answers the 403 LAN-client refusal
 *   ctl.setStatus(s)  pushes a {type:'status', ...s} event on all sockets
 *   ctl.logs / ctl.errs  job id -> text of its slurm-<id>.out / .err (an id missing from errs = no .err file)
 *   ctl.pushPrompt(p) pushes a login prompt (host key / key passphrase)
 *   ctl.socketMessages  what the page sent on the sockets (answers, input...)
 *   ctl.fs            fake remote folders: {path: entries}
 *   ctl.memory        what GET /jobs/{id}/memory answers: {adaptive_gb, sweep_gb, peak_solve_gb, node_gb}
 *   ctl.resweepError  a message: POST /jobs/{id}/resweep answers 400 with it (default: it creates the new job)
 *   ctl.existing      {folder: [files]} what fetch-info reports as already there (default: nothing)
 *   ctl.fetchBytes    size GET /jobs/{id}/fetch-info reports (default 3 GiB); ctl.pickedFolder: what POST /pick-folder returns (null = canceled)
 * A successful POST /connect flips the status to connected (as the real
 * backend does, via the socket); disconnect flips it back.
 */
export async function mockHpc(page, opts = {}) {
  const ctl = {
    requests: [],
    site: opts.site ?? HPC_SITE,
    userInfo: opts.userInfo ?? HPC_USER_INFO,
    jobs: opts.jobs ?? [],
    connectError: null,
    queues: opts.queues ?? {
      main: {
        ahead: 12, running: 3, ahead_limit_total_s: 172800, ahead_limit_max_s: 86400, running_left_max_s: 19800,
        start_eta_s: 9000, done_eta_s: 108000,
        jobs: [
          { state: 'RUNNING', cpus: 8, limit_s: 86400, left_s: 19800 },
          { state: 'PENDING', cpus: 16, limit_s: 86400, left_s: null },
        ],
      },
      gpu: { ahead: 0, running: 1, ahead_limit_total_s: 0, ahead_limit_max_s: 0, running_left_max_s: 3600, start_eta_s: 0, done_eta_s: 3600, jobs: [] },
    },
    queueError: null,
    forbidden: false,
    status: { type: 'status', state: 'disconnected' },
    sockets: [],
    socketMessages: [],
    fs: structuredClone(FS),
    logs: { j1: 'solver output line 1\nline 2' },
    errs: {},
    script: '#!/bin/bash\n#SBATCH --partition=main\n#SBATCH --cpus-per-task=8\n#SBATCH --mem=32G',
    setups: { targets: [], designs: [] },
    calls: (p) => ctl.requests.filter((r) => r.path === p),
    setStatus(s) {
      ctl.status = { type: 'status', ...s }
      for (const ws of ctl.sockets) ws.send(JSON.stringify(ctl.status))
    },
    pushPrompt(p) {
      for (const ws of ctl.sockets) ws.send(JSON.stringify({ type: 'prompt', ...p }))
    },
    pushOutput(data) {
      for (const ws of ctl.sockets) ws.send(JSON.stringify({ type: 'output', data }))
    },
  }

  await page.routeWebSocket(/\/api\/hpc\/terminal/, (ws) => {
    ctl.sockets.push(ws)
    ws.send(JSON.stringify(ctl.status))
    ws.onMessage((m) => {
      let msg
      try { msg = JSON.parse(m) } catch { return }
      ctl.socketMessages.push(msg)
      // The terminal announces its size when it opens: answer with a banner.
      if (msg.type === 'resize' && ctl.banner) ws.send(JSON.stringify({ type: 'output', data: ctl.banner }))
    })
  })

  await page.route(/\/api\/hpc\//, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname.replace(/^\/api\/hpc/, '')
    let body = null
    try { body = req.postDataJSON() } catch { /* no body */ }
    const query = Object.fromEntries(url.searchParams)
    ctl.requests.push({ method: req.method(), path: p, query, body })
    if (ctl.forbidden) return json(route, { detail: 'HPC access is only available from this computer.' }, 403)

    const m = req.method()
    if (p === '/config') {
      if (ctl.site?.error) return json(route, { detail: ctl.site.error }, 400)
      return json(route, ctl.site)
    }
    if (p === '/user-info') {
      if (ctl.userInfo?.error) return json(route, { detail: ctl.userInfo.error }, 400)
      return json(route, ctl.userInfo)
    }
    if (p === '/status') return json(route, ctl.status)
    // the status bar reads the logins from here: the same state the sockets push
    if (p === '/sessions') return json(route, ctl.status.state === 'disconnected' ? [] : [{ host: ctl.status.host ?? HPC_SITE.host, user: ctl.status.user, state: ctl.status.state }])
    if (p === '/account-usage') {
      // Nobody else has jobs on the mock cluster: one empty row per requested account.
      const names = (url.searchParams.get('accounts') || '').split(',').filter(Boolean)
      const accounts = Object.fromEntries(names.map((a) => [a, { now_jobs: 0, now: [], recent_jobs: 0, recent: [] }]))
      return json(route, ctl.accountUsage ?? { days: 7, accounts })
    }
    if (p === '/queue') {
      if (ctl.queueError) return json(route, { detail: ctl.queueError }, 400)
      const q = ctl.queues[query.partition] ?? { ahead: 0, running: 0 }
      return json(route, { partition: query.partition, cpus: Number(query.cpus), capacity_cpus: 512, unlimited: false, ...q, checked_at: Date.now() / 1000 })
    }
    if (p === '/connect') {
      if (ctl.connectError) return json(route, { detail: ctl.connectError }, 400)
      ctl.setStatus({ state: 'connected', host: body?.host, user: body?.user })
      return json(route, ctl.status)
    }
    if (p === '/disconnect') {
      ctl.setStatus({ state: 'disconnected' })
      return json(route, ctl.status)
    }
    if (p === '/aedt-setups') {
      if (ctl.setups?.error) return json(route, { detail: ctl.setups.error }, 400)
      return json(route, ctl.setups)
    }
    if (p === '/pick-aedt') return json(route, { path: ctl.pickedAedt ?? null })
    if (p === '/script') {
      if (ctl.scriptError) return json(route, { detail: ctl.scriptError }, 400)
      return json(route, { script: ctl.script })
    }
    if (p === '/ls') {
      const target = query.path || ctl.userInfo.storage?.[0]?.path
      const entries = ctl.fs[target]
      if (!entries) return json(route, { detail: `No such folder: ${target}` }, 400)
      return json(route, { path: target, parent: parentOf(target), entries, truncated: false })
    }
    if (p === '/mkdir') {
      const dir = `${body.parent}/${body.name}`
      ctl.fs[dir] = []
      ctl.fs[body.parent] = [...(ctl.fs[body.parent] || []), { name: body.name, dir: true }]
      return json(route, { path: dir })
    }
    if (p === '/jobs' && m === 'GET') return json(route, ctl.jobs)
    if (p === '/jobs' && m === 'POST') {
      if (ctl.submitError) return json(route, { detail: ctl.submitError }, 400)
      const name = String(body.aedt_path).split(/[\\/]/).pop().replace(/\.aedt$/i, '')
      const job = hpcJob({ id: `new${ctl.jobs.length + 1}`, name, slurm_id: '2002', state: 'PENDING', elapsed: null,
        local_aedt: body.aedt_path, remote_dir: `${body.remote_base}/${name}_1` })
      ctl.jobs = [job, ...ctl.jobs]
      return json(route, { id: job.id })
    }
    if (p === '/pick-folder' && m === 'POST') return json(route, { path: ctl.pickedFolder ?? null })
    const jm = p.match(/^\/jobs\/([^/]+)(\/(cancel|fetch|fetch-info|log|resweep|rerun|memory))?$/)
    if (jm) {
      const [, id, , action] = jm
      const job = ctl.jobs.find((j) => j.id === id)
      if (!job) return json(route, { detail: `Unknown HPC job ${id}.` }, 400)
      if (action === 'log') {
        const dir = `${job.remote_dir}/slurm-${job.slurm_id}`
        return json(route, { log: ctl.logs[id] ?? '', err: ctl.errs[id] ?? null, out_path: `${dir}.out`, err_path: `${dir}.err` })
      }
      if (action === 'cancel') {
        job.state = 'CANCELLED'
        return json(route, { id })
      }
      if (action === 'memory') {
        return json(route, ctl.memory ?? { adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null })
      }
      if (action === 'rerun') {
        if (ctl.resweepError) return json(route, { detail: ctl.resweepError }, 400)
        const body = JSON.parse(route.request().postData() || '{}')
        ctl.jobs = [hpcJob({ id: `again${ctl.jobs.length + 1}`, name: `${job.name} (again)`, slurm_id: '4004', state: 'PENDING',
          elapsed: null, local_aedt: job.local_aedt, remote_dir: job.remote_dir, opts: { ...job.opts, ...(body.slurm || {}) },
          resweep: job.resweep }), ...ctl.jobs]
        return json(route, { id: ctl.jobs[0].id })
      }
      if (action === 'resweep') {
        if (ctl.resweepError) return json(route, { detail: ctl.resweepError }, 400)
        const body = JSON.parse(route.request().postData() || '{}')
        ctl.jobs = [hpcJob({ id: `sweep${ctl.jobs.length + 1}`, name: `${job.name} + ${body.sweep.name}`, slurm_id: '3003',
          state: 'PENDING', elapsed: null, local_aedt: job.local_aedt, remote_dir: job.remote_dir }), ...ctl.jobs]
        return json(route, { id: ctl.jobs[0].id })
      }
      if (action === 'fetch-info') {
        return json(route, { bytes: ctl.fetchBytes ?? 3 * 1024 ** 3, remote_path: `${job.remote_dir}/chipA.aedtresults`,
          default_dir: 'D:\\chips', name: 'chipA',
          existing: (ctl.existing ?? {})[new URL(route.request().url()).searchParams.get('dest_dir') || 'D:\\chips'] ?? [] })
      }
      if (action === 'fetch') {
        const dest = JSON.parse(route.request().postData() || '{}').dest_dir || 'D:\\chips'
        job.fetch = { state: 'done', done_bytes: ctl.fetchBytes ?? 3 * 1024 ** 3, dest_dir: dest,
          message: `Downloaded to ${dest}` }
        return json(route, { id })
      }
      if (m === 'DELETE') {
        ctl.jobs = ctl.jobs.filter((j) => j.id !== id)
        return route.fulfill({ status: 204 })
      }
    }
    return json(route, { detail: `unmocked HPC endpoint ${m} ${p}` }, 404)
  })

  return ctl
}
