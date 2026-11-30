// Start-state presets of the Modules quantization tutorials (src/tutorials/content/modules-quantization.js).
//
// The LOM, EPR and Black-box modules read FINISHED simulations from a results folder. There is no AEDT or Palace on the
// automation machine, so `buildQuantDemo` writes a small results folder with the file formats the real runs produce
// (backend/services/quantum/sources.py, epr.py, admittance/analysis.py):
//
//   transmon_chip.aedt                                   a stub project (EPR: "read the participations")
//   q3d/Q3DDesign1_capacitance.txt + _circuit.json       a Q3D matrix export with the build's junction hints
//   q3d/hand_export_capacitance.txt                      a Q3D export made by hand: no junction hints
//   palace/eigen_q1/{manifest.json, results/...}         a Palace eigenmode run (modes, Q, signed participations)
//   palace/driven_q1/{manifest.json, results/...}        a Palace driven run with "Junctions as ports" (+ Touchstone)
//   hfss/readout_q1.s2p                                  a plain Touchstone file (HFSS driven, junction as port 1)
//
// The Touchstone data are those of a lumped circuit (a transmon with its junction as a port, coupled to a lambda/4-like
// LC resonator that a capacitor couples to a 50 ohm feed, port 2), written here.
//
// What is real and what is mocked: scanning the folder, loading each result and every Analyze run go to the REAL
// backend. Paths are shown as DISPLAY_DIR (what the tutorials tell the user to type) and rewritten to the scratch folder
// on the way in and back on the way out. Mocked, because they need AEDT or a desktop: the native folder / file dialogs
// and the AEDT participation read of an .aedt project (its setups and the background job, which "writes" the
// *_epr.json the real job would write).
//
//   modq-demo        the results folder exists; nothing is remembered by the pages
//   modq-folder      the Modules pages already remember the results folder (they list its results at once)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DISPLAY_DIR = 'D:\\Chips\\transmon_chip'

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf-8')
}
const writeJson = (file, data) => write(file, JSON.stringify(data, null, 1))

// ------------------------------------------------------------------ capacitance (LOM)

const NETS = ['ground_main_plane', 'Q1_pad_bot', 'Q1_pad_top', 'R1_claw']
// Maxwell matrix (fF) with the ground plane as a net of its own, as Q3D exports it without a ground net
const CAP = [
  [402.6, -61.2, -58.9, -38.1],
  [-61.2, 92.4, -30.1, -1.1],
  [-58.9, -30.1, 95.3, -6.3],
  [-38.1, -1.1, -6.3, 45.5],
]

function q3dExport(nets, cap) {
  const fmt = (v) => v.toExponential(6).toUpperCase()
  return [
    'Setup1:LastAdaptive',
    'Problem Type:  C',
    'C Units:fF, G Units:mSie',
    '',
    'Capacitance Matrix',
    '\t' + nets.join('\t') + '\t',
    ...nets.map((n, i) => n + '\t' + cap[i].map(fmt).join('\t')),
    '',
  ].join('\n')
}

// ------------------------------------------------------------------ eigenmode (EPR)

const EIGEN_MODES = [
  { index: 1, f_ghz: 5.0312, q: 1.92e6 },
  { index: 2, f_ghz: 7.1408, q: 6.2e3 },
  { index: 3, f_ghz: 9.8741, q: 4.1e4 },
]
const EIGEN_P = [-0.9712, 0.0121, 0.0009]

function hfssEpr(aedt) {
  return {
    format: 'qudes-epr', version: 1, project: aedt, design: 'EigenmodeDesign1', setup: 'Setup1',
    variation: '0', created_at: Date.now() / 1000,
    modes: [{ f_ghz: 5.0287, q: 2.04e6 }, { f_ghz: 7.1392, q: 6.4e3 }, { f_ghz: 9.8712, q: 3.9e4 }],
    junctions: [{ name: 'jj1', lj_h: 12e-9, cj_f: 0.0 }],
    p: [[0.9603], [0.0118], [0.0008]],
    s: [[-1.0], [1.0], [1.0]],
    // U_E and U_H of each mode (J): the field holds (U_E - U_H) / U_E of the inductive energy in the junction
    energy: [{ u_e: 1.0e-24, u_h: 3.1e-26 }, { u_e: 1.0e-24, u_h: 9.88e-25 }, { u_e: 1.0e-24, u_h: 9.99e-25 }],
    pyepr_data: '',
  }
}

// ------------------------------------------------------------------ driven (Black-box)

const CQ = 80e-15
const CG = 5e-15
const CR = 400e-15
const CK = 10e-15
const LR = 1.2e-9

// complex numbers as [re, im]
const add = (a, b) => [a[0] + b[0], a[1] + b[1]]
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]]
const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]]
const div = (a, b) => {
  const d = b[0] * b[0] + b[1] * b[1]
  return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]
}
const sc = (k, a) => [k * a[0], k * a[1]]

