// A realistic demo project for the Results tutorials (and their screenshots).
//
// The Results page reads files that a background AEDT job wrote next to the project:
//   <name>.aedt                                  (the page only checks the extension; the file is a stub here)
//   <name>_results/native/index.json
//   <name>_results/native/<design>/<setup>/summary.json
//   <name>_results/native/<design>/<setup>/mesh/<object>.json
// There is no AEDT on the automation machine, so this module writes those files with the formats the real export
// (backend/services/results_export.py, results_parse.py) produces: a small superconducting-chip model with a
// two-port resonator sweep, adaptive convergence, mesh statistics, a solver profile and a surface mesh per object.
//
// DISPLAY_AEDT is the path the tutorials tell the user to type; setups.results.js rewrites it to the temp copy.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DISPLAY_AEDT = 'D:\\Chips\\transmon_chip.aedt'
export const PROJECT_NAME = 'transmon_chip'
export const HFSS_DESIGN = 'HFSSDesign1'
export const Q3D_DESIGN = 'Q3DDesign1'
export const EIGEN_DESIGN = 'EigenmodeDesign1'

// Same as results_parse.safe_name for the demo's names (it also maps a name that starts with a dot to 'x').
export const safeName = (name) => name.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'x'

const r6 = (v) => Number(v.toPrecision(7))

// ------------------------------------------------------------------ S-parameters

// Two readout resonators (6.2 and 7.1 GHz) hanging on a through line between port 1 and port 2.
function sweep(name, { fStart, fStop, n, resonators, ql = 70, k = 0.88 }) {
  const freq = Array.from({ length: n }, (_, i) => r6(fStart + ((fStop - fStart) * i) / (n - 1)))
  const traces = { 'S(1,1)': [[], []], 'S(1,2)': [[], []], 'S(2,1)': [[], []], 'S(2,2)': [[], []] }
  for (const f of freq) {
    let tr = 1
    let tim = 0
    let rr = 0
    let ri = 0
    for (const f0 of resonators) {
      const x = (f - f0) / f0
      // k / (1 + 2j Ql x)
      const den = 1 + (2 * ql * x) ** 2
      const re = k / den
      const im = (-k * 2 * ql * x) / den
      tr -= re
      tim -= im
      rr -= re
      ri -= im
    }
    const rot = (re, im, ang) => [re * Math.cos(ang) - im * Math.sin(ang), re * Math.sin(ang) + im * Math.cos(ang)]
    const [t1, t2] = rot(tr, tim, -2 * Math.PI * f * 0.31)
    const [a1, a2] = rot(rr, ri, -2 * Math.PI * f * 0.62)
    const [b1, b2] = rot(rr * 0.93, ri * 0.93, -2 * Math.PI * f * 0.58)
    const push = (key, re, im) => {
      traces[key][0].push(r6(re))
      traces[key][1].push(r6(im))
    }
    push('S(1,1)', a1, a2)
    push('S(1,2)', t1, t2)
    push('S(2,1)', t1, t2)
    push('S(2,2)', b1, b2)
  }
  return { name, freq_ghz: freq, traces: Object.entries(traces).map(([n2, [re, im]]) => ({ name: n2, re, im })) }
}

const SPARAMS_SETUP1 = () => [
  sweep('Sweep1', { fStart: 1, fStop: 10, n: 451, resonators: [6.2, 7.1] }),
  {
    name: 'LastAdaptive',
    freq_ghz: [6.5],
    traces: [
      ['S(1,1)', 0.0312, -0.0148],
      ['S(1,2)', 0.9411, -0.2874],
      ['S(2,1)', 0.9411, -0.2874],
      ['S(2,2)', 0.0291, -0.0131],
    ].map(([name, re, im]) => ({ name, re: [re], im: [im] })),
  },
]
const SPARAMS_SETUP2 = () => [sweep('Sweep1', { fStart: 4, fStop: 8, n: 201, resonators: [6.2], ql: 90 })]

// ------------------------------------------------------------------ tables (as results_parse.parse_tables returns them)

