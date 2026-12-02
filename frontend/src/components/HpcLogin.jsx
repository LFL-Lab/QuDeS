import { useEffect, useRef, useState } from 'react'
import { Eye, EyeOff, Loader2, Plug, PlugZap, Plus, SquareTerminal, X } from 'lucide-react'
import HpcTerminals from './HpcTerminals.jsx'
import { terminalSocketUrl } from '../hpc/terminalSocket.js'

// How long the typed host must stay unchanged before its login is watched, in ms. A socket per keystroke (closed and
// opened again) would be wasteful. Tests watch at once.
const HOST_SETTLE_MS = import.meta.env?.MODE === 'test' ? 0 : 600
// How long a closed events socket waits before it connects again, in ms.
const RECONNECT_MS = 2000
const DEFAULT_SSH_PORT = 22

const lower = (h) => String(h || '').trim().toLowerCase()
const LIVE = new Set(['connected', 'connecting', 'auth'])

/**
 * Whether a login is in use: connected, connecting or waiting for an answer to a question.
 *
 * @param {object|null} st a host's status event.
 * @returns {boolean}
 */
export const isLive = (st) => LIVE.has(st?.state)

/** The label of a listed cluster: "name (host)", or the host alone. */
function clusterLabel(cluster) {
  return cluster.name ? `${cluster.name} (${cluster.host})` : cluster.host
}

/**
 * The status and prompt events of the login to `host`, over the same socket as the terminal's.
 *
 * Status events go to onStatus(host, event). A login question (an unknown host key, a key passphrase) is returned to be shown,
 * and answered or canceled. The socket connects again after it closes.
 */
function useLoginEvents(host, onStatus) {
  const [prompt, setPrompt] = useState(null)
  const wsRef = useRef(null)
  const onStatusRef = useRef(onStatus)
  useEffect(() => {
    onStatusRef.current = onStatus
  })
  useEffect(() => {
    let closed = false
    let retry = null
    function connect() {
      const ws = new WebSocket(terminalSocketUrl(host))
      wsRef.current = ws
      ws.onmessage = (m) => {
        let ev
        try {
          ev = JSON.parse(m.data)
        } catch {
          return
        }
        if (ev.type === 'status') {
          onStatusRef.current?.(host, ev)
          if (ev.state !== 'auth') setPrompt(null)
        } else if (ev.type === 'prompt') {
          if (ev.prompts?.length) setPrompt(ev)
          else ws.send(JSON.stringify({ type: 'answers', id: ev.id, answers: [] }))
        }
      }
      ws.onclose = () => {
        if (!closed) retry = setTimeout(connect, RECONNECT_MS)
      }
    }
    connect()
    return () => {
      closed = true
      clearTimeout(retry)
      wsRef.current?.close()
    }
  }, [host])
  const send = (msg) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify(msg))
  }
  return {
    prompt,
    // each names the prompt it answers, so the backend drops an answer to a prompt that is no longer waiting
    answer: (answers) => {
      send({ type: 'answers', id: prompt?.id, answers })
      setPrompt(null)
    },
    cancel: () => {
      send({ type: 'cancel', id: prompt?.id })
      setPrompt(null)
    },
  }
}

/**
 * A password field with a button that shows or hides what was typed.
 *
 * @param {object} props
 * @param {string} props.value the password.
 * @param {(value: string) => void} props.onChange gets the new password.
 * @param {boolean} [props.disabled] disables the field.
 * @param {string} [props.label] the field's aria-label.
 * @param {() => void} [props.onEnter] called when Enter is pressed.
 */
export function PasswordInput({ value, onChange, disabled, label = 'Password', onEnter }) {
  const [shown, setShown] = useState(false)
  return (
    <span className="hpc-password">
      <input className="sim-input" type={shown ? 'text' : 'password'} value={value} disabled={disabled}
        aria-label={label} autoComplete="current-password" onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onEnter?.()
        }} />
      <button type="button" className="hpc-eye" onClick={() => setShown((s) => !s)}
        aria-label={shown ? 'Hide password' : 'Show password'} title={shown ? 'Hide' : 'Show'} tabIndex={-1}>
        {shown ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </span>
  )
}

