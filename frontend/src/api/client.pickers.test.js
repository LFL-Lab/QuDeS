import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from './client.js'

// Every native file / folder dialog sends its starting folder the same way: the folder given, or null for none (an
// empty string included), so the backend opens the dialog where it opens it by default.

let fetchMock
beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ path: null }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const sent = () => JSON.parse(fetchMock.mock.calls.at(-1)[1].body)

const PICKERS = [
  ['schematic.skrf.pickTouchstone', (d) => api.schematic.skrf.pickTouchstone(d)],
  ['hpc.pickAedt', (d) => api.hpc.pickAedt(d)],
  ['results.pickFile', (d) => api.results.pickFile(d)],
]

describe('the starting folder of a dialog', () => {
  it.each(PICKERS)('%s: none, empty or given', async (_name, pick) => {
    await pick()
    expect(sent()).toEqual({ initial_dir: null })
    await pick('')
    expect(sent()).toEqual({ initial_dir: null })
    await pick(null)
    expect(sent()).toEqual({ initial_dir: null })
    await pick('D:\\chips')
    expect(sent()).toEqual({ initial_dir: 'D:\\chips' })
  })
})
