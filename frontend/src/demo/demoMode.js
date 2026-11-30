/**
 * The static demo (GitHub Pages): the app with no backend.
 *
 * The demo build (`npm run build:demo`, which sets VITE_QUDES_DEMO=1) answers the pages' read requests from prepared
 * examples (fixtures.js) and refuses everything else. Nothing is computed, and nothing is sent anywhere. The refusals
 * carry DEMO_MESSAGE, and the same text is shown in a notice wherever an action is tried.
 */
import { fixtureFor } from './fixtures.js'

/** True in the demo build. */
export const DEMO = import.meta.env.VITE_QUDES_DEMO === '1'

/** The text of the permanent banner, and of every refusal. */
export const DEMO_MESSAGE =
  'Static demo: nothing is computed here. Every result is a prepared example. Install QuDeS or open it in Codespaces to run real simulations.'

/** Name of the window event that announces a refused action (the notice listens to it). */
export const DEMO_BLOCKED_EVENT = 'qudes-demo-blocked'

/** Response header that marks a refusal, so the API client shows the message without a status code in front of it. */
export const DEMO_HEADER = 'X-QuDeS-Demo'

// A request that is refused: 409 (the request is valid, the demo cannot do it).
const REFUSED_STATUS = 409

const jsonResponse = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

/** Tells the notice that an action was refused. */
function announce(win) {
  win.dispatchEvent(new CustomEvent(DEMO_BLOCKED_EVENT, { detail: DEMO_MESSAGE }))
}

/**
 * Answers one request to the app's own API without any network access.
 *
 * @param {string} method HTTP method.
 * @param {string} path Path with its query string, below the host (for example "/api/hpc/jobs?refresh=true").
 * @param {Window} [win] The window whose notice is told about a refusal.
 * @returns {Response} The fixture for a read that has one, 404 for a read that has none, and 409 for any change.
 */
export function answerApi(method, path, win = window) {
  if (method === 'GET' || method === 'HEAD') {
    const fixture = fixtureFor(path)
    if (fixture !== undefined) return jsonResponse(fixture)
    return jsonResponse({ detail: 'This page has no prepared example in the static demo.' }, 404)
  }
  announce(win)
  return jsonResponse({ detail: DEMO_MESSAGE }, REFUSED_STATUS, { [DEMO_HEADER]: '1' })
}

/** A WebSocket that never connects. The terminals and the assistant's chats need a server. */
class DemoSocket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  constructor(url) {
    super()
    this.url = String(url)
    this.readyState = DemoSocket.CLOSED
    this.onopen = null
    this.onmessage = null
    this.onerror = null
    this.onclose = null
    // Asynchronously, like a real socket that fails to connect.
    setTimeout(() => {
      this.dispatchEvent(new Event('error'))
      this.dispatchEvent(new CloseEvent('close', { code: 1006, reason: DEMO_MESSAGE }))
    }, 0)
  }

  dispatchEvent(event) {
    const handler = this[`on${event.type}`]
    if (typeof handler === 'function') handler.call(this, event)
    return super.dispatchEvent(event)
  }

  send() {}

  close() {}
}

/**
 * Makes the page a static demo: its API requests are answered here, its sockets never connect, and downloads, uploads
 * and file pickers are refused with the demo message.
 *
 * Requests for the app's own static files (the tutorial images, the search model) go through unchanged. A request to
 * any other site is refused.
 *
 * @param {Window} [win] The window to change.
 */
export function installDemo(win = window) {
  const realFetch = win.fetch.bind(win)
  win.fetch = (input, init) => {
    const url = new URL(String(input?.url ?? input), win.location.href)
    if (url.origin !== win.location.origin) return Promise.resolve(jsonResponse({ detail: DEMO_MESSAGE }, REFUSED_STATUS))
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/mcp') return realFetch(input, init)
    const method = (init?.method || (typeof input === 'string' ? 'GET' : input.method) || 'GET').toUpperCase()
    return Promise.resolve(answerApi(method, url.pathname + url.search, win))
  }
  win.WebSocket = DemoSocket

  // Downloads (links with a download attribute) and uploads (file inputs, the browser's file pickers).
  win.document.addEventListener(
    'click',
    (event) => {
      const target = event.target instanceof win.Element ? event.target : null
      if (target?.closest('a[download]') || target?.closest('input[type="file"]')) {
        event.preventDefault()
        event.stopPropagation()
        announce(win)
      }
    },
    true,
  )
  const refuse = () => {
    announce(win)
    return Promise.reject(new DOMException(DEMO_MESSAGE, 'AbortError'))
  }
  win.showOpenFilePicker = refuse
  win.showSaveFilePicker = refuse
  win.showDirectoryPicker = refuse
  const realClick = win.HTMLElement.prototype.click
  win.HTMLElement.prototype.click = function click() {
    const isFileInput = this instanceof win.HTMLInputElement && this.type === 'file'
    const isDownload = this instanceof win.HTMLAnchorElement && this.hasAttribute('download')
    if (isFileInput || isDownload) {
      announce(win)
      return undefined
    }
    return realClick.call(this)
  }
}
