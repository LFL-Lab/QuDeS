import { describe, expect, it } from 'vitest'
import { SIM_TABS } from './simSchema.js'
import {
  buildSim,
  defaultSettings,
  designContext,
  mergeSettings,
  normalizeSettings,
  portFromPin,
  validateAll,
  validateTab,
} from './simSettings.js'

const DESIGN = {
  units: 'mm',
  chips: [{ name: 'main', bounds: [-1, -1, 1, 1], material: 'sapphire', size_z: -0.43, sample_holder_top: 0.89 }],
  layers: [1, 2],
  components: [
    {
      name: 'Q1',
      pins: [{ name: 'readout', middle: [0.5, -0.25], normal: [0, -1], width: 0.01, gap: 0.006 }],
    },
  ],
  shapes: [
    { id: 0, component: 'Q1', element: 'pad', kind: 'poly', helper: false },
    { id: 1, component: 'Q1', element: 'rect_jj', kind: 'junction', helper: false },
  ],
  // Drawn junctions: a single one and an asymmetric SQUID.
  jj_points: [
    { id: 'p1', name: 'JJ1', wire: 'w1', kind: 'single' },
    { id: 'p2', name: 'SQ', wire: 'w1', kind: 'squid_asym' },
  ],
}

const tab = (key) => SIM_TABS.find((t) => t.key === key)
const ctx = () => designContext(DESIGN, 'D:\\designs\\my_chip.py')

describe('defaults from the design', () => {
  it('uses only plain geometry: script name, chip material, layers, junction shapes', () => {
    const s = defaultSettings(ctx())
    expect(s.model.project_name).toBe('my_chip')
    expect(s.model.substrate_material).toBe('sapphire')
    // not the Metal chip's size_z (-0.43 mm here): without the Design tab's thickness it is empty, for the user to type
    expect(s.model.substrate_thickness).toBe('')
    expect(s.model.vacuum_above).toBe(1000) // not the Metal chip's sample_holder_top (0.89 mm)
    expect(s.model.vacuum_below).toBe(1000)
    expect(s.model.layers.map((r) => [r.layer, r.name, r.include])).toEqual([
      [1, 'metal_L1', true],
      [2, 'metal_L2', true],
    ])
    // Only drawn junctions (not Qiskit Metal's rect_jj); an asymmetric SQUID has two rows.
    expect(s.model.junctions.map((r) => r.key)).toEqual(['jj/JJ1', 'jj/SQ/a', 'jj/SQ/b'])
    expect(s.model.junctions[0]).toMatchObject({ label: 'JJ1', lj: '10nH' })
    const sym = designContext({ ...DESIGN, jj_points: [{ id: 'p2', name: 'SQ', wire: 'w1', kind: 'squid_sym' }] })
    expect(sym.junctions).toEqual([{ key: 'jj/SQ', label: 'SQ (symmetric SQUID: each junction)' }])
  })

  it('has a tab per simulation, all valid out of the box but the process thicknesses, which the user types', () => {
    const s = defaultSettings(ctx())
    expect(Object.keys(s)).toEqual(['model', 'maxwell', 'q3d', 'q2d', 'eigenmode', 'drivenmodal', 'driventerminal', 'palace_electrostatic', 'palace_magnetostatic', 'palace_eigenmode', 'palace_driven', 'palace_transient', 'palace_mode', 'mesh'])
    const { model, ...rest } = validateAll(s)
    expect(model).toEqual({ substrate_thickness: 'Required', 'layers.1.thickness': 'Required', 'layers.2.thickness': 'Required' })
    for (const key of Object.keys(rest)) expect(rest[key]).toEqual({})
    // typed (illustrative values): nothing left
    const typed = { ...s, model: { ...s.model, substrate_thickness: 430, layers: s.model.layers.map((r) => ({ ...r, thickness: 150 })) } }
    expect(validateAll(typed).model).toEqual({})
  })
})

