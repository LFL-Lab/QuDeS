import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  History,
  Loader,
  Maximize2,
  Minimize2,
  Paperclip,
  Plus,
  Settings2,
  ShieldQuestionMark,
  Sparkles,
  Undo2,
  X,
} from 'lucide-react'
import { copyToClipboard } from '../hpc/terminalKeys.js'
import { assistantApi } from './assistantApi.js'
import { MAX_SESSIONS, useAssistant } from './AssistantContext.jsx'
import './assistant.css'

// The terminal (xterm.js) loads with the first chat, not with the app.
const AssistantTerminal = lazy(() => import('./AssistantTerminal.jsx'))

// Each shortcut types its request into the chat shown, as the user would.
const SHORTCUTS = [
  { label: 'Explain this page', text: 'Explain what I can do on the page I am on, and what I should do next.' },
  { label: 'Check my ports', text: 'Look at the design loaded in Simulate and check its ports, junctions and fine mesh. Tell me what is missing or wrong.' },
  { label: 'Read the last results', text: 'Read the results of my last simulation: convergence, resonances, linewidths. Are they converged?' },
  { label: 'Review my layout', text: 'Review the layout on my Design tab: components, connections and anything that looks off.' },
]

// The app's MCP endpoint when the backend does not report one.
const DEFAULT_MCP_URL = 'http://127.0.0.1:8767/mcp'
// How long the "copied" tick shows, in ms.
const COPIED_MS = 1500

/** A path as typed into a terminal: quoted when it has spaces. */
const quotePath = (path) => (/\s/.test(path) ? `"${path}"` : path)

/**
 * The command that connects another Claude Code (or Claude Desktop) to the app's tools.
 *
 * It carries the app's per-start token when the launcher set one. The token changes at every start of the app, so the
 * command must be added again then.
 */
function mcpAddCommand(status) {
  const url = status?.mcp_url || DEFAULT_MCP_URL
  const tokenHeader = status?.mcp_token ? ` --header "X-QuDeS-Token: ${status.mcp_token}"` : ''
  return `claude mcp add --transport http qudes ${url}${tokenHeader}`
}

// What each agent's chat takes to sign in and out: its own commands, typed into the chat shown.
const SIGN_COMMANDS = { claude: ['/login', '/logout'], copilot: ['/login', '/logout'], gemini: ['/auth', null] }

// A backend that lists no agents runs Claude Code only.
const claudeOnly = (status) => ({
  id: 'claude', label: 'Claude', cli: 'Claude Code', installed: !!status?.installed, account: { mode: 'subscription', missing: [], fields: {} }, accounts: [],
})

/**
 * One agent of the backend's status.
 *
 * @param {object|null} status The assistant status from the backend.
 * @param {string} id The agent's id.
 * @returns {object|null} The agent, or null when the status has none by that id.
 */
export function agentOf(status, id) {
  if (status?.agents) return status.agents.find((x) => x.id === id) || null
  if (id === 'claude' && status) return claudeOnly(status)
  return null
}

/**
 * Whether a chat can start on an agent: its program is installed and its account is complete.
 *
 * @param {object|null} ag The agent.
 * @returns {boolean}
 */
export const agentReady = (ag) => !!ag && ag.installed && !(ag.account?.missing || []).length

/**
 * The right-hand Assistant drawer, opened from the sidebar.
 *
 * It runs a coding agent of the user's choice (Claude Code, Codex for ChatGPT, Gemini CLI, Grok Build, Copilot CLI and
 * others), each on the account the user picks, driving the app's tools.
 *
 * @returns {JSX.Element|null} Nothing while the panel is closed.
 */
