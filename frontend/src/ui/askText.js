// Asks the user for a short text, such as a parameter's name or a "save as" name, in the app's own dialog
// (AskTextHost, mounted once in App.jsx) instead of the browser's window.prompt. The dialog follows the app's theme,
// checks the name while it is typed and does not freeze the page. Where no host is mounted, as for a component
// rendered on its own in a test, the browser's prompt is used and the answer comes back at once, so a caller works
// the same either way.

let host = null

/**
 * Registers the dialog host. AskTextHost calls this when it mounts.
 *
 * @param {function(object): void} fn Shows the dialog for a request.
 * @returns {function(): void} Unregisters the host.
 */
export function setAskHost(fn) {
  host = fn
  return () => {
    if (host === fn) host = null
  }
}

/**
 * Asks the user for a short text.
 *
 * @example
 * askText({ title: 'New parameter', label: 'Name', initial: 'w', validate: (value) => error }, (name) => { ... })
 *
 * @param {object} [options]
 * @param {string} [options.title] Dialog title.
 * @param {string} [options.label] Label of the text field.
 * @param {string} [options.initial] Text the field starts with.
 * @param {?function(string): ?string} [options.validate] Returns an error message for a bad text, else null.
 * @param {string} [options.okLabel='OK'] Label of the confirm button.
 * @param {function(?string): *} onAnswer Called with the trimmed text, or null when canceled.
 * @returns {*} With no dialog host, whatever `onAnswer` returns; otherwise undefined.
 */
export function askText({ title = '', label = '', initial = '', validate = null, okLabel = 'OK' } = {}, onAnswer) {
  if (!host) {
    const typed = window.prompt(label || title, initial)
    return onAnswer(typed === null || typed === undefined ? null : String(typed).trim())
  }
  host({ title, label, initial, validate, okLabel, resolve: onAnswer })
  return undefined
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * The usual check of a name that becomes a Python identifier: letters, digits and underscores, not starting with a
 * digit, and not one of `taken`.
 *
 * @param {*} value The name typed.
 * @param {string[]} [taken] Names that are already in use.
 * @returns {?string} A message saying what is wrong, or null when the name is fine.
 */
export function identifierError(value, taken = []) {
  const name = String(value ?? '').trim()
  if (!name) return 'Type a name'
  if (!NAME.test(name)) return 'Letters, digits and underscores only, not starting with a digit'
  if (taken.includes(name)) return `${name} is taken already`
  return null
}
