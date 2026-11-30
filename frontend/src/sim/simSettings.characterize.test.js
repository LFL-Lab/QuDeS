// Characterization of the settings pipeline: what defaults, migrations, merging, validation and normalization give for
// a spread of inputs, pinned as snapshots. The normalized settings are what gets saved and sent to the backend, so any
// change in them shows up here. Row keys come from Date.now / Math.random: both are fixed for the run.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ALL_TABS } from './simSchema.js'
import {
  SETTINGS_VERSION,
  defaultSettings,
  designContext,
  mergeSettings,
  migrateSettings,
  newSetup,
  normalizeSettings,
  portsOnlyChange,
  setupErrors,
  setupFields,
  setupsOf,
  tabFields,
  validateAll,
  validateTab,
} from './simSettings.js'

const DESIGN = {
  units: 'mm',
  chips: [{ name: 'main', material: 'sapphire' }],
  layers: [1, 2, 7],
  components: [
    { name: 'Q1', pins: [{ name: 'readout', middle: [1.25, -0.5], normal: [0, -1], width: 0.01, gap: 0.006 }] },
    { name: 'CPW', pins: [{ name: 'start', middle: [-2, 0], normal: [-1, 0], width: 0.015, gap: 0.009 }] },
  ],
  jj_points: [
    { name: 'J1', kind: 'single' },
    { name: 'S1', kind: 'squid_sym' },
    { name: 'S2', kind: 'squid_asym' },
  ],
}
const STACK_DESIGN = {
  ...DESIGN,
  stack: {
    whole: true,
    chips: [
      { id: 'c0', label: 'Bottom', index: 0, flipped: false, thickness: 0.5, z_face: 0, layers: { 1: 1 } },
      { id: 'c1', label: 'Top', index: 1, flipped: true, thickness: 0.2, z_face: 0.01, material: 'sapphire', layers: { 1: 1001 } },
    ],
  },
  layers: [1, 1001],
}

let tick = 0
beforeAll(() => {
  vi.spyOn(Date, 'now').mockImplementation(() => 1700000000000 + tick++)
  let r = 0
  vi.spyOn(Math, 'random').mockImplementation(() => {
    r = (r * 9301 + 49297) % 233280
    return r / 233280
  })
})
afterAll(() => vi.restoreAllMocks())

const ctxOf = (design, path = 'D:/x/chip.py') => designContext(design, path)
// designContext holds a function (toUm): snapshot its results instead.
const plainCtx = (ctx) => ({ ...ctx, toUm: [0, 1, 0.0123456789, -2].map(ctx.toUm) })

// A settings object with something odd in nearly every field: number strings, blanks, junk, extra setups.
function edited(base) {
  const s = structuredClone(base)
  s.model.substrate_thickness = '500'
  s.model.vacuum_above = ''
  s.model.margin_x = 'abc'
  s.model.junction_layer = '14.5'
  s.model.layers = s.model.layers.map((r, i) => ({ ...r, thickness: i === 0 ? '0' : i === 1 ? 0 : '120', elevation: i ? '' : '1e-3' }))
  s.model.xsec_x1 = '0.1'
  s.model.xsec_y1 = 0
  s.model.xsec_x2 = '1'
  s.model.xsec_y2 = ''
  s.q3d.max_passes = '20'
  s.q3d.min_passes = '30'
  s.q3d.more_setups = [{ setup_name: 'Setup2', adaptive_freq: '7', max_passes: '', percent_error: 'x', solution_order: 'High' }]
  s.drivenmodal.sweeps = [
    { key: 'a', name: 'Sweep1', sweep_type: 'Discrete', start: '9', stop: '4', points: '20000', save_fields: true },
    { key: 'b', name: 'Sweep1', sweep_type: 'Interpolating', start: '', stop: '8', points: '6000' },
  ]
  s.drivenmodal.more_setups = [
    { setup_name: 'Setup1', solution_freq: '6', sweeps: [{ key: 'c', name: 'S', start: '1', stop: '2', points: 'nan' }] },
    { setup_name: 'Fast', solution_freq: '', sweeps: null },
  ]
  s.drivenmodal.ports = [{ key: 'p', name: 'P1', x: '1', y: '-0', direction: '+y', width: '10', gap: '', impedance: '50' }]
  s.driventerminal.ports_only = true
  s.maxwell.solution_type = 'Transient'
  s.maxwell.excitations = [{ key: 'e', name: 'E1', kind: 'voltage', target: 'metal_L1', value: '2 V' }]
  s.eigenmode.run_epr = false
  s.eigenmode.mesh_metal = '3'
  s.palace_driven.min_ghz = '9'
  s.palace_driven.max_ghz = '8'
  s.palace_driven.step_ghz = '5'
  s.mesh.freq_ghz = ''
  s.mesh.edge_cells = '0.1'
  return s
}

