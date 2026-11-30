// A chip stack (flip chip, interposer) loaded as one design on the Simulate page (backend stack_sim.py): the Model & GDS
// tab gets a Chip stack section - a row per chip with its substrate - the gap and bump choices, and its layer table says
// each layer's chip; the single substrate thickness is hidden (each chip has its own). A single chip's settings have none of
// this: nothing is shown, nothing is added to its layer rows.
import { describe, expect, it } from 'vitest'
import { SIM_TABS } from './simSchema.js'
import { defaultSettings, designContext, isVisible, mergeSettings, normalizeSettings, stackOf, validateAll } from './simSettings.js'
import { STACK_DESIGN } from '../test-utils/stackDesign.js'
import { withThickness } from '../test-utils/processSizes.js'

const MODEL = SIM_TABS.find((t) => t.key === 'model')
const section = (title) => MODEL.sections.find((s) => s.title === title)
const field = (key) => MODEL.sections.flatMap((s) => s.fields).find((f) => f.key === key)

const SINGLE = { units: 'mm', chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }], layers: [1], components: [], shapes: [] }

describe('settings of a chip stack', () => {
  it('has a row per chip with how it faces, its thickness, its face height and its substrate', () => {
    const ctx = designContext(STACK_DESIGN, 'D:\\d\\flip.py')
    expect(ctx.stackChips).toEqual([
      { key: 'chip1', label: 'Level 1', faces: 'up', thickness: '500', face_z: '0', material: 'silicon' },
      { key: 'chip2', label: 'Level 2 · readout', faces: 'down (flip chip)', thickness: '500', face_z: '10', material: 'sapphire' },
    ])
    const s = defaultSettings(ctx)
    expect(s.model.stack_chips.map((r) => r.material)).toEqual(['silicon', 'sapphire'])
    expect(s.model.stack_gap_fill).toBe('vacuum')
    expect(s.model.bump_model).toBe('conductor')
    expect(s.model.bump_material).toBe('pec')
  })

  it('names each layer after its chip and says which chip it is on', () => {
    const rows = defaultSettings(designContext(STACK_DESIGN, 'x.py')).model.layers
    expect(rows.map((r) => [r.layer, r.chip, r.name])).toEqual([
      [1, 'Level 1 · face up', 'L1_metal_L1'],
      [1001, 'Level 2 · readout · face down', 'L2_metal_L1'],
    ])
  })

  it('shows the Chip stack section and hides the single substrate thickness only for a stack', () => {
    const stacked = defaultSettings(designContext(STACK_DESIGN, 'x.py')).model
    const single = defaultSettings(designContext(SINGLE, 'x.py')).model
    expect(isVisible(section('Chip stack'), stacked)).toBe(true)
    expect(isVisible(section('Chip stack'), single)).toBe(false)
    expect(isVisible(field('substrate_thickness'), stacked)).toBe(false)
    expect(isVisible(field('substrate_thickness'), single)).toBe(true)
    expect(single.stack_chips).toEqual([])
    expect(single.layers[0]).not.toHaveProperty('chip')
    expect(stackOf(SINGLE)).toBeNull()
    expect(stackOf({ stack: { active: 'chip1', chips: [{}, {}] } })).toBeNull() // one chip of a stack loaded alone
  })

  it('asks the fill permittivity only for a dielectric fill and validates it', () => {
    const s = defaultSettings(designContext(STACK_DESIGN, 'x.py'))
    expect(isVisible(field('stack_gap_permittivity'), s.model)).toBe(false)
    const filled = { ...s, model: { ...s.model, stack_gap_fill: 'dielectric', stack_gap_permittivity: 0.5 } }
    expect(isVisible(field('stack_gap_permittivity'), filled.model)).toBe(true)
    expect(validateAll(filled).model.stack_gap_permittivity).toBe('Min 1')
    expect(validateAll(withThickness(s)).model).toEqual({}) // once the layers' thicknesses are typed (a stack's chips have their own)
  })

  it('leaves the underbumps out unless asked, also for stored settings that lack the key', () => {
    const ctx = designContext(STACK_DESIGN, 'x.py')
    const s = defaultSettings(ctx)
    expect(s.model.stack_underbumps).toBe(false)
    expect(field('stack_underbumps')).toMatchObject({ type: 'checkbox', label: 'Include underbumps (UBM)' })
    expect(field('stack_underbumps').help).toMatch(/under-bump layer of the IndiumBump component file/)
    expect(field('stack_underbumps').help).toMatch(/UBM thickness/)
    expect(field('stack_underbumps').help).not.toMatch(/\d+\s*nm/) // no built-in thickness
    expect(MODEL.sections.find((x) => x.fields.includes(field('stack_underbumps'))).title).toBe('Chip stack')
    const { stack_underbumps: _u, ...withoutKey } = s.model
    expect(mergeSettings(defaultSettings(ctx), { ...s, model: withoutKey }).model.stack_underbumps).toBe(false)
    expect(normalizeSettings({ ...s, model: { ...s.model, stack_underbumps: true } }).model.stack_underbumps).toBe(true)
  })

  it('the UBM thickness is for the user to set: asked for (required) only while the underbumps are included', () => {
    const s = defaultSettings(designContext(STACK_DESIGN, 'x.py'))
    expect(field('stack_ubm_thickness')).toMatchObject({ type: 'number', unit: 'nm', label: 'UBM thickness' })
    expect(field('stack_ubm_thickness').help).not.toMatch(/\d+\s*nm/)
    expect(MODEL.sections.find((x) => x.fields.includes(field('stack_ubm_thickness'))).title).toBe('Chip stack')
    expect(s.model.stack_ubm_thickness).toBe('') // none filled in
    expect(isVisible(field('stack_ubm_thickness'), s.model)).toBe(false)
    expect(validateAll(s).model.stack_ubm_thickness).toBeUndefined() // off: not asked
    const on = { ...s, model: { ...s.model, stack_underbumps: true } }
    expect(isVisible(field('stack_ubm_thickness'), on.model)).toBe(true)
    expect(validateAll(on).model.stack_ubm_thickness).toBe('Required')
    const typed = { ...on, model: { ...on.model, stack_ubm_thickness: 120 } }
    expect(validateAll(typed).model.stack_ubm_thickness).toBeUndefined()
    expect(normalizeSettings(typed).model.stack_ubm_thickness).toBe(120)
    expect(validateAll({ ...on, model: { ...on.model, stack_ubm_thickness: 0 } }).model.stack_ubm_thickness).toMatch(/^Min/)
  })

  it('sends the per-chip choices to the build with numbers', () => {
    const s = defaultSettings(designContext(STACK_DESIGN, 'x.py'))
    const out = normalizeSettings({ ...s, model: { ...s.model, stack_gap_fill: 'dielectric', stack_gap_permittivity: '3.5' } }).model
    expect(out.stack_gap_permittivity).toBe(3.5)
    expect(out.stack_chips.map((r) => [r.key, r.material])).toEqual([['chip1', 'silicon'], ['chip2', 'sapphire']])
  })
})
