import { useEffect, useState } from 'react'
import { DEMO, DEMO_BLOCKED_EVENT, DEMO_MESSAGE } from './demoMode.js'
import './DemoBanner.css'

// How long the notice for a refused action stays, in milliseconds.
const NOTICE_MS = 8000

/**
 * The static demo's permanent banner, and the notice that appears where an action is tried.
 *
 * The banner has no close button and stays on every page. The notice shows the same message when an action that would
 * compute or touch files is refused (build, solve, mesh, DRC, HPC, save, open, assistant, downloads, uploads).
 *
 * @returns {JSX.Element} The banner and the notice.
 */
export function DemoBanner() {
  const [notice, setNotice] = useState(false)

  useEffect(() => {
    let timer = null
    const show = () => {
      setNotice(true)
      clearTimeout(timer)
      timer = setTimeout(() => setNotice(false), NOTICE_MS)
    }
    window.addEventListener(DEMO_BLOCKED_EVENT, show)
    return () => {
      window.removeEventListener(DEMO_BLOCKED_EVENT, show)
      clearTimeout(timer)
    }
  }, [])

  return (
    <>
      <div className="demo-banner" role="note" data-testid="demo-banner">
        {DEMO_MESSAGE}
      </div>
      {notice && (
        <div className="demo-notice" role="alert" data-testid="demo-notice">
          {DEMO_MESSAGE}
        </div>
      )}
    </>
  )
}

/**
 * Puts the banner above the app in the demo build, and leaves the app as it is in every other build.
 *
 * @param {object} props
 * @param {React.ReactNode} props.children The app.
 * @param {boolean} [props.demo] Whether this is the demo (tests set it; the build decides otherwise).
 * @returns {JSX.Element} The app, with the banner above it in the demo.
 */
export default function DemoFrame({ children, demo = DEMO }) {
  if (!demo) return children
  return (
    <div className="demo-root">
      <DemoBanner />
      <div className="demo-main">{children}</div>
    </div>
  )
}
