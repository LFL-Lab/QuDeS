// Who may use the dev server's /api proxy when the app runs with its per-start secret (QUDES_TOKEN, made by
// launcher/launcher.py). The proxy adds the secret to what it forwards (the backends refuse anything without it), so the
// proxy itself must only forward requests from the browser the launcher opened, never from anything that can reach the
// port:
// - another account on this computer (curl to 127.0.0.1:5174) has no cookie;
// - a page served from another local port sends the cookie (cookies ignore the port) but carries its own Origin, or
//   Sec-Fetch-Site: same-site;
// - a web site is cross-site: the SameSite=Strict cookie is not sent, and its Origin is foreign.
//
// The browser gets the cookie from /__qudes/open with the secret: the launcher opens that address (or a local file that
// posts the secret to it, where command lines are visible to other accounts). The cookie is HttpOnly, so page scripts
// never see the secret either.
import { timingSafeEqual } from 'node:crypto'

export const OPEN_PATH = '/__qudes/open'

export function cookieName(webPort) {
  return `qudes_${webPort}`
}

export function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
  }
  return ''
}

export function sameSecret(given, token) {
  const a = Buffer.from(String(given || ''))
  const b = Buffer.from(String(token || ''))
  return a.length === b.length && b.length > 0 && timingSafeEqual(a, b)
}

// The request comes from a page of this very origin (or is a typed address / bookmark): no foreign Origin and no
// Sec-Fetch-Site other than same-origin / none.
export function sameOrigin(headers) {
  const origin = headers.origin
  if (origin && origin !== `http://${headers.host}`) return false
  const site = headers['sec-fetch-site']
  return !site || site === 'same-origin' || site === 'none'
}

export function allowed(req, token, webPort) {
  return sameOrigin(req.headers) && sameSecret(readCookie(req.headers.cookie, cookieName(webPort)), token)
}

const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
  '<style>body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1rem;color:#222}' +
  '@media(prefers-color-scheme:dark){body{background:#16181c;color:#ddd}}</style></head>' +
  `<body><h2>${title}</h2>${body}</body></html>`

export const REFUSED_PAGE = page(
  'Open QuDeS from its launcher',
  '<p>This browser has not been given the app’s key for this start, so the app would not answer it.</p>' +
    '<p>Use <b>Open in browser</b> in the QuDeS launcher window. On another device (with QUDES_LAN=1), open the link ' +
    'that the launcher’s <b>Copy link</b> button gives.</p>',
)

// After the key was posted from the launcher's local file, a page of this origin moves on to the app, so the
// SameSite=Strict cookie goes with the next request (it is not sent on a redirect that a file page started).
const ENTER_PAGE = page('Opening QuDeS', '<script>location.replace("/")</script><p><a href="/">Open the app</a></p>')

function readBody(req, limit = 4096) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > limit) {
        resolve('')
        req.destroy()
      }
    })
    req.on('end', () => resolve(data))
    req.on('error', () => resolve(''))
  })
}

function send(res, status, html, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(html)
}

const isApi = (url) => String(url || '').startsWith('/api')

// A page load: the browser asks for a document (or for HTML in a GET without Sec-Fetch headers).
const isPageLoad = (req) =>
  req.method === 'GET' &&
  (req.headers['sec-fetch-dest'] === 'document' ||
    (!req.headers['sec-fetch-dest'] && String(req.headers.accept || '').includes('text/html')))

// The Vite plugin. Without a token (tests, previews, a frontend started by hand) it does nothing.
export function qudesGate(token, webPort) {
  if (!token) return null
  const name = cookieName(webPort)
  const setCookie = `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`

  async function middleware(req, res, next) {
    const url = new URL(req.url || '/', 'http://x')
    if (url.pathname === OPEN_PATH) {
      let given = url.searchParams.get('t') || ''
      if (req.method === 'POST') given = new URLSearchParams(await readBody(req)).get('t') || ''
      if (!sameSecret(given, token)) return send(res, 403, REFUSED_PAGE)
      if (req.method === 'POST') return send(res, 200, ENTER_PAGE, { 'Set-Cookie': setCookie })
      return send(res, 302, '', { 'Set-Cookie': setCookie, Location: '/' })
    }
    if (isApi(req.url)) {
      if (allowed(req, token, webPort)) return next()
      res.writeHead(403, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({
        detail: 'this request does not come from the app (it carries no app key): open the app from its launcher',
      }))
    }
    if (isPageLoad(req) && !sameSecret(readCookie(req.headers.cookie, name), token)) return send(res, 403, REFUSED_PAGE)
    return next()
  }

  return {
    name: 'qudes-gate',
    configureServer(server) {
      // Before Vite's own middlewares, the /api proxy among them.
      server.middlewares.use(middleware)
      // WebSockets skip the middlewares: a refused upgrade gets an address no proxy rule matches, and is closed.
      server.httpServer?.prependListener('upgrade', (req, socket) => {
        if (isApi(req.url) && !allowed(req, token, webPort)) {
          req.url = '/__qudes/refused'
          socket.destroy()
        }
      })
    },
  }
}