describe('mergeSettings', () => {
  it('keeps stored values and follows the current design for layer rows', () => {
    const stored = defaultSettings(ctx())
    stored.q3d.max_passes = '22'
    stored.model.layers[1].thickness = '150'
    stored.model.layers.push({ key: '9', layer: 9, name: 'gone' }) // layer no longer in design

    const nextDesign = { ...DESIGN, layers: [2, 3] }
    const merged = mergeSettings(defaultSettings(designContext(nextDesign, 'x.py')), stored)
    expect(merged.q3d.max_passes).toBe('22')
    expect(merged.model.layers.map((r) => r.layer)).toEqual([2, 3])
    expect(merged.model.layers[0].thickness).toBe('150')
  })

  it('drops select values that are no longer options', () => {
    const merged = mergeSettings(defaultSettings(ctx()), { q3d: { solution_order: 'Ultra' } })
    expect(merged.q3d.solution_order).toBe('Higher')
  })
})

describe('validation', () => {
  it('flags bad numbers, pass counts and sweep ranges', () => {
    const d = defaultSettings(ctx()).drivenmodal
    const [sw] = d.sweeps
    const v = { ...d, max_passes: '3', min_passes: '5', sweeps: [{ ...sw, start: '9', points: '2.5' }] }
    const errors = validateTab(tab('drivenmodal'), v)
    expect(errors.min_passes).toMatch(/maximum/)
    expect(errors[`sweeps.${sw.key}.stop`]).toMatch(/above start/)
    expect(errors[`sweeps.${sw.key}.points`]).toBe('Whole number')
  })

  it('a substrate thickness of zero is flagged, a small positive one is not', () => {
    const model = tab('model')
    const base = defaultSettings(ctx()).model
    expect(validateTab(model, { ...base, substrate_thickness: '0' }).substrate_thickness).toBeDefined()
    expect(validateTab(model, { ...base, substrate_thickness: '0.001' }).substrate_thickness).toBeUndefined()
  })

  it('driven modal: one sweep to start, several allowed, at most 25k points in total', () => {
    const d = defaultSettings(ctx()).drivenmodal
    expect(d.sweeps).toHaveLength(1)
    expect(d.sweeps[0]).toMatchObject({ name: 'Sweep1', sweep_type: 'Interpolating', start: 4, stop: 8, points: 401 })
    const two = [{ ...d.sweeps[0], points: 12500 }, { ...d.sweeps[0], key: 'b', name: 'Sweep2', points: 12500 }]
    expect(validateTab(tab('drivenmodal'), { ...d, sweeps: two }).sweeps).toBeUndefined()
    const over = [...two, { ...d.sweeps[0], key: 'c', name: 'Sweep3', points: 2 }]
    expect(validateTab(tab('drivenmodal'), { ...d, sweeps: over }).sweeps).toMatch(/25,000/)
    // Interpolation tolerance / max solutions: shared, shown while any sweep interpolates.
    const noInterp = { ...d, sweeps: [{ ...d.sweeps[0], sweep_type: 'Discrete' }], interp_tol: '' }
    expect(validateTab(tab('drivenmodal'), noInterp).interp_tol).toBeUndefined()
    expect(validateTab(tab('drivenmodal'), { ...d, interp_tol: '' }).interp_tol).toBe('Required')
  })

  it('ignores fields that are hidden by other choices', () => {
    const v = { ...defaultSettings(ctx()).maxwell, solution_type: 'Magnetostatic', stop_time: '' }
    expect(validateTab(tab('maxwell'), v).stop_time).toBeUndefined()
  })

  it('checks junction values carry units, per row', () => {
    const s = defaultSettings(ctx())
    s.model.junctions[0].lj = 'ten'
    expect(validateTab(tab('model'), s.model)['junctions.jj/JJ1.lj']).toMatch(/units/)
  })
})

it('normalizeSettings types numbers and fills substrate properties', () => {
  const s = defaultSettings(ctx())
  s.eigenmode.n_modes = '6'
  const n = normalizeSettings(s)
  expect(n.eigenmode.n_modes).toBe(6)
  expect(n.eigenmode.mesh_metal).toBeNull()
  expect(n.model.substrate_permittivity).toBe(10)
})

it('portFromPin places the port at the trace end, facing along the pin normal', () => {
  const pin = ctx().pins[0]
  expect(portFromPin(pin, 0)).toEqual({
    name: 'Port1_Q1_readout',
    x: 0.5,
    y: -0.25,
    direction: '-y',
    width: 10,
    gap: 6,
    impedance: 50,
  })
})

