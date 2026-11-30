import { useEffect, useState } from 'react'
import { api } from '../api/client.js'

// Wait this long (ms) after the last edit of the document before asking the backend.
const DEBOUNCE_MS = 500

/**
 * Asks the backend what the scqubits sheet contains: the subsystems, their operators, the parameters that can be
 * swept and the couplings. A circuit that cannot be quantized, or a coupling that is not wired, comes back as an
 * error naming the part.
 *
 * @param {object} doc The scqubits sheet document.
 * @param {function(?string): void} [onProblem] Called with the name of the offending component, or null when the
 *   sheet is fine.
 * @returns {{status: 'empty'|'loading'|'ok'|'error', res?: object, error?: string, component?: string, doc?: object}}
 *   The state of the request. `res` holds the backend's answer when the status is 'ok'.
 */
export default function useScqInfo(doc, onProblem) {
  const [info, setInfo] = useState({ status: 'loading' })

  useEffect(() => {
    if (!doc.components.length) return undefined
    let cancelled = false
    const timer = setTimeout(() => {
      setInfo((previous) => ({ ...previous, status: 'loading' }))
      api.schematic.scq
        .describe(doc)
        .then((response) => {
          if (cancelled) return
          if (response.ok) {
            setInfo({ status: 'ok', res: response, doc })
            onProblem?.(null)
          } else {
            setInfo({ status: 'error', error: response.error, component: response.component, doc })
            onProblem?.(response.component ?? null)
          }
        })
        .catch((error) => !cancelled && setInfo({ status: 'error', error: error.message, doc }))
    }, DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [doc, onProblem])

  return doc.components.length ? info : { status: 'empty' }
}
