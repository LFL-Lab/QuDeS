import { Accessibility, Check, Monitor, Moon, Sun, X } from 'lucide-react'
import { A11Y_OPTIONS, PALETTES, STYLES, setAccessibilityMode, setAppearance } from '../appearance/appearance.js'
import { useAppearance } from '../hooks/useTheme.js'
import './Dialog.css'
import './AppearanceDialog.css'

const MODES = [
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'dark', label: 'Dark', icon: Moon },
  { id: 'system', label: 'Like the system', icon: Monitor },
]

/**
 * The app's appearance in this browser: the surface style (Flat, Soft or Vivid), light or dark, the color scheme and the
 * accessibility mode.
 *
 * Every change applies at once and is kept for the next visit (see appearance/appearance.js).
 *
 * @param {object} props
 * @param {() => void} props.onClose closes the dialog (the close button or Escape).
 */
export default function AppearanceDialog({ onClose }) {
  const appearance = useAppearance()
  const closeOnEscape = (event) => {
    if (event.key === 'Escape') onClose()
  }
  return (
    <div className="rpt-backdrop" role="dialog" aria-modal="true" aria-label="Appearance" onKeyDown={closeOnEscape}>
      <div className="rpt-dialog appearance-dialog">
        <header className="rpt-head">
          <h2>Appearance</h2>
          <button type="button" className="btn-icon" aria-label="Close" onClick={onClose} autoFocus>
            <X size={18} />
          </button>
        </header>
        <div className="rpt-body">
          <section aria-label="Surface style">
            <h3>Surface style</h3>
            <div className="appearance-styles" role="radiogroup" aria-label="Surface style">
              {STYLES.map((style) => (
                <button
                  key={style.id}
                  type="button"
                  role="radio"
                  aria-checked={appearance.style === style.id}
                  className={'appearance-style appearance-style-' + style.id + (appearance.style === style.id ? ' active' : '')}
                  onClick={() => setAppearance({ style: style.id })}
                >
                  <span className="appearance-style-preview" aria-hidden="true">
                    <i />
                    <b />
                  </span>
                  <strong>
                    {style.name}
                    {appearance.style === style.id && <Check size={14} aria-hidden="true" />}
                  </strong>
                  <small>{style.note}</small>
                </button>
              ))}
            </div>
          </section>

          <section aria-label="Light or dark">
            <h3>Light or dark</h3>
            <div className="appearance-modes" role="radiogroup" aria-label="Light or dark">
              {MODES.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  role="radio"
                  aria-checked={appearance.mode === mode.id}
                  className={'appearance-mode' + (appearance.mode === mode.id ? ' active' : '')}
                  onClick={() => setAppearance({ mode: mode.id })}
                >
                  <mode.icon size={16} aria-hidden="true" /> {mode.label}
                </button>
              ))}
            </div>
          </section>

          <section aria-label="Color scheme">
            <h3>Color scheme</h3>
            <div className="appearance-palettes" role="radiogroup" aria-label="Color scheme">
              {PALETTES.map((palette) => (
                <button
                  key={palette.id}
                  type="button"
                  role="radio"
                  aria-checked={appearance.palette === palette.id}
                  className={'appearance-palette' + (appearance.palette === palette.id ? ' active' : '')}
                  onClick={() => setAppearance({ palette: palette.id })}
                  title={palette.note}
                >
                  <span className="appearance-swatch" aria-hidden="true">
                    <span style={{ background: palette.swatch[0] }}>
                      <i style={{ background: palette.swatch[1] }} />
                    </span>
                    <span style={{ background: palette.swatch[2] }}>
                      <i style={{ background: palette.swatch[3] }} />
                    </span>
                  </span>
                  <span className="appearance-palette-text">
                    <strong>
                      {palette.name}
                      {appearance.palette === palette.id && <Check size={14} aria-hidden="true" />}
                    </strong>
                    <small>{palette.note}</small>
                  </span>
                </button>
              ))}
            </div>
          </section>

          <section aria-label="Accessibility">
            <h3>
              <Accessibility size={16} aria-hidden="true" /> Accessibility
            </h3>
            <label className="appearance-a11y-main">
              <input type="checkbox" checked={appearance.a11y.on} onChange={(e) => setAccessibilityMode(e.target.checked)} />
              <span>
                <strong>Accessibility mode</strong>
                <small>Turns on everything below; each can then be changed on its own.</small>
              </span>
            </label>
            <ul className="appearance-a11y-list">
              {A11Y_OPTIONS.map((option) => (
                <li key={option.key}>
                  <label>
                    <input
                      type="checkbox"
                      checked={Boolean(appearance.a11y[option.key])}
                      onChange={(e) => setAppearance({ a11y: { [option.key]: e.target.checked } })}
                    />
                    <span>
                      {option.label}
                      <small>{option.note}</small>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
          <p className="appearance-foot">Kept in this browser for every tab of the app. The layout and 3D views keep their own metal and layer colors.</p>
        </div>
      </div>
    </div>
  )
}
