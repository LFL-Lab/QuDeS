import { Fragment, useEffect, useState } from 'react'
import { parseInline } from './format.js'

// KaTeX turns LaTeX into plain HTML and CSS (no MathML needed), so equations look the same in every browser. It is
// loaded on first use so pages without equations never pay for it.
let katexPromise = null
function loadKatex() {
  if (!katexPromise) {
    katexPromise = Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([katexModule]) => katexModule.default)
  }
  return katexPromise
}

/**
 * A LaTeX equation. Until KaTeX is ready, or if it cannot load, the plain text is shown.
 *
 * @param {object} props
 * @param {string} props.tex The LaTeX source.
 * @param {boolean} [props.display=false] Put the equation on its own line, centered, as for $$ ... $$ in the
 *   knowledge docs.
 */
export function Tex({ tex, display = false }) {
  const [html, setHtml] = useState(null)
  useEffect(() => {
    let alive = true
    loadKatex()
      .then((katex) => alive && setHtml(katex.renderToString(tex, { throwOnError: false, output: 'html', displayMode: display })))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [tex, display])
  const Tag = display ? 'div' : 'span'
  return html ? (
    <Tag className={display ? 'tut-math tut-math-display' : 'tut-math'} role="img" aria-label={tex} dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <Tag className="tut-math-raw">{tex}</Tag>
  )
}

/**
 * Renders the inline markup described in format.js as React elements. No HTML is injected.
 *
 * @param {object} props
 * @param {string} props.text The text with inline markup.
 * @param {function(string): void} [props.onOpenTutorial] Handles tutorial links, called with the tutorial id.
 *   Without it, links render as plain text.
 */
export default function Inline({ text, onOpenTutorial }) {
  return parseInline(text).map((part, index) => {
    if (part.type === 'bold') return <strong key={index}>{part.text}</strong>
    if (part.type === 'code') return <code key={index}>{part.text}</code>
    if (part.type === 'math') return <Tex key={index} tex={part.text} />
    if (part.type === 'kbd') return <kbd key={index}>{part.text}</kbd>
    if (part.type === 'link' && onOpenTutorial) {
      return (
        <button key={index} type="button" className="tut-link" onClick={() => onOpenTutorial(part.id)}>
          {part.text}
        </button>
      )
    }
    return <Fragment key={index}>{part.text}</Fragment>
  })
}
