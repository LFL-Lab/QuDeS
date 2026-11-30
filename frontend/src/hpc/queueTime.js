/** Helpers for the "jobs ahead / ETA" line of the HPC page (GET /hpc/queue). */

const plural = (n) => (n === 1 ? '' : 's')

/**
 * Formats seconds as coarse text: "45 min", "2 h 30 m", "1 d 6 h".
 *
 * The text is coarse on purpose, because the values are upper-bound estimates. Under a minute it says "< 1 min".
 *
 * @param {number|null} seconds The span (s).
 * @returns {string} The text, or '?' when `seconds` is missing or not finite.
 */
export function fmtDuration(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '?'
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return s === 0 ? '0 min' : '< 1 min'
  const minutes = Math.round(s / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const restMinutes = minutes % 60
    return restMinutes ? `${hours} h ${restMinutes} m` : `${hours} h`
  }
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours ? `${days} d ${restHours} h` : `${days} d`
}

/** A setting as a positive whole number, or 0 when it is blank or invalid. */
function positiveInt(value) {
  const parsed = parseInt(String(value ?? '').trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/**
 * Returns the cores the job being set up will ask for: CPUs per task times tasks.
 *
 * Tasks are "Tasks (total)" when set, else nodes times tasks per node (Slurm's default is one task per node), else 1.
 * Blank or invalid numbers count as 1.
 *
 * @param {object} slurm The Slurm settings.
 * @returns {number}
 */
export function requestedCores(slurm) {
  const tasks = positiveInt(slurm.ntasks) || (positiveInt(slurm.nodes) || 1) * (positiveInt(slurm.ntasks_per_node) || 1)
  return (positiveInt(slurm.cpus) || 1) * tasks
}

/**
 * Formats the queue count as "3 jobs ahead · 1 running". Slurm's real order also depends on priority.
 *
 * @param {{ahead: number, running: number}} queue
 * @returns {string}
 */
export function countText({ ahead, running }) {
  const waiting = ahead === 0 ? 'No jobs ahead' : `${ahead} job${plural(ahead)} ahead`
  return `${waiting} · ${running} running`
}

/** The "Your job could start" line, from the backend's start estimate. */
function startLine(queue) {
  const cpus = queue.cpus ?? 1
  const cores = `${cpus} core${plural(cpus)}`
  if (queue.start_eta_s === 0) return `Your job (${cores}) could start right away`
  if (queue.start_eta_s == null) return `Start time can't be estimated${queue.unlimited ? ' (jobs without a time limit)' : ''}`
  return `Est. wait for ${cores}: ≤ ${fmtDuration(queue.start_eta_s)}`
}

/**
 * Builds the time lines shown under the queue count.
 *
 * Every value is an upper bound: each job is assumed to run for its whole time limit, and most end earlier.
 *
 * @param {object} q The backend's queue answer.
 * @returns {{allocated: string|null, start: string|null, done: string|null}} `allocated` is what the waiting and
 *   running jobs were given, `start` how long until `cpus` cores are free for a job submitted now, and `done` how long
 *   until every job ahead has finished. A line whose fields the backend did not send is null.
 */
export function timeLines(q) {
  const lines = { allocated: null, start: null, done: null }
  const allocated = []
  if (q.ahead > 0 && q.ahead_limit_total_s != null) {
    allocated.push(`waiting jobs were allotted ${fmtDuration(q.ahead_limit_total_s)} in total (longest ${fmtDuration(q.ahead_limit_max_s)})`)
  }
  if (q.running > 0 && q.running_left_max_s != null) {
    allocated.push(`running jobs end within ${fmtDuration(q.running_left_max_s)}`)
  }
  if (allocated.length) lines.allocated = allocated.join(' · ')
  if ('start_eta_s' in q) lines.start = startLine(q)
  if (q.done_eta_s != null && (q.ahead > 0 || q.running > 0)) {
    lines.done = `all jobs ahead finished within ${fmtDuration(q.done_eta_s)}`
  }
  return lines
}
