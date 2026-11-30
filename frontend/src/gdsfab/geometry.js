/**
 * Pure helpers for the GDS 4 Fab canvas: bounding boxes, hit testing, box selection, snapping and the view transform.
 *
 * World coordinates are in um with y pointing up. The canvas flips y when it draws.
 */

import { distToSegment, niceStep, pointInPolygon } from '../utils/plane.js'

export { pointInPolygon }

// Width of one text character as a fraction of the text size, for a text's box and hit area.
const CHAR_WIDTH = 0.6
// Smallest box side used by fitTransform (um), so a point or a line still gets a finite zoom.
const MIN_BOX_SIDE = 1e-6
// Zoom limits (px per um).
const MIN_SCALE = 1e-4
const MAX_SCALE = 1e6

/**
 * Returns the bounding box of points.
 *
 * @param {number[][]} pts The points.
 * @returns {number[]|null} [x0, y0, x1, y1], or null when there are no points.
 */
export function bboxOfPoints(pts) {
  if (!pts || !pts.length) return null
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const [x, y] of pts) {
    if (x < x0) x0 = x
    if (y < y0) y0 = y
    if (x > x1) x1 = x
    if (y > y1) y1 = y
  }
  return [x0, y0, x1, y1]
}

/**
 * Returns the box around two boxes, either of which may be null.
 *
 * @param {number[]|null} a
 * @param {number[]|null} b
 * @returns {number[]|null}
 */
export function unionBox(a, b) {
  if (!a) return b
  if (!b) return a
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]
}

/**
 * Tells whether two boxes overlap or touch.
 *
 * @param {number[]} a
 * @param {number[]} b
 * @returns {boolean}
 */
export function boxesIntersect(a, b) {
  return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]
}

// A text is drawn and picked at least 1 um high.
const textSize = (s) => Math.max(s.size || 1, 1)

/**
 * Returns the box of one drawn shape. A text is a point plus a little room for its string.
 *
 * @param {object} s The shape: a polygon with `hull`, or a text (k 'text') with x, y, size and text.
 * @returns {number[]|null}
 */
export function shapeBox(s) {
  if (s.k === 'text') {
    const size = textSize(s)
    const width = size * CHAR_WIDTH * (s.text || '').length
    return [s.x, s.y, s.x + width, s.y + size]
  }
  return bboxOfPoints(s.hull)
}

export { distToSegment }

function nearOutline(p, pts, tol) {
  for (let i = 0; i < pts.length; i++) {
    if (distToSegment(p, pts[i], pts[(i + 1) % pts.length]) <= tol) return true
  }
  return false
}

/**
 * Tells whether a point hits a shape.
 *
 * An area is hit inside, but not in a hole. A text is hit near its anchor.
 *
 * @param {number[]} p The point (um).
 * @param {object} s The shape.
 * @param {number} [tol] A distance (um), usually a few screen pixels, so thin shapes can still be picked.
 * @returns {boolean}
 */
export function hitsShape(p, s, tol = 0) {
  if (s.k === 'text') return Math.hypot(p[0] - s.x, p[1] - s.y) <= Math.max(tol, textSize(s) * CHAR_WIDTH)
  if (pointInPolygon(p, s.hull) && !(s.holes || []).some((hole) => pointInPolygon(p, hole))) return true
  return tol > 0 && nearOutline(p, s.hull, tol)
}

/**
 * Finds the topmost selectable thing at a point.
 *
 * Shapes are tested by their outline and instances by their bounding box. Shapes on hidden layers cannot be picked.
 *
 * @param {object} view The cell view: shapes by layer key, and instances.
 * @param {object} visible Layer visibility by key, such as { '1/0': true }.
 * @param {number[]} p The point (um).
 * @param {number} [tol] Pick tolerance (um).
 * @returns {{layer: string, i: number}|{inst: number}|null}
 */
export function pickAt(view, visible, p, tol = 0) {
  const keys = Object.keys(view.shapes || {})
  for (let k = keys.length - 1; k >= 0; k--) {
    const key = keys[k]
    if (visible[key] === false) continue
    const list = view.shapes[key]
    for (let n = list.length - 1; n >= 0; n--) {
      if (hitsShape(p, list[n], tol)) return { layer: key, i: list[n].i }
    }
  }
  const instances = view.instances || []
  for (let n = instances.length - 1; n >= 0; n--) {
    const box = instances[n].bbox
    if (box && p[0] >= box[0] - tol && p[0] <= box[2] + tol && p[1] >= box[1] - tol && p[1] <= box[3] + tol) {
      return { inst: instances[n].i }
    }
  }
  return null
}

/**
 * Returns everything whose box touches a rectangle.
 *
 * @param {object} view The cell view.
 * @param {object} visible Layer visibility by key.
 * @param {number[]} a One corner of the rectangle (um).
 * @param {number[]} b The opposite corner, in any order.
 * @returns {Array<{layer: string, i: number}|{inst: number}>}
 */
