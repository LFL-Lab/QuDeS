import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import {
  DEFAULT_FOUNDRY, FOUNDRIES, NO_FOUNDRY, bumpRulesOf, chipOf, foundryOf, loadFoundries, presetSizes, presetsOf, profileOf, setFoundries, useFoundries,
} from './foundry.js'
import { emptyDoc } from './layoutDoc.js'
import { applyPreset, isStacked, setChipCount, stackOf } from './stackDoc.js'
import { api } from '../api/client.js'

// The design's foundry (utils/foundry.js): no foundry is built in; each one is a profile the backend lists (/api/foundries).
// A made-up profile stands in for one here.
const EXAMPLE = {
  id: 'example',
  label: 'Example',
  chip: { size_x: 6, size_y: 6 },
  presets: {
    single: [{ size_x: 6, size_y: 6, thickness: 0.5 }],
    flip: [{ size_x: 6, size_y: 6, thickness: 0.5 }, { size_x: 5, size_y: 5, thickness: 0.5 }],
  },
  bump_rules: { min_gap_um: 25, corner_zone_um: 250 },
}

afterEach(() => {
  setFoundries([])
  vi.restoreAllMocks()
})

describe('no foundry', () => {
  it('is the default and the only one known until profiles are loaded', () => {
    expect(DEFAULT_FOUNDRY).toBe('none')
    expect(foundryOf({})).toBe('none')
    expect(FOUNDRIES).toEqual([NO_FOUNDRY])
    expect(emptyDoc('metal').foundry).toBe('none')
    expect(emptyDoc('metal').chip).toEqual({ size_x: 5, size_y: 3 })
    expect(profileOf('none')).toBeNull()
    expect(presetsOf('none')).toBeNull()
    expect(presetSizes('none', 'flip')).toBeNull()
    expect(bumpRulesOf('none')).toEqual({ min_gap: 0, corner_zone: 0 })
  })

  it('a foundry with no profile is no foundry', () => {
    expect(profileOf('other')).toBeNull()
    expect(chipOf('other')).toEqual({ size_x: 5, size_y: 3 })
    expect(presetsOf('other')).toBeNull()
    expect(bumpRulesOf('other')).toEqual({ min_gap: 0, corner_zone: 0 })
  })

  it('as many chips as wanted, added on top facing the other way; one is a single chip again', () => {
    let d = emptyDoc('metal', 'x', 'none')
    d = setChipCount(d, 3)
    expect(stackOf(d).map((c) => c.flipped)).toEqual([false, true, false])
    d = setChipCount(d, 2)
    expect(stackOf(d)).toHaveLength(2)
    d = setChipCount(d, 1)
    expect(isStacked(d)).toBe(false)
  })

  it('a stack started without a foundry has no thickness or gap: they are for the user to type', () => {
    const free = stackOf(applyPreset(emptyDoc('metal'), 'flip', presetSizes('none', 'flip')))
    expect(free.map((c) => [c.thickness, c.gap])).toEqual([[null, 0], [null, null]])
  })
})

describe('a foundry profile', () => {
  it('sets the standard chip, the presets with their chip sizes and thicknesses, and the bump rules', () => {
    setFoundries([EXAMPLE])
    expect(FOUNDRIES.map((f) => f.id)).toEqual(['none', 'example'])
    expect(profileOf('example')).toBe(EXAMPLE)
    expect(chipOf('example')).toEqual({ size_x: 6, size_y: 6 })
    expect(emptyDoc('metal', '', 'example').chip).toEqual({ size_x: 6, size_y: 6 })
    expect(presetsOf('example')).toEqual(['single', 'flip'])
    const flip = stackOf(applyPreset(emptyDoc('metal', '', 'example'), 'flip', presetSizes('example', 'flip')))
    expect(flip.map((c) => [c.size_x, c.size_y, c.thickness, c.flipped])).toEqual([[6, 6, 0.5, false], [5, 5, 0.5, true]])
    expect(bumpRulesOf('example').min_gap).toBeCloseTo(0.025, 12)
    expect(bumpRulesOf('example').corner_zone).toBeCloseTo(0.25, 12)
  })

  it('a profile list never drops no foundry, nor takes one named "none"', () => {
    setFoundries([{ id: 'none', label: 'Mine' }, EXAMPLE, null])
    expect(FOUNDRIES).toEqual([NO_FOUNDRY, EXAMPLE])
    setFoundries(undefined)
    expect(FOUNDRIES).toEqual([NO_FOUNDRY])
  })

  it('the profiles are loaded from the backend and the hook re-renders with them', async () => {
    const spy = vi.spyOn(api, 'foundries').mockResolvedValue({ foundries: [NO_FOUNDRY, EXAMPLE], errors: [], folder: 'x' })
    await loadFoundries(true)
    expect(spy).toHaveBeenCalled()
    expect(FOUNDRIES.map((f) => f.id)).toEqual(['none', 'example'])
    setFoundries([])
    const { result } = renderHook(() => useFoundries())
    expect(result.current.map((f) => f.id)).toEqual(['none'])
    act(() => setFoundries([EXAMPLE]))
    await waitFor(() => expect(result.current.map((f) => f.id)).toEqual(['none', 'example']))
  })

  it('a backend that fails leaves no foundry', async () => {
    vi.spyOn(api, 'foundries').mockRejectedValue(new Error('500 down'))
    await loadFoundries(true)
    expect(FOUNDRIES).toEqual([NO_FOUNDRY])
  })
})
