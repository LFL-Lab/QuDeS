import { describe, expect, it } from 'vitest'
import { lengthUm, storedLength, umShown } from './umText.js'

describe('lengths in micrometers', () => {
  it('reads a length text in any unit as micrometers; anything else is not a length', () => {
    expect(lengthUm('30um')).toBe(30)
    expect(lengthUm(' 6 mm')).toBe(6000)
    expect(lengthUm('0.5µm')).toBe(0.5)
    expect(lengthUm('5μm')).toBe(5)
    expect(lengthUm('250nm')).toBeCloseTo(0.25, 12)
    expect(lengthUm('30')).toBeNull()
    expect(lengthUm('cpw_width')).toBeNull()
    expect(lengthUm('2*cpw_gap')).toBeNull()
  })

  it('shows plain numbers and stores what is typed as micrometers', () => {
    expect(umShown(0.1 + 0.2)).toBe('0.3')
    expect(storedLength('12.5')).toBe('12.5um')
    expect(storedLength('')).toBe('')
    expect(storedLength('cpw_width')).toBe('cpw_width') // a design variable stays as it is
  })
})
