// designState: the module-level singleton that keeps the Design page's state
// across route changes. Only the display toggles and the simulation-settings
// tab state are persisted (localStorage 'ansysSim.designViewer.v1'); the
// design itself is re-fetched from the backend (GET /design/current).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const KEY = 'ansysSim.designViewer.v1'

// The module reads storage once at import: re-import it fresh per test.
async function freshModule() {
  vi.resetModules()
  return import('./designState.js')
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('designState', () => {
  it('starts empty: no design, Object mode, default display toggles, Model tab', async () => {
    const { default: s, DEFAULT_VISIBILITY } = await freshModule()
    expect(s.result).toBeNull()
    expect(s.selected).toBeNull()
    expect(s.selectedComps).toEqual([])
    expect(s.selectedShapes).toEqual([])
    expect(s.exportGds).toBe(false)
    expect(s.mode).toBe('component')
    expect(s.visibility).toEqual(DEFAULT_VISIBILITY)
    expect(s.simTab).toBe('model')
    expect(s.simCollapsed).toBe(false)
  })

  it('default display: ground, metal, junctions, chip outline, bumps and underbumps on; cutout outlines and helpers off', async () => {
    const { DEFAULT_VISIBILITY } = await freshModule()
    expect(DEFAULT_VISIBILITY).toEqual({
      ground: true, metal: true, cutouts: false, junctions: true, helpers: false, chips: true, bumps: true, underbumps: true,
      hiddenLayers: [],
    })
  })

  it('persistDesignState stores only visibility, simTab and simCollapsed', async () => {
    const { default: s, persistDesignState } = await freshModule()
    s.result = { big: 'design' }
    s.mode = 'port'
    s.visibility = { ...s.visibility, helpers: true }
    s.simTab = 'drivenmodal'
    s.simCollapsed = true
    persistDesignState()
    expect(JSON.parse(localStorage.getItem(KEY))).toEqual({
      visibility: { ...s.visibility },
      simTab: 'drivenmodal',
      simCollapsed: true,
    })
  })

  it('restores the persisted toggles on the next load, merged over the defaults', async () => {
    localStorage.setItem(KEY, JSON.stringify({ visibility: { helpers: true, hiddenLayers: [2] }, simTab: 'q3d', simCollapsed: true }))
    const { default: s } = await freshModule()
    expect(s.visibility).toMatchObject({ helpers: true, ground: true, hiddenLayers: [2] })
    expect(s.simTab).toBe('q3d')
    expect(s.simCollapsed).toBe(true)
  })

  it('ignores corrupt or wrongly typed storage', async () => {
    localStorage.setItem(KEY, '{not json')
    let { default: s } = await freshModule()
    expect(s.simTab).toBe('model')
    localStorage.setItem(KEY, JSON.stringify({ simTab: 3, simCollapsed: 'yes' }))
    ;({ default: s } = await freshModule())
    expect(s.simTab).toBe('model')
    expect(s.simCollapsed).toBe(false)
  })

  it('persisting never throws when storage is unavailable', async () => {
    const { persistDesignState } = await freshModule()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded')
    })
    expect(() => persistDesignState()).not.toThrow()
  })
})
