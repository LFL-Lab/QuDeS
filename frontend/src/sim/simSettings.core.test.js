// The pure helpers of simSettings.js, beyond simSettings.test.js:
//   designContext -> what the defaults need from the loaded design,
//   defaultSettings / defaultRow -> values per tab,
//   mergeSettings -> stored values over defaults,
//   validateTab / validateAll -> error map per tab,
//   normalizeSettings -> the typed payload sent to the backend,
//   simulatorOf / runOnOf / palaceSim / buildSim -> the build choice.
import { describe, expect, it } from 'vitest'
import { SIM_TABS } from './simSchema.js'
import {
  DEFAULT_SIM,
  SIMULATORS,
  buildSim,
  defaultRow,
  defaultSettings,
  designContext,
  isVisible,
  mergeSettings,
  normalizeSettings,
  palaceSim,
  portFromPin,
  runOnOf,
  simulatorOf,
  tabFields,
  validateAll,
  validateTab,
} from './simSettings.js'

const tab = (key) => SIM_TABS.find((t) => t.key === key)
const DESIGN = {
  units: 'mm',
  chips: [{ name: 'main', material: 'silicon' }],
  layers: [1, 7],
  components: [
    { name: 'Q1', pins: [{ name: 'a', middle: [0.5, 0.25], normal: [1, 0], width: 0.01, gap: 0.006 }] },
    { name: 'R', pins: [] },
    { name: 'NoPins' },
  ],
  jj_points: [
    { name: 'J', kind: 'single' },
    { name: 'S', kind: 'squid_sym' },
    { name: 'A', kind: 'squid_asym' },
    { name: 'K' }, // no kind: a plain junction
  ],
}
const ctx = (design = DESIGN, path = 'D:/x/chip.py') => designContext(design, path)

describe('designContext', () => {
  it('takes the script stem from a Windows or POSIX path, case-insensitive .py', () => {
    expect(designContext({}, 'D:\\a\\b\\My_Chip.PY').scriptStem).toBe('My_Chip')
    expect(designContext({}, '/home/u/chip.py').scriptStem).toBe('chip')
    expect(designContext({}, '').scriptStem).toBe('')
    expect(designContext({}, undefined).scriptStem).toBe('')
  })

  it('an empty / missing design gives an empty context', () => {
    const c = designContext(null, null)
    expect(c).toMatchObject({ chip: null, layers: [], junctions: [], pins: [] })
  })

  it('layers become fixed rows keyed by the layer number', () => {
    expect(ctx().layers).toEqual([
      { key: '1', layer: 1 },
      { key: '7', layer: 7 },
    ])
    expect(ctx().chip).toEqual(DESIGN.chips[0])
  })

  it('junction rows: one per single / symmetric SQUID, two for an asymmetric SQUID', () => {
    expect(ctx().junctions).toEqual([
      { key: 'jj/J', label: 'J' },
      { key: 'jj/S', label: 'S (symmetric SQUID: each junction)' },
      { key: 'jj/A/a', label: 'A · junction A (asymmetric SQUID)' },
      { key: 'jj/A/b', label: 'A · junction B (asymmetric SQUID)' },
      { key: 'jj/K', label: 'K' },
    ])
  })

  it('junction circuits: a row per junction of each simulated circuit, by its full name', () => {
    const circuits = [
      { id: 'c1', name: 'SQ1', simulate: true, junctions: [{ id: 'jj_top', name: 'SQ1_jj_top' }, { id: 'jj_bottom', name: 'SQ1_jj_bottom' }] },
      { id: 'design:JJ1', name: 'JJ1', simulate: false, junctions: [{ id: 'jj', name: 'JJ1_jj' }] },
    ]
    expect(designContext({ jj_circuits: circuits }).junctions).toEqual([
      { key: 'jj/SQ1_jj_top', label: 'SQ1_jj_top (SQ1)' },
      { key: 'jj/SQ1_jj_bottom', label: 'SQ1_jj_bottom (SQ1)' },
    ])
  })

  it('pins: position in mm, width / gap in um, whatever the design units', () => {
    expect(ctx().pins).toEqual([
      { key: 'Q1.a', component: 'Q1', pin: 'a', x: 0.5, y: 0.25, normal: [1, 0], width: 10, gap: 6 },
    ])
    const um = designContext({ ...DESIGN, units: 'um', components: [{ name: 'C', pins: [{ name: 'p', middle: [500, 0], normal: [0, 1], width: 10, gap: 6 }] }] })
    expect(um.pins[0]).toMatchObject({ x: 0.5, y: 0, width: 10, gap: 6 })
  })

  it('toUm converts design units to um (unknown units treated as mm), rounded to 6 digits', () => {
    expect(designContext({ units: 'mm' }).toUm(0.1234567891)).toBe(123.456789)
    expect(designContext({ units: 'nm' }).toUm(1000)).toBe(1)
    expect(designContext({ units: 'cm' }).toUm(1)).toBe(10000)
    expect(designContext({ units: 'm' }).toUm(1)).toBe(1e6)
    expect(designContext({ units: 'furlong' }).toUm(1)).toBe(1000)
    expect(designContext({}).toUm(2)).toBe(2000)
  })
})

