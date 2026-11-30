// Each Schematic engine's document survives leaving the page (React Router unmounts it) and a browser refresh. It is
// small, so it is mirrored to localStorage under the engine's own key. Results are not kept, because the backend
// solves again when the page opens. The engine tab last used is remembered too.
import * as jc from '../utils/jcDoc.js'
import * as scq from '../utils/scqDoc.js'
import * as skrf from '../utils/skrfDoc.js'
import { wsStorage } from '../workspace/workspace.js'

const ENGINES = { skrf, jc, scq }
const KEYS = { skrf: 'qudes.schematic.skrf.doc.v1', jc: 'qudes.schematic.jc.doc.v1', scq: 'qudes.schematic.scq.doc.v1' }
const ENGINE_KEY = 'qudes.schematic.engine.v1'

function read(key) {
  try {
    const raw = wsStorage.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null // storage is unavailable or corrupt
  }
}

const usable = (doc) => doc && Array.isArray(doc.components) && Array.isArray(doc.wires)

/** The storage key of an engine's document (connected tabs watch it, workspace/workspace.js). */
export const schematicKey = (engine) => KEYS[engine]

/**
 * Loads an engine's document from storage.
 *
 * @param {'skrf'|'jc'|'scq'} engine The Schematic engine.
 * @returns {object} The stored document brought to the current format, or an empty one.
 */
export function loadSchematicDoc(engine) {
  const { normalizeDoc, emptyDoc, isOwnDoc } = ENGINES[engine]
  const own = read(KEYS[engine])
  if (usable(own) && isOwnDoc(own)) return normalizeDoc(own)
  return emptyDoc()
}

/**
 * Saves an engine's document to storage.
 *
 * @param {'skrf'|'jc'|'scq'} engine The Schematic engine.
 * @param {object} doc The document.
 */
export function persistSchematicDoc(engine, doc) {
  try {
    wsStorage.setItem(KEYS[engine], JSON.stringify(doc))
  } catch {
    // Private mode and the like: the schematic just will not survive a refresh.
  }
}

/**
 * The engine tab last used.
 *
 * @returns {'skrf'|'jc'|'scq'} The remembered engine, 'skrf' when none is remembered.
 */
export function loadEngine() {
  try {
    const stored = wsStorage.getItem(ENGINE_KEY)
    return Object.hasOwn(KEYS, stored) ? stored : 'skrf' // not `in`: 'toString' and the like are no engine
  } catch {
    return 'skrf'
  }
}

/**
 * Remembers the engine tab last used.
 *
 * @param {'skrf'|'jc'|'scq'} engine The Schematic engine.
 */
export function persistEngine(engine) {
  try {
    wsStorage.setItem(ENGINE_KEY, engine)
  } catch {
    // The choice is simply not remembered.
  }
}

/** The storage key of each engine's document. */
export const STORAGE_KEYS = KEYS

// The engine's document as last saved or opened (JSON; null means never saved) is kept next to the document itself, so
// that coming back to the page still knows what is unsaved.
const savedKey = (engine) => `${KEYS[engine]}.saved`

/**
 * Loads the JSON of the engine's document as last saved or opened.
 *
 * @param {'skrf'|'jc'|'scq'} engine The Schematic engine.
 * @returns {?string} The JSON text, or null when never saved.
 */
export function loadSavedJson(engine) {
  try {
    return wsStorage.getItem(savedKey(engine))
  } catch {
    return null
  }
}

/**
 * Remembers the JSON of the engine's document as last saved or opened.
 *
 * @param {'skrf'|'jc'|'scq'} engine The Schematic engine.
 * @param {?string} json The JSON text, or null to forget it.
 */
export function persistSavedJson(engine, json) {
  try {
    if (json === null) wsStorage.removeItem(savedKey(engine))
    else wsStorage.setItem(savedKey(engine), json)
  } catch {
    // Storage is unavailable, so only this visit knows.
  }
}