/** A question of the login (an unknown host key or a key passphrase): one field per prompt. */
function PromptBox({ prompt, onAnswer, onCancel }) {
  const [values, setValues] = useState(() => prompt.prompts.map(() => ''))
  const submit = () => onAnswer(values)
  const setValueAt = (index, value) => setValues((current) => current.map((x, k) => (k === index ? value : x)))
  return (
    <div className="hpc-prompt" role="dialog" aria-label={prompt.title || 'Login prompt'} data-tour="hpc-login-prompt">
      <div className="hpc-prompt-head">
        <strong>{prompt.title || 'Login'}</strong>
        <button type="button" className="icon-btn" onClick={onCancel} aria-label="Cancel the login" title="Cancel">
          <X size={14} />
        </button>
      </div>
      {prompt.instructions && <pre className="hpc-prompt-text">{prompt.instructions}</pre>}
      {prompt.prompts.map((p, i) => (
        <label key={i} className="hpc-field">
          <span className="hpc-prompt-text">{p.text}</span>
          {p.echo ? (
            <input className="sim-input" autoFocus={i === 0} value={values[i]} aria-label={p.text}
              onChange={(e) => setValueAt(i, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submit()
              }} />
          ) : (
            <PasswordInput value={values[i]} label={p.text} onEnter={submit}
              onChange={(val) => setValueAt(i, val)} />
          )}
        </label>
      ))}
      <div className="hpc-actions">
        <button type="button" className="btn btn-primary" onClick={submit} data-tour="hpc-prompt-send">Send</button>
      </div>
    </div>
  )
}

/** The Terminal button of one host's login: opens (or closes) the terminal on that host. */
function TerminalButton({ host, open, connected, onToggle, tour }) {
  const mine = !!open && lower(open) === lower(host)
  return (
    <button type="button" className={'btn btn-small hpc-term-btn' + (mine ? ' active' : '')}
      onClick={() => onToggle(mine ? null : host)} disabled={!connected} aria-pressed={mine} data-tour={tour}
      aria-label={`Terminal on ${host}`} title={connected ? `A shell on ${host}, on this login` : 'Connect first'}>
      <SquareTerminal size={13} /> {mine ? 'Close terminal' : 'Terminal'}
    </button>
  )
}

const STATE_LABEL = {
  connected: 'Connected',
  connecting: 'Connecting…',
  auth: 'Waiting for your answer for the login',
  error: 'Disconnected',
  disconnected: 'Disconnected',
}

// The Host list's value for "New host…".
const NEW_HOST = '__new__'

/** The tooltip of the Connect button. */
function connectTitle(connected, settings, formHost) {
  if (connected) return `Already logged in to ${formHost}`
  if (!settings.host || !settings.user) return 'Fill in the host and user'
  return 'Log in'
}

/**
 * The events of one host's login.
 *
 * Its status goes to onStatus(host, event), and its login prompt shows here, named after the host when several are
 * watched.
 */
function HostEvents({ host, label, onStatus }) {
  const { prompt, answer, cancel } = useLoginEvents(host, onStatus)
  if (!prompt) return null
  const shown = label ? { ...prompt, title: `${prompt.title || 'Login'} - ${label}` } : prompt
  return <PromptBox key={JSON.stringify(prompt)} prompt={shown} onAnswer={answer} onCancel={cancel} />
}

/**
 * The HPC login card, with one SSH login per cluster in the backend.
 *
 * Several clusters can be logged in at once (a CPU cluster and a GPU cluster, say). The clusters logged in to, or logging in,
 * are listed, each with who it is logged in as, Disconnect and Terminal. "Connect to host" opens the login form, which
 * is open by itself while nothing is logged in. The form logs in to the host chosen in it; a login that works joins the
 * list and the form closes. A login is never edited, only disconnected.
 *
 * The password answers the password prompt only and is never stored. The other questions of the login (an
 * unknown host key) come over each host's events WebSocket and are answered in a box that shows up below. The terminal
 * opens only on demand, on the login of its host.
 *
 * @param {object} props
 * @param {object} props.settings the HPC settings: `host`, `port`, `user`, `key_path` and `hosts` ([{ host, port }],
 *   the hosts logged in to before, offered in the Host list).
 * @param {(key: string, value: any) => void} props.set changes one setting.
 * @param {object} [props.statuses] { host (lower case): status event } of every host.
 * @param {(host: string, event: object) => void} props.onStatus gets each host's status events.
 * @param {string|null} props.busy the action in progress, such as 'disconnect'.
 * @param {(password: string) => void} props.onConnect logs in to the form's host.
 * @param {(host: string) => void} props.onDisconnect ends a login.
 * @param {{name: string, host: string, port: number}[]} [props.clusters] the site's clusters, from site.json.
 */
