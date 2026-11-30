import { useEffect, useState } from 'react'
import { api } from '../api/client.js'
import './VersionTag.css'

/**
 * The running build's version, shown under the theme toggle as "v0.9.0".
 *
 * The full build stamp appears on hover. A source checkout reports a "+dev" build and gets a "(dev)" suffix.
 *
 * @returns {JSX.Element|null} The version tag, or nothing until the backend has answered.
 */
export default function VersionTag() {
  const [version, setVersion] = useState(null)

  useEffect(() => {
    let mounted = true
    api
      .info()
      .then((info) => mounted && setVersion(info?.app_version || null))
      .catch(() => {})
    return () => {
      mounted = false
    }
  }, [])

  if (!version) return null
  const [baseVersion, build] = version.split('+')
  return (
    <div className="version-tag" title={`QuDeS ${version}`} data-testid="app-version">
      v{baseVersion}
      {build === 'dev' && <span className="version-dev"> (dev)</span>}
    </div>
  )
}
