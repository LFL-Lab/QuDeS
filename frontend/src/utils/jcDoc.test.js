import { describe, expect, it } from 'vitest'
import { DEFAULT_HB } from './harmonicBalance.js'
import { emptyDoc, isOwnDoc, normalizeDoc } from './jcDoc.js'

// The JosephsonCircuits engine's document: the sheet plus the harmonic-balance setup, and no sweep or substrate.

describe('a new JosephsonCircuits document', () => {
  it('has the harmonic-balance setup, its engine and nothing drawn', () => {
    const d = emptyDoc('jpa')
    expect(d).toMatchObject({ engine: 'jc', name: 'jpa', components: [], wires: [], hb: DEFAULT_HB })
    expect(d).not.toHaveProperty('sweep')
    expect(d).not.toHaveProperty('substrate')
    expect(d.hb).not.toHaveProperty('sections')
  })

  it('normalizes the sheet and the setup', () => {
    expect(normalizeDoc(null)).toEqual(emptyDoc())
    const d = normalizeDoc({ name: 'x', hb: { mixing: 'both', pumps: [{ freq: '7' }] }, components: [{ id: 'C1', type: 'capacitor' }], sweep: { stop: '99' } })
    expect(d.hb.mixing).toBe('both')
    expect(d.hb.pumps).toEqual([{ freq: '7', port: '1', power: '-100' }])
    expect(d.components[0]).toMatchObject({ id: 'C1', rotation: 0, params: {} })
    expect(d).not.toHaveProperty('sweep')
  })

  it('opens only its own documents', () => {
    expect(isOwnDoc({ engine: 'jc' })).toBe(true)
    expect(isOwnDoc({ engine: 'skrf' })).toBe(false)
    expect(isOwnDoc({ name: 'old' })).toBe(false)
  })
})
