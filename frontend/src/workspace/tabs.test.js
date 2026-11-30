import { describe, expect, it } from 'vitest'
import { pageName } from './tabs.js'

describe('pageName', () => {
  it('names the pages of the app and the pages below them', () => {
    expect(pageName('/')).toBe('Home')
    expect(pageName('/design/builder')).toBe('Component builder')
    expect(pageName('/simulate/mesh')).toBe('Simulate - Mesh')
    expect(pageName('/modules/surface-loss')).toBe('Modules')
    expect(pageName('/tutorials/getting-started')).toBe('Tutorials')
    expect(pageName('/tracker')).toBe('Simulation Tracker')
    expect(pageName('/knowledge')).toBe('Knowledge')
  })

  it('falls back to the path for a page it does not know', () => {
    expect(pageName('/elsewhere')).toBe('/elsewhere')
  })
})