describe('settings pipeline characterization', () => {
  it('design context and defaults', () => {
    for (const design of [DESIGN, STACK_DESIGN, {}, { units: 'um', layers: [3] }]) {
      const ctx = ctxOf(design)
      expect(plainCtx(ctx)).toMatchSnapshot()
      expect(defaultSettings(ctx)).toMatchSnapshot()
    }
  })

  it('normalizeSettings', () => {
    const ctx = ctxOf(DESIGN)
    const d = defaultSettings(ctx)
    expect(normalizeSettings(d)).toMatchSnapshot()
    const e = edited(d)
    expect(normalizeSettings(e)).toMatchSnapshot()
    for (const [material, editedProps] of [['custom', false], ['silicon', true], ['sapphire', false], ['nothing', false]]) {
      const s = structuredClone(e)
      s.model.substrate_material = material
      s.model.substrate_props_edited = editedProps
      s.model.substrate_permittivity = '9.9'
      s.model.substrate_loss_tangent = ''
      s.model.simulator = 'palace'
      s.model.build_sim = material === 'custom' ? 'eigenmode' : 'nope'
      expect(normalizeSettings(s)).toMatchSnapshot()
    }
    const stack = defaultSettings(ctxOf(STACK_DESIGN))
    expect(normalizeSettings(stack)).toMatchSnapshot()
  })

  it('validation', () => {
    const d = defaultSettings(ctxOf(DESIGN))
    expect(validateAll(d)).toMatchSnapshot()
    const e = edited(d)
    const errors = validateAll(e)
    expect(errors).toMatchSnapshot()
    const dm = ALL_TABS.find((t) => t.key === 'drivenmodal')
    expect([0, 1, 2, 3].map((i) => setupErrors(errors.drivenmodal, i))).toMatchSnapshot()
    expect(validateTab(dm, { ...e.drivenmodal, sweeps: undefined })).toMatchSnapshot()
  })

  it('setups', () => {
    const e = edited(defaultSettings(ctxOf(DESIGN)))
    for (const key of ['q3d', 'drivenmodal', 'driventerminal', 'maxwell', 'model']) {
      const tab = ALL_TABS.find((t) => t.key === key)
      const all = setupsOf(tab, e[key])
      expect(all).toMatchSnapshot()
      expect(newSetup(tab, e[key], all[all.length - 1])).toMatchSnapshot()
      expect(all.map((_, i) => [portsOnlyChange(tab, e[key], i, true), portsOnlyChange(tab, e[key], i, false)])).toMatchSnapshot()
    }
  })

  it('the fields of every tab', () => {
    expect(ALL_TABS.map((t) => [t.key, tabFields(t).map((f) => f.key), setupFields(t).map((f) => f.key)])).toMatchSnapshot()
  })

  it('keeps unknown stored keys and merges stored settings of odd shapes', () => {
    const ctx = ctxOf(DESIGN)
    const d = defaultSettings(ctx)
    const old = {
      model: {
        substrate_thickness: 500, margin_xy: 12, vacuum_above: 700, vacuum_below: '1200', palace_sim: 'palace_driven',
        layers: [{ key: '1', layer: 1, model: 'sheet', thickness: 150 }, { key: '2', layer: 2, model: 'solid' }, { key: '7', layer: 7, thickness: '80' }],
        build_sim: 'drivenmodal', run_on: 'hpc', simulator: 'ansys', substrate_material: 'gone',
      },
      q3d: { solution_order: 'High', percent_error: '0.5', max_passes: 16, enabled: true },
      drivenmodal: {
        junction_mode: 'rlc', sweep_type: 'Fast', sweep_start: 3, sweep_points: 11, save_fields: 1, solution_freq: '5',
        max_delta_s: 0.02, max_passes: 12, basis_order: '1', interp_tol: 0.5,
        more_setups: [{ solution_freq: 5, max_passes: '13', min_converged: 1 }, null, 'x'],
      },
      driventerminal: { solution_freq: 5, min_converged: '1' },
      eigenmode: { max_passes: 15, min_converged: 2, basis_order: '2', box_boundary: 'radiation' },
      palace_electrostatic: { mesh_min_um: 2, padding_factor: 3, mesh_max_um: 90, order: 3 },
      palace_driven: { use_mesh_rules: true, mesh_max_um: 70 },
      palace_mode: { mesh_min_um: 0.5 },
      mesh: { mesh_min_um: 4 },
    }
    for (const version of [undefined, SETTINGS_VERSION]) {
      const migrated = migrateSettings(structuredClone(old), version)
      expect(migrated).toEqual(old)
      expect(mergeSettings(d, migrated)).toMatchSnapshot(`merged at version ${version}`)
    }
    expect(migrateSettings(null, 1)).toBe(null)
    expect(migrateSettings('x', 1)).toBe('x')
    expect(migrateSettings({}, 1)).toMatchSnapshot()
    expect(mergeSettings(d, null)).toEqual({ ...d, _inherited: expect.any(Object) })
    expect(mergeSettings(d, { model: 'x', q3d: { more_setups: [{ solution_order: 'nope' }, 1] }, drivenmodal: { sweeps: 'x', ports: [null, { name: 'A' }] } }))
      .toMatchSnapshot()
  })
})
