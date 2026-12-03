import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, setHpcHost, withRun } from './client.js'

// api/client.js is a thin fetch wrapper: every call goes to the same-origin
// "/api<path>" (vite.config.js proxies it to the FastAPI backend). These tests
// stub global fetch and check the URL, method and JSON body each endpoint
// builds, plus how HTTP errors become thrown Error messages.

function jsonResponse(body, status = 200, statusText = 'OK') {
  return new Response(JSON.stringify(body), { status, statusText, headers: { 'Content-Type': 'application/json' } })
}

let fetchMock
beforeEach(() => {
  fetchMock = vi.fn(async () => jsonResponse({ ok: true }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

// The last fetch call as { url, method, body (parsed JSON or undefined), headers }.
function lastCall() {
  const [url, opts = {}] = fetchMock.mock.calls.at(-1)
  return {
    url,
    method: opts.method || 'GET',
    body: opts.body === undefined ? undefined : JSON.parse(opts.body),
    headers: opts.headers,
  }
}

describe('request(): response handling', () => {
  it('prefixes /api, sends a JSON content type and resolves to the parsed body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'ok' }))
    await expect(api.health()).resolves.toEqual({ status: 'ok' })
    expect(lastCall()).toMatchObject({ url: '/api/health', method: 'GET', headers: { 'Content-Type': 'application/json' } })
  })

  it('resolves to null on 204 No Content (no body to parse)', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(api.design.clear()).resolves.toBeNull()
  })

  it('throws "<status> <detail>" using FastAPI\'s "detail" field', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: 'No design loaded' }, 409, 'Conflict'))
    await expect(api.design.current()).rejects.toThrow('409 No design loaded')
  })

  it('falls back to the "error" field, then to the status text', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'boom' }, 500, 'Internal Server Error'))
    await expect(api.info()).rejects.toThrow('500 boom')
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 404, 'Not Found'))
    await expect(api.info()).rejects.toThrow('404 Not Found')
  })

  it('keeps the status text when the error body is not JSON (e.g. a proxy error page)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502, statusText: 'Bad Gateway' }))
    await expect(api.health()).rejects.toThrow('502 Bad Gateway')
  })

  it('lets a network failure (fetch rejecting) propagate as-is', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(api.health()).rejects.toThrow('Failed to fetch')
  })
})

