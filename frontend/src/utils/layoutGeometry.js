// SVG path data and view math for the Design tab's preview.
//
// Kept out of the canvas component so that file only exports a component.

import polygonClipping from 'polygon-clipping'

// Fitted bounds fill this fraction of the viewport, leaving a small margin.
const FIT_FILL = 0.92

function ringPath(ring) {
  return ring.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join('') + 'Z'
}

/**
 * One SVG path for a polygon list, drawn with fill-rule evenodd.
 *
 * @param {number[][][][]|null} polygons [polygon][ring][point], ring 0 the outline and the rest holes.
 * @returns {string} The path data.
 */
export function polygonsPath(polygons) {
  return (polygons ?? []).map((poly) => poly.map(ringPath).join('')).join('')
}

/**
 * The polygons of several shapes merged into one outline, as one path for the even-odd rule.
 *
 * Drawn as they are, two polygons that overlap (a trace running into a route's socket) would leave their overlap
 * empty. Should the merge fail, the polygons are drawn as they are.
 *
 * @param {number[][][][][]|null} shapes [shape][polygon][ring][point].
 * @returns {string} The path data.
 */
export function mergedPath(shapes) {
  const polygons = (shapes ?? []).flat().filter((poly) => poly?.[0]?.length >= 3)
  if (!polygons.length) return ''
  try {
    return polygonsPath(polygonClipping.union(...polygons))
  } catch {
    return polygons.map((poly) => polygonsPath([poly])).join('')
  }
}

// The drawing layer of a built shape.
//   cut       a cut-out, shown as a gap
//   over      a cut-out through other components' metal (a junction's, cuts_metal), drawn over the metal, not under
//   junction  a Josephson junction, drawn apart so it can be hidden
//   device    a junction's device (taper, fingers and gaps traced on a layer of their own), drawn dashed and stippled
//   short     a short to ground: metal that is ground, drawn apart from the trace
//   metal     everything else
function drawKind(shape) {
  if (shape.subtract) return shape.cuts_metal ? 'over' : 'cut'
  if (shape.kind === 'junction') return String(shape.element).startsWith('device') ? 'device' : 'junction'
  if (String(shape.element).endsWith('_short')) return 'short'
  return 'metal'
}

const emptyComponentEntry = () => ({
  metal: '',
  cut: '',
  short: '',
  junction: '',
  over: '',
  device: '',
  parts: { metal: [], cut: [], short: [], junction: [], over: [], device: [] },
})

/**
 * The SVG paths of each component, by drawing layer. Helper shapes are not drawn.
 *
 * Each layer has one path for the whole component, and `parts` has each polygon as its own path. Drawn as one path
 * with the even-odd rule, two shapes that overlap (a route and the socket at its end) would leave their overlap
 * empty. Drawn one by one, only a polygon's own holes are left out. A junction's metal (pads, lead, taper, a SQUID's
 * loop) is the exception: it is merged into one outline, because its pieces overlap and each would otherwise show its
 * outline across the others.
 *
 * @param {object[]|null} shapes The built shapes.
 * @returns {Map<string, object>} Component name to { metal, cut, short, junction, over, device, parts }.
 */
export function componentPaths(shapes) {
  const paths = new Map()
  for (const shape of shapes ?? []) {
    if (shape.helper || !shape.polygons?.length) continue
    const entry = paths.get(shape.component) ?? emptyComponentEntry()
    const kind = drawKind(shape)
    entry[kind] += polygonsPath(shape.polygons)
    if (kind === 'junction') {
      if (!entry.junctionPolys) entry.junctionPolys = []
      entry.junctionPolys.push(...shape.polygons)
    } else {
      for (const poly of shape.polygons) entry.parts[kind].push(poly.map(ringPath).join(''))
    }
    paths.set(shape.component, entry)
  }
  for (const entry of paths.values()) {
    if (entry.junctionPolys) entry.parts.junction = [mergedPath([entry.junctionPolys])]
    delete entry.junctionPolys
  }
  return paths
}

/**
 * The camera that frames some bounds in a viewport.
 *
 * @param {number[]} bounds [x0, y0, x1, y1] (mm).
 * @param {{w: number, h: number}} size The viewport (px).
 * @returns {{cx: number, cy: number, scale: number}} The center (mm) and px per mm.
 */
