import { useCallback, useEffect, useState } from 'react'
import { Download, Loader2 } from 'lucide-react'
import { api } from '../api/client.js'
import './OptionalToolSetup.css'

const POLL_MS = 1500

// The backend's answer, or null when it is not one (an older backend, or a page test's catch-all reply)
const valid = (answer) => (Array.isArray(answer?.tools) && answer.job ? answer : null)

/**
 * Offers to set up one of the app's optional tools where it is first needed (backend/services/optional_tools.py):
 * 'layout-env', 'mesh-env', 'devicelayout', 'josephson' or 'claude-code'. Renders nothing once the tool is set up, or
 * when the backend cannot say. The setup runs in the backend, so the page can be left meanwhile; `onReady` runs when
 * a setup started or watched here has finished.
 *
 * @param {{tool: string, onReady?: () => void}} props
 */
export default function OptionalToolSetup({ tool, onReady }) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const load = useCallback(
    () =>
      api.optionalTools
        .status()
        .then((answer) => {
          const next = valid(answer)
          setStatus(next)
          return next
        })
        .catch(() => setStatus(null)),
    [],
  )
  useEffect(() => {
    load()
  }, [load])

  const job = status?.job
  const running = job?.state === 'running'
  const mine = job?.tool === tool
  useEffect(() => {
    if (!running) return undefined
    const timer = setInterval(() => {
      load().then((next) => {
        if (!next || next.job.state === 'running' || next.job.tool !== tool) return
        if (next.job.state === 'done') onReady?.()
        else setError(next.job.error || 'The setup failed.')
      })
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [running, tool, load, onReady])

  const info = status?.tools.find((t) => t.id === tool)
  if (!info || (info.state === 'ready' && !(running && mine))) return null

  const start = () => {
    setError('')
    api.optionalTools
      .setup(tool)
      .then((answer) => setStatus(valid(answer)))
      .catch((exc) => setError(exc.message))
  }
  const other = running && !mine ? status.tools.find((t) => t.id === job.tool) : null
  const lastError = error || (mine && job.state === 'error' ? job.error : '')
  return (
    <div className="optional-tool" data-testid={`optional-tool-${tool}`}>
      <p>
        {info.state === 'outdated'
          ? `The ${info.label} was set up for another version of QuDeS. Update it to use ${info.for}.`
          : `The ${info.label} is not set up on this computer. It is needed for ${info.for} (${info.size}).`}
      </p>
      {running && mine ? (
        <>
          <p className="optional-tool-progress" role="status">
            <Loader2 size={14} className="optional-tool-spin" aria-hidden="true" /> Setting up the {info.label}. This
            takes a few minutes; you can go on with other work meanwhile.
          </p>
          {job.log.length > 0 && <pre className="optional-tool-log">{job.log.slice(-6).join('\n')}</pre>}
        </>
      ) : (
        <button type="button" className="btn btn-small" onClick={start} disabled={!!other}>
          <Download size={13} aria-hidden="true" /> {info.state === 'outdated' ? 'Update' : 'Set up'} the {info.label}
        </button>
      )}
      {other && <p className="muted">The {other.label} is being set up: wait until it is done.</p>}
      {lastError && (
        <pre className="optional-tool-error" role="alert">
          {lastError}
        </pre>
      )}
    </div>
  )
}
