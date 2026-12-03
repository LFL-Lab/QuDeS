import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { runClientTool } from './clientTools.js'
import { restoreEdit } from './edits.js'
import { storeThickness } from '../test-utils/processSizes.js'

// The assistant's browser-side tools on the Simulate settings, the Ansys build and the cluster.

const SCRIPT = 'D:\\chips\\qubit.py'

beforeEach(() => localStorage.clear())
afterEach(() => vi.restoreAllMocks())

function loadedDesign() {
  vi.spyOn(api.design, 'current').mockResolvedValue({ ok: true, script_path: SCRIPT, design: { units: 'mm', chips: [], components: [], jj_points: [], layers: [1] } })
}

const valueOf = async (tab, key) => (await runClientTool('get_sim_settings', { tab }, {})).fields.find((f) => f.key === key).value

describe('simulation tools', () => {
  it('reads a tab, changes a field, tells the Simulate page, and can undo it', async () => {
    loadedDesign()
    const overview = await runClientTool('get_sim_settings', {}, {})
    expect(overview).toMatchObject({ script_path: SCRIPT, simulator: 'ansys' })
    expect(overview.tabs.map((t) => t.key)).toContain('eigenmode')
    const tab = await runClientTool('get_sim_settings', { tab: 'eigenmode' }, {})
    const before = tab.fields.find((f) => f.key === 'max_passes')
    expect(before).toMatchObject({ type: 'number' })
    const heard = vi.fn()
    window.addEventListener('qudes:storage', heard)
    const onEdit = vi.fn()
    const out = await runClientTool('set_sim_settings', { summary: 'More passes', changes: [{ tab: 'eigenmode', key: 'max_passes', value: 25 }] }, { onEdit })
    window.removeEventListener('qudes:storage', heard)
    expect(out.ok).toBe(true)
    expect(heard.mock.calls[0][0].detail.key).toBe(`ansysSim.simSettings.v1:${SCRIPT}`)
    expect(await valueOf('eigenmode', 'max_passes')).toBe(25)
    restoreEdit(onEdit.mock.calls[0][0])
    expect(await valueOf('eigenmode', 'max_passes')).toBe(before.value)
  })

  it('refuses a field the tab does not have', async () => {
    loadedDesign()
    await expect(runClientTool('set_sim_settings', { summary: 'x', changes: [{ tab: 'eigenmode', key: 'warp_drive', value: 1 }] }, {})).rejects.toThrow(/no field "warp_drive"/)
  })

  it('builds into the simulations folder beside the script when the project folder is blank', async () => {
    loadedDesign()
    storeThickness(SCRIPT)
    const aedtPath = vi.spyOn(api.sim, 'aedtPath').mockResolvedValue({ path: 'D:\\chips\\simulations\\qubit.aedt', directory: 'D:\\chips\\simulations', name: 'qubit' })
    const check = vi.spyOn(api.sim, 'saveCheck').mockResolvedValue({ exists: false })
    const start = vi.spyOn(api.sim, 'startJob').mockResolvedValue({ id: 'j2', status: 'running' })
    const out = await runClientTool('start_simulation', {}, {})
    expect(aedtPath).toHaveBeenCalled()
    expect(out).toMatchObject({ ok: true, project: 'D:\\chips\\simulations\\qubit.aedt' })
    expect(check.mock.calls[0][2]).toBe('D:\\chips\\simulations\\qubit.aedt')
    expect(start.mock.calls[0][0].model.project_dir).toBe('D:\\chips\\simulations')
  })

  it('does not replace an existing project unless told to', async () => {
    loadedDesign()
    storeThickness(SCRIPT) // the substrate and metal thicknesses a user types (illustrative; the app has none)
    vi.spyOn(api.sim, 'aedtPath').mockResolvedValue({ path: 'D:\\chips\\qubit.aedt', directory: 'D:\\chips', name: 'qubit' })
    vi.spyOn(api.sim, 'saveCheck').mockResolvedValue({ exists: true, changed: true, results: 'D:\\chips\\qubit_results' })
    const del = vi.spyOn(api.sim, 'deleteProject').mockResolvedValue({ paths: [] })
    const start = vi.spyOn(api.sim, 'startJob').mockResolvedValue({ id: 'j1', status: 'running' })
    const first = await runClientTool('start_simulation', { solve: true }, {})
    expect(first.ok).toBe(false)
    expect(start).not.toHaveBeenCalled()
    expect(first.project).toBe('D:\\chips\\qubit.aedt')
    // replace_existing alone, or naming another project than the settings point at: nothing is deleted or built
    expect(await runClientTool('start_simulation', { solve: true, replace_existing: true }, {})).toMatchObject({ ok: false, project: 'D:\\chips\\qubit.aedt' })
    expect(await runClientTool('start_simulation', { solve: true, replace_existing: true, project: 'D:\\other\\keep.aedt' }, {})).toMatchObject({ ok: false, error: expect.stringMatching(/not D:\\other\\keep\.aedt/) })
    expect(del).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    const changed = vi.fn()
    window.addEventListener('qudes:changed', changed)
    const second = await runClientTool('start_simulation', { solve: true, replace_existing: true, project: 'd:/chips/qubit.aedt' }, {})
    window.removeEventListener('qudes:changed', changed)
    expect(second).toMatchObject({ ok: true, job_id: 'j1', project: 'D:\\chips\\qubit.aedt' })
    expect(del).toHaveBeenCalled()
    expect(start.mock.calls[0][1]).toBe(true)
    expect(changed.mock.calls[0][0].detail.topic).toBe('sim-job')
  })

  it('submits to the cluster with the HPC page settings and the overrides', async () => {
    localStorage.setItem('qudes.hpc.settings.v1', JSON.stringify({ storage: 'scratch', subfolder: 'runs/', slurm: { partition: 'main', time: '04:00:00', cpus: 8 }, auto_fetch: true }))
    vi.spyOn(api.hpc, 'sessions').mockResolvedValue([{ host: 'hpc.example', state: 'connected' }])
    vi.spyOn(api.hpc, 'userInfo').mockResolvedValue({ storage: [{ name: 'scratch', path: '/scratch/me' }] })
    const submit = vi.spyOn(api.hpc, 'submit').mockResolvedValue({ id: 'h1' })
    const out = await runClientTool('hpc_submit', { aedt_path: 'D:\\chips\\qubit.aedt', slurm: { time: '12:00:00', mem: null } }, {})
    expect(out).toMatchObject({ ok: true, host: 'hpc.example' })
    expect(submit).toHaveBeenCalledWith({
      aedt_path: 'D:\\chips\\qubit.aedt',
      remote_base: '/scratch/me/runs',
      slurm: { partition: 'main', time: '12:00:00', cpus: 8 },
      auto_fetch: true,
    }, 'hpc.example')
  })

  it('tells the model to have the user log in to the cluster', async () => {
    vi.spyOn(api.hpc, 'sessions').mockResolvedValue([{ host: 'hpc.example', state: 'disconnected' }])
    await expect(runClientTool('hpc_jobs', {}, {})).rejects.toThrow(/log in on the HPC page/)
  })
})

