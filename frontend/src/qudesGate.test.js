// frontend/qudesGate.js: the dev server's /api proxy adds the app's token, so it forwards only requests from the browser
// the launcher opened. Rules:
// - /__qudes/open with a one-time code signed with the token (GET from the launcher's link, POST from its private file)
//   gives an HttpOnly, SameSite=Strict cookie named after the port, holding a key derived from the token (never the
//   token); a used, expired, forged or missing code, or the token itself, gets the "open from the launcher" page;
// - /api (HTTP and WebSocket) needs that cookie AND this origin: no foreign Origin, no Sec-Fetch-Site other than
//   same-origin / none (a page on another local port sends the cookie, since cookies ignore the port);
// - a page load without the cookie gets the "open from the launcher" page; scripts and assets are served as usual;
// - without a token (tests, previews, a frontend started by hand) there is no gate at all.
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  allowed, browserKey, checkCode, cookieName, makeCode, MAX_CODE_TTL_S, qudesGate, readCookie, sameOrigin, sameSecret,
} from '../qudesGate.js'

const TOKEN = 'k3y-for-this-start'
const COOKIE = `${cookieName(5174)}=${browserKey(TOKEN)}`
// HMAC-SHA256 of 'qudes-open:1800000120.py-nonce-1' keyed with TOKEN, computed with Python's hmac (launcher.py open_code)
const PYTHON_MAC = '5993f5c8892b34a517e6963f53f80df7716dc88f797e1d71168fd40128b09f3c'

function request({ url = '/', method = 'GET', headers = {}, body = '' } = {}) {
  const req = new EventEmitter()
  Object.assign(req, { url, method, headers: { host: '127.0.0.1:5174', ...headers }, destroy() {} })
  queueMicrotask(() => {
    if (body) req.emit('data', body)
    req.emit('end')
  })
  return req
}

function response() {
  const res = { status: 0, headers: {}, body: '' }
  res.writeHead = (status, headers = {}) => Object.assign(res, { status, headers: { ...res.headers, ...headers } })
  res.end = (body = '') => {
    res.body = body
    res.ended = true
  }
  return res
}

function gate() {
  const used = []
  const upgrades = []
  qudesGate(TOKEN, 5174).configureServer({
    middlewares: { use: (fn) => used.push(fn) },
    httpServer: { prependListener: (event, fn) => upgrades.push([event, fn]) },
  })
  const run = async (opts) => {
    const res = response()
    let passed = false
    await used[0](request(opts), res, () => (passed = true))
    return { res, passed }
  }
  return { run, upgrade: upgrades[0] }
}

