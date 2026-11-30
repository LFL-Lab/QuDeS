import { useEffect, useRef, useState } from 'react'
import { CircleCheck, Info, X } from 'lucide-react'
import { TOAST_EVENT } from '../ui/toast.js'
import './Toaster.css'

const DEFAULT_DURATION_MS = 4000
// Time a toast stays after the pointer leaves it.
const LINGER_AFTER_HOVER_MS = 1500
const MAX_VISIBLE = 3

// Id of the next toast, unique for the page's lifetime.
let next = 1

/**
 * Shows the notes sent with `toast()` from `ui/toast.js`.
 *
 * The newest note is at the bottom and at most three show at a time. Each stays for its duration, and longer while the
 * pointer rests on it. Screen readers read the notes out politely.
 *
 * @returns {JSX.Element} The live region that holds the toasts.
 */
export default function Toaster() {
  const [items, setItems] = useState([])
  const timers = useRef(new Map())

  const remove = (id) => {
    clearTimeout(timers.current.get(id))
    timers.current.delete(id)
    setItems((list) => list.filter((toast) => toast.id !== id))
  }
  const arm = (id, delayMs) => {
    clearTimeout(timers.current.get(id))
    timers.current.set(id, setTimeout(() => remove(id), delayMs))
  }

  useEffect(() => {
    const onToast = (event) => {
      const { message, kind = 'success', duration = DEFAULT_DURATION_MS } = event.detail || {}
      if (!message) return
      const id = next++
      setItems((list) => [...list, { id, message, kind, duration }].slice(-MAX_VISIBLE))
      arm(id, duration)
    }
    window.addEventListener(TOAST_EVENT, onToast)
    const allTimers = timers.current
    return () => {
      window.removeEventListener(TOAST_EVENT, onToast)
      allTimers.forEach((timer) => clearTimeout(timer))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="toaster" role="region" aria-label="Notifications" aria-live="polite">
      {items.map((toast) => (
        <div
          key={toast.id}
          className={'toast toast-' + toast.kind}
          onMouseEnter={() => clearTimeout(timers.current.get(toast.id))}
          onMouseLeave={() => arm(toast.id, LINGER_AFTER_HOVER_MS)}
        >
          {toast.kind === 'success' ? (
            <CircleCheck size={15} aria-hidden="true" />
          ) : (
            <Info size={15} aria-hidden="true" />
          )}
          <span className="toast-text">{toast.message}</span>
          <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => remove(toast.id)}>
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  )
}
