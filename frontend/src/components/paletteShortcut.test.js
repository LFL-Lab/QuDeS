import { afterEach, describe, expect, it, vi } from 'vitest'
import { isMac, isPaletteKey, keepsShortcut, shortcutKeys, shortcutText } from './paletteShortcut.js'

const key = (init) => ({ key: 'k', altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, ...init })

afterEach(() => vi.restoreAllMocks())

describe('paletteShortcut', () => {
  it('is Ctrl+K off a Mac', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    expect(isMac()).toBe(false)
    expect(shortcutText()).toBe('Ctrl+K')
    expect(shortcutKeys()).toEqual(['Ctrl', 'K'])
    expect(isPaletteKey(key({ ctrlKey: true }))).toBe(true)
    expect(isPaletteKey(key({ metaKey: true }))).toBe(false)
    expect(isPaletteKey(key({ ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(isPaletteKey(key({ ctrlKey: true, key: 'j' }))).toBe(false)
  })

  it('is Cmd+K on a Mac', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    expect(shortcutText()).toBe('⌘K')
    expect(shortcutKeys()).toEqual(['⌘', 'K'])
    expect(isPaletteKey(key({ metaKey: true }))).toBe(true)
    expect(isPaletteKey(key({ ctrlKey: true }))).toBe(false)
  })

  it('keeps the shortcut in text places but not in the palette or on buttons', () => {
    const make = (html) => {
      const holder = document.createElement('div')
      holder.innerHTML = html
      return holder.firstElementChild
    }
    expect(keepsShortcut(make('<textarea></textarea>'))).toBe(true)
    expect(keepsShortcut(make('<input type="search" />'))).toBe(true)
    expect(keepsShortcut(make('<input type="checkbox" />'))).toBe(false)
    expect(keepsShortcut(make('<button>x</button>'))).toBe(false)
    expect(keepsShortcut(make('<div class="cmdk"><input /></div>').firstElementChild)).toBe(false)
    expect(keepsShortcut(null)).toBe(false)
  })
})
