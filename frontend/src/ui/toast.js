/** The name of the window event that carries a toast to the Toaster (components/Toaster.jsx). */
export const TOAST_EVENT = 'qudes:toast'

/**
 * Shows a short note that an action finished, such as "Results exported", at the bottom right for a few seconds.
 *
 * Use it for confirmations only. Errors, and anything the user must act on, stay on the page next to what they are
 * about.
 *
 * @param {string} message The text of the note.
 * @param {object} [options]
 * @param {string} [options.kind] 'success' (default) or another kind, which shows with an info icon.
 * @param {number} [options.duration] Milliseconds the note stays; 4000 by default.
 */
export function toast(message, { kind = 'success', duration = 4000 } = {}) {
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message, kind, duration } }))
}
