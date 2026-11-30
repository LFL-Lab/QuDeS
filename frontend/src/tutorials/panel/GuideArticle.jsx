import { useEffect, useRef, useState } from 'react'
import { Lightbulb, TriangleAlert } from 'lucide-react'
import Inline from '../format.jsx'
import './panel.css'

// Media (screenshots and short clips) is produced by scripts/capture-tutorials.mjs into
// public/tutorials/media/<tutorial>/<step>.webp or .webm. A manifest lists what exists, so the page never asks for a
// file that is not there.
const MEDIA_BASE = `${import.meta.env.BASE_URL}tutorials/media/`
let manifestPromise = null

/**
 * Loads the manifest of the recorded tutorial media, once per page load.
 *
 * @returns {Promise<Object<string, {image?: boolean, clip?: boolean}>>} The media that exists, by
 *   "<tutorial id>/<step id>" (or "<tutorial id>/demo"). An empty object when there is no manifest.
 */
export function loadMediaManifest() {
  if (!manifestPromise) {
    manifestPromise = fetch(MEDIA_BASE + 'manifest.json')
      .then((response) => (response.ok ? response.json() : {}))
      .catch(() => ({}))
  }
  return manifestPromise
}

function useManifest() {
  const [manifest, setManifest] = useState({})
  useEffect(() => {
    let alive = true
    loadMediaManifest().then((loaded) => alive && setManifest(loaded))
    return () => {
      alive = false
    }
  }, [])
  return manifest
}

// A short looping clip that plays only while it is on screen.
function Clip({ src, poster, label }) {
  const ref = useRef(null)
  useEffect(() => {
    const video = ref.current
    if (!video || typeof IntersectionObserver === 'undefined') return undefined
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) video.play?.().catch(() => {})
      else video.pause?.()
    })
    observer.observe(video)
    return () => observer.disconnect()
  }, [])
  return <video ref={ref} className="tut-clip" src={src} poster={poster} muted loop playsInline controls preload="metadata" aria-label={label} />
}

function StepMedia({ tutorialId, step, media }) {
  const key = `${tutorialId}/${step.id}`
  const have = media[key]
  if (!have) return null
  const image = have.image ? `${MEDIA_BASE}${key}.webp` : null
  return (
    <figure className="tut-media">
      {have.clip ? (
        <Clip src={`${MEDIA_BASE}${key}.webm`} poster={image || undefined} label={`Video: ${step.title}`} />
      ) : (
        <img src={image} alt={`Screenshot: ${step.title}`} loading="lazy" />
      )}
    </figure>
  )
}

/**
 * The "web page" way to learn a task: the whole tutorial as a readable guide, with the screenshots and short clips
 * recorded from the real app.
 *
 * @param {object} props
 * @param {object} props.tutorial The tutorial to show.
 * @param {object} props.registry The catalog from buildRegistry(), to look up related tutorials.
 * @param {function(string): void} props.onOpenTutorial Opens another tutorial, called with its id.
 */
export default function GuideArticle({ tutorial, registry, onOpenTutorial }) {
  const media = useManifest()
  const prereqs = (tutorial.prerequisites || []).map((id) => registry.byId.get(id)).filter(Boolean)
  const related = (tutorial.related || []).map((id) => registry.byId.get(id)).filter(Boolean)
  const demo = media[`${tutorial.id}/demo`]
  return (
    <article className="tut-article" data-testid="guide-article">
      {tutorial.overview && (
        <p className="tut-text tut-overview">
          <Inline text={tutorial.overview} onOpenTutorial={onOpenTutorial} />
        </p>
      )}
      {demo?.clip && (
        <figure className="tut-media tut-media--demo">
          <Clip src={`${MEDIA_BASE}${tutorial.id}/demo.webm`} label={`Video: ${tutorial.title}`} />
          <figcaption>The whole task in one clip.</figcaption>
        </figure>
      )}
      {(prereqs.length > 0 || tutorial.requires?.length > 0) && (
        <section className="tut-before">
          <h4>Before you start</h4>
          <ul>
            {(tutorial.requires || []).map((requirement, index) => (
              <li key={index}>
                <Inline text={requirement.message} onOpenTutorial={onOpenTutorial} />
              </li>
            ))}
            {prereqs.map((prerequisite) => (
              <li key={prerequisite.id}>
                Helpful first:{' '}
                <button type="button" className="tut-link" onClick={() => onOpenTutorial(prerequisite.id)}>
                  {prerequisite.title}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <ol className="tut-steps">
        {tutorial.steps.map((step, index) => (
          <li key={step.id} className="tut-step" id={`step-${step.id}`}>
            <h4>
              <span className="tut-step-n">{index + 1}</span> {step.title}
            </h4>
            <p className="tut-text">
              <Inline text={step.text} onOpenTutorial={onOpenTutorial} />
            </p>
            {step.detail && (
              <p className="tut-text tut-detail">
                <Inline text={step.detail} onOpenTutorial={onOpenTutorial} />
              </p>
            )}
            {step.code && (
              <pre className="tut-code" data-testid="step-code">
                <code>{step.code}</code>
              </pre>
            )}
            <StepMedia tutorialId={tutorial.id} step={step} media={media} />
            {step.tip && (
              <p className="tut-callout">
                <Lightbulb size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>
                  <Inline text={step.tip} onOpenTutorial={onOpenTutorial} />
                </span>
              </p>
            )}
          </li>
        ))}
      </ol>
      {tutorial.tips?.length > 0 && (
        <section>
          <h4>Good to know</h4>
          <ul className="tut-list">
            {tutorial.tips.map((tip, index) => (
              <li key={index}>
                <Inline text={tip} onOpenTutorial={onOpenTutorial} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {tutorial.troubleshooting?.length > 0 && (
        <section>
          <h4>If something goes wrong</h4>
          <dl className="tut-trouble">
            {tutorial.troubleshooting.map((entry, index) => (
              <div key={index}>
                <dt>
                  <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" /> {entry.problem}
                </dt>
                <dd>
                  <Inline text={entry.fix} onOpenTutorial={onOpenTutorial} />
                </dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {related.length > 0 && (
        <section>
          <h4>Related tutorials</h4>
          <ul className="tut-list">
            {related.map((relatedTutorial) => (
              <li key={relatedTutorial.id}>
                <button type="button" className="tut-link" onClick={() => onOpenTutorial(relatedTutorial.id)}>
                  {relatedTutorial.title}
                </button>{' '}
                <span className="muted">- {relatedTutorial.summary}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  )
}
