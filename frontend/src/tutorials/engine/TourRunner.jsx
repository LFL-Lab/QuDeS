import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Check, PartyPopper, SkipForward, X } from 'lucide-react'
import Inline from '../format.jsx'
import { useTutorials } from '../TutorialsContext.jsx'
import { acceptsNext, createTracker, doneOf } from './done.js'
import { placeCard } from './placement.js'
import { onRoute } from './route.js'
import { resetOtherColumns, scrollTargetIntoView } from './scrollContext.js'
import { resolveTarget } from './target.js'
import { followUps } from '../registry.js'
import './tour.css'

const POLL_MS = 120 // how often a step looks at the page, in milliseconds
const SETTLE_TICKS = 12 // how many polls (about 1.5 s) keep bringing the target into view
const HINT_AFTER_MS = 20000 // a step shows its hint after this long without progress, in milliseconds
const SHEET_BELOW_PX = 700 // in narrower windows the card is a bottom sheet instead of sitting beside the target
const RING_PADDING_PX = 3 // how far the highlight ring extends beyond the target
const REQUIREMENTS_POLL_MS = 150
const REQUIREMENTS_TIMEOUT_MS = 1500 // how long to wait for a tutorial's requirements before reporting them unmet

function sameRect(a, b) {
  if (!a || !b) return a === b
  return ['left', 'top', 'width', 'height'].every((side) => Math.round(a[side]) === Math.round(b[side]))
}

// The coach card, positioned beside the target, or centered when there is none.
function Card({ rect, pref, className = '', children, label }) {
  const ref = useRef(null)
  const [pos, setPos] = useState({ left: -9999, top: -9999, side: 'center' })
  const sheet = window.innerWidth < SHEET_BELOW_PX

  useLayoutEffect(() => {
    const element = ref.current
    if (!element || sheet) return
    const cardSize = { width: element.offsetWidth, height: element.offsetHeight }
    const viewSize = { width: window.innerWidth, height: window.innerHeight }
    const next = placeCard(rect, cardSize, viewSize, pref)
    setPos((current) => (Math.round(current.left) === Math.round(next.left) && Math.round(current.top) === Math.round(next.top) ? current : next))
  })

  return (
    <div
      ref={ref}
      className={`tour-card ${sheet ? 'tour-card--sheet' : ''} ${className}`}
      style={sheet ? undefined : { left: pos.left, top: pos.top }}
      role="dialog"
      aria-label={label}
      data-side={pos.side}
    >
      {children}
    </div>
  )
}

// The card's top line: the tutorial's name and the X that leaves the tour.
function CardHead({ title, onExit }) {
  return (
    <div className="tour-head">
      <span className="tour-kicker">{title}</span>
      <button type="button" className="tour-x" onClick={onExit} aria-label="Exit tutorial">
        <X size={15} strokeWidth={2} />
      </button>
    </div>
  )
}

