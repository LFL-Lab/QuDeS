// Browser tabs of the app, connected or separate.
//
// Every tab is in a workspace. Tabs in the same workspace are connected. They keep their work under the same storage
// keys, they see each other's changes as they are made (the browser's storage events, relayed here as
// 'qudes:storage'), and the backend gives them the same design in Simulate.
//
// A new tab joins the main workspace, so tabs are connected unless the user keeps one separate. A separate tab gets a
// workspace of its own. Its storage keys are prefixed, its requests carry its id (X-QuDeS-Workspace) so the backend
// keeps its Simulate design apart, and it can connect to another workspace later.
//
// Which workspace a tab is in lives in sessionStorage. It survives a reload of the tab, and a duplicated tab starts in
// it. Only the work is per workspace (wsStorage). The look of the app (theme, panel sizes, and so on) stays in plain
// localStorage.

/** Id of the main workspace, which all tabs share by default. */
export const MAIN = 'main'
const TAB_KEY = 'qudes.tab.id'
const WS_KEY = 'qudes.tab.workspace'
const REGISTRY_KEY = 'qudes.workspaces' // { id: { name, created } } of the separate workspaces
const CHANNEL = 'qudes-tabs'
const ALIVE_MS = 6000 // a tab that has not said hello for this long (ms) is gone

const rand = () => Math.random().toString(36).slice(2, 10)

// Reads a sessionStorage value, making and storing one with `make` when there is none.
function session(key, make) {
  try {
    let value = sessionStorage.getItem(key)
    if (!value && make) {
      value = make()
      sessionStorage.setItem(key, value)
    }
    return value
  } catch {
    return make ? make() : null
  }
}

/** Id of this browser tab. */
export const tabId = session(TAB_KEY, () => `t${rand()}`)
let workspaceId = session(WS_KEY) || MAIN

/** Id of the workspace this tab is in. */
export const currentWorkspace = () => workspaceId

/** Whether this tab has a workspace of its own. */
export const isSeparate = () => workspaceId !== MAIN
const prefix = (ws) => (ws === MAIN ? '' : `qudes.ws.${ws}/`)
/** The storage key of `key` in workspace `ws`. The main workspace keeps the plain keys. */
export const scopedKey = (key, ws = workspaceId) => prefix(ws) + key

// --- the work of this tab's workspace ---------------------------------------------------------------------------------

/** localStorage scoped to this tab's workspace, with the same getItem, setItem and removeItem. */
export const wsStorage = {
  getItem: (key) => localStorage.getItem(scopedKey(key)),
  setItem: (key, value) => localStorage.setItem(scopedKey(key), value),
  removeItem: (key) => localStorage.removeItem(scopedKey(key)),
}

/** The keys (unprefixed) a workspace has stored. */
function keysOf(ws) {
  const keys = []
  for (let i = 0; i < localStorage.length; i++) {
    const storedKey = localStorage.key(i)
    const inWorkspace = ws === MAIN ? !storedKey.startsWith('qudes.ws.') : storedKey.startsWith(prefix(ws))
    if (inWorkspace) keys.push(ws === MAIN ? storedKey : storedKey.slice(prefix(ws).length))
  }
  return keys
}

/** Patterns of the keys that are the work, which are copied when a tab is separated. Everything else is the look of the app. */
export const WORK_KEYS = [/^qudes\.layout\.doc\./, /^qudes\.layout\.(history|clean)\./, /^qudes\.layout\.fileDir/, /^qudes\.schematic\./, /^qudes\.builder\./, /^qudes\.lom\./, /^qudes\.epr\./, /^qudes\.modules\.sourceFolder$/, /^qudes\.meanderChen\./, /^qudes\.gdsSource\./, /^qudes\.results\./, /^ansysSim\.simSettings\./]
const isWork = (key) => WORK_KEYS.some((pattern) => pattern.test(key))

// --- the separate workspaces ------------------------------------------------------------------------------------------