const HFSS_CONV_COLUMNS = ['Pass Number', 'Tetrahedra', 'Max Mag. Delta S']
const HFSS_CONV_ROWS = [
  [1, 5231, null],
  [2, 6874, 0.2851],
  [3, 9016, 0.0958],
  [4, 11830, 0.0327],
  [5, 15402, 0.0141],
]
const HFSS_CONV_ROWS_2 = [
  [1, 5410, null],
  [2, 6102, 0.3410],
  [3, 7233, 0.1822],
  [4, 8514, 0.1207],
  [5, 9987, 0.0894],
  [6, 11640, 0.0711],
  [7, 13602, 0.0602],
  [8, 15880, 0.0488],
  [9, 18214, 0.0413],
  [10, 20931, 0.0359],
  [11, 23880, 0.0316],
  [12, 27244, 0.0275],
]
const MS_COLUMNS = [
  'Pass Number',
  'Tetrahedra',
  'Min edge length',
  'Max edge length',
  'RMS edge length',
  'Min tet vol',
  'Max tet vol',
  'Mean tet vol',
  'Std Deviation (vol)',
]
const msRows = (convRows) =>
  convRows.map(([pass, tets]) => {
    const scale = Math.cbrt(15402 / tets)
    return [
      pass,
      tets,
      r6(0.00021 * scale),
      r6(0.842 * scale),
      r6(0.1371 * scale),
      r6(1.1e-9 * scale ** 3),
      r6(0.0126 * scale ** 3),
      r6(2.3e-4 * scale ** 3),
      r6(7.9e-4 * scale ** 3),
    ]
  })

const tableText = (title, columns, rows) =>
  [title, columns.join('\t'), ...rows.map((r) => r.map((v) => (v === null ? 'N/A' : String(v))).join('\t'))]
    .filter((l, i) => i > 0 || l)
    .join('\n') + '\n'

const node = (name, props, children = []) => ({ name, props, children })
const prof = (real, cpu, mem, info = '') => ({ 'Real Time': real, 'CPU Time': cpu, Memory: mem, ...(info ? { Info: info } : {}) })

function profileTree(setup, heavy) {
  const passes = heavy ? 12 : 5
  return [
    node(`${setup} : Last Adaptive`, prof(heavy ? '00:07:52' : '00:03:41', heavy ? '00:25:10' : '00:11:20', heavy ? '6.12 GB' : '3.84 GB', 'Adaptive solution'), [
      node('Design Validation', prof('00:00:02', '00:00:02', '112 MB')),
      node('Initial Meshing', prof('00:00:09', '00:00:11', '640 MB')),
      node(
        'Adaptive Meshing',
        prof(heavy ? '00:02:13' : '00:00:58', heavy ? '00:02:13' : '00:00:58', heavy ? '1.9 GB' : '1.1 GB'),
        Array.from({ length: passes }, (_, i) => node(`Pass ${i + 1}`, prof(`00:00:${String(8 + i * 3).padStart(2, '0')}`, `00:00:${String(8 + i * 3).padStart(2, '0')}`, `${(0.6 + i * 0.18).toFixed(2)} GB`))),
      ),
      node('Matrix Assembly', prof(heavy ? '00:01:05' : '00:00:31', heavy ? '00:03:40' : '00:01:34', heavy ? '3.4 GB' : '2.0 GB')),
      node('Matrix Solve', prof(heavy ? '00:03:50' : '00:01:52', heavy ? '00:19:15' : '00:07:44', heavy ? '6.12 GB' : '3.84 GB'), [
        node('Solving at 6.5 GHz', prof(heavy ? '00:03:49' : '00:01:51', heavy ? '00:19:14' : '00:07:43', heavy ? '6.12 GB' : '3.84 GB')),
      ]),
      node('Field Recovery', prof('00:00:09', '00:00:21', '0.9 GB')),
    ]),
    node(`${setup} : Sweep1`, prof(heavy ? '00:06:30' : '00:05:37', heavy ? '00:41:02' : '00:36:15', heavy ? '4.8 GB' : '2.9 GB', 'Interpolating sweep'), [
      node('Simulation Setup', prof('00:00:03', '00:00:03', '150 MB')),
      node('Matrix Assembly', prof('00:00:44', '00:03:10', '2.4 GB')),
      node('Matrix Solve (Multi Frequency)', prof(heavy ? '00:05:20' : '00:04:41', heavy ? '00:36:40' : '00:31:50', heavy ? '4.8 GB' : '2.9 GB')),
      node('Field Recovery', prof('00:00:09', '00:00:12', '0.9 GB')),
    ]),
  ]
}

function profileRaw(tree) {
  const lines = ['Profile:']
  const walk = (nodes, depth) =>
    nodes.forEach((n) => {
      lines.push(`${'  '.repeat(depth)}${n.name}  Real Time ${n.props['Real Time']}  CPU Time ${n.props['CPU Time']}  Memory ${n.props.Memory}`)
      walk(n.children, depth + 1)
    })
  walk(tree, 0)
  return lines.join('\n') + '\n'
}

