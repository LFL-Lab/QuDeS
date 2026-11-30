/**
 * How the app looks, for this browser.
 *
 * The appearance is per browser, not per workspace, so every tab of the app looks the same. It has four parts:
 *
 * - `mode`: 'light', 'dark' or 'system'. 'system' follows the OS and its changes.
 * - `palette`: one of the PALETTES ids. 'studio' is the default look.
 * - `style`: one of the STYLES ids, how much color and depth the chrome carries ('flat', 'soft', 'vivid').
 * - `a11y`: { on, contrast, text, motion, colorblind, focus }, the accessibility mode and what it turns on.
 *
 * It is applied as attributes on <html> (data-theme, data-palette, data-style, data-a11y-*), which index.css,
 * palettes.css and styles.css branch on. main.jsx applies it before the first render, so a page never flashes in the wrong
 * scheme.
 */

/** The color schemes, with the swatch colors the settings show. */
export const PALETTES = [
  { id: 'studio', name: 'Studio', note: 'The default look: blue-tinted grays, navy accent.', swatch: ['#f8f9fb', '#3358d4', '#111318', '#6d8ff5'] },
  { id: 'cryostat', name: 'Cryostat', note: 'Gold-plated copper stages: warm metal on dark graphite.', swatch: ['#f7f3ee', '#a95e1b', '#17120f', '#e0904f'] },
  { id: 'safelight', name: 'Safelight', note: 'The yellow room of a lithography cleanroom.', swatch: ['#fbf7e6', '#9a6700', '#15130a', '#f2b632'] },
  { id: 'phosphor', name: 'Phosphor', note: 'An oscilloscope trace: green on black, or a lab notebook in light.', swatch: ['#f2f6f2', '#1c8147', '#070d09', '#4ade80'] },
  { id: 'blueprint', name: 'Blueprint', note: 'Drafting paper and Prussian-blue prints with a yellow pencil.', swatch: ['#eef3f9', '#1d4e89', '#0b2545', '#ffd166'] },
  { id: 'wafer', name: 'Wafer', note: 'The violet-to-teal sheen of a silicon wafer.', swatch: ['#f5f4fa', '#6d4bd8', '#121019', '#a78bfa'] },
  { id: 'millikelvin', name: 'Millikelvin', note: 'The mixing chamber: icy cyan on deep blue-black.', swatch: ['#eef6f8', '#0e7490', '#071318', '#67e8f9'] },
]

/**
 * The surface styles: how much color and depth the app's chrome carries (appearance/styles.css). They work with every
 * color scheme, in light and in dark.
 */
export const STYLES = [
  { id: 'flat', name: 'Flat', note: "Plain surfaces in the scheme's colors, no gradients." },
  { id: 'soft', name: 'Soft', note: "Faint glows of the scheme's colors behind the page, a lit primary button and raised panels." },
  { id: 'vivid', name: 'Vivid', note: "The scheme's two hues in the sidebar, the buttons and under each page title." },
]
const DEFAULT_STYLE = 'soft'

/** What the accessibility mode turns on. Each option can also be set on its own. */
export const A11Y_OPTIONS = [
  { key: 'contrast', label: 'High contrast', note: 'Darker text and borders in light, brighter in dark; no faint gray text.' },
  { key: 'text', label: 'Larger text', note: 'All text about 12 % larger.' },
  { key: 'focus', label: 'Strong focus outline', note: 'A thick outline around whatever the keyboard is on.' },
  { key: 'colorblind', label: 'Color-blind-safe status colors', note: 'Blue / orange / vermilion (Okabe-Ito) instead of green and red, plus underlined links.' },
  { key: 'motion', label: 'Reduce motion', note: 'No animations or sliding transitions.' },
]

const KEY = 'qudes.appearance.v1'
// The light or dark scheme shown. index.html reads it to paint the page in that scheme before the app loads.
const SHOWN_THEME_KEY = 'theme'
const DEFAULT_A11Y = { on: false, contrast: false, text: false, motion: false, colorblind: false, focus: false }
const MODES = ['light', 'dark', 'system']
const DARK_QUERY = '(prefers-color-scheme: dark)'

const listeners = new Set()

function safeGet(key) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(key, value) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // In a private window or with the storage full, the choice holds until the page reloads.
  }
}

function notify(appearance) {
  listeners.forEach((fn) => fn(appearance))
}

