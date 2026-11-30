import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// Rules of the app's chrome that live in the source text: the fonts load, the primary button reads on the accent, high
// contrast wins over the surface styles, and no stylesheet carries a malformed or missing token.

const SRC = path.resolve(import.meta.dirname, '..')
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf-8')

function sourceFiles(dir, extensions) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full, extensions)
    return extensions.some((ext) => full.endsWith(ext)) && !full.includes('.test.') ? [full] : []
  })
}

const ALL_CSS = sourceFiles(SRC, ['.css'])
const ALL_CODE = sourceFiles(SRC, ['.js', '.jsx'])
const HIGH_CONTRAST = '/* high contrast: no color behind text'

function rule(css, selector) {
  const start = css.indexOf(selector + ' {')
  expect(start, `${selector} is defined`).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('}', start))
}

describe('the fonts', () => {
  it('main.jsx imports every IBM Plex weight the notice lists, before index.css', () => {
    const main = read('main.jsx')
    const files = [
      '@fontsource/ibm-plex-sans/400.css',
      '@fontsource/ibm-plex-sans/500.css',
      '@fontsource/ibm-plex-sans/600.css',
      '@fontsource/ibm-plex-mono/400.css',
      '@fontsource/ibm-plex-mono/500.css',
    ]
    const indexCss = main.indexOf("'./index.css'")
    for (const file of files) {
      const at = main.indexOf(`'${file}'`)
      expect(at, file).toBeGreaterThanOrEqual(0)
      expect(at).toBeLessThan(indexCss)
    }
  })
})

describe('the primary button', () => {
  it('uses the on-accent ink, so it reads in dark mode too', () => {
    const base = rule(read('pages/Design.css'), '.btn-primary')
    expect(base).toMatch(/color:\s*var\(--color-on-accent\)/)
    expect(base).not.toMatch(/#fff/i)
  })
})

describe('selected controls', () => {
  const css = read('appearance/styles.css')
  const at = css.indexOf('a selected control (the accent fill')
  const block = css.slice(css.indexOf(':root :is(', at), css.indexOf('/* ----', at))

  it('keeps the accent fill and the on-accent ink on hover, for the button families that fill when selected', () => {
    expect(at).toBeGreaterThan(0)
    for (const family of ['.btn', '.gf-btn', '.gf-tabs button', '.lc-tool', '.builder-tool', '.layout-tool']) expect(block).toContain(family)
    expect(block).toContain(':is(.active, .on, .primary)')
    expect(block).toContain(':hover:not(:disabled) {')
    expect(block).toContain('background: var(--color-accent-hover)')
    expect(block).toContain('color: var(--color-on-accent)')
  })

  it('outranks every page hover rule (.btn:hover:not(:disabled) and the toolbar variants)', () => {
    expect(block.startsWith(':root :is(')).toBe(true)
  })
})

describe('high contrast', () => {
  const css = read('appearance/styles.css')
  const at = css.indexOf(HIGH_CONTRAST)
  const hi = css.slice(at)

  it('removes the sidebar and page gradients under every style, with a selector that outranks the style rules', () => {
    expect(at).toBeGreaterThan(0)
    expect(hi).toMatch(/:root\[data-a11y-contrast\]\[data-style\] \.sidebar \{\s*background: var\(--color-surface\)/)
    expect(hi).toMatch(/:root\[data-a11y-contrast\]\[data-style\] \.app-main \{\s*background: var\(--color-bg\)/)
    expect(hi).toMatch(/:root\[data-a11y-contrast\]\[data-style\] \.sidebar-link\.active/)
  })

  it('comes after the Soft and Vivid rules it overrides', () => {
    expect(css.indexOf(":root[data-style]:not([data-style='flat']) .sidebar {")).toBeLessThan(at)
    expect(css.indexOf(":root[data-style='vivid'] .sidebar > :is(")).toBeLessThan(at)
  })

  it("puts Vivid's sidebar colors back to the normal ones", () => {
    expect(hi).toMatch(/\[data-style='vivid'\] \.sidebar > :is\([^)]*\) \{[^}]*--color-text: inherit/)
  })
})

describe('the sidebar', () => {
  it('headings carry no opacity on top of the muted text color', () => {
    expect(rule(read('components/Sidebar.css'), '.sidebar-heading')).not.toMatch(/opacity/)
  })

  it('Vivid sets a dark ink on its light accent, so the tab count badge reads', () => {
    const parts = ":root[data-style='vivid'] .sidebar > :is(.sidebar-brand, .sidebar-search, .sidebar-list, .sidebar-footer)"
    expect(rule(read('appearance/styles.css'), parts)).toMatch(/--color-on-accent: #0b1019/)
  })

  it('keeps a Search button on small screens, as an icon', () => {
    const css = read('components/Sidebar.css')
    const small = css.slice(css.lastIndexOf('@media (max-width: 768px)'))
    expect(small).toMatch(/\.sidebar-search \{/)
    expect(small).not.toMatch(/\.sidebar-search \{\s*display: none/)
  })
})

describe('stacking order', () => {
  it('the palette sits above the tour, both from tokens', () => {
    const index = read('index.css')
    const tour = Number(index.match(/--z-tour:\s*(\d+)/)[1])
    const palette = Number(index.match(/--z-palette:\s*(\d+)/)[1])
    expect(palette).toBeGreaterThan(tour)
    expect(read('tutorials/engine/tour.css')).toMatch(/z-index:\s*var\(--z-tour\)/)
    expect(read('components/CommandPalette.css')).toMatch(/z-index:\s*var\(--z-palette\)/)
  })
})

describe('every stylesheet', () => {
  it('has no number glued to a var() (a broken substitution)', () => {
    for (const file of ALL_CSS) {
      expect(readFileSync(file, 'utf-8'), file).not.toMatch(/\dvar\(|\)-in-out/)
    }
  })

  it('uses no token without a fallback that nothing defines', () => {
    const defined = new Set()
    const used = new Map()
    for (const file of ALL_CSS) {
      const css = readFileSync(file, 'utf-8')
      for (const m of css.matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1])
      for (const m of css.matchAll(/var\((--[\w-]+)\s*([,)])/g)) if (m[2] === ')') used.set(m[1], file)
    }
    for (const file of ALL_CODE) {
      const text = readFileSync(file, 'utf-8')
      for (const m of text.matchAll(/['"`](--[\w-]+)['"`]/g)) defined.add(m[1])
      for (const m of text.matchAll(/var\((--[\w-]+)\s*\)/g)) used.set(m[1], file)
    }
    const missing = [...used].filter(([name]) => !defined.has(name)).map(([name, file]) => `${name} in ${path.basename(file)}`)
    expect(missing).toEqual([])
  })

  it('has no pane-resize rules and keeps [hidden] in index.css', () => {
    const empty = read('ui/EmptyState.css')
    expect(empty).not.toMatch(/pane-(left|right|handle|fold)|\.panes/)
    expect(empty).not.toMatch(/\[hidden\]/)
    expect(read('index.css')).toMatch(/\[hidden\] \{\s*display: none !important/)
  })

  it('names no hard-coded red or teal where the theme has a token', () => {
    expect(read('components/JunctionPanel.css')).not.toMatch(/#dc2626/i)
    expect(read('pages/TrackerPage.css')).not.toMatch(/#0e7490/i)
    expect(read('pages/CoherencePage.jsx')).not.toMatch(/--color-primary/)
  })
})