// [name, call, expected url, method, body]. body undefined = no body sent.
const ENDPOINTS = [
  ['health', () => api.health(), '/api/health', 'GET'],
  ['info', () => api.info(), '/api/info', 'GET'],
  ['platform', () => api.platform(), '/api/platform', 'GET'],

  ['design.pickFile', () => api.design.pickFile(), '/api/design/pick-file', 'POST'],
  ['design.load', () => api.design.load('D:/d/chip.py'), '/api/design/load', 'POST', { path: 'D:/d/chip.py' }],
  ['design.current', () => api.design.current(), '/api/design/current', 'GET'],
  ['design.sample', () => api.design.sample(), '/api/design/sample', 'GET'],
  ['design.clear', () => api.design.clear(), '/api/design/clear', 'POST'],
  ['design.boolean (keepTools default false)', () => api.design.boolean('subtract', ['a', 'b']), '/api/design/boolean', 'POST',
    { op: 'subtract', ids: ['a', 'b'], keep_tools: false }],
  ['design.boolean (keepTools true)', () => api.design.boolean('union', ['a'], true), '/api/design/boolean', 'POST',
    { op: 'union', ids: ['a'], keep_tools: true }],
  ['design.setRegion', () => api.design.setRegion(null), '/api/design/region', 'POST', { region: null }],
  ['design.undo', () => api.design.undo(), '/api/design/undo', 'POST'],
  ['design.redo', () => api.design.redo(), '/api/design/redo', 'POST'],
  ['design.setMeshRules', () => api.design.setMeshRules([{ id: 1 }]), '/api/design/mesh-rules', 'POST', { rules: [{ id: 1 }] }],
  ['design.proposeMeshRule', () => api.design.proposeMeshRule(['s1']), '/api/design/mesh-rules/propose', 'POST',
    { shape_ids: ['s1'], objects: [] }],
  ['design.proposeMeshRule (port objects)', () => api.design.proposeMeshRule([], [['port', 'p1']]),
    '/api/design/mesh-rules/propose', 'POST', { shape_ids: [], objects: [['port', 'p1']] }],
  ['design.setPorts', () => api.design.setPorts([]), '/api/design/ports', 'POST', { ports: [] }],
  ['design.proposePort', () => api.design.proposePort('lumped', 'e1', 0.5, 1, 'src'), '/api/design/ports/propose', 'POST',
    { kind: 'lumped', edge: 'e1', at: 0.5, layer: 1, source: 'src' }],
  ['design.setOpenEnds', () => api.design.setOpenEnds([]), '/api/design/open-ends', 'POST', { ends: [] }],
  ['design.proposeOpenEnd', () => api.design.proposeOpenEnd('e2', 1), '/api/design/open-ends/propose', 'POST',
    { edge: 'e2', layer: 1 }],
  ['design.setJunctions', () => api.design.setJunctions(['w'], ['p']), '/api/design/junctions', 'POST',
    { wires: ['w'], points: ['p'] }],
  ['design.setJunctions (with circuits)', () => api.design.setJunctions([], [], [{ id: 'c1' }]), '/api/design/junctions', 'POST',
    { wires: [], points: [], circuits: [{ id: 'c1' }] }],
  ['design.fitCircuit', () => api.design.fitCircuit('squid', [1, 2], 90), '/api/design/junction-circuits/fit', 'POST',
    { template: 'squid', at: [1, 2], angle: 90, settings: {}, layer: null }],
  ['design.listStates', () => api.design.listStates(), '/api/design/states', 'GET'],
  ['design.saveState (note default "")', () => api.design.saveState('v1', { a: 1 }), '/api/design/states', 'POST',
    { name: 'v1', note: '', settings: { a: 1 } }],
  ['design.saveState (with note)', () => api.design.saveState('v1', {}, 'hi'), '/api/design/states', 'POST',
    { name: 'v1', note: 'hi', settings: {} }],
  // State ids are URL-encoded into the path.
  ['design.loadState', () => api.design.loadState('a b/c'), '/api/design/states/a%20b%2Fc/load', 'POST'],
  ['design.deleteState', () => api.design.deleteState('a b'), '/api/design/states/a%20b', 'DELETE'],

  ['sim.scene', () => api.sim.scene({ x: 1 }), '/api/sim/scene', 'POST', { settings: { x: 1 } }],
  ['sim.exportGds', () => api.sim.exportGds({ x: 1 }), '/api/sim/export-gds', 'POST', { settings: { x: 1 } }],
  ['sim.pickAedtSave', () => api.sim.pickAedtSave({ x: 1 }), '/api/sim/pick-aedt-save', 'POST', { settings: { x: 1 }, kind: 'aedt' }],
  ['sim.pickAedtSave (gds)', () => api.sim.pickAedtSave({ x: 1 }, 'gds'), '/api/sim/pick-aedt-save', 'POST', { settings: { x: 1 }, kind: 'gds' }],
  ['sim.saveCheck', () => api.sim.saveCheck({ x: 1 }, 'gds', 'C:/a/x.gds'), '/api/sim/save-check', 'POST', { settings: { x: 1 }, kind: 'gds', path: 'C:/a/x.gds' }],
  ['sim.startJob', () => api.sim.startJob({ x: 1 }, { hfss: true }), '/api/sim/jobs', 'POST',
    { settings: { x: 1 }, run: { hfss: true } }],
  ['sim.currentJob (since default 0)', () => api.sim.currentJob(), '/api/sim/jobs/current?since=0', 'GET'],
  ['sim.currentJob (since)', () => api.sim.currentJob(12), '/api/sim/jobs/current?since=12', 'GET'],
  ['sim.job', () => api.sim.job('j1', 5), '/api/sim/jobs/j1?since=5', 'GET'],
  ['sim.job (since default 0)', () => api.sim.job('j1'), '/api/sim/jobs/j1?since=0', 'GET'],
  ['sim.cancel', () => api.sim.cancel('j1'), '/api/sim/jobs/j1/cancel', 'POST'],
  ['sim.deleteProject (dryRun default false)', () => api.sim.deleteProject({ s: 1 }), '/api/sim/delete-project', 'POST',
    { settings: { s: 1 }, dry_run: false }],
  ['sim.deleteProject (dryRun)', () => api.sim.deleteProject({ s: 1 }, true), '/api/sim/delete-project', 'POST',
    { settings: { s: 1 }, dry_run: true }],
  ['sim.reveal', () => api.sim.reveal('D:/p'), '/api/sim/reveal', 'POST', { path: 'D:/p' }],
  ['sim.aedtPath', () => api.sim.aedtPath({ x: 1 }), '/api/sim/aedt-path', 'POST', { settings: { x: 1 } }],

  ['hpc.status', () => api.hpc.status(), '/api/hpc/status', 'GET'],
  ['hpc.sessions', () => api.hpc.sessions(), '/api/hpc/sessions', 'GET'],
  ['palace.bundle', () => api.palace.bundle({ model: {} }), '/api/palace/bundle', 'POST', { settings: { model: {} } }],
  ['palace.script', () => api.palace.script({ ntasks: '8' }), '/api/palace/script', 'POST', { slurm: { ntasks: '8' } }],
  ['palace.submitBundle', () => api.palace.submitBundle({ bundle_dir: 'D:/b' }), '/api/palace/submit-bundle', 'POST', { bundle_dir: 'D:/b' }],
  ['palace.bundleInfo', () => api.palace.bundleInfo('D:/b c'), '/api/palace/bundle-info?dir=D%3A%2Fb%20c', 'GET'],
  ['palace.localAvailable', () => api.palace.localAvailable(), '/api/palace/local/available', 'GET'],
  ['palace.localStart', () => api.palace.localStart({ model: {} }), '/api/palace/local/start', 'POST', { settings: { model: {} } }],
  ['palace.localStatus', () => api.palace.localStatus(), '/api/palace/local/status', 'GET'],
  ['palace.localCancel', () => api.palace.localCancel(), '/api/palace/local/cancel', 'POST'],
  ['palace.results', () => api.palace.results('D:/b x'), '/api/palace/results?path=D%3A%2Fb%20x', 'GET'],
  ['palace.resultsLast', () => api.palace.resultsLast(), '/api/palace/results/last', 'GET'],
  ['palace.resultsMeshInfo', () => api.palace.resultsMeshInfo('D:/b'), '/api/palace/results/mesh/info?path=D%3A%2Fb', 'GET'],
  ['palace.resultsMeshSurface', () => api.palace.resultsMeshSurface('D:/b', 'conductor_Q'),
    '/api/palace/results/mesh/surface?path=D%3A%2Fb&name=conductor_Q', 'GET'],
  ['palace.resultsMeshSection', () => api.palace.resultsMeshSection('D:/b', 'z', 0.5, ['substrate', 'vacuum']),
    '/api/palace/results/mesh/section?path=D%3A%2Fb&axis=z&pos=0.5&groups=substrate%2Cvacuum', 'GET'],
  ['palace.resultsFieldsInfo', () => api.palace.resultsFieldsInfo('D:/b'), '/api/palace/results/fields/info?path=D%3A%2Fb', 'GET'],
  ['palace.resultsFieldsSurface', () => api.palace.resultsFieldsSurface('D:/b', 1, 'E', ['conductor_Q']),
    '/api/palace/results/fields/surface?path=D%3A%2Fb&cycle=1&quantity=E&groups=conductor_Q', 'GET'],
  ['palace.resultsFieldsSection', () => api.palace.resultsFieldsSection('D:/b', 0, 'indicator', 'x', -2),
    '/api/palace/results/fields/section?path=D%3A%2Fb&cycle=0&quantity=indicator&axis=x&pos=-2', 'GET'],
  ['mesh.start', () => api.mesh.start({ model: {} }), '/api/mesh', 'POST', { settings: { model: {} } }],
  ['mesh.status', () => api.mesh.status(), '/api/mesh/status', 'GET'],
  ['mesh.cancel', () => api.mesh.cancel(), '/api/mesh/cancel', 'POST'],
  ['mesh.open', () => api.mesh.open({ model: {} }), '/api/mesh/open', 'POST', { settings: { model: {} } }],
  ['mesh.info', () => api.mesh.info(), '/api/mesh/info', 'GET'],
  ['mesh.surface', () => api.mesh.surface('conductor_Q1@a b'), '/api/mesh/surface?name=conductor_Q1%40a%20b', 'GET'],
  ['mesh.section', () => api.mesh.section('z', -50, ['substrate', 'vacuum']), '/api/mesh/section?axis=z&pos=-50&groups=substrate%2Cvacuum', 'GET'],
  ['hpc.config', () => api.hpc.config(), '/api/hpc/config', 'GET'],
  ['hpc.aedtSetups', () => api.hpc.aedtSetups('D:\\a b.aedt'), '/api/hpc/aedt-setups?path=D%3A%5Ca%20b.aedt', 'GET'],
  ['hpc.pickAedt (no dir -> null)', () => api.hpc.pickAedt(), '/api/hpc/pick-aedt', 'POST', { initial_dir: null }],
  ['hpc.pickAedt (empty dir -> null)', () => api.hpc.pickAedt(''), '/api/hpc/pick-aedt', 'POST', { initial_dir: null }],
  ['hpc.pickAedt (dir)', () => api.hpc.pickAedt('D:/x'), '/api/hpc/pick-aedt', 'POST', { initial_dir: 'D:/x' }],
  ['hpc.userInfo', () => api.hpc.userInfo(), '/api/hpc/user-info', 'GET'],
  ['hpc.accountUsage', () => api.hpc.accountUsage(['grp_a', 'grp b']), '/api/hpc/account-usage?accounts=grp_a%2Cgrp%20b', 'GET'],
  ['hpc.nodes', () => api.hpc.nodes(['gpu', 'main']), '/api/hpc/nodes?partitions=gpu%2Cmain', 'GET'],
  ['hpc.queue', () => api.hpc.queue('gpu 2', 8), '/api/hpc/queue?partition=gpu%202&cpus=8', 'GET'],
  ['hpc.ls', () => api.hpc.ls('/scratch/a b'), '/api/hpc/ls?path=%2Fscratch%2Fa%20b', 'GET'],
  // No path = the backend's default (home) folder.
  ['hpc.ls (no path)', () => api.hpc.ls(), '/api/hpc/ls?path=', 'GET'],
  ['hpc.mkdir', () => api.hpc.mkdir('/s', 'new'), '/api/hpc/mkdir', 'POST', { parent: '/s', name: 'new' }],
  ['hpc.connect', () => api.hpc.connect({ host: 'h', user: 'u', password: 'p' }), '/api/hpc/connect', 'POST',
    { host: 'h', user: 'u', password: 'p' }],
  ['hpc.disconnect', () => api.hpc.disconnect(), '/api/hpc/disconnect', 'POST'],
  ['hpc.closeShell', () => api.hpc.closeShell('h', 't 1'), '/api/hpc/shells/t%201', 'DELETE'],
  ['hpc.script', () => api.hpc.script('chip.aedt', { cpus: 8 }), '/api/hpc/script', 'POST',
    { aedt_name: 'chip.aedt', slurm: { cpus: 8 } }],
  ['hpc.jobs', () => api.hpc.jobs(), '/api/hpc/jobs', 'GET'],
  // refresh=true asks the backend to poll squeue/sacct now instead of its cache.
  ['hpc.jobs (refresh)', () => api.hpc.jobs(true), '/api/hpc/jobs?refresh=true', 'GET'],
  ['hpc.submit', () => api.hpc.submit({ aedt: 'x' }), '/api/hpc/jobs', 'POST', { aedt: 'x' }],
  ['hpc.cancel', () => api.hpc.cancel('7'), '/api/hpc/jobs/7/cancel', 'POST'],
  ['hpc.fetch (next to the project)', () => api.hpc.fetch('7'), '/api/hpc/jobs/7/fetch', 'POST', { dest_dir: null }],
  ['hpc.fetch (folder)', () => api.hpc.fetch('7', 'E:/out'), '/api/hpc/jobs/7/fetch', 'POST', { dest_dir: 'E:/out' }],
  ['hpc.rerun', () => api.hpc.rerun('7', { time: '08:00:00' }), '/api/hpc/jobs/7/rerun', 'POST', { slurm: { time: '08:00:00' } }],
  ['hpc.rerun (no overrides)', () => api.hpc.rerun('7'), '/api/hpc/jobs/7/rerun', 'POST', { slurm: null }],
  ['hpc.memory', () => api.hpc.memory('7'), '/api/hpc/jobs/7/memory', 'GET'],
  ['hpc.resweep', () => api.hpc.resweep('7', 'D', 'Setup1', { name: 'S2' }, { time: '01:00:00' }), '/api/hpc/jobs/7/resweep', 'POST',
    { design: 'D', setup: 'Setup1', sweep: { name: 'S2' }, slurm: { time: '01:00:00' } }],
  ['hpc.resweep (no slurm overrides)', () => api.hpc.resweep('7', 'D', 'Setup1', { name: 'S2' }), '/api/hpc/jobs/7/resweep', 'POST',
    { design: 'D', setup: 'Setup1', sweep: { name: 'S2' }, slurm: null }],
  ['hpc.cancelFetch', () => api.hpc.cancelFetch('7'), '/api/hpc/jobs/7/fetch/cancel', 'POST'],
  ['hpc.fetchInfo', () => api.hpc.fetchInfo('7'), '/api/hpc/jobs/7/fetch-info', 'GET'],
  ['hpc.fetchInfo (folder)', () => api.hpc.fetchInfo('7', 'E:/out dir'), '/api/hpc/jobs/7/fetch-info?dest_dir=E%3A%2Fout%20dir', 'GET'],
  ['hpc.pickFolder (dir)', () => api.hpc.pickFolder('D:/x'), '/api/hpc/pick-folder', 'POST', { initial_dir: 'D:/x' }],
  ['hpc.pickFolder (none -> null)', () => api.hpc.pickFolder(), '/api/hpc/pick-folder', 'POST', { initial_dir: null }],
  ['hpc.log', () => api.hpc.log('7'), '/api/hpc/jobs/7/log', 'GET'],
  ['hpc.forget', () => api.hpc.forget('7'), '/api/hpc/jobs/7', 'DELETE'],
  ['hpc.run', () => api.hpc.run({ command: 'squeue -u me' }), '/api/hpc/run', 'POST', { command: 'squeue -u me' }],
  ['hpc.put', () => api.hpc.put({ local: 'D:/a', remote: '/p/a' }), '/api/hpc/files/put', 'POST', { local: 'D:/a', remote: '/p/a' }],
  ['hpc.get', () => api.hpc.get({ remote: '/p/r', local: 'D:/r' }), '/api/hpc/files/get', 'POST', { remote: '/p/r', local: 'D:/r' }],

  ['reports.list', () => api.reports.list(), '/api/reports', 'GET'],
  ['reports.pickFiles', () => api.reports.pickFiles('D:/r'), '/api/reports/pick-files', 'POST', { initial_dir: 'D:/r' }],
  ['reports.pickFolder', () => api.reports.pickFolder(), '/api/reports/pick-folder', 'POST', { initial_dir: null }],
  ['reports.inspect', () => api.reports.inspect(['D:/a']), '/api/reports/inspect', 'POST', { paths: ['D:/a'] }],
  ['reports.create', () => api.reports.create({ kind: 'bug', name: 'A' }), '/api/reports', 'POST', { kind: 'bug', name: 'A' }],
  ['reports.sync', () => api.reports.sync(), '/api/reports/sync', 'POST'],
  ['reports.preview', () => api.reports.preview('r 1'), '/api/reports/r%201/preview', 'GET'],
  ['reports.send', () => api.reports.send('r 1', 'f0'), '/api/reports/r%201/send', 'POST', { fingerprint: 'f0' }],
  ['reports.remove', () => api.reports.remove('r 1'), '/api/reports/r%201', 'DELETE'],
  ['results.pickFile', () => api.results.pickFile('D:/r'), '/api/results/pick-file', 'POST', { initial_dir: 'D:/r' }],
  ['results.startExport', () => api.results.startExport('D:/r/p.aedt'), '/api/results/export', 'POST', { aedt_path: 'D:/r/p.aedt' }],
  ['results.startExport (designs)', () => api.results.startExport('D:/r/p.aedt', { designs: ['HFSS'] }), '/api/results/export', 'POST', { aedt_path: 'D:/r/p.aedt', designs: ['HFSS'] }],
  ['results.closeAedt', () => api.results.closeAedt('D:/r/p.aedt'), '/api/results/close-aedt', 'POST', { aedt_path: 'D:/r/p.aedt' }],
  ['results.currentExport', () => api.results.currentExport(3), '/api/results/jobs/current?since=3', 'GET'],
  ['results.index', () => api.results.index('D:/r/p.aedt'), '/api/results/index?aedt_path=D%3A%2Fr%2Fp.aedt', 'GET'],
  ['results.setup', () => api.results.setup('D:/r/p.aedt', 'HFSS Design', 'Setup1'), '/api/results/setup?aedt_path=D%3A%2Fr%2Fp.aedt&design=HFSS+Design&setup=Setup1', 'GET'],
  ['results.mesh', () => api.results.mesh('D:/r/p.aedt', 'D', 'S', 'chip'), '/api/results/mesh?aedt_path=D%3A%2Fr%2Fp.aedt&design=D&setup=S&object=chip', 'GET'],

  ['layout.tools', () => api.layout.tools(), '/api/layout/tools', 'GET'],
  ['layout.tools (refresh)', () => api.layout.tools(true), '/api/layout/tools?refresh=true', 'GET'],
  ['layout.library', () => api.layout.library('metal'), '/api/layout/library/metal', 'GET'],
  ['layout.thumbnail', () => api.layout.thumbnail('metal', 'Transmon Cross', 'k1'), '/api/layout/thumbnail/metal/Transmon%20Cross?key=k1', 'GET'],
  ['layout.thumbnail (no key)', () => api.layout.thumbnail('gdswell', 'pad'), '/api/layout/thumbnail/gdswell/pad', 'GET'],
  ['layout.build', () => api.layout.build({ tool: 'gdswell' }), '/api/layout/build', 'POST', { doc: { tool: 'gdswell' } }],
  ['layout.save (default folder)', () => api.layout.save({ name: 'd' }), '/api/layout/save', 'POST', { doc: { name: 'd' }, directory: null }],
  ['layout.save (folder)', () => api.layout.save({ name: 'd' }, 'D:/q'), '/api/layout/save', 'POST', { doc: { name: 'd' }, directory: 'D:/q' }],
  ['layout.importScript', () => api.layout.importScript('C:/q/a.py'), '/api/layout/import-script', 'POST', { path: 'C:/q/a.py' }],
  ['layout.pickSave', () => api.layout.pickSave('D:/q', 'd'), '/api/layout/pick-save', 'POST', { initial_dir: 'D:/q', name: 'd' }],
  ['layout.pickSave (nothing yet)', () => api.layout.pickSave(), '/api/layout/pick-save', 'POST', { initial_dir: null, name: null }],
  ['layout.rulerParams', () => api.layout.rulerParams({ tool: 'metal' }, 'Q1', [[0, 0], [1, 0]]), '/api/layout/ruler_params', 'POST', { doc: { tool: 'metal' }, instance: 'Q1', points: [[0, 0], [1, 0]], pose: null }],
  ['layout.splitBody', () => api.layout.splitBody({ tool: 'metal' }, [[0, 0], [1, 0]], 'chip1'), '/api/layout/split_body', 'POST', { doc: { tool: 'metal' }, points: [[0, 0], [1, 0]], chip: 'chip1' }],
  ['layout.sensitivity', () => api.layout.sensitivity({ tool: 'metal' }, 'Q1'), '/api/layout/sensitivity', 'POST', { doc: { tool: 'metal' }, instance: 'Q1', pose: null }],
  ['layout.sensitivity (pose)', () => api.layout.sensitivity({ tool: 'metal' }, 'Q1', { x: 1, y: 2, rotation: 90, mirror: false }), '/api/layout/sensitivity', 'POST', { doc: { tool: 'metal' }, instance: 'Q1', pose: { x: 1, y: 2, rotation: 90, mirror: false } }],
  ['layout.documents', () => api.layout.documents(), '/api/layout/documents', 'GET'],
  ['layout.templates', () => api.layout.templates(), '/api/layout/templates', 'GET'],
  ['layout.saveTemplate (overwrite default false)', () => api.layout.saveTemplate({ name: 'q' }, 't'), '/api/layout/templates/save', 'POST',
    { doc: { name: 'q' }, name: 't', overwrite: false }],
  ['layout.saveTemplate (overwrite)', () => api.layout.saveTemplate({ name: 'q' }, 't', true), '/api/layout/templates/save', 'POST',
    { doc: { name: 'q' }, name: 't', overwrite: true }],
  ['layout.openTemplate', () => api.layout.openTemplate('t'), '/api/layout/templates/open', 'POST', { name: 't' }],
  ['layout.deleteTemplate', () => api.layout.deleteTemplate('t'), '/api/layout/templates/delete', 'POST', { name: 't' }],
  ['layout.openDocument', () => api.layout.openDocument('D:/q/d.design.json'), '/api/layout/documents/open', 'POST', { path: 'D:/q/d.design.json' }],

  ['sketch.evaluate', () => api.sketch.evaluate({ name: 'A' }), '/api/sketch/evaluate', 'POST', { definition: { name: 'A' }, params: null }],
  ['sketch.evaluate (params)', () => api.sketch.evaluate({ name: 'A' }, { w: 5 }), '/api/sketch/evaluate', 'POST', { definition: { name: 'A' }, params: { w: 5 } }],
  ['sketch.codegen', () => api.sketch.codegen({ name: 'A' }), '/api/sketch/codegen', 'POST', { definition: { name: 'A' } }],
  ['sketch.save', () => api.sketch.save({ name: 'A' }), '/api/sketch/save', 'POST', { definition: { name: 'A' }, previous_name: null }],
  ['sketch.save (rename)', () => api.sketch.save({ name: 'B' }, 'A'), '/api/sketch/save', 'POST', { definition: { name: 'B' }, previous_name: 'A' }],
  ['sketch.list', () => api.sketch.list(), '/api/sketch/list', 'GET'],
  ['sketch.fromLibrary', () => api.sketch.fromLibrary('gdswell', 'launcher', { width: 12 }), '/api/sketch/from-library', 'POST',
    { tool: 'gdswell', component: 'launcher', params: { width: 12 } }],
  ['sketch.get', () => api.sketch.get('My Pad'), '/api/sketch/My%20Pad', 'GET'],
  ['sketch.remove', () => api.sketch.remove('A'), '/api/sketch/A', 'DELETE'],
  ['layout.deleteDocument', () => api.layout.deleteDocument('old', 'C:/q'), '/api/layout/documents/delete', 'POST', { name: 'old', directory: 'C:/q' }],
  ['sim.crossSection', () => api.sim.crossSection({ model: {} }), '/api/sim/cross-section', 'POST', { settings: { model: {} } }],
  ['sketch.code', () => api.sketch.code('My Pad', 'metal'), '/api/sketch/My%20Pad/code?target=metal', 'GET'],
  ['sketch.writeCode', () => api.sketch.writeCode('A', 'gdswell', 'x = 1'), '/api/sketch/A/code', 'PUT', { target: 'gdswell', source: 'x = 1' }],

  // The circuit object is sent as the body itself, not wrapped.
  ['lom.analyze', () => api.lom.analyze({ nets: ['a'] }), '/api/lom/analyze', 'POST', { nets: ['a'] }],
  ['gdsImport.analyze', () => api.gdsImport.analyze('D:/g/a.gds', { '1/0': 'metal' }), '/api/gds-import/analyze', 'POST', { path: 'D:/g/a.gds', layers: { '1/0': 'metal' }, top: null }],
  ['gdsImport.convert', () => api.gdsImport.convert({ path: 'D:/g/a.gds', tool: 'metal' }), '/api/gds-import/convert', 'POST', { path: 'D:/g/a.gds', tool: 'metal' }],
  ['gdsImport.job', () => api.gdsImport.job('j1'), '/api/gds-import/jobs/j1', 'GET', undefined],
  ['gdsImport.cancel', () => api.gdsImport.cancel('j1'), '/api/gds-import/jobs/j1/cancel', 'POST', undefined],
  ['gdsfab.pickOpen', () => api.gdsfab.pickOpen('D:/g'), '/api/gdsfab/pick-open', 'POST', { initial_dir: 'D:/g' }],
  ['gdsfab.pickSave', () => api.gdsfab.pickSave(null, 'a.gds'), '/api/gdsfab/pick-save', 'POST', { initial_dir: null, name: 'a.gds' }],
  ['gdsfab.create', () => api.gdsfab.create('TOP'), '/api/gdsfab/new', 'POST', { name: 'TOP', dbu: 0.001 }],
  ['gdsfab.open', () => api.gdsfab.open('D:/g/a.gds'), '/api/gdsfab/open', 'POST', { path: 'D:/g/a.gds' }],
  ['gdsfab.view', () => api.gdsfab.view('d1', 'A B'), '/api/gdsfab/d1/view?cell=A%20B', 'GET'],
  ['gdsfab.close', () => api.gdsfab.close('d1'), '/api/gdsfab/d1', 'DELETE'],
  ['gdsfab.save (in place)', () => api.gdsfab.save('d1'), '/api/gdsfab/d1/save', 'POST', { path: null }],
  ['gdsfab.save (as)', () => api.gdsfab.save('d1', 'D:/g/b.gds'), '/api/gdsfab/d1/save', 'POST', { path: 'D:/g/b.gds' }],
  ['gdsfab.undo', () => api.gdsfab.undo('d1'), '/api/gdsfab/d1/undo', 'POST'],
  ['gdsfab.redo', () => api.gdsfab.redo('d1'), '/api/gdsfab/d1/redo', 'POST'],
  ['gdsfab.op', () => api.gdsfab.op('d1', 'cell_add', { name: 'X' }), '/api/gdsfab/d1/op', 'POST', { op: 'cell_add', args: { name: 'X' } }],
  ['drc.rules', () => api.drc.rules(), '/api/drc/rules', 'GET'],
  ['foundries', () => api.foundries(), '/api/foundries', 'GET'],
  ['drc.rulesets', () => api.drc.rulesets(), '/api/drc/rulesets', 'GET'],
  ['drc.status', () => api.drc.status(), '/api/drc/status', 'GET'],
  ['drc.serviceStart', () => api.drc.serviceStart(), '/api/drc/service/start', 'POST'],
  ['drc.serviceStop', () => api.drc.serviceStop(), '/api/drc/service/stop', 'POST'],
  ['drc.serviceUnlock', () => api.drc.serviceUnlock(), '/api/drc/service/unlock', 'POST'],
  ['drc.serviceRules', () => api.drc.serviceRules('start-over'), '/api/drc/service/rules/start-over', 'POST'],
  ['drc.checkDoc', () => api.drc.checkDoc('d1', 'TOP'), '/api/drc/check/doc', 'POST', { doc_id: 'd1', cell: 'TOP' }],
  ['drc.checkDesign', () => api.drc.checkDesign({ shapes: [] }), '/api/drc/check/design', 'POST', { design: { shapes: [] } }],
  ['drc.save', () => api.drc.save({ name: 'C1' }), '/api/drc/save', 'POST', { name: 'C1' }],
  ['drc.record', () => api.drc.record({ directory: 'D:/c', name: 'C1' }), '/api/drc/record', 'POST', { directory: 'D:/c', name: 'C1' }],
  ['drc.history', () => api.drc.history('D:/c d', 'C1'), '/api/drc/history?directory=D%3A%2Fc+d&name=C1', 'GET'],
  ['drc.fixList', () => api.drc.fixList('D:/c', 'C1', 'acme'), '/api/drc/fixlist?directory=D%3A%2Fc&name=C1&ruleset=acme', 'GET'],
  ['drc.restartFixList', () => api.drc.restartFixList({ name: 'C1' }), '/api/drc/fixlist/restart', 'POST', { name: 'C1' }],
  ['drc.waive', () => api.drc.waive({ rule: 'MET.W.1', reason: 'ok' }), '/api/drc/fixlist/waive', 'POST', { rule: 'MET.W.1', reason: 'ok' }],
  ['drc.unwaive', () => api.drc.unwaive({ waiver: 'w1' }), '/api/drc/fixlist/unwaive', 'POST', { waiver: 'w1' }],

  ['qcap.status', () => api.qcap.status(), '/api/qcap/status', 'GET'],
  ['qcap.download', () => api.qcap.download('models'), '/api/qcap/download', 'POST', { what: 'models', force: false }],
  ['qcap.cancelDownload', () => api.qcap.cancelDownload('dataset'), '/api/qcap/download/cancel', 'POST', { what: 'dataset' }],
  ['qcap.estimate', () => api.qcap.estimate({ design: { shapes: [] }, instances: ['Q1'], method: 'qcap', margin_um: 200 }), '/api/qcap/estimate', 'POST', { design: { shapes: [] }, instances: ['Q1'], method: 'qcap', margin_um: 200 }],
  ['qcap.estimate (gds)', () => api.qcap.estimate({ gds: { doc_id: 'd1', cell: 'TOP', roles: {} }, instances: ['body_1'], method: 'qcap', margin_um: 200 }), '/api/qcap/estimate', 'POST', { gds: { doc_id: 'd1', cell: 'TOP', roles: {} }, instances: ['body_1'], method: 'qcap', margin_um: 200 }],
  ['qcap.families', () => api.qcap.families(), '/api/qcap/dataset/families', 'GET'],
  ['qcap.designs', () => api.qcap.designs({ family: 'cross', q: '', limit: 50 }), '/api/qcap/dataset/designs?family=cross&limit=50', 'GET'],
  ['qcap.design', () => api.qcap.design('a b'), '/api/qcap/dataset/design?design_id=a%20b', 'GET'],
  ['qcap.compare', () => api.qcap.compare({ design_id: 'd1', methods: ['qcap'] }), '/api/qcap/dataset/compare', 'POST', { design_id: 'd1', methods: ['qcap'] }],
  ['squadds.status', () => api.squadds.status(), '/api/squadds/status', 'GET'],
  ['squadds.download', () => api.squadds.download(), '/api/squadds/download', 'POST', { force: false }],
  ['squadds.cancelDownload', () => api.squadds.cancelDownload(), '/api/squadds/download/cancel', 'POST'],
  ['squadds.warm', () => api.squadds.warm(), '/api/squadds/warm', 'POST'],
  ['squadds.query', () => api.squadds.query({ system: 'qubit', targets: { qubit_frequency_GHz: 4 } }), '/api/squadds/query', 'POST',
    { system: 'qubit', targets: { qubit_frequency_GHz: 4 } }],
  ['squadds.toDesign', () => api.squadds.toDesign({ tool: 'metal' }, { qubit: {} }, { mode: 'apply', target: 'Q1' }), '/api/squadds/to-design', 'POST',
    { doc: { tool: 'metal' }, design: { qubit: {} }, mode: 'apply', target: 'Q1' }],
  ['gdsfab.describe', () => api.gdsfab.describe('d1'), '/api/gdsfab/d1', 'GET'],
  ['gdsfab.junctionTemplates', () => api.gdsfab.junctionTemplates(), '/api/gdsfab/junction-templates', 'GET'],
  ['schematic.skrf.catalog', () => api.schematic.skrf.catalog(), '/api/schematic/skrf/catalog', 'GET'],
  ['schematic.skrf.solve', () => api.schematic.skrf.solve({ name: 'q' }), '/api/schematic/skrf/solve', 'POST', { doc: { name: 'q' } }],
  ['schematic.skrf.solve (run)', () => api.schematic.skrf.solve({ name: 'q' }, 'skrf-1'), '/api/schematic/skrf/solve', 'POST',
    { doc: { name: 'q' }, run: 'skrf-1' }],
  ['schematic.skrf.qubit', () => api.schematic.skrf.qubit({ name: 'q' }, 'J1'), '/api/schematic/skrf/qubit', 'POST',
    { doc: { name: 'q' }, component: 'J1', f_stop_ghz: null }],
  ['schematic.skrf.qubit (f_stop, run)', () => api.schematic.skrf.qubit({ name: 'q' }, 'J1', 12, 'skrf-2'), '/api/schematic/skrf/qubit', 'POST',
    { doc: { name: 'q' }, component: 'J1', f_stop_ghz: 12, run: 'skrf-2' }],
  ['schematic.skrf.hb', () => api.schematic.skrf.hb({ name: 'q' }, { component: 'J1', analysis: 'drive' }), '/api/schematic/skrf/hb', 'POST',
    { doc: { name: 'q' }, component: 'J1', analysis: 'drive' }],
  [
    'schematic.skrf.modes',
    () => api.schematic.skrf.modes({ name: 'q' }, 'J1'),
    '/api/schematic/skrf/modes',
    'POST',
    { doc: { name: 'q' }, component: 'J1', f_start_ghz: null, f_stop_ghz: null },
  ],
  [
    'schematic.skrf.modes (range)',
    () => api.schematic.skrf.modes({ name: 'q' }, 'J1', 4, 6),
    '/api/schematic/skrf/modes',
    'POST',
    { doc: { name: 'q' }, component: 'J1', f_start_ghz: 4, f_stop_ghz: 6 },
  ],
  ['schematic.skrf.pickTouchstone', () => api.schematic.skrf.pickTouchstone(), '/api/schematic/skrf/pick-touchstone', 'POST', { initial_dir: null }],
  ['schematic.skrf.touchstone', () => api.schematic.skrf.touchstone('D:/x.s2p'), '/api/schematic/skrf/touchstone', 'POST', { path: 'D:/x.s2p' }],
  ['schematic.skrf.stop', () => api.schematic.skrf.stop(), '/api/schematic/skrf/stop', 'POST', { run: null }],
  ['schematic.skrf.stop (run)', () => api.schematic.skrf.stop('skrf-1'), '/api/schematic/skrf/stop', 'POST', { run: 'skrf-1' }],
  ['schematic.skrf.stop (runs)', () => api.schematic.skrf.stop(['a', 'b']), '/api/schematic/skrf/stop', 'POST', { runs: ['a', 'b'] }],
  ['schematic.skrf.fit', () => api.schematic.skrf.fit({ f_ghz: [1], s_re: [0], s_im: [0] }), '/api/schematic/skrf/fit', 'POST',
    { f_ghz: [1], s_re: [0], s_im: [0] }],
  ['schematic.skrf.save', () => api.schematic.skrf.save({ name: 'q' }), '/api/schematic/skrf/save', 'POST', { doc: { name: 'q' }, directory: null }],
  ['schematic.skrf.documents', () => api.schematic.skrf.documents(), '/api/schematic/skrf/documents', 'GET'],
  ['schematic.skrf.documents (folder)', () => api.schematic.skrf.documents('D:/s s'), '/api/schematic/skrf/documents?directory=D%3A%2Fs%20s', 'GET'],
  [
    'schematic.skrf.openDocument',
    () => api.schematic.skrf.openDocument('D:/s/q.skrf.schematic.json'),
    '/api/schematic/skrf/documents/open',
    'POST',
    { path: 'D:/s/q.skrf.schematic.json' },
  ],
  ['schematic.jc.catalog', () => api.schematic.jc.catalog(), '/api/schematic/jc/catalog', 'GET'],
  ['schematic.jc.status', () => api.schematic.jc.status(), '/api/schematic/jc/status', 'GET'],
  ['schematic.jc.solve', () => api.schematic.jc.solve({ name: 'q' }), '/api/schematic/jc/solve', 'POST', { doc: { name: 'q' } }],
  ['schematic.jc.solve (run)', () => api.schematic.jc.solve({ name: 'q' }, 'jc-1'), '/api/schematic/jc/solve', 'POST',
    { doc: { name: 'q' }, run: 'jc-1' }],
  ['schematic.jc.stop', () => api.schematic.jc.stop(), '/api/schematic/jc/stop', 'POST', { run: null }],
  [
    'schematic.jc.pumpSweep',
    () => api.schematic.jc.pumpSweep({ name: 'q' }, { startDbm: -130, stopDbm: -110, points: 9 }),
    '/api/schematic/jc/pump-sweep',
    'POST',
    { doc: { name: 'q' }, start_dbm: -130, stop_dbm: -110, points: 9, signal_ghz: null, tone: 1 },
  ],
  [
    'schematic.jc.pumpSweep (signal, tone 2)',
    () => api.schematic.jc.pumpSweep({ name: 'q' }, { startDbm: -130, stopDbm: -110, points: 9, signalGhz: 4.75, tone: 2 }),
    '/api/schematic/jc/pump-sweep',
    'POST',
    { doc: { name: 'q' }, start_dbm: -130, stop_dbm: -110, points: 9, signal_ghz: 4.75, tone: 2 },
  ],
  ['schematic.jc.save', () => api.schematic.jc.save({ name: 'q' }), '/api/schematic/jc/save', 'POST', { doc: { name: 'q' }, directory: null }],
  ['schematic.jc.documents', () => api.schematic.jc.documents(), '/api/schematic/jc/documents', 'GET'],
  ['schematic.jc.documents (folder)', () => api.schematic.jc.documents('D:/s s'), '/api/schematic/jc/documents?directory=D%3A%2Fs%20s', 'GET'],
  [
    'schematic.jc.openDocument',
    () => api.schematic.jc.openDocument('D:/s/q.jc.schematic.json'),
    '/api/schematic/jc/documents/open',
    'POST',
    { path: 'D:/s/q.jc.schematic.json' },
  ],
  ['schematic.scq.catalog', () => api.schematic.scq.catalog(), '/api/schematic/scq/catalog', 'GET'],
  ['schematic.scq.about', () => api.schematic.scq.about(), '/api/schematic/scq/about', 'GET'],
  [
    'schematic.scq.convert',
    () => api.schematic.scq.convert('frequency', 5, 'GHz'),
    '/api/schematic/scq/convert',
    'POST',
    { kind: 'frequency', value: 5, unit: 'GHz' },
  ],
  ['schematic.scq.describe', () => api.schematic.scq.describe({ name: 'q' }), '/api/schematic/scq/describe', 'POST', { doc: { name: 'q' }, target: null, options: {} }],
  [
    'schematic.scq.spectrum',
    () => api.schematic.scq.spectrum({ name: 'q' }, 'Q1', { evals: 6 }),
    '/api/schematic/scq/spectrum',
    'POST',
    { doc: { name: 'q' }, target: 'Q1', options: { evals: 6 } },
  ],
  [
    'schematic.scq.matrix',
    () => api.schematic.scq.matrix({ name: 'q' }, 'Q1', { operator: 'n_operator' }),
    '/api/schematic/scq/matrix',
    'POST',
    { doc: { name: 'q' }, target: 'Q1', options: { operator: 'n_operator' } },
  ],
  [
    'schematic.scq.wavefunction',
    () => api.schematic.scq.wavefunction({ name: 'q' }, 'Q1', { which: [0, 1] }),
    '/api/schematic/scq/wavefunction',
    'POST',
    { doc: { name: 'q' }, target: 'Q1', options: { which: [0, 1] } },
  ],
  ['schematic.scq.potential', () => api.schematic.scq.potential({ name: 'q' }, 'Q1'), '/api/schematic/scq/potential', 'POST', { doc: { name: 'q' }, target: 'Q1', options: {} }],
  [
    'schematic.scq.sweep',
    () => api.schematic.scq.sweep({ name: 'q' }, null, { kind: 'spectrum', params: [{ id: 'Q1.EJ', start: 5, stop: 25, points: 9 }] }),
    '/api/schematic/scq/sweep',
    'POST',
    { doc: { name: 'q' }, target: null, options: { kind: 'spectrum', params: [{ id: 'Q1.EJ', start: 5, stop: 25, points: 9 }] } },
  ],
  [
    'schematic.scq.coherence',
    () => api.schematic.scq.coherence({ name: 'q' }, 'Q1', { list: true }),
    '/api/schematic/scq/coherence',
    'POST',
    { doc: { name: 'q' }, target: 'Q1', options: { list: true } },
  ],
  ['schematic.scq.hamiltonian', () => api.schematic.scq.hamiltonian({ name: 'q' }, 'Q1'), '/api/schematic/scq/hamiltonian', 'POST', { doc: { name: 'q' }, target: 'Q1', options: {} }],
  ['schematic.scq.hamiltonian (withRun)', () => withRun('scq-1', () => api.schematic.scq.hamiltonian({ name: 'q' }, 'Q1')), '/api/schematic/scq/hamiltonian',
    'POST', { doc: { name: 'q' }, target: 'Q1', options: {}, run: 'scq-1' }],
  ['schematic.scq.stop', () => api.schematic.scq.stop(), '/api/schematic/scq/stop', 'POST', { run: null }],
  ['schematic.scq.save', () => api.schematic.scq.save({ name: 'q' }), '/api/schematic/scq/save', 'POST', { doc: { name: 'q' }, directory: null }],
  ['schematic.scq.documents', () => api.schematic.scq.documents(), '/api/schematic/scq/documents', 'GET'],
  ['schematic.scq.documents (folder)', () => api.schematic.scq.documents('D:/s s'), '/api/schematic/scq/documents?directory=D%3A%2Fs%20s', 'GET'],
  [
    'schematic.scq.openDocument',
    () => api.schematic.scq.openDocument('D:/s/q.scq.schematic.json'),
    '/api/schematic/scq/documents/open',
    'POST',
    { path: 'D:/s/q.scq.schematic.json' },
  ],
  ['modules.meanderChen', () => api.modules.meanderChen({ n: 2 }), '/api/modules/meander-chen', 'POST', { opts: { n: 2 } }],
  ['meanderDesign.palace', () => api.meanderDesign.palace(), '/api/meander-design/palace', 'GET'],
  ['meanderDesign.routes', () => api.meanderDesign.routes(), '/api/meander-design/routes', 'POST'],
  ['meanderDesign.routes (gds)', () => api.meanderDesign.routes({ doc_id: 'd1', cell: 'TOP' }), '/api/meander-design/routes', 'POST', { gds: { doc_id: 'd1', cell: 'TOP' } }],
  ['meanderDesign.preview', () => api.meanderDesign.preview('res1'), '/api/meander-design/preview', 'POST', { opts: { route: 'res1' } }],
  ['meanderDesign.preview (gds)', () => api.meanderDesign.preview('strip_1', { doc_id: 'd1', cell: 'TOP' }), '/api/meander-design/preview', 'POST', { opts: { route: 'strip_1' }, gds: { doc_id: 'd1', cell: 'TOP' } }],
  ['meanderDesign.estimate (gds)', () => api.meanderDesign.estimate({}, { route: 'strip_1' }, { doc_id: 'd1', cell: 'TOP' }), '/api/meander-design/estimate', 'POST', { settings: {}, opts: { route: 'strip_1' }, gds: { doc_id: 'd1', cell: 'TOP' } }],
  ['gdsSource.layers', () => api.gdsSource.layers({ doc_id: 'd1', cell: 'TOP', roles: {} }), '/api/gds-source/layers', 'POST', { doc_id: 'd1', cell: 'TOP', roles: {} }],
  ['gdsSource.bodies', () => api.gdsSource.bodies({ doc_id: 'd1', cell: 'TOP', roles: { '1/1': 'cut' } }), '/api/gds-source/bodies', 'POST', { doc_id: 'd1', cell: 'TOP', roles: { '1/1': 'cut' } }],
  ['meanderDesign.estimate', () => api.meanderDesign.estimate({ a: 1 }, { route: 'res1' }), '/api/meander-design/estimate', 'POST', { settings: { a: 1 }, opts: { route: 'res1' } }],
  ['meanderDesign.status', () => api.meanderDesign.status(), '/api/meander-design/status', 'GET'],
  ['meanderDesign.cancel', () => api.meanderDesign.cancel(), '/api/meander-design/cancel', 'POST'],
  ['modules.surfaceLoss', () => api.modules.surfaceLoss({ w: 10 }), '/api/modules/surface-loss/analytic', 'POST', { opts: { w: 10 } }],
  ['modules.palaceAvailable', () => api.modules.palaceAvailable(), '/api/modules/surface-loss/palace/available', 'GET'],
  ['modules.palaceStart', () => api.modules.palaceStart({ w: 10 }), '/api/modules/surface-loss/palace', 'POST', { opts: { w: 10 } }],
  ['modules.palaceStatus', () => api.modules.palaceStatus(), '/api/modules/surface-loss/palace/status', 'GET'],
  ['modules.palaceCancel', () => api.modules.palaceCancel(), '/api/modules/surface-loss/palace/cancel', 'POST'],
  ['modules.pickTouchstone', () => api.modules.pickTouchstone('D:/t'), '/api/modules/admittance/pick', 'POST', { initial_dir: 'D:/t' }],
  ['modules.touchstone', () => api.modules.touchstone('D:/x.s1p'), '/api/modules/admittance/info', 'POST', { path: 'D:/x.s1p' }],
  ['modules.analyzeAdmittance', () => api.modules.analyzeAdmittance({ path: 'D:/x.s1p' }), '/api/modules/admittance/analyze', 'POST',
    { path: 'D:/x.s1p' }],
  ['layout.groundCorners', () => api.layout.groundCorners({ tool: 'metal' }, 'chip1', 0.005), '/api/layout/ground_corners', 'POST', { doc: { tool: 'metal' }, chip: 'chip1', radius: 0.005, within: null }],
  ['layout.stackParts', () => api.layout.stackParts(), '/api/layout/stack-parts', 'GET'],
  ['modules.sourcesDefault', () => api.modules.sourcesDefault(), '/api/modules/sources/default', 'GET'],
  ['modules.pickSourceFolder', () => api.modules.pickSourceFolder('D:/s'), '/api/modules/sources/pick-folder', 'POST', { initial_dir: 'D:/s' }],
  ['modules.sources', () => api.modules.sources('D:/s', 'epr'), '/api/modules/sources', 'POST', { folder: 'D:/s', kind: 'epr' }],
  ['modules.lomLoad', () => api.modules.lomLoad('D:/s/a.json'), '/api/modules/lom/load', 'POST', { path: 'D:/s/a.json' }],
  ['modules.eprLoad', () => api.modules.eprLoad('D:/s/a.json'), '/api/modules/epr/load', 'POST', { path: 'D:/s/a.json' }],
  ['modules.eprAnalyze', () => api.modules.eprAnalyze({ a: 1 }), '/api/modules/epr/analyze', 'POST', { a: 1 }],
  ['modules.eprAedtSetups', () => api.modules.eprAedtSetups('D:/s/p.aedt'), '/api/modules/epr/aedt/setups', 'POST', { path: 'D:/s/p.aedt' }],
  ['modules.eprAedtRun', () => api.modules.eprAedtRun({ a: 1 }), '/api/modules/epr/aedt/run', 'POST', { a: 1 }],
  ['modules.eprAedtJob', () => api.modules.eprAedtJob(3), '/api/modules/epr/aedt/job?since=3', 'GET'],
  ['modules.transmonSynthesize', () => api.modules.transmonSynthesize({ f: 5 }), '/api/modules/transmon/synthesize', 'POST', { spec: { f: 5 } }],
  ['modules.transmonCoherence', () => api.modules.transmonCoherence({ c: 1 }), '/api/modules/transmon/coherence', 'POST', { circuit: { c: 1 }, opts: {}, sweep: true }],
  ['tracker.designs', () => api.tracker.designs(), '/api/tracker/designs', 'GET'],
  ['tracker.pin', () => api.tracker.pin(''), '/api/tracker/pin', 'POST', { name: null }],
  ['tracker.runs', () => api.tracker.runs('a b'), '/api/tracker/runs?design=a%20b', 'GET'],
  ['tracker.latest', () => api.tracker.latest(['palace', 'aedt'], 'j1'), '/api/tracker/runs/latest?kind=palace&kind=aedt&job=j1', 'GET'],
  ['tracker.run', () => api.tracker.run('r/1'), '/api/tracker/runs/r%2F1', 'GET'],
  ['tracker.removeRun', () => api.tracker.removeRun('r1'), '/api/tracker/runs/r1', 'DELETE'],
  ['tracker.snapshot', () => api.tracker.snapshot('abc'), '/api/tracker/snapshots/abc', 'GET'],
  ['tracker.savePreview', () => api.tracker.savePreview('r1'), '/api/tracker/runs/r1/save-preview', 'GET'],
  ['tracker.save', () => api.tracker.save('r1', { full: true }), '/api/tracker/runs/r1/save', 'POST', { full: true }],
  ['tracker.saved', () => api.tracker.saved(), '/api/tracker/saved', 'GET'],
  ['tracker.savedOne', () => api.tracker.savedOne('s1'), '/api/tracker/saved/s1', 'GET'],
  ['tracker.updateSaved', () => api.tracker.updateSaved('s1', { note: 'n' }), '/api/tracker/saved/s1', 'PATCH', { note: 'n' }],
  ['tracker.removeSaved', () => api.tracker.removeSaved('s1'), '/api/tracker/saved/s1', 'DELETE'],
  ['tracker.savedFile', () => api.tracker.savedFile('s1', 'a.py'), '/api/tracker/saved/s1/snapshot/a.py', 'GET'],
  ['optionalTools.status', () => api.optionalTools.status(), '/api/optional-tools', 'GET'],
  ['optionalTools.setup', () => api.optionalTools.setup('mesh-env'), '/api/optional-tools/mesh-env/setup', 'POST'],
  ['tutorials.pack.status', () => api.tutorials.pack.status(), '/api/tutorials/pack', 'GET'],
  ['tutorials.pack.download', () => api.tutorials.pack.download(), '/api/tutorials/pack/download', 'POST'],
  // The file's bytes go as they are (here a JSON text, so the row's body check can read them back)
  ['tutorials.pack.upload', () => api.tutorials.pack.upload('[1,2]'), '/api/tutorials/pack', 'PUT', [1, 2]],
  ['tutorials.pack.remove', () => api.tutorials.pack.remove(), '/api/tutorials/pack', 'DELETE'],
]

