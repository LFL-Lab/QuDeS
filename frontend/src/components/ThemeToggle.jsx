import { Moon, Sun } from 'lucide-react'
import { useTheme } from '../hooks/useTheme.js'
import './ThemeToggle.css'

const ICON_SIZE_PX = 18
const ICON_STROKE = 1.75

/**
 * Sidebar button that switches between the light and the dark theme.
 *
 * @returns {JSX.Element} The toggle button, labeled with the theme it switches to.
 */
export default function ThemeToggle() {
  const { theme, toggleTheme } = useTheme()
  const isDark = theme === 'dark'
  const switchText = isDark ? 'Switch to light mode' : 'Switch to dark mode'

  return (
    <button className="theme-toggle" onClick={toggleTheme} title={switchText} aria-label={switchText}>
      {isDark ? (
        <Sun size={ICON_SIZE_PX} strokeWidth={ICON_STROKE} />
      ) : (
        <Moon size={ICON_SIZE_PX} strokeWidth={ICON_STROKE} />
      )}
      <span className="theme-toggle-label">{isDark ? 'Light mode' : 'Dark mode'}</span>
    </button>
  )
}