// ------------------------------------------------------------------ meshes

// A sheet spanned by two edge vectors from `o`, split into nu x nv cells (two triangles each).
function sheet(o, u, v, nu, nv, skip = () => false) {
  const verts = []
  const tris = []
  const id = (i, j) => j * (nu + 1) + i
  for (let j = 0; j <= nv; j++) {
    for (let i = 0; i <= nu; i++) {
      verts.push([o[0] + (u[0] * i) / nu + (v[0] * j) / nv, o[1] + (u[1] * i) / nu + (v[1] * j) / nv, o[2] + (u[2] * i) / nu + (v[2] * j) / nv])
    }
  }
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const c = [o[0] + (u[0] * (i + 0.5)) / nu + (v[0] * (j + 0.5)) / nv, o[1] + (u[1] * (i + 0.5)) / nu + (v[1] * (j + 0.5)) / nv]
      if (skip(c[0], c[1])) continue
      const a = id(i, j)
      const b = id(i + 1, j)
      const c2 = id(i + 1, j + 1)
      const d = id(i, j + 1)
      if ((i + j) % 2 === 0) tris.push(a, b, c2, a, c2, d)
      else tris.push(a, b, d, b, c2, d)
    }
  }
  return { verts, tris }
}

function merge(parts) {
  const verts = []
  const tris = []
  for (const p of parts) {
    const base = verts.length
    verts.push(...p.verts)
    tris.push(...p.tris.map((t) => t + base))
  }
  // Drop the vertices no triangle uses and write flat arrays (as parse_aedtplt does).
  const used = new Map()
  const outV = []
  const outT = tris.map((t) => {
    if (!used.has(t)) {
      used.set(t, outV.length / 3)
      outV.push(...verts[t].map(r6))
    }
    return used.get(t)
  })
  const xs = outV.filter((_, i) => i % 3 === 0)
  const ys = outV.filter((_, i) => i % 3 === 1)
  const zs = outV.filter((_, i) => i % 3 === 2)
  return {
    vertices: outV,
    triangles: outT,
    bbox: [Math.min(...xs), Math.min(...ys), Math.min(...zs), Math.max(...xs), Math.max(...ys), Math.max(...zs)],
  }
}

function box([x0, y0, z0], [x1, y1, z1], nx, ny, nz) {
  const dx = x1 - x0
  const dy = y1 - y0
  const dz = z1 - z0
  return [
    sheet([x0, y0, z1], [dx, 0, 0], [0, dy, 0], nx, ny),
    sheet([x0, y0, z0], [dx, 0, 0], [0, dy, 0], nx, ny),
    sheet([x0, y0, z0], [dx, 0, 0], [0, 0, dz], nx, nz),
    sheet([x0, y1, z0], [dx, 0, 0], [0, 0, dz], nx, nz),
    sheet([x0, y0, z0], [0, dy, 0], [0, 0, dz], ny, nz),
    sheet([x1, y0, z0], [0, dy, 0], [0, 0, dz], ny, nz),
  ]
}

// [name, material, color, meshes | null (a wire: no surface), design types that have it]
function objectDefs() {
  const inGap = (x, y) => x > -1 && x < 1 && y > -0.5 && y < 0.5
  return [
    { name: 'substrate', material: 'silicon', color: [143, 175, 143], mesh: () => merge(box([-2, -2, -0.3], [2, 2, 0], 10, 10, 2)) },
    { name: 'ground_plane', material: 'pec', color: [192, 192, 192], sheet: true, mesh: () => merge([sheet([-2, -2, 0], [4, 0, 0], [0, 4, 0], 16, 16, inGap)]) },
    { name: 'Q1_pad_left', material: 'pec', color: [255, 128, 64], sheet: true, mesh: () => merge([sheet([-0.55, -0.15, 0], [0.5, 0, 0], [0, 0.3, 0], 10, 6)]) },
    { name: 'Q1_pad_right', material: 'pec', color: [255, 160, 64], sheet: true, mesh: () => merge([sheet([0.05, -0.15, 0], [0.5, 0, 0], [0, 0.3, 0], 10, 6)]) },
    { name: 'feedline', material: 'pec', color: [64, 128, 255], sheet: true, mesh: () => merge([sheet([-1, -0.02, 0], [0.55, 0, 0], [0, 0.04, 0], 11, 2)]) },
    { name: 'readout_resonator', material: 'pec', color: [64, 192, 128], sheet: true, mesh: () => merge([sheet([-0.6, 0.3, 0], [1.2, 0, 0], [0, 0.04, 0], 24, 2)]) },
    { name: 'port_1', material: '', color: [255, 0, 0], sheet: true, ports: true, mesh: () => merge([sheet([-1, -0.1, -0.01], [0, 0.2, 0], [0, 0, 0.11], 5, 4)]) },
    { name: 'port_2', material: '', color: [255, 0, 0], sheet: true, ports: true, mesh: () => merge([sheet([1, -0.1, -0.01], [0, 0.2, 0], [0, 0, 0.11], 5, 4)]) },
    { name: 'Lj_Q1', material: 'pec', color: [255, 255, 0], sheet: false, wire: true, mesh: null },
    { name: 'Region', material: 'vacuum', color: [128, 255, 255], mesh: () => merge(box([-2.5, -2.5, -0.8], [2.5, 2.5, 2], 6, 6, 4)) },
  ]
}

