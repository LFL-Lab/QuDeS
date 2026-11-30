// The Design tab's document survives leaving the page (React Router unmounts it) and a browser refresh. It is small,
// so it is mirrored to the browser's storage of this tab's workspace. The build result is not kept, because the
// backend rebuilds it from the document when the page opens.
import { emptyDoc } from '../utils/layoutDoc.js'
import { wsStorage } from '../workspace/workspace.js'

const STORAGE_KEY = 'qudes.layout.doc.v1'

/**
 * Loads the Design tab's document from storage.
 *
 * @returns {object} The stored document, or an empty one when none is stored or it is corrupt.
 */
export function loadLayoutDoc() {
  try {
    const raw = wsStorage.getItem(STORAGE_KEY)
    const doc = raw ? JSON.parse(raw) : null
    if (doc && Array.isArray(doc.instances) && Array.isArray(doc.connections) && doc.tool) {
      return { ...emptyDoc(doc.tool, doc.name), ...doc }
    }
  } catch {
    // Storage is unavailable or corrupt, so start empty.
  }
  return emptyDoc()
}

/**
 * Saves the Design tab's document to storage.
 *
 * @param {object} doc The document.
 */
export function persistLayoutDoc(doc) {
  try {
    wsStorage.setItem(STORAGE_KEY, JSON.stringify(doc))
  } catch {
    // Private mode and the like: the design just will not survive a refresh.
  }
}

// The Design tab's History (undo, redo and the list of changes) is kept too. It holds the steps with the fingerprint
// of the design they lead to (utils/docHistory.js), so a refresh keeps them and they are dropped when the stored
// design is another one.
const HISTORY_KEY = 'qudes.layout.history.v1'

/**
 * Loads the Design tab's history from storage.
 *
 * @returns {?{steps: Array, undone: Array}} The stored history, or null when none is stored or it is malformed.
 */
export function loadLayoutHistory() {
  try {
    const raw = wsStorage.getItem(HISTORY_KEY)
    const stored = raw ? JSON.parse(raw) : null
    return stored && Array.isArray(stored.steps) && Array.isArray(stored.undone) ? stored : null
  } catch {
    return null
  }
}

/**
 * Saves the Design tab's history to storage.
 *
 * @param {?object} history The history, or a falsy value to remove the stored one.
 */
export function persistLayoutHistory(history) {
  try {
    if (history) wsStorage.setItem(HISTORY_KEY, JSON.stringify(history))
    else wsStorage.removeItem(HISTORY_KEY)
  } catch {
    // Too big for the storage, or no storage: the history just will not survive a refresh.
  }
}
