import { useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ArrowLeft, CheckCircle2, ChevronDown, ChevronRight, Circle, Clock, ExternalLink, Minimize2, Play, Search, Sparkles, X } from 'lucide-react'
import { onRoute } from '../engine/route.js'
import { LEVELS, sectionOf } from '../registry.js'
import { useTutorialSearch } from '../search/useSearch.js'
import { useTutorials } from '../TutorialsContext.jsx'
import GuideArticle from './GuideArticle.jsx'
import './panel.css'

const LEVEL_LABEL = { beginner: 'Beginner', intermediate: 'Intermediate', advanced: 'Advanced' }
// Phrasings shown when a search finds nothing, to show what kind of description works.
const EXAMPLES = ['my job has been pending forever', 'the mesh is too coarse near the junction', 'how do I simulate only half the chip', 'make the screen darker']

function LevelBadge({ level }) {
  return <span className={`tut-badge tut-badge--${level}`}>{LEVEL_LABEL[level]}</span>
}

function Minutes({ minutes }) {
  return (
    <span className="tut-meta">
      <Clock size={12} strokeWidth={1.75} aria-hidden="true" /> {minutes} min
    </span>
  )
}

// One tutorial in a list. `reason` is the passage that matched the search, shown instead of the summary.
function TutorialRow({ tutorial, done, onSelect, reason }) {
  return (
    <button type="button" className="tut-row" onClick={() => onSelect(tutorial.id)} data-testid={`tutorial-${tutorial.id}`}>
      <span className="tut-row-check" aria-label={done ? 'Completed' : 'Not completed'}>
        {done ? <CheckCircle2 size={17} strokeWidth={1.75} className="tut-done" /> : <Circle size={17} strokeWidth={1.5} />}
      </span>
      <span className="tut-row-main">
        <span className="tut-row-title">{tutorial.title}</span>
        {reason ? (
          <span className="tut-row-reason">
            <em>{reason.label}</em> {reason.kind === 'step' ? '' : '“'}
            {reason.text}
            {reason.kind === 'step' ? '' : '”'}
          </span>
        ) : (
          <span className="tut-row-sum">{tutorial.summary}</span>
        )}
        <span className="tut-row-meta">
          <LevelBadge level={tutorial.level} />
          <Minutes minutes={tutorial.minutes} />
          {reason && <span className="tut-meta">{tutorial.sectionTitle}</span>}
        </span>
      </span>
    </button>
  )
}

// One tutorial in full: its actions and the written guide.
function Detail({ tutorial, onBack, onSelect }) {
  const { registry, completed, startTour, toggleCompleted, closePanel, showTutorial } = useTutorials()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const onPage = pathname.startsWith('/tutorials')
  const done = completed.has(tutorial.id)
  // From the full page back to the side panel: show this tutorial there, on the page the user came from.
  const backToPanel = () => {
    showTutorial(tutorial.id)
    if (window.history.state?.idx > 0) navigate(-1)
    else navigate('/')
  }
  const section = sectionOf(registry, tutorial)
  return (
    <div className="tut-detail-view" data-testid="tutorial-detail">
      <button type="button" className="tut-back" onClick={onBack}>
        <ArrowLeft size={15} strokeWidth={1.75} /> All tutorials
      </button>
      <h3 className="tut-detail-title">{tutorial.title}</h3>
      <div className="tut-row-meta">
        <LevelBadge level={tutorial.level} />
        <Minutes minutes={tutorial.minutes} />
        <span className="tut-meta">{section?.title}</span>
      </div>
      <p className="tut-sum">{tutorial.summary}</p>
      <div className="tut-actions">
        <button type="button" className="tut-btn tut-btn--primary" onClick={() => startTour(tutorial.id)} disabled={!!tutorial.noGuide}>
          <Play size={15} strokeWidth={2} /> Guide me
        </button>
        <button type="button" className="tut-btn" onClick={() => toggleCompleted(tutorial.id)} aria-pressed={done}>
          {done ? <CheckCircle2 size={15} strokeWidth={1.75} className="tut-done" /> : <Circle size={15} strokeWidth={1.5} />}
          {done ? 'Completed' : 'Mark as done'}
        </button>
        {onPage ? (
          <button type="button" className="tut-btn" onClick={backToPanel}>
            <Minimize2 size={15} strokeWidth={1.75} /> Back to side panel
          </button>
        ) : (
          <Link className="tut-btn" to={`/tutorials/${tutorial.id}`} onClick={closePanel}>
            <ExternalLink size={15} strokeWidth={1.75} /> Full page
          </Link>
        )}
      </div>
      <p className="tut-hint-line">
        <strong>Guide me</strong> walks you through it on the real screen, step by step. Below is the same task as a written guide.
      </p>
      <GuideArticle tutorial={tutorial} registry={registry} onOpenTutorial={onSelect} />
    </div>
  )
}

/**
 * The tutorials browser: a search box, a level filter, the sections and the search results, and the detail view of
 * one tutorial. The right-hand panel and the full-page /tutorials route both use it. The props decide where "which
 * tutorial" is kept, in the panel's state or in the URL.
 *
 * @param {object} props
 * @param {?string} props.selectedId The id of the tutorial shown in full, or null for the list.
 * @param {function(string): void} props.onSelect Opens a tutorial, called with its id.
 * @param {function(): void} props.onBack Returns from a tutorial to the list.
 */