// The `mesh` section of summary.json + the per-object files in <folder>/mesh.
function writeMesh(folder, { q3d = false, failPort2 = false } = {}) {
  const dir = path.join(folder, 'mesh')
  fs.mkdirSync(dir, { recursive: true })
  const objects = []
  for (const d of objectDefs()) {
    if (q3d && d.ports) continue
    const meta = { name: d.name, material: d.material, sheet: !!d.sheet, color: d.color }
    if (d.wire) {
      objects.push({ ...meta, skipped: 'no surface' })
      continue
    }
    if (failPort2 && d.name === 'port_2') {
      objects.push({ ...meta, error: 'ExportError: AEDT could not create a mesh plot' })
      continue
    }
    const m = d.mesh()
    const file = `${safeName(d.name)}.json`
    fs.writeFileSync(path.join(dir, file), JSON.stringify({ name: d.name, ...m }))
    objects.push({ ...meta, file, triangles: m.triangles.length / 3, vertices: m.vertices.length / 3, bbox: m.bbox })
  }
  return { units: 'mm', solution: 'Setup1 : LastAdaptive', objects }
}

// ------------------------------------------------------------------ one design / setup

function summary(design, setup, now, fields) {
  return {
    design,
    setup,
    design_type: 'HFSS',
    solution_type: 'Modal',
    exported_at: now,
    errors: [],
    convergence: null,
    mesh_stats: null,
    profile: null,
    sparams: [],
    mesh: null,
    ...fields,
  }
}

function writeSetup(nativeDir, design, setup, data) {
  const folder = path.join(nativeDir, safeName(design), safeName(setup))
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, 'summary.json'), JSON.stringify(data))
  return folder
}

/**
 * Writes the export files of the demo project under <resultsDir>/native (what "Export results" produces).
 * The mesh of the vacuum "Region" (the air box) is always written, as the real export does.
 */