describe('defaults', () => {
  it('the model tab starts on Q3D, Ansys, local; Palace eigenmode', () => {
    const m = defaultSettings(ctx()).model
    expect(m).toMatchObject({ build_sim: 'q3d', palace_sim: 'palace_eigenmode', simulator: 'ansys', run_on: 'local' })
    expect(DEFAULT_SIM).toBe('q3d')
    expect(SIMULATORS).toEqual(['ansys', 'palace'])
  })

  it('design-seeded tables get one row per seed; user tables start with defaultRows or empty', () => {
    const s = defaultSettings(ctx())
    expect(s.model.layers.map((r) => r.key)).toEqual(['1', '7'])
    expect(s.model.junctions).toHaveLength(5)
    expect(s.model.junctions[2]).toMatchObject({ key: 'jj/A/a', lj: '10nH', cj: '0fF', rj: '' })
    expect(s.maxwell.excitations).toEqual([])
    expect(s.drivenmodal.ports).toEqual([])
    expect(s.drivenmodal.sweeps).toHaveLength(1)
  })

  it('a fixed-row table keeps readonly seed values (layer, label) as they are', () => {
    const s = defaultSettings(ctx())
    expect(s.model.layers[1]).toMatchObject({ layer: 7, name: 'metal_L7', include: true, model: 'solid', thickness: '' }) // the user's
    expect(s.model.junctions[1].label).toBe('S (symmetric SQUID: each junction)')
  })

  it('tabFields de-duplicates keys shared by exclusive sections (Maxwell setup_name)', () => {
    const keys = tabFields(tab('maxwell')).map((f) => f.key)
    expect(keys.filter((k) => k === 'setup_name')).toHaveLength(1)
    expect(keys).toContain('stop_time')
  })

  it('every default tab validates clean, also with no design loaded - but the substrate thickness (the user types it)', () => {
    const all = validateAll(defaultSettings(designContext(null, null)))
    const { model, ...rest } = all
    expect(model).toEqual({ substrate_thickness: 'Required' }) // no design, no thickness of the app's own
    for (const errs of Object.values(rest)) expect(errs).toEqual({})
    // the Design tab's thickness fills it
    const withChip = defaultSettings({ ...designContext(null, null), chip: { design_thickness_mm: 0.43 } })
    expect(validateAll(withChip).model).toEqual({})
  })

  it('a 3D-solid layer needs its thickness typed; a 2D sheet needs none', () => {
    const s = defaultSettings({ ...ctx(), chip: { design_thickness_mm: 0.43 } })
    const errs = validateAll(s).model
    expect(Object.keys(errs).filter((k) => k.endsWith('.thickness'))).toEqual(s.model.layers.map((r) => `layers.${r.key}.thickness`))
    const typed = { ...s, model: { ...s.model, layers: s.model.layers.map((r, i) => (i === 0 ? { ...r, model: 'sheet' } : { ...r, thickness: 150 })) } }
    expect(validateAll(typed).model).toEqual({})
  })
})

