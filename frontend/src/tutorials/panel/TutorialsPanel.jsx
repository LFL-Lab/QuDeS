import { Maximize2, Minimize2, X } from 'lucide-react'
import { useTutorials } from '../TutorialsContext.jsx'
import TutorialBrowser from './TutorialBrowser.jsx'
import TutorialPackBanner from './TutorialPackBanner.jsx'
import './panel.css'

/**
 * The right-hand "Tutorials" drawer, opened from the sidebar. It sits beside the page, which shrinks, so the app
 * stays usable while a tutorial is read.
 */
export default function TutorialsPanel() {
  const { panelOpen, closePanel, wide, setWide, view, showList, showTutorial } = useTutorials()
  if (!panelOpen) return null
  return (
    <aside className={'tutorials-panel' + (wide ? ' wide' : '')} id="tutorials-panel" aria-label="Tutorials" data-testid="tutorials-panel">
      <header className="tutorials-head">
        <h2>Tutorials</h2>
        <button type="button" className="tut-icon-btn tut-expand" onClick={() => setWide(!wide)} aria-label={wide ? 'Narrow the panel' : 'Widen the panel'} title={wide ? 'Narrow the panel' : 'Widen the panel'}>
          {wide ? <Minimize2 size={16} strokeWidth={1.75} /> : <Maximize2 size={16} strokeWidth={1.75} />}
        </button>
        <button type="button" className="tut-icon-btn" onClick={closePanel} aria-label="Close tutorials">
          <X size={17} strokeWidth={1.75} />
        </button>
      </header>
      <div className="tutorials-body">
        <TutorialPackBanner />
        <TutorialBrowser selectedId={view === 'list' ? null : view.id} onSelect={showTutorial} onBack={showList} />
      </div>
    </aside>
  )
}
