// The scqubits engine's schematic document, mirroring services/schematic/scq/document.py:
//
//   { engine: 'scq', name, settings: { diag }, components: [{ id, type, x, y, rotation, mirror, params }], wires }
//
// Nothing here knows the scikit-rf or JosephsonCircuits engines. A document of those is never read as this one's.
import { docName, normalizeSheet } from './schematicDoc.js'

export const ENGINE = 'scq'

export const DEFAULT_SETTINGS = { diag: 'default' }
export const DIAG_OPTIONS = [
  { value: 'default', label: 'scqubits default' },
  { value: 'dense', label: 'Dense (SciPy eigh)' },
  { value: 'sparse', label: 'Sparse (SciPy eigsh)' },
]

/** A new, empty scqubits document called `name`. */
export function emptyDoc(name = 'schematic') {
  return { engine: ENGINE, name, settings: { ...DEFAULT_SETTINGS }, components: [], wires: [] }
}

/**
 * A stored document with anything missing filled in. An unknown diagonalization method falls back to the default.
 *
 * @param {object} raw The stored document.
 * @returns {object} A complete document. Anything that is not an object gives an empty document.
 */
export function normalizeDoc(raw) {
  const base = emptyDoc(docName(raw))
  if (!raw || typeof raw !== 'object') return base
  const isKnownDiag = DIAG_OPTIONS.some((option) => option.value === raw.settings?.diag)
  const diag = isKnownDiag ? raw.settings.diag : base.settings.diag
  return { ...base, settings: { ...base.settings, diag }, ...normalizeSheet(raw) }
}

/** Whether this engine can open `raw`: only a document that says it is a scqubits one. */
export const isOwnDoc = (raw) => Boolean(raw) && typeof raw === 'object' && raw.engine === ENGINE
