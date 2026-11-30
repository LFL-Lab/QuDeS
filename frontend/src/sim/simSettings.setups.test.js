// Several setups per Ansys simulation (sim/simSettings.js): the first setup is the tab's own values, the others are
// `more_setups` - each holding the fields of the tab's setup sections (simSchema.js `setup: true`): its own adaptive
// settings and, in HFSS driven, its own sweeps (none, one or several).
import { describe, expect, it } from 'vitest'
import { SIM_TABS } from './simSchema.js'
import {
  defaultSettings,
  designContext,
  mergeSettings,
  newSetup,
  normalizeSettings,
  setupErrors,
  setupFields,
  setupsOf,
  validateTab,
} from './simSettings.js'

const tab = (key) => SIM_TABS.find((t) => t.key === key)
const defaults = () => defaultSettings(designContext({ units: 'mm', layers: [1], shapes: [], components: [] }, 'D:/x/chip.py'))

describe('setups', () => {
  it('the setup sections of each Ansys simulation hold its setup fields; design fields are not among them', () => {
    const dm = setupFields(tab('drivenmodal')).map((f) => f.key)
    expect(dm).toEqual(expect.arrayContaining(['setup_name', 'solution_freq', 'max_passes', 'sweeps', 'interp_tol']))
    expect(dm).not.toContain('design_name')
    expect(dm).not.toContain('ports')
    for (const key of ['maxwell', 'q3d', 'q2d', 'eigenmode', 'drivenmodal', 'driventerminal']) {
      expect(setupFields(tab(key)).map((f) => f.key)).toContain('setup_name')
    }
  })

  it('a new setup copies the one it is made from, under the next free name, with fresh sweep rows', () => {
    const v = defaults().drivenmodal
    const s2 = newSetup(tab('drivenmodal'), v, v)
    expect(s2.setup_name).toBe('Setup2')
    expect(s2.solution_freq).toBe(v.solution_freq)
    expect(s2.sweeps).toHaveLength(v.sweeps.length)
    expect(s2.sweeps[0].key).not.toBe(v.sweeps[0].key)
    expect(s2).not.toHaveProperty('design_name')
    const withTwo = { ...v, more_setups: [s2] }
    expect(newSetup(tab('drivenmodal'), withTwo, s2).setup_name).toBe('Setup3')
    expect(setupsOf(tab('drivenmodal'), withTwo).map((s) => s.setup_name)).toEqual(['Setup1', 'Setup2'])
  })

  it('each further setup is checked on its own: its fields, its sweeps, and a name no other setup has', () => {
    const v = defaults().drivenmodal
    const bad = { ...newSetup(tab('drivenmodal'), v, v), setup_name: 'Setup1', max_passes: 'x',
      sweeps: [{ key: 's1', name: 'A', sweep_type: 'Discrete', start: 5, stop: 4, points: 11 }] }
    const errors = validateTab(tab('drivenmodal'), { ...v, more_setups: [bad, { ...bad, setup_name: 'Other', sweeps: [] }] })
    expect(errors['more_setups.0.setup_name']).toBe('Another setup has this name')
    expect(errors['more_setups.0.max_passes']).toBe('Not a number')
    expect(errors['more_setups.0.sweeps.s1.stop']).toBe('Must be above start')
    expect(errors).not.toHaveProperty('max_passes') // the first setup is fine
    expect(setupErrors(errors, 1)).toMatchObject({ setup_name: 'Another setup has this name', max_passes: 'Not a number' })
    expect(setupErrors(errors, 0)).toEqual({})
    expect(setupErrors(errors, 2)).toMatchObject({ max_passes: 'Not a number' }) // a setup with no sweeps is fine
    expect(setupErrors(errors, 2)).not.toHaveProperty('setup_name')
  })

  it('the setups survive storage and are typed for the build', () => {
    const d = defaults()
    const s2 = { ...newSetup(tab('q3d'), d.q3d, d.q3d), max_passes: '7', percent_error: '0.01', junk: 1 }
    const merged = mergeSettings(d, { ...d, q3d: { ...d.q3d, more_setups: [s2, null] } })
    expect(merged.q3d.more_setups).toHaveLength(1)
    expect(merged.q3d.more_setups[0]).not.toHaveProperty('junk')
    const out = normalizeSettings(merged)
    expect(out.q3d.more_setups[0]).toMatchObject({ setup_name: 'Setup2', max_passes: 7, percent_error: 0.01 })
  })
})
