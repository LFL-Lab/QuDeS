// Who may use the dev server's /api proxy when the app runs with its per-start secret (QUDES_TOKEN, made by
// launcher/launcher.py). The proxy adds the secret to what it forwards (the backends refuse anything without it), so the
// proxy itself must only forward requests from the browser the launcher opened, never from anything that can reach the
// port:
// - another account on this computer (curl to 127.0.0.1:5174) has no cookie;
// - a page served from another local port sends the cookie (cookies ignore the port) but carries its own Origin, or
//   Sec-Fetch-Site: same-site;
// - a web site is cross-site: the SameSite=Strict cookie is not sent, and its Origin is foreign.
//
// The browser gets the cookie from /__qudes/open with a one-time code (launcher.py open_code): the launcher opens that
// address (or a local file that posts the code to it, where command lines are visible to other accounts). The code is
// signed with the secret, expires within minutes and opens the app once, so a link left in the browser's history or a
// copied link opens nothing later. The cookie holds a key derived from the secret (browserKey), never the secret, and
// is HttpOnly, so page scripts see neither.
import { createHmac, timingSafeEqual } from 'node:crypto'

export const OPEN_PATH = '/__qudes/open'
// Longest life of an open code (seconds); the launcher gives 120 s, or 600 s for Copy link.
export const MAX_CODE_TTL_S = 900

const hmacHex = (token, text) => createHmac('sha256', String(token)).update(text).digest('hex')

// What the browser's cookie holds: tied to this secret, but not the secret itself.
export function browserKey(token) {
  return hmacHex(token, 'qudes-browser')
}

// A code as launcher.py open_code makes it (for tests and tools): <expiry>.<nonce>.<HMAC of both>.
export function makeCode(token, ttlS = 120, nonce = Math.random().toString(36).slice(2, 14), now = Date.now() / 1000) {
  const expires = Math.floor(now + ttlS)
  return `${expires}.${nonce}.${hmacHex(token, `qudes-open:${expires}.${nonce}`)}`
}

const CODE = /^(\d{1,12})\.([A-Za-z0-9_-]{8,64})\.([0-9a-f]{64})$/

// Whether `code` opens the app now: well formed, signed with this secret, not expired, not too far ahead, and not
// used before. A good code's nonce is remembered in `used` (nonce -> expiry) until it expires.
export function checkCode(code, token, used, now = Date.now() / 1000) {
  const m = CODE.exec(String(code || ''))
  if (!m || !token) return false
  const expires = Number(m[1])
  if (expires < now || expires > now + MAX_CODE_TTL_S) return false
  if (!sameSecret(m[3], hmacHex(token, `qudes-open:${m[1]}.${m[2]}`))) return false
  for (const [nonce, until] of used) if (until < now) used.delete(nonce)
  if (used.has(m[2])) return false
  used.set(m[2], expires)
  return true
}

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
  return sameOrigin(req.headers) && sameSecret(readCookie(req.headers.cookie, cookieName(webPort)), browserKey(token))
}

const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
  '<style>body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1rem;color:#222}' +
  '@media(prefers-color-scheme:dark){body{background:#16181c;color:#ddd}}</style></head>' +
  `<body><h2>${title}</h2>${body}</body></html>`

export const REFUSED_PAGE = page(
  'Open QuDeS from its launcher',
  '<p>This browser has not been let in for this start of the app, or its link was used already or has expired.</p>' +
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
  const key = browserKey(token)
  const setCookie = `${name}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`
  const used = new Map() // the nonces of the codes that opened the app, until they expire

  async function middleware(req, res, next) {
    const url = new URL(req.url || '/', 'http://x')
    if (url.pathname === OPEN_PATH) {
      let given = url.searchParams.get('c') || ''
      if (req.method === 'POST') given = new URLSearchParams(await readBody(req)).get('c') || ''
      if (!checkCode(given, token, used)) return send(res, 403, REFUSED_PAGE)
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
    if (isPageLoad(req) && !sameSecret(readCookie(req.headers.cookie, name), key)) return send(res, 403, REFUSED_PAGE)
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