// The two-port S-matrix (50 ohm) of the circuit at f (Hz): qubit node = port 1, feed node = port 2, the resonator node
// eliminated (Kron reduction of the nodal admittance matrix).
function sAt(f) {
  const w = 2 * Math.PI * f
  const jw = (c) => [0, w * c]
  // nodes: 0 qubit, 1 resonator, 2 feed
  const y00 = add(jw(CQ), jw(CG))
  const y01 = sc(-1, jw(CG))
  const y11 = add(add(add(jw(CR), jw(CG)), jw(CK)), div([1, 0], [0, w * LR]))
  const y12 = sc(-1, jw(CK))
  const y22 = jw(CK)
  // Y' = Y_kk - Y_k1 Y_1k / Y_11 for k in {0, 2}
  const a = sub(y00, div(mul(y01, y01), y11))
  const b = sub([0, 0], div(mul(y01, y12), y11))
  const d = sub(y22, div(mul(y12, y12), y11))
  // S = (I - Z0 Y)(I + Z0 Y)^-1
  const z = 50
  const m = [[add([1, 0], sc(z, a)), sc(z, b)], [sc(z, b), add([1, 0], sc(z, d))]]
  const n = [[sub([1, 0], sc(z, a)), sc(-z, b)], [sc(-z, b), sub([1, 0], sc(z, d))]]
  const det = sub(mul(m[0][0], m[1][1]), mul(m[0][1], m[1][0]))
  const inv = [[div(m[1][1], det), div(sc(-1, m[0][1]), det)], [div(sc(-1, m[1][0]), det), div(m[0][0], det)]]
  const s = (i, k) => add(mul(n[i][0], inv[0][k]), mul(n[i][1], inv[1][k]))
  return [s(0, 0), s(1, 0), s(0, 1), s(1, 1)] // Touchstone 1 order: S11 S21 S12 S22
}

// junctionFirst: the junction is port 1 (an HFSS export set up that way); else port 2, after the feed (Palace puts the
// junction ports after the other ports)
function touchstone({ fStart = 4e9, fStop = 9e9, n = 5001, junctionFirst = true } = {}) {
  const lines = [junctionFirst ? '! Junction Q1 as port 1, feedline as port 2' : '! Feedline as port 1, junction Q1 as port 2', '# Hz S RI R 50']
  for (let i = 0; i < n; i++) {
    const f = fStart + ((fStop - fStart) * i) / (n - 1)
    const [s11, s21, s12, s22] = sAt(f)
    const s = junctionFirst ? [s11, s21, s12, s22] : [s22, s12, s21, s11]
    lines.push([f.toFixed(0), ...s.flatMap((c) => [c[0].toExponential(9), c[1].toExponential(9)])].join(' '))
  }
  return lines.join('\n') + '\n'
}

// ------------------------------------------------------------------ the folder

/** Writes the demo results folder; returns { dir, aedt, eprFile }. */
export function buildQuantDemo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qudes-modq-'))
  const aedt = path.join(dir, 'transmon_chip.aedt')
  write(aedt, "$begin 'AnsoftProject'\n$end 'AnsoftProject'\n")

  write(path.join(dir, 'q3d', 'Q3DDesign1_capacitance.txt'), q3dExport(NETS, CAP))
  writeJson(path.join(dir, 'q3d', 'Q3DDesign1_circuit.json'), {
    nets: NETS,
    junctions: [{ name: 'Q1_jj', a: 'Q1_pad_bot', b: 'Q1_pad_top', lj: '12nH', cj: '0fF' }],
  })
  // a two-pad qubit exported by hand from Q3D (no circuit hints next to it)
  write(path.join(dir, 'q3d', 'hand_export_capacitance.txt'), q3dExport(NETS.slice(0, 3), [
    [341.2, -61.2, -58.9],
    [-61.2, 92.4, -30.1],
    [-58.9, -30.1, 95.3],
  ]))

  const eig = path.join(dir, 'palace', 'eigen_q1')
  writeJson(path.join(eig, 'manifest.json'), { name: 'transmon_chip', kind: 'eigenmode' })
  writeJson(path.join(eig, 'results', 'results.json'), {
    kind: 'eigenmode',
    modes: EIGEN_MODES,
    junctions: [{ name: 'Q1_jj', key: 'Q1/jj', lj: '12nH' }],
    participation: { Q1_jj: EIGEN_P },
  })
  writeJson(path.join(eig, 'results', 'mesh_tags.json'), {
    junction_Q1_jj: [3, 7, { kind: 'junction', name: 'Q1_jj', lj: '12nH', cj: '2fF' }],
  })

  const drv = path.join(dir, 'palace', 'driven_q1')
  writeJson(path.join(drv, 'manifest.json'), { name: 'transmon_chip', kind: 'driven' })
  writeJson(path.join(drv, 'results', 'results.json'), {
    kind: 'driven',
    touchstone: 'transmon_chip.s2p',
    ports: [
      { name: 'P1_feed', kind: 'lumped' },
      { name: 'Q1_jj', kind: 'junction', lj: '12nH', cj: '2fF' },
    ],
  })
  write(path.join(drv, 'results', 'transmon_chip.s2p'), touchstone({ junctionFirst: false }))
  write(path.join(dir, 'hfss', 'readout_q1.s2p'), touchstone())

  const eprFile = path.join(dir, 'transmon_chip_results', 'EigenmodeDesign1_Setup1_epr.json')
  return { dir, aedt, eprFile }
}