describe('endpoints build the right URL, method and body', () => {
  it.each(ENDPOINTS)('%s', async (_name, call, url, method, body) => {
    await call()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const c = lastCall()
    expect(c.url).toBe(url)
    expect(c.method).toBe(method)
    expect(c.body).toEqual(body)
  })

  it('covers every function exported on api (so a new endpoint needs a row above)', async () => {
    const all = []
    const walk = (obj, prefix) => {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'function') all.push(prefix + k)
        else walk(v, `${prefix}${k}.`)
      }
    }
    walk(api, '')
    const tested = new Set(ENDPOINTS.map(([name]) => name.split(' ')[0]))
    expect(all.filter((n) => !tested.has(n))).toEqual([])
  })
})

describe('the cluster an HPC call is for (several logged in at once)', () => {
  afterEach(() => setHpcHost(''))

  it('sends X-QuDeS-Hpc-Host on /hpc calls and the Palace submit once a host is chosen, nowhere else', async () => {
    await api.hpc.userInfo()
    expect(lastCall().headers['X-QuDeS-Hpc-Host']).toBeUndefined() // none chosen: the backend's connected one
    setHpcHost(' gpu.cluster.example ')
    await api.hpc.queue('main', 4)
    expect(lastCall().headers['X-QuDeS-Hpc-Host']).toBe('gpu.cluster.example')
    await api.palace.submitBundle({ bundle_dir: 'D:/b' })
    expect(lastCall().headers['X-QuDeS-Hpc-Host']).toBe('gpu.cluster.example')
    await api.health()
    expect(lastCall().headers['X-QuDeS-Hpc-Host']).toBeUndefined()
  })

  it('status and disconnect can name their own host', async () => {
    setHpcHost('gpu.cluster.example')
    await api.hpc.disconnect('cpu.cluster.example')
    expect(lastCall()).toMatchObject({ url: '/api/hpc/disconnect', method: 'POST' })
    expect(lastCall().headers['X-QuDeS-Hpc-Host']).toBe('cpu.cluster.example')
    await api.hpc.status()
    expect(lastCall().headers['X-QuDeS-Hpc-Host']).toBe('gpu.cluster.example')
  })
})

describe('error text', () => {
  it('says a 422 validation error in words, not [object Object]', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      detail: [{ loc: ['body', 'timeout_s'], msg: 'Input should be less than or equal to 600', type: 'less_than_equal' }],
    }), { status: 422, statusText: 'Unprocessable Entity', headers: { 'Content-Type': 'application/json' } }))
    await expect(api.drc.status()).rejects.toThrow('422 timeout_s: Input should be less than or equal to 600')
    fetch.mockRestore()
  })
})