export default function TutorialBrowser({ selectedId, onSelect, onBack }) {
  const { registry, loadRegistry } = useTutorials()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!registry) loadRegistry().catch(() => setFailed(true))
  }, [registry, loadRegistry])
  if (!registry) {
    return <p className="muted">{failed ? 'The tutorials could not be loaded. Reload the page to try again.' : 'Loading the tutorials…'}</p>
  }
  return <Browser registry={registry} selectedId={selectedId} onSelect={onSelect} onBack={onBack} />
}

// The browser once the catalog has loaded.
function Browser({ registry, selectedId, onSelect, onBack }) {
  const { completed } = useTutorials()
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState(null)
  const [open, setOpen] = useState(() => new Set([registry.sections[0]?.id]))
  const { run, smart, loading } = useTutorialSearch(registry)
  const { pathname } = useLocation()
  const searching = query.trim().length > 0

  const results = useMemo(() => (searching ? run(query, { level }) : []), [searching, run, query, level])

  const selected = selectedId ? registry.byId.get(selectedId) : null
  if (selected) return <Detail tutorial={selected} onBack={onBack} onSelect={onSelect} />

  // A few not-yet-done tutorials that start on the page the user is looking at, easiest first.
  const here = registry.tutorials
    .filter((tutorial) => {
      const route = tutorial.steps[0]?.route
      const startsHere = route && pathname !== '/' && onRoute(pathname, route)
      return startsHere && !completed.has(tutorial.id) && (!level || tutorial.level === level)
    })
    .sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level))
    .slice(0, 4)
  const total = registry.tutorials.length
  const doneCount = registry.tutorials.filter((tutorial) => completed.has(tutorial.id)).length
  const toggle = (id) =>
    setOpen((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <div className="tut-browser">
      <div className="tut-search">
        <Search size={16} strokeWidth={1.75} aria-hidden="true" />
        <input
          type="text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Describe what you want to do, or what went wrong…"
          aria-label="Search tutorials"
        />
        {query && (
          <button type="button" className="tut-clear" onClick={() => setQuery('')} aria-label="Clear search">
            <X size={14} strokeWidth={2} />
          </button>
        )}
      </div>
      <div className="tut-filters">
        <div className="tut-chips" role="group" aria-label="Filter by level">
          <button type="button" className={'tut-chip' + (level === null ? ' on' : '')} aria-pressed={level === null} onClick={() => setLevel(null)}>
            All
          </button>
          {LEVELS.map((levelId) => (
            <button
              key={levelId}
              type="button"
              className={'tut-chip' + (level === levelId ? ' on' : '')}
              aria-pressed={level === levelId}
              onClick={() => setLevel(level === levelId ? null : levelId)}
            >
              {LEVEL_LABEL[levelId]}
            </button>
          ))}
        </div>
        <span className="tut-smart" title={smart ? 'Search understands what you mean, not just the words you type' : loading ? 'Loading the language model…' : 'Keyword and topic matching (language model not available)'}>
          <Sparkles size={12} strokeWidth={1.75} aria-hidden="true" /> {smart ? 'Smart search' : loading ? 'Loading…' : 'Basic search'}
        </span>
      </div>

      {searching ? (
        <div className="tut-results" role="region" aria-label="Search results" aria-live="polite">
          {results.length === 0 ? (
            <div className="tut-empty">
              <p>
                Nothing matches <strong>“{query.trim()}”</strong>
                {level ? ` at ${LEVEL_LABEL[level].toLowerCase()} level` : ''}.
              </p>
              <p>Describe the goal or the problem in your own words. For example:</p>
              <ul>
                {EXAMPLES.map((example) => (
                  <li key={example}>
                    <button type="button" className="tut-link" onClick={() => setQuery(example)}>
                      {example}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <>
              <p className="tut-count">
                {results.length} suggested {results.length === 1 ? 'tutorial' : 'tutorials'}
              </p>
              {results.map((result) => (
                <TutorialRow
                  key={result.tutorial.id}
                  tutorial={result.tutorial}
                  done={completed.has(result.tutorial.id)}
                  onSelect={onSelect}
                  reason={result.reason}
                />
              ))}
            </>
          )}
        </div>
      ) : (
        <div className="tut-sections">
          <p className="tut-count">
            {doneCount} of {total} completed
          </p>
          {here.length > 0 && (
            <section className="tut-here" aria-label="Suggested for this page">
              <h3>For this page</h3>
              {here.map((tutorial) => (
                <TutorialRow key={tutorial.id} tutorial={tutorial} done={false} onSelect={onSelect} />
              ))}
            </section>
          )}
          {registry.sections.map((section) => {
            const list = section.tutorials
              .map((entry) => registry.byId.get(entry.id))
              .filter((tutorial) => !level || tutorial.level === level)
            if (list.length === 0) return null
            const isOpen = open.has(section.id) || !!level
            const completedCount = list.filter((tutorial) => completed.has(tutorial.id)).length
            return (
              <section key={section.id} className="tut-section" data-testid={`section-${section.id}`}>
                <button type="button" className="tut-section-head" onClick={() => toggle(section.id)} aria-expanded={isOpen}>
                  {isOpen ? <ChevronDown size={16} strokeWidth={1.75} /> : <ChevronRight size={16} strokeWidth={1.75} />}
                  <span className="tut-section-title">{section.title}</span>
                  <span className="tut-section-count">
                    {completedCount}/{list.length}
                  </span>
                </button>
                {isOpen && section.summary && <p className="tut-section-sum">{section.summary}</p>}
                {isOpen &&
                  list.map((tutorial) => (
                    <TutorialRow key={tutorial.id} tutorial={tutorial} done={completed.has(tutorial.id)} onSelect={onSelect} />
                  ))}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
