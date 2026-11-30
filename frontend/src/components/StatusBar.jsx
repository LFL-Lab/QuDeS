import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client.js'
import { HPC_SESSIONS_CHANGED } from '../hpc/sessionsEvent.js'
import usePlatformCaps from '../hooks/usePlatformCaps.js'
import { shortcutKeys } from './paletteShortcut.js'
import './StatusBar.css'

// Poll intervals in milliseconds. Both pause while the window is hidden.
const HEALTH_MS = 15000
const HPC_MS = 30000

/**
 * Calls `fn` now and then every `ms` milliseconds while the window is visible.
 *
 * The result is `undefined` before the first answer, then `{ ok: true, v }` or `{ ok: false, e }`. The next call is
 * scheduled only after the previous one settles, so slow answers never pile up. A window event named by refreshOn asks for
 * an answer at once.
 */
function usePoll(fn, ms, refreshOn) {
  const [value, setValue] = useState(undefined)
  useEffect(() => {
    let mounted = true
    let timer = null
    const tick = () => {
      if (document.visibilityState === 'hidden') {
        timer = setTimeout(tick, ms)
        return
      }
      Promise.resolve()
        .then(fn)
        .then(
          (v) => mounted && setValue({ ok: true, v }),
          (e) => mounted && setValue({ ok: false, e }),
        )
        .finally(() => {
          if (mounted) timer = setTimeout(tick, ms)
        })
    }
    const refresh = () => {
      Promise.resolve()
        .then(fn)
        .then(
          (v) => mounted && setValue({ ok: true, v }),
          (e) => mounted && setValue({ ok: false, e }),
        )
    }
    if (refreshOn) window.addEventListener(refreshOn, refresh)
    tick()
    return () => {
      mounted = false
      clearTimeout(timer)
      if (refreshOn) window.removeEventListener(refreshOn, refresh)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms])
  return value
}

/** One status item: a colored dot and a label, rendered as a link when `to` is given. */
function Item({ state, label, title, to }) {
  const body = (
    <>
      <span className={'sb-dot sb-' + state} aria-hidden="true" />
      {label}
    </>
  )
  if (to) {
    return (
      <Link className="sb-item" to={to} title={title}>
        {body}
      </Link>
    )
  }
  return (
    <span className="sb-item" title={title}>
      {body}
    </span>
  )
}

/** Status item for the backend, from the latest health poll. */
function backendStatus(health) {
  if (health === undefined) return { state: 'idle', label: 'Backend', title: 'Checking the backend' }
  if (health.ok) return { state: 'ok', label: 'Backend', title: 'The backend answers' }
  return { state: 'bad', label: 'Backend unreachable', title: 'The backend does not answer: is the app still running?' }
}

/** Status item for Ansys AEDT, from the platform capabilities. */
function aedtStatus(caps) {
  if (caps.aedt_supported) return { state: 'ok', label: 'AEDT', title: 'Ansys AEDT can run on this computer' }
  return { state: 'idle', label: 'No AEDT here', title: caps.aedt_note || 'Ansys AEDT cannot run on this computer' }
}

/** Status item for the HPC clusters, from the latest sessions poll. */
function clusterStatus(hpc) {
  const sessions = hpc?.ok && Array.isArray(hpc.v) ? hpc.v : []
  const connected = sessions.filter((session) => session.state === 'connected')
  if (connected.length) {
    const label = connected.length === 1 ? `HPC ${connected[0].host}` : `HPC ${connected.length} clusters`
    const logins = connected.map((session) => (session.user ? `${session.user}@${session.host}` : session.host))
    return { state: 'ok', label, title: `Logged in: ${logins.join(', ')}` }
  }
  const connecting = sessions.some((session) => session.state === 'connecting' || session.state === 'auth')
  if (connecting) return { state: 'warn', label: 'HPC connecting', title: 'Logging in to a cluster' }
  return { state: 'idle', label: 'HPC not logged in', title: 'No cluster logged in: open HPC to log in' }
}

/**
 * The thin bar under every page.
 *
 * It shows whether the backend answers, whether AEDT can run on this computer and which clusters are logged in, the
 * last as a link to the HPC page. Each item is a dot and a few words, and its tooltip says more.
 *
 * @returns {JSX.Element} The status footer.
 */
export default function StatusBar() {
  const health = usePoll(() => api.health(), HEALTH_MS)
  const hpc = usePoll(() => api.hpc.sessions(), HPC_MS, HPC_SESSIONS_CHANGED)
  const caps = usePlatformCaps()

  return (
    <footer className="statusbar" aria-label="Status">
      <Item {...backendStatus(health)} />
      <Item {...aedtStatus(caps)} />
      <Item {...clusterStatus(hpc)} to="/hpc" />
      <span className="sb-spacer" />
      <span className="sb-hint">
        {shortcutKeys().map((k) => (
          <kbd key={k}>{k}</kbd>
        ))}{' '}
        search
      </span>
    </footer>
  )
}
