// The JosephsonCircuits engine's schematic document, mirroring services/schematic/jc/document.py:
//
//   { engine: 'jc', name, hb, components: [{ id, type, x, y, rotation, mirror, params }], wires }
//
// Nothing here knows the scikit-rf engine. A document of that engine is never read as this one's.
import { DEFAULT_HB, normalizeHb } from './harmonicBalance.js'
import { docName, normalizeSheet } from './schematicDoc.js'

export const ENGINE = 'jc'

/** A new, empty JosephsonCircuits document called `name`. */
export function emptyDoc(name = 'schematic') {
  return { engine: ENGINE, name, hb: normalizeHb(DEFAULT_HB), components: [], wires: [] }
}

/**
 * A stored document with anything missing filled in.
 *
 * @param {object} raw The stored document.
 * @returns {object} A complete document. Anything that is not an object gives an empty document.
 */
export function normalizeDoc(raw) {
  const base = emptyDoc(docName(raw))
  if (!raw || typeof raw !== 'object') return base
  return { ...base, hb: normalizeHb(raw.hb), ...normalizeSheet(raw) }
}

/** Whether this engine can open `raw`: only a document that says it is a JosephsonCircuits one. */
export const isOwnDoc = (raw) => Boolean(raw) && typeof raw === 'object' && raw.engine === ENGINE