describe('defaultRow', () => {
  const sweeps = tabFields(tab('drivenmodal')).find((f) => f.key === 'sweeps')

  it('fills the columns from their defaults, by index', () => {
    const row = defaultRow(sweeps, {}, 2, ctx())
    expect(row).toMatchObject({ name: 'Sweep3', sweep_type: 'Interpolating', start: 4, stop: 8, points: 401, save_fields: false })
  })

  it('keeps seeded values and an existing key; generates a unique key otherwise', () => {
    expect(defaultRow(sweeps, { key: 'k', points: 11 }, 0, ctx())).toMatchObject({ key: 'k', points: 11, name: 'Sweep1' })
    const a = defaultRow(sweeps, {}, 0, ctx())
    const b = defaultRow(sweeps, {}, 0, ctx())
    expect(a.key).toMatch(/^r/)
    expect(a.key).not.toBe(b.key)
  })
})

describe('mergeSettings', () => {
  const d = () => defaultSettings(ctx())

  it('returns the defaults for nothing stored', () => {
    const defaults = d()
    const { _inherited, ...rest } = mergeSettings(defaults, null)
    expect(rest).toEqual(defaults)
    expect(_inherited['model.substrate_thickness']).toBe(defaults.model.substrate_thickness)
    expect(mergeSettings(defaults, 'x')).toEqual(mergeSettings(defaults, null))
  })

  it('a value from the Design tab follows the design until changed here', () => {
    const at = (chip) => defaultSettings({ ...ctx(), chip })
    const first = mergeSettings(at({ material: 'silicon', design_thickness_mm: 0.43 }), null)
    expect(first.model.substrate_thickness).toBe(430)
    // untouched: a new thickness and material in the Design tab come through
    const moved = mergeSettings(at({ material: 'sapphire', design_thickness_mm: 0.5 }), first)
    expect(moved.model.substrate_thickness).toBe(500)
    expect(moved.model.substrate_material).toBe('sapphire')
    // changed here: kept whatever the design does
    const typed = { ...moved, model: { ...moved.model, substrate_thickness: 420 } }
    const later = mergeSettings(at({ material: 'sapphire', design_thickness_mm: 0.6 }), typed)
    expect(later.model.substrate_thickness).toBe(420)
    // stored settings with no record of design-given values: its values are kept
    const { _inherited, ...old } = typed
    expect(mergeSettings(at({ material: 'silicon', design_thickness_mm: 0.6 }), old).model.substrate_thickness).toBe(420)
  })

  it('ignores non-object tabs and unknown keys', () => {
    const m = mergeSettings(d(), { q3d: 'oops', model: { not_a_field: 1 } })
    expect(m.q3d.max_passes).toBe(10)
    expect(m.model).not.toHaveProperty('not_a_field')
  })

  it('keeps typed junction values for junctions still drawn, but never the readonly label', () => {
    const stored = { model: { junctions: [{ key: 'jj/J', label: 'OLD', lj: '12nH' }, { key: 'jj/gone', lj: '1nH' }, null] } }
    const m = mergeSettings(d(), stored)
    expect(m.model.junctions[0]).toMatchObject({ key: 'jj/J', label: 'J', lj: '12nH', cj: '0fF' })
    expect(m.model.junctions.map((r) => r.key)).not.toContain('jj/gone')
  })

  it('user tables are taken as stored, dropping non-object rows; a non-array is ignored', () => {
    const m = mergeSettings(d(), { drivenmodal: { ports: [{ key: 'p', name: 'P' }, 3, null] } })
    expect(m.drivenmodal.ports).toEqual([{ key: 'p', name: 'P' }])
    expect(mergeSettings(d(), { drivenmodal: { sweeps: 'x' } }).drivenmodal.sweeps).toHaveLength(1)
    // An empty stored list is a real choice (no sweeps).
    expect(mergeSettings(d(), { drivenmodal: { sweeps: [] } }).drivenmodal.sweeps).toEqual([])
  })

  it('shared choices: build_sim / palace_sim / simulator / run_on are sanitized', () => {
    const m = mergeSettings(d(), { model: { build_sim: 'nope', palace_sim: 'palace_driven', simulator: 'x', run_on: 'moon' } })
    expect(m.model).toMatchObject({ build_sim: 'q3d', palace_sim: 'palace_driven', simulator: 'ansys', run_on: 'local' })
    const hpc = mergeSettings(d(), { model: { simulator: 'palace', run_on: 'hpc' } })
    expect(hpc.model).toMatchObject({ simulator: 'palace', run_on: 'hpc' })
  })
})

