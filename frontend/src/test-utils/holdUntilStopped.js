import { vi } from 'vitest'

/**
 * Holds a request until a stop request comes, then answers it as stopped (as the backend does when Stop is pressed).
 *
 * Replaces `globalThis.fetch`; other requests go to the fetch that was there.
 *
 * @param {string} path The end of the held request's URL.
 * @param {string} stopPath The end of the stop request's URL.
 * @returns {string[]} The URLs of the stop requests received.
 */
export function holdUntilStopped(path, stopPath) {
  const base = globalThis.fetch
  let release
  const held = new Promise((r) => {
    release = r
  })
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const stops = []
  globalThis.fetch = vi.fn(async (url, opts) => {
    const u = String(url)
    if (u.endsWith(path)) {
      await held
      return json({ ok: false, stopped: true, error: 'Stopped', component: null })
    }
    if (u.endsWith(stopPath)) {
      stops.push(u)
      release()
      return json({ stopped: 1 })
    }
    return base(url, opts)
  })
  return stops
}
