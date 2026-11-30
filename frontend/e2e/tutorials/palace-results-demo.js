// Demo Palace runs for the Palace tutorials of the Results page (the Palace side, components/results/PalaceResults.jsx).
//
// A finished Palace job leaves a results folder (<bundle>/results, or the bundle folder of a local run) with
// results.json (the answer, written by the runner: backend/services/palace/runner.py and rf.py), manifest.json and
// view/mesh.npz + view/fields.npz (numpy archives the runner writes from the mesh and Palace's ParaView output).
// This module writes the two JSON files of two runs into a temp folder, in the formats the runner writes, so the
// REAL backend answers /api/palace/results (the summary) from them:
//   EIGEN_DISPLAY  an Eigenmode run of a transmon: two modes, the junction's participation, the anharmonicity
//   CAP_DISPLAY    an Electrostatic run: the Maxwell capacitance matrix of the two signal nets
// The mesh and field views are numpy archives, so their endpoints (/api/palace/results/mesh/*, /fields/*) are answered
// by setups.results.js from the synthetic data below (the shapes results_view.py returns): a small chip with a qubit,
// a ground plane, a junction sheet, the substrate and the vacuum box, and |E| / |J_s| values peaked at the junction.
//
// EIGEN_DISPLAY / CAP_DISPLAY are the paths the tutorials tell the user to type; setups.results.js rewrites them to the
// temp copies on the way to the backend and writes them back into the answers.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const EIGEN_DISPLAY = 'D:\\Chips\\transmon_palace'
export const CAP_DISPLAY = 'D:\\Chips\\transmon_cap_palace'

export const EIGEN_RESULTS = {
  kind: 'eigenmode',
  modes: [
    { index: 1, f_ghz: 4.8123412, q: 184200 },
    { index: 2, f_ghz: 7.1041276, q: 26310 },
  ],
  junctions: [{ name: 'jj_Q1', key: 'Q1', lj: 1.2e-8 }],
  participation: { jj_Q1: [0.97124, 0.012356] },
  epr: { anharmonicity_mhz: [-200.49, -0.070715], chi_mhz: [[-400.99, -7.5307], [-7.5307, -0.14143]], ej_ghz: { jj_Q1: 13.62 } },
}
const EIGEN_MANIFEST = { kind: 'eigenmode', name: 'transmon', gds: 'design.gds', solver: { n_modes: 2, target_ghz: 4, order: 2 } }

const CAP_RESULTS = {
  kind: 'maxwell',
  unit: 'F',
  nets: ['Q1', 'Q1_2'],
  matrix_F: [
    [84.213e-15, -2.3071e-15],
    [-2.3071e-15, 31.418e-15],
  ],
}
const CAP_MANIFEST = { kind: 'electrostatic', name: 'transmon', gds: 'design.gds', solver: { order: 2 } }

// Writes the two runs (bundle folders with a results/ subfolder) and returns {display path -> real bundle folder}.
export function buildPalaceDemo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qudes-palace-demo-'))
  const folders = {}
  for (const [display, results, manifest] of [
    [EIGEN_DISPLAY, EIGEN_RESULTS, EIGEN_MANIFEST],
    [CAP_DISPLAY, CAP_RESULTS, CAP_MANIFEST],
  ]) {
    const bundle = path.join(root, display.split('\\').pop())
    const res = path.join(bundle, 'results')
    fs.mkdirSync(res, { recursive: true })
    fs.writeFileSync(path.join(res, 'results.json'), JSON.stringify(results, null, 1))
    fs.writeFileSync(path.join(res, 'manifest.json'), JSON.stringify(manifest, null, 1))
    // The views are answered by the mocked endpoints, but the summary says whether they came back.
    fs.mkdirSync(path.join(res, 'view'), { recursive: true })
    fs.writeFileSync(path.join(res, 'view', 'mesh.npz'), '')
    fs.writeFileSync(path.join(res, 'view', 'fields.npz'), '')
    folders[display] = bundle
  }
  return { root, folders }
}

// ------------------------------------------------------------------ synthetic views (the shapes of results_view.py)

const b64 = (typed) => Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength).toString('base64')
const f32 = (a) => b64(new Float32Array(a))
const u32 = (a) => b64(new Uint32Array(a))

