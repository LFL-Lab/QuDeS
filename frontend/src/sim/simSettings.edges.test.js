// Simulation settings (sim/simSettings.js) - the edge cases of setups, stored-value merging, cross-field checks and the
// typed copy for the build that the other simSettings tests leave out.
//
// Reminders of the model:
//   - every tab of SIM_TABS / PALACE_TABS / MESH_TAB holds its values; an Ansys tab has one or more setups - the
//     first is the tab's own values, the others are `more_setups`, each holding only the fields of the tab's setup
//     sections (`setup: true` in simSchema.js);
//   - mergeSettings lays stored values over today's defaults, dropping what does not fit (a select option that is
//     gone, a table that is not a list of rows);
//   - newSetup / portsOnlyChange pick setup names (Setup2, PortsOnly, PortsOnly2, ...);
//   - validateTab checks single fields and then cross-field rules (start below stop, step within the sweep);
//   - normalizeSettings turns number fields into numbers ('' -> null) for the build, further setups included.
import { describe, expect, it } from 'vitest'
import { PALACE_TABS, SIM_TABS } from './simSchema.js'
import {
  defaultSettings,
  designContext,
  mergeSettings,
  newSetup,
  normalizeSettings,
  portsOnlyChange,
  setupsOf,
  validateTab,
} from './simSettings.js'

const tab = (key) => [...SIM_TABS, ...PALACE_TABS].find((t) => t.key === key)
const defaults = () => defaultSettings(designContext({ units: 'mm', layers: [1], shapes: [], components: [] }, 'D:/x/chip.py'))

describe('mergeSettings: stored further setups', () => {
  it('a further setup keeps its own values; a sweeps value that is not a list becomes no sweeps; a vanished option falls back to the default', () => {
    const d = defaults()
    const stored = {
      drivenmodal: {
        more_setups: [
          { setup_name: 'Fine', max_passes: 30, sweeps: 'garbage', basis_order: 'no-such-order' },
          null, // junk entries are dropped
          { setup_name: 'Two', sweeps: [{ key: 'r1', name: 'A' }, 7, null] },
        ],
      },
    }
    const out = mergeSettings(d, stored).drivenmodal.more_setups
    expect(out).toHaveLength(2)
    expect(out[0].setup_name).toBe('Fine')
    expect(out[0].max_passes).toBe(30)
    expect(out[0].sweeps).toEqual([])
    expect(out[0].basis_order).toBe(d.drivenmodal.basis_order)
    expect(out[0].solution_freq).toBe(d.drivenmodal.solution_freq) // not stored: the default
    expect(out[1].sweeps).toEqual([{ key: 'r1', name: 'A' }]) // only object rows
  })

  it('a tab without setup sections ignores stored more_setups', () => {
    const out = mergeSettings(defaults(), { palace_driven: { more_setups: [{ min_ghz: 1 }] } })
    expect(out.palace_driven).not.toHaveProperty('more_setups')
  })
})

describe('setups of a tab without setup sections', () => {
  it('is just the tab\'s own values', () => {
    const v = defaults().palace_driven
    expect(setupsOf(tab('palace_driven'), v)).toEqual([v])
  })
})

describe('newSetup names', () => {
  it('skips a SetupN name already taken by a renamed setup', () => {
    const v = defaults().drivenmodal
    const values = { ...v, more_setups: [{ ...newSetup(tab('drivenmodal'), v, v), setup_name: 'Setup3' }] }
    // two setups -> would be Setup3, which is taken -> Setup4
    expect(newSetup(tab('drivenmodal'), values, v).setup_name).toBe('Setup4')
  })

  it('a setup made from nothing has no table rows', () => {
    const v = defaults().drivenmodal
    const s = newSetup(tab('drivenmodal'), v, undefined)
    expect(s.sweeps).toEqual([])
    expect(s.setup_name).toBe('Setup2')
  })

  it('a copy of a ports-only setup is ports-only too: PortsOnly when free, then PortsOnly2, PortsOnly3', () => {
    const t = tab('driventerminal')
    const v = { ...defaults().driventerminal, setup_name: 'Setup1' }
    const po = { ...newSetup(t, v, v), ports_only: true, setup_name: 'Main' }
    expect(newSetup(t, v, po).setup_name).toBe('PortsOnly')
    const withPo = { ...v, more_setups: [{ ...po, setup_name: 'PortsOnly' }] }
    expect(newSetup(t, withPo, po).setup_name).toBe('PortsOnly2')
    const withTwo = { ...v, more_setups: [{ ...po, setup_name: 'PortsOnly' }, { ...po, setup_name: 'PortsOnly2' }] }
    expect(newSetup(t, withTwo, po).setup_name).toBe('PortsOnly3')
  })
})

