import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { copyToClipboard, makeKeyHandler, watchPaste } from '../hpc/terminalKeys.js'
import { terminalSocketUrl } from '../hpc/terminalSocket.js'

// How long a closed socket waits before it connects again, in ms.
const RECONNECT_MS = 2000
// The close code of a refused shell (too many on the login, or not logged in). Its message is on screen; no retry.
const SHELL_REFUSED_CODE = 4409

/**
 * The HPC shell in the browser, opened on demand from the HPC page.
 *
 * It shares the page's login: one WebSocket to /api/hpc/terminal carries the shell output (with its scrollback on
 * open) and the keystrokes. Login prompts are answered on the page, not here. Ctrl/Cmd+C copies the selection (without
 * one it is the shell's interrupt) and Ctrl/Cmd+V pastes; see hpc/terminalKeys.js.
 *
 * @param {object} props
 * @param {string} [props.host] the cluster whose login the shell runs on.
 * @param {string} [props.shell] another terminal tab's own shell on the login (see HpcTerminals); empty for the
 *   login's own shell.
 */
export default function HpcTerminal({ host = '', shell = '' }) {
  const hostRef = useRef(null)

  useEffect(() => {
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "Consolas, 'Cascadia Mono', monospace",
      fontSize: 13,
      scrollback: 5000,
      theme: { background: '#11151c' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    let paste = null
    term.attachCustomKeyEventHandler(makeKeyHandler(term, copyToClipboard, () => paste?.expect()))
    term.open(hostRef.current)
    paste = watchPaste(term)
    fit.fit()
    term.focus()

    let ws = null
    let closed = false
    let retry = null
    const send = (msg) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    }

    function connect() {
      ws = new WebSocket(terminalSocketUrl(host, shell))
      ws.onopen = () => send({ type: 'resize', cols: term.cols, rows: term.rows })
      ws.onmessage = (m) => {
        try {
          const ev = JSON.parse(m.data)
          if (ev.type === 'output') term.write(ev.data)
        } catch {
          // A malformed frame is ignored.
        }
      }
      ws.onclose = (ev) => {
        if (!closed && ev?.code !== SHELL_REFUSED_CODE) retry = setTimeout(connect, RECONNECT_MS)
      }
    }
    connect()

    const dataSub = term.onData((data) => send({ type: 'input', data }))
    const resizeObserver = new ResizeObserver(() => {
      try {
        fit.fit()
        send({ type: 'resize', cols: term.cols, rows: term.rows })
      } catch {
        // Not laid out yet.
      }
    })
    resizeObserver.observe(hostRef.current)

    return () => {
      closed = true
      clearTimeout(retry)
      resizeObserver.disconnect()
      dataSub.dispose()
      paste.dispose()
      ws?.close()
      term.dispose()
    }
  }, [])

  // The fit addon sizes rows from the host's height, so the padding lives on the wrapper. On the host it would count
  // as usable space (border-box) and the last row would be clipped.
  return (
    <div className="hpc-terminal">
      <div className="hpc-terminal-screen" ref={hostRef} />
    </div>
  )
}