// A rectangle in the plane z as an n x n grid of triangles; `value(x, y)` gives the value at each vertex (or none).
function grid(x0, y0, x1, y1, z, n = 24, value = null) {
  const p = []
  const v = []
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n
      const y = y0 + ((y1 - y0) * j) / n
      p.push(x, y, z)
      if (value) v.push(value(x, y))
    }
  }
  const idx = []
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i
      idx.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1)
    }
  }
  return { positions: p, indices: idx, values: v, faces: 2 * n * n }
}

// An axis-aligned box as an outside surface (12 triangles).
function box([x0, y0, z0], [x1, y1, z1]) {
  const p = []
  for (const z of [z0, z1]) for (const y of [y0, y1]) for (const x of [x0, x1]) p.push(x, y, z)
  return { positions: p, indices: [0, 1, 3, 0, 3, 2, 4, 6, 7, 4, 7, 5, 0, 4, 5, 0, 5, 1, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 5, 7, 1, 7, 3] }
}

const BOUNDS = [[-1000, -1000, -500], [1000, 1000, 500]]

// The final mesh of the eigenmode job: groups as mesh/view.py lists them (kind, label), walls split per face (rf.py).
const MESH_GROUPS = [
  { name: 'substrate', dim: 3, count: 61240, kind: 'volume', parent: null, label: 'substrate' },
  { name: 'vacuum', dim: 3, count: 74810, kind: 'volume', parent: null, label: 'vacuum' },
  { name: 'conductor_Q1', dim: 2, count: 2210, kind: 'conductor', parent: null, label: 'Q1' },
  { name: 'conductor_ground', dim: 2, count: 11870, kind: 'conductor', parent: null, label: 'ground' },
  { name: 'junction_Q1', dim: 2, count: 64, kind: 'port', parent: null, label: 'junction Q1' },
  { name: 'substrate___vacuum', dim: 2, count: 3900, kind: 'interface', parent: null, label: 'substrate / vacuum interface' },
  { name: 'wall_zmax', dim: 2, count: 820, kind: 'other', parent: null, label: 'wall_zmax' },
  { name: 'wall_zmin', dim: 2, count: 820, kind: 'other', parent: null, label: 'wall_zmin' },
]
export const MESH_INFO = { points: 24180, tets: 136050, triangles: 19684, lines: 0, is_3d: true, bounds: BOUNDS, groups: MESH_GROUPS }

const asSurface = (name, s) => ({ name, dim: 2, positions: f32(s.positions), indices: u32(s.indices) })
const MESH_SURFACES = {
  substrate: () => box([-1000, -1000, -500], [1000, 1000, 0]),
  vacuum: () => box([-1000, -1000, 0], [1000, 1000, 500]),
  conductor_Q1: () => grid(-230, 15, 230, 105, 0, 8),
  conductor_ground: () => grid(-1000, -1000, 1000, -300, 0, 12),
  junction_Q1: () => grid(-10, -15, 10, 15, 0, 2),
  substrate___vacuum: () => grid(-1000, -1000, 1000, 1000, 0, 4),
  wall_zmax: () => grid(-1000, -1000, 1000, 1000, 500, 4),
  wall_zmin: () => grid(-1000, -1000, 1000, 1000, -500, 4),
}
export function meshSurface(name) {
  const make = MESH_SURFACES[name]
  return make ? asSurface(name, make()) : null
}

// A cut of the volumes `groups` by the plane axis = pos: a coarse triangulated rectangle per volume, with its edges.
export function meshSection(axis, pos, groups) {
  const out = {}
  for (const g of groups) {
    const [z0, z1] = g === 'substrate' ? [-500, 0] : [0, 500]
    const corners = axis === 'z'
      ? [[-1000, -1000, pos], [1000, -1000, pos], [1000, 1000, pos], [-1000, 1000, pos]]
      : axis === 'y'
        ? [[-1000, pos, z0], [1000, pos, z0], [1000, pos, z1], [-1000, pos, z1]]
        : [[pos, -1000, z0], [pos, 1000, z0], [pos, 1000, z1], [pos, -1000, z1]]
    const [a, b, c, d] = corners
    out[g] = {
      triangles: f32([...a, ...b, ...c, ...a, ...c, ...d]),
      lines: f32([...a, ...b, ...b, ...c, ...c, ...d, ...d, ...a, ...a, ...c]),
      cells: 2,
    }
  }
  return { axis, pos, groups: out }
}

