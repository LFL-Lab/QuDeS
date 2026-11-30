// simSchema.js is the single description of every simulation-settings field:
// which tabs exist, what each field defaults to, units, limits and when it is
// shown. These tests pin the schema down so a change to a default or a limit
// is a deliberate one (settings are persisted per script, see simSettings.js).
import { describe, expect, it } from 'vitest'
import {
  ALL_TABS,
  DEFAULT_PALACE_SIM,
  MAX_SWEEP_POINTS,
  MESH_TAB,
  PALACE_TABS,
  SIM_TAB_KEYS,
  SIM_TABS,
  SUBSTRATE_PROPS,
  SUBSTRATES,
  substrateLocked,
  substratePreset,
} from './simSchema.js'

const tab = (key) => SIM_TABS.find((t) => t.key === key)
const section = (tabKey, title) => tab(tabKey).sections.find((s) => s.title === title)
// All fields of a tab by key (a key can appear in two exclusive sections -
// the first one wins, like simSettings.tabFields).
function fieldsOf(tabKey) {
  const out = {}
  for (const s of tab(tabKey).sections) for (const f of s.fields) if (!(f.key in out)) out[f.key] = f
  return out
}
const col = (field, key) => field.columns.find((c) => c.key === key)
const defaultOf = (f, args = {}) => (typeof f.default === 'function' ? f.default(args) : f.default)

