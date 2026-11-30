import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Browser tabs (workspace/workspace.js): connected tabs share one workspace - the plain storage keys, each other's changes
// as they are made; a tab kept separate has its own (prefixed keys, its id on every request) and can connect again.

let ws
const fresh = async () => {
  vi.resetModules()
  ws = await import('./workspace.js')
  return ws
}

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, pathname: '/schematic', reload: vi.fn() } })
  await fresh()
})
afterEach(() => vi.restoreAllMocks())

describe('a tab', () => {
  it('starts connected: its work is under the plain keys', () => {
    expect(ws.currentWorkspace()).toBe('main')
    expect(ws.isSeparate()).toBe(false)
    ws.wsStorage.setItem('qudes.layout.doc.v1', '{"a":1}')
    expect(localStorage.getItem('qudes.layout.doc.v1')).toBe('{"a":1}')
    expect(ws.tabId).toMatch(/^t/)
  })

  it('kept separate, it gets a workspace of its own with a copy of the work (not of the look of the app), and keeps it on a reload', async () => {
    localStorage.setItem('qudes.layout.doc.v1', '{"a":1}')
    localStorage.setItem('qudes.schematic.skrf.doc.v1', '{"s":1}')
    localStorage.setItem('theme', 'dark')
    const id = ws.separate({ copy: true })
    expect(window.location.reload).toHaveBeenCalled()
    expect(localStorage.getItem(`qudes.ws.${id}/qudes.layout.doc.v1`)).toBe('{"a":1}')
    expect(localStorage.getItem(`qudes.ws.${id}/qudes.schematic.skrf.doc.v1`)).toBe('{"s":1}')
    expect(localStorage.getItem(`qudes.ws.${id}/theme`)).toBeNull()
    expect(ws.workspaces()[id].name).toBe('Separate 1')
    await fresh() // the reload
    expect(ws.currentWorkspace()).toBe(id)
    ws.wsStorage.setItem('qudes.layout.doc.v1', '{"a":2}')
    expect(localStorage.getItem('qudes.layout.doc.v1')).toBe('{"a":1}') // the connected tabs' work is not touched
    expect(ws.workspaceName(id)).toBe('Separate 1')
    ws.renameWorkspace(id, 'Flip chip trial')
    expect(ws.workspaceName(id)).toBe('Flip chip trial')
  })

  it('started empty, the separate workspace has none of the work', () => {
    localStorage.setItem('qudes.layout.doc.v1', '{"a":1}')
    const id = ws.separate({ copy: false })
    expect(localStorage.getItem(`qudes.ws.${id}/qudes.layout.doc.v1`)).toBeNull()
  })

  it('connects to another workspace; separate work with no tab in it can be deleted', async () => {
    const id = ws.separate({ copy: false })
    await fresh()
    ws.wsStorage.setItem('qudes.layout.doc.v1', '{"b":1}')
    ws.connect('main')
    await fresh()
    expect(ws.currentWorkspace()).toBe('main')
    ws.forget(id)
    expect(localStorage.getItem(`qudes.ws.${id}/qudes.layout.doc.v1`)).toBeNull()
    expect(ws.workspaces()[id]).toBeUndefined()
    ws.forget('main') // never
    expect(ws.currentWorkspace()).toBe('main')
  })
})

describe('connected tabs', () => {
  it('hear about a change of the work made in another tab of their workspace, not of another workspace', () => {
    const seen = []
    ws.onStored('qudes.layout.doc.v1', (value) => seen.push(value))
    window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.layout.doc.v1', newValue: '{"x":1}', storageArea: localStorage }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.ws.wother/qudes.layout.doc.v1', newValue: '{"y":1}', storageArea: localStorage }))
    expect(seen).toEqual(['{"x":1}'])
  })

  it('see the other tabs, with their page', async () => {
    const other = new BroadcastChannel('qudes-tabs')
    const changed = vi.fn()
    ws.onTabsChange(changed)
    other.postMessage({ type: 'hello', tab: 'tOther', ws: 'main', page: '/simulate', title: '' })
    await vi.waitFor(() => expect(ws.otherTabs()).toEqual([expect.objectContaining({ tab: 'tOther', ws: 'main', page: '/simulate' })]))
    other.postMessage({ type: 'bye', tab: 'tOther' })
    await vi.waitFor(() => expect(ws.otherTabs()).toEqual([]))
    other.close()
  })

  it('are told when the design in Simulate changed, only within their workspace', async () => {
    const other = new BroadcastChannel('qudes-tabs')
    const hit = vi.fn()
    ws.onChanged('design', hit)
    other.postMessage({ type: 'changed', topic: 'design', tab: 'tOther', ws: 'wsomewhere' })
    other.postMessage({ type: 'changed', topic: 'design', tab: 'tOther', ws: 'main' })
    await vi.waitFor(() => expect(hit).toHaveBeenCalledTimes(1))
    other.close()
  })
})
