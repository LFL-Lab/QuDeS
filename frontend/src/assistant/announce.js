import { broadcast } from '../workspace/workspace.js'

/**
 * Tell the open pages that something the assistant touched has changed.
 *
 * The event reaches the pages of this tab (they listen with onChanged) and, through the workspace channel, the
 * connected tabs.
 *
 * @param {string} topic What changed: 'design', 'sim-job' or 'hpc-jobs'.
 */
export function announce(topic) {
  window.dispatchEvent(new CustomEvent('qudes:changed', { detail: { topic } }))
  broadcast(topic)
}
