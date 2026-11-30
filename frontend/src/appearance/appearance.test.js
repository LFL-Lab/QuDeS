import { beforeEach, describe, expect, it } from 'vitest'
import { PALETTES, STYLES, getAppearance, setAccessibilityMode, setAppearance, startAppearance } from './appearance.js'

const root = () => document.documentElement

describe('appearance', () => {
  beforeEach(() => {
    localStorage.clear()
    for (const a of [...root().attributes]) if (a.name.startsWith('data-')) root().removeAttribute(a.name)
  })

  it('defaults to the studio scheme and the light / dark choice', () => {
    localStorage.setItem('theme', 'dark')
    expect(getAppearance()).toMatchObject({ mode: 'dark', palette: 'studio', a11y: { on: false } })
    startAppearance()
    expect(root().getAttribute('data-theme')).toBe('dark')
    expect(root().getAttribute('data-palette')).toBe('studio')
  })

  it('applies and keeps a color scheme and the mode', () => {
    setAppearance({ palette: 'cryostat', mode: 'light' })
    expect(root().getAttribute('data-palette')).toBe('cryostat')
    expect(root().getAttribute('data-theme')).toBe('light')
    expect(getAppearance().palette).toBe('cryostat')
    expect(localStorage.getItem('theme')).toBe('light') // the key index.html paints with follows what is shown
  })

  it('defaults to the Soft surface style, keeps a chosen one and ignores an unknown one', () => {
    expect(getAppearance().style).toBe('soft')
    startAppearance()
    expect(root().getAttribute('data-style')).toBe('soft')
    setAppearance({ style: 'vivid' })
    expect(root().getAttribute('data-style')).toBe('vivid')
    expect(getAppearance().style).toBe('vivid')
    expect(getAppearance().palette).toBe('studio') // the other parts stay
    localStorage.setItem('qudes.appearance.v1', JSON.stringify({ style: 'shiny' }))
    expect(getAppearance().style).toBe('soft')
    expect(STYLES.map((s) => s.id)).toEqual(['flat', 'soft', 'vivid'])
  })

  it('ignores an unknown saved scheme', () => {
    localStorage.setItem('qudes.appearance.v1', JSON.stringify({ palette: 'nope', mode: 'weird' }))
    expect(getAppearance()).toMatchObject({ palette: 'studio', mode: 'system' })
  })

  it('accessibility mode turns every option on and off; options also apply one by one', () => {
    setAccessibilityMode(true)
    for (const k of ['contrast', 'text', 'motion', 'colorblind', 'focus']) expect(root().hasAttribute(`data-a11y-${k}`)).toBe(true)
    expect(root().hasAttribute('data-a11y')).toBe(true)
    setAppearance({ a11y: { motion: false } })
    expect(root().hasAttribute('data-a11y-motion')).toBe(false)
    expect(root().hasAttribute('data-a11y-text')).toBe(true)
    setAccessibilityMode(false)
    expect(root().hasAttribute('data-a11y')).toBe(false)
    expect(root().hasAttribute('data-a11y-text')).toBe(false)
  })

  it('has unique scheme ids, each with four swatch colors', () => {
    expect(new Set(PALETTES.map((p) => p.id)).size).toBe(PALETTES.length)
    for (const p of PALETTES) expect(p.swatch).toHaveLength(4)
  })
})
