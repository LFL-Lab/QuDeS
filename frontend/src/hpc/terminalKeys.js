/**
 * Copy and paste keys for the HPC terminal (xterm.js).
 *
 * xterm sends Ctrl+V to the shell as the control character ^V (and cancels the browser's paste), and has no Ctrl+C
 * copy because Ctrl+C is the shell's interrupt. The key handler here makes the terminal behave like a normal text
 * field on the computer it runs on.
 */

/**
 * Makes the key handler to install with term.attachCustomKeyEventHandler().
 *
 * - Ctrl+V, Cmd+V and Ctrl+Shift+V paste. The handler only tells xterm to leave the key alone (it returns false and
 *   does not call preventDefault), so the browser fires its own paste event and xterm inserts the clipboard text, as a
 *   bracketed paste when the shell asked for one. No clipboard permission is needed. It also calls `onPaste`, which
 *   (see watchPaste) reads the clipboard itself when the browser fires no paste event.
 * - Ctrl+C and Cmd+C copy the selection when text is selected, and then do not send ^C. With nothing selected they
 *   send ^C, interrupting the running command.
 * - Ctrl+Shift+C always copies and is never an interrupt. It does nothing when nothing is selected.
 * - Everything else is untouched, including keyup and keypress events and AltGr combinations (Ctrl+Alt+...).
 *
 * @param {object} term The xterm Terminal, for hasSelection() and getSelection().
 * @param {function(string): void} copy Puts text on the clipboard.
 * @param {function(): void} [onPaste] Called on each paste key, before the browser's paste event.
 * @returns {function(KeyboardEvent): boolean} The handler; false means xterm leaves the key alone.
 */
export function makeKeyHandler(term, copy, onPaste) {
  return (e) => {
    if (e.type !== 'keydown') return true
    if ((!e.ctrlKey && !e.metaKey) || e.altKey) return true
    const key = String(e.key || '').toLowerCase()
    if (key === 'v') {
      onPaste?.()
      return false
    }
    if (key !== 'c') return true
    if (term.hasSelection()) {
      copy(term.getSelection())
      return false
    }
    // Plain Ctrl+C is the interrupt. Ctrl+Shift+C with nothing selected does nothing.
    return !e.shiftKey
  }
}

// How long a paste key waits for the browser's own paste event before reading the clipboard itself, in ms. The
// browser fires that event as the key's default action, so it comes well within this.
const PASTE_WAIT_MS = 150

/**
 * Makes sure a paste key pastes, even when the browser fires no paste event for it.
 *
 * Normally the browser's paste event reaches the terminal and xterm pastes. When it does not come (some browsers,
 * extensions and remote-desktop clipboards swallow it), the clipboard is read with the async clipboard API and
 * pasted with term.paste(). The browser may ask once for permission to read the clipboard. Nothing is pasted twice:
 * a paste event that does arrive cancels the fallback.
 *
 * @param {object} term The opened xterm Terminal, for its element and paste().
 * @param {function(): Promise<string>} [read] Reads the clipboard text; empty when it cannot.
 * @returns {{expect: function(): void, dispose: function(): void}} `expect` goes to makeKeyHandler as `onPaste`;
 *   `dispose` removes the listener and any pending read.
 */
export function watchPaste(term, read = readClipboard) {
  let timer = null
  const pasted = () => {
    clearTimeout(timer)
    timer = null
  }
  term.element?.addEventListener('paste', pasted, true)
  return {
    expect() {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        read().then((text) => {
          if (text) term.paste(text)
        })
      }, PASTE_WAIT_MS)
    },
    dispose() {
      pasted()
      term.element?.removeEventListener('paste', pasted, true)
    },
  }
}

/**
 * Reads the clipboard text with the async clipboard API.
 *
 * @returns {Promise<string>} The text, or '' when the page may not read the clipboard (plain http from another
 *   computer, or the permission was refused).
 */
export function readClipboard() {
  if (!navigator.clipboard?.readText || !window.isSecureContext) return Promise.resolve('')
  return navigator.clipboard.readText().catch(() => '')
}

/**
 * Puts text on the clipboard.
 *
 * It uses the async clipboard API where the page may (https or localhost). Otherwise it falls back to selecting a hidden text box and calling
 * execCommand('copy'), which also works when the app is opened over plain http from another computer.
 *
 * @param {string} text The text to copy. Nothing happens when it is empty.
 */
export function copyToClipboard(text) {
  if (!text) return
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    navigator.clipboard.writeText(text).catch(() => legacyCopy(text))
  } else {
    legacyCopy(text)
  }
}

function legacyCopy(text) {
  const active = document.activeElement
  const box = document.createElement('textarea')
  box.value = text
  box.setAttribute('readonly', '')
  box.style.position = 'fixed'
  box.style.opacity = '0'
  document.body.appendChild(box)
  box.select()
  try {
    document.execCommand('copy')
  } catch {
    // No clipboard access.
  }
  box.remove()
  active?.focus?.()
}