export function pickInBox(view, visible, a, b) {
  const box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]
  const picked = []
  for (const [key, list] of Object.entries(view.shapes || {})) {
    if (visible[key] === false) continue
    for (const shape of list) {
      const shapeBounds = shapeBox(shape)
      if (shapeBounds && boxesIntersect(shapeBounds, box)) picked.push({ layer: key, i: shape.i })
    }
  }
  for (const inst of view.instances || []) {
    if (inst.bbox && boxesIntersect(inst.bbox, box)) picked.push({ inst: inst.i })
  }
  return picked
}

/** Tells whether two selection items are the same instance or the same shape. */
export const sameItem = (a, b) => (a.inst !== undefined ? a.inst === b.inst : a.layer === b.layer && a.i === b.i)

/** Tells whether an item is in the selection. */
export const isSelected = (sel, item) => sel.some((s) => sameItem(s, item))

/**
 * Shift-click: adds the item, or takes it out when it is already selected.
 *
 * @param {object[]} sel The selection.
 * @param {object} item The clicked item.
 * @returns {object[]} The new selection.
 */
export function toggleItem(sel, item) {
  if (isSelected(sel, item)) return sel.filter((s) => !sameItem(s, item))
  return [...sel, item]
}

/**
 * Snaps a value to a grid.
 *
 * @param {number} v The value.
 * @param {number} grid The grid step; 0 or less means no snapping.
 * @returns {number}
 */
export function snapTo(v, grid) {
  return grid > 0 ? Math.round(v / grid) * grid : v
}

/**
 * Returns the bounding box of the selection, for "zoom to selection" and the properties line.
 *
 * @param {object} view The cell view.
 * @param {object[]} sel The selection.
 * @returns {number[]|null}
 */
export function selectionBox(view, sel) {
  let box = null
  for (const item of sel) {
    if (item.inst !== undefined) {
      const inst = (view.instances || []).find((x) => x.i === item.inst)
      if (inst?.bbox) box = unionBox(box, inst.bbox)
    } else {
      const shape = (view.shapes?.[item.layer] || []).find((x) => x.i === item.i)
      if (shape) box = unionBox(box, shapeBox(shape))
    }
  }
  return box
}

/**
 * Returns the view transform that fits a box into a canvas.
 *
 * @param {number[]|null} box The box to show (um).
 * @param {number} w The canvas width (px).
 * @param {number} h The canvas height (px).
 * @param {number} [pad] The margin around the box (px).
 * @returns {{scale: number, ox: number, oy: number}} px per um, and the px position of the world origin.
 */
export function fitTransform(box, w, h, pad = 24) {
  if (!box || w <= 0 || h <= 0) return { scale: 10, ox: w / 2, oy: h / 2 }
  const boxWidth = Math.max(box[2] - box[0], MIN_BOX_SIDE)
  const boxHeight = Math.max(box[3] - box[1], MIN_BOX_SIDE)
  const scale = Math.max(1e-6, Math.min((w - 2 * pad) / boxWidth, (h - 2 * pad) / boxHeight))
  const centerX = (box[0] + box[2]) / 2
  const centerY = (box[1] + box[3]) / 2
  return { scale, ox: w / 2 - centerX * scale, oy: h / 2 + centerY * scale }
}

/** Converts world coordinates (um) to canvas pixels. */
export const toScreen = (t, x, y) => [x * t.scale + t.ox, -y * t.scale + t.oy]
/** Converts canvas pixels to world coordinates (um). */
export const toWorld = (t, px, py) => [(px - t.ox) / t.scale, -(py - t.oy) / t.scale]

/**
 * Zooms about a screen point, so the cursor stays over the same world point.
 *
 * @param {object} t The view transform.
 * @param {number} px The cursor's x (px).
 * @param {number} py The cursor's y (px).
 * @param {number} factor The zoom factor.
 * @returns {{scale: number, ox: number, oy: number}} The new transform.
 */
export function zoomAt(t, px, py, factor) {
  const [worldX, worldY] = toWorld(t, px, py)
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, t.scale * factor))
  return { scale, ox: px - worldX * scale, oy: py + worldY * scale }
}

// A readable grid step (1, 2 or 5 x 10^n um) for the current zoom, with lines at least about 14 px apart.
export { niceStep }

/**
 * Formats a length in um with fewer decimals for larger values.
 *
 * @param {number} v The length (um).
 * @returns {string} The text, or '' when `v` is not finite.
 */
export function fmtUm(v) {
  if (!Number.isFinite(v)) return ''
  const size = Math.abs(v)
  let digits = 3
  if (size >= 100) digits = 1
  else if (size >= 1) digits = 2
  return String(Number(v.toFixed(digits)))
}