describe('build choice helpers', () => {
  it('simulatorOf: ansys unless a known simulator is stored', () => {
    expect(simulatorOf(undefined)).toBe('ansys')
    expect(simulatorOf({ model: { simulator: 'palace' } })).toBe('palace')
    expect(simulatorOf({ model: { simulator: 'comsol' } })).toBe('ansys')
  })

  it('runOnOf: local unless hpc, for Ansys and Palace alike (Palace has Run here)', () => {
    expect(runOnOf({ model: { simulator: 'palace', run_on: 'local' } })).toBe('local')
    expect(runOnOf({ model: { simulator: 'palace', run_on: 'hpc' } })).toBe('hpc')
    expect(runOnOf({ model: { run_on: 'hpc' } })).toBe('hpc')
    expect(runOnOf({ model: {} })).toBe('local')
    expect(runOnOf(null)).toBe('local')
  })

  it('palaceSim falls back to the default for unknown values', () => {
    expect(palaceSim({ model: { palace_sim: 'palace_driven' } })).toBe('palace_driven')
    expect(palaceSim({ model: { palace_sim: 'q3d' } })).toBe('palace_eigenmode')
    expect(palaceSim(undefined)).toBe('palace_eigenmode')
  })

  it('buildSim: explicit choice, else the first enabled (Q3D preferred), else Q3D', () => {
    expect(buildSim({ model: { build_sim: 'maxwell' } })).toBe('maxwell')
    expect(buildSim({ model: { build_sim: 'model' } })).toBe('q3d') // the shared tab is not buildable
    expect(buildSim({ maxwell: { enabled: true }, drivenmodal: { enabled: true } })).toBe('maxwell')
    expect(buildSim({})).toBe('q3d')
    expect(buildSim(undefined)).toBe('q3d')
  })
})

describe('isVisible', () => {
  it('items without `when` are always visible', () => {
    expect(isVisible({}, {})).toBe(true)
    expect(isVisible({ when: (v) => v.on }, { on: false })).toBe(false)
  })
})

