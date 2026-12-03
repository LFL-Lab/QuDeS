import { useEffect, useRef, useState } from 'react'
import { Download, Upload } from 'lucide-react'
import { api } from '../../api/client.js'
import './panel.css'

const POLL_MS = 1000

function megabytes(bytes) {
  return `${Math.round((bytes || 0) / 1e6)} MB`
}

/**
 * Offers the tutorial pack (backend/services/tutorial_pack.py) when an installed app does not have it yet: the
 * tutorials' pictures and clips and the search model, an optional download. Until it is installed the tutorials show
 * their text and search matches words. Renders nothing in a source folder, once the pack is installed, or when the
 * backend cannot say.
 */
export default function TutorialPackBanner() {
  const [pack, setPack] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const fileInput = useRef(null)

  const load = () =>
    api.tutorials.pack
      .status()
      .then(setPack)
      .catch(() => setPack(null))

  useEffect(() => {
    load()
  }, [])

  const downloading = pack?.job?.state === 'downloading'
  useEffect(() => {
    if (!downloading) return undefined
    const timer = setInterval(() => {
      api.tutorials.pack
        .status()
        .then((next) => {
          setPack(next)
          if (next.job?.state === 'error') setError(next.job.error)
          // The page loaded the getting-started media and the keyword search: load it again for the pack's.
          if (next.installed) window.location.reload()
        })
        .catch(() => {})
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [downloading])

  if (!pack || !pack.needed || pack.installed) return null

  const download = () => {
    setError('')
    api.tutorials.pack
      .download()
      .then(setPack)
      .catch((exc) => setError(exc.message))
  }

  const install = (file) => {
    if (!file) return
    setError('')
    setBusy('Installing…')
    api.tutorials.pack
      .upload(file)
      .then(() => window.location.reload())
      .catch((exc) => setError(exc.message))
      .finally(() => setBusy(''))
  }

  const { file, version, bytes, url } = pack.pack || {}
  const job = pack.job || {}
  return (
    <section className="tut-pack" aria-label="Tutorial pack" data-testid="tutorial-pack">
      <p>
        {pack.outdated ? 'The tutorial pack installed is for another version of QuDeS. ' : ''}
        The tutorials' pictures and clips and the smart search come in the tutorial pack ({file}, {megabytes(bytes)}),
        an optional download. Without it the tutorials show their text and search matches words.
      </p>
      <div className="tut-pack-actions">
        {url ? (
          <button type="button" className="tut-pack-btn" onClick={download} disabled={downloading || !!busy}>
            <Download size={15} strokeWidth={1.75} />
            {downloading ? `Downloading ${megabytes(job.done)} of ${megabytes(job.total)}` : 'Download'}
          </button>
        ) : null}
        <button type="button" className="tut-pack-btn" onClick={() => fileInput.current?.click()} disabled={downloading || !!busy}>
          <Upload size={15} strokeWidth={1.75} />
          {busy || 'Install from file'}
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".zip"
          hidden
          data-testid="tutorial-pack-file"
          onChange={(event) => {
            install(event.target.files?.[0])
            event.target.value = ''
          }}
        />
      </div>
      {url ? null : (
        <p className="tut-pack-note">
          Download {file} from the release page of QuDeS {version} and install it here.
        </p>
      )}
      {error ? (
        <p className="tut-pack-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
