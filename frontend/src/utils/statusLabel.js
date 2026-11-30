// What a status shows as. A status key ('cancelled', 'CANCELLED') is data from the backend and the cluster and stays as
// it is; the text the user reads is American English.

/**
 * A job or download status as shown to the user.
 *
 * @param {string} status A status key such as 'running', 'done' or 'cancelled'.
 * @returns {string} The key, with 'cancelled' read as 'canceled'.
 */
export function statusLabel(status) {
  return status === 'cancelled' ? 'canceled' : status
}

/**
 * A Slurm job state as shown to the user.
 *
 * @param {string} state The state as sacct or squeue prints it, such as 'RUNNING' or 'CANCELLED by 1234'.
 * @returns {string} The state, with a leading CANCELLED read as CANCELED.
 */
export function slurmStateLabel(state) {
  return typeof state === 'string' ? state.replace(/^CANCELLED/, 'CANCELED') : state
}
