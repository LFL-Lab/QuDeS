import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AssistantProvider } from './AssistantContext.jsx'
import AssistantPanel from './AssistantPanel.jsx'
import { runClientTool } from './clientTools.js'

// The panel's agents: choosing the one new chats start on, setting up its account and installing its program, and the
// app asking the user before a costly tool of an agent that does not ask itself. xterm.js and WebSocket are stood in for.

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor() {
      this.cols = 100
      this.rows = 30
      this.options = {}
      this.buffer = { active: { getLine: () => null } }
    }
    loadAddon() {}
    registerLinkProvider() {}
    attachCustomKeyEventHandler() {}
    open() {}
    focus() {}
    reset() {}
    write() {}
    paste() {}
    onData() {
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
    this.readyState = 0
    FakeSocket.all.push(this)
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }
  send() {}
  close() {
    this.readyState = 3
  }
  receive(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
}
FakeSocket.OPEN = 1
const eventsSocket = () => FakeSocket.all.find((s) => s.url.includes('/events'))
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const agent = (id, label, cli, o = {}) => ({
  id,
  label,
  cli,
  installed: true,
  version: '1.0.0',
  needs_node: false,
  terms: '',
  account: { mode: 'subscription', missing: [], fields: {} },
  accounts: [
    { id: 'subscription', label: `${label} account (sign in in the chat)`, note: 'Sign in in the chat.', fields: [] },
    { id: 'api_key', label: 'API key', note: 'Billed by usage.', fields: [{ key: `${id.toUpperCase()}_KEY`, label: 'API key', secret: true, required: true, placeholder: '', default: '' }] },
  ],
  ...o,
})

function backend(agents) {
  let n = 0
  const calls = []
  const list = agents.map((a) => ({ ...a }))
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined })
    if (url.startsWith('/api/assistant/status')) return json({ installed: true, account: {}, mcp_url: 'http://127.0.0.1:8767/mcp', sessions: [], agents: list })
    if (url === '/api/assistant/sessions') {
      n += 1
      const body = JSON.parse(init.body)
      return json({ id: `cc${n}`, tab: 't', title: `Chat ${n}`, state: 'starting', message: '', agent: body.agent })
    }
    const m = url.match(/^\/api\/assistant\/agents\/(\w+)\/(account|install)$/)
    if (m) {
      const a = list.find((x) => x.id === m[1])
      if (m[2] === 'install') a.installed = true
      else a.account = { mode: JSON.parse(init.body).mode, missing: [], fields: { GROK_KEY: true } }
      return json(a)
    }
    throw new Error(url)
  })
  return calls
}

beforeEach(() => {
  localStorage.clear()
  FakeSocket.all = []
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function openPanel() {
  localStorage.setItem('qudes.assistant.open', 'true')
  render(
    <MemoryRouter initialEntries={['/design']}>
      <AssistantProvider>
        <AssistantPanel />
      </AssistantProvider>
    </MemoryRouter>,
  )
  await waitFor(() => expect(eventsSocket()).toBeTruthy())
  act(() => eventsSocket().receive({ type: 'sessions', sessions: [] }))
}

const AGENTS = [
  agent('claude', 'Claude', 'Claude Code'),
  agent('chatgpt', 'ChatGPT', 'Codex CLI'),
  agent('grok', 'Grok', 'Grok Build', { installed: false }),
]

describe('choosing the agent', () => {
  it('starts new chats on the agent chosen in the menu, and names it on the tab', async () => {
    const calls = backend(AGENTS)
    await openPanel()
    await screen.findByRole('tab', { name: /Chat 1/ }) // the first chat: Claude
    expect(calls.find((c) => c.url === '/api/assistant/sessions').body.agent).toBe('claude')
    fireEvent.click(screen.getByRole('button', { name: /Claude/, expanded: false }))
    fireEvent.change(screen.getByLabelText('Agent for new chats'), { target: { value: 'chatgpt' } })
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    const tab = await screen.findByRole('tab', { name: /ChatGPT.*Chat 2/ })
    expect(tab).toBeInTheDocument()
    expect(calls.filter((c) => c.url === '/api/assistant/sessions')[1].body.agent).toBe('chatgpt')
    expect(localStorage.getItem('qudes.assistant.agent')).toBe('"chatgpt"') // remembered for this browser
  })

  it('starts nothing on an agent that is not installed, and offers to set it up', async () => {
    localStorage.setItem('qudes.assistant.agent', '"grok"')
    const calls = backend(AGENTS)
    await openPanel()
    expect(await screen.findByText('Grok Build is not installed yet.')).toBeInTheDocument()
    expect(calls.some((c) => c.url === '/api/assistant/sessions')).toBe(false)
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull()
  })
})

describe('agents and accounts', () => {
  it('installs an agent and saves an API-key account, sending the key once and never showing it back', async () => {
    localStorage.setItem('qudes.assistant.agent', '"grok"')
    const calls = backend(AGENTS)
    await openPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Set up Grok' }))
    const dialog = screen.getByRole('dialog', { name: 'Agents and accounts' })
    const row = dialog.querySelector('[data-agent="grok"]')
    fireEvent.click(within(row).getByRole('button', { name: /Install Grok Build/ }))
    await within(row).findByText('Grok Build installed.')
    expect(calls.some((c) => c.url === '/api/assistant/agents/grok/install' && c.method === 'POST')).toBe(true)

    fireEvent.change(within(row).getByLabelText('Grok account'), { target: { value: 'api_key' } })
    fireEvent.change(within(row).getByLabelText('Grok API key'), { target: { value: 'xai-secret' } })
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }))
    await within(row).findByText(/Saved/)
    const put = calls.find((c) => c.url === '/api/assistant/agents/grok/account')
    expect(put).toMatchObject({ method: 'PUT', body: { mode: 'api_key', fields: { GROK_KEY: 'xai-secret' } } })
    // the field is empty again: a stored key shows as "set", its value never comes back
    expect(within(row).getByLabelText('Grok API key')).toHaveValue('')
    await waitFor(() => expect(within(row).getByLabelText('Grok API key')).toHaveAttribute('placeholder', 'set (type to replace)'))
  })
})

describe('the app asks for an agent that does not', () => {
  it('approve_tool answers with what the user chose', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(true).mockReturnValueOnce(false)
    expect(await runClientTool('approve_tool', { tool: 'hpc_cancel', text: 'Cancel cluster job 12.', agent: 'grok', agent_label: 'Grok' }, {})).toEqual({ approved: true })
    expect(confirm.mock.calls[0][0]).toMatch(/^Grok wants to:\n\nCancel cluster job 12\./)
    expect(await runClientTool('approve_tool', { tool: 'hpc_cancel', text: 'Cancel cluster job 12.', agent: 'grok' }, {})).toEqual({ approved: false })
  })
})
