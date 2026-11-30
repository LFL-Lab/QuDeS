import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTutorialsOptional } from '../tutorials/TutorialsContext.jsx'
import { currentWorkspace, tabId } from '../workspace/workspace.js'
import { assistantApi } from './assistantApi.js'
import { runClientTool } from './clientTools.js'
import { changedSince, restoreEdit } from './edits.js'

// The Assistant is a coding agent in the right-hand panel: the agent's real CLI (Claude Code, Codex, Gemini CLI, ...)
// in a terminal, signed in with the person's own account (backend/services/assistant/). This module holds its state
// and the link that lets it act in the app.
//
// The link: while the app is open, this tab keeps a socket to the backend (the bridge). The agent calls the app's
// tools over MCP. The tools that live in a browser tab (the page, the Design tab's design, the Simulate settings, the
// HPC login) come here, run (clientTools.js) and answer. That works for the sidebar's sessions and for any other
// coding agent connected to the app, such as the Desktop app. What the backend changed is announced to the pages.
//
// Sessions: each is an agent CLI of its own (for example `claude` in a pseudo-terminal on the backend), up to MAX_SESSIONS per
// tab, all running at once. They outlive a closed panel and a reload of the tab. When the app was quit with chats
// open, the first tab of the workspace to connect gets them back (`resumable`), each resumed with its history. The
// launcher restarts the process that runs them when its code changes and no chat is busy; the session socket then
// names a new `host`, and the tab reopens the chats it showed in the same way. A session's state comes from the
// agent's hooks: working, waiting (it asks you something), idle or exited.
//
// Changes: each change Claude made to the user's work here (the Design tab's design, the Simulate settings) is listed
// with an Undo. The list keeps the last MAX_CHANGES and survives a reload of the page (edits.js). Undoing a change that
// was changed again since asks first.
const Ctx = createContext(null)
const OPEN_KEY = 'qudes.assistant.open'
const WIDTH_KEY = 'qudes.assistant.width'
const AGENT_KEY = 'qudes.assistant.agent' // the agent new chats start with
const CHANGES_KEY = 'qudes.assistant.changes' // this tab's list (sessionStorage): kept over a reload, not across tabs
const MAX_CHANGES = 20
export const MAX_SESSIONS = 8
// Panel width limits, in px and as a fraction of the window width.
const DEFAULT_WIDTH_PX = 460
const MIN_WIDTH_PX = 320
const MAX_WIDTH_FRACTION = 0.75
// How long a notice stays in the corner, in ms.
const NOTICE_MS = 12000
// Wait before a closed socket reconnects, in ms.
const RECONNECT_MS = 2000
// Terminal size a new session starts with, in characters.
const START_ROWS = 30
const START_COLS = 100

/**
 * The Assistant's state, or null outside an AssistantProvider.
 *
 * @returns {object|null}
 */
export function useAssistantOptional() {
  return useContext(Ctx)
}

/**
 * The Assistant's state: the panel, the sessions, the changes and the notices.
 *
 * @returns {object}
 * @throws {Error} Outside an AssistantProvider.
 */
export function useAssistant() {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useAssistant must be used inside <AssistantProvider>')
  return ctx
}

function load(key, fallback) {
  try {
    const stored = localStorage.getItem(key)
    return stored === null ? fallback : JSON.parse(stored)
  } catch {
    return fallback
  }
}

function loadChanges() {
  try {
    const list = JSON.parse(sessionStorage.getItem(CHANGES_KEY) || '[]')
    return Array.isArray(list) ? list.filter((c) => c && typeof c.key === 'string') : []
  } catch {
    return []
  }
}

function saveChanges(list) {
  try {
    sessionStorage.setItem(CHANGES_KEY, JSON.stringify(list))
  } catch {
    // Too big for the storage: the list just does not survive a reload.
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // No storage: the value is just not remembered.
  }
}

const isDark = () => {
  const theme = document.documentElement.getAttribute('data-theme')
  if (theme) return theme === 'dark'
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
}