describe('validateTab', () => {
  const d = () => defaultSettings(ctx())

  it('required, number, whole-number, min and max messages', () => {
    const v = { ...d().eigenmode, setup_name: '', min_freq: 'abc', n_modes: '2.5', max_passes: '0', percent_refinement: '101' }
    const e = validateTab(tab('eigenmode'), v)
    expect(e).toMatchObject({
      setup_name: 'Required',
      min_freq: 'Not a number',
      n_modes: 'Whole number',
      max_passes: 'Min 1',
      percent_refinement: 'Max 100',
    })
  })

  it('optional fields may be blank; null / undefined count as blank', () => {
    const e = validateTab(tab('eigenmode'), { ...d().eigenmode, mesh_metal: null, mesh_substrate: undefined })
    expect(e.mesh_metal).toBeUndefined()
    expect(e.mesh_substrate).toBeUndefined()
  })

  it('min converged passes may not exceed max passes', () => {
    const e = validateTab(tab('q3d'), { ...d().q3d, max_passes: 3, min_passes: 2, min_converged: 4 })
    expect(e.min_converged).toBe('More than maximum passes')
    expect(e.min_passes).toBeUndefined()
  })

  it('quantity values accept numbers with Ansys units, reject words', () => {
    const tabModel = tab('model')
    const rowsWith = (lj) => ({ ...d().model, junctions: [{ ...d().model.junctions[0], lj }] })
    for (const ok of ['10nH', '10 nH', '1.5e-9', '-2pH', '.5nH', '3µH']) {
      expect(validateTab(tabModel, rowsWith(ok))['junctions.jj/J.lj'], ok).toBeUndefined()
    }
    for (const bad of ['nH', '10 n H', '1..2nH']) {
      expect(validateTab(tabModel, rowsWith(bad))['junctions.jj/J.lj'], bad).toMatch(/units/)
    }
  })

  it('locked substrate properties are never flagged; edited ones are', () => {
    const m = { ...d().model, substrate_permittivity: '' }
    expect(validateTab(tab('model'), m).substrate_permittivity).toBeUndefined()
    expect(validateTab(tab('model'), { ...m, substrate_props_edited: true }).substrate_permittivity).toBe('Required')
    expect(validateTab(tab('model'), { ...m, substrate_material: 'custom' }).substrate_permittivity).toBe('Required')
  })

  it('duplicate row names in user tables are flagged on the later row', () => {
    const e = validateTab(tab('drivenmodal'), {
      ...d().drivenmodal,
      ports: [
        { key: 'a', name: 'P', x: 0, y: 0, direction: '+x', width: 10, gap: 6, impedance: 50 },
        { key: 'b', name: 'P', x: 0, y: 0, direction: '+x', width: 10, gap: 6, impedance: 50 },
      ],
    })
    expect(e['ports.b.name']).toBe('Duplicate name')
    expect(e['ports.a.name']).toBeUndefined()
  })

  it('hidden sections are skipped entirely (Maxwell transient setup while magnetostatic)', () => {
    const e = validateTab(tab('maxwell'), { ...d().maxwell, solution_type: 'Magnetostatic', time_step: 'x', stop_time: '' })
    expect(e).toEqual({})
    const t = validateTab(tab('maxwell'), { ...d().maxwell, solution_type: 'Transient', time_step: 'x', max_passes: '' })
    expect(t).toEqual({ time_step: 'Not a number' }) // adaptive fields hidden
  })

  it('sweep points: the total over all sweeps is capped, blank points count as 0', () => {
    const [sw] = d().drivenmodal.sweeps
    const rows = [{ ...sw, key: 'a', name: 'A', points: 25000 }, { ...sw, key: 'b', name: 'B', points: '' }]
    const e = validateTab(tab('drivenmodal'), { ...d().drivenmodal, sweeps: rows })
    expect(e.sweeps).toBeUndefined()
    expect(e['sweeps.b.points']).toBe('Required')
    const over = validateTab(tab('drivenmodal'), { ...d().drivenmodal, sweeps: [{ ...sw, points: 25001 }] })
    expect(over.sweeps).toBe('25,001 points in total - at most 25,000 across all sweeps')
  })

  it('a sweep must stop above its start (equal is an error, blanks are not compared)', () => {
    const [sw] = d().drivenmodal.sweeps
    const e = validateTab(tab('drivenmodal'), { ...d().drivenmodal, sweeps: [{ ...sw, start: 5, stop: 5 }] })
    expect(e[`sweeps.${sw.key}.stop`]).toBe('Must be above start')
    const blank = validateTab(tab('drivenmodal'), { ...d().drivenmodal, sweeps: [{ ...sw, start: '', stop: 3 }] })
    expect(blank[`sweeps.${sw.key}.stop`]).toBeUndefined()
    expect(blank[`sweeps.${sw.key}.start`]).toBe('Required')
  })

  it('validateAll returns one error map per tab', () => {
    const s = d()
    s.q3d.setup_name = ''
    const all = validateAll(s)
    expect(Object.keys(all)).toEqual(['model', 'maxwell', 'q3d', 'q2d', 'eigenmode', 'drivenmodal', 'driventerminal', 'palace_electrostatic', 'palace_magnetostatic', 'palace_eigenmode', 'palace_driven', 'palace_transient', 'palace_mode', 'mesh'])
    expect(all.q3d).toEqual({ setup_name: 'Required' })
  })
})