describe('the pieces', () => {
  it('reads one cookie out of the header', () => {
    expect(readCookie('a=1; qudes_5174=xyz; b=2', 'qudes_5174')).toBe('xyz')
    expect(readCookie('qudes_51740=xyz', 'qudes_5174')).toBe('')
    expect(readCookie(undefined, 'qudes_5174')).toBe('')
  })

  it('compares the secret exactly, and never accepts an empty one', () => {
    expect(sameSecret(TOKEN, TOKEN)).toBe(true)
    expect(sameSecret(TOKEN + 'x', TOKEN)).toBe(false)
    expect(sameSecret('', '')).toBe(false)
  })

  it('this origin only: a typed address or a page of the app, never another port or site', () => {
    const host = '127.0.0.1:5174'
    expect(sameOrigin({ host })).toBe(true)
    expect(sameOrigin({ host, origin: 'http://127.0.0.1:5174', 'sec-fetch-site': 'same-origin' })).toBe(true)
    expect(sameOrigin({ host, 'sec-fetch-site': 'none' })).toBe(true)
    expect(sameOrigin({ host, origin: 'http://127.0.0.1:9000' })).toBe(false)
    expect(sameOrigin({ host, origin: 'null' })).toBe(false)
    expect(sameOrigin({ host, 'sec-fetch-site': 'same-site' })).toBe(false) // an <img> from another local port
    expect(sameOrigin({ host, 'sec-fetch-site': 'cross-site' })).toBe(false)
  })

  it('needs both the cookie and this origin', () => {
    expect(allowed({ headers: { host: '127.0.0.1:5174', cookie: COOKIE } }, TOKEN, 5174)).toBe(true)
    expect(allowed({ headers: { host: '127.0.0.1:5174' } }, TOKEN, 5174)).toBe(false) // another account's curl
    expect(allowed({ headers: { host: '127.0.0.1:5174', cookie: COOKIE, origin: 'http://localhost:3000' } }, TOKEN, 5174))
      .toBe(false)
    expect(allowed({ headers: { host: '127.0.0.1:5174', cookie: `${cookieName(5175)}=${browserKey(TOKEN)}` } }, TOKEN, 5174)).toBe(false)
    // the token itself is not the cookie's value
    expect(allowed({ headers: { host: '127.0.0.1:5174', cookie: `${cookieName(5174)}=${TOKEN}` } }, TOKEN, 5174)).toBe(false)
  })

  it('the cookie key is tied to the token but is not it', () => {
    expect(browserKey(TOKEN)).toMatch(/^[0-9a-f]{64}$/)
    expect(browserKey(TOKEN)).not.toContain(TOKEN)
    expect(browserKey(TOKEN + 'x')).not.toBe(browserKey(TOKEN))
  })

  it('a code opens the app once, while it lasts, and only when signed with this token', () => {
    const now = 1_800_000_000
    const used = new Map()
    const code = makeCode(TOKEN, 120, 'nonce-123', now)
    expect(checkCode(code, TOKEN, used, now)).toBe(true)
    expect(checkCode(code, TOKEN, used, now + 1)).toBe(false) // used
    expect(checkCode(makeCode(TOKEN, 120, 'nonce-456', now), TOKEN, used, now + 121)).toBe(false) // expired
    expect(checkCode(makeCode('other', 120, 'nonce-789', now), TOKEN, used, now)).toBe(false) // another start's
    expect(checkCode(makeCode(TOKEN, MAX_CODE_TTL_S + 60, 'nonce-far', now), TOKEN, used, now)).toBe(false) // too long
    const [exp, nonce, mac] = makeCode(TOKEN, 120, 'nonce-abc', now).split('.')
    expect(checkCode(`${Number(exp) - 1}.${nonce}.${mac}`, TOKEN, used, now)).toBe(false) // a changed expiry
    for (const bad of ['', TOKEN, 'a.b.c', `${exp}.${nonce}`]) expect(checkCode(bad, TOKEN, used, now)).toBe(false)
    expect(checkCode(makeCode(TOKEN, 120, 'nonce-abc', now), TOKEN, used, now)).toBe(true)
    // a used nonce is forgotten once its code has expired
    expect(used.has('nonce-123')).toBe(true)
    checkCode(makeCode(TOKEN, 120, 'nonce-late', now + 200), TOKEN, used, now + 200)
    expect(used.has('nonce-123')).toBe(false)
  })

  it('a code made by the launcher in Python opens the app', () => {
    // the same expiry and nonce as launcher.py open_code would sign (test_launcher_processes.py checks that side)
    const code = makeCode(TOKEN, 120, 'py-nonce-1', 1_800_000_000)
    expect(code.startsWith('1800000120.py-nonce-1.')).toBe(true)
    expect(code.split('.')[2]).toBe(PYTHON_MAC)
  })

  it('without a token there is no gate', () => {
    expect(qudesGate('', 5174)).toBeNull()
  })
})