describe('Palace from the assistant', () => {
  it('writes the bundle and runs it here once the simulator is Palace', async () => {
    loadedDesign()
    storeThickness(SCRIPT) // the thicknesses a user types (illustrative; the app has none)
    expect(await runClientTool('palace_bundle', {}, {})).toMatchObject({ ok: false, error: expect.stringMatching(/Ansys, not Palace/) })
    await runClientTool('set_sim_settings', { summary: 'Palace', changes: [{ tab: 'model', key: 'simulator', value: 'palace' }] }, {})
    const bundle = vi.spyOn(api.palace, 'bundle').mockResolvedValue({ dir: 'D:\\chips\\qubit_palace', signals: ['Q1'], files: [] })
    const out = await runClientTool('palace_bundle', {}, {})
    expect(out).toMatchObject({ ok: true, dir: 'D:\\chips\\qubit_palace' })
    expect(bundle.mock.calls[0][0].model.simulator).toBe('palace')
    vi.spyOn(api.palace, 'localAvailable').mockResolvedValue({ ok: false, detail: 'no WSL' })
    expect(await runClientTool('palace_run_local', {}, {})).toMatchObject({ ok: false, error: expect.stringMatching(/no WSL/) })
    api.palace.localAvailable.mockResolvedValue({ ok: true })
    const start = vi.spyOn(api.palace, 'localStart').mockResolvedValue({ state: 'running', dir: 'D:\\chips\\qubit_palace' })
    expect(await runClientTool('palace_run_local', {}, {})).toMatchObject({ ok: true, state: 'running' })
    expect(start).toHaveBeenCalled()
    expect(await runClientTool('start_simulation', {}, {})).toMatchObject({ ok: false, error: expect.stringMatching(/palace_run_local/) })
  })
})

