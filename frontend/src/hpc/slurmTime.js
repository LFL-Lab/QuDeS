/** Slurm time limit arithmetic. */

// Slurm's time forms: minutes, minutes:seconds, hours:minutes:seconds, days-hours, days-hours:minutes and
// days-hours:minutes:seconds.
const SLURM_TIME = /^(?:(\d+)-)?(\d+)(?::(\d{1,2}))?(?::(\d{1,2}))?$/

const pad = (n) => String(n).padStart(2, '0')

/** Seconds of a parsed Slurm time. `first`, `second` and `third` are the colon-separated fields. */
function slurmSeconds(days, first, second, third) {
  if (days !== null) return days * 86400 + first * 3600 + (second || 0) * 60 + (third || 0)
  if (second === null) return first * 60
  if (third === null) return first * 60 + second
  return first * 3600 + second * 60 + third
}

/**
 * Doubles a Slurm time limit, in the d-hh:mm:ss form.
 *
 * Examples: '01:00:00' gives '02:00:00', '1-12' (1 day 12 h) gives '3-00:00:00', '90' (minutes) gives '03:00:00'.
 *
 * @param {string} t A Slurm time limit.
 * @returns {string|null} The doubled limit, or null when `t` is not a Slurm time.
 */
export function doubleTime(t) {
  const match = String(t ?? '').trim().match(SLURM_TIME)
  if (!match) return null
  const [days, first, second, third] = [match[1], match[2], match[3], match[4]].map((field) => (field === undefined ? null : Number(field)))
  const total = slurmSeconds(days, first, second, third) * 2
  const wholeDays = Math.floor(total / 86400)
  const dayPrefix = wholeDays ? `${wholeDays}-` : ''
  return `${dayPrefix}${pad(Math.floor((total % 86400) / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`
}