describe('tabs', () => {
  it('has the shared Model & GDS tab first, then one tab per Ansys simulation', () => {
    expect(SIM_TAB_KEYS).toEqual(['model', 'maxwell', 'q3d', 'q2d', 'eigenmode', 'drivenmodal', 'driventerminal'])
    expect(SIM_TABS.map((t) => t.label)).toEqual(['Model & GDS', 'Maxwell 3D', 'Q3D', 'Q2D', 'HFSS Eigenmode', 'HFSS Driven Modal', 'HFSS Driven Terminal'])
    // Only the model tab is shared (it is not in the "Simulation to build" dropdown).
    expect(SIM_TABS.filter((t) => t.shared).map((t) => t.key)).toEqual(['model'])
  })

  it('every field has a key, label and known type; every select has options', () => {
    const TYPES = ['text', 'number', 'select', 'checkbox', 'table', 'lockToggle']
    for (const t of SIM_TABS) {
      for (const s of t.sections) {
        expect(s.title).toBeTruthy()
        for (const f of s.fields) {
          expect(f.key, `${t.key}.${f.key}`).toBeTruthy()
          expect(f.label).toBeTruthy()
          expect(TYPES).toContain(f.type)
          if (f.type === 'select') expect(f.options.length).toBeGreaterThan(0)
          if (f.type === 'table') expect(f.columns.length).toBeGreaterThan(0)
        }
      }
    }
  })

  it('select defaults are always one of their options', () => {
    for (const t of SIM_TABS) {
      for (const s of t.sections) {
        for (const f of s.fields) {
          const checks = f.type === 'table' ? f.columns : [f]
          for (const c of checks) {
            if (c.type !== 'select') continue
            const d = defaultOf(c, { chip: null, row: {}, index: 0 })
            expect(c.options.map((o) => o.value), `${t.key}.${c.key}`).toContain(d)
          }
        }
      }
    }
  })

  it('Palace has its own six simulation types, eigenmode by default', () => {
    expect(PALACE_TABS.map((t) => t.key)).toEqual([
      'palace_electrostatic',
      'palace_magnetostatic',
      'palace_eigenmode',
      'palace_driven',
      'palace_transient',
      'palace_mode',
    ])
    for (const t of PALACE_TABS) expect(t.about).toBeTruthy()
    expect(DEFAULT_PALACE_SIM).toBe('palace_eigenmode')
  })

  it('every Palace tab has settings; electrostatic, eigenmode, driven and mode analysis are runnable on the backend', () => {
    for (const t of PALACE_TABS) {
      const fields = t.sections.flatMap((s) => s.fields)
      expect(fields.length, t.key).toBeGreaterThan(0)
      // Every field is valid out of the box (or blank on purpose).
      for (const f of fields) if (f.type === 'number' && !f.optional) expect(f.default, `${t.key}.${f.key}`).toBeDefined()
    }
    expect(PALACE_TABS.filter((t) => t.runnable).map((t) => t.key)).toEqual(['palace_electrostatic', 'palace_eigenmode', 'palace_driven', 'palace_mode'])
    // eigenmode and driven: the box's six faces (eigenmode closed, driven open), Touchstone and EPR on by default
    const field = (tab, key) => PALACE_TABS.find((t) => t.key === tab).sections.flatMap((s) => s.fields).find((f) => f.key === key)
    for (const side of ['xmin', 'xmax', 'ymin', 'ymax', 'zmin', 'zmax']) {
      expect(field('palace_eigenmode', `boundary_${side}`).default).toBe('pec')
      expect(field('palace_driven', `boundary_${side}`).default).toBe('absorbing')
    }
    expect(field('palace_driven', 'touchstone').default).toBe(true)
    expect(field('palace_driven', 'adaptive_tolerance').default).toBe(1e-3)
    expect(field('palace_eigenmode', 'epr').default).toBe(true)
  })

  it('the electrostatic fields are the keys services/palace/manifest.py reads - the mesh is the Mesh page\'s', () => {
    const keys = PALACE_TABS[0].sections.flatMap((s) => s.fields).filter((f) => f.type !== 'computed').map((f) => f.key)
    expect(keys.sort()).toEqual(['amr_iterations', 'amr_tolerance', 'linear_tolerance', 'order', 'use_local_mesh'])
  })

  it('the Mesh page tab has the keys services/mesh/spec.py reads, the wavelength at 10 GHz and 3 per wavelength', () => {
    const fields = MESH_TAB.sections.flatMap((s) => s.fields)
    expect(fields.map((f) => f.key).sort()).toEqual(
      ['edge_cells', 'freq_ghz', 'growth', 'mesh_max_um', 'mesh_min_um', 'per_wavelength', 'use_mesh_rules'],
    )
    const by = Object.fromEntries(fields.map((f) => [f.key, f]))
    expect(by.mesher).toBeUndefined() // Meshwell only: no choice of mesher
    // automatic sizing (spec.py MESH_DEFAULTS): 4 elements across a gap, growth 0.3, the fine-mesh rules off
    expect(by.edge_cells).toMatchObject({ label: 'Elements across a gap or trace', default: 4 })
    expect(by.growth).toMatchObject({ default: 0.3 })
    expect(by.use_mesh_rules).toMatchObject({ default: false })
    expect(by.freq_ghz).toMatchObject({ label: 'Solution frequency', unit: 'GHz', default: 10, optional: true })
    expect(by.per_wavelength).toMatchObject({ label: 'Elements per wavelength', default: 3, optional: true })
  })

  it('ALL_TABS is the Ansys tabs, the Palace tabs, then the Mesh page tab, with unique keys', () => {
    expect(ALL_TABS.map((t) => t.key)).toEqual([...SIM_TABS, ...PALACE_TABS, MESH_TAB].map((t) => t.key))
    expect(new Set(ALL_TABS.map((t) => t.key)).size).toBe(ALL_TABS.length)
  })
})

