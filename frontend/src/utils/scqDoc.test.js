import { describe, expect, it } from 'vitest'
import { DIAG_OPTIONS, ENGINE, emptyDoc, isOwnDoc, normalizeDoc } from './scqDoc.js'

// The scqubits engine's document: the sheet and the settings of the diagonalization, and only that - never another engine's sections.

const sheet = {
  components: [{ id: 'Q1', type: 'transmon', x: 0, y: 0, rotation: 0, mirror: false, params: { EJ: '15' } }],
  wires: [{ id: 'w1', a: { component: 'Q1', terminal: 'l' }, b: { component: 'Q1', terminal: 'l' } }],
}

describe('the scqubits document', () => {
  it('starts empty with its engine name and the default diagonalization', () => {
    expect(emptyDoc()).toEqual({ engine: 'scq', name: 'schematic', settings: { diag: 'default' }, components: [], wires: [] })
    expect(ENGINE).toBe('scq')
    expect(DIAG_OPTIONS.map((o) => o.value)).toEqual(['default', 'dense', 'sparse'])
  })

  it('fills in what a saved document leaves out (rotation, mirror, route) and keeps the rest', () => {
    const doc = normalizeDoc({ engine: 'scq', name: 'qr', settings: { diag: 'sparse' }, components: [{ id: 'R1', type: 'oscillator' }], wires: [{ id: 'w', a: {}, b: {} }] })
    expect(doc).toMatchObject({ engine: 'scq', name: 'qr', settings: { diag: 'sparse' } })
    expect(doc.components[0]).toEqual({ id: 'R1', type: 'oscillator', x: 0, y: 0, rotation: 0, mirror: false, params: {} })
    expect(doc.wires[0].route).toBe('hv')
  })

  it('falls back to the default diagonalization for an unknown one and to an empty sheet for rubbish', () => {
    expect(normalizeDoc({ settings: { diag: 'magic' }, ...sheet }).settings.diag).toBe('default')
    expect(normalizeDoc(null)).toEqual(emptyDoc())
    expect(normalizeDoc('x')).toEqual(emptyDoc())
    expect(normalizeDoc({ name: 7 }).name).toBe('schematic')
  })

  it("does not carry the other engines' sections", () => {
    const doc = normalizeDoc({ engine: 'skrf', hb: { npump: '4' }, sweep: { start: '1' }, substrate: {}, ...sheet })
    expect(doc).not.toHaveProperty('hb')
    expect(doc).not.toHaveProperty('sweep')
    expect(doc).not.toHaveProperty('substrate')
  })

  it('opens only documents that say they are its own', () => {
    expect(isOwnDoc({ engine: 'scq' })).toBe(true)
    for (const other of [{ engine: 'skrf' }, { engine: 'jc' }, {}, null, 'scq']) expect(isOwnDoc(other)).toBe(false)
  })
})
