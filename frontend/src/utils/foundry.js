// The foundry a design is made for (doc.foundry, chosen next to Run DRC).
//
// The foundry sets the standard chip and the stacks a design starts from, and the bump
// rules. The app ships one foundry, QPDK, with its open rules. Others are profiles the user adds to the foundry folder
// (user_data/foundries/<id>.json, see docs/foundry/README.md), which the backend reads (/api/foundries).
//
//   none   No foundry. Any chip, a stack of as many chips as wanted, and no bump rules. This is the default.
//   <id>   A profile: { id, label, chip?: {size_x, size_y}, presets?: {single?: [chip], flip?: [chip, chip]},
//          bump_rules?: {min_gap_um, corner_zone_um}, drc_ruleset? }. Chips are in mm, with a
//          thickness in a preset; drc_ruleset is the deck version Run DRC uses.
//
// A design that names no foundry, or one whose profile is not there, is made for no foundry. A design made for a
// foundry's versioned deck (acme3_1) is made for that foundry.
import { useEffect, useState } from 'react'
import { api } from '../api/client.js'

export const NO_FOUNDRY = { id: 'none', label: 'No foundry' }
export const DEFAULT_FOUNDRY = 'none'
// Every known foundry, no foundry first. setFoundries replaces it with what the backend lists.
export let FOUNDRIES = [NO_FOUNDRY]
export const foundryOf = (doc) => doc?.foundry ?? DEFAULT_FOUNDRY

// The chip size (mm) of a design made for no foundry.
const FREE_CHIP = { size_x: 5, size_y: 3 }
// Components that re-render when the foundry list changes (useFoundries).
const listeners = new Set()

/**
 * Replace the known foundries.
 *
 * @param {object[]} list The profiles from /api/foundries. "none" is always kept, first.
 */
export function setFoundries(list) {
  FOUNDRIES = [NO_FOUNDRY, ...(list ?? []).filter((f) => f && f.id && f.id !== 'none')]
  for (const notify of listeners) notify(FOUNDRIES)
}

// A foundry's rule deck is the vault file named after it (acme.json), or after it with a version (acme3_1.json,
// acme_2025.json). The rule set id is the file name, and the version is the digits after the foundry's id.
const deckOf = (id, f) => typeof id === 'string' && (id === f || (id.startsWith(f) && /^[0-9_]/.test(id.slice(f.length))))
const versionOf = (id, f) => id.slice(f.length).split(/[^0-9]+/).filter(Boolean).map(Number)

// Sort comparator for version number lists, highest version first. A missing part counts as lower than any number.
const newerFirst = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const partA = a[i] ?? -1
    const partB = b[i] ?? -1
    if (partA !== partB) return partB - partA
  }
  return 0
}

/**
 * The foundry an id belongs to.
 *
 * @param {string} id A foundry or rule set id.
 * @returns {string} A profile's own id, the profile whose versioned deck it names (acme3_1 gives acme), or else the
 *   id itself. When several profiles match, the longest id wins.
 */
export function baseFoundry(id) {
  if (!id || FOUNDRIES.some((f) => f.id === id)) return id
  const bases = FOUNDRIES.filter((f) => f.id !== 'none' && deckOf(id, f.id))
  return bases.sort((a, b) => b.id.length - a.id.length)[0]?.id ?? id
}

/**
 * The profile of a foundry.
 *
 * @param {string} id A foundry id, or a versioned deck id that names the foundry.
 * @returns {object|null} The profile, or null for no foundry or an unknown one.
 */
export function profileOf(id) {
  if (!id || id === 'none') return null
  const base = baseFoundry(id)
  return FOUNDRIES.find((f) => f.id === base && f.id !== 'none') ?? null
}

/**
 * The rule set Run DRC uses.
 *
 * @param {string} want A foundry's or a rule set's id.
 * @param {{id: string}[]} rulesets The backend's rule sets.
 * @returns {string|null} For a foundry whose profile names a deck (drc_ruleset) that exists, that deck. Otherwise the
 *   rule set with that id when there is one, and for a foundry without one, its newest versioned deck (acme3_1 before
 *   acme3 before acme2_9, compared as numbers). Null when there is none.
 */
export function rulesetFor(want, rulesets) {
  if (!want || !Array.isArray(rulesets)) return null
  const profile = FOUNDRIES.find((f) => f.id === want && f.id !== 'none')
  if (profile?.drc_ruleset && rulesets.some((r) => r.id === profile.drc_ruleset)) return profile.drc_ruleset
  if (rulesets.some((r) => r.id === want)) return want
  if (!profile) return null
  const decks = rulesets.map((r) => r.id).filter((id) => deckOf(id, want))
  decks.sort((a, b) => newerFirst(versionOf(a, want), versionOf(b, want)))
  return decks[0] ?? null
}

/** A foundry's standard chip size (mm); no foundry, or a profile without a chip, gets the free chip. */
export const chipOf = (foundry) => ({ ...(profileOf(foundry)?.chip ?? FREE_CHIP) })

/**
 * The stacks a foundry's designs start from.
 *
 * @param {string} foundry The foundry id.
 * @returns {string[]|null} stackDoc PRESETS ids from the profile, or null for as many chips as wanted (setChipCount).
 */
export function presetsOf(foundry) {
  const ids = Object.keys(profileOf(foundry)?.presets ?? {})
  return ids.length ? ids : null
}

/**
 * The fixed chip sizes and thicknesses of a foundry's preset.
 *
 * @param {string} foundry The foundry id.
 * @param {string} preset The preset id.
 * @returns {object[]|null} The chips, bottom chip first, in mm. Null when stackDoc should work them out from the chip.
 */
export function presetSizes(foundry, preset) {
  const chips = profileOf(foundry)?.presets?.[preset]
  return chips ? chips.map((chip) => ({ ...chip })) : null
}

/**
 * The bump rules of a foundry.
 *
 * @param {string} foundry The foundry id.
 * @returns {{min_gap: number, corner_zone: number}} The rules in mm; 0 means not checked.
 */
export function bumpRulesOf(foundry) {
  const rules = profileOf(foundry)?.bump_rules ?? {}
  return { min_gap: (rules.min_gap_um ?? 0) / 1000, corner_zone: (rules.corner_zone_um ?? 0) / 1000 }
}

// The pending or finished request for the foundry profiles, shared by every caller.
let loading = null

/**
 * Ask the backend for the foundry profiles, once per page load.
 *
 * @param {boolean} [again] Ask again even when they were loaded.
 * @returns {Promise<void>} Settles when the list is set; a failed request leaves it as it was.
 */
export function loadFoundries(again = false) {
  if (!loading || again) {
    loading = Promise.resolve()
      .then(() => api.foundries())
      .then((response) => setFoundries(response?.foundries))
      .catch(() => {})
  }
  return loading
}

/**
 * The known foundries, loaded from the backend on first use.
 *
 * @returns {object[]} The foundry list; the component re-renders when it changes.
 */
export function useFoundries() {
  const [list, setList] = useState(FOUNDRIES)
  useEffect(() => {
    listeners.add(setList)
    loadFoundries()
    return () => listeners.delete(setList)
  }, [])
  return list
}
