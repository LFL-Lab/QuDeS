import { useEffect, useRef, useState } from 'react'
import { Shapes } from 'lucide-react'
import { api } from '../api/client.js'
import './ComponentThumb.css'

// Margin around the component, in picture units (the component's longer side is 100).
const PAD = 4
// At most this many thumbnails are requested from the backend at a time.
const AT_ONCE = 2
// `${tool}/${name}/${key}` -> the picture, or a promise of it.
const known = new Map()
// Requests waiting for a free slot, each a function that starts one and returns its promise.
const waiting = []
let running = 0

/** Starts waiting requests while fewer than AT_ONCE are running. */
function pump() {
  while (running < AT_ONCE && waiting.length) {
    const job = waiting.shift()
    running += 1
    job().finally(() => {
      running -= 1
      pump()
    })
  }
}

/**
 * The picture of a library component, requested once and kept for the rest of the visit.
 *
 * A failed request is not kept, so a later visit asks again.
 *
 * @param {string} tool the builder tool of the component.
 * @param {string} name the component's name.
 * @param {string} [key] the key the library gave; it changes when the component's file changes.
 * @returns {Promise<object>} the picture ({ ok, view, metal, gap }), or { ok: false, error, transient } on a failed
 *   request.
 */
export function loadThumbnail(tool, name, key) {
  const id = `${tool}/${name}/${key ?? ''}`
  if (!known.has(id)) {
    const request = new Promise((resolve) => {
      waiting.push(() =>
        api.layout
          .thumbnail(tool, name, key)
          .then((pic) => {
            known.set(id, pic)
            resolve(pic)
          })
          .catch((e) => {
            known.delete(id)
            resolve({ ok: false, error: e.message, transient: true })
          }),
      )
      pump()
    })
    known.set(id, request)
  }
  return Promise.resolve(known.get(id))
}

/** Drops every kept thumbnail, so the next ones are requested again. */
export function forgetThumbnails() {
  known.clear()
}

/**
 * The small picture of a library component next to its name in the Design tab's palette.
 *
 * It shows the component built alone with its default options by its own tool (backend
 * services/layout/thumbnails.py), metal over its cut-outs. The picture is requested only once the entry scrolls into
 * view. A component that does not build shows a neutral placeholder.
 *
 * @param {object} props
 * @param {string} props.tool the builder tool of the component.
 * @param {string} props.name the component's name.
 * @param {string} [props.thumbKey] the key the library gave the thumbnail.
 */
export default function ComponentThumb({ tool, name, thumbKey }) {
  const ref = useRef(null)
  const [seen, setSeen] = useState(false)
  const [pic, setPic] = useState(null)

  useEffect(() => {
    const element = ref.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      setSeen(true)
      return undefined
    }
    const observer = new IntersectionObserver((items) => {
      if (items.some((item) => item.isIntersecting)) {
        setSeen(true)
        observer.disconnect()
      }
    }, { rootMargin: '120px' })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!seen) return undefined
    let live = true
    setPic(null)
    loadThumbnail(tool, name, thumbKey).then((loaded) => {
      if (live) setPic(loaded)
    })
    return () => {
      live = false
    }
  }, [seen, tool, name, thumbKey])

  let body
  if (pic?.ok) {
    const [x, y, w, h] = pic.view
    body = (
      <svg viewBox={`${x - PAD} ${y - PAD} ${w + 2 * PAD} ${h + 2 * PAD}`} preserveAspectRatio="xMidYMid meet" data-testid="component-thumb">
        {pic.gap && <path className="ct-gap" d={pic.gap} fillRule="evenodd" />}
        {pic.metal && <path className="ct-metal" d={pic.metal} fillRule="evenodd" />}
      </svg>
    )
  } else if (pic) {
    body = <Shapes size={22} data-testid="component-thumb-placeholder" />
  }
  const failed = pic && !pic.ok
  let className = 'component-thumb'
  if (pic?.ok && pic.gap) className += ' on-ground'
  if (failed) className += ' failed'
  if (!pic) className += ' loading'
  return (
    <span
      ref={ref}
      className={className}
      title={failed ? `No picture: ${pic.error}` : undefined}
      aria-hidden="true"
    >
      {body}
    </span>
  )
}