describe('Model & GDS tab', () => {
  const f = fieldsOf('model')

  it('project name defaults to the script stem, else "design"', () => {
    expect(f.project_name.default({ scriptStem: 'my_chip' })).toBe('my_chip')
    expect(f.project_name.default({ scriptStem: '' })).toBe('design')
    expect(f.project_dir.optional).toBe(true)
    expect(f.aedt_version.optional).toBe(true)
    expect(f.non_graphical.default).toBe(false)
  })

  it('GDS export: TOP cell, ground written as metal, junctions on layer 11', () => {
    expect(f.gds_file.optional).toBe(true)
    expect(f.top_cell.default).toBe('TOP')
    expect(f.ground_as_metal.default).toBe(true)
    expect(f.junction_layer).toMatchObject({ default: 11, integer: true, min: 0, max: 65535 })
  })

  it('substrate: material from the chip when known, else silicon; the Design tab thickness, else empty (the user types it)', () => {
    expect(f.substrate_material.default({ chip: { material: 'sapphire' } })).toBe('sapphire')
    expect(f.substrate_material.default({ chip: { material: 'unobtainium' } })).toBe('silicon')
    expect(f.substrate_material.default({ chip: null })).toBe('silicon')
    expect(f.substrate_material.options.map((o) => o.value)).toEqual(['silicon', 'sapphire', 'custom'])
    // Deliberately not the Qiskit Metal chip's size_z.
    expect(f.substrate_thickness).toMatchObject({ unit: 'µm', min: 0.001, fromDesign: true })
    expect(f.substrate_thickness.default({ chip: { size_z: -0.75 } })).toBe('')
    expect(f.substrate_thickness.default({ chip: null })).toBe('') // no thickness of the app's own
    expect(f.substrate_thickness.default({ chip: { design_thickness_mm: 0.43 } })).toBe(430)
    expect(f.substrate_material.fromDesign).toBe(true)
    expect(f.substrate_props_edited).toMatchObject({ type: 'lockToggle', default: false })
  })

  it('vacuum box: 1000 um above and below, no lateral margin', () => {
    expect(f.vacuum_above).toMatchObject({ default: 1000, unit: 'µm', min: 0 })
    expect(f.vacuum_below).toMatchObject({ default: 1000, unit: 'µm', min: 0 })
    expect(f.margin_x.default).toBe(0)
    expect(f.margin_y.default).toBe(0)
  })

  it('layer stack: one fixed row per design layer, 3D solid PEC by default; a solid needs the thickness the user types, a sheet none', () => {
    const layers = f.layers
    expect(layers).toMatchObject({ type: 'table', rowsFrom: 'layers' })
    expect(col(layers, 'layer').type).toBe('readonly')
    expect(col(layers, 'include').default).toBe(true)
    expect(col(layers, 'name').default({ row: { layer: 7 } })).toBe('metal_L7')
    expect(col(layers, 'model').default).toBe('solid')
    expect(col(layers, 'model').options.map((o) => o.value)).toEqual(['solid', 'sheet'])
    expect(col(layers, 'elevation').default).toBe(0)
    expect(col(layers, 'thickness')).toMatchObject({ default: '', unit: 'nm', min: 0 })
    expect(col(layers, 'thickness').optional({ model: 'sheet' })).toBe(true)
    expect(col(layers, 'thickness').optional({ model: 'solid' })).toBe(false)
    // a sheet is 0 thick; a solid made from it is empty again for the user's thickness, a typed one is kept
    expect(col(layers, 'model').onSet({ thickness: 150 }, 'sheet')).toEqual({ thickness: 0 })
    expect(col(layers, 'model').onSet({ thickness: 0 }, 'solid')).toEqual({ thickness: '' })
    expect(col(layers, 'model').onSet({ thickness: 150 }, 'solid')).toEqual({})
    expect(col(layers, 'material').default).toBe('pec')
    expect(col(layers, 'material').options.map((o) => o.value)).toEqual(['pec', 'aluminum', 'niobium', 'tantalum', 'copper'])
  })

  it('junctions are a custom section: rows from the drawn junctions, Lj 10nH / Cj 0fF / optional Rj', () => {
    const s = section('model', 'Josephson junctions')
    // `custom` lets the page render its own editor (customSections prop of SimSettings).
    expect(s.custom).toBe('junctions')
    expect(s.wide).toBe(true)
    const jj = s.fields[0]
    expect(jj).toMatchObject({ key: 'junctions', type: 'table', rowsFrom: 'junctions' })
    expect(jj.empty).toMatch(/Junction tool/)
    expect(col(jj, 'label').type).toBe('readonly')
    expect(col(jj, 'lj')).toMatchObject({ default: '10nH', quantity: true })
    expect(col(jj, 'cj')).toMatchObject({ default: '0fF', quantity: true })
    expect(col(jj, 'rj')).toMatchObject({ default: '', quantity: true, optional: true })
  })
})

