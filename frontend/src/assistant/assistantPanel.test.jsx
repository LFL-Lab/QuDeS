import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { loadLayoutDoc, persistLayoutDoc } from '../state/layoutState.js'
import { emptyDoc } from '../utils/layoutDoc.js'
import { AssistantProvider } from './AssistantContext.jsx'
import AssistantPanel, { AssistantNotices } from './AssistantPanel.jsx'
import { applyOperations } from './clientTools.js'

// The Assistant panel: Claude Code (the real CLI, in a terminal per chat) and the bridge the tab keeps to the backend,
// over which the app's browser-side tools run. xterm.js and WebSocket are stood in for.

const xterm = vi.hoisted(() => ({ terms: [] }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor(opts) {
      this.options = { ...opts }
      this.cols = 100
      this.rows = 30
      this.written = []
      this.pasted = []
      this.buffer = { active: { getLine: () => null } }
      xterm.terms.push(this)
    }
    loadAddon() {}
    registerLinkProvider(p) {
      this.links = p
    }
    attachCustomKeyEventHandler(fn) {
      this.keyHandler = fn
    }
    open() {}
    focus() {}
    reset() {
      this.written = []
    }
    write(d) {
      this.written.push(d)
    }
    paste(d) {
      this.pasted.push(d)
    }
    onData(cb) {
      this.onDataCb = cb
      return { dispose() {} }
    }
    hasSelection() {
      return false
    }
    dispose() {}
  },
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

class FakeSocket {
  static all = []
  constructor(url) {
    this.url = url
    this.sent = []
    this.readyState = 0
    FakeSocket.all.push(this)
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }
  send(d) {
    this.sent.push(JSON.parse(d))
  }
  close() {
    this.readyState = 3
  }
  receive(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
}
FakeSocket.OPEN = 1
const bridgeSocket = () => FakeSocket.all.find((s) => s.url.includes('/bridge'))
const eventsSocket = () => FakeSocket.all.find((s) => s.url.includes('/events'))
const termSocket = (id) => FakeSocket.all.find((s) => s.url.endsWith(`/term/${id}`))

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function backend({ installed = true, account = { emailAddress: 'me@lab.org' }, agents, sessionAgent } = {}) {
  let n = 0
  const calls = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body })
    if (url.startsWith('/api/assistant/status')) return json({ installed, account, mcp_url: 'http://127.0.0.1:8767/mcp', sessions: [], ...(agents ? { agents } : {}) })
    if (url === '/api/assistant/sessions') {
      n += 1
      return json({ id: `cc${n}`, tab: 't', title: `Chat ${n}`, state: 'starting', message: '', ...(sessionAgent ? { agent: sessionAgent } : {}) })
    }
    if (url.startsWith('/api/assistant/sessions/')) return new Response(null, { status: 204 })
    throw new Error(url)
  })
  return calls
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.removeItem('qudes.assistant.changes')
  FakeSocket.all = []
  xterm.terms = []
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function openPanel() {
  localStorage.setItem('qudes.assistant.open', 'true')
  render(
    <MemoryRouter initialEntries={['/simulate']}>
      <AssistantProvider>
        <AssistantPanel />
        <AssistantNotices />
      </AssistantProvider>
    </MemoryRouter>,
  )  // the backend tells the tab which of its sessions run (none yet)
  await waitFor(() => expect(eventsSocket()).toBeTruthy())
  act(() => eventsSocket().receive({ type: 'sessions', sessions: [] }))
}