describe('normalizeSettings', () => {
  const d = () => defaultSettings(ctx())

  it('number fields and number columns become numbers; blank or bad -> null', () => {
    const s = d()
    s.q3d.max_passes = '12'
    s.q3d.adaptive_freq = 'abc'
    s.model.layers[0].thickness = '300'
    s.model.layers[1].elevation = ''
    const n = normalizeSettings(s)
    expect(n.q3d.max_passes).toBe(12)
    expect(n.q3d.adaptive_freq).toBeNull()
    expect(n.model.layers[0].thickness).toBe(300)
    expect(n.model.layers[1].elevation).toBeNull()
    // Text fields stay strings.
    expect(n.model.junctions[0].lj).toBe('10nH')
  })

  it('a 0-thick layer is written as a 2D sheet, whatever Model as says', () => {
    const s = d()
    s.model.layers[0].thickness = '0'
    s.model.layers[1].thickness = ''
    const n = normalizeSettings(s)
    expect(n.model.layers[0].model).toBe('sheet')
    expect(n.model.layers[1].model).toBe('solid') // blank is "not given", not 0
  })

  it('custom substrate: typed values are used and there is no AEDT preset material', () => {
    const s = d()
    Object.assign(s.model, { substrate_material: 'custom', substrate_permittivity: '9.8', substrate_loss_tangent: '' })
    const m = normalizeSettings(s).model
    expect(m.substrate_permittivity).toBe(9.8)
    expect(m.substrate_loss_tangent).toBeNull()
    expect(m.substrate_aedt_material).toBeNull()
  })

  it('exactly the chosen simulation is enabled and recorded', () => {
    const s = d()
    s.model.build_sim = 'maxwell'
    const n = normalizeSettings(s)
    expect(n.model.build_sim).toBe('maxwell')
    expect(['maxwell', 'q3d', 'eigenmode', 'drivenmodal'].map((k) => n[k].enabled)).toEqual([true, false, false, false])
  })

  it('does not mutate its input', () => {
    const s = d()
    const copy = structuredClone(s)
    normalizeSettings(s)
    expect(s).toEqual(copy)
  })
})

describe('portFromPin', () => {
  const pin = (normal) => ({ component: 'C', pin: 'p', x: 1, y: 2, normal, width: 10, gap: 6 })

  it('faces along the dominant axis of the pin normal', () => {
    expect(portFromPin(pin([1, 0]), 0).direction).toBe('+x')
    expect(portFromPin(pin([-0.9, 0.1]), 0).direction).toBe('-x')
    expect(portFromPin(pin([0.1, 0.9]), 0).direction).toBe('+y')
    expect(portFromPin(pin([0, -1]), 0).direction).toBe('-y')
    // A 45 degree tie goes to x.
    expect(portFromPin(pin([-1, 1]), 0).direction).toBe('-x')
  })

  it('is named after its index, component and pin', () => {
    expect(portFromPin(pin([1, 0]), 4)).toEqual({ name: 'Port5_C_p', x: 1, y: 2, direction: '+x', width: 10, gap: 6, impedance: 50 })
  })
})