describe('substrate materials', () => {
  it('silicon is built as cryo_silicon with cryogenic eps / tan d', () => {
    expect(SUBSTRATES.silicon).toMatchObject({ aedt: 'cryo_silicon', base: 'silicon' })
    expect(SUBSTRATES.silicon.props).toMatchObject({ permittivity: 11.45, loss_tangent: 1e-7, mass_density: 2330 })
    expect(SUBSTRATES.sapphire.props).toMatchObject({ permittivity: 10.0, loss_tangent: 1e-8, conductivity: null })
    expect(SUBSTRATES.custom.aedt).toBeUndefined()
  })

  it('properties are locked to the material until edited; custom is never locked', () => {
    expect(substrateLocked({ substrate_material: 'silicon' })).toBe(true)
    expect(substrateLocked({ substrate_material: 'silicon', substrate_props_edited: true })).toBe(false)
    expect(substrateLocked({ substrate_material: 'custom' })).toBe(false)
  })

  it('substratePreset gives the material value, "" for null (keep the AEDT library value)', () => {
    expect(substratePreset({ substrate_material: 'silicon' }, 'permittivity')).toBe(11.45)
    expect(substratePreset({ substrate_material: 'sapphire' }, 'mass_density')).toBe('')
    // Unknown material falls back to the custom preset.
    expect(substratePreset({ substrate_material: 'nope' }, 'permittivity')).toBe(11.45)
  })

  it('each property field is a lockable number showing the preset while locked', () => {
    expect(SUBSTRATE_PROPS.map((p) => p.key)).toEqual([
      'substrate_permittivity',
      'substrate_loss_tangent',
      'substrate_conductivity',
      'substrate_mass_density',
      'substrate_thermal_conductivity',
    ])
    for (const p of SUBSTRATE_PROPS) {
      expect(p).toMatchObject({ type: 'number', default: '', placeholder: 'AEDT library value' })
      expect(p.locked).toBe(substrateLocked)
    }
    const eps = SUBSTRATE_PROPS[0]
    expect(eps.min).toBe(1)
    expect(eps.lockedValue({ substrate_material: 'sapphire' })).toBe(10)
    // Only eps and tan d are required; the rest may be left to AEDT.
    expect(SUBSTRATE_PROPS.filter((p) => p.optional).map((p) => p.prop)).toEqual([
      'conductivity',
      'mass_density',
      'thermal_conductivity',
    ])
  })
})

describe('Maxwell 3D tab', () => {
  const f = fieldsOf('maxwell')

  it('defaults to a magnetostatic design with 10 / 2 / 1 adaptive passes', () => {
    expect(f.design_name.default).toBe('Maxwell3D')
    expect(f.solution_type.default).toBe('Magnetostatic')
    expect(f).toMatchObject({
      max_passes: { default: 10 },
      min_passes: { default: 2 },
      min_converged: { default: 1 },
      percent_refinement: { default: 30 },
      percent_error: { default: 1 },
    })
  })

  it('adaptive and transient setups are mutually exclusive', () => {
    const adaptive = section('maxwell', 'Adaptive setup')
    const transient = section('maxwell', 'Transient setup')
    expect(adaptive.when({ solution_type: 'Magnetostatic' })).toBe(true)
    expect(adaptive.when({ solution_type: 'Transient' })).toBe(false)
    expect(transient.when({ solution_type: 'Transient' })).toBe(true)
    expect(transient.when({ solution_type: 'Electrostatic' })).toBe(false)
    expect(f.stop_time.default).toBe(10)
    expect(f.time_step.default).toBe(10)
  })

  it('adaptive frequency only for eddy current, nonlinear residual only for magnetostatic', () => {
    expect(f.frequency.when({ solution_type: 'EddyCurrent' })).toBe(true)
    expect(f.frequency.when({ solution_type: 'Magnetostatic' })).toBe(false)
    expect(f.nonlinear_residual.when({ solution_type: 'Magnetostatic' })).toBe(true)
    expect(f.nonlinear_residual.when({ solution_type: 'Electrostatic' })).toBe(false)
  })

  it('excitations are user-added rows named Exc1, Exc2 ... with a 1mA current', () => {
    const exc = f.excitations
    expect(exc.rowsFrom).toBeUndefined()
    expect(exc.addLabel).toBe('Add excitation')
    expect(col(exc, 'name').default({ index: 1 })).toBe('Exc2')
    expect(col(exc, 'kind').default).toBe('current')
    expect(col(exc, 'value')).toMatchObject({ default: '1mA', quantity: true })
  })
})

