// Where each part's name-and-value label goes on the schematic sheet.
//
// A label sits right next to its part: above or below a part that lies horizontally, to the right or left of one that
// stands vertically. The first side that is clear of other parts, wires and labels already placed wins. When neither
// side is clear the preferred side is kept, so a label is never moved somewhere unrelated to its part just to dodge
// something.
import { worldBounds, worldTerminals } from './schematicSymbols.js'
import { wireEnds, wirePoints } from './schematicDoc.js'

// Estimated width of one label character at 11 px.
const CHAR = 6.3
// Space between a part and its label.
const GAP = 6
// Half the stroke of a wire, used as clearance.
const WIRE = 1.5

// 'h' when the part's terminals lie along the sheet's x axis, 'v' when along y. Single-terminal and block parts are 'h'.
function axisOf(comp) {
  const terminals = worldTerminals(comp)
  if (terminals.length < 2) return 'h'
  const xs = terminals.map((p) => p.x)
  const ys = terminals.map((p) => p.y)
  const dx = Math.max(...xs) - Math.min(...xs)
  const dy = Math.max(...ys) - Math.min(...ys)
  return dy > dx ? 'v' : 'h'
}

const overlaps = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0

// The label's text anchor and box on one side of a part's bounds. The box spans the 11 px text around its baseline.
function candidate(side, bounds, width) {
  const cx = (bounds.x0 + bounds.x1) / 2
  const cy = (bounds.y0 + bounds.y1) / 2
  if (side === 'above') {
    const box = { x0: cx - width / 2, x1: cx + width / 2, y0: bounds.y0 - GAP - 9, y1: bounds.y0 - GAP + 3 }
    return { x: cx, y: bounds.y0 - GAP, anchor: 'middle', box }
  }
  if (side === 'below') {
    const box = { x0: cx - width / 2, x1: cx + width / 2, y0: bounds.y1 + GAP - 1, y1: bounds.y1 + GAP + 11 }
    return { x: cx, y: bounds.y1 + GAP + 8, anchor: 'middle', box }
  }
  if (side === 'right') {
    const box = { x0: bounds.x1 + GAP, x1: bounds.x1 + GAP + width, y0: cy - 8, y1: cy + 4 }
    return { x: bounds.x1 + GAP, y: cy + 4, anchor: 'start', box }
  }
  const box = { x0: bounds.x0 - GAP - width, x1: bounds.x0 - GAP, y0: cy - 8, y1: cy + 4 }
  return { x: bounds.x0 - GAP, y: cy + 4, anchor: 'end', box }
}

/**
 * Places the labels of the parts that show one.
 *
 * @param {object} doc The schematic document.
 * @param {{id: string, text: string}[]} labels The labels, in placement order.
 * @returns {Map<string, {x: number, y: number, anchor: string}>} Each label's text position and SVG text anchor.
 */
export function placeLabels(doc, labels) {
  const parts = new Map(doc.components.map((c) => [c.id, c]))
  const bounds = new Map(doc.components.map((c) => [c.id, worldBounds(c)]))
  const wireBoxes = []
  for (const w of doc.wires) {
    const ends = wireEnds(parts, w)
    if (!ends) continue
    const path = wirePoints(...ends, w.route)
    for (let i = 1; i < path.length; i++) {
      const [m, n] = [path[i - 1], path[i]]
      wireBoxes.push({ x0: Math.min(m.x, n.x) - WIRE, x1: Math.max(m.x, n.x) + WIRE, y0: Math.min(m.y, n.y) - WIRE, y1: Math.max(m.y, n.y) + WIRE })
    }
  }
  const placed = []
  const positions = new Map()
  for (const { id, text } of labels) {
    const comp = parts.get(id)
    if (!comp) continue
    const partBounds = bounds.get(id)
    const width = text.length * CHAR
    const sides = axisOf(comp) === 'v' ? ['right', 'left'] : ['above', 'below']
    const options = sides.map((side) => candidate(side, partBounds, width))
    const isClear = (option) =>
      !wireBoxes.some((box) => overlaps(option.box, box)) &&
      !placed.some((box) => overlaps(option.box, box)) &&
      !doc.components.some((c) => c.id !== id && overlaps(option.box, bounds.get(c.id)))
    const chosen = options.find(isClear) || options[0]
    placed.push(chosen.box)
    positions.set(id, { x: chosen.x, y: chosen.y, anchor: chosen.anchor })
  }
  return positions
}
