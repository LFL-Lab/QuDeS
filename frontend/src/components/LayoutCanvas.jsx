import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStoredSwitch } from '../utils/storedSwitch.js'
import { chipRect, componentBoxes, componentPaths, dashedPieces, fitCamera, mergedPath, polygonsPath, unionBounds, viewRect } from '../utils/layoutGeometry.js'
import { inBox } from '../utils/groupEdit.js'
import { markersIn } from '../utils/markerGrid.js'
import { BUMP_CORNER_ZONE, bumpPolygon } from '../utils/bumpRules.js'
import { GRID_UNITS, gridLines, keepsGridPoints, lengthLabel, loadGrid, onGridValue, persistGrid, spacingText } from '../utils/canvasGrid.js'
import { chipIdOf, portKey } from '../utils/layoutDoc.js'
import { axisDelta, buildTargets, dimensionAxis, conflictingDimension, dimensionValue, moveDelta, moveOptions, ownerAt, parseLength, snapPoint, underbumpOptions } from '../utils/designMeasure.js'
import { CircleDot, Eye, Lock, LockOpen, Move, MoveDiagonal2, PlugZap, Ruler, Scan, Scissors, Spline, SquareDashedMousePointer, WandSparkles, X } from 'lucide-react'
import { PopoverButton } from './ToolbarMenu.jsx'
import { alignPieces, joinPieces, squarePiece, angleOf, chainOf, constrain, dragWaypoint, filletOf, insertAt, isLocked, leadMm, lengthOf, midpoints, moveAt, nearestPiece, pieceAxis, pieceLengths, pieceLocked, pieceTarget, projectOnPiece, pushPiece, removeAt, setAngle, setFillet, setLength, setLocked, snapWaypoint } from '../utils/routeEdit.js'
import { formatLength } from '../utils/geometry.js'
import { edgeAt, nearestEdge, nearestFacedEdge } from '../utils/edgeAnchor.js'
import { addPad, addWire, flipJunction, flipPad, itemAt, movePad, padOnEdge, placeJunction, removeItem, specOf, toLocalAngle, toLocalUm, toWorldAngle, toWorldMm } from '../utils/junctionCircuit.js'
import { rulerGap } from '../utils/attach.js'
import { round4, roundNm } from '../utils/round.js'
import { gridUnitUm } from '../utils/gdsGrid.js'
import { deltaForDrag, displaced, dimensionLines, handleLabel, newNumber, parseTyped } from '../utils/paramHandles.js'
import './LayoutCanvas.css'

const FALLBACK_SIZE = { w: 800, h: 560 }
// the refusal note beside the pointer: an average character's width and the line step, in pixels
const NOTE_CHAR_PX = 6.4
const NOTE_LINE_PX = 14

/** Breaks `text` at spaces into lines of at most `maxChars` characters (a longer single word stays whole). */
function wrapNote(text, maxChars) {
  const lines = []
  let line = ''
  for (const word of String(text).split(' ')) {
    if (line && (line + ' ' + word).length > maxChars) {
      lines.push(line)
      line = word
    } else {
      line = line ? line + ' ' + word : word
    }
  }
  if (line) lines.push(line)
  return lines
}
const PIN_R = 5
const ARROW_PX = 14
const SNAP_PX = 8 // the Simulate tab's snap radius
const CORNER_HINT_PX = 150 // how near the pointer the corners of rounded corners are shown while measuring
const MARKER_PX = 6
const TICK_PX = 6
const CLEAR_PX = 13 // handles keep this far from pins and from each other, so each can be picked

// Wheel zoom: the scale changes by exp(-deltaY * speed), kept between the two limits (px per mm).
const WHEEL_ZOOM_SPEED = 0.0015
const MIN_SCALE = 1e-3
const MAX_SCALE = 1e6
// A dropped component is drawn where it was put down until the build that moves it arrives, or this long (ms) at most.
const HOLD_TIMEOUT_MS = 30000
// A press becomes a drag once the pointer has gone this far (px, Manhattan distance).
const DRAG_SLOP_PX = 3
// A selection box, or a click that measures, picks an edge or puts a point down, allows this much jiggle (px).
const CLICK_SLOP_PX = 4
// Edge picking: how near an edge the pointer must be, and how near its middle to land exactly on the middle (px).
const EDGE_PICK_PX = 8
const EDGE_MIDDLE_PX = 10
// A dragged waypoint snaps to at most this many corners of the other components (a big layout has far more).
const MAX_SNAP_CORNERS = 20000
// Floating boxes stay at least this far inside the canvas edge (px).
const BOX_MARGIN_PX = 4

// Key presses in these belong to the field being typed in, not to the canvas shortcuts.
const TYPING_TAGS = ['INPUT', 'TEXTAREA', 'SELECT']

const mm4 = (v) => String(round4(v)) // a length in a box: mm to a tenth of a micrometer
const handleName = (h) => `${h.param}${h.index !== null && h.index !== undefined ? `[${h.index}]` : ''}`

const isTypingIn = (target) => TYPING_TAGS.includes(target?.tagName)
// Ctrl, Cmd or Shift held: a click adds to the selection (or takes out) instead of replacing it.
const isAdditive = (e) => e.ctrlKey || e.metaKey || e.shiftKey
const emptyMeasures = () => ({ done: [], pending: null, cursor: null })

// SVG points of a diamond of half-size r about (x, y), and the corners of the box [x0, y0, x1, y1].
const diamondPoints = (x, y, r) => `${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}`
const rectRing = ([x0, y0, x1, y1]) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
// A closed SVG path through a ring of [x, y] points.
const ringPath = (ring) => `M${ring.map(([x, y]) => `${x} ${y}`).join('L')}Z`

// A floating box's left or top edge (px): at `value` if it fits, never past `max`, and never closer than the margin to
// the canvas edge.
const clampInside = (value, max) => Math.min(Math.max(value, BOX_MARGIN_PX), Math.max(max, BOX_MARGIN_PX))

// The length of (dx, dy), or only its x or y part.
function axisLength(dx, dy, axis) {
  if (axis === 'x') return Math.abs(dx)
  if (axis === 'y') return Math.abs(dy)
  return Math.hypot(dx, dy)
}

// Runs fn on the next animation frame and returns the frame id, or runs it at once and returns 0 where there are no
// animation frames (jsdom).
function onNextFrame(fn) {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(fn)
  fn()
  return 0
}

// The junction tool works in the junction's own frame: um, rotated by pose.rotation (degrees) about pose.x, pose.y (mm).
const jRound = (v) => Math.round(v * 1e4) / 1e4
const jFrame = (jd) => ({ c: Math.cos((jd.pose.rotation * Math.PI) / 180), s: Math.sin((jd.pose.rotation * Math.PI) / 180), x: jd.pose.x, y: jd.pose.y })
const jToWorld = (jd, [lx, ly]) => {
  const f = jFrame(jd)
  return [f.x + (f.c * lx - f.s * ly) * 1e-3, f.y + (f.s * lx + f.c * ly) * 1e-3]
}
const jToLocal = (jd, [wx, wy]) => {
  const f = jFrame(jd)
  const dx = wx - f.x
  const dy = wy - f.y
  return [jRound((f.c * dx + f.s * dy) * 1e3), jRound((-f.s * dx + f.c * dy) * 1e3)]
}

// The point of the junction tool's paths nearest `world` (mm), closer than maxDist (mm): { d, q, la, lb }, where q is the
// point and la-lb the path piece it is on (um, the junction's frame), or null.
function nearestOnPaths(jd, world, maxDist) {
  let best = null
  for (const path of jd.paths) {
    for (let i = 0; i + 1 < path.length; i++) {
      const a = jToWorld(jd, path[i])
      const b = jToWorld(jd, path[i + 1])
      const dx = b[0] - a[0]
      const dy = b[1] - a[1]
      const l2 = dx * dx + dy * dy
      if (!l2) continue
      const t = Math.max(0, Math.min(1, ((world[0] - a[0]) * dx + (world[1] - a[1]) * dy) / l2))
      const q = [a[0] + t * dx, a[1] + t * dy]
      const d = Math.hypot(q[0] - world[0], q[1] - world[1])
      if (d < maxDist && (!best || d < best.d)) best = { d, q, la: path[i], lb: path[i + 1] }
    }
  }
  return best
}

// The note under a piece length box: `notSet` with no length typed, `isSet` for a length (mm) longer than the piece as
// drawn (`own`, mm), and a warning for a shorter one.
function meanderNote(target, own, notSet, isSet) {
  if (target === null) return notSet
  if (target < own - 1e-6) return `Shorter than the piece itself (${mm4(own)} mm): no meander is added.`
  return isSet
}

// The outline of a bump, hardstop or flux hole (or the ghost of one) at (x, y), mm: a square, a round bump's polygon, or
// a circle.
function fixtureShape(f, [x, y]) {
  const r = f.size / 2
  if (f.shape === 'square') return <rect x={x - r} y={y - r} width={f.size} height={f.size} />
  if (f.kind === 'bump') return <polygon points={bumpPolygon(x, y, f.size).join(' ')} />
  return <circle cx={x} cy={y} r={r} />
}

/**
 * The ruler's cursor, as in the Simulate tab: a circle (free), square (corner), diamond (edge) or triangle (edge midpoint).
 *
 * @param {object} props
 * @param {number[]} props.at The point, screen px.
 * @param {string|null} props.kind What the point snapped to: 'corner', 'edge', 'midpoint', or null for none.
 */
function Marker({ at: [x, y], kind }) {
  const r = MARKER_PX
  let shape
  if (kind === 'corner') shape = <rect x={x - r} y={y - r} width={r * 2} height={r * 2} />
  else if (kind === 'edge') shape = <polygon points={diamondPoints(x, y, r)} />
  else if (kind === 'midpoint') shape = <polygon points={`${x},${y - r} ${x + r * 0.866},${y + r / 2} ${x - r * 0.866},${y + r / 2}`} />
  else shape = <circle cx={x} cy={y} r={r} />
  return (
    <g className={`lc-marker${kind ? ` snapped snapped-${kind}` : ''}`} data-marker={kind ?? 'free'}>
      {shape}
      <line x1={x - 2} y1={y} x2={x + 2} y2={y} />
      <line x1={x} y1={y - 2} x2={x} y2={y + 2} />
    </g>
  )
}

/**
 * The Design tab's canvas: the built layout with the pins of every instance on top, inside the chip outline.
 *
 * The layout is the design JSON the Simulate tab also draws (mm, polygons per shape). The chip outline comes from the
 * chip size, so it is there before anything is built and follows the size fields as they are edited. World coordinates
 * are mm with y up, and the geometry lives under one SVG transform so that pan and zoom cost nothing.
 *
 * Pins are the connection handles: click one, then another, to join them. Instances that no snap connection positions
 * can be dragged; locked ones (`doc.instances[].locked`) cannot.
 *
 * The toolbar holds these tools.
 *
 * - Measure works like the Simulate tab's ruler. Two clicks read a length and its dx / dy. Points snap to corners, edge
 *   midpoints, edges, pins and the chip's corners, and Shift locks the line horizontal or vertical. Rulers stay until
 *   Clear or Esc, and a right-click drops a half-made one.
 * - Smart measure is the same ruler plus a double-click on its label to type a length and choose what changes so the
 *   ruler gets that long. The choice can be either component, the whole selection, a straight piece of a path, a
 *   waypoint or lead tip, a snap's gap, a bump, an underbump size, or a component parameter that `onRulerParams`
 *   reports (a gap measured inside a coupler tee sets the tee's gap, for example). Cross measure does the same for the
 *   x and y parts of a diagonal distance. Each length set becomes a fixed dimension that later moves may not break.
 * - Terminate joins the end of a trace to the ground. 'extend' carries the trace across the end gap (it gets a gap's
 *   length longer), 'ground' brings the ground up to the trace (the trace keeps its length), and 'open' takes a short
 *   away.
 * - Split body draws a line across an imported body. Clicks put points down, and the last point again or Enter splits
 *   along the line. Esc clears the points, a second Esc leaves the tool, and a right-click takes the last point back.
 * - Align edges picks an edge of a component, then any edge to line it up with, touching or flush and with a gap.
 *
 * The selected route (`routeEdit`) is drawn as a dashed guide from pin A through its waypoints to pin B, with a square
 * on every waypoint and a "+" in the middle of every piece. Dragging a waypoint keeps the right angles around it (Alt or
 * `routeFreeAngle` lets pieces turn diagonal; Shift keeps it on a horizontal or vertical line through where it was).
 * Dragging a "+" adds a waypoint there, except on a straight vertical or horizontal piece, which is pushed sideways as a
 * whole (its ends become waypoints, utils/routeEdit.js pushPiece). A right-click locks a waypoint, and a locked one
 * cannot be dragged, removed or pushed. Each lead out of a pin has a handle at its tip that drags along the pin's
 * direction.
 *
 * Double-clicking a parameter handle opens a box to type its exact value; Enter applies it, Esc or clicking away cancels.
 *
 * @param {object} props
 * @param {object|null} props.design The built layout (mm), or null before the first build.
 * @param {object} props.instances Instance id -> its built position, rotation, pins and `placed_by`.
 * @param {object} props.doc The layout document: chip, instances and connections.
 * @param {string|null} props.selected The selected instance id.
 * @param {object|null} props.pending The pin picked first while connecting, { instance, port }.
 * @param {Function} props.onSelect (id | null): an instance was clicked, or the background.
 * @param {Function} props.onPinClick (instance, port, event): a pin was clicked.
 * @param {Function} props.onMove (id, x, y) mm: an instance was dragged or carried there.
 * @param {object[]} props.paramHandles The selected component's parameter handles (utils/paramHandles.js): diamonds on
 *   the edges the parameters move.
 * @param {Function} props.onParamDrag (handle, delta, final): a handle was dragged by that much.
 * @param {Function} props.onParamType (handle, number): a value was typed into a handle's box.
 * @param {object|null} props.activeParam { param, index } whose dimension lines are drawn.
 * @param {Function} props.onActiveParam ({ param, index }): a handle was clicked without dragging.
 * @param {object|null} props.routeEdit The selected route: { id, a, b, points, leads, last, fillet, endParts }, mm.
 * @param {Function} props.onRouteChange (id, points, final): the route's waypoints changed.
 * @param {Function} props.onPieceLength (id, piece, mm | null): the length a piece of the route has to be. The piece
 *   after the last waypoint is `routeEdit.last`.
 * @param {Map|null} props.routeComponents Drawn name of a route -> its connection id.
 * @param {Map|null} props.junctionComponents Drawn name -> id of the junction connection it is; a click on it is
 *   onSelectJunction(id).
 * @param {string|null} props.openConnection The connection open in the side list; its junction is drawn selected.
 * @param {Function} props.onSelectJunction (connection id): a junction between two pins was clicked.
 * @param {object|null} props.junctionDraw The junction tool. For a junction connection with leads drawn by hand it
 *   is { id, mode: 'path' | 'junction', pose: { x, y, rotation } (mm, degrees), paths: [[[x, y], ...]], junctions:
 *   [{ x, y, angle }] } with
 *   paths and junctions in um in the junction's own frame; every change is onJunctionDraw(id, { paths, junctions }).
 *   For a JunctionCircuit instance (the circuit editor) it is { id, circuit: true, mode: 'select' | 'pad' | 'wire' |
 *   'junction', pose: { x, y, rotation, mirror }, spec (um, jj_circuit's pads, wires and junctions), picked: { type,
 *   id } | null, wireWidth (um), junction: { width, finger_length, taper_length, gap } (um) }; every change is
 *   onJunctionDraw(id, { spec, picked }).
 * @param {Function} props.onJunctionDraw See `junctionDraw`.
 * @param {Map|null} props.routeLengths Connection id -> its length along the middle of its trace, mm, for the Route
 *   length tool.
 * @param {string|null} props.carrying An instance id that follows the pointer until a click puts it down.
 * @param {Function} props.onCarryEnd (): the carried instance was put down.
 * @param {Function} props.onCarryCancel (id): Escape while carrying.
 * @param {object|null} props.highlight { parts, links }: drawn names to light up while the side list is hovered.
 * @param {Function} props.onSelectRoute (connection id): a route's drawing was clicked.
 * @param {Map|null} props.routeGuides Drawn name -> { id, a, b, points, leads } of every path, for Smart measure.
 * @param {boolean} props.routeFreeAngle Waypoint drags may turn pieces diagonal.
 * @param {Function} props.onLeadChange (id, 'a' | 'b', mm, final): a lead was dragged to that length.
 * @param {boolean} props.routeAlign Make colinear: a click on a piece's "+" picks the piece to keep, a second click the
 *   parallel piece moved onto its line (utils/routeEdit.js alignPieces).
 * @param {boolean} props.routeCorner Diagonal / corner: a click on a slanted piece makes it a corner (Shift: the other
 *   corner, squarePiece), a click on two pieces joins them into one diagonal (joinPieces).
 * @param {boolean} props.routePoints Align points: two clicks on the route's points (waypoints, a lead's diamond, or
 *   the component at that end), then Horizontal or Vertical.
 * @param {Function} props.onAlignPoints (id, first, second, 'h' | 'v'): the second point takes the first one's y or x.
 *   Each point is { kind: 'wp', index } or { kind: 'end', which: 'a' | 'b' }.
 * @param {Function} props.onRulerParams async (id, a, b, axis): the parameters of a component that change a ruler's
 *   length, and how fast.
 * @param {Function} props.onSmartParam (id, { name, index, unit, path }, value): set a parameter from Smart measure.
 * @param {Function} props.onTerminate (instance, [x, y], 'extend' | 'ground' | 'open'): terminate a trace end.
 * @param {object[]} props.terminationMarks [{ at, method, ok, id }] the ends already shorted.
 * @param {Function} props.onSplit async ([[x, y], ...] mm): split along the line; answers an error text or null. The
 *   Split body tool is shown only when it is passed.
 * @param {object[]} props.drcMarkers DRC findings to draw: [{ severity, poly, edges, bbox }].
 * @param {object[]} props.filletRegions Ground fillet region entries of the chip shown: [{ id, local, selected }], mm.
 * @param {object[]} props.filletPoints Ground fillet corner entries: [{ id, at, selected }], mm.
 * @param {object[]} props.cornerHandles Corners that can be rounded: [{ key, at, selected }].
 * @param {Function} props.onCornerPick (key, additive): a corner handle was clicked.
 * @param {number[][][]} props.cornerPreview The wedges of the picked corners, [[x, y], ...] polygons.
 * @param {Function} props.onViewRect ([x0, y0, x1, y1] mm): what the canvas shows, each time it changes.
 * @param {object[]} props.filletMarks Where the ground fillets rounded a corner: [{ at, kind: 'cut' | 'fill', poly }].
 * @param {boolean} props.regionDraw A box drawn on the canvas is onRegion([x0, y0, x1, y1]).
 * @param {Function} props.onRegion See `regionDraw`.
 * @param {object[]} props.patches Ground patches applied by hand: [{ id, kind, local: [[x, y], ...] }], mm, outlined.
 * @param {object|null} props.patchPreview { kind, poly }: a fix being previewed, drawn filled with a ring of fixed size so
 *   it is found zoomed out.
 * @param {object|null} props.groundFlagsSwitch { on, set }: the View menu switch for Check ground's marks, or null.
 * @param {object|null} props.groundEditsSwitch { on, set }: the View menu switch for the ground edits, or null.
 * @param {object|null} props.handlesSwitch { on, set }: the View menu switch for the parameter handles, or null.
 * @param {Function} props.onFilletPick (entry id): a marked fillet corner was clicked.
 * @param {object|null} props.drcFocus The DRC marker drawn in focus.
 * @param {object|null} props.focusBox { id, box }: frame this box (mm) and keep it until the user pans or zooms.
 * @param {object[]} props.xray [{ chip, label, color, metal, ground, outline }]: the other chips of a stack, in this
 *   chip's frame.
 * @param {object|null} props.bridges { ids: Set, color }: the airbridges of the chip shown, drawn in their own color.
 * @param {Function} props.onAlignEdges ({ first, second, face, gap (mm), keep }): moves the first edge's component
 *   (keep false) or attaches it (keep true).
 * @param {boolean} props.canAttach Align edges may attach (the second edge on a component of this chip).
 * @param {Map|null} props.snapHolds Child id -> { conn, hold: { angle }, gap }: the snaps that hold components.
 * @param {Function} props.onSnapGap (conn, gap mm): Smart measure set a held component's distance by its snap's gap.
 * @param {object[]} props.snapOthers The other chips' components (also with X-ray off): the measure tools snap to them.
 * @param {Function} props.onMoveOther (id, dx, dy) mm in this chip's frame: a component of another chip moved by
 *   Smart or Cross measure.
 * @param {Function} props.onEdgePick ({ instance, edge }): with a pin picked, a click on an edge of another component
 *   holds the pin there.
 * @param {object[]} props.fixtures [{ id, kind: 'bump' | 'hardstop' | 'hole', shape, size, lx, ly }] in this chip's
 *   frame.
 * @param {object[]} props.hardstopGrid [{ id, lx, ly, size, taken }]: the design's predetermined hardstop positions.
 * @param {object[]} props.fixtureExtras [{ id, fixture, element, layer, chip, ring }]: the extra parts of the bumps and
 *   hardstops (their files' own layers).
 * @param {string|null} props.selectedFixture The selected bump, hardstop or flux hole.
 * @param {Set|null} props.selectedMarkers Several of them selected together.
 * @param {Function} props.onSelectFixture (id | null, additive): a marker was clicked.
 * @param {Function} props.onSelectMarkers (ids, additive): a selection box was drawn over markers.
 * @param {Function} props.onFixtureMove (id, lx, ly, final): one marker was dragged.
 * @param {Function} props.onMarkersMove (ids, dx, dy) mm: several markers were dragged together.
 * @param {Function} props.onMoveSelection (dx, dy) mm: the Move tool dragged the whole selection.
 * @param {string|null} props.placing 'bump' | 'hardstop' | 'hole' while the canvas puts them down.
 * @param {string} props.placeMode 'single' (a click puts one down) or 'area' (a drag draws the rectangle a grid fills).
 * @param {Function} props.onPlaceFixture (lx, ly): put one down there.
 * @param {Function} props.onPlaceArea ([x0, y0, x1, y1]): fill this rectangle, this chip's frame.
 * @param {object|null} props.ghost { kind, size, shape, pads }: what a click puts down, drawn at the pointer.
 * @param {Function} props.checkPlace (lx, ly, id?): why a bump may not go there, or null.
 * @param {object[]} props.bumpZones [{ chip, label, rect }]: the corner zones no bump may reach into.
 * @param {object[]} props.underbumps [{ owner, members, middle }]: the squares under the bumps.
 * @param {Function} props.onMarkerMove (bump or merged group id, dx, dy) mm: returns why not, or null.
 * @param {Function} props.onUnderbumpSize ({ kind: 'pads', key, value } | { kind: 'margin', group, key, value }) mm:
 *   returns why not, or null.
 * @param {boolean} props.mirrored Seen from the other side: x runs right to left (a face-down chip seen from the top).
 * @param {object|null} props.frame { dx, dy, s }: where the view sits over the stack (x_stack = dx + s * x_view,
 *   y_stack = dy + y_view), so switching chips keeps the same place of the stack in view.
 * @param {string|null} props.metalColor The metal is drawn in this color (each chip of a stack its own).
 * @param {object|null} props.selection { parts: Set of drawn names, size }: several parts selected together.
 * @param {object|null} props.moving { names: Set, roots: [ids] }: what moves when the selection is dragged.
 * @param {Map|null} props.selectableRoutes Drawn name of a route -> its connection id, for every tool.
 * @param {Function} props.onToggleSelect (drawn name): a Ctrl or Shift click on a part.
 * @param {Function} props.onSelectMany (drawn names, additive): a selection box was drawn.
 * @param {Function} props.onGroupMove (dx, dy) mm: the selection was dragged.
 */