describe('several clusters logged in', () => {
  const CPU = 'cpu.cluster.example'
  const GPU = 'gpu.cluster.example'
  const SITES = {
    [CPU]: { name: 'Cluster A', partitions: [{ name: 'main' }, { name: 'bigmem' }], default_partition: 'main', default_setup: 'module load ansys', clusters: [] },
    [GPU]: { name: 'Cluster B', partitions: [{ name: 'gpu' }], default_partition: 'gpu', default_setup: 'module load palace', palace: { default_setup: 'module load palace/9.9', palace_cmd: 'palace' }, clusters: [] },
  }
  beforeEach(() => {
    // the HPC page runs on the CPU cluster; its saved settings are that cluster's
    localStorage.setItem('qudes.hpc.settings.v1', JSON.stringify({ host: CPU, run_host: CPU, storage: 'project', subfolder: 'runs', slurm: { partition: 'bigmem', account: 'grp_a', time: '04:00:00' }, palace: { setup: 'module load palace-cpu', device: 'CPU' } }))
    vi.spyOn(api.hpc, 'sessions').mockResolvedValue([{ host: CPU, state: 'connected', user: 'me' }, { host: GPU, state: 'connected', user: 'me' }])
    vi.spyOn(api.hpc, 'config').mockImplementation(async (host) => SITES[host] ?? { clusters: [{ host: CPU }, { host: GPU }, { host: 'other.example' }] })
    vi.spyOn(api.hpc, 'userInfo').mockImplementation(async (host) => (host === CPU
      ? { accounts: ['grp_a'], default_account: 'grp_a', storage: [{ name: 'project', path: '/data/grp_a' }] }
      : { accounts: ['grp_b'], default_account: 'grp_b', storage: [{ name: 'project', path: '/work/grp_b' }] }))
  })

  it('hpc_status lists every logged-in cluster with its own accounts and storage', async () => {
    const out = await runClientTool('hpc_status', {}, {})
    expect(out.logged_in).toEqual([CPU, GPU])
    expect(out.page_host).toBe(CPU)
    expect(out.clusters.map((c) => [c.host, c.logged_in, c.user_info.default_account])).toEqual([[CPU, true, 'grp_a'], [GPU, true, 'grp_b']])
    expect(out.clusters[1].site.default_partition).toBe('gpu')
    expect(out.other_site_clusters).toEqual([{ host: 'other.example' }])
    expect(out.saved_settings.for_host).toBe(CPU)
  })

  it('a queue goes to the named cluster, else the page host', async () => {
    const queue = vi.spyOn(api.hpc, 'queue').mockResolvedValue({ ahead: 0 })
    expect(await runClientTool('hpc_queue', { partition: 'gpu', cpus: 4, host: 'gpu' }, {})).toMatchObject({ host: GPU })
    expect(queue).toHaveBeenLastCalledWith('gpu', 4, GPU)
    expect(await runClientTool('hpc_queue', { partition: 'main', cpus: 1 }, {})).toMatchObject({ host: CPU })
    await expect(runClientTool('hpc_queue', { partition: 'x', host: 'cluster' }, {})).rejects.toThrow(/matches several/)
    await expect(runClientTool('hpc_queue', { partition: 'x', host: 'nowhere' }, {})).rejects.toThrow(/Not logged in to "nowhere"\. Logged in: cpu/)
  })

  it("a submit needs a host when several are logged in, and uses that cluster's defaults off the page host", async () => {
    const submit = vi.spyOn(api.hpc, 'submit').mockResolvedValue({ id: 'h2' })
    await expect(runClientTool('hpc_submit', { aedt_path: 'D:\\a.aedt' }, {})).rejects.toThrow(/Several clusters are logged in/)
    const out = await runClientTool('hpc_submit', { aedt_path: 'D:\\a.aedt', host: GPU, slurm: { time: '01:00:00' } }, {})
    expect(out).toMatchObject({ ok: true, host: GPU, remote_base: '/work/grp_b/runs' })
    const [req, host] = submit.mock.calls[0]
    expect(host).toBe(GPU)
    expect(req.slurm).toMatchObject({ partition: 'gpu', account: 'grp_b', setup: 'module load palace', time: '01:00:00' })
    await runClientTool('hpc_submit', { aedt_path: 'D:\\a.aedt', host: CPU }, {})
    expect(submit.mock.calls[1][0].slurm).toEqual({ partition: 'bigmem', account: 'grp_a', time: '04:00:00' }) // the page's own
    expect(submit.mock.calls[1][0].remote_base).toBe('/data/grp_a/runs')
  })

  it('a Palace bundle goes to the named cluster with its Palace setup', async () => {
    const send = vi.spyOn(api.palace, 'submitBundle').mockResolvedValue({ id: 'p1' })
    const out = await runClientTool('palace_submit', { bundle_dir: 'D:\\runs\\chip_palace', host: 'gpu', device: 'GPU' }, {})
    expect(out).toMatchObject({ ok: true, host: GPU })
    const [req, host] = send.mock.calls[0]
    expect(host).toBe(GPU)
    expect(req).toMatchObject({ bundle_dir: 'D:\\runs\\chip_palace', remote_base: '/work/grp_b/runs' })
    expect(req.slurm).toMatchObject({ partition: 'gpu', setup: 'module load palace/9.9', palace_cmd: 'palace', device: 'GPU', job_name: 'chip_palace' })
  })

  it('runs a command and moves files on the named cluster', async () => {
    const run = vi.spyOn(api.hpc, 'run').mockResolvedValue({ host: GPU, exit_code: 0, stdout: 'ok', stderr: '' })
    expect(await runClientTool('hpc_run', { command: 'squeue -u me', host: 'gpu', timeout_s: 30 }, {})).toMatchObject({ exit_code: 0 })
    expect(run).toHaveBeenCalledWith({ command: 'squeue -u me', timeout_s: 30 }, GPU)
    const put = vi.spyOn(api.hpc, 'put').mockResolvedValue({ files: 1 })
    await runClientTool('hpc_put', { local: 'D:\\x.txt', remote: '~/x.txt', host: CPU }, {})
    expect(put).toHaveBeenCalledWith({ local: 'D:\\x.txt', remote: '~/x.txt' }, CPU)
  })

  it('a command or a file transfer needs a host when several are logged in (the approval then names it)', async () => {
    const run = vi.spyOn(api.hpc, 'run').mockResolvedValue({ exit_code: 0 })
    const put = vi.spyOn(api.hpc, 'put').mockResolvedValue({ files: 1 })
    const get = vi.spyOn(api.hpc, 'get').mockResolvedValue({ files: 1 })
    await expect(runClientTool('hpc_run', { command: 'hostname' }, {})).rejects.toThrow(/Several clusters are logged in/)
    await expect(runClientTool('hpc_put', { local: 'D:\\x.txt', remote: '~/x.txt' }, {})).rejects.toThrow(/Several clusters are logged in/)
    await expect(runClientTool('hpc_get', { remote: '~/x.txt', local: 'D:\\x.txt' }, {})).rejects.toThrow(/Several clusters are logged in/)
    expect(run).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
    // with only one logged in, that one
    api.hpc.sessions.mockResolvedValue([{ host: GPU, state: 'connected', user: 'me' }])
    await runClientTool('hpc_run', { command: 'hostname' }, {})
    expect(run).toHaveBeenCalledWith({ command: 'hostname' }, GPU)
  })

  it('lists the jobs of every cluster, or of one, and reads a log to the asked length', async () => {
    vi.spyOn(api.hpc, 'jobs').mockResolvedValue([{ id: 'a', host: CPU, log: 'x' }, { id: 'b', host: GPU }])
    expect((await runClientTool('hpc_jobs', {}, {})).map((j) => j.id)).toEqual(['a', 'b'])
    expect(await runClientTool('hpc_jobs', { host: 'gpu' }, {})).toEqual([{ id: 'b', host: GPU }])
    const log = vi.spyOn(api.hpc, 'log').mockResolvedValue({ log: 'end' })
    await runClientTool('hpc_job_log', { job_id: 'b', lines: 2000 }, {})
    expect(log).toHaveBeenCalledWith('b', 2000)
  })

  it('a tool name that is only an object property is an unknown tool', async () => {
    await expect(runClientTool('constructor', {}, {})).rejects.toThrow(/Unknown tool constructor/)
  })
})