/**
 * Tells whether the OS asks for a dark color scheme.
 *
 * @returns {boolean}
 */
export function systemDark() {
  return Boolean(typeof window !== 'undefined' && window.matchMedia?.(DARK_QUERY).matches)
}

/** The saved mode, else the light or dark scheme last shown, else 'system'. */
function modeOf(saved, shown) {
  if (MODES.includes(saved?.mode)) return saved.mode
  if (shown === 'light' || shown === 'dark') return shown
  return 'system'
}

/**
 * Reads the saved appearance, with defaults for anything missing or invalid.
 *
 * @returns {{mode: string, palette: string, style: string, a11y: object}}
 */
export function getAppearance() {
  let saved = null
  try {
    saved = JSON.parse(safeGet(KEY) || 'null')
  } catch {
    saved = null
  }
  const mode = modeOf(saved, safeGet(SHOWN_THEME_KEY))
  const palette = PALETTES.some((p) => p.id === saved?.palette) ? saved.palette : 'studio'
  const savedA11y = saved?.a11y && typeof saved.a11y === 'object' ? saved.a11y : {}
  const a11y = { ...DEFAULT_A11Y, ...savedA11y }
  const style = STYLES.some((s) => s.id === saved?.style) ? saved.style : DEFAULT_STYLE
  return { mode, palette, style, a11y }
}

/**
 * Returns the light or dark scheme the page shows now: the mode, or the OS's choice for 'system'.
 *
 * @param {object} [appearance] The appearance; the saved one by default.
 * @returns {'light'|'dark'}
 */
export function effectiveTheme(appearance = getAppearance()) {
  if (appearance.mode !== 'system') return appearance.mode
  return systemDark() ? 'dark' : 'light'
}

/**
 * Sets the appearance attributes on <html>.
 *
 * @param {object} [appearance] The appearance; the saved one by default.
 */
export function applyAppearance(appearance = getAppearance()) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.setAttribute('data-theme', effectiveTheme(appearance))
  root.setAttribute('data-palette', appearance.palette)
  root.setAttribute('data-style', appearance.style || DEFAULT_STYLE)
  for (const { key } of A11Y_OPTIONS) {
    if (appearance.a11y[key]) root.setAttribute(`data-a11y-${key}`, '')
    else root.removeAttribute(`data-a11y-${key}`)
  }
  if (appearance.a11y.on) root.setAttribute('data-a11y', '')
  else root.removeAttribute('data-a11y')
}

/**
 * Changes part of the appearance, saves and applies it, and tells the subscribers.
 *
 * @param {object} patch The fields to change. `a11y` is merged option by option.
 * @returns {object} The new appearance.
 */
export function setAppearance(patch) {
  const current = getAppearance()
  const next = { ...current, ...patch, a11y: { ...current.a11y, ...(patch.a11y || {}) } }
  safeSet(KEY, JSON.stringify(next))
  // Kept in step so the next page load is painted in the scheme actually shown.
  safeSet(SHOWN_THEME_KEY, effectiveTheme(next))
  applyAppearance(next)
  notify(next)
  return next
}

/**
 * Switches the accessibility mode as one switch.
 *
 * On turns every option on and off turns them all off. They can be changed one by one afterwards.
 *
 * @param {boolean} on
 * @returns {object} The new appearance.
 */
export function setAccessibilityMode(on) {
  const a11y = { on: Boolean(on) }
  for (const { key } of A11Y_OPTIONS) a11y[key] = Boolean(on)
  return setAppearance({ a11y })
}

/**
 * Calls `fn` with the new appearance whenever it changes.
 *
 * @param {function(object): void} fn
 * @returns {function(): boolean} Unsubscribes.
 */
export function subscribeAppearance(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

let started = false

/**
 * Applies the saved appearance and starts following its changes.
 *
 * 'system' follows the OS live, and another tab's change (the storage event) applies here too. The listeners are
 * added only once per page.
 */
export function startAppearance() {
  applyAppearance()
  if (started || typeof window === 'undefined') return
  started = true
  window.matchMedia?.(DARK_QUERY)?.addEventListener?.('change', () => {
    const appearance = getAppearance()
    if (appearance.mode !== 'system') return
    applyAppearance(appearance)
    notify(appearance)
  })
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return
    const appearance = getAppearance()
    applyAppearance(appearance)
    notify(appearance)
  })
}