export default function LayoutCanvas({
  design,
  instances,
  doc,
  selected,
  pending,
  onSelect,
  onPinClick,
  onMove,
  paramHandles = [],
  onParamDrag,
  onParamType,
  activeParam = null,
  onActiveParam,
  routeEdit = null,
  onRouteChange,
  onPieceLength,
  routeComponents = null,
  junctionComponents = null,
  openConnection = null,
  onSelectJunction,
  junctionDraw = null,
  onJunctionDraw,
  routeLengths = null,
  carrying = null,
  onCarryEnd,
  onCarryCancel,
  highlight = null,
  onSelectRoute,
  routeGuides = null,
  routeFreeAngle = false,
  onLeadChange,
  routeAlign = false,
  routeCorner = false,
  routePoints = false,
  onAlignPoints,
  onRulerParams,
  onSmartParam,
  onTerminate,
  terminationMarks = [],
  onSplit,
  drcMarkers = [],
  filletRegions = [],
  filletPoints = [],
  cornerHandles = [],
  onCornerPick,
  cornerPreview = [],
  onViewRect,
  filletMarks = [],
  regionDraw = false,
  onRegion,
  patches = [],
  patchPreview = null,
  groundFlagsSwitch = null,
  groundEditsSwitch = null,
  handlesSwitch = null,
  onFilletPick,
  drcFocus = null,
  focusBox = null,
  xray = [],
  bridges = null,
  onAlignEdges,
  canAttach = false,
  snapHolds = null,
  onSnapGap,
  snapOthers = [],
  onMoveOther,
  onEdgePick,
  fixtures = [],
  hardstopGrid = [],
  fixtureExtras = [],
  selectedFixture = null,
  selectedMarkers = null,
  onSelectFixture,
  onSelectMarkers,
  onFixtureMove,
  onMarkersMove,
  onMoveSelection,
  placing = null,
  placeMode = 'single',
  onPlaceFixture,
  onPlaceArea,
  ghost = null,
  checkPlace,
  bumpZones = [],
  underbumps = [],
  onMarkerMove,
  onUnderbumpSize,
  mirrored = false,
  frame = null,
  metalColor = null,
  selection = null,
  moving = null,
  selectableRoutes = null,
  onToggleSelect,
  onSelectMany,
  onGroupMove,
}) {
  const wrapRef = useRef(null)
  const gridUnit = gridUnitUm(doc) // the design's GDS unit (um): positions set by a drag are kept to it
  const [size, setSize] = useState(FALLBACK_SIZE)
  const [camera, setCamera] = useState(null)
  const [drag, setDrag] = useState(null) // { id, dx, dy } in mm while an instance is being dragged
  // { id | names, dx, dy, tx, ty }: what was just put down is drawn there until the build that moves it arrives
  const [hold, setHold] = useState(null)
  // Pins and Josephson junctions can be hidden for a clearer picture, remembered per browser. Pins still show while a
  // connection is being made.
  const [showPins, setShowPins] = useStoredSwitch('qudes.layout.showPins')
  const [showJunctions, setShowJunctions] = useStoredSwitch('qudes.layout.showJunctions')
  const [selectTool, setSelectTool] = useState(false) // a drag on the background draws a selection box
  const [bumpsOnly, setBumpsOnly] = useState(false) // only bumps are picked: a press anywhere else starts a selection box
  const hasBumps = fixtures.some((f) => f.kind === 'bump')
  useEffect(() => {
    if (!hasBumps) setBumpsOnly(false)
  }, [hasBumps])
  const [moveTool, setMoveTool] = useState(false) // a drag anywhere moves everything selected (components, routes, bumps...)
  const [box, setBox] = useState(null) // { x0, y0, x1, y1 } screen px while a selection box is drawn
  const [fixDrag, setFixDrag] = useState(null) // { id, dx, dy } in mm while a bump or hardstop is being dragged
  const [ghostAt, setGhostAt] = useState(null) // [x, y] mm: where a click would put the next one down, snapped
  const [hoverPin, setHoverPin] = useState(null)
  const [hoverHandle, setHoverHandle] = useState(null)
  const [paramDrag, setParamDrag] = useState(null) // { key, delta } while a parameter handle is being dragged
  const [editing, setEditing] = useState(null) // { key, text } while a handle's value is being typed
  const [mode, setMode] = useState(null) // null | 'measure' | 'smart' | 'cross' | 'terminate' | 'align' | 'split'
  // The Split body tool: the points of the line drawn so far ([x, y] mm), whether onSplit is running, and its answer.
  const [splitPts, setSplitPts] = useState([])
  const splitPtsRef = useRef([])
  splitPtsRef.current = splitPts
  const [splitBusy, setSplitBusy] = useState(false)
  const [splitNote, setSplitNote] = useState(null)
  const [alignPicks, setAlignPicks] = useState(null) // the Align edges tool: { first, second, face, gap } as they are picked
  const alignPicksRef = useRef(null)
  alignPicksRef.current = alignPicks
  const [termEdit, setTermEdit] = useState(null) // { point, owner, method } while a trace end is being terminated
  const termEditRef = useRef(null)
  termEditRef.current = termEdit
  const measuring = mode !== null
  const smartMode = mode === 'smart' || mode === 'cross' // a measured length can be set by moving a component
  const [measures, setMeasures] = useState(emptyMeasures) // points { x, y, snapped, owner, rel } in mm
  const [dims, setDims] = useState([]) // lengths set with Smart measure: { a, b, axis }, kept until removed
  const [smartParams, setSmartParams] = useState(null) // { index, loading, items }: parameters that change the ruler being set
  const paramSeq = useRef(0)
  const [alignFrom, setAlignFrom] = useState(null) // the piece picked to keep while making two colinear
  const [pointPicks, setPointPicks] = useState([]) // Align points: the route's points picked, in order
  const [alignNote, setAlignNote] = useState(null)
  const [wpEdit, setWpEdit] = useState(null) // { id, index } of the waypoint whose box is open
  const [pieceEdit, setPieceEdit] = useState(null) // { id, index } of the piece whose length box is open
  // A dragged waypoint snaps to pins and corners and lines up with the route's other points.
  const [snapOn, setSnapOn] = useState(true)
  // The grid is drawn and / or snapped to (utils/canvasGrid.js). `grid` is the spacing things snap to, mm (0: no snapping).
  const [gridSet, setGridSet] = useState(loadGrid)
  useEffect(() => persistGrid(gridSet), [gridSet])
  const grid = gridSet.snap ? gridSet.spacing : 0
  const gridRef = useRef(grid)
  gridRef.current = grid
  const snapXY = (pt, g = grid) => (g > 0 ? [onGridValue(pt[0], g), onGridValue(pt[1], g)] : pt)
  const [spacingDraft, setSpacingDraft] = useState(null)
  // Sets a new grid spacing (mm, shown in `unit`) and returns whether it changed. With snapping on, a spacing whose grid
  // does not hold all the old points (10 -> 7 um, not 10 -> 5) asks first, since what snaps afterwards lands elsewhere.
  const changeSpacing = (spacing, unit = gridSet.unit) => {
    if (!(spacing > 0) || (spacing === gridSet.spacing && unit === gridSet.unit)) return false
    if (gridSet.snap && !keepsGridPoints(gridSet.spacing, spacing)
      && !window.confirm(`Change the grid from ${lengthLabel(gridSet.spacing)} to ${lengthLabel(spacing)}? The old grid points are not all on the new grid, so what you place or move from now on snaps to different points than before.`)) return false
    setGridSet({ ...gridSet, unit, spacing })
    return true
  }
  const commitSpacing = () => {
    if (spacingDraft === null) return
    const v = Number(spacingDraft)
    if (spacingDraft.trim() !== '' && Number.isFinite(v) && v > 0) changeSpacing(v * GRID_UNITS[gridSet.unit])
    setSpacingDraft(null)
  }
  const [smartEdit, setSmartEdit] = useState(null) // { index, text, side } while a ruler's length is being set
  // The Route length tool: a click on a route shows its length along the middle of its trace, as { conn, at: [x, y] mm }.
  const [lengthTool, setLengthTool] = useState(false)
  const [routeLength, setRouteLength] = useState(null)
  const [smartHover, setSmartHover] = useState(null) // the side of the Smart / Cross measure choice under the pointer
  // The Smart / Cross measure box's drawn height (a choice can take two lines), used to keep it inside the canvas. It is
  // measured when the box appears and when it resizes, because reading it on every render forced a layout per mouse move.
  const [smartBoxH, setSmartBoxH] = useState(0)
  const smartBoxRO = useRef(null)
  const smartBox = useCallback((el) => {
    smartBoxRO.current?.disconnect()
    smartBoxRO.current = null
    if (!el) return setSmartBoxH(0)
    setSmartBoxH(el.offsetHeight)
    if (typeof ResizeObserver === 'undefined') return undefined
    smartBoxRO.current = new ResizeObserver(() => setSmartBoxH(el.offsetHeight))
    smartBoxRO.current.observe(el)
    return undefined
  }, [])
  useEffect(() => setSmartHover(null), [smartEdit?.index, smartEdit?.axis])
  const measuringRef = useRef(false)
  const measuresRef = useRef(measures)
  measuresRef.current = measures
  const smartEditRef = useRef(null)
  smartEditRef.current = smartEdit
  const gesture = useRef(null)
  // Window listeners must be the same functions when added and removed, whichever render they came from.
  const latest = useRef({})
  const windowMove = useCallback((e) => latest.current.move?.(e), [])
  const windowUp = useCallback((e) => latest.current.up?.(e), [])
  // A press starts a gesture. The window then reports the moves and the release (onMouseMove / onMouseUp), so a drag
  // keeps going when the pointer leaves the canvas.
  function startGesture(g) {
    gesture.current = g
    window.addEventListener('mousemove', windowMove)
    window.addEventListener('mouseup', windowUp)
  }

  const chip = useMemo(() => chipRect(doc.chip), [doc.chip])
  // what Fit frames: the chip and whatever is drawn
  const bounds = useMemo(() => unionBounds(chip, design?.bounds) ?? [-1, -1, 1, 1], [chip, design])
  // Bumps and their underbumps (shapes with `fixture`) are drawn with the markers, not as components.
  const drawnShapes = useMemo(() => (design?.shapes ?? []).filter((s) => !s.fixture), [design])
  const paths = useMemo(() => componentPaths(drawnShapes), [drawnShapes])
  const boxes = useMemo(() => componentBoxes(drawnShapes), [drawnShapes])
  // S switches the selection tool on and off, Escape off
  useEffect(() => {
    const onKey = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTypingIn(e.target) || e.target?.isContentEditable) return
      if (e.key === 'Escape') setSelectTool(false)
      else if (e.key.toLowerCase() === 's' && !e.shiftKey) setSelectTool((on) => !on)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const groundPath = useMemo(() => (design?.ground ?? []).map((g) => polygonsPath(g.polygons)).join(''), [design])
  // Where the built ground has no metal: a far-off square with the ground's rings in it, filled even-odd. Cut-outs are
  // clipped to it, so the ground shown is the built one that the x-ray, Check ground and the GDS see. A corner that a
  // fillet or a patch filled back into a pocket then stays ground instead of being covered by the pocket drawn over it.
  const notGroundPath = useMemo(() => (groundPath ? `M-1e5 -1e5H1e5V1e5H-1e5Z${groundPath}` : ''), [groundPath])
  // The other chips' metal and junction pieces are each merged into one outline (layoutGeometry mergedPath), so a trace
  // running into a route's socket is one piece, as built, and overlapping junction pieces stay filled.
  const xrayPaths = useMemo(
    () => xray.map((x) => ({ ...x, d: mergedPath(x.metal), j: mergedPath(x.junctions ?? []), dev: (x.devices ?? []).map(polygonsPath).join(''), g: (x.ground ?? []).map(polygonsPath).join('') })),
    [xray],
  )

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return undefined
    const measure = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      if (w > 0 && h > 0) setSize({ w, h })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // The view frames the chip on first show, for every new chip size and when the pane is resized (it is measured after
  // the first render), until the user pans or zooms. From then on the view stays: another chip of the stack, or the
  // view turned over, shows the same place of the stack at the same zoom rather than the whole chip again.
  const viewCam = (c) => (c && mirrored ? { ...c, cx: -c.cx } : c)
  const touched = useRef(false)
  const chipKey = chip ? chip.join(',') : 'none'
  useEffect(() => {
    if (!touched.current) setCamera(viewCam(fitCamera(bounds, size)))
  }, [chipKey, bounds, size]) // eslint-disable-line react-hooks/exhaustive-deps
  const here = frame ?? { dx: 0, dy: 0, s: mirrored ? -1 : 1 }
  const frameKey = `${here.dx},${here.dy},${here.s}`
  const lastFrame = useRef(here)
  useEffect(() => {
    const was = lastFrame.current
    lastFrame.current = here
    if (`${was.dx},${was.dy},${was.s}` === frameKey) return
    setCamera((c) => {
      if (!c) return c
      // the middle of the view, over the stack, then in the new chip's view
      const x = was.dx + was.s * c.cx
      const y = was.dy + c.cy
      return { ...c, cx: (x - here.dx) * here.s, cy: y - here.dy }
    })
  }, [frameKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // "Show me this violation": frame the box (mm) the page asks for, and keep it until the user pans or zooms
  useEffect(() => {
    if (!focusBox) return
    touched.current = true
    setCamera(viewCam(fitCamera(focusBox.box, size)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusBox?.id])

  const cam = camera ?? { cx: 0, cy: 0, scale: 1 }
  const mx = mirrored ? -1 : 1
  const mxRef = useRef(mx)
  mxRef.current = mx
  const toScreen = (x, y) => [(mx * x - cam.cx) * cam.scale + size.w / 2, size.h / 2 - (y - cam.cy) * cam.scale]

  // Wheel zoom about the cursor. It needs a non-passive listener to stop the page scrolling.
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return undefined
    // The wheel events of one frame make one zoom: a fast wheel or a touchpad sends several a frame, and each would
    // redraw the canvas.
    let pending = null
    let frame = 0
    const apply = () => {
      frame = 0
      const { dy, sx, sy } = pending
      pending = null
      setCamera((c) => {
        if (!c) return c
        const k = Math.exp(-dy * WHEEL_ZOOM_SPEED)
        const scale = Math.min(Math.max(c.scale * k, MIN_SCALE), MAX_SCALE)
        const wx = (sx - size.w / 2) / c.scale + c.cx
        const wy = (size.h / 2 - sy) / c.scale + c.cy
        return { scale, cx: wx - (sx - size.w / 2) / scale, cy: wy - (size.h / 2 - sy) / scale }
      })
    }
    const onWheel = (e) => {
      e.preventDefault()
      touched.current = true
      const rect = el.getBoundingClientRect()
      pending = { dy: (pending?.dy ?? 0) + e.deltaY, sx: e.clientX - rect.left, sy: e.clientY - rect.top }
      if (!frame) frame = onNextFrame(apply)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    }
  }, [size])

  // Where a component is drawn relative to its built position: while it is dragged, and after the drop until the next
  // build.
  const shifted = (g, id) => g && (g.id === id || g.names?.has(id))
  const offsetOf = (id) => {
    if (shifted(drag, id)) return [drag.dx, drag.dy]
    if (shifted(hold, id)) return [hold.dx, hold.dy]
    return [0, 0]
  }
  useEffect(() => {
    if (!hold) return undefined
    const built = instances?.[hold.probe ?? hold.id]
    const arrived = !built || Math.hypot(built.x - hold.tx, built.y - hold.ty) < 1e-4
    if (arrived) setHold(null)
    const giveUp = setTimeout(() => setHold(null), HOLD_TIMEOUT_MS) // a build that never comes
    return () => clearTimeout(giveUp)
  }, [instances, hold])

  const worldOf = (e) => {
    const rect = wrapRef.current.getBoundingClientRect()
    return [mx * ((e.clientX - rect.left - size.w / 2) / cam.scale + cam.cx), (size.h / 2 - (e.clientY - rect.top)) / cam.scale + cam.cy]
  }

  const ids = new Set(doc.instances.map((i) => i.id))
  const lockedIds = new Set(doc.instances.filter((i) => i.locked).map((i) => i.id))
  const placedIds = new Set(Object.entries(instances ?? {}).filter(([, v]) => v?.placed_by).map(([k]) => k))
  // the blue dots (waypoints) and lead tips of every path: points the ruler can snap to, each knowing what it is
  const guidePoints = []
  routeGuides?.forEach((g) => {
    g.points.forEach((p, index) => guidePoints.push({ at: [p[0], p[1]], guide: { conn: g.id, kind: 'waypoint', index } }))
    for (const which of ['a', 'b']) if (g.leads?.[which]) guidePoints.push({ at: g.leads[which].tip, guide: { conn: g.id, kind: 'lead', which } })
  })
  const guideKey = JSON.stringify(guidePoints.map((g) => g.at))
  const hardstops = useMemo(() => fixtures.filter((f) => f.kind === 'hardstop'), [fixtures])
  const targets = useMemo(() => buildTargets(design, instances, chip, guidePoints.map((g) => g.at), snapOthers, hardstops), [design, instances, chip, guideKey, snapOthers, hardstops]) // eslint-disable-line react-hooks/exhaustive-deps

  // A component's position as the measurements see it: the document's for a free one, the built one for one that a
  // connection places.
  const poseOf = (id) => {
    if ((snapOthers ?? []).some((o) => o.movable?.[id])) return null // another chip's component: its pose is in that chip's frame
    const info = instances?.[id]
    if (info?.placed_by && Number.isFinite(info.x)) return [info.x, info.y]
    const inst = doc.instances.find((i) => i.id === id)
    if (inst) return [inst.x, inst.y]
    // a bump or hardstop, or a merged underbump group (it goes where its first bump goes)
    const group = underbumps.find((u) => u.owner === id && u.members.length > 1)
    const bump = fixtures.find((f) => (f.kind === 'bump' || f.kind === 'hardstop') && f.id === (group ? group.members[0] : id))
    return bump ? [bump.lx, bump.ly] : null
  }
  // what Smart / Cross measure can move besides the components: the bumps, the hardstops and the merged underbump groups
  const markerOwners = new Set([
    ...fixtures.filter((f) => f.kind === 'bump' || f.kind === 'hardstop').map((f) => f.id),
    ...underbumps.filter((u) => u.members.length > 1).map((u) => u.owner),
  ])
  // the components of the other chips (X-ray) a measured length can move too, in their own chip's frame (onMoveOther)
  const otherOwners = new Map((snapOthers ?? []).flatMap((o) => Object.entries(o.movable ?? {}).map(([id, v]) => [id, { ...v, chip: o.chip }])))
  for (const [id, v] of otherOwners) {
    if (v.locked) lockedIds.add(id)
    if (v.placed) placedIds.add(id)
  }
  const movable = new Set([...ids, ...markerOwners, ...(onMoveOther ? otherOwners.keys() : [])])
  // What a ruler across an underbump square or merged rectangle can set: its size, or a group's margin. A bump's own
  // circle is fixed.
  const ubOptions = (r, length, axis = null) =>
    onUnderbumpSize
      ? underbumpOptions(r.a, r.b, length, axis, { underbumps, bumps: fixtures.filter((f) => f.kind === 'bump').map((f) => ({ id: f.id, x: f.lx, y: f.ly, size: f.size, shape: f.shape, pads: f.pads })) })
      : []

  // A measured point is stored with the component it sits on and where, relative to it, so the ruler follows that component.
  function pointAt(world, shift, from) {
    const r = snapPoint(world, targets, { radius: SNAP_PX / cam.scale, start: from ? { x: from.x, y: from.y } : null, ortho: shift && Boolean(from) })
    const gp = guidePoints.find((g) => Math.hypot(g.at[0] - r.x, g.at[1] - r.y) < 1e-6) // on a waypoint or a lead tip
    const owner = gp ? `${gp.guide.conn}_route` : ownerAt(targets, r, (SNAP_PX * 1.5) / cam.scale)
    const pose = owner && !gp ? poseOf(owner) : null
    return { x: r.x, y: r.y, snapped: r.snapped, owner, rel: pose ? [r.x - pose[0], r.y - pose[1]] : null, guide: gp?.guide ?? null }
  }

  // With a pin picked (`pending`) and onEdgePick: the edge of another component under the pointer, where the pin would
  // be held, as { instance, edge, point, normal, p, q } in mm.
  const [edgeHover, setEdgeHover] = useState(null)
  const edgeHoverRef = useRef(null)
  edgeHoverRef.current = pending && onEdgePick ? edgeHover : null
  useEffect(() => setEdgeHover(null), [pending?.instance, pending?.port])
  function findEdge(world) {
    if (!pending || !onEdgePick) return null
    // Only the components of the pin's own chip: the design holds the other chips' shapes too (X-ray), and a connection
    // stays on one chip.
    const chip = chipIdOf(doc, pending.instance)
    const shapes = drawnShapes.filter((s) => !s.helper && s.polygons?.length && s.component !== pending.instance && doc.instances.some((i) => i.id === s.component) && chipIdOf(doc, s.component) === chip)
    const hit = nearestEdge(shapes, world, EDGE_PICK_PX / cam.scale)
    const info = hit && instances?.[hit.shape.component]
    if (!info || !Number.isFinite(info.x)) return null
    const pose = { x: info.x, y: info.y, rotation: info.rotation ?? 0, mirror: Boolean(info.mirror) }
    const at = edgeAt(hit.shape, pose, hit.p, hit.q, world, EDGE_MIDDLE_PX / cam.scale, gridUnit)
    return at && { instance: hit.shape.component, ...at, p: hit.p, q: hit.q }
  }

  // The junction tool (see junctionDraw): the path being drawn (world points, mm) and where the next point would go
  const [jdraft, setJdraft] = useState([])
  const [jcursor, setJcursor] = useState(null)
  const jdrawRef = useRef(null)
  jdrawRef.current = junctionDraw
  const jdraftRef = useRef(jdraft)
  jdraftRef.current = jdraft
  const [cedge, setCedge] = useState(null) // the circuit editor: the metal edge a pad would go on
  useEffect(() => {
    setJdraft([])
    setJcursor(null)
    setCedge(null)
  }, [junctionDraw?.id, junctionDraw?.mode])
  function jFinish() {
    const jd = jdrawRef.current
    const pts = jdraftRef.current
    setJdraft([])
    setJcursor(null)
    if (jd?.circuit) {
      if (pts.length < 2) return
      const made = addWire(jd.spec, pts.map((q) => toLocalUm(jd.pose, q)), jd.wireWidth) // null: no width set for new wires
      if (made) onJunctionDraw?.(jd.id, { spec: made.spec, picked: { type: 'wire', id: made.id } })
      return
    }
    if (jd && pts.length >= 2) onJunctionDraw?.(jd.id, { paths: [...jd.paths, pts.map((q) => jToLocal(jd, q))], junctions: jd.junctions })
  }
  // The circuit editor: the metal edge under the pointer where a pad would go ({ at, dir } in the design's frame, with the
  // edge p-q to show). The circuit's own shapes, junction metal and other cut-outs are not edges a pad sits on.
  function circuitEdge(world) {
    const jd = jdrawRef.current
    if (!jd?.circuit) return null
    const shapes = drawnShapes.filter((s) => !s.helper && s.polygons?.length && s.component !== jd.id && s.kind !== 'junction' && !s.cuts_metal)
    const hit = nearestFacedEdge(shapes, world, EDGE_PICK_PX / cam.scale)
    return hit ? { ...padOnEdge(hit, world, EDGE_MIDDLE_PX / cam.scale), p: hit.p, q: hit.q } : null
  }
  // A click with the circuit editor (button 2 is a right-click): adds, picks, moves, turns round or removes a pad, wire
  // or junction, as the mode says.
  function circuitClick(jd, world, shift, button) {
    const tol = (10 / cam.scale) * 1e3 // um
    const local = toLocalUm(jd.pose, world)
    const send = (spec, picked) => onJunctionDraw?.(jd.id, { spec, picked })
    if (jd.mode === 'wire') {
      if (button === 2) return
      const last = jdraftRef.current.at(-1)
      const r = pointAt(world, shift, last ? { x: last[0], y: last[1] } : null)
      if (last && Math.hypot(r.x - last[0], r.y - last[1]) < 1e-9) return jFinish() // the same point again (a double-click) ends it
      setJdraft((d) => [...d, [r.x, r.y]])
      return
    }
    if (jd.mode === 'junction') {
      // a click on a junction takes it away (a right-click turns it round); on a wire, puts one there, pointing along it
      const on = itemAt(jd.spec, local, tol, ['junction'])
      if (on) return button === 2 ? send(flipJunction(jd.spec, on.id), on) : send(removeItem(jd.spec, on), null)
      if (button === 2) return
      const made = placeJunction(jd.spec, local, tol * 1.5, jd.junction)
      if (made) send(made.spec, { type: 'junction', id: made.id })
      return
    }
    // 'pad' and 'select': a click on a pad picks it (a right-click turns it round); with a pad picked, a click on a metal edge
    // moves it there; in 'pad' mode a click on an edge adds a pad; 'select' picks a junction or a wire as well
    const on = itemAt(jd.spec, local, tol, jd.mode === 'pad' ? ['pad'] : ['junction', 'pad', 'wire'])
    if (on) {
      if (button === 2 && on.type === 'junction') return send(flipJunction(jd.spec, on.id), on)
      if (button === 2 && on.type === 'pad') return send(flipPad(jd.spec, on.id), on)
      if (button === 2) return
      return send(jd.spec, on)
    }
    if (button === 2) return
    const edge = circuitEdge(world)
    if (!edge) return send(jd.spec, null)
    const at = toLocalUm(jd.pose, edge.at)
    const dir = toLocalAngle(jd.pose, edge.dir)
    if (jd.picked?.type === 'pad') return send(movePad(jd.spec, jd.picked.id, at, dir), jd.picked)
    if (jd.mode !== 'pad' || !jd.pad) return send(jd.spec, null) // jd.pad: the new pad's sizes, once they are all set
    const made = addPad(jd.spec, at, dir, jd.pad)
    send(made.spec, { type: 'pad', id: made.id })
  }
  function jClick(world, shift, button = 0) {
    const jd = jdrawRef.current
    if (!jd) return
    if (jd.circuit) return circuitClick(jd, world, shift, button)
    if (jd.mode === 'path') {
      const last = jdraftRef.current.at(-1)
      const r = pointAt(world, shift, last ? { x: last[0], y: last[1] } : null)
      if (last && Math.hypot(r.x - last[0], r.y - last[1]) < 1e-9) return jFinish() // the same point again (a double-click) ends it
      setJdraft((d) => [...d, [r.x, r.y]])
      return
    }
    // Placing junctions: a click on one takes it away and a right-click turns it round. A click on a path puts one
    // there, pointing along the path.
    const tol = 10 / cam.scale
    const near = jd.junctions.findIndex((j) => {
      const q = jToWorld(jd, [j.x, j.y])
      return Math.hypot(q[0] - world[0], q[1] - world[1]) < tol
    })
    if (near >= 0) {
      let next
      if (button === 2) next = jd.junctions.map((j, k) => (k === near ? { ...j, angle: jRound(((j.angle ?? 0) + 180) % 360) } : j))
      else next = jd.junctions.filter((_, k) => k !== near)
      onJunctionDraw?.(jd.id, { paths: jd.paths, junctions: next })
      return
    }
    if (button === 2) return
    const best = nearestOnPaths(jd, world, tol * 1.5)
    if (!best) return
    const [x, y] = jToLocal(jd, best.q)
    const angle = jRound((Math.atan2(best.lb[1] - best.la[1], best.lb[0] - best.la[0]) * 180) / Math.PI)
    onJunctionDraw?.(jd.id, { paths: jd.paths, junctions: [...jd.junctions, { x, y, angle }] })
  }
  // The key listener below is added once, while the page's handler changes every render, so the keys reach the
  // current handlers through this ref.
  const jKeysRef = useRef(null)
  jKeysRef.current = { finish: jFinish, draw: (...args) => onJunctionDraw?.(...args) }
  useEffect(() => {
    if (!junctionDraw) return undefined
    const onKey = (e) => {
      if (isTypingIn(e.target)) return
      const jd = jdrawRef.current
      const drafting = jdraftRef.current.length > 0
      const { finish, draw } = jKeysRef.current
      if (e.key === 'Enter') finish()
      else if (jd?.circuit && !drafting && jd.picked && e.key === 'Delete') {
        // the picked pad, wire or junction (Delete only: a wire just finished is picked, and Backspace takes points back)
        draw(jd.id, { spec: removeItem(jd.spec, jd.picked), picked: null })
      } else if (jd?.circuit && !drafting && jd.picked && e.key === 'Escape') draw(jd.id, { spec: jd.spec, picked: null })
      else if (e.key === 'Escape') setJdraft([])
      else if (e.key === 'Backspace') setJdraft((d) => d.slice(0, -1))
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [Boolean(junctionDraw)]) // eslint-disable-line react-hooks/exhaustive-deps

  const spot = (pt) => {
    const pose = pt.owner && pt.rel ? poseOf(pt.owner) : null
    if (!pose) return [pt.x, pt.y]
    const off = offsetOf(pt.owner)
    return [pose[0] + pt.rel[0] + off[0], pose[1] + pt.rel[1] + off[1]]
  }

  // Align edges: the edge under the pointer, as { instance (a component of this chip, else null), label, edge (its
  // spec), point, normal, p, q }. The first pick takes an edge of a component of this chip. The second takes an edge of
  // anything drawn: a component, a cut-out (opposite the other chip, a flux hole), the ground, or another chip in X-ray.
  function alignEdgeAt(world, first) {
    const tol = EDGE_PICK_PX / cam.scale
    const mine = drawnShapes.filter((s) => !s.helper && s.polygons?.length && ids.has(s.component))
    const others = first ? [] : [
      ...drawnShapes.filter((s) => !s.helper && s.polygons?.length && !ids.has(s.component)).map((s) => ({ ...s, label: 'a cut-out' })),
      ...(design?.ground ?? []).map((g) => ({ component: null, polygons: g.polygons, label: 'the ground' })),
      ...xray.flatMap((x) => [
        ...(x.parts ?? []).map((p) => ({ component: null, polygons: p.polygons, label: `${p.component} (${x.label})` })),
        ...(x.ground ?? []).map((polys) => ({ component: null, polygons: polys, label: `the ground of ${x.label}` })),
      ]),
    ]
    const hit = nearestFacedEdge([...mine, ...others], world, tol)
    if (!hit) return null
    const dx = hit.q[0] - hit.p[0]
    const dy = hit.q[1] - hit.p[1]
    const s = Math.max(0, Math.min(1, ((world[0] - hit.p[0]) * dx + (world[1] - hit.p[1]) * dy) / (dx * dx + dy * dy)))
    const base = { instance: null, label: hit.shape.label ?? hit.shape.component, edge: null, point: [hit.p[0] + s * dx, hit.p[1] + s * dy], normal: hit.n, p: hit.p, q: hit.q }
    const info = ids.has(hit.shape.component) && instances?.[hit.shape.component]
    if (!info || !Number.isFinite(info.x)) return base
    const pose = { x: info.x, y: info.y, rotation: info.rotation ?? 0, mirror: Boolean(info.mirror) }
    const at = edgeAt(hit.shape, pose, hit.p, hit.q, world, EDGE_MIDDLE_PX / cam.scale, gridUnit)
    return { ...base, instance: hit.shape.component, label: hit.shape.component, ...(at ? { edge: at.edge, point: at.point, normal: at.normal } : {}) }
  }

  // A click while one of the measure tools is on: a ruler point, or the tool's own kind of point.
  function addMeasurePoint(world, shift) {
    if (mode === 'align') {
      const first = !alignPicks?.first || alignPicks.second
      const hit = alignEdgeAt(world, first)
      if (!hit) return
      if (first) setAlignPicks({ first: hit })
      else {
        const n1 = alignPicks.first.normal
        const facing = n1[0] * hit.normal[0] + n1[1] * hit.normal[1] < 0 ? 'touch' : 'flush'
        setAlignPicks({ ...alignPicks, second: hit, face: facing, gap: '0' })
      }
      return
    }
    if (mode === 'split') {
      // A point of the line to split along, snapped like a ruler point. The last point clicked again ends the line.
      if (splitBusy) return
      const last = splitPts.at(-1)
      const p = pointAt(world, shift, last ? { x: last[0], y: last[1] } : null)
      if (last && Math.hypot(p.x - last[0], p.y - last[1]) <= 3 / cam.scale) {
        finishSplit()
        return
      }
      setSplitNote(null)
      setSplitPts([...splitPts, [p.x, p.y]])
      setMeasures((m) => ({ ...m, pending: p, cursor: p })) // the live piece to the pointer, and Shift's lock, start here
      return
    }
    if (mode === 'terminate') {
      // The clicked point, snapped like a ruler point, is the end to terminate.
      const p = pointAt(world, false, null)
      setTermEdit({ point: [p.x, p.y], owner: p.owner && ids.has(p.owner) ? p.owner : null, method: null })
      return
    }
    setMeasures((m) => {
      const p = pointAt(world, shift, m.pending && { x: spot(m.pending)[0], y: spot(m.pending)[1] })
      if (!m.pending) return { ...m, pending: p, cursor: p }
      if (Math.hypot(p.x - spot(m.pending)[0], p.y - spot(m.pending)[1]) === 0) return { ...m, pending: null, cursor: null }
      return { done: [...m.done, { a: m.pending, b: p }], pending: null, cursor: null }
    })
  }

  // the line is done: split along it (two points at least), then start a new line
  async function finishSplit() {
    const pts = splitPtsRef.current
    if (splitBusy || pts.length < 2 || !onSplit) return
    setSplitBusy(true)
    setSplitNote(null)
    try {
      const err = await onSplit(pts)
      setSplitNote(err || null)
    } catch (e) {
      setSplitNote(String(e?.message ?? e))
    } finally {
      setSplitBusy(false)
      setSplitPts([])
      setMeasures(emptyMeasures())
    }
  }
  const splitKeysRef = useRef(null)
  splitKeysRef.current = { mode, finish: finishSplit }

  // Switches a measure tool on, or off when it is the one already on (or kind is null), and drops what was measured.
  function toggleMeasuring(kind) {
    const next = kind && kind !== mode ? kind : null
    setMode(next)
    measuringRef.current = next !== null
    setMeasures(emptyMeasures())
    setSmartEdit(null)
    setTermEdit(null)
    setAlignPicks(null)
    setSplitPts([])
    setSplitNote(null)
  }

  // Esc: drop what is measured, a second Esc leaves measuring; M switches the ruler on and off
  useEffect(() => {
    const onKey = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'Escape' && measuringRef.current) {
        const m = measuresRef.current
        if (termEditRef.current) setTermEdit(null)
        else if (splitPtsRef.current.length) {
          setSplitPts([])
          setMeasures(emptyMeasures())
        } else if (alignPicksRef.current) setAlignPicks(null)
        else if (smartEditRef.current) setSmartEdit(null)
        else if (m.done.length || m.pending) setMeasures(emptyMeasures())
        else toggleMeasuring(null)
      } else if (e.key === 'Enter' && splitKeysRef.current?.mode === 'split' && !isTypingIn(e.target)) {
        e.preventDefault()
        splitKeysRef.current.finish()
      } else if ((e.key === 'm' || e.key === 'M') && !isTypingIn(e.target)) {
        toggleMeasuring(measuringRef.current ? null : 'measure')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // A press on the canvas background starts the gesture the active tool calls for: a click that puts a point down, a
  // selection or area box, a move of the selection, or a pan.
  function startPan(e) {
    if (e.button !== 0) return
    touched.current = true
    if (edgeHoverRef.current) {
      // A pin is picked and the pointer is on an edge of another component: a click holds the pin there (a drag still pans).
      startGesture({ kind: 'pan', edge: edgeHoverRef.current, origin: [e.clientX, e.clientY], last: [e.clientX, e.clientY], moved: false })
      return
    }
    if (jdrawRef.current) {
      // the junction tool: a click puts a point down (a drag still pans)
      startGesture({ kind: 'pan', jdraw: true, origin: [e.clientX, e.clientY], world: worldOf(e), shift: e.shiftKey, last: [e.clientX, e.clientY], moved: false })
      return
    }
    if (measuringRef.current) {
      startGesture({ kind: 'pan', measure: true, origin: [e.clientX, e.clientY], world: worldOf(e), shift: e.shiftKey, last: [e.clientX, e.clientY], moved: false })
      return
    }
    if (moveTool && !placing && startMoveAll(e)) return
    if ((placing && placeMode === 'area') || regionDraw) {
      const r = wrapRef.current.getBoundingClientRect()
      startGesture({ kind: 'box', area: true, region: !placing && regionDraw, start: [e.clientX, e.clientY], rect: [r.left, r.top], world: worldOf(e), moved: false })
      return
    }
    if (selectTool || bumpsOnly || isAdditive(e)) {
      // A selection box (the Select tool, or Ctrl / Shift held): what it meets is selected, or added to the selection
      // when a key is held.
      const r = wrapRef.current.getBoundingClientRect()
      startGesture({ kind: 'box', start: [e.clientX, e.clientY], rect: [r.left, r.top], world: worldOf(e), additive: isAdditive(e), moved: false })
      return
    }
    startGesture({ kind: 'pan', last: [e.clientX, e.clientY], moved: false, world: worldOf(e) })
  }

  // What can be picked by name: a component of the design, or a route. A press on one with Ctrl / Shift held adds it to
  // the selection (or takes it out); a press on one of a selection of several drags them all together.
  const pickable = (name) => ids.has(name) || Boolean(selectableRoutes?.has(name)) || Boolean(routeComponents?.has(name))
  const isJunction = (name) => Boolean(junctionComponents?.has(name))
  function pressPart(e, name) {
    if (e.button !== 0 || measuringRef.current || !pickable(name)) return false
    if (isAdditive(e)) {
      e.stopPropagation()
      onToggleSelect?.(name)
      return true
    }
    if (selection && selection.size > 1 && selection.parts.has(name)) {
      e.stopPropagation()
      startGesture({ kind: 'group', start: [e.clientX, e.clientY], moved: false })
      return true
    }
    return false
  }

  // A press on a drawn part (its metal or its cut-out): the active tool's gesture, the selection gestures, or else a
  // drag of the component or a pick of the route.
  function onPartDown(e, name) {
    if (jdrawRef.current) return // the junction tool: the canvas takes the click and puts a point down there
    if (routePoints && e.button === 0 && !measuringRef.current && endOfPart(name)) return pickPoint(e, { kind: 'end', which: endOfPart(name) })
    if (edgeHoverRef.current && e.button === 0) {
      e.stopPropagation()
      startPan(e)
      return
    }
    if (moveTool && !placing && !measuringRef.current && startMoveAll(e)) return
    if (bumpsOnly && e.button === 0 && !placing && !measuringRef.current) {
      // Bumps only: a component or route is not picked, and a press on it starts a selection box as on the background.
      e.stopPropagation()
      startPan(e)
      return
    }
    if (placing) {
      e.stopPropagation()
      startPan(e)
      return
    }
    if (lengthTool && e.button === 0) {
      // the Route length tool: a route says its length where it was clicked; anything else clears it
      e.stopPropagation()
      setRouteLength(routeComponents?.has(name) ? { conn: routeComponents.get(name), at: worldOf(e) } : null)
      return
    }
    if (isJunction(name)) {
      // a junction between two pins: a click opens its connection (it moves with its pins, not on its own)
      if (measuringRef.current || e.button !== 0) return
      e.stopPropagation()
      onSelectJunction?.(junctionComponents.get(name))
      return
    }
    if (pressPart(e, name)) return
    if (ids.has(name)) return startDrag(e, name)
    if (routeComponents?.has(name)) {
      if (measuringRef.current || e.button !== 0) return
      e.stopPropagation()
      onSelectRoute?.(routeComponents.get(name))
    }
  }

  // A press on a bump, hardstop or flux hole: picks it (or adds it to the selection) and starts dragging it, or the
  // selected markers with it.
  function startFixture(e, f) {
    if (e.button !== 0 || measuringRef.current) return
    e.stopPropagation()
    if (placing) return startPan(e)
    if (bumpsOnly && f.kind !== 'bump') return startPan(e) // bumps only: a hardstop or flux hole is not picked
    if (bumpsOnly && !isAdditive(e)) onSelectMany?.([], false) // and a component selected before is let go
    if (isAdditive(e)) return onSelectFixture?.(f.id, true)
    const together = selectedMarkers?.has(f.id) && selectedMarkers.size > 1
    if (!together) onSelectFixture?.(f.id, false)
    startMarkers(e, f, together ? [...selectedMarkers] : [f.id])
  }

  // a drag of markers: `ids` move together by what the pointer moves (snapped like the one under it, `f`)
  function startMarkers(e, f, ids) {
    startGesture({ kind: 'fixture', id: f.id, ids, start: [e.clientX, e.clientY], origin: [f.lx, f.ly], moved: false })
  }

  // The Move tool: a press anywhere starts dragging the whole selection
  function startMoveAll(e) {
    if (e.button !== 0) return false
    e.stopPropagation()
    startGesture({ kind: 'moveAll', start: [e.clientX, e.clientY], moved: false })
    return true
  }

  function startDrag(e, id) {
    if (e.button !== 0) return
    if (measuringRef.current) return // a click on a component measures, it does not select or move it
    e.stopPropagation()
    const inst = doc.instances.find((i) => i.id === id)
    onSelect?.(id)
    const movable = inst && !instances?.[id]?.placed_by && !inst.locked
    if (!movable) return
    startGesture({ kind: 'drag', id, start: [e.clientX, e.clientY], origin: [inst.x, inst.y], moved: false })
  }

  function startHandle(e, handle) {
    if (e.button !== 0) return
    e.stopPropagation()
    startGesture({ kind: 'param', handle, start: [e.clientX, e.clientY], delta: 0, moved: false })
  }

  // Align points: a waypoint or an end picked (again: let go); a third pick starts over from it
  function pickPoint(e, ref) {
    if (e.button !== 0) return
    e.stopPropagation()
    const key = (r) => (r.kind === 'wp' ? `w${r.index}` : `e${r.which}`)
    setPointPicks((picks) => {
      if (picks.some((r) => key(r) === key(ref))) return picks.filter((r) => key(r) !== key(ref))
      return picks.length >= 2 ? [ref] : [...picks, ref]
    })
  }
  // the end ('a' / 'b') whose component - or one snapped to it - is `name`, else null
  const endOfPart = (name) => ['a', 'b'].find((w) => routeEdit?.endParts?.[w]?.includes(name)) ?? null
  const pickedPoint = (ref) => pointPicks.findIndex((r) => r.kind === ref.kind && r.index === ref.index && r.which === ref.which)

  useEffect(() => {
    setPointPicks([])
  }, [routePoints, routeEdit?.id])

  useEffect(() => {
    if (!routePoints) return undefined
    const onKey = (e) => e.key === 'Escape' && setPointPicks([])
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [routePoints])

  // Make colinear: the first piece clicked stays, the second is moved onto its line. Diagonal / corner: a slanted piece clicked
  // first is squared at once; otherwise the first piece and the second become one diagonal (the first again: let go)
  function pickPiece(e, i) {
    if (e.button !== 0) return
    e.stopPropagation()
    if (routeCorner) {
      const chain = [routeEdit.a, ...routeEdit.points, routeEdit.b]
      let r = null
      if (alignFrom === i) r = {}
      else if (alignFrom === null && !pieceAxis(chain[i], chain[i + 1])) r = squarePiece(routeEdit.a, routeEdit.points, routeEdit.b, i, { flip: e.shiftKey })
      else if (alignFrom !== null) r = joinPieces(routeEdit.a, routeEdit.points, routeEdit.b, alignFrom, i)
      if (!r) {
        setAlignFrom(i)
        setAlignNote(null)
        return
      }
      setAlignNote(r.error ?? null)
      if (r.points) onRouteChange?.(routeEdit.id, r.points, true)
      setAlignFrom(null)
      return
    }
    if (alignFrom === null) {
      setAlignFrom(i)
      setAlignNote(null)
      return
    }
    const r = alignPieces(routeEdit.a, routeEdit.points, routeEdit.b, alignFrom, i)
    if (r.error) setAlignNote(r.error)
    else {
      setAlignNote(null)
      onRouteChange?.(routeEdit.id, r.points, true)
    }
    setAlignFrom(null)
  }

  useEffect(() => {
    if (!(routeAlign || routeCorner) || !routeEdit) {
      setAlignFrom(null)
      setAlignNote(null)
    }
  }, [routeAlign, routeCorner, routeEdit?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!routeAlign && !routeCorner) return undefined
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setAlignFrom(null)
        setAlignNote(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [routeAlign, routeCorner])

  // Delete / Backspace removes the waypoint whose box is open (not when it is locked, nor while a value is being typed)
  useEffect(() => {
    if (!wpEdit || !routeEdit || routeEdit.id !== wpEdit.id) return undefined
    const onKey = (e) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) return
      e.preventDefault() // the key is the waypoint's, locked or not: the page does not take it for the route
      const pt = routeEdit.points[wpEdit.index]
      if (!pt || isLocked(pt)) return
      onRouteChange?.(routeEdit.id, removeAt(routeEdit.points, wpEdit.index), true)
      setWpEdit(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }) // eslint-disable-line react-hooks/exhaustive-deps

  function startLead(e, which) {
    if (e.button !== 0) return
    e.stopPropagation()
    touched.current = true
    const lead = routeEdit.leads[which]
    startGesture({ kind: 'lead', id: routeEdit.id, which, pin: lead.pin, dir: lead.dir, start: [e.clientX, e.clientY], moved: false })
  }

  // The points a waypoint snaps onto (pins, corners of the other components, the lead tips and the other waypoints) and
  // the points whose x or y it lines up with (the same without the corners, which would crowd the guide lines).
  function snapSources(skip) {
    const own = `${routeEdit.id}_route`
    const points = []
    for (const info of Object.values(instances ?? {})) for (const p of info.ports ?? []) points.push([p.x, p.y])
    for (const sh of design?.shapes ?? []) {
      if (sh.helper || sh.component === own) continue
      for (const poly of sh.polygons ?? []) for (const ring of poly) for (const pt of ring) if (points.length < MAX_SNAP_CORNERS) points.push([pt[0], pt[1]])
    }
    const route = [routeEdit.a, routeEdit.b, routeEdit.leads?.a?.pin, routeEdit.leads?.b?.pin, ...routeEdit.points.filter((_, k) => k !== skip)].filter(Boolean)
    return { points: [...route, ...points], align: route }
  }

  // A waypoint (index i) or the "+" of piece i (inserting: a new waypoint at i) is grabbed.
  function startRoute(e, index, inserting) {
    if (e.button !== 0) return
    e.stopPropagation()
    touched.current = true
    const near = snapOn ? snapSources(inserting ? -1 : index) : null
    // A locked waypoint stays where it is, though a click still opens its box.
    const locked = !inserting && isLocked(routeEdit.points[index])
    startGesture({ kind: 'route', locked,
      id: routeEdit.id, a: routeEdit.a, b: routeEdit.b, base: routeEdit.points, index, inserting, start: [e.clientX, e.clientY], moved: false, points: routeEdit.points, near })
  }

  // a press becomes a drag once the pointer has gone more than `px` from where it was pressed
  const draggedPast = (g, e, px) => g.moved || Math.abs(e.clientX - g.start[0]) + Math.abs(e.clientY - g.start[1]) > px
  // how far the pointer has gone since the press, in mm (x through the mirror, y up)
  const dragMm = (g, e) => [(mxRef.current * (e.clientX - g.start[0])) / camRef.current.scale, -(e.clientY - g.start[1]) / camRef.current.scale]

  // Where Shift puts a dragged route point `w`. A new point lines up with the point before it (chain[index]). A
  // waypoint being moved stays on the horizontal or vertical line through where it was, whichever the pointer has gone
  // further along.
  function shiftLockedPoint(g, chain, w) {
    const was = !g.inserting && g.base[g.index]
    if (!was) return constrain(chain[g.index], w)
    if (Math.abs(w[0] - was[0]) >= Math.abs(w[1] - was[1])) return [w[0], was[1]]
    return [was[0], w[1]]
  }

  function onMouseMove(e) {
    const g = gesture.current
    if (!g) return
    if (g.kind === 'lead') {
      g.moved = draggedPast(g, e, DRAG_SLOP_PX)
      if (!g.moved) return
      const w = worldOf(e)
      g.mm = Math.max(0, Math.round(((w[0] - g.pin[0]) * g.dir[0] + (w[1] - g.pin[1]) * g.dir[1]) * 1e3) / 1e3) // how far along the pin's direction
      onLeadChange?.(g.id, g.which, g.mm, false)
      return
    }
    if (g.kind === 'route') {
      g.moved = draggedPast(g, e, DRAG_SLOP_PX)
      if (!g.moved || g.locked) return
      const chain = chainOf(g.a, g.base, g.b)
      const w = g.near ? snapWaypoint(worldOf(e), { ...g.near, radius: SNAP_PX / camRef.current.scale, grid }) : worldOf(e)
      const free = e.altKey || routeFreeAngle
      const p = e.shiftKey ? shiftLockedPoint(g, chain, w) : w
      // A straight vertical or horizontal piece is pushed sideways as a whole (its ends become waypoints), unless one of
      // its ends is locked. A slanted piece gets a new point.
      const straight = g.inserting && pieceAxis(chain[g.index], chain[g.index + 1])
      if (straight && pieceLocked(g.base, g.index)) return
      if (g.inserting) g.points = pushPiece(g.a, g.base, g.b, g.index, w) ?? insertAt(g.base, g.index, p)
      else g.points = dragWaypoint(g.a, g.base, g.b, g.index, p, { free })
      g.changed = true
      onRouteChange?.(g.id, g.points, false)
      return
    }
    if (g.kind === 'box') {
      g.last = [e.clientX, e.clientY]
      g.moved = draggedPast(g, e, CLICK_SLOP_PX)
      if (g.moved) setBox({ x0: g.start[0] - g.rect[0], y0: g.start[1] - g.rect[1], x1: e.clientX - g.rect[0], y1: e.clientY - g.rect[1] })
      return
    }
    if (g.kind === 'group') {
      g.moved = draggedPast(g, e, DRAG_SLOP_PX)
      if (!g.moved) return
      g.delta = dragMm(g, e)
      const root = grid > 0 && doc.instances.find((i) => i.id === moving?.roots?.[0])
      if (root) {
        const [tx, ty] = snapXY([root.x + g.delta[0], root.y + g.delta[1]])
        g.delta = [tx - root.x, ty - root.y]
      }
      setDrag({ id: null, names: moving?.names ?? new Set(), dx: g.delta[0], dy: g.delta[1] })
      return
    }
    if (g.kind === 'fixture') {
      g.moved = draggedPast(g, e, DRAG_SLOP_PX)
      if (!g.moved) return
      g.delta = dragMm(g, e)
      if (grid > 0) {
        const [tx, ty] = snapXY([g.origin[0] + g.delta[0], g.origin[1] + g.delta[1]])
        g.delta = [tx - g.origin[0], ty - g.origin[1]]
      }
      setFixDrag({ id: g.id, ids: new Set(g.ids ?? [g.id]), dx: g.delta[0], dy: g.delta[1] })
      if ((g.ids?.length ?? 1) === 1) onFixtureMove?.(g.id, g.origin[0] + g.delta[0], g.origin[1] + g.delta[1], false)
      return
    }
    if (g.kind === 'moveAll') {
      g.moved = draggedPast(g, e, DRAG_SLOP_PX)
      if (!g.moved) return
      g.delta = dragMm(g, e)
      if (grid > 0) g.delta = snapXY(g.delta)
      setDrag({ id: null, names: moving?.names ?? new Set(selected ? [selected] : []), dx: g.delta[0], dy: g.delta[1] })
      setFixDrag({ id: null, ids: new Set(selectedMarkers ?? []), dx: g.delta[0], dy: g.delta[1] })
      return
    }
    if (g.kind === 'param') {
      g.moved = draggedPast(g, e, DRAG_SLOP_PX)
      if (!g.moved) return
      g.delta = deltaForDrag(g.handle, ...dragMm(g, e))
      setParamDrag({ key: g.handle.key, delta: g.delta })
      onParamDrag?.(g.handle, g.delta, false)
      return
    }
    if (g.kind === 'pan') {
      const dx = e.clientX - g.last[0]
      const dy = e.clientY - g.last[1]
      g.last = [e.clientX, e.clientY]
      if (g.measure || g.jdraw || g.edge) {
        // A click that measures, puts a point down or picks an edge may jiggle a little; a real drag pans.
        g.moved = g.moved || Math.abs(e.clientX - g.origin[0]) + Math.abs(e.clientY - g.origin[1]) > CLICK_SLOP_PX
      } else {
        g.moved = true
      }
      if (!g.measure || g.moved) {
        // The moves of one frame make one pan: a mouse sends several a frame, and each would redraw every component.
        g.pan = [(g.pan?.[0] ?? 0) + dx, (g.pan?.[1] ?? 0) + dy]
        const flush = () => {
          g.panFrame = 0
          const [px, py] = g.pan
          g.pan = null
          setCamera((c) => (c ? { ...c, cx: c.cx - px / c.scale, cy: c.cy + py / c.scale } : c))
        }
        if (!g.panFrame) g.panFrame = onNextFrame(flush)
      }
    } else {
      let [dx, dy] = dragMm(g, e)
      if (grid > 0 && g.origin) {
        const [tx, ty] = snapXY([g.origin[0] + dx, g.origin[1] + dy])
        dx = tx - g.origin[0]
        dy = ty - g.origin[1]
      }
      g.moved = draggedPast(g, e, DRAG_SLOP_PX)
      if (g.moved) {
        g.delta = [dx, dy]
        setDrag({ id: g.id, dx, dy })
      }
    }
  }

  function onMouseUp() {
    const g = gesture.current
    gesture.current = null
    if (g?.pan) {
      // Apply the pan moves not drawn yet, so the view ends where the mouse was let go.
      if (g.panFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(g.panFrame)
      const [px, py] = g.pan
      g.pan = null
      g.panFrame = 0
      setCamera((c) => (c ? { ...c, cx: c.cx - px / c.scale, cy: c.cy + py / c.scale } : c))
    }
    window.removeEventListener('mousemove', windowMove)
    window.removeEventListener('mouseup', windowUp)
    if (g?.kind === 'lead') {
      if (g.moved) onLeadChange?.(g.id, g.which, g.mm, true)
      return
    }
    if (g?.kind === 'route') {
      if (!g.moved && !g.inserting) setWpEdit({ id: g.id, index: g.index }) // a click on a waypoint opens its box
      if (g.moved && g.changed) onRouteChange?.(g.id, g.points, true)
      else if (!g.moved && g.inserting) {
        // A click on a "+" breaks the line in the middle of its piece, unless the piece is straight with a locked end.
        const straightAndLocked = pieceAxis(...[g.a, ...g.base, g.b].slice(g.index, g.index + 2)) && pieceLocked(g.base, g.index)
        if (!straightAndLocked) onRouteChange?.(g.id, insertAt(g.base, g.index, midpoints(chainOf(g.a, g.base, g.b))[g.index]), true)
      }
      return
    }
    if (g?.kind === 'box') {
      setBox(null)
      if (g.area) {
        const here = worldRef.current({ clientX: g.last?.[0] ?? g.start[0], clientY: g.last?.[1] ?? g.start[1] })
        if (g.moved) (g.region ? onRegion : onPlaceArea)?.([...snapXY(g.world), ...snapXY(here)])
        return
      }
      if (g.moved) {
        const here = worldRef.current({ clientX: g.last?.[0] ?? g.end?.[0] ?? g.start[0], clientY: g.last?.[1] ?? g.end?.[1] ?? g.start[1] })
        const rect = [g.world[0], g.world[1], here[0], here[1]]
        if (bumpsOnly) {
          // Only the bumps in the box are picked, not the components, routes, hardstops or holes there. Without Ctrl or
          // Shift, what was selected before is let go.
          if (!g.additive) {
            onSelectMany?.([], false)
            onSelectFixture?.(null)
          }
          const bumps = markersIn(fixtures.filter((f) => f.kind === 'bump'), rect).map((m) => m.id)
          if (bumps.length) onSelectMarkers?.(bumps, g.additive)
          return
        }
        onSelectMany?.(inBox(boxes, rect).filter(pickable), g.additive)
        const caught = markersIn(fixtures, rect).map((m) => m.id)
        if (caught.length) onSelectMarkers?.(caught, g.additive)
      } else if (!g.additive) {
        onSelect?.(null)
        onSelectFixture?.(null)
      }
      return
    }
    if (g?.kind === 'group') {
      setDrag(null)
      if (g.moved && g.delta) {
        onGroupMove?.(g.delta[0], g.delta[1])
        const probe = moving?.roots?.[0]
        const at = probe && instances?.[probe]
        if (at) setHold({ names: moving.names, probe, dx: g.delta[0], dy: g.delta[1], tx: at.x + g.delta[0], ty: at.y + g.delta[1] })
      }
      return
    }
    if (g?.kind === 'fixture') {
      setFixDrag(null)
      if (g.moved && g.delta) {
        if ((g.ids?.length ?? 1) > 1) onMarkersMove?.(g.ids, g.delta[0], g.delta[1])
        else onFixtureMove?.(g.id, g.origin[0] + g.delta[0], g.origin[1] + g.delta[1], true)
      }
      return
    }
    if (g?.kind === 'moveAll') {
      setDrag(null)
      setFixDrag(null)
      if (g.moved && g.delta) onMoveSelection?.(g.delta[0], g.delta[1])
      return
    }
    if (g?.kind === 'param') {
      setParamDrag(null)
      if (g.moved) onParamDrag?.(g.handle, g.delta, true)
      else onActiveParam?.({ param: g.handle.param, index: g.handle.index ?? null })
      return
    }
    if (g?.kind === 'drag' && g.moved && g.delta) {
      const round = grid > 0 ? (v) => onGridValue(v, grid) : round4
      onMove?.(g.id, round(g.origin[0] + g.delta[0]), round(g.origin[1] + g.delta[1]))
      // The build takes a moment: the component is held where it was dropped, so it does not jump back meanwhile.
      setHold({ id: g.id, dx: g.delta[0], dy: g.delta[1], tx: round(g.origin[0] + g.delta[0]), ty: round(g.origin[1] + g.delta[1]) })
    } else if (g?.kind === 'pan' && !g.moved) {
      if (g.edge) onEdgePick?.({ instance: g.edge.instance, edge: g.edge.edge })
      else if (g.jdraw) jClick(g.world, g.shift)
      else if (g.measure) addMeasurePoint(g.world, g.shift)
      else if (placing && placeMode !== 'area' && g.world) onPlaceFixture?.(...snapXY(g.world))
      else {
        onSelect?.(null)
        onSelectFixture?.(null)
      }
    }
    setDrag(null)
  }

  const camRef = useRef(cam)
  const onMove_ = useRef(onMove)
  onMove_.current = onMove
  const worldRef = useRef(worldOf)
  worldRef.current = worldOf
  useEffect(() => {
    camRef.current = cam
    latest.current = { move: onMouseMove, up: onMouseUp }
  })
  useEffect(
    () => () => {
      window.removeEventListener('mousemove', windowMove)
      window.removeEventListener('mouseup', windowUp)
    },
    [windowMove, windowUp],
  )

  // A component just taken from the library follows the pointer (its origin under it) until a click on the canvas puts it down.
  useEffect(() => {
    if (!carrying) return undefined
    const inst = doc.instances.find((i) => i.id === carrying)
    if (!inst) return undefined
    const inside = (e) => {
      const r = wrapRef.current?.getBoundingClientRect()
      return r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
    }
    const at = (e) => { // the camera may change while a component is carried; on the grid when snapping
      const w = worldRef.current(e)
      const gr = gridRef.current
      return gr > 0 ? [onGridValue(w[0], gr), onGridValue(w[1], gr)] : w
    }
    const onMove = (e) => {
      if (!inside(e)) return
      const w = at(e)
      setDrag({ id: carrying, dx: w[0] - inst.x, dy: w[1] - inst.y })
    }
    const onDown = (e) => {
      if (!inside(e) || e.button !== 0) return
      e.stopPropagation()
      e.preventDefault()
      const w = at(e)
      setDrag(null)
      onMove_.current?.(carrying, gridRef.current > 0 ? w[0] : round4(w[0]), gridRef.current > 0 ? w[1] : round4(w[1]))
      onCarryEnd?.()
    }
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      setDrag(null)
      onCarryCancel?.(carrying)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [carrying]) // eslint-disable-line react-hooks/exhaustive-deps

  const connected = new Set(doc.connections.flatMap((c) => [portKey(c.a.instance, c.a.port), portKey(c.b.instance, c.b.port)]))
  const gridView = gridSet.show ? gridLines(gridSet.spacing, cam, size, mx) : { d: '', step: gridSet.spacing, label: '' }
  const markerById = useMemo(() => new Map(fixtures.map((f) => [f.id, f])), [fixtures])
  const isMarkerSelected = (id) => selectedFixture === id || Boolean(selectedMarkers?.has(id))
  const selKey = selectedMarkers ? [...selectedMarkers].join(',') : ''
  // The press handler of the marker layer. The layer is memoized, so it calls the handler of the latest render through
  // this ref: a press then sees the current placing and bumps-only state, not the ones of the render that built it.
  const markerPressRef = useRef(null)
  markerPressRef.current = (e) => {
    const group = e.target.closest?.('[data-underbump-group]')?.getAttribute('data-underbump-group')
    const merged = group && underbumps.find((u) => u.owner === group)
    if (moveTool && !placing && !measuringRef.current && startMoveAll(e)) return
    if (merged && !placing && !measuringRef.current && e.button === 0) {
      // A merged underbump rectangle picks all its bumps, and a drag moves them together.
      e.stopPropagation()
      const add = isAdditive(e)
      onSelectMarkers?.(merged.members, add)
      const first = markerById.get(merged.members[0])
      if (!add && first) startMarkers(e, first, merged.members)
      return
    }
    const id = e.target.closest?.('[data-fixture]')?.getAttribute('data-fixture') ?? e.target.closest?.('[data-underbump-of]')?.getAttribute('data-underbump-of')
    const f = id && markerById.get(id)
    if (f) startFixture(e, f)
  }
  const markerLayer = useMemo(
    () => (
      <g className="lc-markers" onMouseDown={(e) => markerPressRef.current(e)}>
        {/* under the bumps, their UBM squares, a merged group's as one rectangle */}
        {underbumps.map((u) => {
          const one = u.members.length === 1
          const d = fixDrag?.ids && u.members.every((m) => fixDrag.ids.has(m)) ? [fixDrag.dx, fixDrag.dy] : [0, 0]
          const r = u.middle
          return (
            <g key={u.owner} className={`lc-underbump middle${one ? '' : ' merged'}`} data-testid="underbump-middle" data-underbump={u.owner} {...(one ? { 'data-underbump-of': u.owner } : { 'data-underbump-group': u.owner })}>
              {!one && <title>{`Merged underbumps ${u.owner}: ${u.members.join(', ')}`}</title>}
              <rect className="lc-underbump-middle" x={r[0] + d[0]} y={r[1] + d[1]} width={r[2] - r[0]} height={r[3] - r[1]} />
            </g>
          )
        })}
        {/* the extra parts of the bumps and hardstops (a hardstop's post, a keep-out area...): stippled, on whichever chip */}
        {fixtureExtras.map((x) => {
          const d = fixDrag?.ids?.has(x.fixture) ? [fixDrag.dx, fixDrag.dy] : [0, 0]
          return (
            <polygon key={x.id} className="lc-fixture-extra" data-testid="fixture-extra" data-extra={x.id} data-layer={x.layer}
              points={x.ring.map(([a, b]) => `${a + d[0]},${b + d[1]}`).join(' ')} fill="url(#lc-extra-stipple)">
              <title>{`${x.fixture} ${x.element} (GDS ${x.layer})`}</title>
            </polygon>
          )
        })}
        {fixtures.map((f) => {
          const dragged = Boolean(fixDrag?.ids?.has(f.id))
          const at = dragged ? [f.lx + fixDrag.dx, f.ly + fixDrag.dy] : [f.lx, f.ly]
          const r = f.size / 2
          // A bump dragged alone where it may not go is drawn as refused, and goes back when let go. One that broke the
          // rules before is marked. Several dragged together are checked when let go.
          const refused = dragged && fixDrag.ids.size === 1 && f.kind === 'bump' ? checkPlace?.(at[0], at[1], f.id) : null
          const problem = refused || (dragged ? null : f.problem)
          const cls = `lc-fixture ${f.kind}${isMarkerSelected(f.id) ? ' selected' : ''}${problem ? ' broken' : ''}`
          const shape = fixtureShape(f, at)
          if (f.kind === 'hole') {
            // One element each and no title: a ground plane can have thousands of holes.
            return f.shape === 'square' ? (
              <rect key={f.id} className={cls} data-testid="fixture" data-fixture={f.id} x={at[0] - r} y={at[1] - r} width={f.size} height={f.size} />
            ) : (
              <circle key={f.id} className={cls} data-testid="fixture" data-fixture={f.id} cx={at[0]} cy={at[1]} r={r} />
            )
          }
          return (
            <g key={f.id} className={cls} data-testid="fixture" data-fixture={f.id}>
              <title>{`${f.kind === 'bump' ? 'Bump' : 'Hardstop'} ${f.id}${problem ? ` - breaks the bump rules: ${problem}` : ''}`}</title>
              {shape}
            </g>
          )
        })}
      </g>
    ),
    [fixtures, fixtureExtras, underbumps, fixDrag, selectedFixture, selKey, checkPlace, moveTool], // eslint-disable-line react-hooks/exhaustive-deps
  )
  // What a click would put down, drawn at the pointer and snapped as the click would be. Where it is refused, it is
  // drawn in the error color with the reason.
  const showGhost = Boolean(placing && placeMode !== 'area' && ghost && !measuring)
  useEffect(() => {
    if (!showGhost) setGhostAt(null)
  }, [showGhost])
  const ghostView = showGhost && ghostAt ? { refused: checkPlace?.(ghostAt[0], ghostAt[1]) ?? null } : null
  // Dashed outlines are drawn only where the view is (see dashedPieces). `unit` is px per unit of the outline's coordinates.
  const worldView = viewRect(cam, size, mx)
  useEffect(() => {
    onViewRect?.(viewRect(cam, size, mx, 0))
  }, [cam.cx, cam.cy, cam.scale, size.w, size.h, mx]) // eslint-disable-line react-hooks/exhaustive-deps
  const screenView = [-50, -50, size.w + 50, size.h + 50]
  const dashed = (points, { closed = false, view = worldView, unit = cam.scale, className, ...rest } = {}) =>
    dashedPieces(points, view, closed).map((s, k) => (
      <line key={k} className={className} x1={s.a[0]} y1={s.a[1]} x2={s.b[0]} y2={s.b[1]} style={{ strokeDashoffset: -s.offset * unit }} {...rest} />
    ))
  const worldTransform = `matrix(${mx * cam.scale} 0 0 ${-cam.scale} ${size.w / 2 - cam.cx * cam.scale} ${size.h / 2 + cam.cy * cam.scale})`

  const pins = []
  for (const [id, info] of Object.entries(instances ?? {})) {
    if (!ids.has(id)) continue
    const off = offsetOf(id)
    for (const p of info.ports ?? []) {
      const [sx, sy] = toScreen(p.x + off[0], p.y + off[1])
      const rad = (p.angle * Math.PI) / 180
      pins.push({ id, name: p.name, sx, sy, ax: sx + Math.cos(rad) * ARROW_PX, ay: sy - Math.sin(rad) * ARROW_PX })
    }
  }

  // dimensions that were set, with their current positions (only while measuring; one whose component is gone is dropped)
  const fixedDims = measuring
    ? dims
        .filter((d) => [d.a.owner, d.b.owner].every((o) => !o || ids.has(o) || routeGuides?.has(o) || markerOwners.has(o) || otherOwners.has(o)))
        .map((d, i) => ({ a: spot(d.a), b: spot(d.b), ownerA: d.a.owner, ownerB: d.b.owner, axis: d.axis, index: `d${i}`, fixed: true, raw: d }))
    : []

  // What can be moved to set a ruler's length: the components, and straight pieces of a path (guide pieces that run vertically or
  // horizontally, with the ruler square to them). `length` (mm) is what was typed, null while it is not known.
  // A waypoint or a lead tip as the thing to move: a waypoint goes the way dragging it would (so the ruler must run along a direction
  // it can move in), a lead is lengthened or shortened (the ruler must run along it).
  function guideOption(o, gd, at, r, length) {
    const guide = [...(routeGuides?.values() ?? [])].find((g) => g.id === gd.conn)
    const base = { ...o, id: `${gd.conn}_route` }
    if (!guide) return { ...base, reason: 'not on the path' }
    const label = gd.kind === 'waypoint' ? `${gd.conn}: point ${gd.index + 1}` : `${gd.conn}: lead of the ${gd.which === 'a' ? 'first' : 'second'} pin`
    const out = (reason, move) => ({ ...base, label, reason, guideMove: reason ? undefined : move })
    const delta = length === null ? null : moveDelta(r.a, r.b, o.side, length)
    if (gd.kind === 'waypoint') {
      const wp = guide.points[gd.index]
      if (!wp) return out('not on the path')
      if (isLocked(wp)) return out('locked')
      if (!delta) return out(null, { kind: 'waypoint', guide, index: gd.index })
      const target = [wp[0] + delta[0], wp[1] + delta[1]]
      const res = dragWaypoint(guide.a, guide.points, guide.b, gd.index, target)
      const reached = res.some((p) => Math.hypot(p[0] - target[0], p[1] - target[1]) < 1e-6)
      if (!reached) return out('this point only moves along its pieces: the ruler must run along them')
      return out(null, { kind: 'waypoint', guide, index: gd.index, points: res })
    }
    const lead = guide.leads?.[gd.which]
    if (!lead) return out('not on the path')
    const ruler = [r.b[0] - r.a[0], r.b[1] - r.a[1]]
    if (Math.abs(ruler[0] * lead.dir[1] - ruler[1] * lead.dir[0]) > 5e-4) return out('the ruler is not along the lead')
    if (!delta) return out(null, { kind: 'lead', guide, which: gd.which })
    const along = delta[0] * lead.dir[0] + delta[1] * lead.dir[1]
    const now = Math.hypot(lead.tip[0] - lead.pin[0], lead.tip[1] - lead.pin[1])
    if (now + along < -1e-9) return out('a lead cannot be shorter than nothing')
    return out(null, { kind: 'lead', guide, which: gd.which, mm: Math.max(0, now + along) })
  }

  // the parameters of the components under a ruler that change its length (asked of the backend when the box opens)
  // (axis 'x' / 'y': those that change only that part of it - a Cross measure readout); a route's too (its leads, meander)
  const isRouteOwner = (o) => o.endsWith('_route') && doc.connections.some((c) => c.kind === 'route' && `${c.id}_route` === o)
  function loadSmartParams(r, axis = null) {
    const owners = [...new Set([r.raw.a.owner, r.raw.b.owner].filter((o) => o && (ids.has(o) || isJunction(o) || isRouteOwner(o))))]
    const seq = ++paramSeq.current
    if (!onRulerParams || !owners.length) return setSmartParams(null)
    setSmartParams({ index: r.index, axis, loading: true, items: [] })
    Promise.all(owners.map((o) => Promise.resolve(onRulerParams(o, r.a, r.b, axis)).then((list) => (list ?? []).map((p) => ({ ...p, owner: o })), () => [])))
      .then((lists) => seq === paramSeq.current && setSmartParams({ index: r.index, axis, loading: false, items: lists.flat() }))
  }

  // what changing a parameter would do to this ruler: the value that makes it the typed length
  function paramOptions(r, length, axis = null) {
    if (smartParams?.index !== r.index || (smartParams.axis ?? null) !== axis) return []
    const d = axisLength(r.b[0] - r.a[0], r.b[1] - r.a[1], axis)
    return smartParams.items.map((p) => {
      const newValue = length === null ? null : Math.round((p.value + (length - d) / p.rate) * 1e3) / 1e3
      const reason = newValue !== null && p.value > 0 && newValue < 0 ? 'would make it negative' : null
      return {
        side: `p:${p.owner}:${p.name}:${p.index ?? ''}`,
        id: p.owner,
        label: `${p.owner}: ${p.label ?? (p.index !== null && p.index !== undefined ? `${p.name}[${p.index}]` : p.name)}`,
        param: p,
        newValue,
        reason,
        hint: newValue === null ? null : `${p.value} → ${newValue}${p.unit ? ` ${p.unit}` : ''}`,
      }
    })
  }

  // A ruler end on a part of a selection of several: the whole selection can be the thing that moves (the components, what they place
  // and the routes between them, as when it is dragged). Not when the other end is on the selection too: nothing would change.
  const inSelection = (id) => Boolean(id) && Boolean(selection && selection.size > 1 && (moving?.names.has(id) || (ids.has(id) && selection.parts.has(id))))
  // the bumps a measured marker stands for (a merged group's members, or the bump itself), and whether all are selected
  const bumpsOfOwner = (id) => underbumps.find((u) => u.owner === id && u.members.length > 1)?.members ?? (markerOwners.has(id) ? [id] : null)
  const markersSelected = (id) => {
    const m = id && bumpsOfOwner(id)
    return Boolean(m && selectedMarkers?.size && m.every((x) => selectedMarkers.has(x)))
  }
  function selectionOption(o, r) {
    if (markerOwners.has(o.id) && markersSelected(o.id) && selectedMarkers.size > bumpsOfOwner(o.id).length) {
      // a bump (or merged group) of a selection of several markers: they all move together
      const other = o.side === 'a' ? r.raw.b.owner : r.raw.a.owner
      return { ...o, label: `The selected bumps (${selectedMarkers.size})`, reason: markersSelected(other) ? 'both ends are in the selection' : null, markers: [...selectedMarkers] }
    }
    if (!inSelection(o.id)) return null
    const other = o.side === 'a' ? r.raw.b.owner : r.raw.a.owner
    const label = `The whole selection (${selection.size} parts)`
    const reason = inSelection(other) ? 'both ends are in the selection' : !moving?.roots.length ? 'nothing in the selection can move: it is locked or placed by a connection' : null
    return { ...o, label, reason, group: true }
  }

  function smartOptions(r, length) {
    return moveOptions(r.raw, { ids: movable, locked: lockedIds, placed: placedIds }).map((o) => {
      const whole = selectionOption(o, r)
      if (whole) return whole
      const held = o.reason === 'positioned by its connection' && snapHolds?.get(o.id)
      if (held && onSnapGap) {
        // held by a snap: its distance is set by that snap's gap (it then moves along the way the gap goes)
        const fixedEnd = o.side === 'a' ? r.b : r.a
        const movingEnd = o.side === 'a' ? r.a : r.b
        const g = length === null ? null : rulerGap(fixedEnd, movingEnd, length, { ...held.hold, gap: held.gap })
        return { ...o, reason: g?.error ?? null, label: `${o.id} (by the gap of ${held.conn})`, snapGap: g?.gap === undefined ? null : { conn: held.conn, gap: g.gap } }
      }
      const rawPt = o.side === 'a' ? r.raw.a : r.raw.b
      if (rawPt.guide) return guideOption(o, rawPt.guide, o.side === 'a' ? r.a : r.b, r, length)
      const guide = o.id && routeGuides?.get(o.id)
      if (!guide || (o.reason && o.reason !== 'not a placed component')) return o
      const chain = chainOf(guide.a, guide.points, guide.b)
      const piece = nearestPiece(chain, o.side === 'a' ? r.a : r.b, 0.03)
      const route = (reason) => ({ ...o, reason, route: reason ? undefined : { guide, piece, axis } })
      if (piece === null) return route('not on the path')
      const axis = pieceAxis(chain[piece], chain[piece + 1])
      if (!axis) return route('this piece is not straight vertical / horizontal')
      if (pieceLocked(guide.points, piece)) return route('locked')
      const ruler = [r.b[0] - r.a[0], r.b[1] - r.a[1]]
      if (Math.abs(axis === 'v' ? ruler[1] : ruler[0]) > 5e-4) return route('the ruler is not square to this piece')
      return route(null)
    })
  }

  // The box that sets a measured length: the straight length (axis null), or only the x / y part of it (Cross measure). The x / y part
  // is set by moving a component (or the selection) along that axis; the straight length can also move a point of a path or change a parameter.
  const axisMoves = (r) => moveOptions(r.raw, { ids: movable, locked: lockedIds, placed: placedIds }).map((o) => selectionOption(o, r) ?? o)
  function openLengthEdit(r, axis) {
    const dx = r.b[0] - r.a[0]
    const dy = r.b[1] - r.a[1]
    const length = axisLength(dx, dy, axis)
    const open = [...(axis ? axisMoves(r) : smartOptions(r, null)), ...ubOptions(r, null, axis)].filter((o) => !o.reason)
    setSmartEdit({ index: r.index, axis, text: String(Number((length * 1000).toPrecision(6))), side: open.length === 1 ? open[0].side : null })
    loadSmartParams(r, axis)
  }

  // The far end of a fixed dimension as drawn: an x or y dimension is drawn along its direction only.
  const drawnEnd = (d) => {
    if (d.axis === 'x') return [d.b[0], d.a[1]]
    if (d.axis === 'y') return [d.a[0], d.b[1]]
    return d.b
  }
  const rulers = [
    ...fixedDims.map((d) => ({
      ...d,
      b: drawnEnd(d),
      value: dimensionValue([d.b[0] - d.a[0], d.b[1] - d.a[1]], d.axis),
    })),
    ...measures.done.map((m, index) => ({ a: spot(m.a), b: spot(m.b), index, raw: m })),
    ...(measures.pending && measures.cursor && mode !== 'split' ? [{ a: spot(measures.pending), b: spot(measures.cursor), live: true }] : []),
  ]

  // Where each parameter handle's diamond is drawn. When it would sit on a pin or on another handle (a lead length of 0
  // puts a pin on the edge that is dragged), it slides out along its own direction of travel until it is clear. Its stub
  // still starts at the real edge.
  const handleSpots = new Map()
  {
    const taken = pins.map((p) => [p.sx, p.sy])
    for (const h of paramHandles) {
      const at = displaced(h, paramDrag?.key === h.key ? paramDrag.delta : 0)
      const [sx, sy] = toScreen(at.x, at.y)
      const len = Math.hypot(h.vx, h.vy) || 1
      const ux = h.vx / len
      const uy = -h.vy / len // screen y points down
      let k = 0
      let spot = [sx, sy]
      while (k < 5 && taken.some(([tx, ty]) => Math.hypot(tx - spot[0], ty - spot[1]) < CLEAR_PX)) {
        k += 1
        spot = [sx + ux * k * CLEAR_PX * 1.2, sy + uy * k * CLEAR_PX * 1.2]
      }
      taken.push(spot)
      handleSpots.set(h.key, { sx, sy, dx: spot[0], dy: spot[1], ux, uy })
    }
  }

  // The length (mm) of piece `i` of the edited route's guide with its corners rounded: what the length boxes show until
  // a length is typed.
  const ownLength = (chain, i) => pieceLengths(chain, routeEdit.points, routeEdit.fillet ? leadMm(routeEdit.fillet) : 0.04)[i]

  // The pointer over the canvas: hidden while measuring (the marker stands in for it), a crosshair while placing,
  // selecting or drawing junctions, and the move cursor for the Move tool.
  function canvasCursor() {
    if (measuring) return { cursor: 'none' }
    if (placing || selectTool || junctionDraw) return { cursor: 'crosshair' }
    if (moveTool) return { cursor: 'move' }
    return undefined
  }

  // The hint under the canvas while a ruler tool waits for its first point.
  function measureHint() {
    if (mode === 'smart') return 'Smart measure: click two points, then double-click the length to set it'
    if (mode === 'cross') return 'Cross measure: click two diagonal points, then double-click the x, y or straight distance to set it'
    return 'Measure: click the first point (corners and pins snap; Shift locks horizontal / vertical)'
  }

  // The Split body tool's hint.
  function splitHint() {
    if (splitBusy) return 'Splitting...'
    if (splitNote !== null && splitNote !== undefined) return splitNote
    if (splitPts.length === 0) {
      return 'Split body: click the first point of a line across an imported body (points snap; Shift keeps a piece horizontal / vertical)'
    }
    if (splitPts.length === 1) return 'Click the next point (right-click takes the last one back, Esc clears the line)'
    return 'Click more points, or the last point again (or press Enter) to split along the line'
  }

  // The box that sets a ruler's length with Smart or Cross measure.
  function renderSmartBox() {
    const r = smartEdit ? rulers.find((x) => x.index === smartEdit.index) : null
    if (!r) return null
    const length = parseLength(smartEdit.text)
    const axis = smartEdit.axis ?? null
    const options = axis ? [...axisMoves(r), ...paramOptions(r, length, axis), ...ubOptions(r, length, axis)] : [...smartOptions(r, length), ...paramOptions(r, length), ...ubOptions(r, length)]
    const flip = Boolean(axis && smartEdit.flip)
    const deltaOf = (side) => (axis ? axisDelta(r.a, r.b, side, length, axis, flip) : moveDelta(r.a, r.b, side, length))
    // Which way the second point lies from the first once the length is set (y points up in the design).
    const w = axis === 'x' ? r.b[0] - r.a[0] : r.b[1] - r.a[1]
    const after = (w < 0) !== flip ? -1 : 1
    let direction
    if (axis === 'x') direction = after < 0 ? 'left of' : 'right of'
    else direction = after < 0 ? 'below' : 'above'
    // A move that would change a length already set is not allowed; one at right angles to an x or y dimension is fine.
    // A length being set again does not hold itself.
    const blocked = (o) => (length !== null && o.id && !o.reason && !o.param && !o.pad ? conflictingDimension(fixedDims.filter((d) => d.raw !== r.raw), o.group ? moving.names : o.id, deltaOf(o.side)) : null)
    // The dimension set is added, or for one set again, takes the old one's place.
    const keepDim = (dim) => setDims((all) => [...all.filter((x) => !(r.fixed && x === r.raw)), dim])
    const chosen = options.find((o) => o.side === smartEdit.side && !o.reason && !blocked(o))
    const [sx, sy] = toScreen((r.a[0] + r.b[0]) / 2, (r.a[1] + r.b[1]) / 2)
    const close = () => {
      setSmartHover(null)
      setSmartEdit(null)
    }
    // The choice under the pointer, else the one picked, is outlined on the canvas so that a name like G67 need not be
    // known. The boxes are in this chip's frame.
    const markerRect = (f) => [f.lx - f.size / 2, f.ly - f.size / 2, f.lx + f.size / 2, f.ly + f.size / 2]
    const rectsOf = (o) => {
      if (!o) return []
      if (o.markers) return o.markers.map((id) => fixtures.find((f) => f.id === id)).filter(Boolean).map(markerRect)
      if (o.group && selection) return [...selection.parts].map((id) => boxes.get(id)).filter(Boolean)
      const group = underbumps.find((u) => u.owner === o.id)
      if (group) return [group.middle]
      const marker = fixtures.find((f) => f.id === o.id)
      if (marker) return [markerRect(marker)]
      const box = o.id && boxes.get(o.id)
      return box ? [box] : []
    }
    const focus = options.find((o) => o.side === smartHover) ?? options.find((o) => o.side === smartEdit.side)
    const outlines = rectsOf(focus).map((b) => {
      const [ax, ay] = toScreen(b[0], b[1])
      const [bx, by] = toScreen(b[2], b[3])
      return { left: Math.min(ax, bx) - 4, top: Math.min(ay, by) - 4, width: Math.abs(bx - ax) + 8, height: Math.abs(by - ay) + 8 }
    })
    const focusName = focus && (focus.label ?? focus.id)
    // What a bare name in the list is: a merged group, a bump, a hardstop or a flux hole. A component's name says
    // enough with its outline.
    function kindOf(id) {
      const group = underbumps.find((u) => u.owner === id && u.members.length > 1)
      if (group) return `merged bumps ${group.members.join(', ')}`
      const f = fixtures.find((x) => x.id === id)
      if (!f) return null
      if (f.kind === 'hardstop') return 'hardstop'
      if (f.kind === 'hole') return 'flux hole'
      return 'bump'
    }
    return (
      <>
      {outlines.map((st, i) => (
        <div key={i} className="lc-smart-target" style={st} data-testid="smart-target" aria-hidden="true">
          {i === 0 && <span>{focusName}</span>}
        </div>
      ))}
      <form
        ref={smartBox}
        className="lc-edit lc-smart"
        aria-label={axis ? `Set measured ${axis} distance` : 'Set measured length'}
        // Under the ruler's middle, moved up and in as far as it takes to be whole inside the canvas. It is never taller
        // than the canvas and scrolls inside instead.
        style={{
          left: clampInside(sx - 100, size.w - 250),
          top: Math.max(Math.min(sy + 14, size.h - (smartBoxH || 140 + 30 * options.length) - 4), 4),
          maxHeight: Math.max(size.h - 8, 120),
          overflowY: 'auto',
        }}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          if (length === null || !chosen) return
          if (chosen.pad) {
            // an underbump square's size (every bump's) or a merged group's margin: refused as the bump rules say (the page
            // says why, and the ruler stays a ruler); taken, the square changes about its bump and the ruler goes
            if (onUnderbumpSize?.(chosen.pad)) return close()
            setMeasures((m) => ({ ...m, done: m.done.filter((x) => x !== r.raw) }))
            return close()
          }
          if (chosen.snapGap) {
            // a component held by a snap: that snap's gap set so the ruler is the typed length; its end goes with the component
            onSnapGap?.(chosen.snapGap.conn, chosen.snapGap.gap)
            keepDim({ a: r.raw.a, b: r.raw.b, axis: null })
            setMeasures((m) => ({ ...m, done: m.done.filter((x) => x !== r.raw) }))
            return close()
          }
          if (chosen.param) {
            // a parameter: set it so that the ruler is the typed length; the ruler's ends go with the geometry that moves
            const p = chosen.param
            const change = chosen.newValue - p.value
            onSmartParam?.(p.owner, { name: p.name, index: p.index ?? null, unit: p.unit, path: p.path }, chosen.newValue)
            const shift = (pt, d) => (pt.rel ? { ...pt, rel: [pt.rel[0] + d[0] * change, pt.rel[1] + d[1] * change] } : { ...pt, x: roundNm(pt.x + d[0] * change, gridUnit), y: roundNm(pt.y + d[1] * change, gridUnit) })
            const after = [r.b[0] - r.a[0] + (p.d1[0] - p.d0[0]) * change, r.b[1] - r.a[1] + (p.d1[1] - p.d0[1]) * change]
            keepDim({ a: shift(r.raw.a, p.d0), b: shift(r.raw.b, p.d1), axis: axis ?? dimensionAxis(after, [r.b[0] - r.a[0], r.b[1] - r.a[1]]) })
            setMeasures((m) => ({ ...m, done: m.done.filter((x) => x !== r.raw) }))
            return close()
          }
          const [dx, dy] = deltaOf(chosen.side)
          const sign = chosen.side === 'b' ? 1 : -1
          const w = [r.b[0] - r.a[0] + sign * dx, r.b[1] - r.a[1] + sign * dy]
          let [pa, pb] = [r.raw.a, r.raw.b]
          const shifted = (pt) => ({ ...pt, x: roundNm(pt.x + dx, gridUnit), y: roundNm(pt.y + dy, gridUnit) }) // the ruler's end on what moved goes with it
          if (chosen.guideMove) {
            // a waypoint or a lead: the path changes, and the ruler's end goes with it
            const gm = chosen.guideMove
            if (gm.kind === 'waypoint') onRouteChange?.(gm.guide.id, gm.points, true)
            else onLeadChange?.(gm.guide.id, gm.which, gm.mm, true)
            if (chosen.side === 'a') pa = shifted(pa)
            else pb = shifted(pb)
          } else if (chosen.route) {
            // a piece of a path: push it sideways (its ends become waypoints); the ruler's end on it goes with it
            const { guide, piece, axis } = chosen.route
            const p = chainOf(guide.a, guide.points, guide.b)[piece]
            const pts = pushPiece(guide.a, guide.points, guide.b, piece, axis === 'v' ? [p[0] + dx, 0] : [0, p[1] + dy])
            if (pts) onRouteChange?.(guide.id, pts, true)
            if (chosen.side === 'a') pa = shifted(pa)
            else pb = shifted(pb)
          } else if (chosen.markers) {
            onMarkersMove?.(chosen.markers, dx, dy) // the selected bumps move together (the page says if the rules refuse); bumps keep nm, not 0.1 um
          } else if (chosen.group) {
            onGroupMove?.(dx, dy) // everything selected moves by what the ruler's end would
          } else if (markerOwners.has(chosen.id)) {
            // a bump or a merged group: moved within the bump rules (the page says why not, and the ruler stays a ruler)
            if (onMarkerMove?.(chosen.id, dx, dy)) return close() // not rounded to 0.1 um: bumps are kept to the nm
          } else {
            const inst = doc.instances.find((i) => i.id === chosen.id)
            if (inst) onMove?.(inst.id, roundNm(inst.x + dx, gridUnit), roundNm(inst.y + dy, gridUnit)) // to the GDS unit: a length set to 0 is 0
            else if (otherOwners.has(chosen.id)) {
              onMoveOther?.(chosen.id, dx, dy) // on another chip: moved there, in its frame
              if (chosen.side === 'a') pa = shifted(pa) // its end of the ruler (kept where it is, not on a pose) goes with it
              else pb = shifted(pb)
            }
          }
          // the set length becomes a dimension that stays; a Cross measure ruler stays too, so its other part (x or y) can be
          // set next - its ends follow what they are on
          keepDim({ a: pa, b: pb, axis: axis ?? dimensionAxis(w, [r.b[0] - r.a[0], r.b[1] - r.a[1]]) })
          if (!axis) setMeasures((m) => ({ ...m, done: m.done.filter((x) => x !== r.raw) }))
          close()
        }}
      >
        <label>
          <span>Length</span>
          <input
            autoFocus
            type="text"
            inputMode="decimal"
            aria-label="Length"
            aria-invalid={length === null}
            className={length === null ? 'invalid' : ''}
            value={smartEdit.text}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setSmartEdit({ ...smartEdit, text: e.target.value })}
          />
          <span>µm</span>
        </label>
        {axis && (
          <label className="lc-smart-flip">
            <input type="checkbox" aria-label="Flip direction" checked={flip} onChange={(e) => setSmartEdit({ ...smartEdit, flip: e.target.checked })} />
            <span>Flip direction: the second point ends up {direction} the first</span>
          </label>
        )}
        <fieldset>
          <legend>{axis ? 'Move which component, or change which parameter?' : 'Move or change which component, piece, point or parameter?'}</legend>
          {smartParams?.index === r.index && smartParams.loading && <small className="muted">Looking for parameters…</small>}
          {options.map((o) => {
            const c = blocked(o)
            const why = o.reason ?? (c ? `would change the ${formatLength(c.value)} set between ${c.dim.ownerA ?? 'a point'} and ${c.dim.ownerB ?? 'a point'}` : null)
            return (
              <label key={o.side} className={why ? 'off' : ''} title={why ?? undefined} onMouseEnter={() => setSmartHover(o.side)} onMouseLeave={() => setSmartHover(null)}>
                <input type="radio" name="smart-mover" disabled={Boolean(why)} checked={smartEdit.side === o.side} onChange={() => setSmartEdit({ ...smartEdit, side: o.side })} />
                <span>
                  {o.label ?? (o.route ? `${o.id} (this piece)` : o.id ?? (o.side === 'a' ? 'First point' : 'Second point'))}
                  {!o.label && kindOf(o.id) && (
                    <>
                      {' '}
                      <small className="muted">· {kindOf(o.id)}</small>
                    </>
                  )}
                </span>
                {why ? <em>{why}</em> : o.hint ? <em>{o.hint}</em> : null}
              </label>
            )
          })}
        </fieldset>
        <div className="lc-smart-actions">
          <button type="submit" className="btn btn-small btn-primary" disabled={length === null || !chosen}>
            Apply
          </button>
          <button type="button" className="btn btn-small" onClick={close}>
            Cancel
          </button>
        </div>
      </form>
      </>
    )
  }

  // The Terminate end box: how the clicked trace end is joined to the ground.
  function renderTermBox() {
    const [sx, sy] = toScreen(termEdit.point[0], termEdit.point[1])
    const choices = [
      ['extend', 'Short: extend the trace', 'A bit of trace, as long as the end gap, carries the trace to the ground. It gets that much longer: more coupling length.'],
      ['ground', 'Short: bring the ground to the trace', 'The ground comes up to the end of the trace. The trace keeps its length: no more coupling length.'],
      ['open', 'Open to ground', 'Leaves the end open, with its gap around it: takes away a short made here.'],
    ]
    return (
      <form
        className="lc-edit lc-term"
        aria-label="Terminate end"
        style={{ left: clampInside(sx + 12, size.w - 300), top: clampInside(sy - 20, size.h - 380) }}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          if (!termEdit.owner || !termEdit.method) return
          onTerminate?.(termEdit.owner, termEdit.point, termEdit.method)
          setTermEdit(null)
        }}
      >
        <strong>{termEdit.owner ? `End of ${termEdit.owner}` : 'Not on a component'}</strong>
        {!termEdit.owner && <small className="muted">Click the end of a component's trace.</small>}
        {termEdit.owner && (
          <fieldset>
            <legend>How is this end terminated?</legend>
            {choices.map(([key, label, why]) => (
              <label key={key} title={why}>
                <input type="radio" name="termination" checked={termEdit.method === key} onChange={() => setTermEdit({ ...termEdit, method: key })} />
                <span>{label}</span>
                <em>{why}</em>
              </label>
            ))}
          </fieldset>
        )}
        <div className="lc-smart-actions">
          <button type="submit" className="btn btn-small btn-primary" disabled={!termEdit.owner || !termEdit.method}>
            Apply
          </button>
          <button type="button" className="btn btn-small" onClick={() => setTermEdit(null)}>
            Cancel
          </button>
        </div>
      </form>
    )
  }

  // The Align edges box, once both edges are picked.
  function renderAlignBox() {
    const { first, second } = alignPicks
    const [sx, sy] = toScreen(second.point[0], second.point[1])
    const cross = first.normal[0] * second.normal[1] - first.normal[1] * second.normal[0]
    const parallel = Math.abs(cross) < 1e-4
    const gapUm = Number(alignPicks.gap)
    const gapOk = Number.isFinite(gapUm)
    const attachable = canAttach && first.instance && first.edge && second.instance && second.edge && second.instance !== first.instance
    const go = (keep) => {
      if (!gapOk) return
      onAlignEdges?.({ first, second, face: alignPicks.face, gap: gapUm / 1000, keep })
      setAlignPicks(null)
    }
    return (
      <form
        className="lc-edit lc-term lc-align"
        aria-label="Align edges"
        style={{ left: clampInside(sx + 12, size.w - 320), top: clampInside(sy - 20, size.h - 300) }}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          go(false)
        }}
      >
        <strong>{`${first.instance}'s edge to ${second.label}'s`}</strong>
        {!parallel && <small className="muted">The edges are not parallel: Align only moves {first.instance}, so it cannot line them up{attachable ? ' - Attach turns it.' : '.'}</small>}
        <fieldset>
          <legend>How</legend>
          <label title="The edges together, the shapes on either side (a pocket against an arm, a pad against a trace)">
            <input type="radio" name="align-face" checked={alignPicks.face === 'touch'} onChange={() => setAlignPicks({ ...alignPicks, face: 'touch' })} />
            <span>Touch</span>
          </label>
          <label title="The edges in one line, both shapes on one side (a pocket's edge flush with a cut-out's, so the ground runs straight)">
            <input type="radio" name="align-face" checked={alignPicks.face === 'flush'} onChange={() => setAlignPicks({ ...alignPicks, face: 'flush' })} />
            <span>Flush</span>
          </label>
        </fieldset>
        <label className="lc-align-gap" title="How far off the second edge, along the way it faces (out of its shape); negative: into it">
          gap (µm)
          <input className="sim-input" type="text" inputMode="decimal" aria-label="Gap between the edges (µm)" value={alignPicks.gap} onChange={(e) => setAlignPicks({ ...alignPicks, gap: e.target.value })} />
        </label>
        <div className="lc-smart-actions">
          <button type="submit" className="btn btn-small btn-primary" disabled={!parallel || !gapOk} title="Move it there once">
            Align once
          </button>
          <button type="button" className="btn btn-small" disabled={!attachable || !gapOk} onClick={() => go(true)}
            title={attachable ? `Attach it there: ${first.instance} then follows ${second.instance} when that moves or changes size (a snap you can edit or remove under Connections)` : 'Attaching needs Qiskit Metal and an edge of another component of this chip'}>
            Attach
          </button>
          <button type="button" className="btn btn-small" onClick={() => setAlignPicks(null)}>
            Cancel
          </button>
        </div>
      </form>
    )
  }

  // The open waypoint's box: its position, fillet, direction, piece length and lock.
  function renderWaypointBox() {
    const pt = !measuring && routeEdit && wpEdit?.id === routeEdit.id ? routeEdit.points[wpEdit.index] : null
    if (!pt) return null
    const i = wpEdit.index
    const [sx, sy] = toScreen(pt[0], pt[1])
    const locked = isLocked(pt)
    const own = ownLength(chainOf(routeEdit.a, routeEdit.points, routeEdit.b), i)
    // Reads every field of the box and applies what differs from the waypoint; false when a value is not usable.
    const commit = (form) => {
      const text = (name) => String(form.elements[name].value).trim()
      const number = (name, ok) => {
        const t = text(name)
        if (t === '') return null
        const v = Number(t)
        return Number.isFinite(v) && ok(v) ? v : undefined
      }
      const [fillet, angle, length, x, y] = [number('fillet', (v) => v >= 0), number('angle', () => true), number('plen', (v) => v > 0), number('x', () => true), number('y', () => true)]
      if ([fillet, angle, length].includes(undefined) || x === null || y === null || x === undefined || y === undefined) return false
      let next = routeEdit.points
      if (!locked && (x !== pt[0] || y !== pt[1])) next = moveAt(next, i, [x, y])
      if (fillet !== filletOf(pt)) next = setFillet(next, i, fillet)
      if (angle !== angleOf(pt)) next = setAngle(next, i, angle)
      if (length !== lengthOf(pt)) next = setLength(next, i, length)
      if (next !== routeEdit.points) onRouteChange?.(routeEdit.id, next, true)
      return true
    }
    const field = (name, label, value, unit, extra = {}) => (
      <label>
        <span>{label}</span>
        <input
          key={`${name}:${value}`}
          name={name}
          aria-label={label}
          type="text"
          inputMode="decimal"
          defaultValue={value}
          disabled={extra.disabled}
          placeholder={extra.placeholder}
          onBlur={(e) => commit(e.currentTarget.form)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return
            e.stopPropagation()
            setWpEdit(null)
          }}
        />
        <span>{unit}</span>
      </label>
    )
    return (
      <form
        key={`${routeEdit.id}.${i}`}
        className="lc-edit lc-wp"
        aria-label={`Waypoint ${i + 1} of ${routeEdit.id}`}
        style={{ left: clampInside(sx + 12, size.w - 230), top: clampInside(sy - 14, size.h - 250) }}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          commit(e.currentTarget)
        }}
      >
        {field('x', 'X position', mm4(pt[0]), 'mm', { disabled: locked })}
        {field('y', 'Y position', mm4(pt[1]), 'mm', { disabled: locked })}
        {field('fillet', 'Corner fillet', filletOf(pt) ?? '', 'µm', { placeholder: routeEdit.fillet ?? 'route' })}
        <small className="muted">{filletOf(pt) === null ? `Empty: the route's fillet${routeEdit.fillet ? ` (${routeEdit.fillet})` : ''}` : 'This corner only'}</small>
        {field('angle', 'Direction', angleOf(pt) ?? '', '°', { placeholder: 'any' })}
        {field('plen', 'Piece length before', lengthOf(pt) ?? '', 'mm', { placeholder: mm4(own) })}
        <small className="muted">
          {angleOf(pt) !== null ? 'The route passes this point going that way (0° is to the right, 90° up). ' : ''}
          {meanderNote(
            lengthOf(pt),
            own,
            `The piece before this point is ${mm4(own)} mm; type a longer length to meander it.`,
            'The piece before this point gets a meander to be this long.',
          )}
        </small>
        <div className="lc-smart-actions">
          <button type="button" className={`btn btn-small${locked ? ' btn-primary' : ''}`} aria-pressed={locked} onClick={() => onRouteChange?.(routeEdit.id, setLocked(routeEdit.points, i, !locked), true)}>
            {locked ? 'Locked' : 'Lock'}
          </button>
          <button type="button" className="btn btn-small" disabled={locked} onClick={() => { onRouteChange?.(routeEdit.id, removeAt(routeEdit.points, i), true); setWpEdit(null) }}>
            Remove
          </button>
          <button type="button" className="btn btn-small" onClick={() => setWpEdit(null)}>
            Close
          </button>
        </div>
      </form>
    )
  }

  // The length box of the route piece that was right-clicked.
  function renderPieceBox() {
    const edit = !measuring && routeEdit && pieceEdit?.id === routeEdit.id ? pieceEdit : null
    if (!edit || edit.index > routeEdit.points.length) return null
    const i = edit.index
    const chain = chainOf(routeEdit.a, routeEdit.points, routeEdit.b)
    const [mx, my] = midpoints(chain)[i]
    const [sx, sy] = toScreen(mx, my)
    const own = ownLength(chain, i)
    const target = pieceTarget(routeEdit.points, routeEdit.last, i)
    const commit = (text) => {
      const t = String(text).trim()
      const v = t === '' ? null : Number(t)
      if (v !== null && !(Number.isFinite(v) && v > 0)) return false
      if (v !== target) onPieceLength?.(routeEdit.id, i, v)
      return true
    }
    return (
      <form
        key={`${routeEdit.id}.piece${i}`}
        className="lc-edit lc-wp"
        aria-label={`Piece ${i + 1} of ${routeEdit.id}`}
        style={{ left: clampInside(sx + 12, size.w - 230), top: clampInside(sy - 14, size.h - 150) }}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          commit(e.currentTarget.elements.plen.value)
        }}
      >
        <label>
          <span>Piece length</span>
          <input
            key={`len:${target}`}
            name="plen"
            aria-label="Piece length"
            type="text"
            inputMode="decimal"
            defaultValue={target ?? ''}
            placeholder={mm4(own)}
            onBlur={(e) => commit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return
              e.stopPropagation()
              setPieceEdit(null)
            }}
          />
          <span>mm</span>
        </label>
        <small className="muted">
          {meanderNote(
            target,
            own,
            `This piece is ${mm4(own)} mm; type a longer length and it gets a meander to be that long.`,
            'This piece gets a meander to be this long.',
          )}
        </small>
        <div className="lc-smart-actions">
          <button type="button" className="btn btn-small" disabled={target === null} onClick={() => { onPieceLength?.(routeEdit.id, i, null); setPieceEdit(null) }}>
            Clear
          </button>
          <button type="button" className="btn btn-small" onClick={() => { onRouteChange?.(routeEdit.id, insertAt(routeEdit.points, i, [mx, my]), true); setPieceEdit(null) }}>
            Add point
          </button>
          <button type="button" className="btn btn-small" onClick={() => setPieceEdit(null)}>
            Close
          </button>
        </div>
      </form>
    )
  }

  // The box for typing a parameter handle's exact value.
  function renderValueBox() {
    const h = !measuring && editing ? paramHandles.find((x) => x.key === editing.key) : null
    if (!h) return null
    const [sx, sy] = toScreen(h.x, h.y)
    const typed = parseTyped(h, editing.text)
    const close = () => setEditing(null)
    return (
      <form
        className="lc-edit lc-value"
        style={{ left: Math.min(Math.max(sx + 12, 4), size.w - 260), top: Math.min(Math.max(sy - 14, 4), size.h - 40) }}
        onSubmit={(e) => {
          e.preventDefault()
          if (typed === null) return
          onParamType?.(h, typed)
          close()
        }}
      >
        <label>
          <span>{handleLabel(h, '').trim()}</span>
          <input
            autoFocus
            type="text"
            inputMode="decimal"
            aria-label={`Value of ${handleName(h)}`}
            aria-invalid={typed === null}
            className={typed === null ? 'invalid' : ''}
            value={editing.text}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setEditing({ key: h.key, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                close()
              }
            }}
            onBlur={close}
          />
          {h.unit && <span>{h.unit}</span>}
        </label>
      </form>
    )
  }

  return (
    <div
      className={`layout-canvas${mirrored ? ' mirrored' : ''}`}
      ref={wrapRef}
      data-cam={`${cam.cx},${cam.cy},${cam.scale}`}
      data-size={`${size.w},${size.h}`}
      data-mirrored={mirrored || undefined}
      style={metalColor ? { '--lc-metal': metalColor, '--lc-chip-tint': metalColor } : undefined}
    >
      <svg
        role="img"
        aria-label="Layout preview"
        width="100%"
        height="100%"
        viewBox={`0 0 ${size.w} ${size.h}`}
        onMouseDown={startPan}
        onMouseMove={(e) => {
          if (showGhost && !gesture.current) setGhostAt(snapXY(worldOf(e)))
          if (pending && onEdgePick && !gesture.current) setEdgeHover(findEdge(worldOf(e)))
          if (jdrawRef.current?.circuit && ['pad', 'select'].includes(jdrawRef.current.mode) && !gesture.current) setCedge(circuitEdge(worldOf(e)))
          if (['path', 'wire'].includes(jdrawRef.current?.mode) && !gesture.current && jdraftRef.current.length) {
            const last = jdraftRef.current.at(-1)
            setJcursor(pointAt(worldOf(e), e.shiftKey, { x: last[0], y: last[1] }))
          }
          if (measuringRef.current && !gesture.current) {
            const world = worldOf(e)
            setMeasures((m) => ({ ...m, cursor: pointAt(world, e.shiftKey, m.pending && { x: spot(m.pending)[0], y: spot(m.pending)[1] }) }))
          }
        }}
        onMouseLeave={() => {
          setGhostAt(null)
          if (measuringRef.current) setMeasures((m) => ({ ...m, cursor: null }))
        }}
        onContextMenu={(e) => {
          if (jdrawRef.current) {
            // the junction tool: takes the last point of the path back, or turns a junction round
            e.preventDefault()
            if (['path', 'wire'].includes(jdrawRef.current.mode)) setJdraft((d) => d.slice(0, -1))
            else jClick(worldOf(e), false, 2)
            return
          }
          if (splitPtsRef.current.length) {
            // the Split body tool: the last point is taken back
            e.preventDefault()
            const rest = splitPtsRef.current.slice(0, -1)
            setSplitPts(rest)
            const last = rest.at(-1)
            setMeasures((m) => ({ ...m, pending: last ? { x: last[0], y: last[1], snapped: null, owner: null, rel: null } : null }))
            return
          }
          if (measuresRef.current.pending) {
            e.preventDefault()
            setMeasures((m) => ({ ...m, pending: null, cursor: null }))
          }
        }}
        style={canvasCursor()}
        data-placing={placing || undefined}
      >
        <defs>
          <pattern id="lc-stipple" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform={`scale(${1 / cam.scale})`}>
            <circle cx="1.5" cy="1.5" r="0.9" className="lc-stipple-dot" />
            <circle cx="4.5" cy="4.5" r="0.9" className="lc-stipple-dot" />
          </pattern>
          <pattern id="lc-extra-stipple" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform={`scale(${1 / cam.scale})`}>
            <circle cx="1.25" cy="1.25" r="0.8" className="lc-extra-stipple-dot" />
            <circle cx="3.75" cy="3.75" r="0.8" className="lc-extra-stipple-dot" />
          </pattern>
          <pattern id="lc-jj-stipple" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform={`scale(${1 / cam.scale})`}>
            <circle cx="2" cy="2" r="1" className="lc-jj-stipple-dot" />
            <circle cx="6" cy="6" r="1" className="lc-jj-stipple-dot" />
          </pattern>
          <pattern id="lc-hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform={`scale(${1 / cam.scale}) rotate(45)`}>
            <line x1="0" y1="0" x2="0" y2="8" className="lc-hatch-line" />
          </pattern>
          {notGroundPath && (
            <clipPath id="lc-not-ground" clipPathUnits="userSpaceOnUse">
              <path d={notGroundPath} clipRule="evenodd" />
            </clipPath>
          )}
        </defs>
        {gridSet.show && gridView.d && <path className="lc-gridlines" data-testid="grid-lines" d={gridView.d} />}
        <g transform={worldTransform}>
          {chip && (
            <>
              {/* the chip's rectangle, its dashed outline drawn where the view is */}
              <rect className="lc-chip" data-testid="chip-outline" x={chip[0]} y={chip[1]} width={chip[2] - chip[0]} height={chip[3] - chip[1]} style={{ stroke: 'none' }} />
              {dashed(rectRing(chip), { closed: true, className: 'lc-chip' })}
            </>
          )}
          {groundPath && <path className="lc-ground" d={groundPath} fillRule="evenodd" />}
          {/* every cut-out (a pocket, the gap around a trace) is under all the metal, whichever component it belongs to: a trace that
              runs through another component's pocket (a pin inside it) must not be covered by that pocket. Only where the built
              ground has no metal (notGroundPath); those of a component being dragged whole: the ground is not built round them yet */}
          {[true, false].filter((still) => still || drag || hold).map((still) => (
            <g key={still ? 'still' : 'moved'} className="lc-cuts" clipPath={still && notGroundPath ? 'url(#lc-not-ground)' : undefined}>
              {[...paths.entries()].filter(([name, p]) => p.cut && still === offsetOf(name).every((v) => v === 0)).flatMap(([name, p]) => {
                const shift = offsetOf(name)
                // each cut-out on its own (even-odd within it only): two that overlap stay one gap
                return p.parts.cut.map((d, k) => (
                  <path
                    key={`${name}.${k}`}
                    className="lc-cut"
                    data-cut-of={name}
                    d={d}
                    fillRule="evenodd"
                    transform={still ? undefined : `translate(${shift[0]} ${shift[1]})`}
                    onMouseDown={(e) => onPartDown(e, name)}
                  />
                ))
              })}
            </g>
          ))}
          {[...paths.entries()].map(([name, p]) => {
            const shift = offsetOf(name)
            const moved = shift[0] !== 0 || shift[1] !== 0
            return (
              <g
                key={name}
                data-component={name}
                className={`lc-comp${selected === name || selection?.parts.has(name) || (openConnection && junctionComponents?.get(name) === openConnection) ? ' selected' : ''}${selection?.parts.has(name) ? ' in-group' : ''}${pickable(name) ? ' pickable' : ''}${lockedIds.has(name) ? ' locked' : ''}${highlight?.parts.has(name) ? ' hover' : ''}${highlight?.links.has(name) ? ' hover-link' : ''}${routeEdit && routeComponents?.get(name) === routeEdit.id ? ' route-selected' : ''}`}
                transform={moved ? `translate(${shift[0]} ${shift[1]})` : undefined}
                onMouseDown={(e) => onPartDown(e, name)}
              >
                {p.parts.metal.map((d, k) => <path key={`m${k}`} className={`lc-metal${bridges?.ids.has(name) ? ' lc-airbridge' : ''}`} d={d} fillRule="evenodd" style={bridges?.ids.has(name) ? { fill: bridges.color } : undefined} />)}
                {p.parts.over.map((d, k) => <path key={`o${k}`} className="lc-cut" data-cut-of={name} d={d} fillRule="evenodd" />)}
                {showJunctions && p.parts.junction.map((d, k) => <path key={`j${k}`} className={`lc-junction${isJunction(name) ? ' pick' : ''}`} d={d} fillRule="evenodd" />)}
                {showJunctions && p.parts.device.map((d, k) => <path key={`d${k}`} className="lc-jj-device" d={d} fillRule="evenodd" fill="url(#lc-jj-stipple)" />)}
                {p.parts.short.map((d, k) => <path key={`s${k}`} className="lc-short" d={d} fillRule="evenodd" />)}
                {p.short && <path className="lc-short-dots" d={p.short} fillRule="evenodd" fill="url(#lc-stipple)" />}
                {(selected === name || selection?.parts.has(name)) && boxes.get(name) && (() => {
                  // a dashed frame around the selected component (its metal and its gap), a few px outside it
                  const [x0, y0, x1, y1] = boxes.get(name)
                  const pad = 6 / cam.scale
                  return (
                    <g>
                      <rect className="lc-sel-frame" data-testid="selection-frame" x={x0 - pad} y={y0 - pad} width={x1 - x0 + 2 * pad} height={y1 - y0 + 2 * pad} style={{ stroke: 'none' }} />
                      {dashed(rectRing([x0 - pad, y0 - pad, x1 + pad, y1 + pad]), { closed: true, className: 'lc-sel-frame' })}
                    </g>
                  )
                })()}
              </g>
            )
          })}
          {Object.entries(instances ?? {}).filter(([id, info]) => ids.has(id) && !paths.has(id) && Number.isFinite(info?.x)).map(([id, info]) => {
            // a component that draws no metal (Qiskit Metal's ShortToGround / OpenToGround, a PinPoint: a pin only): a square
            // where it is, to select and drag it by
            const shift = offsetOf(id)
            const [x, y] = [info.x + shift[0], info.y + shift[1]]
            const pin = info.ports?.length === 1 ? info.ports[0] : null
            // the square is as wide as the CPW at its pin (trace and gaps), so it scales with the zoom like the metal around it;
            // no pin width known: 20 um
            const half = pin?.width > 0 ? (pin.width + 2 * (pin.gap ?? 0)) / 2 : 0.01
            if (doc.instances.find((i) => i.id === id)?.component === 'ShortToGround' && pin?.width > 0) {
              // a short to ground: the block of ground the trace ends on - across the CPW (trace and gaps), behind its pin
              // (away from the trace), a gap deep: its real size on the chip, so it scales with the zoom like the metal around it
              const span = (pin.width + 2 * (pin.gap ?? 0)) / 2
              const depth = pin.gap > 0 ? pin.gap : pin.width
              const a = (pin.angle * Math.PI) / 180
              const [nx, ny] = [Math.cos(a), Math.sin(a)] // out of the pin, towards the trace
              const [px, py] = [pin.x + shift[0], pin.y + shift[1]]
              const ring = [[span, 0], [-span, 0], [-span, -depth], [span, -depth]].map(([t, n]) => [px - ny * t + nx * n, py + nx * t + ny * n])
              const d = ringPath(ring)
              return (
                <g
                  key={`bare-${id}`}
                  className={`lc-bare-short${selected === id || selection?.parts.has(id) ? ' selected' : ''}${lockedIds.has(id) ? ' locked' : ''}`}
                  data-bare={id}
                  onMouseDown={(e) => onPartDown(e, id)}
                >
                  <title>{id}</title>
                  <path className="lc-short" d={d} />
                  <path className="lc-short-dots" d={d} fill="url(#lc-stipple)" />
                  <path className="lc-bare-short-outline" d={d} />
                </g>
              )
            }
            return (
              <rect
                key={`bare-${id}`}
                className={`lc-bare${selected === id || selection?.parts.has(id) ? ' selected' : ''}${lockedIds.has(id) ? ' locked' : ''}`}
                data-bare={id}
                x={x - half}
                y={y - half}
                width={2 * half}
                height={2 * half}
                onMouseDown={(e) => onPartDown(e, id)}
              >
                <title>{id}</title>
              </rect>
            )
          })}
          {xrayPaths.map((x) => (
            <g key={x.chip} className="lc-xray" data-testid="xray" data-chip={x.chip} style={{ color: x.color }}>
              {dashed(x.outline, { closed: true, className: 'lc-xray-frame' })}
              {x.g && <path className="lc-xray-ground" d={x.g} fillRule="evenodd" />}
              {x.d && <path className="lc-xray-metal" d={x.d} fillRule="evenodd" />}
              {showJunctions && x.j && <path className="lc-xray-junction" d={x.j} fillRule="evenodd" />}
              {showJunctions && x.dev && <path className="lc-jj-device" d={x.dev} fillRule="evenodd" fill="url(#lc-jj-stipple)" />}
            </g>
          ))}
          {placing === 'bump' && bumpZones.map((z, i) => (
            <g key={i} className="lc-bump-zone" data-testid="bump-zone" data-chip={z.chip}>
              <title>{`No bumps: ${Math.round(BUMP_CORNER_ZONE * 1000)} µm corner zone of ${z.label}`}</title>
              <rect x={z.rect[0]} y={z.rect[1]} width={z.rect[2] - z.rect[0]} height={z.rect[3] - z.rect[1]} />
            </g>
          ))}
          {hardstopGrid.length > 0 && (
            // the predetermined hardstop positions: the outline of a hardstop's square and a dot in its middle (nothing placed)
            <g className="lc-hardstop-grid" data-testid="hardstop-grid">
              {hardstopGrid.map((p) => {
                // no hardstop size set yet: a mark 6 px across, so the position still shows
                const h = p.size > 0 ? p.size / 2 : 3 / cam.scale
                return (
                  <g key={p.id} className={`lc-hardstop-grid-point${p.taken ? ' taken' : ''}`} data-grid-point={p.id}>
                    <title>{`Predetermined hardstop position (${p.x.toFixed(4)}, ${p.y.toFixed(4)}) mm${p.taken ? ' - a hardstop stands here' : ''}`}</title>
                    <rect x={p.lx - h} y={p.ly - h} width={2 * h} height={2 * h} />
                    <circle cx={p.lx} cy={p.ly} r={h / 5} />
                  </g>
                )
              })}
            </g>
          )}
          {markerLayer}
          {ghostView && (
            <g className={`lc-ghost ${ghost.kind}${ghostView.refused ? ' refused' : ''}`} data-testid="place-ghost" data-refused={ghostView.refused ? 'true' : undefined}>
              <title>{ghostView.refused ?? ''}</title>
              {ghost.pads && (
                <rect className="lc-ghost-pad middle" x={ghostAt[0] - ghost.pads.middle / 2} y={ghostAt[1] - ghost.pads.middle / 2} width={ghost.pads.middle} height={ghost.pads.middle} />
              )}
              {fixtureShape(ghost, ghostAt)}
            </g>
          )}
          {junctionDraw?.circuit && (() => {
            // the circuit editor: each pad's edge point and the way it points into the gap, each wire's middle line, where the
            // junctions are (arrows the way they point), the wire being drawn, and the edge a pad would go on
            const jd = junctionDraw
            const spec = specOf(jd.spec)
            const px = 1 / cam.scale
            const line = (pts) => pts.map((q) => q.join(',')).join(' ')
            const isPicked = (type, id) => jd.picked?.type === type && jd.picked.id === id
            const arrow = (q, deg, r) => {
              const a = (deg * Math.PI) / 180
              return line([0, 2.5, -2.5].map((t) => [q[0] + Math.cos(a + t) * r, q[1] + Math.sin(a + t) * r]))
            }
            return (
              <g className="lc-jdraw lc-circuit" data-testid="circuit-draw">
                {spec.wires.map((w) => (
                  <polyline key={w.id} className={`lc-jdraw-path${isPicked('wire', w.id) ? ' picked' : ''}`} data-testid="circuit-wire" data-id={w.id} points={line((w.points ?? []).map((q) => toWorldMm(jd.pose, q)))} />
                ))}
                {spec.pads.map((p) => {
                  const q = toWorldMm(jd.pose, p.at ?? [0, 0])
                  const a = (toWorldAngle(jd.pose, p.dir ?? 0) * Math.PI) / 180
                  return (
                    <g key={p.id} className={`lc-circuit-pad${isPicked('pad', p.id) ? ' picked' : ''}`} data-testid="circuit-pad" data-id={p.id}>
                      <circle cx={q[0]} cy={q[1]} r={5 * px} />
                      <line x1={q[0]} y1={q[1]} x2={q[0] + Math.cos(a) * 16 * px} y2={q[1] + Math.sin(a) * 16 * px} />
                    </g>
                  )
                })}
                {spec.junctions.map((j) => (
                  <polygon key={j.id} className={`lc-jdraw-junction${isPicked('junction', j.id) ? ' picked' : ''}`} data-testid="junction-spot" data-id={j.id} points={arrow(toWorldMm(jd.pose, j.at ?? [0, 0]), toWorldAngle(jd.pose, j.angle ?? 0), 9 * px)} />
                ))}
                {jdraft.length > 0 && <polyline className="lc-jdraw-draft" points={line([...jdraft, ...(jcursor ? [[jcursor.x, jcursor.y]] : [])])} />}
                {jdraft.map((q, k) => <rect key={k} className="lc-jdraw-point" x={q[0] - 3 * px} y={q[1] - 3 * px} width={6 * px} height={6 * px} />)}
                {cedge && (jd.mode === 'pad' || jd.picked?.type === 'pad') && (
                  <g className="lc-edge-pick" data-testid="circuit-edge">
                    <line x1={cedge.p[0]} y1={cedge.p[1]} x2={cedge.q[0]} y2={cedge.q[1]} />
                    <polygon points={arrow(cedge.at, cedge.dir, 10 * px)} />
                  </g>
                )}
              </g>
            )
          })()}
          {junctionDraw && !junctionDraw.circuit && (() => {
            // the junction tool: the paths drawn, the one being drawn, and where the junctions go (arrows the way they point)
            const jd = junctionDraw
            const px = 1 / cam.scale
            const line = (pts) => pts.map((q) => q.join(',')).join(' ')
            return (
              <g className="lc-jdraw" data-testid="junction-draw">
                {jd.paths.map((path, k) => <polyline key={k} className="lc-jdraw-path" data-testid="junction-path" points={line(path.map((q) => jToWorld(jd, q)))} />)}
                {jdraft.length > 0 && <polyline className="lc-jdraw-draft" points={line([...jdraft, ...(jcursor ? [[jcursor.x, jcursor.y]] : [])])} />}
                {jdraft.map((q, k) => <rect key={k} className="lc-jdraw-point" x={q[0] - 3 * px} y={q[1] - 3 * px} width={6 * px} height={6 * px} />)}
                {jd.junctions.map((j, k) => {
                  const q = jToWorld(jd, [j.x, j.y])
                  const a = (((j.angle ?? 0) + jd.pose.rotation) * Math.PI) / 180
                  const r = 9 * px
                  const tri = [0, 2.5, -2.5].map((t) => [q[0] + Math.cos(a + t) * r, q[1] + Math.sin(a + t) * r])
                  return <polygon key={k} className="lc-jdraw-junction" data-testid="junction-spot" points={line(tri)} />
                })}
              </g>
            )
          })()}
          {edgeHoverRef.current && (() => {
            // the edge the picked pin would be held on, and the point on it (its middle, near the middle)
            const h = edgeHoverRef.current
            return (
              <g className="lc-edge-pick" data-testid="edge-pick" data-edge={`${h.instance}:${h.edge.element}`}>
                <line x1={h.p[0]} y1={h.p[1]} x2={h.q[0]} y2={h.q[1]} />
                <circle cx={h.point[0]} cy={h.point[1]} r={4 / cam.scale} />
              </g>
            )
          })()}
          {drcMarkers.map((m, i) => (
            <g key={i} className={`lc-drc ${m.severity}${m === drcFocus ? ' focus' : ''}`} data-testid="drc-marker">
              {m.poly?.length > 2 && <path className="lc-drc-area" d={ringPath(m.poly)} />}
              {(m.edges || []).map(([a, b], n) => <line key={n} className="lc-drc-edge" x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} />)}
            </g>
          ))}
          {filletRegions.map((f) => (
            <g key={f.id} className={`lc-fillet-region${f.selected ? ' selected' : ''}`} data-fillet-region={f.id}>
              {f.local.map((ring, n) => <path key={n} d={ringPath(ring)} />)}
            </g>
          ))}
          {patches.map((p) => (
            <path key={p.id} className={`lc-patch ${p.kind}`} data-patch={p.id} d={ringPath(p.local)} />
          ))}
          {patchPreview?.poly?.length > 2 && (
            <path className={`lc-patch-preview ${patchPreview.kind}`} data-testid="patch-preview" d={ringPath(patchPreview.poly)} />
          )}
          {cornerPreview.map((poly, i) => poly.length > 2 && (
            <path key={`cp${i}`} className="lc-corner-preview" data-testid="corner-preview" d={ringPath(poly)} />
          ))}
          {filletMarks.map((m, i) => m.poly?.length > 2 && (
            <path key={i} className={`lc-fillet-wedge ${m.kind}`} d={ringPath(m.poly)} />
          ))}
        </g>
        {box && <rect className="lc-box" data-testid="select-box" x={Math.min(box.x0, box.x1)} y={Math.min(box.y0, box.y1)} width={Math.abs(box.x1 - box.x0)} height={Math.abs(box.y1 - box.y0)} />}
        {ghostView?.refused && (() => {
          // why a click there would be refused, beside the pointer (screen space, so it reads the right way round)
          const [sx, sy] = toScreen(ghostAt[0], ghostAt[1])
          const left = sx > size.w / 2 // on the side of the pointer with more room
          // wrapped to the room there is and kept inside the canvas, so no line is cut at an edge
          const lines = wrapNote(ghostView.refused, Math.floor((size.w - 24) / NOTE_CHAR_PX))
          const noteW = Math.max(...lines.map((l) => l.length)) * NOTE_CHAR_PX
          const x = Math.max(12, Math.min(left ? sx - 14 - noteW : sx + 14, size.w - 12 - noteW))
          return (
            <text className="lc-ghost-note" data-testid="place-ghost-note" x={x} y={sy - 10 - (lines.length - 1) * NOTE_LINE_PX}>
              {lines.map((l, i) => <tspan key={i} x={x} dy={i === 0 ? 0 : NOTE_LINE_PX}>{i < lines.length - 1 ? `${l} ` : l}</tspan>)}
            </text>
          )
        })()}
        {patchPreview?.poly?.length > 2 && (() => {
          const n = patchPreview.poly.length
          const [sx, sy] = toScreen(patchPreview.poly.reduce((a, q) => a + q[0], 0) / n, patchPreview.poly.reduce((a, q) => a + q[1], 0) / n)
          return <circle className={`lc-patch-ring ${patchPreview.kind}`} cx={sx} cy={sy} r={12} />
        })()}
        {filletMarks.map((m, i) => {
          // where a corner was rounded: a small ring of fixed size, so it can be found zoomed out (the wedge itself is microns)
          const [sx, sy] = toScreen(m.at[0], m.at[1])
          return <rect key={`fm${i}`} className={`lc-fillet-mark ${m.kind}`} data-testid="fillet-mark" x={sx - 4} y={sy - 4} width={8} height={8} />
        })}
        {drcMarkers.map((m, i) => {
          const [sx, sy] = toScreen((m.bbox[0] + m.bbox[2]) / 2, (m.bbox[1] + m.bbox[3]) / 2)
          return <circle key={i} className={`lc-drc-ring ${m.severity}${m === drcFocus ? ' focus' : ''}`} cx={sx} cy={sy} r={m === drcFocus ? 14 : 8} />
        })}
        {selected && !activeParam && !(selection?.size >= 2) && boxes.get(selected) && (() => {
          // the selected component's name above its frame (screen space, so it reads the right way round)
          const [x0, , x1, y1] = boxes.get(selected)
          const [dx, dy] = offsetOf(selected)
          const pad = 6 / cam.scale
          const [sx, sy] = toScreen((mx > 0 ? x0 : x1) + dx + (mx > 0 ? -pad : pad), y1 + dy + pad)
          return <text className="lc-sel-label" data-testid="selection-label" x={sx} y={sy - 4}>{selected}</text>
        })()}
        {chip && (
          <text className="lc-chip-label" x={toScreen(mirrored ? chip[2] : chip[0], chip[3])[0] + 6} y={toScreen(chip[0], chip[3])[1] + 16}>
            {`${doc.chip.size_x} × ${doc.chip.size_y} mm`}
          </text>
        )}
        {/* the selected component's parameter handles, under the pins: a pin a handle runs over stays clickable (the diamonds
            slide clear of the pins, see handleSpots; the stub only shows where the handle starts and takes no clicks) */}
        {!measuring && paramHandles.map((h) => {
          const dragging = paramDrag?.key === h.key
          const spot = handleSpots.get(h.key)
          const { sx, sy, dx: px, dy: py, ux, uy } = spot
          const ax = px + ux * 16
          const ay = py + uy * 16
          const label = handleLabel(h, newNumber(h, dragging ? paramDrag.delta : 0))
          return (
            <g
              key={h.key}
              role="button"
              aria-label={`Handle ${handleName(h)}`}
              data-handle={h.key}
              className={`lc-handle${dragging ? ' dragging' : ''}${hoverHandle === h.key ? ' hover' : ''}`}
              onMouseDown={(e) => startHandle(e, h)}
              onDoubleClick={(e) => {
                e.stopPropagation()
                setEditing({ key: h.key, text: String(h.value) })
              }}
              onMouseEnter={() => setHoverHandle(h.key)}
              onMouseLeave={() => setHoverHandle(null)}
            >
              <line x1={sx} y1={sy} x2={ax} y2={ay} pointerEvents="none" />
              <rect x={px - 5} y={py - 5} width={10} height={10} transform={`rotate(45 ${px} ${py})`} />
              {(dragging || hoverHandle === h.key) && (
                <text x={px + 9} y={py - 9}>
                  {label}
                </text>
              )}
              <title>{`Drag to change ${label}, double-click to type a value`}</title>
            </g>
          )
        })}
        {(() => {
          // the labels of the selected component's pins, hovered and pending ones first: one that would lie over a label already
          // drawn is left out (its name is still the pin's tooltip), so crowded pins do not write over each other
          const shown = showPins || pending ? pins : []
          const wanted = (p) => hoverPin === portKey(p.id, p.name) || (pending && portKey(pending.instance, pending.port) === portKey(p.id, p.name))
          const placed = []
          const labeled = new Set()
          // while a parameter handle or dimension shows its value, the selected component's other pin labels wait
          const handleShown = Boolean(activeParam) || (!measuring && paramHandles.some((h) => paramDrag?.key === h.key || hoverHandle === h.key))
          for (const p of [...shown.filter(wanted), ...(handleShown ? [] : shown.filter((q) => !wanted(q) && selected === q.id))]) {
            const key = portKey(p.id, p.name)
            const box = [p.sx + PIN_R + 3, p.sy - PIN_R - 14, p.sx + PIN_R + 3 + key.length * NOTE_CHAR_PX, p.sy - PIN_R]
            if (!wanted(p) && placed.some((q) => box[0] < q[2] && q[0] < box[2] && box[1] < q[3] && q[1] < box[3])) continue
            placed.push(box)
            labeled.add(key)
          }
          return shown.map((p) => {
            const key = portKey(p.id, p.name)
            const isPending = pending && portKey(pending.instance, pending.port) === key
            const showLabel = labeled.has(key)
            return (
              <g
                key={key}
                role="button"
                tabIndex={0}
                aria-label={`Pin ${key}`}
                aria-pressed={Boolean(isPending)}
                className={`lc-pin${connected.has(key) ? ' connected' : ''}${isPending ? ' pending' : ''}`}
                onMouseDown={(e) => {
                  if (routePoints && !measuringRef.current && endOfPart(p.id)) return pickPoint(e, { kind: 'end', which: endOfPart(p.id) }) // Align points: the pin's component is that end
                  if (!measuringRef.current) e.stopPropagation()
                  return undefined
                }}
                onClick={(e) => {
                  if (measuringRef.current) return undefined // the canvas takes the click as a measured point (once: a second one there would end the ruler)
                  if (routePoints && endOfPart(p.id)) return undefined
                  return onPinClick?.(p.id, p.name, e)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onPinClick?.(p.id, p.name, e)
                  }
                }}
                onMouseEnter={() => setHoverPin(key)}
                onMouseLeave={() => setHoverPin(null)}
              >
                <line x1={p.sx} y1={p.sy} x2={p.ax} y2={p.ay} />
                <circle cx={p.sx} cy={p.sy} r={PIN_R} />
                {showLabel && (
                  <text x={p.sx + PIN_R + 3} y={p.sy - PIN_R - 2}>
                    {key}
                  </text>
                )}
                <title>{key}</title>
              </g>
            )
          })
        })()}
        {/* the ground edits to click (over the pins: a corner is often where a pin is) */}
        {filletPoints.map((f) => {
          // a corner entry: a small teal ring at its corner (thicker when picked in the list)
          const [sx, sy] = toScreen(f.at[0], f.at[1])
          return (
            <circle
              key={`fp-${f.id}`}
              className={`lc-fillet-point${f.selected ? ' selected' : ''}`}
              data-fillet-point={f.id}
              role="button"
              aria-label={`Ground fillet ${f.id}`}
              cx={sx}
              cy={sy}
              r={f.selected ? 9 : 6}
              onMouseDown={(e) => {
                if (e.button !== 0) return
                e.stopPropagation()
                onFilletPick?.(f.id)
              }}
            >
              <title>{`${f.id}: click to pick it in Ground fillets (its radius, or remove it)`}</title>
            </circle>
          )
        })}
        {cornerHandles.map((h) => {
          // a corner that can be rounded: a diamond to click (Shift / Ctrl: add to the picked ones)
          const [sx, sy] = toScreen(h.at[0], h.at[1])
          return (
            <polygon
              key={`ch-${h.key}`}
              className={`lc-corner-handle${h.selected ? ' selected' : ''}`}
              data-corner={h.key}
              role="button"
              aria-label={`Corner at ${h.key}`}
              aria-pressed={Boolean(h.selected)}
              points={diamondPoints(sx, sy, 6)}
              onMouseDown={(e) => {
                if (e.button !== 0) return
                e.stopPropagation()
                onCornerPick?.(h.key, e.shiftKey || e.ctrlKey || e.metaKey)
              }}
            />
          )
        })}
        {rulers.map((r, i) => {
          const [ax, ay] = toScreen(...r.a)
          const [bx, by] = toScreen(...r.b)
          const len = Math.hypot(bx - ax, by - ay) || 1
          const tx = (-(by - ay) / len) * TICK_PX
          const ty = ((bx - ax) / len) * TICK_PX
          return (
            <g key={i} className={`lc-ruler${r.live ? ' live' : ''}${r.fixed ? ' fixed' : ''}`} data-measure={r.live ? 'live' : i}>
              {mode === 'cross' && !r.fixed && ax !== bx && ay !== by && (
                // the x and y parts of the distance: along, then across
                <polyline className="lc-cross-legs" points={`${ax},${ay} ${bx},${ay} ${bx},${by}`} />
              )}
              <line x1={ax} y1={ay} x2={bx} y2={by} />
              <line x1={ax - tx} y1={ay - ty} x2={ax + tx} y2={ay + ty} />
              <line x1={bx - tx} y1={by - ty} x2={bx + tx} y2={by + ty} />
            </g>
          )
        })}
        {measuring &&
          [...(routeGuides?.values() ?? [])].map((g) => (
            <g key={`dots-${g.id}`} className="lc-route-dots" aria-hidden="true">
              {g.points.map((p, i) => {
                const [x, y] = toScreen(p[0], p[1])
                return <rect key={i} x={x - 4} y={y - 4} width={8} height={8} />
              })}
              {['a', 'b'].map((w) => {
                if (!g.leads?.[w]) return null
                const [x, y] = toScreen(...g.leads[w].tip)
                return <polygon key={w} points={diamondPoints(x, y, 5)} />
              })}
            </g>
          ))}
        {!measuring && routeEdit && (() => {
          const live = gesture.current?.kind === 'route' && gesture.current.id === routeEdit.id ? gesture.current.points : routeEdit.points
          const guide = chainOf(routeEdit.a, live, routeEdit.b) // mm; `chain` and `mids` are on the screen
          const chain = guide.map((p) => toScreen(p[0], p[1]))
          const mids = midpoints(guide).map((p) => toScreen(p[0], p[1]))
          return (
            <g className="lc-route-edit" data-route-edit={routeEdit.id}>
              {chain.slice(0, -1).map((p, i) => (
                <line
                  key={`hit${i}`}
                  className="hit"
                  data-route-piece={i}
                  x1={p[0]}
                  y1={p[1]}
                  x2={chain[i + 1][0]}
                  y2={chain[i + 1][1]}
                  onMouseDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    e.stopPropagation()
                    onRouteChange?.(routeEdit.id, insertAt(routeEdit.points, i, projectOnPiece(guide, i, worldOf(e))), true)
                  }}
                >
                  <title>Double-click to add a point here</title>
                </line>
              ))}
              {dashed(chain, { view: screenView, unit: 1, className: 'guide' })}
              {['a', 'b'].map((which) => {
                const lead = routeEdit.leads?.[which]
                if (!lead) return null
                const [px, py] = toScreen(lead.pin[0], lead.pin[1])
                const tip = chain[which === 'a' ? 0 : chain.length - 1]
                return (
                  <g
                    key={`lead-${which}`}
                    role="button"
                    aria-label={`Lead of ${which === 'a' ? 'first' : 'second'} pin of ${routeEdit.id}`}
                    className={`lead${routePoints && pickedPoint({ kind: 'end', which }) >= 0 ? ' picked' : ''}`}
                    data-lead={which}
                    onMouseDown={(e) => (routePoints ? pickPoint(e, { kind: 'end', which }) : startLead(e, which))}
                  >
                    <line x1={px} y1={py} x2={tip[0]} y2={tip[1]} />
                    <polygon points={diamondPoints(tip[0], tip[1], 6)} />
                    <title>{`Lead ${(lead.mm * 1000).toFixed(0)} µm: drag along the pin's direction to keep the route straight for longer before it turns`}</title>
                  </g>
                )
              })}
              {mids.map((m, i) => {
                const target = pieceTarget(routeEdit.points, routeEdit.last, i)
                return (
                  <g
                    key={`m${i}`}
                    role="button"
                    aria-label={routeAlign || routeCorner ? `Piece ${i + 1} of ${routeEdit.id}` : `Break route ${routeEdit.id} at piece ${i + 1}`}
                    className={`mid${alignFrom === i ? ' picked' : ''}${target ? ' has-length' : ''}`}
                    data-route-mid={i}
                    onMouseDown={(e) => (routeAlign || routeCorner ? pickPiece(e, i) : startRoute(e, i, true))}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setWpEdit(null)
                      setPieceEdit({ id: routeEdit.id, index: i })
                    }}
                  >
                    <circle cx={m[0]} cy={m[1]} r={7} />
                    <line x1={m[0] - 3} y1={m[1]} x2={m[0] + 3} y2={m[1]} />
                    <line x1={m[0]} y1={m[1] - 3} x2={m[0]} y2={m[1] + 3} />
                    {target && (
                      <text className="mid-length" x={m[0]} y={m[1] - 11} textAnchor="middle">{`${target} mm`}</text>
                    )}
                    <title>
                      {routeCorner ? (pieceAxis(guide[i], guide[i + 1]) ? 'Click, then click another piece: one diagonal between them' : 'Click: a corner instead of this diagonal (Shift: the other corner)') : `${pieceAxis(guide[i], guide[i + 1])
                        ? 'Drag sideways to push this piece out and extend the route'
                        : 'Drag to add a point here'}; right-click to give this piece a length`}
                    </title>
                  </g>
                )
              })}
              {live.map((_, i) => {
                const locked = isLocked(routeEdit.points[i]) // the stored point (one being inserted by a drag has none: not locked)
                const angle = angleOf(routeEdit.points[i])
                const [x, y] = chain[i + 1]
                const rad = (angle * Math.PI) / 180
                return (
                  <g
                    key={`w${i}`}
                    role="button"
                    aria-label={`Waypoint ${i + 1} of ${routeEdit.id}`}
                    className={`waypoint${locked ? ' locked' : ''}${wpEdit?.id === routeEdit.id && wpEdit.index === i ? ' selected' : ''}${routePoints && pickedPoint({ kind: 'wp', index: i }) >= 0 ? ' picked' : ''}`}
                    data-waypoint={i}
                    data-locked={locked ? 'true' : undefined}
                    onMouseDown={(e) => (routePoints ? pickPoint(e, { kind: 'wp', index: i }) : startRoute(e, i, false))}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      onRouteChange?.(routeEdit.id, setLocked(routeEdit.points, i, !locked), true)
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation()
                      if (!locked) onRouteChange?.(routeEdit.id, removeAt(routeEdit.points, i), true)
                    }}
                  >
                    <rect x={x - 5} y={y - 5} width={10} height={10} />
                    {angle !== null && (
                      <line className="wp-dir" x1={x - Math.cos(rad) * 14} y1={y + Math.sin(rad) * 14} x2={x + Math.cos(rad) * 14} y2={y - Math.sin(rad) * 14} />
                    )}
                    {locked && <Lock x={x - 5} y={y - 15} size={10} aria-hidden="true" />}
                    <title>{locked ? 'Locked - right-click to unlock' : 'Drag to move (it snaps to pins, corners and lines up with the other points), click to type its position, direction and length, double-click or Delete to remove, right-click to lock (Shift keeps it horizontal / vertical)'}</title>
                  </g>
                )
              })}
              {routePoints && pointPicks.map((r, n) => {
                // the order the points were picked in: the second is the one that moves
                const q = r.kind === 'wp' ? chain[r.index + 1] : chain[r.which === 'a' ? 0 : chain.length - 1]
                return q ? <text key={`pick${n}`} className="pick-order" x={q[0] + 8} y={q[1] - 8}>{n + 1}</text> : null
              })}
            </g>
          )
        })()}
        {!measuring &&
          dimensionLines(
            paramHandles,
            activeParam,
            (h) => {
              const p = displaced(h, paramDrag?.key === h.key ? paramDrag.delta : 0)
              return [p.x, p.y]
            },
            (h) => newNumber(h, paramDrag?.key === h.key ? paramDrag.delta : 0),
          ).map((d) => {
            const [ax, ay] = toScreen(...d.a)
            const [bx, by] = toScreen(...d.b)
            const len = Math.hypot(bx - ax, by - ay) || 1
            // the line sits beside the thing it measures, joined to its ends by extension lines
            const nx = -(by - ay) / len
            const ny = (bx - ax) / len
            const off = 18
            const [a2x, a2y, b2x, b2y] = [ax + nx * off, ay + ny * off, bx + nx * off, by + ny * off]
            return (
              <g key={d.key} className="lc-dim" data-dimension={d.key}>
                <line className="ext" x1={ax} y1={ay} x2={a2x + nx * 4} y2={a2y + ny * 4} />
                <line className="ext" x1={bx} y1={by} x2={b2x + nx * 4} y2={b2y + ny * 4} />
                <line x1={a2x} y1={a2y} x2={b2x} y2={b2y} />
                <circle cx={a2x} cy={a2y} r={3} />
                <circle cx={b2x} cy={b2y} r={3} />
                <text x={(a2x + b2x) / 2 + nx * 6} y={(a2y + b2y) / 2 + ny * 6} textAnchor="middle">
                  {d.text}
                </text>
              </g>
            )
          })}
        {mode === 'split' && splitPts.length > 0 && (() => {
          const pts = [...splitPts, ...(measures.cursor && !splitBusy ? [spot(measures.cursor)] : [])].map((q) => toScreen(q[0], q[1]))
          return (
            <g className={`lc-split${splitBusy ? ' busy' : ''}`} data-testid="split-line">
              <polyline points={pts.map((q) => q.join(',')).join(' ')} />
              {splitPts.map((q, k) => {
                const [x, y] = toScreen(q[0], q[1])
                return <rect key={k} data-testid="split-point" x={x - 4} y={y - 4} width={8} height={8} />
              })}
            </g>
          )
        })()}
        {mode === 'terminate' &&
          terminationMarks.map((m) => {
            const [x, y] = toScreen(m.at[0], m.at[1])
            return (
              <g key={m.id} className={`lc-term-mark${m.ok ? '' : ' bad'}`} data-termination={m.id}>
                <rect x={x - 5} y={y - 5} width={10} height={10} />
                <text x={x + 9} y={y + 4}>{m.ok ? (m.method === 'extend' ? 'short (trace)' : 'short (ground)') : 'not done'}</text>
              </g>
            )
          })}
        {measuring && measures.cursor && (() => {
          // the corners rounded corners round off near the pointer: not on any outline, so drawn - a small ring where the
          // straight edges (dashed, from the ends of the arc) meet - to show where they snap
          const [cx, cy] = toScreen(...spot(measures.cursor))
          return targets.corners
            .map((c) => ({ c, at: toScreen(c.at[0], c.at[1]) }))
            .filter(({ at }) => Math.hypot(at[0] - cx, at[1] - cy) < CORNER_HINT_PX)
            .slice(0, 40)
            .map(({ c, at }, i) => (
              <g key={i} className="lc-virtual-corner" data-virtual-corner={`${c.at[0]},${c.at[1]}`}>
                {c.ends.map((e, k) => {
                  const [ex, ey] = toScreen(e[0], e[1])
                  return <line key={k} x1={ex} y1={ey} x2={at[0]} y2={at[1]} />
                })}
                <circle cx={at[0]} cy={at[1]} r={3.5} />
              </g>
            ))
        })()}
        {measuring && measures.cursor && <Marker at={toScreen(...spot(measures.cursor))} kind={measures.cursor.snapped} />}
      </svg>
      {lengthTool && routeLength && (() => {
        const [sx, sy] = toScreen(routeLength.at[0], routeLength.at[1])
        const mm = routeLengths?.get(routeLength.conn)
        return (
          <div className="lc-ruler-label lc-route-length" style={{ left: sx, top: sy }} data-route-length={routeLength.conn} role="status">
            <strong>
              {routeLength.conn}: {Number.isFinite(mm) ? `${Number((mm * 1000).toFixed(3))} µm` : 'length not known yet'}
            </strong>
            <span>along the middle of the trace: the leads, and a coupled line tee&apos;s trace it carries on from, included</span>
          </div>
        )
      })()}
      {rulers.map((r, i) => {
        const [sx, sy] = toScreen((r.a[0] + r.b[0]) / 2, (r.a[1] + r.b[1]) / 2)
        const dx = r.b[0] - r.a[0]
        const dy = r.b[1] - r.a[1]
        if (mode === 'cross' && !r.fixed && dx !== 0 && dy !== 0) {
          // Cross measure: the straight distance and its x and y parts, each a length of its own that can be set
          const corner = [r.b[0], r.a[1]]
          // a part already set (a fixed dimension between the same two points along it) shows only as that dimension
          const setAlready = (ax) => dims.some((d) => d.axis === ax && d.a === r.raw?.a && d.b === r.raw?.b)
          const parts = [
            { key: '', axis: null, at: [(r.a[0] + r.b[0]) / 2, (r.a[1] + r.b[1]) / 2], value: Math.hypot(dx, dy), name: 'straight' },
            { key: 'x', axis: 'x', at: [(r.a[0] + corner[0]) / 2, corner[1]], value: Math.abs(dx), name: 'x' },
            { key: 'y', axis: 'y', at: [corner[0], (corner[1] + r.b[1]) / 2], value: Math.abs(dy), name: 'y' },
          ].filter((p) => !p.axis || !setAlready(p.axis))
          return (
            <Fragment key={i}>
              {parts.map((p) => {
                const [px, py] = toScreen(...p.at)
                return (
                  <div
                    key={p.key}
                    className={`lc-ruler-label cross${r.live ? ' live' : ' smart'}`}
                    style={{ left: px, top: py }}
                    data-ruler-label={r.live ? 'live' : `${r.index}${p.key}`}
                    title={r.live ? undefined : `Double-click to set the ${p.name} distance`}
                    onMouseDown={(e) => e.stopPropagation()}
                    onDoubleClick={() => !r.live && openLengthEdit(r, p.axis)}
                  >
                    <strong>
                      {p.name !== 'straight' && <em>{p.name} </em>}
                      {formatLength(p.value)}
                    </strong>
                  </div>
                )
              })}
            </Fragment>
          )
        }
        return (
          <div
            key={i}
            className={`lc-ruler-label${r.live ? ' live' : ''}${r.fixed ? ' fixed' : ''}${smartMode && !r.live && !r.fixed ? ' smart' : ''}`}
            style={{ left: sx, top: sy }}
            data-ruler-label={r.live ? 'live' : r.index}
            title={r.fixed ? `A length you set: moves that would change it are not allowed${smartMode ? '. Double-click to set it again' : ''}` : smartMode && !r.live ? 'Double-click to set this length' : undefined}
            onMouseDown={(e) => e.stopPropagation()}
            onDoubleClick={() => {
              if (!smartMode || r.live) return
              // a length already set: set again (an x / y one as an x / y distance), the new one taking its place
              openLengthEdit(r, r.fixed && (r.axis === 'x' || r.axis === 'y') ? r.axis : null)
            }}
          >
            <strong>
              {r.fixed && <Lock size={11} aria-label="Fixed" />}{formatLength(r.fixed ? r.value : Math.hypot(dx, dy))}
              {r.fixed && (
                <button type="button" className="lc-dim-remove" aria-label="Remove dimension" title="Remove this dimension" onClick={() => setDims((all) => all.filter((x) => x !== r.raw))}>
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </strong>
            {!r.fixed && dx !== 0 && dy !== 0 && (
              <span>
                dx {formatLength(dx)} · dy {formatLength(dy)}
              </span>
            )}
          </div>
        )
      })}
      {renderSmartBox()}
      <div className="lc-tools">
        <span className="lc-tool-group" role="group" aria-label="Canvas tools">
          <button
            type="button"
            className={`lc-tool${selectTool ? ' on' : ''}`}
            aria-label="Select"
            aria-pressed={selectTool}
            title="Select (S): drag a box to select the components and routes it touches; Ctrl / Shift adds to the selection. Then drag them together, or rotate them from the side panel."
            onClick={() => setSelectTool(!selectTool)}
          >
            <SquareDashedMousePointer size={16} aria-hidden="true" />
          </button>
          {hasBumps && (
            <button
              type="button"
              className={`lc-tool${bumpsOnly ? ' on' : ''}`}
              aria-label="Select bumps only"
              aria-pressed={bumpsOnly}
              title="Bumps only: a click or a box selects bumps and nothing else - not the components, routes, hardstops or holes under them (handy in X-ray). Ctrl / Shift adds to the selection."
              onClick={() => setBumpsOnly(!bumpsOnly)}
            >
              <CircleDot size={16} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className={`lc-tool${moveTool ? ' on' : ''}`}
            aria-label="Move tool"
            aria-pressed={moveTool}
            title="Move: a drag anywhere moves everything selected - components, routes, bumps, hardstops, flux holes, merged bumps - by the drag (snapped to the grid with Snap on). Select first: click, Ctrl / Shift click or the Select tool."
            onClick={() => setMoveTool(!moveTool)}
          >
            <Move size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`lc-tool${lengthTool ? ' on' : ''}`}
            aria-label="Route length"
            aria-pressed={lengthTool}
            title="Route length: click a route to see its length along the middle of its trace - the leads, the rounded corners and a coupled line tee's trace it carries on from included"
            onClick={() => {
              setLengthTool((on) => !on)
              setRouteLength(null)
            }}
          >
            <Spline size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`lc-tool${mode === 'measure' ? ' on' : ''}`}
            aria-label="Measure"
            aria-pressed={mode === 'measure'}
            title="Measure (M): click two points; they snap to corners, edge midpoints and edges, Shift locks the direction. Esc clears."
            onClick={() => toggleMeasuring('measure')}
          >
            <Ruler size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`lc-tool${mode === 'smart' ? ' on' : ''}`}
            aria-label="Smart measure"
            aria-pressed={mode === 'smart'}
            title="Smart measure: measure, then double-click the length to set it by moving one of the two components - or the whole selection, when one end is on a selected part."
            onClick={() => toggleMeasuring('smart')}
          >
            <WandSparkles size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`lc-tool${mode === 'cross' ? ' on' : ''}`}
            aria-label="Cross measure"
            aria-pressed={mode === 'cross'}
            title="Cross measure: two points that are diagonal to each other give the x, y and straight distances; double-click any of them to set it by moving a component (or the selection)."
            onClick={() => toggleMeasuring('cross')}
          >
            <MoveDiagonal2 size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`lc-tool${mode === 'terminate' ? ' on' : ''}`}
            aria-label="Terminate end"
            aria-pressed={mode === 'terminate'}
            title="Terminate an end: join the end of a trace to the ground (short to ground), by adding a bit of trace or by bringing the ground to the trace; or leave it open."
            onClick={() => toggleMeasuring('terminate')}
          >
            <PlugZap size={16} aria-hidden="true" />
          </button>
          {onSplit && (
            <button
              type="button"
              className={`lc-tool${mode === 'split' ? ' on' : ''}`}
              aria-label="Split body"
              aria-pressed={mode === 'split'}
              title="Split body: draw a line across an imported body (click its points, then the last one again or press Enter). Each piece of metal it separates becomes its own component, and the geometry stays as it was. Esc clears the line."
              onClick={() => toggleMeasuring('split')}
            >
              <Scissors size={16} aria-hidden="true" />
            </button>
          )}
          {onAlignEdges && (
            <button
              type="button"
              className={`lc-tool lc-tool-text${mode === 'align' ? ' on' : ''}`}
              aria-label="Align edges"
              aria-pressed={mode === 'align'}
              title="Align edges: click an edge of the component to move, then the edge to line it up with (a component, a cut-out, the ground, the other chip in X-ray) - touching or flush, with a gap; once, or attached so it follows"
              onClick={() => toggleMeasuring('align')}
            >
              Align
            </button>
          )}
        </span>
        {measuring && (measures.done.length > 0 || measures.pending || dims.length > 0) && (
          <button type="button" className="lc-tool lc-tool-text" title="Remove every ruler and every dimension that was set" onClick={() => { setMeasures({ done: [], pending: null, cursor: null }); setDims([]); setSmartEdit(null); setSplitPts([]) }}>
            Clear
          </button>
        )}
        {routeEdit && !measuring && (
          <button
            type="button"
            className={`lc-tool lc-tool-text${snapOn ? ' on' : ''}`}
            aria-pressed={snapOn}
            title="Snap: a waypoint you drag jumps onto pins and corners, and lines up with the other points of the route (so right angles are easy)"
            onClick={() => setSnapOn(!snapOn)}
          >
            Snap
          </button>
        )}
        <PopoverButton
          label="View"
          panelLabel="View"
          dataTour="canvas-view"
          className="lc-tool lc-tool-text"
          icon={<Eye size={15} aria-hidden="true" />}
          title="What the canvas shows: junctions, pins, the grid and snapping to it"
        >
          <button
            type="button"
            className="lc-switch"
            aria-pressed={showJunctions}
            title={showJunctions ? 'Josephson junctions are shown: click to hide them (the geometry is not changed, only what is drawn)' : 'Josephson junctions are hidden: click to show them'}
            onClick={() => setShowJunctions(!showJunctions)}
          >
            <span>Junctions</span>
            <span className="lc-switch-track" aria-hidden="true" />
          </button>
          {groundFlagsSwitch && (
            <button
              type="button"
              className="lc-switch"
              aria-pressed={groundFlagsSwitch.on}
              title={groundFlagsSwitch.on ? 'Check ground\'s findings, fix previews and applied patches are drawn: click to hide them (they stay listed in the DRC panel)' : 'Check ground\'s marks are hidden: click to show them'}
              onClick={() => groundFlagsSwitch.set(!groundFlagsSwitch.on)}
            >
              <span>Check ground flags</span>
              <span className="lc-switch-track" aria-hidden="true" />
            </button>
          )}
          {groundEditsSwitch && (
            <button
              type="button"
              className="lc-switch"
              aria-pressed={groundEditsSwitch.on}
              title={groundEditsSwitch.on
                ? 'The ground edits are marked - the corners the fillets rounded (click one to pick it in Ground fillets) and the patches applied: click to show the ground plane as it is'
                : 'The ground plane is shown as it is (rounded, patched): click to mark the edits, to find them and edit or remove them'}
              onClick={() => groundEditsSwitch.set(!groundEditsSwitch.on)}
            >
              <span>Ground edits</span>
              <span className="lc-switch-track" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="lc-switch"
            aria-pressed={showPins}
            title={showPins ? 'Pins are shown: click to hide them (they show again while you connect two pins)' : 'Pins are hidden: click to show them'}
            onClick={() => setShowPins(!showPins)}
          >
            <span>Pins</span>
            <span className="lc-switch-track" aria-hidden="true" />
          </button>
          {handlesSwitch && (
            <button
              type="button"
              className="lc-switch"
              data-tour="handles-switch"
              aria-pressed={handlesSwitch.on}
              title={handlesSwitch.on
                ? 'Parameter handles are shown: the diamonds on the selected component that you drag to change its parameters. Click to hide them'
                : 'Parameter handles are hidden: click to show the diamonds on the selected component that you drag to change its parameters'}
              onClick={() => handlesSwitch.set(!handlesSwitch.on)}
            >
              <span>Handles</span>
              <span className="lc-switch-track" aria-hidden="true" />
            </button>
          )}
          <div className="lc-gridctl" role="group" aria-label="Grid">
            <label title="Draw the grid">
              <input type="checkbox" aria-label="Show grid" checked={gridSet.show} onChange={(e) => setGridSet({ ...gridSet, show: e.target.checked })} /> Grid
            </label>
            <input
              className="lc-grid-num"
              aria-label="Grid spacing"
              inputMode="decimal"
              disabled={gridSet.locked}
              value={spacingDraft ?? spacingText(gridSet)}
              onChange={(e) => setSpacingDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitSpacing()
                if (e.key === 'Escape') setSpacingDraft(null)
              }}
              onBlur={commitSpacing}
              title={gridSet.locked ? 'The grid spacing (locked)' : 'The grid spacing (Enter or leaving the box applies it)'}
            />
            <select
              className="lc-grid"
              aria-label="Grid unit"
              disabled={gridSet.locked}
              value={gridSet.unit}
              onChange={(e) => {
                // the number shown stays and is read in the new unit (5, then nm: 5 nm)
                const shown = Number(spacingDraft ?? spacingText(gridSet))
                const unit = e.target.value
                changeSpacing(shown > 0 ? shown * GRID_UNITS[unit] : gridSet.spacing, unit)
                setSpacingDraft(null)
              }}
            >
              <option value="nm">nm</option>
              <option value="um">µm</option>
              <option value="mm">mm</option>
            </select>
            <button
              type="button"
              className={`lc-grid-lock${gridSet.locked ? ' on' : ''}`}
              aria-label={gridSet.locked ? 'Unlock the grid spacing' : 'Lock the grid spacing'}
              aria-pressed={gridSet.locked}
              title={gridSet.locked ? 'The grid spacing is locked: click to change it again' : 'Lock the grid spacing so it is not changed by accident'}
              onClick={() => { setSpacingDraft(null); setGridSet({ ...gridSet, locked: !gridSet.locked }) }}
            >
              {gridSet.locked ? <Lock size={13} aria-hidden="true" /> : <LockOpen size={13} aria-hidden="true" />}
            </button>
          </div>
          <label className="lc-view-check" title="Components, groups, waypoints (with Snap on), bumps and flux holes land on grid points when they are dragged or put down">
            <input type="checkbox" aria-label="Snap to grid" checked={gridSet.snap} onChange={(e) => setGridSet({ ...gridSet, snap: e.target.checked })} /> Snap to grid
          </label>
          {gridSet.show && gridView.step > gridSet.spacing * 1.0001 && <span className="lc-grid-note">lines every {gridView.label}</span>}
        </PopoverButton>
        <button type="button" className="lc-tool" aria-label="Fit" onClick={() => { touched.current = false; setCamera(viewCam(fitCamera(bounds, size))) }} title="Frame the whole chip">
          <Scan size={16} aria-hidden="true" />
        </button>
      </div>
      {termEdit && renderTermBox()}
      {mode === 'align' && alignPicks && (
        <svg className="lc-align-picks" width={size.w} height={size.h}>
          {[alignPicks.first, alignPicks.second].filter(Boolean).map((e, k) => {
            const [ax, ay] = toScreen(e.p[0], e.p[1])
            const [bx, by] = toScreen(e.q[0], e.q[1])
            return <line key={k} className={k === 0 ? 'first' : 'second'} data-testid={`align-pick-${k}`} x1={ax} y1={ay} x2={bx} y2={by} />
          })}
        </svg>
      )}
      {mode === 'align' && alignPicks?.second && renderAlignBox()}
      {renderWaypointBox()}
      {renderPieceBox()}
      {renderValueBox()}
      {!design && <p className="lc-empty muted">Add a component from the library to start.</p>}
      {!measuring && routeEdit && routeAlign && (
        <p className="lc-hint" role={alignNote ? 'alert' : undefined}>
          {alignNote ?? (alignFrom === null ? 'Make colinear: click the piece to keep' : 'Now click the parallel piece to move onto its line (Esc cancels)')}
        </p>
      )}
      {!measuring && routeEdit && routePoints && (
        <div className="lc-hint lc-align-points" role="group" aria-label="Align points">
          {pointPicks.length < 2 ? (
            <span>
              {pointPicks.length === 0
                ? "Align points: click a waypoint, or the component at an end of the route (a short to ground, say)"
                : 'Now click the point to line up with it - it is the one that moves (Esc cancels)'}
            </span>
          ) : (
            <>
              <span>Point 2 takes point 1&apos;s</span>
              {[['h', 'Horizontal', 'y'], ['v', 'Vertical', 'x']].map(([axis, label, coord]) => (
                <button
                  key={axis}
                  type="button"
                  className="btn btn-small"
                  title={`The second point gets the first one's ${coord}`}
                  onClick={() => {
                    onAlignPoints?.(routeEdit.id, pointPicks[0], pointPicks[1], axis)
                    setPointPicks([])
                  }}
                >
                  {label}
                </button>
              ))}
              <button type="button" className="btn btn-small" onClick={() => setPointPicks([])}>
                Cancel
              </button>
            </>
          )}
        </div>
      )}
      {!measuring && routeEdit && routeCorner && (
        <p className="lc-hint" role={alignNote ? 'alert' : undefined}>
          {alignNote ?? (alignFrom === null
            ? 'Diagonal / corner: click a diagonal piece to make it a corner (Shift: the other corner), or a straight piece and then another to join them into one diagonal'
            : 'Now click the piece to join into one diagonal with it (click it again or Esc cancels)')}
        </p>
      )}
      {junctionDraw?.circuit && (
        <p className="lc-hint">
          {{
            select: 'Select: click a pad, wire or junction to pick it (Delete removes it); with a pad picked, click a metal edge to move the pad there; right-click turns a junction or a pad round',
            pad: 'Pads: click a metal edge to put a pad there, pointing into the gap; click a pad to pick it, then an edge to move it there; right-click turns it round; Delete removes the picked one',
            wire: 'Wires: click the points of a wire (they snap; Shift keeps a piece horizontal or vertical), double-click or Enter ends it; Backspace or a right-click takes the last point back',
            junction: 'Junctions: click on a wire where a junction goes; it points along the wire, with the sizes set in the panel. Click one to take it away, right-click to turn it round',
          }[junctionDraw.mode]}
        </p>
      )}
      {junctionDraw && !junctionDraw.circuit && (
        <p className="lc-hint">
          {junctionDraw.mode === 'path'
            ? 'Junction paths: click the points of a path (they snap; Shift keeps a piece horizontal / vertical), double-click or Enter ends it; Backspace or a right-click takes the last point back'
            : 'Junctions: click on a path where a junction goes - it is laid along the path, the way it was drawn; click one to take it away, right-click to turn it round'}
        </p>
      )}
      {bumpsOnly && !measuring && !placing && !pending && <p className="lc-hint">Bumps only: click a bump or drag a box - nothing else is selected</p>}
      {mode === 'terminate' && !termEdit && <p className="lc-hint">Terminate end: click the end of a trace (the short edge across it)</p>}
      {mode === 'align' && !alignPicks?.second && (
        <p className="lc-hint">{alignPicks?.first ? `Now click the edge to line ${alignPicks.first.instance}'s up with (Esc: start again)` : 'Align edges: click an edge of the component to move'}</p>
      )}
      {mode === 'split' && (
        <p className="lc-hint" role={splitNote ? 'alert' : undefined} data-testid="split-hint">
          {splitHint()}
        </p>
      )}
      {mode !== 'terminate' && mode !== 'align' && mode !== 'split' && measuring && !measures.pending && !smartEdit && (
        <p className="lc-hint">{measureHint()}</p>
      )}
      {mode !== 'terminate' && mode !== 'align' && mode !== 'split' && measuring && measures.pending && !smartEdit && <p className="lc-hint">Click the second point</p>}
      {pending && !measuring && (
        <p className="lc-hint">
          Click a pin on another component to connect to {portKey(pending.instance, pending.port)}
          {onEdgePick ? ', or an edge of one to hold the pin on it (it stays on that edge when the component changes)' : ''} (Esc cancels).
        </p>
      )}
    </div>
  )
}