/** The separate workspaces, as { id: { name, created } }. */
export function workspaces() {
  try {
    return JSON.parse(localStorage.getItem(REGISTRY_KEY) || '{}')
  } catch {
    return {}
  }
}
const saveRegistry = (registry) => localStorage.setItem(REGISTRY_KEY, JSON.stringify(registry))

/** What a workspace is called in the lists. */
export const workspaceName = (ws) => (ws === MAIN ? 'Shared' : workspaces()[ws]?.name || ws)

/**
 * Renames a separate workspace. An empty name keeps the old one.
 *
 * @param {string} ws Workspace id.
 * @param {string} name The new name.
 */
export function renameWorkspace(ws, name) {
  const registry = workspaces()
  if (!registry[ws]) return
  registry[ws] = { ...registry[ws], name: name.trim() || registry[ws].name }
  saveRegistry(registry)
  announce()
}

function switchTo(ws) {
  try {
    sessionStorage.setItem(WS_KEY, ws)
  } catch {
    // No session storage, so the tab cannot remember it.
  }
  workspaceId = ws
  // Everything the pages hold was read from the old workspace, so start the tab again in the new one.
  window.location.reload()
}

/**
 * Gives this tab a workspace of its own from now on, then reloads it.
 *
 * @param {object} [options]
 * @param {boolean} [options.copy=true] Start from a copy of the current work instead of empty.
 * @param {?string} [options.name] Name of the new workspace; "Separate N" by default.
 * @returns {string} The new workspace id.
 */
export function separate({ copy = true, name = null } = {}) {
  const registry = workspaces()
  const id = `w${rand()}`
  const taken = Object.values(registry).map((w) => /^Separate ([0-9]+)$/.exec(w.name)?.[1]).filter(Boolean).map(Number)
  const count = Math.max(0, ...taken) + 1
  registry[id] = { name: name || `Separate ${count}`, created: Date.now() }
  saveRegistry(registry)
  if (copy) {
    for (const key of keysOf(workspaceId).filter(isWork)) {
      localStorage.setItem(scopedKey(key, id), localStorage.getItem(scopedKey(key)))
    }
  }
  switchTo(id)
  return id
}

/** This tab joins workspace `ws`. Its own work stays where it is, to go back to. */
export function connect(ws) {
  if (ws !== workspaceId) switchTo(ws)
}

/** Deletes a separate workspace and everything stored in it. The caller makes sure no tab is in it. */
export function forget(ws) {
  if (ws === MAIN || ws === workspaceId) return
  for (const key of keysOf(ws)) localStorage.removeItem(scopedKey(key, ws))
  const registry = workspaces()
  delete registry[ws]
  saveRegistry(registry)
  announce()
  // This tab's own lists (the Browser tabs dialog) read the registry again. announce() reaches only the other tabs.
  notify()
}

// --- the other tabs ---------------------------------------------------------------------------------------------------
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL) : null
const peers = new Map() // tab id -> { ws, page, title, seen }
const listeners = new Set()
let page = typeof location !== 'undefined' ? location.pathname : '/'

const notify = () => listeners.forEach((listener) => listener())
// The title this tab sends with its hello. The heartbeat can outlive the page's document (a test's browser
// environment is torn down while the timer still runs), so a missing document is no error.
const pageTitle = () => globalThis.document?.title ?? ''
function post(message) {
  try {
    channel?.postMessage({ ...message, tab: tabId, ws: workspaceId })
  } catch {
    // The channel is closed.
  }
}

/** Says hello to the other tabs, so they list this one with its page and title. */
export function announce() {
  post({ type: 'hello', page, title: pageTitle() })
}

/** Sets the page this tab shows, for the other tabs' lists. The router calls it. */
export function setPage(path) {
  page = path
  announce()
}
/** Tells the tabs of this workspace that something the backend keeps changed, such as 'design', the design in Simulate. */
export function broadcast(topic) {
  post({ type: 'changed', topic })
}