export function fitCamera(bounds, size) {
  const [x0, y0, x1, y1] = bounds
  const w = Math.max(x1 - x0, 1e-6)
  const h = Math.max(y1 - y0, 1e-6)
  return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, scale: Math.min(size.w / w, size.h / h) * FIT_FILL }
}

/**
 * The chip outline for the Design tab's chip size, centered on the origin as the backend builds it.
 *
 * @param {{size_x: number|string, size_y: number|string}} chip The chip size (mm).
 * @returns {number[]|null} [x0, y0, x1, y1] (mm), or null while a size is not a positive number (a half-typed field).
 */
export function chipRect(chip) {
  const w = Number(chip?.size_x)
  const h = Number(chip?.size_y)
  if (!(w > 0) || !(h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return null
  return [-w / 2, -h / 2, w / 2, h / 2]
}

/** The box around two boxes [x0, y0, x1, y1]. Either may be null. */
export function unionBounds(a, b) {
  if (!a) return b
  if (!b) return a
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]
}

/**
 * The box of every drawn part by component name, metal and cut-outs but not helpers. A selection box is tested
 * against these.
 *
 * @param {object[]|null} shapes The built shapes.
 * @returns {Map<string, number[]>} Component name to [x0, y0, x1, y1].
 */
export function componentBoxes(shapes) {
  const boxes = new Map()
  for (const shape of shapes ?? []) {
    if (shape.helper || !shape.polygons?.length) continue
    const box = boxes.get(shape.component) ?? [Infinity, Infinity, -Infinity, -Infinity]
    for (const poly of shape.polygons) {
      for (const [x, y] of poly[0] ?? []) {
        if (x < box[0]) box[0] = x
        if (y < box[1]) box[1] = y
        if (x > box[2]) box[2] = x
        if (y > box[3]) box[3] = y
      }
    }
    boxes.set(shape.component, box)
  }
  return boxes
}

/**
 * The part of the design the view shows, a margin wider all round.
 *
 * @param {{cx: number, cy: number, scale: number}} cam The camera.
 * @param {{w: number, h: number}} size The viewport (px).
 * @param {number} [mx=1] -1 when the view is mirrored.
 * @param {number} [margin=50] Extra margin (px).
 * @returns {number[]} [x0, y0, x1, y1] (mm).
 */
export function viewRect(cam, size, mx = 1, margin = 50) {
  // Adding 0 turns -0 into 0.
  const xs = [-size.w / 2 - margin, size.w / 2 + margin].map((sx) => mx * (sx / cam.scale + cam.cx) + 0)
  return [Math.min(...xs), cam.cy - (size.h / 2 + margin) / cam.scale, Math.max(...xs), cam.cy + (size.h / 2 + margin) / cam.scale]
}

/**
 * A dashed outline cut down to the view.
 *
 * A dash pattern is in screen pixels, so an outline as long as the chip, zoomed in close, would be drawn as millions
 * of dashes nearly all out of sight. Drawn piece by piece from each piece's offset, the dashes stay where they were on
 * the whole outline.
 *
 * @param {number[][]} points The outline's points [x, y].
 * @param {number[]} view [x0, y0, x1, y1] in the outline's own units.
 * @param {boolean} [closed=false] Whether the outline closes back to its first point.
 * @returns {{a: number[], b: number[], offset: number}[]} The pieces inside the view, each with the length along the
 *   outline before its start `a`.
 */
export function dashedPieces(points, view, closed = false) {
  const pts = closed && points.length > 2 ? [...points, points[0]] : points
  const [x0, y0, x1, y1] = view
  const pieces = []
  let along = 0
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, ay] = pts[i]
    const [bx, by] = pts[i + 1]
    const dx = bx - ax
    const dy = by - ay
    const length = Math.hypot(dx, dy)
    // Liang-Barsky clipping: the part of the segment inside the view.
    let t0 = 0
    let t1 = 1
    let inside = true
    for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
      if (p === 0) {
        if (q < 0) inside = false
      } else {
        const r = q / p
        if (p < 0) t0 = Math.max(t0, r)
        else t1 = Math.min(t1, r)
      }
    }
    if (inside && t0 < t1) pieces.push({ a: [ax + t0 * dx, ay + t0 * dy], b: [ax + t1 * dx, ay + t1 * dy], offset: along + t0 * length })
    along += length
  }
  return pieces
}