export default function AssistantPanel() {
  const a = useAssistant()
  const [wide, setWide] = useState(false)
  const [setup, setSetup] = useState(false)
  if (!a.open) return null
  const style = { width: wide ? 'min(960px, 70vw)' : `${a.width}px` }
  return (
    <aside className="assistant-panel" id="assistant-panel" aria-label="Assistant" data-testid="assistant-panel" style={style}>
      <ResizeHandle />
      <header className="assistant-head">
        <Sparkles size={17} strokeWidth={1.75} aria-hidden="true" />
        <h2>Assistant</h2>
        {a.status && <AgentMenu onSetup={() => setSetup(true)} />}
        <button type="button" className="asst-icon-btn" onClick={() => setWide((w) => !w)} aria-label={wide ? 'Narrow the panel' : 'Widen the panel'} title={wide ? 'Narrow the panel' : 'Widen the panel'}>
          {wide ? <Minimize2 size={15} strokeWidth={1.75} /> : <Maximize2 size={15} strokeWidth={1.75} />}
        </button>
        <button type="button" className="asst-icon-btn" onClick={a.close} aria-label="Close assistant" title="Close (the chats keep running)">
          <X size={17} strokeWidth={1.75} />
        </button>
      </header>
      {!a.status && !a.statusError && <p className="assistant-note muted">Starting…</p>}
      {a.statusError && (
        <p className="assistant-note asst-error" role="alert">
          {a.statusError}{' '}
          <button type="button" className="asst-link" onClick={a.refresh}>
            Try again
          </button>
        </p>
      )}
      {a.status && <Sessions onSetup={() => setSetup(true)} />}
      {setup && a.status && <AgentsDialog onClose={() => setSetup(false)} />}
    </aside>
  )
}

function ResizeHandle() {
  const { setWidth } = useAssistant()
  const onDown = (e) => {
    e.preventDefault()
    // At most one width per frame, because each one re-lays out the page and its canvases. The width is saved when
    // the mouse is let go.
    let want = null
    let frame = 0
    const move = (ev) => {
      want = window.innerWidth - ev.clientX
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        setWidth(want, false)
      })
    }
    const up = () => {
      cancelAnimationFrame(frame)
      frame = 0
      if (want !== null) setWidth(want, true)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      document.body.classList.remove('asst-resizing')
    }
    document.body.classList.add('asst-resizing')
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  return <div className="asst-resize" onPointerDown={onDown} role="separator" aria-orientation="vertical" aria-label="Resize the assistant panel" title="Drag to resize" />
}

function NotReady({ ag, onSetup }) {
  if (!ag) return null
  const why = !ag.installed
    ? ag.id === 'claude'
      ? 'Claude Code is not installed in this copy of the app. It comes with the app setup: run QuDeS - finish setup (or npm ci in tools/claude_code).'
      : `${ag.cli} is not installed yet.`
    : ag.needs_node
      ? `${ag.cli} needs Node.js on this computer.`
      : `The ${ag.label} account needs: ${ag.account.missing.join(', ')}.`
  return (
    <div className="assistant-note" data-testid="agent-not-ready">
      <p>{why}</p>
      <button type="button" className="asst-primary" onClick={onSetup}>
        Set up {ag.label}
      </button>
    </div>
  )
}

