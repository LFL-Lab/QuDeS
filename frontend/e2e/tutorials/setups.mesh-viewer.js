// Setup presets of the Mesh page tutorials (content/mesh-viewer.js).
//
// Making a real mesh needs the mesh environment (Meshwell + Gmsh, `uv sync --project tools/mesh_env`) and takes minutes, so the
// automation scripts the /api/mesh* endpoints with a small synthetic mesh (a substrate box, a vacuum box, a ground plane,
// one qubit net, a refinement band, a gap piece and an interface skin). The design itself is the real practice chip.
//
// Presets (combine with the shared 'design-loaded', which must come first):
//   mesh-existing      a mesh was made earlier: the page lists its groups at once
//   mesh-empty         no mesh yet: "Generate mesh" runs a scripted job that finishes after ~3 polls (about 3 s)
//   mesh-running-hold  no mesh yet and the job never finishes by itself (for Cancel)
//   mesh-stale         a mesh exists but belongs to an older design / older mesh settings
//   mesh-no-environment  no mesh and the mesh environment is not set up ("Generate mesh" is disabled)


const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

const b64 = (typed) => Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength).toString('base64')
const f32 = (a) => b64(new Float32Array(a))
const u32 = (a) => b64(new Uint32Array(a))

// An axis-aligned box as an outside surface: 8 corners, 12 triangles (um).
function box([x0, y0, z0], [x1, y1, z1]) {
  const p = []
  for (const z of [z0, z1]) for (const y of [y0, y1]) for (const x of [x0, x1]) p.push(x, y, z)
  const q = [0, 1, 3, 0, 3, 2, 4, 6, 7, 4, 7, 5, 0, 4, 5, 0, 5, 1, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 5, 7, 1, 7, 3]
  return { dim: 2, positions: f32(p), indices: u32(q) }
}
const quad = (x0, y0, x1, y1, z) => ({
  dim: 2, positions: f32([x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z]), indices: u32([0, 1, 2, 0, 2, 3]),
})

const GROUPS = [
  { name: 'substrate', dim: 3, count: 52000, kind: 'volume', parent: null, label: 'substrate' },
  { name: 'vacuum', dim: 3, count: 61000, kind: 'volume', parent: null, label: 'vacuum' },
  { name: 'conductor_Q1', dim: 2, count: 1800, kind: 'conductor', parent: null, label: 'Q1' },
  { name: 'conductor_ground', dim: 2, count: 9400, kind: 'conductor', parent: null, label: 'ground' },
  { name: 'conductor_ground@refine_band_1_0', dim: 2, count: 2100, kind: 'refine', parent: 'conductor_ground', label: 'ground - band 1' },
  { name: 'conductor_ground@refine_band_1_1', dim: 2, count: 1500, kind: 'refine', parent: 'conductor_ground', label: 'ground - band 2' },
  { name: 'refine_gap_1_0', dim: 2, count: 700, kind: 'gap', parent: null, label: 'gap 1' },
  { name: 'substrate___vacuum', dim: 2, count: 3200, kind: 'interface', parent: null, label: 'substrate / vacuum interface' },
]
const BOUNDS = [[-1000, -1000, -300], [1000, 1000, 500]]
const META = { rules: 3, seconds: 41, mesh_bytes: 7 * 1024 ** 2 }
const INFO = { points: 18450, tets: 113000, triangles: 20700, lines: 0, is_3d: true, bounds: BOUNDS, meta: META, groups: GROUPS }

const SURFACES = {
  substrate: box([-1000, -1000, -300], [1000, 1000, 0]),
  vacuum: box([-1000, -1000, 0], [1000, 1000, 500]),
  conductor_Q1: quad(-230, 15, 230, 105, 0),
  conductor_ground: quad(-1000, -1000, 1000, -300, 0),
  'conductor_ground@refine_band_1_0': quad(-1000, -300, 1000, -200, 0),
  'conductor_ground@refine_band_1_1': quad(-1000, -200, 1000, -100, 0),
  refine_gap_1_0: quad(-300, -100, 300, 15, 0),
  substrate___vacuum: quad(-1000, -1000, 1000, 1000, 0),
}

