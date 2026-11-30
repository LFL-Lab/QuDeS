// Which tutorials the user has finished, and which tour was running, kept in the browser so a page reload does not
// lose either.
const DONE_KEY = 'tutorials.completed'
const ACTIVE_KEY = 'tutorials.active'
const PANEL_KEY = 'tutorials.panelOpen'

function read(store, key, fallback) {
  try {
    const raw = store.getItem(key)
    return raw == null ? fallback : JSON.parse(raw)
  } catch {
    return fallback
  }
}

function write(store, key, value) {
  try {
    if (value == null) store.removeItem(key)
    else store.setItem(key, JSON.stringify(value))
  } catch {
    // Private mode or a full quota: progress just is not remembered.
  }
}

/** The ids of the finished tutorials, as a Set. */
export const loadCompleted = () => new Set(read(localStorage, DONE_KEY, []))

/** Remembers the ids of the finished tutorials (a Set). */
export const saveCompleted = (completed) => write(localStorage, DONE_KEY, [...completed])

/** The guided tour in progress as { id, index }, or null. It is kept per tab, so a reload resumes it. */
export const loadActive = () => read(sessionStorage, ACTIVE_KEY, null)

/** Remembers the guided tour in progress as { id, index }, or forgets it when null. */
export const saveActive = (active) => write(sessionStorage, ACTIVE_KEY, active)

/** Whether the tutorials panel was left open. */
export const loadPanelOpen = () => read(localStorage, PANEL_KEY, false)

/** Remembers whether the tutorials panel is open. */
export const savePanelOpen = (open) => write(localStorage, PANEL_KEY, open)