describe('the panel', () => {
  it('says how to install Claude Code when the app has none', async () => {
    backend({ installed: false })
    await openPanel()
    expect(await screen.findByText(/Claude Code is not set up in this copy of the app yet/)).toBeInTheDocument()
  })

  it('keeps the chats the backend still runs after a reload, and drops the ones it does not', async () => {
    const calls = backend()
    localStorage.setItem('qudes.assistant.open', 'true')
    render(
      <MemoryRouter initialEntries={['/simulate']}>
        <AssistantProvider>
          <AssistantPanel />
        </AssistantProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(eventsSocket()).toBeTruthy())
    act(() => eventsSocket().receive({ type: 'sessions', sessions: [{ id: 'cc7', title: 'Port check', state: 'idle', message: '' }] }))
    expect(await screen.findByRole('tab', { name: /Port check/ })).toBeInTheDocument()
    expect(calls.some((c) => c.url === '/api/assistant/sessions')).toBe(false) // not a new one
    act(() => eventsSocket().receive({ type: 'sessions', sessions: [] })) // the backend restarted
    await waitFor(() => expect(screen.queryByRole('tab', { name: /Port check/ })).toBeNull())
  })

  it('starts a chat on first open, in this tab, with the app theme, and shows its terminal', async () => {
    const calls = backend()
    await openPanel()
    await screen.findByRole('tab', { name: /Chat 1/ })
    const start = calls.find((c) => c.url === '/api/assistant/sessions')
    expect(JSON.parse(start.body)).toMatchObject({ resume: null, theme: expect.stringMatching(/dark|light/) })
    await waitFor(() => expect(termSocket('cc1')).toBeTruthy())
    // its output arrives on the socket; the keyboard goes back
    act(() => termSocket('cc1').receive({ type: 'output', data: 'Welcome to Claude Code' }))
    expect(xterm.terms[0].written).toContain('Welcome to Claude Code')
    await waitFor(() => expect(termSocket('cc1').readyState).toBe(1))
    xterm.terms[0].onDataCb('hi')
    expect(termSocket('cc1').sent).toContainEqual({ type: 'input', data: 'hi' })
    // Shift+Enter is a new line in the prompt, not a submit
    expect(xterm.terms[0].keyHandler({ type: 'keydown', key: 'Enter', shiftKey: true })).toBe(false)
    expect(termSocket('cc1').sent).toContainEqual({ type: 'input', data: '\x1b\r' })
  })

  it('names the program of the chat when it ends', async () => {
    backend()
    await openPanel()
    await screen.findByRole('tab', { name: /Chat 1/ })
    await waitFor(() => expect(termSocket('cc1')).toBeTruthy())
    act(() => termSocket('cc1').receive({ type: 'exit' }))
    expect(xterm.terms[0].written.join('')).toContain('[Claude Code ended.')
  })

  it('names the other agent when the chat runs on one', async () => {
    const agents = [{ id: 'claude', label: 'Claude', cli: 'Claude Code', installed: true, account: { mode: 'subscription', missing: [], fields: {} }, accounts: [] },
      { id: 'codex', label: 'ChatGPT', cli: 'Codex', installed: true, account: { mode: 'subscription', missing: [], fields: {} }, accounts: [] }]
    backend({ agents, sessionAgent: 'codex' })
    await openPanel()
    await screen.findByRole('tab', { name: /Chat 1/ })
    await waitFor(() => expect(termSocket('cc1')).toBeTruthy())
    act(() => termSocket('cc1').receive({ type: 'exit' }))
    expect(xterm.terms[0].written.join('')).toContain('[Codex ended.')
  })

  it('opens more chats, shows their states from the hooks, and closes one', async () => {
    const calls = backend()
    await openPanel()
    await screen.findByRole('tab', { name: /Chat 1/ })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New chat' })))
    await screen.findByRole('tab', { name: /Chat 2/ })
    await waitFor(() => expect(eventsSocket()).toBeTruthy())
    act(() => eventsSocket().receive({ type: 'term', id: 'cc1', title: 'Check my ports', state: 'waiting', message: 'Claude needs your permission' }))
    const tab1 = screen.getByRole('tab', { name: /Check my ports/ })
    expect(within(tab1).getByLabelText('waiting for you')).toBeInTheDocument()
    // a chat you are not looking at that needs you raises a notice
    expect(await screen.findByText(/Check my ports: Claude needs your permission/)).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close Check my ports' })))
    expect(calls.some((c) => c.url === '/api/assistant/sessions/cc1' && c.method === 'DELETE')).toBe(true)
    expect(screen.queryByRole('tab', { name: /Check my ports/ })).toBeNull()
  })

  it('a shortcut types its request into the chat shown and submits it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    backend()
    await openPanel()
    await screen.findByRole('tab', { name: /Chat 1/ })
    await waitFor(() => expect(termSocket('cc1')?.readyState).toBe(1))
    fireEvent.click(screen.getByRole('button', { name: 'Check my ports' }))
    await act(async () => vi.advanceTimersByTimeAsync(50))
    const typed = termSocket('cc1').sent.filter((m) => m.type === 'input').map((m) => m.data)
    expect(typed[0]).toMatch(/check its ports/)
    expect(typed[1]).toBe('\r')
    vi.useRealTimers()
  })
})

