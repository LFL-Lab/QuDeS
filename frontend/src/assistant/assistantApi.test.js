import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The Assistant client sends the workspace header of a separate browser tab on every call, an upload included.
describe('assistantApi', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    vi.resetModules()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ path: 'x' }) }))
  })
  afterEach(() => vi.unstubAllGlobals())

  async function load(separate) {
    if (separate) sessionStorage.setItem('qudes.tab.workspace', 'wtest')
    return (await import('./assistantApi.js')).assistantApi
  }

  it('an upload from a separate tab names its workspace and its content type', async () => {
    const api = await load(true)
    await api.upload(new File(['x'], 'a.gds'))
    const init = fetch.mock.calls[0][1]
    expect(fetch.mock.calls[0][0]).toBe('/api/assistant/upload?name=a.gds')
    expect(init.headers).toEqual({ 'Content-Type': 'application/octet-stream', 'X-QuDeS-Workspace': 'wtest' })
  })

  it('an upload from the shared workspace sends only its content type', async () => {
    const api = await load(false)
    await api.upload(new File(['x'], 'a.gds'))
    expect(fetch.mock.calls[0][1].headers).toEqual({ 'Content-Type': 'application/octet-stream' })
  })

  it('other calls from a separate tab carry the workspace header', async () => {
    const api = await load(true)
    await api.status('t1')
    expect(fetch.mock.calls[0][1].headers['X-QuDeS-Workspace']).toBe('wtest')
  })
})
