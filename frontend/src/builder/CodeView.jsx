import { useMemo, useRef } from 'react'
import { highlight } from './highlight.js'

// Spaces the Tab key inserts in the editable view.
const TAB_SPACES = '    '

/**
 * Shows highlighted code, read-only or editable.
 *
 * With `onChange` it is editable: a textarea lies over the highlighted text with its own letters transparent, so the
 * colors show through while the caret, selection and undo stay the browser's own.
 *
 * @param {object} props
 * @param {string} props.text the code
 * @param {string} [props.language='python'] 'python' or 'json'
 * @param {((text: string) => void) | null} [props.onChange=null] called with the new text; omit for a read-only view
 * @param {string} props.ariaLabel accessible name of the view or the textarea
 */
export default function CodeView({ text, language = 'python', onChange = null, ariaLabel }) {
  const tokens = useMemo(() => highlight(text, language), [text, language])
  const back = useRef(null)
  const colored = (
    <code>
      {tokens.map(([kind, token], i) => (kind ? <span key={i} className={`tok-${kind}`}>{token}</span> : token))}
      {/* A trailing empty line still takes room, as it does in the textarea. */}
      {'\n'}
    </code>
  )
  if (!onChange) {
    return (
      <pre className="bp-code code-view" aria-label={ariaLabel} data-language={language}>
        {colored}
      </pre>
    )
  }

  const syncScroll = (e) => {
    if (!back.current) return
    back.current.scrollTop = e.target.scrollTop
    back.current.scrollLeft = e.target.scrollLeft
  }

  // Tab indents instead of moving focus out of the field.
  const indentOnTab = (e) => {
    if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
    e.preventDefault()
    const textarea = e.target
    const { selectionStart, selectionEnd } = textarea
    onChange(`${text.slice(0, selectionStart)}${TAB_SPACES}${text.slice(selectionEnd)}`)
    requestAnimationFrame(() => {
      textarea.selectionStart = selectionStart + TAB_SPACES.length
      textarea.selectionEnd = selectionStart + TAB_SPACES.length
    })
  }

  return (
    <div className="code-edit">
      <pre className="bp-code code-view" ref={back} aria-hidden="true">
        {colored}
      </pre>
      <textarea
        className="code-input"
        aria-label={ariaLabel}
        value={text}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        wrap="off"
        onChange={(e) => onChange(e.target.value)}
        onScroll={syncScroll}
        onKeyDown={indentOnTab}
      />
    </div>
  )
}
