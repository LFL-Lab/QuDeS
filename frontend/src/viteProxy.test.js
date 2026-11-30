// vite.config.js: where the dev server sends /api.
//
// The cluster login lives in the HPC server (backend/hpc_server.py), which the launcher starts on its own port and
// announces with ANSYS_SIM_HPC_PORT. Rules:
// - with that variable: /api/hpc (the terminal WebSocket included) and /api/palace/submit-bundle go to the HPC
//   server, and they come BEFORE the catch-all /api (the first matching prefix wins), which goes to the backend
// - without it: everything goes to the one backend
// - every rule keeps the WebSocket / real-client-address options the backend's local-only check relies on
import { afterEach, describe, expect, it, vi } from 'vitest'

async function load(env) {
  vi.resetModules()
  // The launcher sets these for a running app: start from none, so the test does not depend on the environment.
  for (const [k, v] of Object.entries({ ANSYS_SIM_ASSISTANT_PORT: '', QUDES_TOKEN: '', ...env })) vi.stubEnv(k, v)
  return (await import('../vite.config.js')).proxy
}

afterEach(() => vi.unstubAllEnvs())

describe('dev proxy', () => {
  it('sends the HPC paths to the HPC server, before the catch-all', async () => {
    const proxy = await load({ ANSYS_SIM_WEB_PORT: '8767', ANSYS_SIM_HPC_PORT: '8768' })
    expect(Object.keys(proxy)).toEqual(['/api/hpc', '/api/palace/submit-bundle', '/api'])
    expect(proxy['/api/hpc'].target).toBe('http://127.0.0.1:8768')
    expect(proxy['/api/palace/submit-bundle'].target).toBe('http://127.0.0.1:8768')
    expect(proxy['/api'].target).toBe('http://127.0.0.1:8767')
  })

  it('without an HPC server everything goes to the backend', async () => {
    const proxy = await load({ ANSYS_SIM_WEB_PORT: '8767', ANSYS_SIM_HPC_PORT: '' })
    expect(Object.keys(proxy)).toEqual(['/api'])
    expect(proxy['/api'].target).toBe('http://127.0.0.1:8767')
  })

  it('every rule proxies WebSockets and forwards the real client address', async () => {
    const proxy = await load({ ANSYS_SIM_WEB_PORT: '8767', ANSYS_SIM_HPC_PORT: '8768' })
    for (const rule of Object.values(proxy)) expect(rule).toMatchObject({ ws: true, xfwd: true, changeOrigin: true })
  })

  it("sends the sidebar's Claude Code sessions to the assistant host; the bridge and /mcp stay with the backend", async () => {
    const proxy = await load({ ANSYS_SIM_WEB_PORT: '8767', ANSYS_SIM_HPC_PORT: '8768', ANSYS_SIM_ASSISTANT_PORT: '8769' })
    for (const path of ['/api/assistant/sessions', '/api/assistant/term', '/api/assistant/events', '/api/assistant/status', '/api/assistant/hook']) {
      expect(proxy[path]).toMatchObject({ target: 'http://127.0.0.1:8769', ws: true, xfwd: true })
    }
    expect(proxy['/api/assistant/bridge']).toBeUndefined() // falls to /api: the main backend
    const keys = Object.keys(proxy)
    expect(keys.indexOf('/api/assistant/term')).toBeLessThan(keys.indexOf('/api'))
  })

  it('without an assistant host the backend runs the sessions too', async () => {
    const proxy = await load({ ANSYS_SIM_WEB_PORT: '8767', ANSYS_SIM_HPC_PORT: '', ANSYS_SIM_ASSISTANT_PORT: '' })
    expect(Object.keys(proxy)).toEqual(['/api'])
  })

  it('follows a launcher with other ports', async () => {
    const proxy = await load({ ANSYS_SIM_WEB_PORT: '9100', ANSYS_SIM_HPC_PORT: '9101' })
    expect(proxy['/api/hpc'].target).toBe('http://127.0.0.1:9101')
    expect(proxy['/api'].target).toBe('http://127.0.0.1:9100')
  })
})

describe('the app token', () => {
  it("with the launcher's QUDES_TOKEN every rule sends it to the backends (WebSockets too: ws is on)", async () => {
    const proxy = await load({ ANSYS_SIM_WEB_PORT: '8767', ANSYS_SIM_HPC_PORT: '8768', ANSYS_SIM_ASSISTANT_PORT: '8769', QUDES_TOKEN: 'sekret-1' })
    for (const rule of Object.values(proxy)) {
      expect(rule.headers).toEqual({ 'X-QuDeS-Token': 'sekret-1' })
      expect(rule.ws).toBe(true)
    }
  })

  it('without one nothing is added', async () => {
    const proxy = await load({ ANSYS_SIM_WEB_PORT: '8767', QUDES_TOKEN: '' })
    expect(proxy['/api'].headers).toBeUndefined()
  })
})