// The saved fields of the eigenmode job: two modes, |E| and the electric energy density in the volumes, |E| and the
// surface current on the boundary, and Palace's error indicator.
export const FIELDS_INFO = {
  problem: 'eigenmode',
  cycles: [{ index: 0, label: 'mode 1' }, { index: 1, label: 'mode 2' }],
  volume: ['E', 'U_e'],
  boundary: ['E', 'J_s'],
  indicator: true,
  labels: { E: '|E|', U_e: 'electric energy density', J_s: '|J_s| (surface current)' },
  boundary_groups: [
    { name: 'conductor_Q1', attribute: 3, faces: 2210 },
    { name: 'conductor_ground', attribute: 4, faces: 11870 },
    { name: 'junction_Q1', attribute: 5, faces: 64 },
    { name: 'wall_zmax', attribute: 7, faces: 820 },
  ],
  bounds: BOUNDS,
  ranges: { E: [2.1e-4, 118.6], U_e: [1.3e-9, 6.2e-2], J_s: [3.4e-5, 41.2], indicator: [1.1e-7, 3.8e-3] },
  volume_groups: [{ name: 'substrate', attribute: 1 }, { name: 'vacuum', attribute: 2 }],
}

// A field peaked at the junction (mode 1, the qubit) or along the feed side (mode 2), falling off with the distance.
function fieldValue(cycle, quantity) {
  const top = FIELDS_INFO.ranges[quantity]?.[1] ?? 1
  const [cx, cy, w] = cycle === 0 ? [0, 0, 60] : [-600, -300, 260]
  return (x, y) => {
    const r2 = (x - cx) ** 2 + (y - cy) ** 2
    return Math.max(top * Math.exp(-r2 / (2 * w * w)) + top * 1e-5, top * 1e-6)
  }
}
const FIELD_SURFACES = {
  conductor_Q1: (v) => grid(-230, 15, 230, 105, 0, 16, v),
  conductor_ground: (v) => grid(-1000, -1000, 1000, -300, 0, 24, v),
  junction_Q1: (v) => grid(-10, -15, 10, 15, 0, 2, v),
  wall_zmax: (v) => grid(-1000, -1000, 1000, 1000, 500, 8, (x, y) => v(x, y) * 1e-3),
}
export function fieldSurface(cycle, quantity, names) {
  const v = fieldValue(cycle, quantity)
  const groups = {}
  for (const name of names) {
    const make = FIELD_SURFACES[name]
    if (!make) continue
    const s = make(v)
    groups[name] = { positions: f32(s.positions), indices: u32(s.indices), values: f32(s.values), faces: s.faces }
  }
  return { groups }
}
export function fieldSection(cycle, quantity, axis, pos) {
  const v = fieldValue(cycle, quantity === 'indicator' ? 'indicator' : quantity)
  let s
  if (axis === 'z') s = grid(-1000, -1000, 1000, 1000, pos, 30, v)
  else {
    // a vertical cut: the in-plane coordinate along the other lateral axis, z up; the value of the surface below
    const g = grid(-1000, -500, 1000, 500, 0, 30)
    const p = g.positions
    const pts = []
    const vals = []
    for (let k = 0; k < p.length; k += 3) {
      const along = p[k]
      const z = p[k + 1]
      const point = axis === 'y' ? [along, pos, z] : [pos, along, z]
      pts.push(...point)
      vals.push(v(point[0], point[1]) * Math.exp(-Math.abs(z) / 200))
    }
    s = { positions: pts, indices: g.indices, values: vals }
  }
  // The section is a triangle soup: every triangle's corners, and their values.
  const tri = []
  const val = []
  for (const i of s.indices) {
    tri.push(s.positions[3 * i], s.positions[3 * i + 1], s.positions[3 * i + 2])
    val.push(s.values[i])
  }
  return { triangles: f32(tri), lines: f32([]), values: f32(val), cells: s.indices.length / 3 }
}
