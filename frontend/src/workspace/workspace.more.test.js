import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Browser tabs (workspace/workspace.js), the less common paths. The basic model is in workspace.test.js:
//   - every tab is in a workspace; 'main' (named "Shared") keeps the plain localStorage keys, a separate workspace
//     prefixes them with `qudes.ws.<id>/` and is listed in the registry `qudes.workspaces` ({ id: { name, created } });
//   - which workspace a tab is in, and the tab's id, live in sessionStorage (they survive a reload);
//   - tabs find each other over the BroadcastChannel 'qudes-tabs': a tab says 'hello' when it starts and every 2 s,
//     answers a newcomer's first 'hello' with 'hello-back', says 'bye' on pagehide, and forgets a peer it has not
//     heard from for 6 s;
//   - another tab's storage writes reach this tab as 'qudes:storage' events (unprefixed key), and broadcast(topic)
//     reaches the tabs of the same workspace as 'qudes:changed'.
// Here: the registry edge cases, the channel messages this tab sends, the 6 s timeout, unsubscribing and the
// "no sessionStorage" / closed-channel fallbacks.

let ws
const fresh = async () => {
  vi.resetModules()
  ws = await import('./workspace.js')
  return ws
}

let heard
let other
beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, pathname: '/design', reload: vi.fn() } })
  heard = []
  other = new BroadcastChannel('qudes-tabs')
  other.onmessage = (e) => heard.push(e.data)
  await fresh()
})
afterEach(() => {
  other.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the workspace registry', () => {
  it('a corrupt registry reads as no separate workspaces', () => {
    localStorage.setItem('qudes.workspaces', '{not json')
    expect(ws.workspaces()).toEqual({})
  })

  it('the main workspace is called "Shared"; an unknown one shows its id', () => {
    expect(ws.workspaceName('main')).toBe('Shared')
    expect(ws.workspaceName('wnobody')).toBe('wnobody')
  })

  it('renaming an unknown workspace does nothing; a blank name keeps the old one; the name is trimmed', () => {
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wa: { name: 'Trial', created: 1 } }))
    ws.renameWorkspace('wzz', 'X')
    expect(ws.workspaces()).toEqual({ wa: { name: 'Trial', created: 1 } })
    ws.renameWorkspace('wa', '   ')
    expect(ws.workspaceName('wa')).toBe('Trial')
    ws.renameWorkspace('wa', '  Flip chip  ')
    expect(ws.workspaces().wa).toEqual({ name: 'Flip chip', created: 1 })
  })

  it('separate() numbers new workspaces after the highest Separate N, or takes the given name', () => {
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wa: { name: 'A', created: 1 } }))
    const id = ws.separate({ copy: false })
    expect(id).toMatch(/^w[a-z0-9]+$/)
    expect(ws.workspaces()[id].name).toBe('Separate 1')
    expect(sessionStorage.getItem('qudes.tab.workspace')).toBe(id)
    const named = ws.separate({ copy: false, name: 'Mine' })
    expect(ws.workspaces()[named].name).toBe('Mine')
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wa: { name: 'Separate 1' }, wc: { name: 'Separate 3' } }))
    const fourth = ws.separate({ copy: false })
    expect(ws.workspaces()[fourth].name).toBe('Separate 4')
  })

  it('separate() copies only the work keys (layout doc, history and saved marker, builder, lom, epr, source folder, results, meander, GDS source layer roles, sim settings)', () => {
    const work = ['qudes.layout.doc.v1', 'qudes.layout.history.v1', 'qudes.layout.clean.v1', 'qudes.layout.fileDir', 'qudes.builder.x', 'qudes.lom.y', 'qudes.epr.modulePath', 'qudes.modules.sourceFolder', 'qudes.results.z', 'qudes.meanderChen.v1', 'qudes.gdsSource.v1:D:/chips/pads.gds', 'ansysSim.simSettings.v1:/some/script.py']
    for (const k of work) localStorage.setItem(k, k)
    localStorage.setItem('qudes.sidebar.width', '200')
    localStorage.setItem('qudes.ws.wold/qudes.layout.doc.v1', 'other workspace') // not the main workspace's
    const id = ws.separate()
    for (const k of work) expect(localStorage.getItem(`qudes.ws.${id}/${k}`)).toBe(k)
    expect(localStorage.getItem(`qudes.ws.${id}/qudes.sidebar.width`)).toBeNull()
    expect(localStorage.getItem(`qudes.ws.${id}/qudes.ws.wold/qudes.layout.doc.v1`)).toBeNull()
  })

  it('connecting to the workspace the tab is already in does not reload it', () => {
    ws.connect('main')
    expect(window.location.reload).not.toHaveBeenCalled()
  })

  it('forget() never deletes the workspace this tab is in', async () => {
    const id = ws.separate({ copy: false })
    await fresh()
    ws.wsStorage.setItem('k', 'v')
    ws.forget(id)
    expect(localStorage.getItem(`qudes.ws.${id}/k`)).toBe('v')
    expect(ws.workspaces()[id]).toBeDefined()
    expect(ws.scopedKey('k')).toBe(`qudes.ws.${id}/k`)
    expect(ws.scopedKey('k', 'main')).toBe('k')
    ws.wsStorage.removeItem('k')
    expect(ws.wsStorage.getItem('k')).toBeNull()
  })
})

