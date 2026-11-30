import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from './client.js'

// The "save as" dialogs send their starting folder and suggested name as exactly this JSON (key order included).

let fetchMock
beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ path: null }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const last = () => fetchMock.mock.calls.at(-1)

describe('save-as dialogs', () => {
  it.each([
    ['layout', (...a) => api.layout.pickSave(...a), '/api/layout/pick-save'],
    ['gdsfab', (...a) => api.gdsfab.pickSave(...a), '/api/gdsfab/pick-save'],
  ])('%s.pickSave', async (_name, pick, url) => {
    await pick()
    expect(last()[0]).toBe(url)
    expect(last()[1].method).toBe('POST')
    expect(last()[1].body).toBe('{"initial_dir":null,"name":null}')
    await pick('', '')
    expect(last()[1].body).toBe('{"initial_dir":null,"name":null}')
    await pick('D:\\chips', 'a.gds')
    expect(last()[1].body).toBe('{"initial_dir":"D:\\\\chips","name":"a.gds"}')
    await pick(null, 'x')
    expect(last()[1].body).toBe('{"initial_dir":null,"name":"x"}')
  })
})