describe('Q3D tab', () => {
  const f = fieldsOf('q3d')

  it("defaults: Higher order, Q3D's own 1 % and 10 / 1 / 1 passes, CG only, fF", () => {
    expect(f).toMatchObject({
      design_name: { default: 'Q3D' },
      box_wall: { default: false },
      adaptive_freq: { default: 5, unit: 'GHz' },
      max_passes: { default: 10 },
      min_passes: { default: 1 },
      min_converged: { default: 1 },
      percent_error: { default: 1 },
      solution_order: { default: 'Higher' },
      auto_increase_order: { default: true },
      solve_cg: { default: true },
      solve_ac_rl: { default: false },
      solve_dc_rl: { default: false },
      auto_nets: { default: true },
      cap_units: { default: 'fF' },
      export_matrix: { default: true },
      save_fields: { default: true },
    })
    expect(f.ground_net.optional).toBe(true)
  })

  it('pass counts are whole numbers between 1 and 100', () => {
    for (const k of ['max_passes', 'min_passes', 'min_converged']) {
      expect(f[k]).toMatchObject({ integer: true, min: 1, max: 100 })
    }
  })
})

describe('HFSS Eigenmode tab', () => {
  const f = fieldsOf('eigenmode')

  it("defaults: 4 modes from 2 GHz, PEC box, HFSS's own 3 passes (1 converged) at 10 %, mixed-order basis", () => {
    expect(f).toMatchObject({
      design_name: { default: 'HFSS_Eigenmode' },
      box_boundary: { default: 'perfect_e' },
      min_freq: { default: 2 },
      n_modes: { default: 4, min: 1, max: 20, integer: true },
      max_passes: { default: 3 },
      min_passes: { default: 1 },
      min_converged: { default: 1 },
      max_delta_freq: { default: 10 },
      basis_order: { default: '-1' },
      mesh_metal: { default: '', optional: true },
      mesh_substrate: { default: '', optional: true },
    })
  })

  it('pyEPR truncations are shown only while EPR analysis is on', () => {
    expect(f.run_epr.default).toBe(true)
    expect(f.cos_trunc.when({ run_epr: true })).toBe(true)
    expect(f.cos_trunc.when({ run_epr: false })).toBe(false)
    expect(f.fock_trunc.when({ run_epr: false })).toBe(false)
    expect(f.cos_trunc.default).toBe(8)
    expect(f.fock_trunc.default).toBe(7)
  })
})