describe('over a restart and a reload', () => {
  it('reopens the chats that were open when the app was quit, each resumed with its title', async () => {
    const calls = backend()
    localStorage.setItem('qudes.assistant.open', 'true')
    render(
      <MemoryRouter initialEntries={['/simulate']}>
        <AssistantProvider>
          <AssistantPanel />
        </AssistantProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(eventsSocket()).toBeTruthy())
    act(() =>
      eventsSocket().receive({
        type: 'sessions',
        sessions: [],
        resumable: [
          { claude_id: 'aaaaaaaa-1111', title: 'Tune the readout', theme: 'light' },
          { claude_id: 'bbbbbbbb-2222', title: 'Port check', theme: 'dark' },
        ],
      }),
    )
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/assistant/sessions')).toHaveLength(2))
    const starts = calls.filter((c) => c.url === '/api/assistant/sessions').map((c) => JSON.parse(c.body))
    expect(starts.map((b) => [b.resume, b.title, b.theme])).toEqual([
      ['aaaaaaaa-1111', 'Tune the readout', 'light'],
      ['bbbbbbbb-2222', 'Port check', 'dark'],
    ])
  })

  it('reopens the chats it showed when the process running them restarted, and only those', async () => {
    const calls = backend()
    localStorage.setItem('qudes.assistant.open', 'true')
    render(
      <MemoryRouter initialEntries={['/simulate']}>
        <AssistantProvider>
          <AssistantPanel />
        </AssistantProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(eventsSocket()).toBeTruthy())
    const shown = { id: 'cc7', title: 'Port check', state: 'idle', message: '', theme: 'dark', claude_id: 'aaaaaaaa-1111' }
    act(() => eventsSocket().receive({ type: 'sessions', host: 'h1', sessions: [shown] }))
    await screen.findByRole('tab', { name: /Port check/ })
    act(() => eventsSocket().receive({ type: 'sessions', host: 'h1', sessions: [shown] })) // a reconnect: same process
    const resumable = [
      { claude_id: 'aaaaaaaa-1111', title: 'Port check', theme: 'dark' },
      { claude_id: 'cccccccc-3333', title: 'Another tab', theme: 'dark' }, // shown by another tab: that one reopens it
    ]
    act(() => eventsSocket().receive({ type: 'sessions', host: 'h2', sessions: [], resumable }))
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/assistant/sessions')).toHaveLength(1))
    const start = JSON.parse(calls.find((c) => c.url === '/api/assistant/sessions').body)
    expect([start.resume, start.title]).toEqual(['aaaaaaaa-1111', 'Port check'])
  })

  it('keeps the Changes by Claude list, with its Undo, over a reload of the page', async () => {
    persistLayoutDoc(emptyDoc('metal'))
    vi.spyOn(api.layout, 'library').mockResolvedValue({ components: [{ name: 'TransmonPocket', params: [] }] })
    vi.spyOn(api.layout, 'build').mockResolvedValue({ instances: {} })
    backend()
    await openPanel()
    await waitFor(() => expect(bridgeSocket()?.readyState).toBe(1))
    await act(async () => {
      bridgeSocket().receive({ type: 'call', id: 'c9', name: 'edit_design', input: { summary: 'Add Q9', operations: [{ op: 'add_component', component: 'TransmonPocket', id: 'Q9' }] } })
    })
    await screen.findByText('Add Q9')
    cleanup() // the page goes away (a reload) ...
    FakeSocket.all = []
    await openPanel() // ... and comes back
    expect(await screen.findByText('Add Q9')).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Undo/ })))
    expect(loadLayoutDoc().instances).toEqual([])
  })
})

