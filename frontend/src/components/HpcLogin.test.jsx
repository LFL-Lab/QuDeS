import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HpcLogin, { PasswordInput } from './HpcLogin.jsx'

vi.mock('./HpcTerminal.jsx', () => ({ default: () => <div data-testid="terminal" /> }))

let sockets = []
class FakeSocket {
  static OPEN = 1
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.sent = []
    sockets.push(this)
  }
  send(m) {
    this.sent.push(JSON.parse(m))
  }
  close() {}
}

const SETTINGS = { host: 'login.example.edu', port: 22, user: 'alice', key_path: '' }
// the logins by host, as the page keeps them: `s` is the form's host's
const st = (s) => ({ 'login.example.edu': { host: 'login.example.edu', ...s } })

function renderLogin(status = { state: 'disconnected' }, props = {}) {
  const onConnect = vi.fn()
  const onDisconnect = vi.fn()
  const r = render(<HpcLogin settings={SETTINGS} set={() => {}} statuses={st(status)} onStatus={() => {}} busy={null}
    onConnect={onConnect} onDisconnect={onDisconnect} {...props} />)
  return { onConnect, onDisconnect, ...r }
}

describe('HpcLogin', () => {
  beforeEach(() => {
    sockets = []
    vi.stubGlobal('WebSocket', FakeSocket)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('password hidden with an eye to show it; Connect sends it once', () => {
    const { onConnect } = renderLogin()
    const pw = screen.getByLabelText('Password')
    expect(pw).toHaveAttribute('type', 'password')
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    expect(pw).toHaveAttribute('type', 'text')
    fireEvent.change(pw, { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: /Connect/ }))
    expect(onConnect).toHaveBeenCalledWith('s3cret')
    expect(pw).toHaveValue('') // not kept after use
    expect(screen.queryByRole('list', { name: 'Logins' })).toBeNull() // nothing logged in: the form alone
  })

  it('connected: listed with who it is, Disconnect and the terminal on demand; the form is closed', () => {
    const { onDisconnect } = renderLogin({ state: 'connected', host: 'login.example.edu', user: 'alice', port: 2222 })
    expect(screen.getByRole('status')).toHaveTextContent('Connected to login.example.edu')
    expect(screen.getByText('alice@login.example.edu:2222')).toBeInTheDocument()
    expect(screen.queryByLabelText('Password')).toBeNull() // a login is not edited: the form is closed
    expect(screen.getByRole('button', { name: /Connect to host/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Disconnect/ }))
    expect(onDisconnect).toHaveBeenCalled()
    expect(screen.queryByTestId('terminal')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Terminal/ }))
    expect(screen.getByTestId('terminal')).toBeInTheDocument()
  })

  it('a host-key question from the server is answered on the page', () => {
    renderLogin({ state: 'auth' })
    act(() => sockets[0].onmessage({ data: JSON.stringify({ type: 'prompt', id: 'k1', title: 'Unknown host', instructions: 'Host key fingerprint',
      prompts: [{ text: 'Continue connecting (yes/no)? ', echo: true }] }) }))
    const input = screen.getByLabelText('Continue connecting (yes/no)?')
    fireEvent.change(input, { target: { value: 'yes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(sockets[0].sent).toEqual([{ type: 'answers', id: 'k1', answers: ['yes'] }])
    expect(screen.queryByLabelText('Continue connecting (yes/no)?')).toBeNull()
  })
})

// How the login works (for readers): the page opens one WebSocket per watched host
// to /api/hpc/terminal?host=... for login events. {type:'status', state} frames drive the
// status badge via onStatus (the parent owns `status`); {type:'prompt'} frames
// are the questions of the SSH connection (an unknown host key, a key passphrase) and are
// answered with {type:'answers', id, answers:[...]} or {type:'cancel', id}, naming the prompt they answer.
const BASE = { settings: SETTINGS, set: () => {}, onStatus: () => {}, busy: null, onConnect: () => {}, onDisconnect: () => {} }

describe('HpcLogin: form and states', () => {
  beforeEach(() => {
    sockets = []
    vi.stubGlobal('WebSocket', FakeSocket)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('edits host / port / user / key through set(key, value)', () => {
    const set = vi.fn()
    renderLogin(undefined, { set })
    // the host in use is in the Host list; "New host…" opens a box for another
    const host = screen.getByRole('combobox', { name: 'Host' })
    expect(host).toHaveValue('login.example.edu')
    fireEvent.change(host, { target: { value: '__new__' } })
    const labels = ['New host', 'Port', 'User', 'Private key (optional)']
    const values = ['h2', '2222', 'bob', '~/.ssh/k']
    labels.forEach((l, i) => fireEvent.change(screen.getByLabelText(l), { target: { value: values[i] } }))
    expect(set.mock.calls).toEqual([['host', ''], ['host', 'h2'], ['port', '2222'], ['user', 'bob'], ['key_path', '~/.ssh/k']])
  })

  it('Connect needs a host and a user, and is off while busy', () => {
    const { rerender } = render(<HpcLogin {...BASE} settings={{ ...SETTINGS, host: '' }} statuses={st({ state: 'disconnected' })} />)
    const btn = screen.getByRole('button', { name: /Connect/ })
    expect(btn).toBeDisabled()
    expect(btn).toHaveAttribute('title', 'Fill in the host and user')
    rerender(<HpcLogin {...BASE} statuses={st({ state: 'disconnected' })} />)
    expect(screen.getByRole('button', { name: /Connect/ })).toHaveAttribute('title', 'Log in')
    rerender(<HpcLogin {...BASE} statuses={st({ state: 'disconnected' })} busy="connect" />)
    expect(screen.getByRole('button', { name: /Connect/ })).toBeDisabled()
  })

  it('Enter in the password field connects with the typed password', () => {
    const { onConnect } = renderLogin()
    const pw = screen.getByLabelText('Password')
    fireEvent.change(pw, { target: { value: 'pw' } })
    fireEvent.keyDown(pw, { key: 'Enter' })
    expect(onConnect).toHaveBeenCalledWith('pw')
  })

  it('Enter does not connect without a user', () => {
    const onConnect = vi.fn()
    render(<HpcLogin {...BASE} settings={{ ...SETTINGS, user: '' }} statuses={st({ state: 'disconnected' })} onConnect={onConnect} />)
    fireEvent.keyDown(screen.getByLabelText('Password'), { key: 'Enter' })
    expect(onConnect).not.toHaveBeenCalled()
  })

  it.each([
    ['connecting', 'Connecting…'],
    ['auth', 'Waiting for your answer for the login'],
  ])('while %s: listed as "%s" with Cancel, its terminal not yet', (state, label) => {
    const { onDisconnect } = renderLogin({ state })
    const row = within(screen.getByRole('list', { name: 'Logins' })).getByRole('listitem')
    expect(within(row).getByRole('status')).toHaveTextContent(`${label} to login.example.edu`)
    const cancel = within(row).getByRole('button', { name: 'Disconnect from login.example.edu' })
    expect(cancel).toHaveTextContent('Cancel')
    fireEvent.click(cancel)
    expect(onDisconnect).toHaveBeenCalledWith('login.example.edu')
    expect(within(row).getByRole('button', { name: /Terminal/ })).toBeDisabled()
  })

  it('while its login is under way the form is locked and offers Cancel login', () => {
    const { rerender } = render(<HpcLogin {...BASE} statuses={{}} />)
    rerender(<HpcLogin {...BASE} statuses={st({ state: 'auth' })} />) // pressed Connect: with a login listed the form closes, so it is opened again
    fireEvent.click(screen.getByRole('button', { name: /Connect to host/ }))
    for (const l of ['Host', 'Port', 'User', 'Password', 'Private key (optional)']) {
      expect(screen.getByLabelText(l)).toBeDisabled()
    }
    expect(screen.getByRole('button', { name: /Cancel login/ })).toBeEnabled()
  })

  it('Disconnect is off while a disconnect is in progress', () => {
    renderLogin({ state: 'connected' }, { busy: 'disconnect' })
    expect(screen.getByRole('button', { name: /Disconnect/ })).toBeDisabled()
  })

  it('a failed login shows its message under the form', () => {
    const { rerender } = renderLogin({ state: 'error', message: 'Authentication failed' })
    expect(screen.getByText('Authentication failed')).toBeInTheDocument() // under the form, to try again
    expect(screen.queryByRole('list', { name: 'Logins' })).toBeNull() // a failed login is not a login
    rerender(<HpcLogin {...BASE} statuses={st({ state: 'disconnected' })} />)
    expect(screen.queryByText('Authentication failed')).toBeNull()
  })

  it('the terminal toggles open/closed and closes by itself when the login drops', () => {
    const { rerender } = render(<HpcLogin {...BASE} statuses={st({ state: 'connected' })} />)
    const btn = screen.getByRole('button', { name: /Terminal/ })
    expect(btn).toHaveAttribute('title', 'A shell on login.example.edu, on this login')
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    expect(btn).toHaveTextContent('Close terminal')
    fireEvent.click(btn)
    expect(screen.queryByTestId('terminal')).toBeNull()
    fireEvent.click(btn)
    expect(screen.getByTestId('terminal')).toBeInTheDocument()
    rerender(<HpcLogin {...BASE} statuses={st({ state: 'disconnected' })} />)
    expect(screen.queryByTestId('terminal')).toBeNull()
  })
})

describe('HpcLogin: login events socket', () => {
  beforeEach(() => {
    sockets = []
    vi.stubGlobal('WebSocket', FakeSocket)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const frame = (ev) => act(() => sockets[0].onmessage({ data: typeof ev === 'string' ? ev : JSON.stringify(ev) }))

  it('opens ws://<host>/api/hpc/terminal and forwards status frames to onStatus', () => {
    const onStatus = vi.fn()
    renderLogin(undefined, { onStatus })
    expect(sockets[0].url).toBe(`ws://${window.location.host}/api/hpc/terminal?host=login.example.edu`) // the form's host's login
    frame({ type: 'status', state: 'connected', host: 'h' })
    expect(onStatus).toHaveBeenCalledWith('login.example.edu', { type: 'status', state: 'connected', host: 'h' })
  })

  it('uses the latest onStatus prop without reopening the socket', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = render(<HpcLogin {...BASE} statuses={st({ state: 'disconnected' })} onStatus={first} />)
    rerender(<HpcLogin {...BASE} statuses={st({ state: 'disconnected' })} onStatus={second} />)
    frame({ type: 'status', state: 'connecting' })
    expect(second).toHaveBeenCalled()
    expect(first).not.toHaveBeenCalled()
    expect(sockets).toHaveLength(1)
  })

  it('ignores malformed frames', () => {
    const onStatus = vi.fn()
    renderLogin(undefined, { onStatus })
    frame('not json')
    expect(onStatus).not.toHaveBeenCalled()
  })

  it('answers a prompt with no questions automatically with []', () => {
    renderLogin({ state: 'auth' })
    frame({ type: 'prompt', id: 'k2', prompts: [] })
    expect(sockets[0].sent).toEqual([{ type: 'answers', id: 'k2', answers: [] }])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('hidden (echo: false) prompts use a password field; Enter sends all answers in order', () => {
    renderLogin({ state: 'auth' })
    frame({ type: 'prompt', id: 'k3', prompts: [{ text: 'Extra question:', echo: true }, { text: 'Favorite color:', echo: false }] })
    const dialog = screen.getByRole('dialog', { name: 'Login prompt' }) // no title: default label
    expect(dialog).toHaveTextContent('Login')
    const color = screen.getByLabelText('Favorite color:')
    expect(color).toHaveAttribute('type', 'password')
    fireEvent.change(screen.getByLabelText('Extra question:'), { target: { value: 'blue' } })
    fireEvent.change(color, { target: { value: 'green' } })
    fireEvent.keyDown(color, { key: 'Enter' })
    expect(sockets[0].sent).toEqual([{ type: 'answers', id: 'k3', answers: ['blue', 'green'] }])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows the instructions text and submits on Enter in a visible field', () => {
    renderLogin({ state: 'auth' })
    frame({ type: 'prompt', id: 'k4', title: 'Unknown host', instructions: 'Check the fingerprint', prompts: [{ text: 'Accept:', echo: true }] })
    expect(screen.getByRole('dialog', { name: 'Unknown host' })).toHaveTextContent('Check the fingerprint')
    const input = screen.getByLabelText('Accept:')
    fireEvent.change(input, { target: { value: 'yes' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(sockets[0].sent).toEqual([{ type: 'answers', id: 'k4', answers: ['yes'] }])
  })

  it('the X cancels the login ({type: "cancel"}) and closes the prompt', () => {
    renderLogin({ state: 'auth' })
    frame({ type: 'prompt', id: 'k5', title: 'Host key', prompts: [{ text: 'Accept?', echo: true }] })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the login' }))
    expect(sockets[0].sent).toEqual([{ type: 'cancel', id: 'k5' }])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a status other than "auth" clears a pending prompt (e.g. the login was canceled elsewhere)', () => {
    renderLogin({ state: 'auth' })
    frame({ type: 'prompt', title: 'Unknown host', prompts: [{ text: 'Accept:', echo: true }] })
    frame({ type: 'status', state: 'auth' })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    frame({ type: 'status', state: 'connected' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does not send answers while the socket is not open (the prompt still closes)', () => {
    renderLogin({ state: 'auth' })
    frame({ type: 'prompt', id: 'k3', prompts: [{ text: 'Extra question:', echo: true }] })
    sockets[0].readyState = 3 // CLOSED
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(sockets[0].sent).toEqual([])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reconnects 2 s after the socket closes; unmount closes it for good', () => {
    vi.useFakeTimers()
    const { unmount } = renderLogin()
    sockets[0].onclose()
    vi.advanceTimersByTime(2000)
    expect(sockets).toHaveLength(2)
    const close = vi.spyOn(sockets[1], 'close')
    unmount()
    expect(close).toHaveBeenCalled()
    sockets[1].onclose()
    vi.advanceTimersByTime(5000)
    expect(sockets).toHaveLength(2)
  })
})

describe('PasswordInput', () => {
  it('toggles visibility with the eye and reports changes', () => {
    const onChange = vi.fn()
    render(<PasswordInput value="" onChange={onChange} label="Secret" />)
    const input = screen.getByLabelText('Secret')
    expect(input).toHaveAttribute('type', 'password')
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    expect(input).toHaveAttribute('type', 'text')
    fireEvent.click(screen.getByRole('button', { name: 'Hide password' }))
    expect(input).toHaveAttribute('type', 'password')
    fireEvent.change(input, { target: { value: 'x' } })
    expect(onChange).toHaveBeenCalledWith('x')
  })
})
