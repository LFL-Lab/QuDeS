import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, Loader2, X } from 'lucide-react'
import { api } from '../api/client.js'

// How often the status is read again while a download runs (ms).
const POLL_MS = 800
// From this size up, megabytes are written without a decimal (bytes).
const WHOLE_MB_FROM_BYTES = 1e7

function MB(bytes) {
  const decimals = bytes >= WHOLE_MB_FROM_BYTES ? 0 : 1
  return `${(bytes / 1e6).toFixed(decimals)} MB`
}

const SIZES = { models: 'a small download', dataset: 'about 32 MB' }

/**
 * Reads whether QCap's model files and its Q3D dataset tables are in the app's data folder (/api/qcap/status).
 *
 * The status is read again every POLL_MS while a download runs. Nothing downloads on its own.
 *
 * @param {boolean} [enabled] False skips the reads, for a panel whose QCap method is not picked.
 * @returns {{ status: object|null, error: string|null, refresh: () => Promise<object|null> }}
 */
export function useQcapStatus(enabled = true) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  const timer = useRef(null)
  const refresh = useCallback(async () => {
    try {
      const next = await api.qcap.status()
      setStatus(next)
      setError(null)
      return next
    } catch (e) {
      setError(e.message)
      return null
    }
  }, [])
  useEffect(() => {
    if (enabled) refresh()
    return () => clearTimeout(timer.current)
  }, [enabled, refresh])
  const running = status && (status.models_download?.state === 'running' || status.dataset?.download?.state === 'running')
  useEffect(() => {
    if (!running) return undefined
    timer.current = setTimeout(refresh, POLL_MS)
    return () => clearTimeout(timer.current)
  }, [running, status, refresh])
  return { status, error, refresh }
}

/**
 * Whether one of QCap's two downloads is in the app's data folder (user_data/squadds), with a Download button if not.
 *
 * The backend fetches the files from the Hugging Face Hub (backend/services/qcap/store.py).
 *
 * @param {object} props
 * @param {'models'|'dataset'} props.what The QCap model files, or the Q3D dataset tables.
 * @param {object|null} props.status The status from useQcapStatus.
 * @param {() => Promise<object|null>} props.refresh Reads the status again.
 * @param {boolean} [props.compact] Draw nothing when the files are all there.
 */
export default function QcapStatus({ what, status, refresh, compact = false }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  if (!status) return null
  const models = what === 'models'
  const dl = models ? status.models_download : status.dataset?.download
  const present = models ? status.models.every((m) => m.present) : status.dataset?.present
  const running = dl?.state === 'running'
  const start = async () => {
    setBusy(true)
    setErr(null)
    try {
      await api.qcap.download(what)
      await refresh()
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }
  const cancel = async () => {
    await api.qcap.cancelDownload(what)
    refresh()
  }
  const label = models ? 'QCap models' : 'Q3D capacitance dataset tables'
  if (present && !running) {
    if (compact) return null
    const folder = models ? status.models_dir : status.dataset.dir
    return <p className="muted cap-hint">{label} are in {folder}.</p>
  }
  return (
    <div className="qcap-download" aria-label={`${label} download`}>
      {running ? (
        <p className="muted cap-hint">
          <Loader2 className="spin" size={13} aria-hidden="true" /> Downloading {dl.file ?? label}: {MB(dl.done_bytes ?? 0)}
          {dl.total_bytes ? ` of ${MB(dl.total_bytes)}` : ''} ({dl.files_done}/{dl.files_total} files){' '}
          <button type="button" className="btn btn-small" onClick={cancel}>
            <X size={13} aria-hidden="true" /> Cancel
          </button>
        </p>
      ) : (
        <p className="cap-hint">
          The {label} are not downloaded yet ({SIZES[what]} from the Hugging Face Hub, SQuADDS;{' '}
          {models ? 'MIT license' : 'CC-BY-4.0'}).{' '}
          <button type="button" className="btn btn-small btn-primary" onClick={start} disabled={busy}>
            <Download size={13} aria-hidden="true" /> Download
          </button>
        </p>
      )}
      {(err || dl?.state === 'error') && <p className="cap-error" role="alert">{err || dl.error}</p>}
    </div>
  )
}
