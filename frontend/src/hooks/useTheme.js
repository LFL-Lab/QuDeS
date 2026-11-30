import { useEffect, useState } from 'react'
import { applyAppearance, effectiveTheme, getAppearance, setAppearance, subscribeAppearance } from '../appearance/appearance.js'

/**
 * The light or dark theme the page shows, with a quick switch between the two.
 *
 * appearance/appearance.js keeps the theme together with the color scheme and the accessibility options. Picking a
 * theme explicitly stops following the OS.
 *
 * @returns {{theme: 'light'|'dark', toggleTheme: function(): void}} The current theme and the switch.
 */
export function useTheme() {
  const [theme, setTheme] = useState(() => effectiveTheme())

  useEffect(() => {
    // main.jsx applies the appearance before the first render; this covers a hook used on its own.
    applyAppearance()
    return subscribeAppearance((appearance) => setTheme(effectiveTheme(appearance)))
  }, [])

  function toggleTheme() {
    setAppearance({ mode: effectiveTheme(getAppearance()) === 'dark' ? 'light' : 'dark' })
  }

  return { theme, toggleTheme }
}

/**
 * The whole appearance (mode, palette, accessibility options), kept current.
 *
 * @returns {object} The appearance settings.
 */
export function useAppearance() {
  const [appearance, setCurrent] = useState(getAppearance)
  useEffect(() => subscribeAppearance(setCurrent), [])
  return appearance
}