export default function HpcLogin({ settings, set, statuses = {}, onStatus, busy, onConnect, onDisconnect, clusters = [] }) {
  const [password, setPassword] = useState('')
  const [typing, setTyping] = useState(false)
  // The host whose terminal is open.
  const [terminal, setTerminal] = useState(null)
  const [formOpen, setFormOpen] = useState(false)
  const status = statuses[lower(settings.host)] || { state: 'disconnected' }
  const connected = status.state === 'connected'
  const connecting = status.state === 'connecting' || status.state === 'auth'
  const canConnect = !!settings.host && !!settings.user && !busy && !connected && !connecting

  // The Host list: the site's clusters, then the hosts logged in to before.
  const known = []
  const add = (host, port, label) => {
    if (!host || known.some((k) => lower(k.host) === lower(host))) return
    known.push({ host: host.trim(), port: port || DEFAULT_SSH_PORT, label: label || host.trim() })
  }
  clusters.forEach((c) => add(c.host, c.port, clusterLabel(c)))
  ;(settings.hosts || []).forEach((h) => add(h?.host, h?.port))
  // The host in use is always in the list (also one that is not in the list), unless one is being typed.
  const typed = lower(settings.host)
  const remembered = known.length
  if (!typing) add(settings.host, Number(settings.port) || DEFAULT_SSH_PORT)
  const hostChoice = typing || !typed ? NEW_HOST : known.find((k) => lower(k.host) === typed).host
  const labelOf = (host) => {
    const c = clusters.find((q) => lower(q.host) === lower(host))
    return c?.name ? clusterLabel(c) : host
  }
  // The logins: every cluster logged in to or logging in, in the order they were first seen.
  const logins = Object.values(statuses).filter((st) => isLive(st) && st.host)
  const showForm = formOpen || logins.length === 0
  // A socket per host: every login and the form's host. With no host anywhere yet, one socket without a host watches
  // the backend's login in use. The form's host is watched once typing pauses.
  const typedHost = settings.host.trim()
  const [settledHost, setSettledHost] = useState(typedHost)
  useEffect(() => {
    if (!HOST_SETTLE_MS) return undefined
    const timer = setTimeout(() => setSettledHost(typedHost), HOST_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [typedHost])
  const formHost = HOST_SETTLE_MS ? settledHost : typedHost
  const hosts = [...logins.map((st) => st.host), ...(showForm && formHost ? [formHost] : [])]
  const watched = hosts.length ? [...new Map(hosts.map((h) => [lower(h), h])).values()] : ['']

  // A terminal needs its host's login; it closes with it.
  const showTerminal = terminal && statuses[lower(terminal)]?.state === 'connected' ? terminal : null

  function openForm() {
    // The form starts on a listed cluster not logged in to, or else on a new host to type.
    const next = known.find((k) => !isLive(statuses[lower(k.host)]))
    setTyping(!next)
    set('host', next ? next.host : '')
    if (next) set('port', next.port || DEFAULT_SSH_PORT)
    setPassword('')
    setFormOpen(true)
  }

  function connect() {
    if (!canConnect) return
    // Watch the host now: the login's states come over its socket.
    setSettledHost(typedHost)
    onConnect(password)
    // The password is used for this login only.
    setPassword('')
  }

  function chooseHost(event) {
    if (event.target.value === NEW_HOST) {
      setTyping(true)
      set('host', '')
      return
    }
    const chosen = known.find((q) => q.host === event.target.value)
    setTyping(false)
    set('host', chosen.host)
    set('port', chosen.port || DEFAULT_SSH_PORT)
  }

  // The form's login worked: it is in the list now and the form closes. A host typed in is offered from now on.
  useEffect(() => {
    if (!connected) return
    setFormOpen(false)
    if (!typed || known.slice(0, remembered).some((k) => lower(k.host) === typed)) return
    set('hosts', [...(settings.hosts || []), { host: settings.host.trim(), port: Number(settings.port) || DEFAULT_SSH_PORT }])
    setTyping(false)
  }, [connected]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section className="hpc-card" data-tour="hpc-login-card">
      {logins.length > 0 && (
        <ul className="hpc-hosts" aria-label="Logins">
          {logins.map((st, i) => (
            <li key={lower(st.host)} className="hpc-login-actions">
              <span className={`hpc-conn ${st.state === 'connected' ? 'on' : 'busy'}`} role="status">
                {st.state === 'connected' ? <span className="hpc-dot" /> : <Loader2 size={13} className="spin" />}
                {STATE_LABEL[st.state] || st.state} to {labelOf(st.host)}
              </span>
              <span className="muted hpc-login-who">
                {st.user ? `${st.user}@` : ''}
                {st.host}:{st.port || DEFAULT_SSH_PORT}
              </span>
              <button type="button" className="btn btn-small" onClick={() => onDisconnect(st.host)} disabled={busy === 'disconnect'}
                aria-label={`Disconnect from ${st.host}`} data-tour={!showForm && i === 0 ? 'hpc-connect' : undefined}>
                <Plug size={13} /> {st.state === 'connected' ? 'Disconnect' : 'Cancel'}
              </button>
              <TerminalButton host={st.host} open={showTerminal} connected={st.state === 'connected'} onToggle={setTerminal}
                tour={i === 0 ? 'hpc-terminal-toggle' : undefined} />
            </li>
          ))}
        </ul>
      )}
      {!showForm && (
        <div className="hpc-actions">
          <button type="button" className="btn" onClick={openForm} data-tour="hpc-connect-another">
            <Plus size={14} /> Connect to host
          </button>
        </div>
      )}
      {showForm && (
        <div className="hpc-login-form" role="group" aria-label="Connect to host">
          <div className="hpc-form">
            <label className="hpc-field">
              <span>Host</span>
              <select className="sim-input" data-tour="hpc-host" aria-label="Host" value={hostChoice} disabled={connecting}
                onChange={chooseHost}>
                {known.map((k) => (
                  <option key={k.host} value={k.host}>
                    {k.label}
                    {isLive(statuses[lower(k.host)]) ? ' - logged in' : ''}
                  </option>
                ))}
                <option value={NEW_HOST}>New host…</option>
              </select>
            </label>
            {hostChoice === NEW_HOST && (
              <label className="hpc-field">
                <span>New host</span>
                <input className="sim-input" aria-label="New host" value={settings.host} disabled={connecting}
                  placeholder="login.cluster.edu" autoFocus={typing} onChange={(e) => set('host', e.target.value)} />
              </label>
            )}
            <label className="hpc-field">
              <span>Port</span>
              <input className="sim-input" data-tour="hpc-port" type="number" value={settings.port} disabled={connecting}
                onChange={(e) => set('port', e.target.value)} />
            </label>
            <label className="hpc-field">
              <span>User</span>
              <input className="sim-input" data-tour="hpc-user" value={settings.user} disabled={connecting} autoComplete="username"
                onChange={(e) => set('user', e.target.value)} />
            </label>
            <label className="hpc-field">
              <span>Password</span>
              <PasswordInput value={password} onChange={setPassword} disabled={connecting} onEnter={connect} />
            </label>
            <label className="hpc-field">
              <span>Private key (optional)</span>
              <input className="sim-input" data-tour="hpc-key" value={settings.key_path} placeholder="~/.ssh/id_ed25519"
                disabled={connecting} onChange={(e) => set('key_path', e.target.value)} />
            </label>
          </div>
          <div className="hpc-actions hpc-login-actions">
            {connecting ? (
              <button type="button" className="btn" onClick={() => onDisconnect(formHost)} disabled={busy === 'disconnect'}
                data-tour="hpc-connect">
                <Plug size={14} /> Cancel login
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={connect} disabled={!canConnect} data-tour="hpc-connect"
                title={connectTitle(connected, settings, formHost)}>
                <PlugZap size={14} /> Connect
              </button>
            )}
            {connecting && (
              <span className="hpc-conn busy">
                <Loader2 size={13} className="spin" /> {STATE_LABEL[status.state]}
              </span>
            )}
            {connected && <span className="muted">Already logged in to {formHost}.</span>}
            {logins.length > 0 && !connecting && (
              <button type="button" className="btn" onClick={() => setFormOpen(false)}>
                Close
              </button>
            )}
          </div>
          {status.state === 'error' && status.message && <p className="shape-error">{status.message}</p>}
        </div>
      )}
      {watched.map((h) => (
        <HostEvents key={lower(h)} host={h} label={watched.length > 1 ? labelOf(h) : ''} onStatus={onStatus} />
      ))}
      <p className="sim-hint">
        The password is used for this login only - never stored. An unknown host key or a key passphrase is asked here
        after Connect. A login is used for file transfer, Slurm and the terminal of its cluster; several clusters can be
        logged in at once (Connect to host).
      </p>
      {showTerminal && (
        <HpcTerminals key={lower(showTerminal)} host={showTerminal} shells={statuses[lower(showTerminal)]?.shells || []} />
      )}
    </section>
  )
}