const IDLE = { state: 'idle', dir: null, log: [], error: null, started: null, finished: null, meta: null }
const DIR = 'C:\\qudes-tutorial\\e2e_design_mesh'

async function install(page, env, { exists, stale = false, environment = true, hold = false }) {
  const ctl = (env.mesh = { exists, stale, environment, hold, polls: 0, starts: 0, cancels: 0, status: { ...IDLE } })
  if (exists) ctl.status = { ...IDLE, state: 'done', dir: DIR, started: 1, finished: 2, meta: META, log: ['wrote mesh.msh'] }
  await page.route(/\/api\/mesh(\/|\?|$)/, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname.replace('/api', '')
    const method = req.method()
    if (path === '/mesh/open') {
      return json(route, {
        dir: DIR, exists: ctl.exists, stale: ctl.exists && ctl.stale, environment: ctl.environment,
        setup_hint: 'Run `uv sync --project "tools/mesh_env"` once to create the mesh environment (or point QUDES_MESH_PYTHON at a Python that has meshwell, gmsh, meshio, gdstk and shapely).',
        status: ctl.status,
      })
    }
    if (path === '/mesh' && method === 'POST') {
      if (!ctl.environment) return json(route, { detail: 'The mesh environment is not set up.' }, 409)
      ctl.starts += 1
      ctl.polls = 0
      ctl.status = { ...IDLE, state: 'running', dir: DIR, started: Date.now() / 1000, log: ['mesh rules: 3 region(s)', 'meshing ...'] }
      return json(route, ctl.status)
    }
    if (path === '/mesh/status') {
      if (ctl.status.state === 'running' && !ctl.hold && ++ctl.polls >= 3) {
        ctl.exists = true
        ctl.stale = false
        ctl.status = {
          ...IDLE, state: 'done', dir: DIR, started: 1, finished: Date.now() / 1000, meta: META,
          log: ['mesh rules: 3 region(s)', 'wrote mesh.msh'],
        }
      }
      return json(route, ctl.status)
    }
    if (path === '/mesh/cancel') {
      ctl.cancels += 1
      ctl.status = { ...IDLE, state: 'error', error: 'Canceled.' }
      return json(route, ctl.status)
    }
    if (!ctl.exists) return json(route, { detail: 'There is no mesh to show yet - generate it first.' }, 404)
    if (path === '/mesh/info') return json(route, INFO)
    if (path === '/mesh/surface') {
      const s = SURFACES[url.searchParams.get('name')]
      return s ? json(route, { name: url.searchParams.get('name'), ...s }) : json(route, { detail: 'Unknown mesh group.' }, 400)
    }
    if (path === '/mesh/section') {
      const axis = url.searchParams.get('axis')
      const pos = Number(url.searchParams.get('pos'))
      const groups = (url.searchParams.get('groups') || '').split(',').filter(Boolean)
      const cut = {}
      for (const g of groups) {
        cut[g] = { triangles: f32([-500, -500, pos, 500, -500, pos, 500, 500, pos]), lines: f32([-500, -500, pos, 500, -500, pos, 500, -500, pos, 500, 500, pos]), cells: 1 }
      }
      return json(route, { axis, pos, groups: cut })
    }
    return json(route, { detail: `unexpected ${path}` }, 500)
  })
}

export default {
  'mesh-existing': (page, env) => install(page, env, { exists: true }),
  'mesh-empty': (page, env) => install(page, env, { exists: false }),
  'mesh-running-hold': (page, env) => install(page, env, { exists: false, hold: true }),
  'mesh-stale': (page, env) => install(page, env, { exists: true, stale: true }),
  'mesh-no-environment': (page, env) => install(page, env, { exists: false, environment: false }),
}