describe('airbridges from the assistant', () => {
  // a straight route c1 from L1 to L2 (1 mm along x), as the build draws it: a 10 um trace in 26 um of gap
  const line = [[0, 0], [1, 0]]
  const built = {
    instances: {},
    design: {
      shapes: [
        { component: 'c1_route', subtract: false, centerlines: [line], path_width: 0.01, polygons: [] },
        { component: 'c1_route', subtract: true, centerlines: [line], path_width: 0.026, polygons: [] },
      ],
    },
  }
  const lib = { components: [{ name: 'LaunchpadWirebond', params: [] }, { name: 'Airbridge', params: [{ name: 'crossover_length', default: '20um' }] }] }
  const inst = (id, x, extra = {}) => ({ id, component: 'LaunchpadWirebond', params: {}, x, y: 0, rotation: 0, mirror: false, ...extra })
  const start = {
    tool: 'metal', name: 'a', chip: { size_x: 2, size_y: 2 }, instances: [inst('L1', 0), inst('L2', 1)],
    connections: [{ id: 'c1', kind: 'route', a: { instance: 'L1', port: 'tie' }, b: { instance: 'L2', port: 'tie' }, params: {} }],
  }
  const stored = () => JSON.parse(localStorage.getItem('qudes.layout.doc.v1'))

  beforeEach(() => {
    vi.spyOn(api.layout, 'library').mockResolvedValue(lib)
    vi.spyOn(api.layout, 'build').mockResolvedValue(built)
  })

  it('puts them down as the Airbridges tool does: linked to the route, spanning its trace and gaps', async () => {
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(start))
    // no sizes of the app's own: the model must give the user's
    await expect(runClientTool('edit_design', { summary: 'Airbridges on c1', operations: [{ op: 'place_airbridges', route: 'c1', spacing_um: 300, margin_um: 50 }] }, {}))
      .rejects.toThrow(/min_straight_um and straight_clear_um/)
    const out2 = await runClientTool('edit_design', { summary: 'Airbridges on c1', operations: [{ op: 'place_airbridges', route: 'c1', spacing_um: 300, margin_um: 50, min_straight_um: 30, straight_clear_um: 12, overhang_um: 4 }] }, {})
    expect(out2.ok).toBe(true)
    const ab = stored().instances.filter((i) => i.on_route)
    expect(ab.map((i) => [i.id, i.component, i.on_route, i.params.crossover_length, i.rotation])).toEqual([
      ['AB1', 'Airbridge', 'c1', '34um', 90], ['AB2', 'Airbridge', 'c1', '34um', 90], ['AB3', 'Airbridge', 'c1', '34um', 90], ['AB4', 'Airbridge', 'c1', '34um', 90],
    ])
    expect(out2.design.instances.find((i) => i.id === 'AB1').on_route).toBe('c1') // the model sees the link
    const again = await runClientTool('edit_design', { summary: 'Remove', operations: [{ op: 'remove_airbridges', route: 'c1' }] }, {})
    expect(again.notes).toEqual(['removed 4 airbridges of c1'])
    expect(stored().instances.map((i) => i.id)).toEqual(['L1', 'L2'])
  })

  it('links airbridges added as plain components to the route they are over; others are left alone', async () => {
    const plain = (id, x, y) => ({ id, component: 'Airbridge', params: {}, x, y, rotation: 90, mirror: false })
    localStorage.setItem('qudes.layout.doc.v1', JSON.stringify({ ...start, instances: [...start.instances, plain('AB1', 0.3, 0), plain('AB2', 0.6, 0.001), plain('AB3', 0.6, 0.5)] }))
    const out = await runClientTool('edit_design', { summary: 'Link', operations: [{ op: 'link_airbridges', route: 'c1' }] }, {})
    expect(out.notes).toEqual(['linked to c1: AB1, AB2'])
    expect(stored().instances.filter((i) => i.on_route === 'c1').map((i) => i.id)).toEqual(['AB1', 'AB2'])
  })
})