describe('HFSS Driven Modal tab', () => {
  const f = fieldsOf('drivenmodal')

  it("defaults: junctions as lumped ports, 10 GHz solution, HFSS's own 0.02 max delta S and 6 passes (1 converged)", () => {
    expect(f.junction_mode.default).toBe('port')
    // The global default only: each junction can override it (JunctionPanel "As").
    expect(f.junction_mode.label).toBe('Junctions as (default)')
    expect(f.junction_mode.help).toMatch(/junction can override it/)
    expect(f.junction_mode.options.map((o) => o.value)).toEqual(['port', 'rlc'])
    expect(f.solution_freq.default).toBe(10)
    expect(f.max_delta_s.default).toBe(0.02)
    expect(f.max_passes.default).toBe(6)
    expect(f.min_passes.default).toBe(1)
    expect(f.min_converged.default).toBe(1)
    expect(f.basis_order.default).toBe('-1') // mixed order
  })

  it('"Junction port impedance at": an optional GHz field right after "Junctions as", blank = solution frequency', () => {
    const keys = tab('drivenmodal').sections[0].fields.map((x) => x.key)
    expect(keys.indexOf('junction_freq')).toBe(keys.indexOf('junction_mode') + 1)
    expect(f.junction_freq).toMatchObject({ label: 'Junction port impedance at', type: 'number', unit: 'GHz', min: 0, optional: true })
    expect(f.junction_freq.default).toBeUndefined() // blank
    expect(f.junction_freq.placeholder).toMatch(/solution frequency/)
    expect(f.junction_freq.help).toMatch(/adaptive-mesh frequency/)
  })

  it('sweeps: one 4-8 GHz interpolating sweep of 401 points to start', () => {
    const sw = f.sweeps
    expect(sw.defaultRows).toEqual([{}])
    expect(col(sw, 'name').default({ index: 0 })).toBe('Sweep1')
    expect(col(sw, 'sweep_type').default).toBe('Interpolating')
    expect(col(sw, 'start').default).toBe(4)
    expect(col(sw, 'stop').default).toBe(8)
    expect(col(sw, 'points')).toMatchObject({ default: 401, min: 2, integer: true })
  })

  it('at most 25,000 sweep points in total; the summary counts them', () => {
    expect(MAX_SWEEP_POINTS).toBe(25000)
    expect(f.sweeps.help).toMatch(/25,000/)
    expect(f.sweeps.summary([{ points: 401 }, { points: '99' }, { points: '' }])).toBe('500 of 25,000 points used')
  })

  it('save fields is per sweep and not offered for interpolating sweeps', () => {
    const save = col(f.sweeps, 'save_fields')
    expect(save.when({ sweep_type: 'Interpolating' })).toBe(false)
    expect(save.when({ sweep_type: 'Discrete' })).toBe(true)
    expect(save.when({ sweep_type: 'Fast' })).toBe(true)
  })

  it('interpolation tolerance / max solutions are shown while any sweep interpolates', () => {
    for (const k of ['interp_tol', 'interp_max_solutions']) {
      expect(f[k].when({ sweeps: [{ sweep_type: 'Fast' }, { sweep_type: 'Interpolating' }] })).toBe(true)
      expect(f[k].when({ sweeps: [{ sweep_type: 'Discrete' }] })).toBe(false)
      expect(f[k].when({})).toBe(false)
    }
    expect(f.interp_tol.default).toBe(0.5)
    expect(f.interp_max_solutions.default).toBe(250)
  })

  it('ports can be added by coordinates or from component pins, 50 ohm by default', () => {
    const p = f.ports
    expect(p.addFromPins).toBe(true)
    expect(col(p, 'name').default({ index: 2 })).toBe('Port3')
    expect(col(p, 'direction').options.map((o) => o.value)).toEqual(['+x', '-x', '+y', '-y'])
    expect(col(p, 'impedance').default).toBe(50)
    expect(col(p, 'width').default).toBe(10)
    expect(col(p, 'gap').default).toBe(6)
  })
})

describe('Q3D ground plane net', () => {
  it('can be a signal net (default) or a ground net', () => {
    const f = fieldsOf('q3d').ground_plane_net
    expect(f.type).toBe('select')
    expect(f.options.map((o) => o.value)).toEqual(['ground', 'signal'])
    expect(f.default).toBe('signal')
  })
})

describe('Q3D source voltages', () => {
  it('is a table of net and voltage, empty by default', () => {
    const f = fieldsOf('q3d').source_voltages
    expect(f.type).toBe('table')
    expect(f.columns.map((c) => c.key)).toEqual(['net', 'value'])
    expect(f.columns[1].default).toBe('1V')
  })
})