// What this copy of the module set up is undone by the next copy (Vite's hot reload, tests), so there is one channel
// and one set of window listeners per tab.
const timers = []
const windowListeners = []
const listen = (type, handler) => {
  window.addEventListener(type, handler)
  windowListeners.push([type, handler])
}
globalThis.__qudesWorkspaceStop?.()
globalThis.__qudesWorkspaceStop = () => {
  timers.forEach(clearInterval)
  windowListeners.forEach(([type, handler]) => window.removeEventListener(type, handler))
  try {
    channel?.close()
  } catch {
    // Closed already.
  }
}

if (channel) {
  channel.onmessage = (event) => {
    const message = event.data || {}
    if (!message.tab || message.tab === tabId) return
    if (message.type === 'hello' || message.type === 'hello-back') {
      const before = peers.get(message.tab)
      peers.set(message.tab, { ws: message.ws, page: message.page, title: message.title, seen: Date.now() })
      if (message.type === 'hello' && !before) post({ type: 'hello-back', page, title: pageTitle() })
      // The heartbeat repeats every few seconds. The lists re-render only when a tab came or moved page or workspace.
      const changed =
        !before || before.ws !== message.ws || before.page !== message.page || before.title !== message.title
      if (changed) notify()
    } else if (message.type === 'bye') {
      peers.delete(message.tab)
      notify()
    } else if (message.type === 'changed' && message.ws === workspaceId) {
      window.dispatchEvent(new CustomEvent('qudes:changed', { detail: { topic: message.topic } }))
    }
  }
  announce()
  timers.push(
    setInterval(() => {
      announce()
      const now = Date.now()
      let anyGone = false
      for (const [id, peer] of peers) {
        if (now - peer.seen > ALIVE_MS) {
          peers.delete(id)
          anyGone = true
        }
      }
      if (anyGone) notify()
    }, ALIVE_MS / 3),
  )
  listen('pagehide', () => post({ type: 'bye' }))
}

/** The other open tabs, as [{ tab, ws, page, title }]. */
export const otherTabs = () => [...peers].map(([tab, peer]) => ({ tab, ...peer }))

/**
 * Runs `fn()` whenever another tab comes, goes, or moves to another page or workspace.
 *
 * @param {function(): void} fn The listener.
 * @returns {function(): void} Removes the listener.
 */
export function onTabsChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

// A change another tab of this workspace made to the work arrives as 'qudes:storage', with the unprefixed key and the
// new value.
if (typeof window !== 'undefined') {
  listen('storage', (event) => {
    if (!event.key || event.storageArea !== localStorage) return
    const keyPrefix = prefix(workspaceId)
    const outsideWorkspace =
      workspaceId === MAIN ? event.key.startsWith('qudes.ws.') : !event.key.startsWith(keyPrefix)
    if (outsideWorkspace) return
    const key = event.key.slice(keyPrefix.length)
    window.dispatchEvent(new CustomEvent('qudes:storage', { detail: { key, value: event.newValue } }))
  })
}

/**
 * Runs `fn(value, key)` whenever another tab of this workspace stores a new value under `key`.
 *
 * @param {string|RegExp} key The unprefixed storage key, or a pattern matching it.
 * @param {function(?string, string): void} fn The listener.
 * @returns {function(): void} Removes the listener.
 */
export function onStored(key, fn) {
  const handler = (event) => {
    const changedKey = event.detail.key
    if (typeof key === 'string' ? changedKey === key : key.test(changedKey)) fn(event.detail.value, changedKey)
  }
  window.addEventListener('qudes:storage', handler)
  return () => window.removeEventListener('qudes:storage', handler)
}

/**
 * Runs `fn()` whenever another tab of this workspace says `topic` changed (see broadcast).
 *
 * @param {string} topic The topic, such as 'design'.
 * @param {function(): void} fn The listener.
 * @returns {function(): void} Removes the listener.
 */
export function onChanged(topic, fn) {
  const handler = (event) => event.detail.topic === topic && fn()
  window.addEventListener('qudes:changed', handler)
  return () => window.removeEventListener('qudes:changed', handler)
}