describe('substrate defaults', () => {
  it('silicon becomes cryo_silicon with eps 11.45 and tan d 1e-7', () => {
    const s = defaultSettings(designContext({ ...DESIGN, chips: [{ ...DESIGN.chips[0], material: 'silicon' }] }, 'x.py'))
    const n = normalizeSettings(s)
    expect(n.model.substrate_material).toBe('silicon')
    expect(n.model.substrate_aedt_material).toBe('cryo_silicon')
    expect(n.model.substrate_permittivity).toBe(11.45)
    expect(n.model.substrate_loss_tangent).toBe(1e-7)
  })
})

describe('Q3D defaults', () => {
  it("are Higher order with Q3D's own 1 %, 10 passes, 1 converged pass", () => {
    const q = defaultSettings(ctx()).q3d
    expect(q).toMatchObject({ solution_order: 'Higher', percent_error: 1, max_passes: 10, min_converged: 1 })
  })
})

describe('vacuum box margins', () => {
  it('default x and y margins to 0 and 1000 um of vacuum above and below; typed values stay', () => {
    const d = defaultSettings(ctx())
    expect(d.model).toMatchObject({ margin_x: 0, margin_y: 0, vacuum_above: 1000, vacuum_below: 1000 })
    const typed = mergeSettings(d, { model: { vacuum_above: 500, vacuum_below: 2000 } })
    expect(typed.model).toMatchObject({ vacuum_above: 500, vacuum_below: 2000 })
  })
})

describe('substrate material editor', () => {
  const tabModel = () => defaultSettings(ctx())

  it('locked by default: normalize uses the preset (null = keep AEDT library value)', () => {
    const s = tabModel()
    s.model.substrate_material = 'silicon'
    s.model.substrate_permittivity = '99' // ignored while locked
    const m = normalizeSettings(s).model
    expect(m).toMatchObject({
      substrate_permittivity: 11.45,
      substrate_loss_tangent: 1e-7,
      substrate_mass_density: 2330,
      substrate_aedt_material: 'cryo_silicon',
    })
    s.model.substrate_material = 'sapphire'
    expect(normalizeSettings(s).model.substrate_mass_density).toBeNull()
  })

  it('edited values are used and validated', () => {
    const s = tabModel()
    Object.assign(s.model, { substrate_material: 'silicon', substrate_props_edited: true,
      substrate_permittivity: '11.7', substrate_loss_tangent: '2e-6', substrate_conductivity: '', substrate_mass_density: '2330', substrate_thermal_conductivity: '' })
    const m = normalizeSettings(s).model
    expect(m.substrate_permittivity).toBe(11.7)
    expect(m.substrate_loss_tangent).toBe(2e-6)
    expect(m.substrate_conductivity).toBeNull()
    s.model.substrate_permittivity = '0.5'
    expect(validateTab(tab('model'), s.model).substrate_permittivity).toBe('Min 1')
  })
})

describe('one simulation per build', () => {
  const SIMS = ['maxwell', 'q3d', 'eigenmode', 'drivenmodal']

  it('defaults to Q3D only', () => {
    const d = defaultSettings(ctx())
    expect(buildSim(d)).toBe('q3d')
    expect(SIMS.filter((k) => normalizeSettings(d)[k].enabled)).toEqual(['q3d'])
  })

  it('settings without build_sim fall back to their enabled flags (Q3D preferred)', () => {
    const d = defaultSettings(ctx())
    const all = { maxwell: { enabled: true }, q3d: { enabled: true }, eigenmode: { enabled: true }, drivenmodal: { enabled: true } }
    expect(buildSim(mergeSettings(d, all))).toBe('q3d')
    const noQ3d = { q3d: { enabled: false }, eigenmode: { enabled: true }, drivenmodal: { enabled: true } }
    expect(buildSim(mergeSettings(d, noQ3d))).toBe('eigenmode')
    // Stale in-memory settings (no build_sim, all flags on) still resolve to one.
    expect(SIMS.filter((k) => normalizeSettings({ ...d, ...all, model: { ...d.model, build_sim: undefined } })[k].enabled)).toEqual(['q3d'])
  })

  it('an explicit choice wins and is the only one built', () => {
    const d = defaultSettings(ctx())
    const s = { ...d, model: { ...d.model, build_sim: 'drivenmodal' } }
    expect(buildSim(mergeSettings(d, s))).toBe('drivenmodal')
    expect(SIMS.filter((k) => normalizeSettings(s)[k].enabled)).toEqual(['drivenmodal'])
  })
})