describe('unknown tool names', () => {
  it('names that exist on every object are not tools', async () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      await expect(runClientTool(name, {}, {})).rejects.toThrow(`Unknown tool ${name}`)
    }
  })
})

describe('open_tutorial', () => {
  const catalog = { byId: new Map([['dark-mode', {}]]) }
  const tutorialsWith = (registry, load) => ({ registry, loadRegistry: load, startTour: vi.fn(), showTutorial: vi.fn() })

  it('loads the tutorial catalog first when the app has not loaded it yet', async () => {
    const tutorials = tutorialsWith(null, vi.fn(() => Promise.resolve(catalog)))
    expect(await runClientTool('open_tutorial', { id: 'dark-mode', mode: 'guide' }, { tutorials })).toEqual({ ok: true, opened: 'dark-mode', mode: 'guide' })
    expect(tutorials.loadRegistry).toHaveBeenCalledTimes(1)
    expect(tutorials.startTour).toHaveBeenCalledWith('dark-mode')
  })

  it('an unknown id, or a catalog that does not load, opens nothing', async () => {
    const loaded = tutorialsWith(catalog, vi.fn())
    expect((await runClientTool('open_tutorial', { id: 'nope' }, { tutorials: loaded })).ok).toBe(false)
    expect(loaded.loadRegistry).not.toHaveBeenCalled()
    const broken = tutorialsWith(null, vi.fn(() => Promise.reject(new Error('offline'))))
    expect((await runClientTool('open_tutorial', { id: 'dark-mode' }, { tutorials: broken })).ok).toBe(false)
    expect(broken.showTutorial).not.toHaveBeenCalled()
  })
})
