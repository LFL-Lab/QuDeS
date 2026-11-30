/** Short time and progress texts for the HPC Jobs table. */

const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
const SECONDS_PER_DAY = 86400

const pad = (n) => String(n).padStart(2, '0')

/**
 * Formats a span of time as short text: 45s, 12m 05s, 1h 05m, 2d 3h.
 *
 * @param {number} seconds The span (s). Negative or invalid values count as 0.
 * @returns {string}
 */
export function fmtDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0))
  if (s < SECONDS_PER_MINUTE) return `${s}s`
  if (s < SECONDS_PER_HOUR) return `${Math.floor(s / SECONDS_PER_MINUTE)}m ${pad(s % SECONDS_PER_MINUTE)}s`
  if (s < SECONDS_PER_DAY) {
    return `${Math.floor(s / SECONDS_PER_HOUR)}h ${pad(Math.floor((s % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE))}m`
  }
  return `${Math.floor(s / SECONDS_PER_DAY)}d ${Math.floor((s % SECONDS_PER_DAY) / SECONDS_PER_HOUR)}h`
}

/**
 * Describes a running download as "1.2 GB / 8.0 GB (ETA 12m 30s)".
 *
 * The ETA uses the average speed since the download started, and is left out until some bytes have arrived.
 *
 * @param {object} download The download's state: done_bytes, total_bytes and started_at (Unix time, s).
 * @param {number} nowMs The current time (ms).
 * @param {function(number): string} fmt Formats a byte count.
 * @returns {string}
 */
export function downloadText(download, nowMs, fmt) {
  const done = download.done_bytes || 0
  const total = download.total_bytes || 0
  if (!total) return fmt(done)
  let text = `${fmt(done)} / ${fmt(total)}`
  const elapsed = download.started_at ? nowMs / 1000 - download.started_at : 0
  if (done > 0 && done < total && elapsed > 0) text += ` (ETA ${fmtDuration((total - done) / (done / elapsed))})`
  return text
}

/**
 * Returns the gray text the Jobs table shows under a job's state.
 *
 * A pending job says how long it has been "waiting" since sbatch accepted it (a record without a start uses the submit
 * time). A started job says how long it "waited". Both add the time limit "requested", as typed (04:00:00).
 *
 * @param {object} job The job record.
 * @param {number} nowMs The current time (ms).
 * @returns {string|null} The text, or null when there is nothing to say.
 */
export function queueText(job, nowMs) {
  const parts = []
  if (job.state === 'PENDING') {
    const since = job.queued_at || job.submitted_at
    if (since) parts.push(`waiting ${fmtDuration(nowMs / 1000 - since)}`)
  } else if (typeof job.wait_s === 'number') {
    parts.push(`waited ${fmtDuration(job.wait_s)}`)
  }
  const limit = String(job.opts?.time ?? '').trim()
  if (limit && job.state !== 'UPLOADING') parts.push(`requested ${limit}`)
  if (!parts.length) return null
  return parts.join(' · ')
}
