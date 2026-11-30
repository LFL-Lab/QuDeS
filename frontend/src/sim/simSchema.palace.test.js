// The Palace tabs of the simulation schema (sim/simSchema.js PALACE_TABS): the electrostatic and magnetostatic tabs
// open with a read-only "computed" line that explains what Palace will solve for - the page shows `compute(values)`
// as text, nothing to edit or store. Electrostatic gives the capacitance matrix of the signal nets (ground and the
// outer wall at 0 V); magnetostatic drives one unit surface current per signal body to get the inductance matrix.
import { describe, expect, it } from 'vitest'
import { PALACE_TABS } from './simSchema.js'
import { defaultSettings, designContext } from './simSettings.js'

const field = (tabKey, key) =>
  PALACE_TABS.find((t) => t.key === tabKey).sections.flatMap((s) => s.fields).find((f) => f.key === key)

describe('Palace computed explanation lines', () => {
  it('electrostatic: the terminals are every signal body, ground and outer wall at 0 V', () => {
    const f = field('palace_electrostatic', 'about_nets')
    expect(f.type).toBe('computed')
    expect(f.label).toBe('Terminals')
    expect(f.compute({})).toBe('every signal body; ground plane and outer wall at 0 V')
    expect(f.help).toMatch(/capacitance matrix/)
  })

  it('magnetostatic: one current source per signal body', () => {
    const f = field('palace_magnetostatic', 'about_sources')
    expect(f.type).toBe('computed')
    expect(f.label).toBe('Current sources')
    expect(f.compute({})).toBe('one per signal body')
  })

  it('electrostatic is runnable; the computed lines are not stored as settings', () => {
    expect(PALACE_TABS.find((t) => t.key === 'palace_electrostatic').runnable).toBe(true)
    const d = defaultSettings(designContext({ units: 'mm', layers: [1], shapes: [], components: [] }, 'x.py'))
    expect(d.palace_electrostatic.about_nets ?? null).toBeNull()
    expect(d.palace_magnetostatic.about_sources ?? null).toBeNull()
  })
})