describe('portsOnlyChange: ticking / unticking "Solve ports only" on setup i', () => {
  const t = tab('driventerminal')
  const base = () => ({ ...defaults().driventerminal, setup_name: 'Setup1' })

  it('ticking names the setup PortsOnly, or the next free PortsOnlyN when another setup has it', () => {
    const v = base()
    expect(portsOnlyChange(t, v, 0, true)).toEqual({ ports_only: true, setup_name: 'PortsOnly' })
    const two = { ...v, more_setups: [{ setup_name: 'PortsOnly' }] }
    expect(portsOnlyChange(t, two, 0, true)).toEqual({ ports_only: true, setup_name: 'PortsOnly2' })
  })

  it('a setup already named PortsOnlyN keeps that name when ticked, unless another setup has it too', () => {
    const v = { ...base(), setup_name: 'PortsOnly5' }
    expect(portsOnlyChange(t, v, 0, true)).toEqual({ ports_only: true, setup_name: 'PortsOnly5' })
    const clash = { ...v, more_setups: [{ setup_name: 'PortsOnly5' }] }
    expect(portsOnlyChange(t, clash, 0, true).setup_name).toBe('PortsOnly')
  })

  it('unticking a setup the user renamed only clears the flag', () => {
    expect(portsOnlyChange(t, { ...base(), setup_name: 'MyPorts' }, 0, false)).toEqual({ ports_only: false })
  })

  it('unticking a PortsOnly setup gives it the first free SetupN', () => {
    const v = { ...base(), setup_name: 'Setup1', more_setups: [{ setup_name: 'PortsOnly' }, { setup_name: 'Setup2' }] }
    expect(portsOnlyChange(t, v, 1, false)).toEqual({ ports_only: false, setup_name: 'Setup3' })
    const first = { ...base(), setup_name: 'PortsOnly' }
    expect(portsOnlyChange(t, first, 0, false)).toEqual({ ports_only: false, setup_name: 'Setup1' })
  })

  it('a setup index past the end counts as unnamed', () => {
    expect(portsOnlyChange(t, base(), 9, true)).toEqual({ ports_only: true, setup_name: 'PortsOnly' })
    expect(portsOnlyChange(t, base(), 9, false)).toEqual({ ports_only: false })
  })
})

describe('Palace driven sweep checks', () => {
  const v = () => defaults().palace_driven

  it('the default sweep (4 - 8 GHz in 0.01 GHz steps) is valid', () => {
    const e = validateTab(tab('palace_driven'), v())
    expect(e).not.toHaveProperty('max_ghz')
    expect(e).not.toHaveProperty('step_ghz')
  })

  it('a stop at or below the start is "Must be above start"', () => {
    expect(validateTab(tab('palace_driven'), { ...v(), min_ghz: 8, max_ghz: 8 }).max_ghz).toBe('Must be above start')
  })

  it('a step larger than the sweep is "Larger than the sweep"', () => {
    expect(validateTab(tab('palace_driven'), { ...v(), min_ghz: 4, max_ghz: 5, step_ghz: 2 }).step_ghz).toBe('Larger than the sweep')
  })

  it('a blank start skips the cross checks (the field itself is "Required")', () => {
    const e = validateTab(tab('palace_driven'), { ...v(), min_ghz: '' })
    expect(e.min_ghz).toBe('Required')
    expect(e).not.toHaveProperty('max_ghz')
  })
})

describe('normalizeSettings: further setups are typed for the build', () => {
  it('number fields and number columns of their sweeps become numbers, blank -> null', () => {
    const s = defaults()
    const v = s.drivenmodal
    const more = { ...newSetup(tab('drivenmodal'), v, v), max_passes: '12', solution_freq: '' }
    more.sweeps = more.sweeps.map((r) => ({ ...r, start: '1', stop: 'abc' }))
    const out = normalizeSettings({ ...s, drivenmodal: { ...v, more_setups: [more, { setup_name: 'Bare' }] } })
    const [m0, m1] = out.drivenmodal.more_setups
    expect(m0.max_passes).toBe(12)
    expect(m0.solution_freq).toBeNull()
    expect(m0.sweeps[0].start).toBe(1)
    expect(m0.sweeps[0].stop).toBeNull() // not a number
    expect(m1.setup_name).toBe('Bare')
    expect(m1.sweeps).toEqual([]) // no sweeps stored -> none
  })
})