describe('without sessionStorage (blocked by the browser)', () => {
  it('the tab still gets an id and starts in the main workspace; separating still reloads into the new one', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (k) {
      if (this === sessionStorage) throw new Error('blocked')
      return Object.prototype.hasOwnProperty.call(this, k) ? this[k] : null
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (k, v) {
      if (this === sessionStorage) throw new Error('blocked')
      this[k] = String(v)
    })
    await fresh()
    expect(ws.tabId).toMatch(/^t[a-z0-9]+$/)
    expect(ws.currentWorkspace()).toBe('main')
    const id = ws.separate({ copy: false })
    expect(ws.currentWorkspace()).toBe(id)
    expect(window.location.reload).toHaveBeenCalled()
  })
})

describe('messages to the other tabs', () => {
  it('a new tab says hello with its page and workspace', async () => {
    await vi.waitFor(() => expect(heard).toContainEqual(expect.objectContaining({ type: 'hello', tab: ws.tabId, ws: 'main', page: '/design' })))
  })

  it('setPage tells the others the new page; broadcast sends a "changed" topic; pagehide says bye', async () => {
    ws.setPage('/simulate')
    ws.broadcast('design')
    window.dispatchEvent(new Event('pagehide'))
    await vi.waitFor(() => {
      expect(heard).toContainEqual(expect.objectContaining({ type: 'hello', page: '/simulate' }))
      expect(heard).toContainEqual(expect.objectContaining({ type: 'changed', topic: 'design', ws: 'main', tab: ws.tabId }))
      expect(heard).toContainEqual(expect.objectContaining({ type: 'bye', tab: ws.tabId }))
    })
  })

  it('a newcomer\'s first hello is answered once with hello-back; a repeated hello and own messages are not', async () => {
    await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0))
    heard.length = 0
    other.postMessage({ type: 'hello', tab: 'tNew', ws: 'main', page: '/', title: '' })
    await vi.waitFor(() => expect(heard.filter((m) => m.type === 'hello-back')).toHaveLength(1))
    other.postMessage({ type: 'hello', tab: 'tNew', ws: 'main', page: '/lom', title: '' })
    other.postMessage({ type: 'hello', tab: ws.tabId, ws: 'main', page: '/x', title: '' }) // an echo of itself
    other.postMessage({ nothing: true })
    await vi.waitFor(() => expect(ws.otherTabs()).toEqual([expect.objectContaining({ tab: 'tNew', page: '/lom' })]))
    expect(heard.filter((m) => m.type === 'hello-back')).toHaveLength(1)
  })

  it('a closed channel does not throw: posting is silently skipped', () => {
    globalThis.__qudesWorkspaceStop() // closes this copy's channel
    globalThis.__qudesWorkspaceStop() // closing twice is fine too
    expect(() => ws.broadcast('design')).not.toThrow()
  })

  it('onTabsChange returns an unsubscribe function', async () => {
    const fn = vi.fn()
    const off = ws.onTabsChange(fn)
    off()
    other.postMessage({ type: 'hello', tab: 'tX', ws: 'main', page: '/', title: '' })
    await vi.waitFor(() => expect(ws.otherTabs()).toHaveLength(1))
    expect(fn).not.toHaveBeenCalled()
  })
})

describe('a tab that went quiet', () => {
  it('is dropped (and listeners told) once it has not said hello for more than 6 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    await fresh()
    const changed = vi.fn()
    ws.onTabsChange(changed)
    other.postMessage({ type: 'hello', tab: 'tQuiet', ws: 'main', page: '/', title: '' })
    await vi.waitFor(() => expect(ws.otherTabs()).toHaveLength(1))
    changed.mockClear()
    vi.advanceTimersByTime(4000) // two sweeps: still within 6 s
    expect(ws.otherTabs()).toHaveLength(1)
    expect(changed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(4000) // 8 s: gone
    expect(ws.otherTabs()).toEqual([])
    expect(changed).toHaveBeenCalledTimes(1)
  })
})

describe('storage events from other tabs', () => {
  it('events without a key (a storage clear) or from sessionStorage are ignored', () => {
    const seen = vi.fn()
    ws.onStored(/.*/, seen)
    window.dispatchEvent(new StorageEvent('storage', { key: null, storageArea: localStorage }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.layout.doc.v1', newValue: 'x', storageArea: sessionStorage }))
    expect(seen).not.toHaveBeenCalled()
  })

  it('onStored with a RegExp passes the value and the unprefixed key; its return value unsubscribes', () => {
    const seen = vi.fn()
    const off = ws.onStored(/^qudes\.layout\./, seen)
    window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.layout.doc.v2', newValue: '{"a":1}', storageArea: localStorage }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.lom.x', newValue: '1', storageArea: localStorage }))
    expect(seen).toHaveBeenCalledTimes(1)
    expect(seen).toHaveBeenCalledWith('{"a":1}', 'qudes.layout.doc.v2')
    off()
    window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.layout.doc.v2', newValue: '2', storageArea: localStorage }))
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('in a separate workspace only its own prefixed keys come through, unprefixed', async () => {
    const id = ws.separate({ copy: false })
    await fresh()
    const seen = vi.fn()
    ws.onStored('qudes.layout.doc.v1', seen)
    window.dispatchEvent(new StorageEvent('storage', { key: 'qudes.layout.doc.v1', newValue: 'main', storageArea: localStorage }))
    window.dispatchEvent(new StorageEvent('storage', { key: `qudes.ws.${id}/qudes.layout.doc.v1`, newValue: 'mine', storageArea: localStorage }))
    expect(seen.mock.calls).toEqual([['mine', 'qudes.layout.doc.v1']])
  })
})
