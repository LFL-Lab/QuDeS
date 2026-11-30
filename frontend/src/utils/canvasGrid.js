// The Design canvas's grid, drawn under the chip, snapped to, or both.
//
// The spacing can be any length (20 nm, 10 um, 0.1 mm), typed in the chosen unit. The document's lengths are mm. A grid
// too fine to see at the current zoom is drawn at a coarser multiple of the spacing (1, 2, 5 x 10^n), so the lines are
// never less than a few pixels apart. Snapping always uses the spacing itself.

// mm per unit.
export const GRID_UNITS = { nm: 1e-6, um: 1e-3, mm: 1 }

const KEY = 'qudes.layout.grid.v1'
// A hidden 1 um grid: a plain starting point, changed in the View panel.
const DEFAULT = { show: false, snap: false, spacing: 0.001, unit: 'um', locked: false }
// Drawn lines are never closer than this many pixels.
const MIN_PX = 8
// At most this many lines in each direction.
const MAX_LINES = 400
// Coarsening factors applied in turn: 1, 2, 5, 10, 20, 50 ... times the spacing.
const COARSEN_FACTORS = [2, 2.5, 2]
// Upper bound on coarsening steps, so a degenerate scale cannot loop forever.
const MAX_COARSEN_STEPS = 60

/**
 * The grid settings remembered in localStorage.
 *
 * @returns {{show: boolean, snap: boolean, spacing: number, unit: string, locked: boolean}} The settings, or the
 *   default 1 um grid when nothing valid is stored. `spacing` is in mm.
 */
export function loadGrid() {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (stored && stored.spacing > 0 && GRID_UNITS[stored.unit]) {
      return {
        show: Boolean(stored.show),
        snap: Boolean(stored.snap),
        spacing: stored.spacing,
        unit: stored.unit,
        locked: Boolean(stored.locked),
      }
    }
  } catch {
    // Unreadable: fall back to the default.
  }
  return { ...DEFAULT }
}

/**
 * Remembers the grid settings in localStorage. Does nothing when storage is unavailable.
 *
 * @param {object} g The settings from `loadGrid`.
 */
export function persistGrid(g) {
  try {
    localStorage.setItem(KEY, JSON.stringify(g))
  } catch {
    // Storage unavailable: not remembered.
  }
}

/**
 * Whether every point of the grid at spacing `from` is still a grid point at spacing `to`.
 *
 * That holds when `to` divides `from` a whole number of times (10 to 5, 5 to 1). Otherwise the grid shifts and
 * whatever snaps from then on lands on other points.
 *
 * @param {number} from The old spacing (mm).
 * @param {number} to The new spacing (mm).
 * @returns {boolean} True when the old points are kept, or when either spacing is not positive.
 */
export function keepsGridPoints(from, to) {
  if (!(from > 0) || !(to > 0)) return true
  const ratio = from / to
  return ratio >= 1 - 1e-9 && Math.abs(ratio - Math.round(ratio)) < 1e-6 * Math.max(1, ratio)
}

/** `v` moved to the nearest grid point of spacing `g` mm, rounded to 1e-9 mm to drop float dust. */
export const onGridValue = (v, g) => Math.round((Math.round(v / g) * g) * 1e9) / 1e9

/** The spacing as typed in its unit, e.g. '20' for 20 nm. */
export const spacingText = ({ spacing, unit }) => String(Math.round((spacing / GRID_UNITS[unit]) * 1e6) / 1e6)

/**
 * A length in the unit that reads best.
 *
 * @param {number} mm The length (mm).
 * @returns {string} E.g. '20 nm', '20 µm', '1.5 mm'.
 */
export function lengthLabel(mm) {
  let unit = ['nm', 1e-6]
  if (mm >= 1) unit = ['mm', 1]
  else if (mm >= 1e-3) unit = ['µm', 1e-3]
  return `${Math.round((mm / unit[1]) * 1000) / 1000} ${unit[0]}`
}

/**
 * The grid lines in view, in screen pixels.
 *
 * @param {number} spacing The grid spacing (mm).
 * @param {{cx: number, cy: number, scale: number}} cam The canvas camera: view center (mm) and px per mm.
 * @param {{w: number, h: number}} size The canvas size (px).
 * @param {number} [mx=1] -1 when the view is mirrored in x.
 * @returns {{d: string, step: number, label: string}} An SVG path, the distance between drawn lines (mm) and that
 *   distance as a label.
 */
export function gridLines(spacing, cam, size, mx = 1) {
  if (!(spacing > 0) || !(cam.scale > 0)) return { d: '', step: spacing, label: '' }
  let step = spacing
  for (let i = 0; step * cam.scale < MIN_PX && i < MAX_COARSEN_STEPS; i++) step *= COARSEN_FACTORS[i % 3]

  // The view in world coordinates, with x taken through the mirror.
  const viewX0 = cam.cx - size.w / 2 / cam.scale
  const viewX1 = cam.cx + size.w / 2 / cam.scale
  const y0 = cam.cy - size.h / 2 / cam.scale
  const y1 = cam.cy + size.h / 2 / cam.scale
  const [x0, x1] = mx < 0 ? [-viewX1, -viewX0] : [viewX0, viewX1]

  const parts = []
  const firstIndex = (a) => Math.ceil(a / step - 1e-9)
  for (let i = firstIndex(x0), n = 0; i * step <= x1 + 1e-12 && n < MAX_LINES; i++, n++) {
    const screenX = (mx * i * step - cam.cx) * cam.scale + size.w / 2
    parts.push(`M${screenX.toFixed(1)} 0V${size.h}`)
  }
  for (let j = firstIndex(y0), n = 0; j * step <= y1 + 1e-12 && n < MAX_LINES; j++, n++) {
    const screenY = size.h / 2 - (j * step - cam.cy) * cam.scale
    parts.push(`M0 ${screenY.toFixed(1)}H${size.w}`)
  }
  return { d: parts.join(''), step, label: lengthLabel(step) }
}
