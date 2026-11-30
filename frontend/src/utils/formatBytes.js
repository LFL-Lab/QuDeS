const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

/**
 * A byte count in binary units (1 KB = 1024 B).
 *
 * @param {number|null|undefined} n The size (bytes).
 * @returns {string} Such as "512 B", "1.5 KB" or "24.0 MB": bytes as a whole number, larger sizes with one decimal.
 *   Empty when `n` is not a finite number.
 */
export function formatBytes(n) {
  if (!Number.isFinite(n)) return ''
  if (n < 1024) return `${Math.max(0, Math.round(n))} B`
  let unit = Math.min(UNITS.length - 1, Math.floor(Math.log(n) / Math.log(1024)))
  if (unit < UNITS.length - 1 && Number((n / 1024 ** unit).toFixed(1)) >= 1024) unit += 1
  return `${(n / 1024 ** unit).toFixed(1)} ${UNITS[unit]}`
}
