// hpc/terminalKeys.js: Ctrl/Cmd+C copies and Ctrl/Cmd+V pastes in the HPC
// terminal (xterm), while a plain Ctrl+C stays the shell's interrupt.
//
// makeKeyHandler(term, copy) returns xterm's custom key handler: returning
// false tells xterm to ignore the key (the browser then does its own thing -
// for Ctrl+V that is the paste event); true lets xterm handle it as usual (send
// the keystroke to the shell).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyToClipboard, makeKeyHandler, watchPaste } from './terminalKeys.js'

const key = (k, mods = {}, type = 'keydown') => ({ type, key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods })

function setup(selection = '') {
  const term = { hasSelection: () => selection !== '', getSelection: () => selection }
  const copy = vi.fn()
  return { handler: makeKeyHandler(term, copy), copy }
}

describe('paste', () => {
  it.each([
    ['Ctrl+V', { ctrlKey: true }, 'v'],
    ['Ctrl+Shift+V', { ctrlKey: true, shiftKey: true }, 'V'],
    ['Cmd+V', { metaKey: true }, 'v'],
  ])('%s is left to the browser (xterm ignores it, so the paste event fires)', (_n, mods, k) => {
    const { handler, copy } = setup()
    expect(handler(key(k, mods))).toBe(false)
    expect(copy).not.toHaveBeenCalled()
  })

  it('also with a selection: Ctrl+V still pastes', () => {
    const { handler } = setup('selected')
    expect(handler(key('v', { ctrlKey: true }))).toBe(false)
  })
})

describe('copy', () => {
  it('Ctrl+C with text selected copies it and is NOT sent to the shell', () => {
    const { handler, copy } = setup('squeue -u alice')
    expect(handler(key('c', { ctrlKey: true }))).toBe(false)
    expect(copy).toHaveBeenCalledWith('squeue -u alice')
  })

  it('Cmd+C and Ctrl+Shift+C copy the selection too', () => {
    const { handler, copy } = setup('abc')
    expect(handler(key('c', { metaKey: true }))).toBe(false)
    expect(handler(key('C', { ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(copy).toHaveBeenCalledTimes(2)
  })

  it('Ctrl+C with nothing selected stays the interrupt (^C reaches the shell)', () => {
    const { handler, copy } = setup('')
    expect(handler(key('c', { ctrlKey: true }))).toBe(true)
    expect(copy).not.toHaveBeenCalled()
  })

  it('Ctrl+Shift+C with nothing selected does nothing (no ^C, no copy)', () => {
    const { handler, copy } = setup('')
    expect(handler(key('C', { ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(copy).not.toHaveBeenCalled()
  })
})

describe('everything else is untouched', () => {
  it('plain keys, other Ctrl combinations (^D, ^Z, ^L, ^R), and Shift+letters', () => {
    const { handler, copy } = setup('sel')
    for (const [k, mods] of [['c', {}], ['v', {}], ['d', { ctrlKey: true }], ['z', { ctrlKey: true }], ['l', { ctrlKey: true }],
      ['r', { ctrlKey: true }], ['V', { shiftKey: true }], ['Enter', {}], ['ArrowUp', {}]]) {
      expect(handler(key(k, mods))).toBe(true)
    }
    expect(copy).not.toHaveBeenCalled()
  })

  it('AltGr (reported as Ctrl+Alt) combinations are typed, not treated as copy / paste', () => {
    const { handler, copy } = setup('sel')
    expect(handler(key('v', { ctrlKey: true, altKey: true }))).toBe(true)
    expect(handler(key('c', { ctrlKey: true, altKey: true }))).toBe(true)
    expect(copy).not.toHaveBeenCalled()
  })

  it('only keydown is handled: keyup and keypress pass through (no double copy)', () => {
    const { handler, copy } = setup('sel')
    expect(handler(key('c', { ctrlKey: true }, 'keyup'))).toBe(true)
    expect(handler(key('v', { ctrlKey: true }, 'keypress'))).toBe(true)
    expect(copy).not.toHaveBeenCalled()
  })
})

describe('copyToClipboard', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('uses the async clipboard API where the page is a secure context', () => {
    const writeText = vi.fn().mockResolvedValue()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    vi.stubGlobal('isSecureContext', true)
    copyToClipboard('hello')
    expect(writeText).toHaveBeenCalledWith('hello')
  })

  it('falls back to select + execCommand("copy") over plain http (another computer on the LAN)', () => {
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('isSecureContext', false)
    let copied = null
    document.execCommand = vi.fn(() => {
      copied = document.querySelector('textarea')?.value
      return true
    })
    copyToClipboard('lan text')
    expect(document.execCommand).toHaveBeenCalledWith('copy')
    expect(copied).toBe('lan text')
    expect(document.querySelector('textarea')).toBeNull() // helper removed again
  })

  it('falls back when the async write is refused', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    vi.stubGlobal('isSecureContext', true)
    document.execCommand = vi.fn(() => true)
    copyToClipboard('x')
    await Promise.resolve()
    await Promise.resolve()
    expect(document.execCommand).toHaveBeenCalledWith('copy')
  })

  it('copies nothing for an empty string', () => {
    const writeText = vi.fn()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    copyToClipboard('')
    expect(writeText).not.toHaveBeenCalled()
  })
})

describe('watchPaste: the paste key pastes even without the browser paste event', () => {
  afterEach(() => vi.useRealTimers())

  function fakeTerm() {
    const element = document.createElement('div')
    return { element, paste: vi.fn() }
  }

  it('reads the clipboard and pastes when no paste event follows the key', async () => {
    vi.useFakeTimers()
    const term = fakeTerm()
    const read = vi.fn().mockResolvedValue('squeue -u alice')
    const { handler } = (() => {
      const watcher = watchPaste(term, read)
      return { handler: makeKeyHandler({ hasSelection: () => false }, vi.fn(), watcher.expect) }
    })()
    expect(handler(key('v', { ctrlKey: true }))).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(read).toHaveBeenCalledTimes(1)
    expect(term.paste).toHaveBeenCalledWith('squeue -u alice')
  })

  it('does nothing more when the browser paste event comes (no double paste)', async () => {
    vi.useFakeTimers()
    const term = fakeTerm()
    const read = vi.fn().mockResolvedValue('text')
    const watcher = watchPaste(term, read)
    watcher.expect()
    term.element.dispatchEvent(new Event('paste'))
    await vi.advanceTimersByTimeAsync(500)
    expect(read).not.toHaveBeenCalled()
    expect(term.paste).not.toHaveBeenCalled()
  })

  it('pastes nothing when the clipboard cannot be read, and dispose cancels a pending read', async () => {
    vi.useFakeTimers()
    const term = fakeTerm()
    const empty = watchPaste(term, vi.fn().mockResolvedValue(''))
    empty.expect()
    await vi.advanceTimersByTimeAsync(500)
    expect(term.paste).not.toHaveBeenCalled()
    const read = vi.fn().mockResolvedValue('x')
    const disposed = watchPaste(term, read)
    disposed.expect()
    disposed.dispose()
    await vi.advanceTimersByTimeAsync(500)
    expect(read).not.toHaveBeenCalled()
  })
})
