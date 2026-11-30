import { useEffect, useRef } from 'react'
import { MousePointer2, Ruler, Scissors, Square, SquareDashed, X, ZoomIn } from 'lucide-react'
import {
  EdgePortIcon,
  FineMeshIcon,
  JunctionIcon,
  LumpedPortIcon,
  OpenEndIcon,
  PortIcon,
  PortObjectIcon,
  WavePortIcon,
} from './ToolIcons.jsx'
import { TOOL_HELP } from './toolHelp.js'
import './ToolHelp.css'

// Icon component for each `icon` key in TOOL_HELP.
const ICONS = {
  object: MousePointer2,
  metal: Square,
  gap: SquareDashed,
  portobj: PortObjectIcon,
  finemesh: FineMeshIcon,
  measure: Ruler,
  cut: Scissors,
  junction: JunctionIcon,
  open: OpenEndIcon,
  port: PortIcon,
  'lumped-line': LumpedPortIcon,
  'lumped-edge': EdgePortIcon,
  wave: WavePortIcon,
  zoom: ZoomIn,
}

// Port variants, indented under the Port tool in the list.
const PORT_VARIANT_IDS = ['lumped-line', 'lumped-edge', 'wave']

/**
 * The "?" popover under the viewer toolbar.
 *
 * It lists every tool with its icon, name, shortcut key and a plain-language explanation. The viewer's own keyboard
 * handler closes it on Escape. A pointer-down outside it also closes it, except on the "?" button, which toggles it.
 *
 * @param {object} props
 * @param {() => void} props.onClose Closes the popover.
 * @param {{current: HTMLElement|null}} [props.anchorRef] The "?" button, whose clicks are left to the button itself.
 * @returns {JSX.Element} The popover.
 */
export default function ToolHelp({ onClose, anchorRef }) {
  const ref = useRef(null)

  useEffect(() => {
    ref.current?.focus()
  }, [])

  useEffect(() => {
    const onDown = (e) => {
      if (ref.current?.contains(e.target)) return
      if (anchorRef?.current?.contains(e.target)) return
      // Clicks on the tutorial tour's card (Next, Back) must not dismiss the popover the tour is explaining.
      if (e.target.closest?.('.tour-layer')) return
      onClose()
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [onClose, anchorRef])

  return (
    <div className="tool-help" role="dialog" aria-label="Tool help" aria-modal="false" tabIndex={-1} ref={ref}>
      <div className="tool-help-head">
        <strong>Tools</strong>
        <span className="tool-help-sub">Hover a toolbar button for its name; this explains what each one does.</span>
        <button type="button" className="tool-help-close" onClick={onClose} aria-label="Close tool help">
          <X size={16} strokeWidth={1.75} />
        </button>
      </div>
      <div className="tool-help-body">
        {TOOL_HELP.map((t) => {
          const Icon = ICONS[t.icon] || ZoomIn
          const isPortVariant = PORT_VARIANT_IDS.includes(t.id)
          return (
            <section
              key={t.id}
              className={'tool-help-item' + (isPortVariant ? ' sub' : '')}
              data-testid={`tool-help-${t.id}`}
            >
              <span className="tool-help-icon">
                <Icon size={22} strokeWidth={1.75} />
              </span>
              <div className="tool-help-text">
                <h4>
                  {t.name}
                  {t.keys && <kbd>{t.keys}</kbd>}
                </h4>
                <p>{t.text}</p>
              </div>
            </section>
          )
        })}
      </div>
    </div>
  )
}
