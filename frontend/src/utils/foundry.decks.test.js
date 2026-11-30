import { afterEach, describe, expect, it } from 'vitest'
import { baseFoundry, chipOf, presetSizes, presetsOf, profileOf, rulesetFor, setFoundries } from './foundry.js'

// A foundry's rule deck may carry a version in its file name (acme3_1.json): the foundry uses the deck its profile
// names (drc_ruleset), else its own (acme), else its newest versioned deck, and a design made for a versioned deck keeps
// that foundry's chip and stacks. Made-up profiles.

const sets = (...ids) => ids.map((id) => ({ id }))
const ACME = {
  id: 'acme', label: 'Acme', chip: { size_x: 6, size_y: 6 },
  presets: { single: [{ size_x: 6, size_y: 6, thickness: 0.4 }], flip: [{ size_x: 6, size_y: 6, thickness: 0.4 }, { size_x: 4, size_y: 4, thickness: 0.4 }] },
}
const PINNED = { id: 'pinned', label: 'Pinned', drc_ruleset: 'pinned2' }

afterEach(() => setFoundries([]))

describe('rulesetFor', () => {
  it('a rule set of that id is used as it is', () => {
    setFoundries([ACME])
    expect(rulesetFor('acme', sets('acme', 'acme3_1'))).toBe('acme')
    expect(rulesetFor('other', sets('acme', 'other'))).toBe('other')
  })

  it('a foundry without its own deck uses its newest versioned deck', () => {
    setFoundries([ACME])
    expect(rulesetFor('acme', sets('acme3_1'))).toBe('acme3_1')
    expect(rulesetFor('acme', sets('alpha', 'acme2_9', 'acme3', 'acme3_1', 'zeta'))).toBe('acme3_1')
    expect(rulesetFor('acme', sets('acme3_10', 'acme3_9'))).toBe('acme3_10') // numbers, not letters
    expect(rulesetFor('acme', sets('acme_2025', 'acme_2024'))).toBe('acme_2025')
  })

  it('a profile that names its deck uses that one when it is there', () => {
    setFoundries([PINNED])
    expect(rulesetFor('pinned', sets('pinned', 'pinned2', 'pinned3'))).toBe('pinned2')
    expect(rulesetFor('pinned', sets('pinned', 'pinned3'))).toBe('pinned') // not there: as without it
  })

  it('a name that only starts the same is not a deck of the foundry; nothing found is null', () => {
    setFoundries([ACME])
    expect(rulesetFor('acme', sets('acmex', 'alpha'))).toBeNull()
    expect(rulesetFor('acme', [])).toBeNull()
    expect(rulesetFor('none', sets('none1'))).toBeNull()
    expect(rulesetFor('alpha', sets('alpha2'))).toBeNull() // only a foundry looks for versioned decks
    expect(rulesetFor(null, sets('acme'))).toBeNull()
  })
})

describe('a design made for a versioned deck', () => {
  it('keeps the foundry it belongs to', () => {
    setFoundries([ACME])
    expect(baseFoundry('acme3_1')).toBe('acme')
    expect(baseFoundry('acme')).toBe('acme')
    expect(baseFoundry('acmex')).toBe('acmex')
    expect(profileOf('acmex')).toBeNull()
    expect(chipOf('acme3_1')).toEqual(chipOf('acme'))
    expect(presetsOf('acme3_1')).toEqual(['single', 'flip'])
    expect(presetSizes('acme3_1', 'flip')).toEqual(presetSizes('acme', 'flip'))
  })

  it('a profile without a chip gives the free chip', () => {
    setFoundries([PINNED])
    expect(chipOf('pinned')).toEqual({ size_x: 5, size_y: 3 })
  })
})