describe('the middleware', () => {
  it("the launcher's link sets the cookie and opens the app, once", async () => {
    const g = gate()
    const code = makeCode(TOKEN)
    const { res, passed } = await g.run({ url: `/__qudes/open?c=${code}` })
    expect(passed).toBe(false)
    expect(res.status).toBe(302)
    expect(res.headers.Location).toBe('/')
    expect(res.headers['Set-Cookie']).toBe(`${COOKIE}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`)
    expect(res.headers['Set-Cookie']).not.toContain(TOKEN)
    const again = await g.run({ url: `/__qudes/open?c=${code}` }) // the same link from the browser's history
    expect(again.res.status).toBe(403)
    expect(again.res.headers['Set-Cookie']).toBeUndefined()
  })

  it("the launcher's private file posts a code: cookie, then a page of this origin moves on to the app", async () => {
    const { res } = await gate().run({ url: '/__qudes/open', method: 'POST', body: `c=${makeCode(TOKEN)}` })
    expect(res.status).toBe(200)
    expect(res.headers['Set-Cookie']).toContain(COOKIE)
    expect(res.body).toContain('location.replace("/")')
  })

  it('a wrong or expired code, or the token itself, gets no cookie', async () => {
    const expired = makeCode(TOKEN, 120, 'old-nonce-1', Date.now() / 1000 - 600)
    for (const opts of [{ url: '/__qudes/open?c=guess' }, { url: '/__qudes/open', method: 'POST', body: 'c=guess' },
      { url: `/__qudes/open?c=${expired}` }, { url: `/__qudes/open?t=${TOKEN}` }, { url: `/__qudes/open?c=${TOKEN}` },
      { url: '/__qudes/open', method: 'POST', body: `t=${TOKEN}` }]) {
      const { res } = await gate().run(opts)
      expect(res.status).toBe(403)
      expect(res.headers['Set-Cookie']).toBeUndefined()
      expect(res.body).toContain('Open QuDeS from its launcher')
    }
  })

  it('/api goes on to the proxy only with the cookie from this origin', async () => {
    const g = gate()
    expect((await g.run({ url: '/api/health', headers: { cookie: COOKIE } })).passed).toBe(true)
    const bare = await g.run({ url: '/api/health' })
    expect(bare.passed).toBe(false)
    expect(bare.res.status).toBe(403)
    expect(JSON.parse(bare.res.body).detail).toMatch(/open the app from its launcher/)
    const otherPort = await g.run({ url: '/api/x', method: 'POST', headers: { cookie: COOKIE, origin: 'http://127.0.0.1:9000' } })
    expect(otherPort.passed).toBe(false)
  })

  it('a page load without the cookie says to open the app from the launcher; scripts and assets are served', async () => {
    const g = gate()
    const page = await g.run({ url: '/', headers: { 'sec-fetch-dest': 'document' } })
    expect(page.passed).toBe(false)
    expect(page.res.body).toContain('Open in browser')
    expect((await g.run({ url: '/', headers: { accept: 'text/html' } })).passed).toBe(false)
    expect((await g.run({ url: '/', headers: { 'sec-fetch-dest': 'document', cookie: COOKIE } })).passed).toBe(true)
    expect((await g.run({ url: '/src/main.jsx', headers: { 'sec-fetch-dest': 'script' } })).passed).toBe(true)
    expect((await g.run({ url: '/' })).passed).toBe(true) // the launcher's "is the web app up" check
  })

  it('a refused WebSocket is closed and moved off every proxy rule', () => {
    const { upgrade } = gate()
    expect(upgrade[0]).toBe('upgrade')
    const socket = { destroyed: false, destroy() { this.destroyed = true } }
    const refused = { url: '/api/hpc/term', headers: { host: '127.0.0.1:5174' } }
    upgrade[1](refused, socket)
    expect(socket.destroyed).toBe(true)
    expect(refused.url.startsWith('/api')).toBe(false)
    const ok = { url: '/api/hpc/term', headers: { host: '127.0.0.1:5174', cookie: COOKIE, origin: 'http://127.0.0.1:5174' } }
    const socket2 = { destroyed: false, destroy() { this.destroyed = true } }
    upgrade[1](ok, socket2)
    expect(socket2.destroyed).toBe(false)
    expect(ok.url).toBe('/api/hpc/term')
    const hmr = { url: '/?token=abc', headers: { host: '127.0.0.1:5174' } } // Vite's own HMR socket is not the app's
    upgrade[1](hmr, socket2)
    expect(socket2.destroyed).toBe(false)
  })
})
