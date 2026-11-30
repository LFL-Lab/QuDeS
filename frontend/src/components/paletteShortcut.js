// The command palette's keyboard shortcut: Cmd+K on a Mac, Ctrl+K elsewhere. Ctrl+K is left to the shell in a
// terminal and to the text in a field, so only the key itself is decided here.

/** @returns {boolean} true on a Mac, where the shortcut uses the Command key. */
export function isMac() {
  if (typeof navigator === 'undefined') return false
  const platform = navigator.userAgentData?.platform || navigator.platform || ''
  return /mac|iphone|ipad|ipod/i.test(platform)
}

/** @returns {string} the shortcut as the hints show it: "⌘K" or "Ctrl+K". */
export function shortcutText() {
  return isMac() ? '⌘K' : 'Ctrl+K'
}

/** @returns {string[]} the keys of the shortcut for a row of key caps: ["⌘", "K"] or ["Ctrl", "K"]. */
export function shortcutKeys() {
  return isMac() ? ['⌘', 'K'] : ['Ctrl', 'K']
}

/**
 * Whether a keydown is the palette shortcut.
 *
 * @param {KeyboardEvent} e the event.
 * @returns {boolean} true for Cmd+K on a Mac and Ctrl+K elsewhere, with no other modifier.
 */
export function isPaletteKey(e) {
  if (e.altKey || e.shiftKey || String(e.key).toLowerCase() !== 'k') return false
  return isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
}

/**
 * Whether the event came from a place that keeps Ctrl+K for itself: a terminal, a text field, a list or a rich-text
 * field. The palette's own input is not one of them.
 *
 * @param {EventTarget|null} target the event target.
 * @returns {boolean} true when the shortcut must be left alone.
 */
export function keepsShortcut(target) {
  const el = target?.closest ? target : null
  if (!el) return false
  if (el.closest('.cmdk')) return false
  if (el.closest('.xterm')) return true
  if (el.closest('textarea, select, [contenteditable=""], [contenteditable="true"]')) return true
  const input = el.closest('input')
  if (!input) return false
  return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color', 'image'].includes(input.type)
}