function Sessions({ onSetup }) {
  const { status, agent, sessions, synced, resumable, activeId, setActive, newSession, closeSession, error } = useAssistant()
  const chosen = agentOf(status, agent) || agentOf(status, 'claude')
  const ready = agentReady(chosen)
  const started = useRef(false)
  // The first open of the panel, once the backend said no chat runs for this tab yet, reopens the chats that were open
  // when the app was quit (each resumed with its history), or starts a new one.
  useEffect(() => {
    if (!synced || started.current) return
    started.current = true
    // The tab's chats still run after a reload: nothing to start.
    if (sessions.length > 0) return
    if (resumable.length) {
      ;(async () => {
        for (const c of resumable) await newSession(c.claude_id, { title: c.title, theme: c.theme, agent: c.agent, quiet: true })
      })()
    } else if (ready) {
      newSession()
    }
  }, [synced, sessions.length, resumable, newSession, ready])
  const live = sessions.filter((s) => s.state !== 'exited').length
  return (
    <>
      <div className="asst-tabs" role="tablist" aria-label="Chats">
        {sessions.map((s) => (
          <div key={s.id} className={'asst-tab' + (s.id === activeId ? ' active' : '') + (s.state === 'exited' ? ' ended' : '')}>
            <button type="button" role="tab" aria-selected={s.id === activeId} className="asst-tab-name" onClick={() => setActive(s.id)} title={s.message || s.title}>
              <StateIcon state={s.state} />
              {s.agent && s.agent !== 'claude' && <span className="asst-tab-agent">{agentOf(status, s.agent)?.label || s.agent}</span>}
              <span>{s.title}</span>
            </button>
            <button type="button" className="asst-tab-close" onClick={() => closeSession(s.id)} aria-label={`Close ${s.title}`} title="Close this chat (ends its agent)">
              <X size={12} />
            </button>
          </div>
        ))}
        {live < MAX_SESSIONS && ready && (
          <button type="button" className="asst-tab-add" onClick={() => newSession()} aria-label="New chat" title={`New chat with ${chosen.label} (runs next to the others)`}>
            <Plus size={14} />
          </button>
        )}
      </div>
      {error && (
        <p className="assistant-note asst-error" role="alert">
          {error}
        </p>
      )}
      <div className="asst-screens">
        <Suspense fallback={null}>
          {sessions.map((s) => (
            <AssistantTerminal key={s.id} session={s} active={s.id === activeId} />
          ))}
        </Suspense>
        {synced && sessions.length === 0 && (
          <div className="asst-empty">
            {ready ? (
              <button type="button" className="asst-primary" onClick={() => newSession()}>
                Start a chat with {chosen.label}
              </button>
            ) : (
              <NotReady ag={chosen} onSetup={onSetup} />
            )}
          </div>
        )}
      </div>
      <Changes />
      <Shortcuts />
    </>
  )
}

function StateIcon({ state }) {
  if (state === 'waiting') return <ShieldQuestionMark size={12} className="asst-state-waiting" aria-label="waiting for you" />
  if (state === 'working' || state === 'starting') return <Loader size={12} className="asst-spin" aria-label="working" />
  if (state === 'exited') return <X size={12} className="muted" aria-label="ended" />
  return <span className="asst-state-idle" aria-hidden="true" />
}

function Shortcuts() {
  const { activeId, type, setError } = useAssistant()
  async function attach() {
    try {
      const { path } = await assistantApi.pickFile()
      if (path) type(activeId, quotePath(path) + ' ')
    } catch (e) {
      setError(e.message)
    }
  }
  return (
    <div className="asst-shortcuts" aria-label="Shortcuts">
      {SHORTCUTS.map((s) => (
        <button key={s.label} type="button" className="asst-chip" onClick={() => type(activeId, s.text, true)} disabled={!activeId} title={s.text}>
          {s.label}
        </button>
      ))}
      <button type="button" className="asst-chip" onClick={attach} disabled={!activeId} title="Pick a file on this computer and give the agent its path (an .aedt project, a .gds, ...). Or drop files on the chat.">
        <Paperclip size={12} aria-hidden="true" /> Attach file
      </button>
    </div>
  )
}

