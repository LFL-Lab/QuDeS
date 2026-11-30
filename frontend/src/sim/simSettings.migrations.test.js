// Settings are stored in localStorage as { version, settings }. On load, migrateSettings brings settings saved with an
// earlier version up to SETTINGS_VERSION, and mergeSettings fills in today's defaults.
import { beforeEach, describe, expect, it } from 'vitest'
import {
  FLUSH_SETTINGS_EVENT,
  SETTINGS_VERSION,
  defaultSettings,
  designContext,
  flushSettings,
  forgetSettings,
  loadSettings,
  migrateSettings,
  saveSettings,
} from './simSettings.js'

const DESIGN = { units: 'mm', chips: [{ name: 'main' }], layers: [1], components: [], jj_points: [] }
const ctx = () => designContext(DESIGN, 'chip.py')
const KEY = (path) => `ansysSim.simSettings.v1:${path}`

describe('migrateSettings', () => {
  it('is at version 1', () => {
    expect(SETTINGS_VERSION).toBe(1)
  })

  it('passes non-objects through untouched', () => {
    expect(migrateSettings(null, 1)).toBeNull()
    expect(migrateSettings(undefined, 1)).toBeUndefined()
    expect(migrateSettings('x', 1)).toBe('x')
  })

  it('leaves current-version settings alone, with or without a version', () => {
    const s = { model: { substrate_thickness: 500, layers: [{ model: 'sheet', thickness: 0.2 }] }, q3d: { max_passes: 12 } }
    const copy = structuredClone(s)
    expect(migrateSettings(s, SETTINGS_VERSION)).toEqual(copy)
    expect(migrateSettings(s)).toEqual(copy)
    expect(s).toEqual(copy)
  })
})

describe('storage: saveSettings / loadSettings / forgetSettings', () => {
  beforeEach(() => localStorage.clear())

  it('saves under a per-script key with the current version', () => {
    const s = defaultSettings(ctx())
    saveSettings('D:\\a.py', s)
    const raw = JSON.parse(localStorage.getItem(KEY('D:\\a.py')))
    expect(raw.version).toBe(SETTINGS_VERSION)
    expect(raw.settings.model.top_cell).toBe('TOP')
  })

  it('returns the defaults when nothing (or garbage) is stored', () => {
    // Generated row keys (the default sweep) are random, so compare without them.
    const noSweeps = (s) => ({
      ...s,
      drivenmodal: { ...s.drivenmodal, sweeps: s.drivenmodal.sweeps.length },
      driventerminal: { ...s.driventerminal, sweeps: s.driventerminal.sweeps.length },
    })
    const { _inherited, ...loaded } = loadSettings('none.py', ctx())
    expect(noSweeps(loaded)).toEqual(noSweeps(defaultSettings(ctx())))
    localStorage.setItem(KEY('bad.py'), '{not json')
    expect(loadSettings('bad.py', ctx()).model.top_cell).toBe('TOP')
  })

  it('round-trips typed values', () => {
    const s = defaultSettings(ctx())
    s.model.top_cell = 'CHIP'
    s.q3d.max_passes = 33
    saveSettings('rt.py', s)
    const back = loadSettings('rt.py', ctx())
    expect(back.model.top_cell).toBe('CHIP')
    expect(back.q3d.max_passes).toBe(33)
  })

  it('a 2D sheet chosen on a fresh script survives the first reload', () => {
    const s = defaultSettings(ctx())
    s.model.layers[0].model = 'sheet'
    saveSettings('fresh.py', s)
    expect(loadSettings('fresh.py', ctx()).model.layers[0].model).toBe('sheet')
  })

  it('forgetSettings removes the settings, counting them', () => {
    saveSettings('f.py', defaultSettings(ctx()))
    loadSettings('f.py', ctx())
    saveSettings('other.py', defaultSettings(ctx()))
    expect(forgetSettings('f.py')).toBe(1)
    expect(localStorage.getItem(KEY('f.py'))).toBeNull()
    expect(localStorage.getItem(KEY('other.py'))).not.toBeNull()
    expect(forgetSettings('f.py')).toBe(0)
  })

  it('a missing script path uses the empty key', () => {
    saveSettings(undefined, defaultSettings(ctx()))
    expect(localStorage.getItem(KEY(''))).not.toBeNull()
    expect(forgetSettings(null)).toBe(1)
  })
})

describe('flushSettings', () => {
  it('tells the open settings panel to store what it has now', () => {
    let heard = 0
    const listener = () => heard++
    window.addEventListener(FLUSH_SETTINGS_EVENT, listener)
    flushSettings()
    window.removeEventListener(FLUSH_SETTINGS_EVENT, listener)
    expect(heard).toBe(1)
  })
})
