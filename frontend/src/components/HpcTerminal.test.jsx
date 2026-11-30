import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HpcTerminal from './HpcTerminal.jsx'

// HpcTerminal: an xterm.js shell on the HPC login. One WebSocket to
// /api/hpc/terminal carries JSON frames both ways:
//   server -> page: {type:'output', data}      (shell output, scrollback on open)
//   page -> server: {type:'input', data}       (keystrokes)
//                   {type:'resize', cols, rows} (on open and on every resize)
// If the socket drops it reconnects after 2 s until the component unmounts.
// xterm, its fit addon, WebSocket and ResizeObserver are all faked here.

const xterm = vi.hoisted(() => ({ terms: [], fits: [] }))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor(opts) {
      this.opts = opts
      this.cols = 80
      this.rows = 24
      this.written = []
      this.addons = []
      this.disposed = false
      this.dataDispose = vi.fn()
      xterm.terms.push(this)
    }
    loadAddon(a) {
      this.addons.push(a)
    }
    open(el) {
      this.el = el
    }
    focus() {
      this.focused = true
    }
    write(d) {
      this.written.push(d)
    }
    attachCustomKeyEventHandler(fn) {
      this.keyHandler = fn
    }
    hasSelection() {
      return !!this.selection
    }
    getSelection() {
      return this.selection || ''
    }
    onData(cb) {
      this.onDataCb = cb
      return { dispose: this.dataDispose }
    }
    dispose() {
      this.disposed = true
    }
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    constructor() {
      this.fit = vi.fn()
      xterm.fits.push(this)
    }
  },
}))

let sockets
class FakeSocket {
  static OPEN = 1
  constructor(url) {
    this.url = url
    this.readyState = 0 // CONNECTING until the test "opens" it
    this.sent = []
    this.close = vi.fn()
    sockets.push(this)
  }
  send(m) {
    this.sent.push(JSON.parse(m))
  }
  // test helpers
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  receive(obj) {
    this.onmessage?.({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) })
  }
}

let observers
class FakeResizeObserver {
  constructor(cb) {
    this.cb = cb
    this.observed = []
    this.disconnect = vi.fn()
    observers.push(this)
  }
  observe(el) {
    this.observed.push(el)
  }
}

beforeEach(() => {
  xterm.terms.length = 0
  xterm.fits.length = 0
  sockets = []
  observers = []
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('HpcTerminal', () => {
  it('opens an xterm in its container, fits it to the box and focuses it', () => {
    const { container } = render(<HpcTerminal />)
    const host = container.querySelector('.hpc-terminal > .hpc-terminal-screen')
    const [term] = xterm.terms
    expect(term.el).toBe(host)
    expect(term.opts).toMatchObject({ cursorBlink: true, scrollback: 5000 })
    expect(term.addons).toEqual([xterm.fits[0]])
    expect(xterm.fits[0].fit).toHaveBeenCalled()
    expect(term.focused).toBe(true)
    expect(observers[0].observed).toEqual([host])
  })

  it('installs the copy / paste key handler (Ctrl+V pastes, Ctrl+C copies a selection)', () => {
    render(<HpcTerminal />)
    const term = xterm.terms[0]
    const key = (k, mods) => ({ type: 'keydown', key: k, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, ...mods })
    expect(term.keyHandler(key('v'))).toBe(false) // left to the browser's paste event
    expect(term.keyHandler(key('c'))).toBe(true) // nothing selected: ^C interrupts
    expect(term.keyHandler(key('d'))).toBe(true)
  })

  it('connects to ws://<host>/api/hpc/terminal (same origin as the page)', () => {
    render(<HpcTerminal />)
    expect(sockets).toHaveLength(1)
    expect(sockets[0].url).toBe(`ws://${window.location.host}/api/hpc/terminal`)
  })

  it('sends the terminal size as soon as the socket opens', () => {
    render(<HpcTerminal />)
    sockets[0].open()
    expect(sockets[0].sent).toEqual([{ type: 'resize', cols: 80, rows: 24 }])
  })

  it('writes "output" frames to the terminal and ignores other or malformed frames', () => {
    render(<HpcTerminal />)
    const [ws] = sockets
    ws.open()
    ws.receive({ type: 'output', data: 'alice@login1:~$ ' })
    ws.receive({ type: 'status', state: 'connected' })
    ws.receive('not json {')
    expect(xterm.terms[0].written).toEqual(['alice@login1:~$ '])
  })

  it('sends keystrokes as "input" frames once connected, and drops them before that', () => {
    render(<HpcTerminal />)
    const [ws] = sockets
    const term = xterm.terms[0]
    term.onDataCb('x') // socket still connecting: nothing is sent
    expect(ws.sent).toEqual([])
    ws.open()
    term.onDataCb('ls\r')
    expect(ws.sent.at(-1)).toEqual({ type: 'input', data: 'ls\r' })
  })

  it('refits and sends the new size when the container is resized', () => {
    render(<HpcTerminal />)
    const [ws] = sockets
    ws.open()
    const term = xterm.terms[0]
    term.cols = 120
    term.rows = 40
    act(() => observers[0].cb())
    expect(xterm.fits[0].fit).toHaveBeenCalledTimes(2)
    expect(ws.sent.at(-1)).toEqual({ type: 'resize', cols: 120, rows: 40 })
  })

  it('ignores a fit error while the box is not laid out yet', () => {
    render(<HpcTerminal />)
    xterm.fits[0].fit.mockImplementation(() => {
      throw new Error('no dimensions')
    })
    expect(() => observers[0].cb()).not.toThrow()
  })

  it('reconnects 2 s after the socket closes', () => {
    vi.useFakeTimers()
    render(<HpcTerminal />)
    sockets[0].onclose()
    expect(sockets).toHaveLength(1)
    vi.advanceTimersByTime(1999)
    expect(sockets).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sockets).toHaveLength(2)
    // The new socket is wired up like the first.
    sockets[1].open()
    expect(sockets[1].sent).toEqual([{ type: 'resize', cols: 80, rows: 24 }])
  })

  it('on unmount closes the socket, disposes xterm and stops observing - and does not reconnect', () => {
    vi.useFakeTimers()
    const { unmount } = render(<HpcTerminal />)
    const [ws] = sockets
    const term = xterm.terms[0]
    unmount()
    expect(ws.close).toHaveBeenCalled()
    expect(term.disposed).toBe(true)
    expect(term.dataDispose).toHaveBeenCalled()
    expect(observers[0].disconnect).toHaveBeenCalled()
    ws.onclose() // the close event arrives after unmount
    vi.advanceTimersByTime(5000)
    expect(sockets).toHaveLength(1)
  })

  it('unmounting cancels a reconnect that was already scheduled', () => {
    vi.useFakeTimers()
    const { unmount } = render(<HpcTerminal />)
    sockets[0].onclose()
    unmount()
    vi.advanceTimersByTime(5000)
    expect(sockets).toHaveLength(1)
  })
})
