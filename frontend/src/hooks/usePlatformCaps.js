import { useEffect, useState } from 'react'
import { api } from '../api/client.js'

// Until the answer arrives, or if it fails, everything counts as supported so nothing is hidden by mistake.
const ASSUMED = { os: null, machine: null, aedt_supported: true, aedt_note: null, palace_via_wsl: false }
let cached = null
let pending = null

/**
 * Asks the backend what its operating system lets the app do (GET /api/platform, see
 * backend/services/platform_caps.py). The answer is fetched once per page load and shared by every component.
 *
 * @returns {Promise<{os: ?string, machine: ?string, aedt_supported: boolean, aedt_note: ?string,
 *   palace_via_wsl: boolean}>} The capabilities, or the assumed ones when the request fails.
 */
export function loadPlatformCaps() {
  if (cached) return Promise.resolve(cached)
  if (!pending) {
    pending = Promise.resolve()
      .then(() => api.platform())
      .then((caps) => {
        cached = { ...ASSUMED, ...(caps || {}) }
        return cached
      })
      .catch(() => {
        pending = null
        return ASSUMED
      })
  }
  return pending
}

/** Forgets the cached answer. For tests. */
export function resetPlatformCaps() {
  cached = null
  pending = null
}

/**
 * React hook for the platform capabilities.
 *
 * @returns {object} The capabilities as loadPlatformCaps() returns them; the assumed ones until the answer arrives.
 */
export default function usePlatformCaps() {
  const [caps, setCaps] = useState(cached || ASSUMED)
  useEffect(() => {
    let live = true
    loadPlatformCaps().then((loaded) => live && setCaps(loaded))
    return () => {
      live = false
    }
  }, [])
  return caps
}
