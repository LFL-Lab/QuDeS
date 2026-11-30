import { useEffect, useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import { api } from '../api/client.js'
import { accountName, adminHow } from '../drc/serviceText.js'
import usePlatformCaps from '../hooks/usePlatformCaps.js'
import { visibleInterval } from '../utils/visibleInterval.js'
import './DrcSecurityAlert.css'

// How often the DRC status is asked again while the page is visible, in ms.
const CHECK_MS = 15000

/**
 * A security warning across the top of every page while the foundry's DRC rules are not protected.
 *
 * The backend raises `alert` in /api/drc/status while a rule deck in the vault is readable by this account, and so by
 * any AI agent or program running as it, because the DRC service has not taken it over yet. The warning cannot be
 * dismissed. It goes away by itself once the rules are protected; the status is asked again every CHECK_MS and when
 * the window gets the focus.
 *
 * @returns {JSX.Element|null} nothing while the rules are protected.
 */
export default function DrcSecurityAlert() {
  const [status, setStatus] = useState(null)
  const { os } = usePlatformCaps()

  useEffect(() => {
    let live = true
    const read = () => Promise.resolve()
      .then(() => api.drc.status())
      .then((s) => { if (live) setStatus(s ?? null) })
      // When the backend does not answer, the last known status stays.
      .catch(() => {})
    read()
    const stop = visibleInterval(read, CHECK_MS)
    window.addEventListener('focus', read)
    return () => {
      live = false
      stop()
      window.removeEventListener('focus', read)
    }
  }, [])

  if (!status?.alert) return null
  return (
    <div className="drc-alert" role="alert" data-testid="drc-security-alert">
      <ShieldAlert size={20} aria-hidden="true" className="drc-alert-icon" />
      <div>
        <strong>Security: the DRC rules are not protected.</strong>{' '}
        The foundry rule deck{status.rulesets?.length > 1 ? 's' : ''} in <span className="mono">{status.vault}</span>{' '}
        {status.rulesets?.length > 1 ? 'are' : 'is'} readable by your {accountName(os)}, so any AI agent or program running as
        you can read the rule values.
        <div className="drc-alert-fix">
          To protect them: click <strong>Start DRC service</strong> in the Design tab. It encrypts the rules with a passphrase
          you choose and locks them to the DRC service ({adminHow(os)}).
        </div>
      </div>
    </div>
  )
}
