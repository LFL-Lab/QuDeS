import { beforeEach, describe, expect, it } from 'vitest'
import { loadEngine } from './schematicState.js'

// The stored engine is one of the engines' own names; anything else - including the names every object inherits, which
// `in` would accept - starts the Schematic page on scikit-rf, so it always shows an editor.

describe('the engine last used, read back', () => {
  beforeEach(() => localStorage.clear())

  it.each(['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf', 'null', ''])('%j is not an engine', (stored) => {
    localStorage.setItem('qudes.schematic.engine.v1', stored)
    expect(loadEngine()).toBe('skrf')
  })

  it('the engines themselves are kept', () => {
    for (const engine of ['skrf', 'jc', 'scq']) {
      localStorage.setItem('qudes.schematic.engine.v1', engine)
      expect(loadEngine()).toBe(engine)
    }
  })
})