let seq = 0

/**
 * Provide the Assistant's state to the app and keep its two sockets open.
 *
 * @param {object} props
 * @param {React.ReactNode} props.children The app.
 */
export function AssistantProvider({ children }) {
  const [open, setOpenState] = useState(() => load(OPEN_KEY, false) === true)
  const [width, setWidthState] = useState(() => load(WIDTH_KEY, DEFAULT_WIDTH_PX))
  const [status, setStatus] = useState(null) // { installed, account, mcp_url, agents: [{ id, label, installed, account, ... }] }
  // The agent new chats start with (Claude, ChatGPT, Gemini, ...), as this browser chose it.
  const [agent, setAgentState] = useState(() => load(AGENT_KEY, 'claude'))
  const [statusError, setStatusError] = useState(null)
  const [sessions, setSessions] = useState([]) // [{ id, title, state, message }]
  const [activeId, setActiveId] = useState(null)
  const [synced, setSynced] = useState(false) // the backend has told this tab which sessions run for it
  const [resumable, setResumable] = useState([]) // chats open when the app was quit, to reopen: [{ claude_id, title, theme, agent }]
  const [changes, setChanges] = useState(loadChanges) // [{ id, summary, key, before, after, undone, at }]
  const [notices, setNotices] = useState([]) // [{ id, session, text }]
  const [error, setError] = useState(null)
  const navigate = useNavigate()
  const location = useLocation()
  const tutorials = useTutorialsOptional()
  // The latest values, for the socket handlers, which are set up once.
  const live = useRef({})
  useEffect(() => {
    live.current = { navigate, pathname: location.pathname, tutorials, open, activeId }
  })
  const agentNow = useRef(agent)
  useEffect(() => {
    agentNow.current = agent
  })
  const setAgent = useCallback((id) => {
    setAgentState(id)
    save(AGENT_KEY, id)
  }, [])
  const sessionsNow = useRef(sessions)
  useEffect(() => {
    sessionsNow.current = sessions
  })
  const changesNow = useRef(changes)
  useEffect(() => {
    changesNow.current = changes
  })
  useEffect(() => saveChanges(changes), [changes])

  const setOpen = useCallback((value) => {
    setOpenState((wasOpen) => {
      const next = typeof value === 'function' ? value(wasOpen) : value
      save(OPEN_KEY, next)
      return next
    })
  }, [])
  // While the edge is being dragged (keep = false) the width follows the mouse; it is saved once, when it is let go.
  const setWidth = useCallback((requested, keep = true) => {
    const clamped = Math.round(Math.max(MIN_WIDTH_PX, Math.min(requested, window.innerWidth * MAX_WIDTH_FRACTION)))
    setWidthState(clamped)
    if (keep) save(WIDTH_KEY, clamped)
  }, [])

  const refresh = useCallback(async () => {
    try {
      setStatus(await assistantApi.status(tabId))
      setStatusError(null)
    } catch (e) {
      setStatusError(e.message)
    }
  }, [])
  useEffect(() => {
    if (open && !status) refresh()
  }, [open, status, refresh])

  const notify = useCallback((session, text) => {
    seq += 1
    const id = `n${seq}`
    setNotices((ns) => [...ns.filter((n) => n.session !== session), { id, session, text }])
    setTimeout(() => setNotices((ns) => ns.filter((n) => n.id !== id)), NOTICE_MS)
  }, [])

  // A session's new state, from the backend's 'term' messages. The user is told when a chat they are not looking at
  // needs them or is done.
  const onTerm = useCallback(
    (info) => {
      const prev = sessionsNow.current.find((s) => s.id === info.id)
      setSessions((ss) => (ss.some((s) => s.id === info.id) ? ss.map((s) => (s.id === info.id ? { ...s, ...info } : s)) : [...ss, info]))
      setActiveId((a) => a ?? info.id)
      const { open: isOpen, activeId: shown } = live.current
      const unseen = !isOpen || shown !== info.id || document.hidden
      if (!unseen || prev?.state === info.state) return
      if (info.state === 'waiting') notify(info.id, `${info.title}: ${info.message || 'The agent needs your answer'}`)
      else if (info.state === 'idle' && prev?.state === 'working') notify(info.id, `${info.title}: done`)
    },
    [notify],
  )

  // --- the two sockets -----------------------------------------------------------------------------------------------
  // The session socket goes to where the chats run (the assistant host, or the main backend) and reports this tab's
  // sessions and their states. The bridge goes to the main backend and carries the tools Claude calls that run in this
  // tab, and what changed. Each reconnects by itself, after a backend restart or when the host started late.
  const events = useRef(null)
  const bridge = useRef(null)
  const host = useRef(null) // the process that runs the sessions, as last heard
  const [reopen, setReopen] = useState([]) // chats that process ended by restarting, to resume here
  useEffect(() => {
    let closed = false
    const timers = []

    function keep(ref, url, onMessage) {
      const ws = new WebSocket(url())
      ref.current = ws
      ws.onmessage = (m) => {
        let msg
        try {
          msg = JSON.parse(m.data)
        } catch {
          return
        }
        onMessage(msg, ws)
      }
      ws.onclose = () => {
        if (!closed) timers.push(setTimeout(() => keep(ref, url, onMessage), RECONNECT_MS))
      }
    }

    // The host's list is the truth: chats it no longer runs (it was restarted) go. They come back, resumed, when this
    // tab showed them, because a new host process ends them but keeps their record.
    function onSessions(msg) {
      const list = msg.sessions || []
      const before = sessionsNow.current
      if (host.current && msg.host && msg.host !== host.current) {
        // Chats ended by the restart said 'exited' first; a chat that really ended (/exit) is off the record already.
        const shown = new Set(before.filter((s) => s.claude_id).map((s) => s.claude_id))
        const again = (msg.resumable || []).filter((c) => shown.has(c.claude_id))
        if (again.length) setReopen(again)
      }
      host.current = msg.host || host.current
      setSessions(list)
      setActiveId((a) => (list.some((s) => s.id === a) ? a : (list[0]?.id ?? null)))
      setResumable(msg.resumable || [])
      setSynced(true)
    }

    function recordEdit(edit) {
      seq += 1
      setChanges((cs) => [...cs.slice(-(MAX_CHANGES - 1)), { id: `e${Date.now().toString(36)}${seq}`, ...edit, undone: false, at: Date.now() }])
    }

    async function answerCall(msg, ws) {
      let reply
      try {
        const others = sessionsNow.current.filter((s) => s.state === 'working').map((s) => s.title)
        const ctx = { ...live.current, otherChats: others.length > 1 ? others : [], onEdit: recordEdit }
        reply = { type: 'result', id: msg.id, content: await runClientTool(msg.name, msg.input, ctx) }
      } catch (err) {
        reply = { type: 'result', id: msg.id, content: String(err?.message || err), is_error: true }
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply))
    }

    keep(events, () => assistantApi.eventsUrl(tabId, currentWorkspace(), window.location.pathname), (msg) => {
      if (msg.type === 'term') onTerm(msg)
      else if (msg.type === 'sessions') onSessions(msg)
    })
    keep(bridge, () => assistantApi.bridgeUrl(tabId, currentWorkspace(), window.location.pathname), async (msg, ws) => {
      if (msg.type === 'changed') {
        for (const topic of msg.topics || []) window.dispatchEvent(new CustomEvent('qudes:changed', { detail: { topic } }))
      } else if (msg.type === 'call') {
        await answerCall(msg, ws)
      }
    })
    return () => {
      closed = true
      timers.forEach(clearTimeout)
      events.current?.close()
      bridge.current?.close()
    }
  }, [onTerm])
  // The page the user is on, for Claude Code's status line.
  useEffect(() => {
    const ws = events.current
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'page', page: location.pathname }))
  }, [location.pathname])

  // --- sessions ------------------------------------------------------------------------------------------------------
  const writers = useRef(new Map()) // session id -> (text) => void, registered by its terminal
  const registerWriter = useCallback((id, fn) => {
    if (fn) writers.current.set(id, fn)
    else writers.current.delete(id)
  }, [])

  // `resume` is null (a new chat), 'last', 'pick' or the agent's id of a conversation. `opts` holds the title, theme
  // and agent of a reopened chat, and `quiet` for one reopened by itself. A chat runs on the agent it ran on before,
  // or else on the agent chosen for new chats.
  const newSession = useCallback(
    async (resume = null, opts = {}) => {
      if (sessionsNow.current.filter((s) => s.state !== 'exited').length >= MAX_SESSIONS) return
      setError(null)
      try {
        const theme = opts.theme || (isDark() ? 'dark' : 'light')
        const info = await assistantApi.start({
          tab: tabId,
          workspace: currentWorkspace(),
          theme,
          resume,
          title: opts.title || null,
          agent: opts.agent || agentNow.current,
          rows: START_ROWS,
          cols: START_COLS,
        })
        setSessions((ss) => (ss.some((s) => s.id === info.id) ? ss : [...ss, info]))
        setActiveId(info.id)
      } catch (e) {
        // A chat reopened by itself that another tab already shows: nothing to say.
        if (!opts.quiet) setError(e.message)
      }
    },
    [],
  )

  useEffect(() => {
    if (!reopen.length) return
    setReopen([])
    ;(async () => {
      for (const c of reopen) await newSession(c.claude_id, { title: c.title, theme: c.theme, agent: c.agent, quiet: true })
    })()
  }, [reopen, newSession])

  const closeSession = useCallback(async (id) => {
    const at = sessionsNow.current.findIndex((s) => s.id === id)
    try {
      await assistantApi.stop(id)
    } catch {
      // Already gone.
    }
    const rest = sessionsNow.current.filter((s) => s.id !== id)
    setSessions(rest)
    setActiveId((a) => (a !== id ? a : (rest[Math.max(0, at - 1)]?.id ?? null)))
  }, [])

  // Types into a session as if the user did; `submit` presses Enter after it.
  const type = useCallback((id, text, submit = false) => {
    const write = writers.current.get(id)
    if (!write) return false
    write(text)
    if (submit) setTimeout(() => write('\r'), 30)
    return true
  }, [])

  // --- changes -------------------------------------------------------------------------------------------------------
  const undoChange = useCallback((id) => {
    const change = changesNow.current.find((x) => x.id === id)
    if (!change || change.undone) return
    if (changedSince(change)) {
      if (!window.confirm('This was changed again since (by you, another chat or another tab). Undo puts back what it was before this change, and the later changes go too. Undo anyway?')) return
    }
    restoreEdit(change)
    setChanges((cs) => cs.map((x) => (x.id === id ? { ...x, undone: true } : x)))
  }, [])
  const clearChanges = useCallback(() => setChanges([]), [])
  const dismissNotice = useCallback((id) => setNotices((ns) => ns.filter((n) => n.id !== id)), [])

  const value = useMemo(
    () => ({
      open,
      setOpen,
      toggle: () => setOpen((o) => !o),
      close: () => setOpen(false),
      width,
      setWidth,
      status,
      statusError,
      refresh,
      agent,
      setAgent,
      sessions,
      synced,
      resumable,
      activeId,
      setActive: setActiveId,
      newSession,
      closeSession,
      type,
      registerWriter,
      changes,
      undoChange,
      clearChanges,
      notices,
      dismissNotice,
      error,
      setError,
    }),
    [open, setOpen, width, setWidth, status, statusError, refresh, agent, setAgent, sessions, synced, resumable, activeId, newSession, closeSession, type, registerWriter, changes,
      undoChange, clearChanges, notices, dismissNotice, error],
  )
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