export function writeDemoExport(resultsDir, { aedtDisplay = DISPLAY_AEDT } = {}) {
  const nativeDir = path.join(resultsDir, 'native')
  fs.mkdirSync(nativeDir, { recursive: true })
  const now = Math.floor(Date.now() / 1000)

  // HFSSDesign1 / Setup1: the healthy one (converged in 5 passes, all five tabs filled).
  const conv1 = { tables: [{ title: '', columns: HFSS_CONV_COLUMNS, rows: HFSS_CONV_ROWS }], raw: tableText('', HFSS_CONV_COLUMNS, HFSS_CONV_ROWS) }
  const msTable = (rows) => ({ title: 'Mesh Statistics', columns: MS_COLUMNS, rows })
  const ms1rows = msRows(HFSS_CONV_ROWS)
  const tree1 = profileTree('Setup1', false)
  const folder1 = path.join(nativeDir, safeName(HFSS_DESIGN), 'Setup1')
  writeSetup(nativeDir, HFSS_DESIGN, 'Setup1', summary(HFSS_DESIGN, 'Setup1', now, {
    convergence: conv1,
    mesh_stats: { tables: [msTable(ms1rows)], raw: tableText('Mesh Statistics', MS_COLUMNS, ms1rows) },
    profile: { tree: tree1, raw: profileRaw(tree1) },
    sparams: SPARAMS_SETUP1(),
    mesh: writeMesh(folder1),
  }))

  // HFSSDesign1 / Setup2: used up its 12 passes without converging; the mesh statistics and the mesh of port_2 failed to export
  // (a failed piece is listed in errors; a failed object only carries its own error, shown as "failed" in the Mesh tab).
  const conv2 = { tables: [{ title: '', columns: HFSS_CONV_COLUMNS, rows: HFSS_CONV_ROWS_2 }], raw: tableText('', HFSS_CONV_COLUMNS, HFSS_CONV_ROWS_2) }
  const tree2 = profileTree('Setup2', true)
  const folder2 = path.join(nativeDir, safeName(HFSS_DESIGN), 'Setup2')
  writeSetup(nativeDir, HFSS_DESIGN, 'Setup2', summary(HFSS_DESIGN, 'Setup2', now, {
    errors: [
      'mesh statistics: RuntimeError: AEDT could not export the mesh statistics',
    ],
    convergence: conv2,
    mesh_stats: null,
    profile: { tree: tree2, raw: profileRaw(tree2) },
    sparams: SPARAMS_SETUP2(),
    mesh: writeMesh(folder2, { failPort2: true }),
  }))

  // Q3DDesign1 / Setup1: two convergence tables (CG and RL), no S-parameters.
  const cg = [
    [1, 1400, 8.8e-14],
    [2, 1960, 9.4e-14],
    [3, 2750, 9.7e-14],
    [4, 3810, 9.78e-14],
  ]
  const rl = [
    [1, 1180, null],
    [2, 1640, 0.1884],
    [3, 2310, 0.0412],
    [4, 3225, 0.0071],
  ]
  const cgCols = ['Pass', 'Triangles', 'Total Energy']
  const rlCols = ['Pass', 'Triangles', 'Delta']
  const q3dText = `CG\n${cgCols.join('\t')}\n${cg.map((r) => r.join('\t')).join('\n')}\n\nRL\n${rlCols.join('\t')}\n${rl.map((r) => r.map((v) => (v === null ? 'N/A' : v)).join('\t')).join('\n')}\n`
  const q3dMsRows = cg.map(([pass, tris]) => [pass, tris])
  const q3dMsCols = ['Pass', 'Triangles']
  const treeQ = [node('Setup1 : Last Adaptive', prof('00:00:48', '00:01:30', '1.2 GB'), [node('Adaptive Meshing', prof('00:00:30', '00:00:55', '0.9 GB')), node('Matrix Solve', prof('00:00:12', '00:00:30', '1.2 GB'))])]
  const folderQ = path.join(nativeDir, safeName(Q3D_DESIGN), 'Setup1')
  writeSetup(nativeDir, Q3D_DESIGN, 'Setup1', summary(Q3D_DESIGN, 'Setup1', now, {
    design_type: 'Q3D Extractor',
    solution_type: 'Q3D',
    convergence: { tables: [{ title: 'CG', columns: cgCols, rows: cg }, { title: 'RL', columns: rlCols, rows: rl }], raw: q3dText },
    mesh_stats: { tables: [{ title: '', columns: q3dMsCols, rows: q3dMsRows }], raw: tableText('', q3dMsCols, q3dMsRows) },
    profile: { tree: treeQ, raw: profileRaw(treeQ) },
    sparams: [],
    mesh: writeMesh(folderQ, { q3d: true }),
  }))

  fs.writeFileSync(
    path.join(nativeDir, 'index.json'),
    JSON.stringify({
      project: aedtDisplay,
      exported_at: now,
      designs: [
        {
          name: HFSS_DESIGN,
          type: 'HFSS',
          solution_type: 'Modal',
          setups: [
            { name: 'Setup1', solved: true, dir: 'Setup1', errors: 0 },
            { name: 'Setup2', solved: true, dir: 'Setup2', errors: 1 },
            { name: 'Setup3', solved: false, dir: 'Setup3', errors: 0 },
          ],
        },
        { name: Q3D_DESIGN, type: 'Q3D Extractor', solution_type: 'Q3D', setups: [{ name: 'Setup1', solved: true, dir: 'Setup1', errors: 0 }] },
        { name: EIGEN_DESIGN, type: 'HFSS', solution_type: 'Eigenmode', setups: [{ name: 'Eigen1', solved: false, dir: 'Eigen1', errors: 0 }] },
      ],
    }),
  )
  return nativeDir
}

/**
 * Creates a scratch folder with the stub project <name>.aedt and, when `exported`, its export files.
 * Returns { dir, aedt, resultsDir }.
 */
export function buildResultsDemo({ exported = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qudes-results-demo-'))
  const aedt = path.join(dir, `${PROJECT_NAME}.aedt`)
  fs.writeFileSync(aedt, '$begin \'AnsoftProject\'\n$end \'AnsoftProject\'\n', 'utf-8')
  const resultsDir = path.join(dir, `${PROJECT_NAME}_results`)
  if (exported) writeDemoExport(resultsDir)
  return { dir, aedt, resultsDir }
}