// What the agents changed in the user's work here, newest first, each with an Undo.
function Changes() {
  const { changes, undoChange, clearChanges } = useAssistant()
  const [openList, setOpenList] = useState(false)
  if (!changes.length) return null
  const shown = [...changes].reverse()
  const last = shown[0]
  return (
    <div className="asst-changes">
      <div className="asst-changes-head">
        <button type="button" className="asst-link" onClick={() => setOpenList((o) => !o)} aria-expanded={openList}>
          <ChevronDown size={13} className={openList ? '' : 'asst-rot'} aria-hidden="true" />
          Changes by the assistant ({changes.length})
        </button>
        {!openList && <span className="asst-changes-last">{last.summary}</span>}
        {!openList && !last.undone && (
          <button type="button" className="asst-link" onClick={() => undoChange(last.id)} title="Put it back as it was before this change">
            <Undo2 size={13} aria-hidden="true" /> Undo
          </button>
        )}
        {openList && (
          <button type="button" className="asst-link muted" onClick={clearChanges}>
            Clear
          </button>
        )}
      </div>
      {openList && (
        <ul>
          {shown.map((c) => (
            <li key={c.id}>
              <span>{c.summary}</span>
              {c.undone ? (
                <span className="muted">Undone</span>
              ) : (
                <button type="button" className="asst-link" onClick={() => undoChange(c.id)} title="Put it back as it was before this change (and the changes after it)">
                  <Undo2 size={13} aria-hidden="true" /> Undo
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function AgentMenu({ onSetup }) {
  const { status, agent, setAgent, sessions, activeId, type, newSession, refresh } = useAssistant()
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    if (!open) return
    refresh()
    const away = (e) => {
      if (!ref.current?.contains(e.target)) setOpen(false)
    }
    window.addEventListener('pointerdown', away)
    return () => window.removeEventListener('pointerdown', away)
  }, [open, refresh])
  const chosen = agentOf(status, agent) || agentOf(status, 'claude')
  const shownAgent = sessions.find((s) => s.id === activeId)?.agent || 'claude'
  const [signIn, signOut] = SIGN_COMMANDS[shownAgent] || []
  const email = status?.account?.emailAddress
  const cmd = mcpAddCommand(status)
  const run = (fn) => {
    fn()
    setOpen(false)
  }
  const ready = agentReady(chosen)
  return (
    <div className="asst-menu" ref={ref}>
      <button type="button" className="asst-account" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} title="Agent, account and chats">
        <span>{chosen?.label || 'Agent'}{chosen?.id === 'claude' && email ? ` · ${email}` : ''}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <div className="asst-menu-list" role="menu">
          <label className="asst-menu-field">
            <span>New chats use</span>
            <select className="sim-input" aria-label="Agent for new chats" value={chosen?.id || 'claude'} onChange={(e) => setAgent(e.target.value)}>
              {(status?.agents || []).map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label} ({x.cli}){agentReady(x) ? '' : x.installed ? ' - needs its account' : ' - not installed'}
                </option>
              ))}
            </select>
          </label>
          <p className="asst-menu-note">
            {chosen?.id === 'claude' && email ? (
              <>
                Claude: signed in as <b>{email}</b>
                {status.account.organizationName ? ` (${status.account.organizationName})` : ''}. Each agent&apos;s login is the app&apos;s own: the same
                agent elsewhere on this computer keeps its own.
              </>
            ) : (
              chosen?.accounts?.find((x) => x.id === chosen.account.mode)?.note
            )}
          </p>
          <button type="button" role="menuitem" onClick={() => run(onSetup)}>
            <Settings2 size={14} aria-hidden="true" /> Agents and accounts…
          </button>
          <button type="button" role="menuitem" disabled={!ready} onClick={() => run(() => newSession('last'))}>
            <History size={14} aria-hidden="true" /> Continue the last {chosen?.label} chat
          </button>
          <button type="button" role="menuitem" disabled={!ready} onClick={() => run(() => newSession('pick'))}>
            <History size={14} aria-hidden="true" /> Resume an earlier {chosen?.label} chat…
          </button>
          {signIn && (
            <button type="button" role="menuitem" disabled={!activeId} onClick={() => run(() => type(activeId, signIn, true))}>
              Sign in / switch account
            </button>
          )}
          {signOut && (
            <button type="button" role="menuitem" disabled={!activeId} onClick={() => run(() => type(activeId, signOut, true))}>
              Sign out
            </button>
          )}
          <div className="asst-menu-sep" />
          <p className="asst-menu-note">Use the app&apos;s tools from Claude Desktop or another Claude Code too (with the app open):</p>
          <button
            type="button"
            role="menuitem"
            className="asst-menu-cmd"
            onClick={() => {
              copyToClipboard(cmd)
              setCopied(true)
              setTimeout(() => setCopied(false), COPIED_MS)
            }}
            title="Copy the command"
          >
            <code>{cmd}</code>
            {copied ? <Check size={13} aria-label="copied" /> : <Copy size={13} aria-label="copy" />}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * The Agents and accounts dialog: every agent's program (with Install when it is missing), the account it runs on and
 * that account's settings.
 *
 * Keys and tokens go to the backend, which keeps them encrypted and never sends them back. A stored one shows as "set".
 *
 * @param {object} props
 * @param {() => void} props.onClose Closes the dialog.
 */
function AgentsDialog({ onClose }) {
  const { status, agent, setAgent, refresh } = useAssistant()
  const [open, setOpenId] = useState(agent)
  return (
    <div className="rpt-backdrop ask-backdrop" role="dialog" aria-modal="true" aria-label="Agents and accounts" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div className="rpt-dialog asst-agents-dialog">
        <header className="rpt-head">
          <h2>Agents and accounts</h2>
          <button type="button" className="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <div className="rpt-body">
          <p className="muted asst-agents-intro">
            Each agent is its vendor&apos;s own command-line program, run unmodified in the chat. Sign in with the plan you have (personal, team or
            enterprise) or give it an API key or a cloud account billed by usage. Its login and history stay in the app&apos;s folder.
          </p>
          <ul className="asst-agents">
            {(status?.agents || []).map((x) => (
              <AgentRow key={x.id} ag={x} expanded={open === x.id} onToggle={() => setOpenId((o) => (o === x.id ? null : x.id))}
                chosen={agent === x.id} onChoose={() => setAgent(x.id)} onChanged={refresh} />
            ))}
          </ul>
        </div>
        <footer className="rpt-foot">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </footer>
      </div>
    </div>
  )
}

/**
 * One agent in the Agents and accounts dialog: its state, the Use button and, when expanded, its account form.
 *
 * @param {object} props
 * @param {object} props.ag The agent, as the backend's status lists it.
 * @param {boolean} props.expanded Whether its account form shows.
 * @param {() => void} props.onToggle Shows or hides the form.
 * @param {boolean} props.chosen Whether new chats start with this agent.
 * @param {() => void} props.onChoose Makes new chats start with it.
 * @param {() => Promise<void>} props.onChanged Reloads the status after an install or a saved account.
 */
function AgentRow({ ag, expanded, onToggle, chosen, onChoose, onChanged }) {
  const [mode, setMode] = useState(ag.account.mode)
  const [values, setValues] = useState({})
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState(null)
  const acct = ag.accounts.find((x) => x.id === mode) || ag.accounts[0]
  const current = mode === ag.account.mode ? ag.account.fields : {}
  async function install() {
    setBusy('install')
    setMsg(null)
    try {
      await assistantApi.install(ag.id)
      setMsg({ ok: true, text: `${ag.cli} installed.` })
      await onChanged()
    } catch (e) {
      setMsg({ ok: false, text: e.message })
    }
    setBusy('')
  }
  async function saveAccount(e) {
    e.preventDefault()
    setBusy('save')
    setMsg(null)
    try {
      const fields = {}
      for (const f of acct.fields) if (f.key in values) fields[f.key] = values[f.key]
      await assistantApi.setAccount(ag.id, mode, fields)
      setValues({})
      setMsg({ ok: true, text: 'Saved: new chats with this agent use it.' })
      await onChanged()
    } catch (err) {
      setMsg({ ok: false, text: err.message })
    }
    setBusy('')
  }
  const ready = agentReady(ag)
  return (
    <li className={'asst-agent' + (expanded ? ' open' : '')} data-agent={ag.id}>
      <div className="asst-agent-head">
        <button type="button" className="asst-link" onClick={onToggle} aria-expanded={expanded}>
          <ChevronDown size={13} className={expanded ? '' : 'asst-rot'} aria-hidden="true" />
          <b>{ag.label}</b> <span className="muted">{ag.cli}</span>
        </button>
        <span className={'asst-agent-state' + (ready ? ' ok' : '')}>{ready ? 'Ready' : ag.installed ? 'Needs its account' : 'Not installed'}</span>
        {chosen ? (
          <span className="muted">New chats</span>
        ) : (
          <button type="button" className="asst-link" onClick={onChoose} disabled={!ready} title="Start new chats with this agent">
            Use
          </button>
        )}
      </div>
      {expanded && (
        <div className="asst-agent-body">
          {!ag.installed && ag.id !== 'claude' && (
            <p>
              <button type="button" className="btn" onClick={install} disabled={!!busy}>
                {busy === 'install' ? <Loader size={13} className="asst-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />} Install{' '}
                {ag.cli} {ag.version ? `(${ag.version})` : ''}
              </button>{' '}
              <span className="muted">from npm, into the app&apos;s tools folder.</span>
            </p>
          )}
          {ag.needs_node && <p className="asst-error">Node.js is not on this computer: install it to run {ag.cli}.</p>}
          <form onSubmit={saveAccount} className="asst-agent-form">
            <label className="asst-menu-field">
              <span>Account</span>
              <select className="sim-input" aria-label={`${ag.label} account`} value={mode} onChange={(e) => { setMode(e.target.value); setValues({}) }}>
                {ag.accounts.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.label}
                  </option>
                ))}
              </select>
            </label>
            <p className="muted">{acct.note}</p>
            {acct.fields.map((f) => (
              <label key={f.key} className="asst-menu-field">
                <span>
                  {f.label}
                  {f.required ? '' : ' (optional)'}
                </span>
                <input
                  className="sim-input"
                  type={f.secret ? 'password' : 'text'}
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={`${ag.label} ${f.label}`}
                  placeholder={f.secret ? (current[f.key] === true ? 'set (type to replace)' : f.placeholder) : f.placeholder || f.default}
                  value={values[f.key] ?? (f.secret ? '' : (current[f.key] ?? ''))}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                />
                {f.secret && current[f.key] === true && (
                  <button type="button" className="asst-link" onClick={() => setValues((v) => ({ ...v, [f.key]: '' }))} title="Forget the stored value when you save">
                    Remove
                  </button>
                )}
              </label>
            ))}
            <div className="asst-agent-actions">
              <button type="submit" className="btn btn-primary" disabled={!!busy}>
                Save
              </button>
              {ag.terms && (
                <a className="asst-link" href={ag.terms} target="_blank" rel="noreferrer">
                  Vendor terms
                </a>
              )}
            </div>
          </form>
          {msg && (
            <p className={msg.ok ? 'muted' : 'asst-error'} role={msg.ok ? 'status' : 'alert'}>
              {msg.text}
            </p>
          )}
        </div>
      )}
    </li>
  )
}

/**
 * Notices in the corner: a chat the user is not looking at needs them, or is done.
 *
 * @returns {JSX.Element|null} Nothing while there are no notices.
 */
export function AssistantNotices() {
  const a = useAssistant()
  if (!a.notices.length) return null
  return (
    <div className="asst-notices" aria-live="polite">
      {a.notices.map((n) => (
        <div key={n.id} className="asst-notice" role="status">
          <Sparkles size={14} aria-hidden="true" />
          <span>{n.text}</span>
          <button
            type="button"
            className="asst-link"
            onClick={() => {
              a.setActive(n.session)
              a.setOpen(true)
              a.dismissNotice(n.id)
            }}
          >
            Open
          </button>
          <button type="button" className="asst-icon-btn" onClick={() => a.dismissNotice(n.id)} aria-label="Dismiss">
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  )
}
