/**
 * Returns the URL of the HPC login's WebSocket (/api/hpc/terminal) on the page's own host.
 *
 * The login's status and prompt events (HpcLogin) and the terminal's shell (HpcTerminal) both use it. There is one
 * socket per cluster, since several can be logged in at once.
 *
 * @param {string} [host] The cluster's host. Empty means the backend's connected cluster.
 * @param {string} [shell] Another terminal tab's own shell on that login (HpcTerminals), instead of the login's shell
 *   and events.
 * @returns {string} A ws:// or wss:// URL.
 */
export function terminalSocketUrl(host = '', shell = '') {
  const params = new URLSearchParams({ ...(host ? { host } : {}), ...(shell ? { shell } : {}) }).toString()
  const query = params ? `?${params}` : ''
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${window.location.host}/api/hpc/terminal${query}`
}