// One step of a running tour: the highlight ring around the target, and the card that explains the step. It watches
// the page for the step's completion condition and moves on by itself. TourRunner mounts it again for every step.
function StepView({ tutorial, index }) {
  const { goToStep, exitTour, finishTour, showTutorial } = useTutorials()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const step = tutorial.steps[index]
  const total = tutorial.steps.length
  const done = doneOf(step)
  const [rect, setRect] = useState(null)
  const [flash, setFlash] = useState(false)
  const [stuck, setStuck] = useState(false)
  const nextPressed = useRef(false)
  const advanceRef = useRef(null)
  useEffect(() => {
    advanceRef.current = () => {
      if (index + 1 < total) goToStep(index + 1)
      else finishTour(tutorial.id)
    }
  })

  // Take the user to the page this step happens on, once when the step starts.
  useEffect(() => {
    if (step.route && !onRoute(window.location.pathname, step.route)) navigate(step.route)
  }, [])

  // Watch for the user doing the step.
  useEffect(() => {
    const tracker = createTracker(done, { target: step.target })
    const onEvent = (event) => tracker.onEvent(event)
    document.addEventListener('click', onEvent, true)
    document.addEventListener('keydown', onEvent, true)
    let finished = false
    let timer = null
    // The target is brought into view as the step starts and again while the page settles (a row that grows when a
    // message wraps, a table that fills in), so it is not left at the edge of its scroll area.
    let settleTicks = SETTLE_TICKS
    const tick = () => {
      const targetElement = resolveTarget(step.target)
      if (targetElement && settleTicks > 0) {
        settleTicks -= 1
        scrollTargetIntoView(targetElement)
        resetOtherColumns(targetElement)
      }
      const targetRect = targetElement ? targetElement.getBoundingClientRect() : null
      setRect((previous) => (sameRect(previous, targetRect) ? previous : targetRect))
      if (!finished && tracker.isDone({ nextPressed: nextPressed.current })) {
        finished = true
        // Go straight on to the next step. Only a step that names a `settle` time, because it needs the page to
        // finish loading something first, shows the green tick and waits.
        if (step.settle > 0) {
          setFlash(true)
          timer = setTimeout(() => advanceRef.current(), step.settle)
        } else advanceRef.current()
      }
    }
    tick()
    const poll = setInterval(tick, POLL_MS)
    const hint = setTimeout(() => setStuck(true), HINT_AFTER_MS)
    window.addEventListener('resize', tick)
    window.addEventListener('scroll', tick, true)
    return () => {
      clearInterval(poll)
      clearTimeout(timer)
      clearTimeout(hint)
      document.removeEventListener('click', onEvent, true)
      document.removeEventListener('keydown', onEvent, true)
      window.removeEventListener('resize', tick)
      window.removeEventListener('scroll', tick, true)
    }
    // The step object is stable per tutorial and index, and the runner mounts this view again for every step.
  }, [])

  const canNext = acceptsNext(done)
  const leave = useCallback(() => {
    exitTour()
    showTutorial(tutorial.id)
  }, [exitTour, showTutorial, tutorial.id])

  return createPortal(
    <div className="tour-layer" data-testid="tour-layer" data-step={step.id}>
      {rect && (
        <div
          className={'tour-ring' + (flash ? ' tour-ring--done' : '')}
          data-testid="tour-ring"
          style={{
            left: rect.left - RING_PADDING_PX,
            top: rect.top - RING_PADDING_PX,
            width: rect.width + RING_PADDING_PX * 2,
            height: rect.height + RING_PADDING_PX * 2,
          }}
        />
      )}
      <Card rect={rect} pref={step.placement} label={`Tutorial: ${tutorial.title}`}>
        <CardHead title={tutorial.title} onExit={leave} />
        <div className="tour-progress" role="progressbar" aria-valuemin={1} aria-valuemax={total} aria-valuenow={index + 1} aria-label="Tutorial progress">
          <span style={{ width: `${((index + (flash ? 1 : 0.5)) / total) * 100}%` }} />
        </div>
        <h3 className="tour-title">
          {flash && <Check size={16} strokeWidth={2.5} className="tour-tick" aria-hidden="true" />}
          {step.title}
        </h3>
        <p className="tour-text">
          <Inline text={step.text} />
        </p>
        {!rect && step.target && (
          <p className="tour-missing" data-testid="tour-missing">
            {step.route && !onRoute(pathname, step.route) ? (
              <>
                This step is on another page.{' '}
                <button type="button" className="tut-link" onClick={() => navigate(step.route)}>
                  Go there
                </button>
              </>
            ) : (
              'Looking for it on the screen… if it is not there, finish the previous step first.'
            )}
          </p>
        )}
        {stuck && !flash && step.hint && <p className="tour-hint">{step.hint}</p>}
        <div className="tour-foot">
          <span className="tour-count">
            Step {index + 1} of {total}
          </span>
          <span className="tour-buttons">
            <button type="button" className="tour-btn" onClick={() => goToStep(index - 1)} disabled={index === 0} aria-label="Previous step">
              <ArrowLeft size={14} strokeWidth={2} /> Back
            </button>
            {canNext ? (
              <button
                type="button"
                className="tour-btn tour-btn--primary"
                onClick={() => {
                  nextPressed.current = true
                }}
              >
                {index + 1 < total ? 'Next' : 'Finish'} <ArrowRight size={14} strokeWidth={2} />
              </button>
            ) : (
              <button type="button" className="tour-btn" onClick={() => advanceRef.current()}>
                Skip <SkipForward size={14} strokeWidth={2} />
              </button>
            )}
          </span>
        </div>
      </Card>
    </div>,
    document.body,
  )
}

// The card shown before a tutorial whose requirements are not met, with a way to meet them or to go on anyway.
function Requirements({ tutorial, unmet, onContinue }) {
  const { exitTour, showTutorial } = useTutorials()
  // The first unmet requirement that names a tutorial showing how to meet it.
  const howTo = unmet.find((requirement) => requirement.tutorial)
  return createPortal(
    <div className="tour-layer">
      <Card rect={null} label="Before you start" className="tour-card--wide">
        <CardHead title={tutorial.title} onExit={exitTour} />
        <h3 className="tour-title">Before you start</h3>
        {unmet.map((requirement, index) => (
          <p key={index} className="tour-text">
            <Inline text={requirement.message} />
          </p>
        ))}
        <div className="tour-foot">
          <span />
          <span className="tour-buttons">
            {howTo && (
              <button
                type="button"
                className="tour-btn tour-btn--primary"
                onClick={() => {
                  exitTour()
                  showTutorial(howTo.tutorial)
                }}
              >
                Show me how
              </button>
            )}
            <button type="button" className="tour-btn" onClick={onContinue}>
              Continue anyway
            </button>
          </span>
        </div>
      </Card>
    </div>,
    document.body,
  )
}

