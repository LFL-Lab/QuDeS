import { useEffect, useState } from 'react'

/**
 * A number that changes whenever the page's colors do: the light or dark toggle (the data-theme attribute on
 * <html>, see useTheme), the palette and accessibility options, or the system's color scheme.
 *
 * A <canvas> reads its colors from the CSS variables only when it draws, so it lists this number among the things
 * that make it draw again.
 *
 * @returns {number} A counter that increases on every color change.
 */
export function useThemeChange() {
  const [version, setVersion] = useState(0)
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1)
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(bump)
    observer?.observe(document.documentElement, {
      attributes: true,
      // The color scheme and the accessibility options set by appearance/appearance.js.
      attributeFilter: ['data-theme', 'data-palette', 'data-a11y', 'data-a11y-contrast', 'data-a11y-colorblind'],
    })
    const scheme = window.matchMedia?.('(prefers-color-scheme: dark)')
    scheme?.addEventListener?.('change', bump)
    return () => {
      observer?.disconnect()
      scheme?.removeEventListener?.('change', bump)
    }
  }, [])
  return version
}

const isDark = () => {
  const explicitTheme = document.documentElement.getAttribute('data-theme')
  if (explicitTheme) return explicitTheme === 'dark'
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
}

/**
 * Tells whether the page is in its dark theme now: the toggle's data-theme if set, else the system's scheme.
 *
 * @returns {boolean} True for dark. Updates on a switch.
 */
export function useDarkTheme() {
  useThemeChange()
  return isDark()
}
