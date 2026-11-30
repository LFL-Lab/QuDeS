import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { copyToClipboard, makeKeyHandler, watchPaste } from '../hpc/terminalKeys.js'
import { assistantApi } from './assistantApi.js'
import { useAssistant } from './AssistantContext.jsx'

// The app's pages, as the assistant writes them in its answers.
const APP_ROUTE = /(?<![\w/.:-])\/(design|simulate|results|hpc|schematic|gds4fab|modules|tutorials|tracker|knowledge)(?:\/[\w-]+)*/g

// The app's own colors (index.css) for the theme the session's Claude Code started in. Claude Code picks its text
// colors for that background, so a chat keeps its theme when the app switches; new chats start in the app's current
// theme.
const PALETTES = {
  dark: { background: '#1e2127', foreground: '#eceef1', cursor: '#6ea1ff', cursorAccent: '#1e2127', selectionBackground: '#6ea1ff55' },
  light: { background: '#ffffff', foreground: '#1a1d21', cursor: '#2f6fed', cursorAccent: '#ffffff', selectionBackground: '#2f6fed44' },
}
const palette = (theme) => PALETTES[theme] ?? PALETTES.dark

const quote = (path) => (/\s/.test(path) ? `"${path}"` : path)

// Wait before a dropped session socket reconnects, in ms.
const RECONNECT_MS = 2000
// Close code the backend uses for a session it does not know (it ended): no reconnect then.
const UNKNOWN_SESSION_CLOSE = 4404
// What Claude Code's /terminal-setup binds to Shift+Enter: ESC then CR, a new line in its prompt instead of a submit.
const NEW_LINE_INPUT = '\x1b\r'
const endedLine = (name) => `\r\n\x1b[2m[${name} ended. Close this tab, or open a new one.]\x1b[0m\r\n`

function isPlainShiftEnter(e) {
  return e.type === 'keydown' && e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
}

/**
 * One sidebar session's screen: the agent's own interface, drawn by xterm.js in the app's colors.
 *
 * The socket to the session (/api/assistant/term/<id>) replays the output so far, then streams it; keystrokes go
 * back. Links in the output open (web pages in a new tab, app pages such as /simulate here), files dropped on the
 * screen are given to the agent by path, and Shift+Enter starts a new line in the prompt.
 *
 * @param {object} props
 * @param {object} props.session The session ({ id, theme, ... }). Its theme never changes.
 * @param {boolean} props.active Whether this is the chat shown.
 */
export default function AssistantTerminal({ session, active }) {
  const { registerWriter, status } = useAssistant()
  // The program this chat runs, as the backend names it (Claude Code, Codex, ...).
  const agentInfo = status?.agents?.find((a) => a.id === session.agent)
  // A backend that lists no agents runs Claude Code only.
  const agentName = agentInfo?.cli || agentInfo?.label || (status?.agents?.length ? 'The agent' : 'Claude Code')
  const agentNameRef = useRef(agentName)
  useEffect(() => {
    agentNameRef.current = agentName
  })
  const navigate = useNavigate()
  const hostRef = useRef(null)
  const termRef = useRef(null)
  const fitRef = useRef(null)
  const [dropping, setDropping] = useState(false)
  const [dropError, setDropError] = useState(null)
  const navRef = useRef(navigate)
  useEffect(() => {
    navRef.current = navigate
  })

  useEffect(() => {
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, 'SF Mono', Menlo, monospace",
      fontSize: 13,
      lineHeight: 1.15,
      scrollback: 10000,
      allowProposedApi: true,
      theme: palette(session.theme),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, '_blank', 'noopener')))
    // The app's pages in Claude's output are links too, opened in this tab.
    term.registerLinkProvider({
      provideLinks(y, callback) {
        const line = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? ''
        const links = []
        for (const match of line.matchAll(APP_ROUTE)) {
          links.push({
            range: { start: { x: match.index + 1, y }, end: { x: match.index + match[0].length, y } },
            text: match[0],
            activate: () => navRef.current(match[0]),
          })
        }
        callback(links.length ? links : undefined)
      },
    })
    let paste = null
    const keys = makeKeyHandler(term, copyToClipboard, () => paste?.expect())
    term.attachCustomKeyEventHandler((e) => {
      if (isPlainShiftEnter(e)) {
        send({ type: 'input', data: NEW_LINE_INPUT })
        return false
      }
      return keys(e)
    })
    term.open(hostRef.current)
    paste = watchPaste(term)
    termRef.current = term
    fitRef.current = fit
    try {
      fit.fit()
    } catch {
      // Not laid out yet.
    }

    let ws = null
    let closed = false
    let retry = null
    const send = (msg) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg))
    const connect = () => {
      ws = new WebSocket(assistantApi.termUrl(session.id))
      let first = true
      ws.onopen = () => send({ type: 'resize', cols: term.cols, rows: term.rows })
      ws.onmessage = (m) => {
        let event
        try {
          event = JSON.parse(m.data)
        } catch {
          return
        }
        if (event.type === 'output') {
          // A reconnect replays everything, so it starts from a clean screen.
          if (first) term.reset()
          first = false
          term.write(event.data)
        } else if (event.type === 'exit') {
          term.write(endedLine(agentNameRef.current))
        }
      }
      ws.onclose = (e) => {
        if (!closed && e.code !== UNKNOWN_SESSION_CLOSE) retry = setTimeout(connect, RECONNECT_MS)
      }
    }
    connect()
    registerWriter(session.id, (data) => send({ type: 'input', data }))
    const dataSub = term.onData((data) => send({ type: 'input', data }))
    // Where there is no ResizeObserver (jsdom, for one), a no-op stands in for it.
    const Observer = globalThis.ResizeObserver ?? class { observe() {} disconnect() {} }
    const resizeObserver = new Observer(() => {
      try {
        fit.fit()
        send({ type: 'resize', cols: term.cols, rows: term.rows })
      } catch {
        // Hidden.
      }
    })
    resizeObserver.observe(hostRef.current)
    return () => {
      closed = true
      clearTimeout(retry)
      registerWriter(session.id, null)
      resizeObserver.disconnect()
      dataSub.dispose()
      paste.dispose()
      ws?.close()
      term.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a session's theme never changes
  }, [session.id, registerWriter])

  // Shown again: fit it to the panel and give it the keyboard.
  useEffect(() => {
    if (!active || !termRef.current) return
    requestAnimationFrame(() => {
      try {
        fitRef.current?.fit()
      } catch {
        // Not laid out yet.
      }
      termRef.current?.focus()
    })
  }, [active])

  async function onDrop(e) {
    e.preventDefault()
    setDropping(false)
    setDropError(null)
    const files = [...(e.dataTransfer?.files ?? [])]
    const paths = []
    for (const file of files) {
      try {
        paths.push((await assistantApi.upload(file)).path)
      } catch (err) {
        setDropError(err.message)
      }
    }
    if (!paths.length) return
    termRef.current?.paste(paths.map(quote).join(' ') + ' ')
    termRef.current?.focus()
  }

  return (
    <div
      className={'asst-term' + (active ? '' : ' hidden') + (dropping ? ' dropping' : '')}
      style={{ background: palette(session.theme).background }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault()
          setDropping(true)
        }
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={onDrop}
      data-testid={`asst-term-${session.id}`}
    >
      <div className="asst-term-screen" ref={hostRef} />
      {dropping && <div className="asst-drop">Drop to give {agentName} the file</div>}
      {dropError && (
        <p className="asst-drop-error" role="alert">
          {dropError}
        </p>
      )}
    </div>
  )
}
