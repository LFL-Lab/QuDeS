/**
 * What the DRC panel and the security alert tell the user to do, worded for the backend's OS.
 *
 * Every function takes `os` as usePlatformCaps().os gives it: 'windows', 'linux' or 'macos', or null while it is not
 * known yet. null reads as Windows. The DRC service is a Windows scheduled task, a Linux
 * systemd unit or a macOS LaunchDaemon (backend/services/drc_service_ctl.py).
 */

const folder = (os) => (os === 'macos' ? 'macos' : 'linux')
const unix = (os) => os === 'linux' || os === 'macos'

/**
 * Says where the passphrase is typed when the running service's rules are locked.
 *
 * The app's own button opens the window on every OS. The script is the fallback.
 *
 * @param {string|null} os The backend's OS.
 * @returns {string}
 */
export function unlockHow(os) {
  const script = unix(os) ? `packaging/${folder(os)}/drc-unlock.sh` : 'packaging\\windows\\drc-unlock.ps1'
  return `press Unlock rules next to Stop DRC service, and a window asks for it (or run ${script})`
}

/**
 * Says how the one-time setup gets administrator rights.
 *
 * @param {string|null} os The backend's OS.
 * @returns {string}
 */
export function adminHow(os) {
  if (os === 'linux') return 'a terminal opens and sudo asks for your password once'
  if (os === 'macos') return 'Terminal opens and sudo asks for your password once'
  return 'Windows asks for administrator rights once'
}

/**
 * Names the account whose files an agent running as the user can read.
 *
 * @param {string|null} os The backend's OS.
 * @returns {string}
 */
export function accountName(os) {
  if (os === 'linux') return 'Linux account'
  if (os === 'macos') return 'macOS account'
  return 'Windows account'
}

/**
 * Returns the drop folder for a new deck, as the user would type it.
 *
 * @param {string|null} os The backend's OS.
 * @returns {string}
 */
export function dropFolder(os) {
  return unix(os) ? 'user_data/drc_vault' : 'user_data\\drc_vault'
}

/**
 * Returns the Start DRC service button's hover text when the service must be set up first.
 *
 * @param {string|null} os The backend's OS.
 * @returns {string}
 */
export function setupTitle(os) {
  if (unix(os)) {
    return 'Sets the DRC service up first: a terminal says what changes, sudo asks for your password, and you choose the passphrase there.'
  }
  return 'Sets the DRC service up first: a message box says what changes, then Windows asks for administrator rights (and the setup window for your passphrase).'
}