describe('the bridge', () => {
  it('runs a browser-side tool for Claude and answers; an edit is listed with an Undo', async () => {
    persistLayoutDoc(emptyDoc('metal'))
    vi.spyOn(api.layout, 'library').mockResolvedValue({ components: [{ name: 'TransmonPocket', params: [] }] })
    vi.spyOn(api.layout, 'build').mockResolvedValue({ instances: {} })
    backend()
    await openPanel()
    await waitFor(() => expect(bridgeSocket()?.readyState).toBe(1))
    expect(bridgeSocket().url).toMatch(/\/api\/assistant\/bridge\?tab=.+&workspace=main/)
    await act(async () => {
      bridgeSocket().receive({ type: 'call', id: 'c1', name: 'get_app_state', input: {} })
    })
    await waitFor(() => expect(bridgeSocket().sent.find((m) => m.id === 'c1')).toBeTruthy())
    expect(bridgeSocket().sent.find((m) => m.id === 'c1').content).toMatchObject({ page: '/simulate' })

    await act(async () => {
      bridgeSocket().receive({ type: 'call', id: 'c2', name: 'edit_design', input: { summary: 'Add Q1', operations: [{ op: 'add_component', component: 'TransmonPocket', id: 'Q1' }] } })
    })
    await waitFor(() => expect(bridgeSocket().sent.find((m) => m.id === 'c2')).toBeTruthy())
    expect(loadLayoutDoc().instances.map((i) => i.id)).toEqual(['Q1'])
    expect(await screen.findByText('Add Q1')).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Undo/ })))
    expect(loadLayoutDoc().instances).toEqual([])
  })

  it('a failing tool answers with an error, and a change the backend made is told to the page', async () => {
    backend()
    await openPanel()
    await waitFor(() => expect(bridgeSocket()?.readyState).toBe(1))
    await act(async () => bridgeSocket().receive({ type: 'call', id: 'c3', name: 'no_such_tool', input: {} }))
    await waitFor(() => expect(bridgeSocket().sent.find((m) => m.id === 'c3')).toMatchObject({ is_error: true }))
    const heard = vi.fn()
    window.addEventListener('qudes:changed', heard)
    act(() => bridgeSocket().receive({ type: 'changed', topics: ['design'] }))
    window.removeEventListener('qudes:changed', heard)
    expect(heard.mock.calls[0][0].detail.topic).toBe('design')
  })
})

// --- edit_design (the Design tab's document) -------------------------------------------------------------------------

describe('edit_design operations', () => {
  beforeEach(() => {
    vi.spyOn(api.layout, 'library').mockResolvedValue({
      components: [{ name: 'TransmonPocket', params: [{ name: 'pad_gap', default: '30um' }] }, { name: 'LaunchpadWirebond', params: [] }],
    })
  })

  it('adds, names, places and sets parameters of a component, and connects two', async () => {
    const { doc } = await applyOperations(emptyDoc('gdswell'), [
      { op: 'add_component', component: 'TransmonPocket', id: 'Q1', x: 1.5, params: { pad_gap: '40um' } },
      { op: 'add_component', component: 'LaunchpadWirebond' },
      { op: 'connect', a: { instance: 'Q1', port: 'a' }, b: { instance: 'LW1', port: 'tie' }, kind: 'route' },
    ])
    expect(doc.instances.find((i) => i.id === 'Q1')).toMatchObject({ x: 1.5, params: { pad_gap: '40um' } })
    expect(doc.connections).toHaveLength(1)
  })

  it.each([
    [[{ op: 'add_component', component: 'NoSuchThing' }], /not in the gdswell library/],
    [[{ op: 'add_component', component: 'TransmonPocket', params: { gap: 1 } }], /no parameter "gap"/],
    [[{ op: 'move', id: 'Q9', x: 1 }], /no component "Q9"/],
  ])('refuses %j', async (ops, message) => {
    await expect(applyOperations(emptyDoc('gdswell'), ops)).rejects.toThrow(message)
  })
})
