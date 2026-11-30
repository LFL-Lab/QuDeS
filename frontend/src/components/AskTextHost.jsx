import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { setAskHost } from '../ui/askText.js'
import './Dialog.css'
import './AskTextHost.css'

/**
 * The app's own "type a name" dialog, which ui/askText.js asks through.
 *
 * One question is open at a time; a new one cancels the one left open. Enter accepts, Escape cancels, and the name is
 * checked while it is typed. Mount it once, near the root of the app.
 *
 * @returns {JSX.Element|null} nothing while no question is open.
 */
export default function AskTextHost() {
  const [ask, setAsk] = useState(null)
  const [value, setValue] = useState('')
  const input = useRef(null)
  const open = useRef(null) // the question on screen, read outside a state updater

  // setAskHost returns the function that unregisters this host, which becomes the effect's cleanup.
  useEffect(() => setAskHost((question) => {
    open.current?.resolve(null)
    open.current = question
    setAsk(question)
    setValue(question.initial ?? '')
  }), [])

  useEffect(() => {
    if (ask) requestAnimationFrame(() => input.current?.select())
  }, [ask])

  if (!ask) return null

  let error
  if (ask.validate) error = ask.validate(value)
  else error = value.trim() ? null : 'Type a name'

  const close = (result) => {
    ask.resolve(result)
    open.current = null
    setAsk(null)
  }
  const cancelOnEscape = (event) => {
    if (event.key === 'Escape') close(null)
  }
  const submit = (event) => {
    event.preventDefault()
    if (!error) close(value.trim())
  }
  const heading = ask.title || ask.label

  return (
    <div className="rpt-backdrop ask-backdrop" role="dialog" aria-modal="true" aria-label={heading} onKeyDown={cancelOnEscape}>
      <form className="rpt-dialog ask-dialog" onSubmit={submit}>
        <header className="rpt-head">
          <h2>{heading}</h2>
          <button type="button" className="btn-icon" aria-label="Cancel" onClick={() => close(null)}>
            <X size={18} />
          </button>
        </header>
        <div className="rpt-body">
          <label className="ask-label">
            {ask.title && ask.label && <span>{ask.label}</span>}
            <input ref={input} type="text" value={value} autoFocus spellCheck={false} aria-invalid={Boolean(error)}
              onChange={(e) => setValue(e.target.value)} />
          </label>
          <p className={'ask-hint' + (error ? ' error' : '')} aria-live="polite">{error || 'Enter to accept, Esc to cancel'}</p>
        </div>
        <footer className="rpt-foot">
          <button type="button" className="btn" onClick={() => close(null)}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={Boolean(error)}>{ask.okLabel || 'OK'}</button>
        </footer>
      </form>
    </div>
  )
}