// ------------------------------------------------------------------ routes

const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
// a path as it appears inside JSON text (backslashes escaped)
const inJson = (p) => JSON.stringify(p).slice(1, -1)
const swap = (text, from, to) => text.split(from).join(to)

const EPR_LOG = (demo) => [
  'Starting AEDT (latest) non-graphical ...',
  'AEDT 2025.1 ready',
  '  junction jj1: sheet JJ_rect_Lj_Q1, line JJline1, Lj 12 nH',
  "pyEPR: integrating each mode's fields ...",
  `Wrote ${demo.eprDisplay} (3 modes, 1 junctions) in 184 s`,
]

async function ensure(page, env) {
  if (env.modq) return env.modq
  const demo = buildQuantDemo()
  const ctl = { ...demo, display: DISPLAY_DIR, job: null, eprDisplay: demo.eprFile.replace(demo.dir, DISPLAY_DIR) }
  env.modq = ctl
  const toReal = (text) => swap(text, inJson(DISPLAY_DIR), inJson(ctl.dir))
  const toShown = (text) => swap(text, inJson(ctl.dir), inJson(DISPLAY_DIR))

  // Everything the three modules ask the backend: real, with the scratch folder shown as DISPLAY_DIR.
  const passThrough = async (route) => {
    const req = route.request()
    const body = req.postData()
    const res = await route.fetch(body != null ? { postData: toReal(body) } : undefined)
    const text = await res.text()
    await route.fulfill({ status: res.status(), contentType: res.headers()['content-type'] || 'application/json', body: toShown(text) })
  }

  await page.route(/\/api\/lom\//, passThrough)
  await page.route(/\/api\/modules\//, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname.replace(/^.*\/api\/modules/, '')
    // the first visit looks in the last build's project folder: there was none
    if (p === '/sources/default') return json(route, { folder: null })
    // native dialogs: a user picks the demo folder / the HFSS Touchstone file in it
    if (p === '/sources/pick-folder') return json(route, { folder: DISPLAY_DIR })
    if (p === '/admittance/pick') {
      const res = await page.request.post('/api/modules/admittance/info', { data: { path: path.join(ctl.dir, 'hfss', 'readout_q1.s2p') } })
      return json(route, JSON.parse(toShown(await res.text())), res.status())
    }
    // the AEDT participation read (needs AEDT): its setups and the background job
    if (p === '/epr/aedt/setups') {
      const saved = ctl.job?.status === 'succeeded' ? ctl.eprDisplay : null
      return json(route, {
        path: `${DISPLAY_DIR}\\transmon_chip.aedt`,
        setups: [{ design: 'EigenmodeDesign1', setup: 'Setup1', saved }],
        locked: false,
      })
    }
    if (p === '/epr/aedt/run') {
      ctl.job = { id: 'epr1', status: 'running', polls: 0, started: Date.now() / 1000, log: EPR_LOG(ctl).slice(0, 2) }
      return json(route, view(ctl))
    }
    if (p === '/epr/aedt/job') {
      const j = ctl.job
      if (j?.status === 'running' && ++j.polls >= 3) {
        writeEpr(ctl)
        j.status = 'succeeded'
        j.log = EPR_LOG(ctl)
        j.result = { ok: true, file: ctl.eprDisplay, modes: 3, junctions: ['jj1'] }
      } else if (j?.status === 'running') j.log = EPR_LOG(ctl).slice(0, 2 + j.polls)
      return json(route, j ? view(ctl) : null)
    }
    return passThrough(route)
  })
  return ctl
}

function writeEpr(ctl) {
  write(ctl.eprFile, JSON.stringify(hfssEpr(ctl.aedt), null, 1))
}

function view(ctl) {
  const j = ctl.job
  return {
    id: j.id, action: 'epr_aedt', status: j.status, started_at: j.started,
    finished_at: j.status === 'running' ? null : j.started + 184, elapsed_s: 184,
    paths: { project_dir: DISPLAY_DIR, aedt: `${DISPLAY_DIR}\\transmon_chip.aedt`, results_dir: `${DISPLAY_DIR}\\transmon_chip_results` },
    log: j.log, log_total: j.log.length, result: j.result ?? null,
  }
}

export default {
  'modq-demo': async (page, env) => {
    await ensure(page, env)
  },
  'modq-folder': async (page, env) => {
    await ensure(page, env)
    await page.addInitScript((folder) => {
      try {
        if (!localStorage.getItem('qudes.modules.sourceFolder')) localStorage.setItem('qudes.modules.sourceFolder', folder)
      } catch {
        // storage blocked: the page just asks for the folder
      }
    }, DISPLAY_DIR)
  },
  // the HFSS participations were read before: the *_epr.json is beside the project
  'modq-epr-saved': async (page, env) => {
    const ctl = await ensure(page, env)
    writeEpr(ctl)
  },
}
