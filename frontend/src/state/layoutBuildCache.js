// The Design tab's last build, kept while the app is open. Coming back to the tab with the same design shows it at once
// instead of building again, because the page forgets its own state when it is left. Reload on the page builds afresh.
let last = null // { key: buildKey of the document, result }

/** The last build of the document with this buildKey, or null. */
export const builtFor = (key) => (last?.key === key ? last.result : null)

/**
 * Remembers a build.
 *
 * @param {string} key The buildKey of the document that was built.
 * @param {object} result The build result.
 */
export function rememberBuild(key, result) {
  last = { key, result }
}

/** Forgets the remembered build. */
export function forgetBuild() {
  last = null
}
