// The GDS 4 Fab source of the modules that read a layout (Modules > QCap capacitance, Modules > Meander resonator >
// From the design): which layout and cell GDS 4 Fab has open, the layer roles remembered per file, and the viewer's
// design made from the bodies of a cell (backend/services/gds_source.py).
import { wsStorage } from '../workspace/workspace.js'

// GDS 4 Fab keeps what it has open here, for this browser tab (pages/GdsFab.jsx).
export const GDSFAB_OPEN_KEY = 'qudes.gdsfab.open'
const ROLES_KEY = 'qudes.gdsSource.v1:'

/**
 * The layout and cell GDS 4 Fab has open in this browser tab.
 *
 * @returns {{id: string, cell: string|null}|null} The document id and cell, or null when nothing is open.
 */
export function readOpenGdsFab() {
  try {
    const kept = JSON.parse(sessionStorage.getItem(GDSFAB_OPEN_KEY) ?? 'null')
    return kept?.id ? { id: kept.id, cell: kept.cell ?? null } : null
  } catch {
    return null
  }
}

/**
 * The layer roles and signal strip width remembered for a GDS file.
 *
 * @param {string|null} path The file's path; a layout that was never saved has none and remembers nothing.
 * @returns {{roles: Object<string, string>, strip_um: string}} What was stored, or empty roles.
 */
export function loadGdsSettings(path) {
  const empty = { roles: {}, strip_um: '' }
  if (!path) return empty
  try {
    const kept = JSON.parse(wsStorage.getItem(ROLES_KEY + path) ?? 'null')
    if (!kept || typeof kept !== 'object') return empty
    return { roles: kept.roles && typeof kept.roles === 'object' ? kept.roles : {}, strip_um: String(kept.strip_um ?? '') }
  } catch {
    return empty
  }
}

/** Remembers the layer roles and strip width of a GDS file (nothing without a path, or without storage). */
export function saveGdsSettings(path, value) {
  if (!path) return
  try {
    wsStorage.setItem(ROLES_KEY + path, JSON.stringify(value))
  } catch {
    // Blocked storage: the roles are just not remembered.
  }
}

/**
 * The design the viewer draws, from the bodies of a cell.
 *
 * @param {object|null} summary The answer of /api/gds-source/bodies: `bbox` and `bodies`.
 * @returns {object|null} A design in um with the ground as the ground plane and every other body as a component of its
 *   own name; null without a summary.
 */
export function bodiesDesign(summary) {
  if (!summary?.bodies) return null
  const ground = summary.bodies.filter((b) => b.ground)
  const rest = summary.bodies.filter((b) => !b.ground)
  return {
    units: 'um',
    bounds: summary.bbox,
    chips: [{ name: 'main', label: 'GDS cell', bounds: summary.bbox }],
    ground: [{ chip: 'main', layer: 1, polygons: ground.flatMap((b) => b.polygons) }],
    shapes: rest.map((b, i) => ({
      id: `b${i}`, component: b.name, element: 'metal', chip: 'main', layer: 1, kind: 'polygon', polygons: b.polygons,
      lines: [], helper: false, subtract: false,
    })),
    components: rest.map((b) => ({ name: b.name, class_name: 'GdsBody', options: {} })),
  }
}