// The card shown when a tutorial is finished, offering the next one that is not completed yet.
function FinishCard({ tutorial }) {
  const { registry, completed, exitTour, showTutorial, startTour } = useTutorials()
  const next =
    followUps(registry, tutorial.id).find((candidate) => !completed.has(candidate.id)) ||
    (tutorial.related || []).map((id) => registry.byId.get(id)).find((candidate) => candidate && !completed.has(candidate.id))
  return createPortal(
    <div className="tour-layer">
      <Card rect={null} label="Tutorial complete" className="tour-card--wide">
        <h3 className="tour-title tour-title--done">
          <PartyPopper size={18} strokeWidth={1.75} aria-hidden="true" /> Tutorial complete
        </h3>
        <p className="tour-text">
          You finished <strong>{tutorial.title}</strong>.
        </p>
        {next && (
          <p className="tour-text">
            Next up: <strong>{next.title}</strong> - {next.summary}
          </p>
        )}
        <div className="tour-foot">
          <span />
          <span className="tour-buttons">
            <button
              type="button"
              className="tour-btn"
              onClick={() => {
                exitTour()
                showTutorial(tutorial.id)
              }}
            >
              Back to tutorials
            </button>
            {next && (
              <button type="button" className="tour-btn tour-btn--primary" onClick={() => startTour(next.id)}>
                Start next <ArrowRight size={14} strokeWidth={2} />
              </button>
            )}
            <button type="button" className="tour-btn" onClick={exitTour}>
              Close
            </button>
          </span>
        </div>
      </Card>
    </div>,
    document.body,
  )
}

/**
 * Runs the guided tour. It is mounted once, above the routes, and renders nothing unless a tour is running.
 *
 * It starts a tutorial from a ?tutorial=<id> deep link on any page, checks the tutorial's requirements once at the
 * start, then shows one step at a time and the completion card at the end.
 */
export default function TourRunner() {
  const { registry, loadRegistry, tour, startTour } = useTutorials()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const [checked, setChecked] = useState(null) // id of the tutorial whose requirements were handled
  const [unmet, setUnmet] = useState(null)
  const tutorial = tour && registry ? registry.byId.get(tour.id) : null

  // Deep link: any page URL with ?tutorial=<id> starts that guided tutorial.
  const wanted = params.get('tutorial')
  useEffect(() => {
    if (!wanted) return
    if (!registry) {
      loadRegistry().catch(() => {}) // the effect runs again with the catalog
      return
    }
    if (registry.byId.has(wanted)) startTour(wanted)
    const next = new URLSearchParams(params)
    next.delete('tutorial')
    setParams(next, { replace: true })
  }, [wanted, registry, loadRegistry, startTour, params, setParams])

  useEffect(() => {
    if (!tour) {
      setChecked(null)
      setUnmet(null)
    }
  }, [tour])

  // Requirements are checked once at the start of a tutorial, after its first page has loaded.
  useEffect(() => {
    if (!tutorial || tour.finished || tour.index !== 0 || checked === tutorial.id) return undefined
    const requirements = tutorial.requires || []
    const first = tutorial.steps[0]
    const route = first.route || requirements.find((requirement) => requirement.route)?.route
    if (route && !onRoute(window.location.pathname, route)) navigate(route)
    if (!requirements.length) {
      setChecked(tutorial.id)
      return undefined
    }
    const started = Date.now()
    const timer = setInterval(() => {
      const missing = requirements.filter((requirement) => !createTracker(requirement.check, {}).isDone())
      if (!missing.length || Date.now() - started > REQUIREMENTS_TIMEOUT_MS) {
        clearInterval(timer)
        if (missing.length) setUnmet(missing)
        else setChecked(tutorial.id)
      }
    }, REQUIREMENTS_POLL_MS)
    return () => clearInterval(timer)
  }, [tutorial, tour, checked, navigate])

  if (!tutorial) return null
  if (tour.finished) return <FinishCard tutorial={tutorial} />
  if (unmet && tour.index === 0) {
    return (
      <Requirements
        tutorial={tutorial}
        unmet={unmet}
        onContinue={() => {
          setUnmet(null)
          setChecked(tutorial.id)
        }}
      />
    )
  }
  if (tour.index === 0 && checked !== tutorial.id) return null
  return <StepView key={`${tutorial.id}:${tour.index}`} tutorial={tutorial} index={tour.index} />
}
