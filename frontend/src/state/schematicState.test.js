import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STORAGE_KEYS, loadEngine, loadSchematicDoc, persistEngine, persistSchematicDoc } from './schematicState.js'

// Each Schematic engine keeps its document in the browser under its own key and reads only that key.

const sheet = { components: [{ id: 'R1', type: 'resistor', x: 0, y: 0, rotation: 0, mirror: false, params: {} }], wires: [] }

describe('the stored documents', () => {
  beforeEach(() => localStorage.clear())

  it('are stored apart, one key per engine', () => {
    persistSchematicDoc('skrf', { engine: 'skrf', name: 'a', ...sheet })
    persistSchematicDoc('jc', { engine: 'jc', name: 'b', ...sheet })
    persistSchematicDoc('scq', { engine: 'scq', name: 'c', ...sheet })
    expect(new Set(Object.values(STORAGE_KEYS)).size).toBe(3)
    expect(STORAGE_KEYS.scq).toBe('qudes.schematic.scq.doc.v1')
    expect(loadSchematicDoc('skrf')).toMatchObject({ engine: 'skrf', name: 'a' })
    expect(loadSchematicDoc('jc')).toMatchObject({ engine: 'jc', name: 'b' })
    expect(loadSchematicDoc('scq')).toMatchObject({ engine: 'scq', name: 'c', settings: { diag: 'default' } })
    expect(loadSchematicDoc('skrf')).not.toHaveProperty('hb')
    expect(loadSchematicDoc('jc')).not.toHaveProperty('sweep')
    expect(loadSchematicDoc('scq')).not.toHaveProperty('hb')
  })

  it('start empty, in the engine\'s own shape', () => {
    expect(loadSchematicDoc('skrf')).toMatchObject({ engine: 'skrf', components: [], sweep: { start: '1' } })
    expect(loadSchematicDoc('jc')).toMatchObject({ engine: 'jc', components: [], hb: { mixing: 'four' } })
    expect(loadSchematicDoc('scq')).toMatchObject({ engine: 'scq', components: [], settings: { diag: 'default' } })
  })

  it('are not read by the other engine, even from the other engine\'s key', () => {
    localStorage.setItem(STORAGE_KEYS.jc, JSON.stringify({ engine: 'skrf', name: 'wrong', ...sheet }))
    localStorage.setItem(STORAGE_KEYS.skrf, JSON.stringify({ engine: 'jc', name: 'wrong', ...sheet }))
    localStorage.setItem(STORAGE_KEYS.scq, JSON.stringify({ engine: 'jc', name: 'wrong', ...sheet }))
    expect(loadSchematicDoc('jc').components).toEqual([])
    expect(loadSchematicDoc('skrf').components).toEqual([])
    expect(loadSchematicDoc('scq').components).toEqual([])
    localStorage.setItem(STORAGE_KEYS.skrf, JSON.stringify({ engine: 'scq', name: 'wrong', ...sheet }))
    expect(loadSchematicDoc('skrf').components).toEqual([])
  })

  it('come back empty when damaged', () => {
    localStorage.setItem(STORAGE_KEYS.skrf, '{nope')
    localStorage.setItem(STORAGE_KEYS.jc, JSON.stringify({ engine: 'jc', components: 3 }))
    expect(loadSchematicDoc('skrf').components).toEqual([])
    expect(loadSchematicDoc('jc').components).toEqual([])
  })

  it('do not break the page when the browser refuses storage', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(() => persistSchematicDoc('skrf', { engine: 'skrf', ...sheet })).not.toThrow()
    expect(() => persistEngine('jc')).not.toThrow()
    spy.mockRestore()
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(loadSchematicDoc('skrf').components).toEqual([])
    expect(loadEngine()).toBe('skrf')
    get.mockRestore()
  })
})

describe('the engine last used', () => {
  beforeEach(() => localStorage.clear())

  it('is remembered, and scikit-rf is the default', () => {
    expect(loadEngine()).toBe('skrf')
    persistEngine('jc')
    expect(loadEngine()).toBe('jc')
    persistEngine('scq')
    expect(loadEngine()).toBe('scq')
    localStorage.setItem('qudes.schematic.engine.v1', 'matlab')
    expect(loadEngine()).toBe('skrf')
  })
})
