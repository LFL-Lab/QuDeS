import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  CircleDot,
  CircleHelp,
  Component,
  Loader2,
  Magnet,
  Maximize,
  MousePointer2,
  Ruler,
  Scissors,
  Square,
  SquareDashed,
  Trash2,
  Waypoints,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import {
  EdgePortIcon,
  FineMeshIcon,
  JunctionIcon,
  LumpedPortIcon,
  OpenEndIcon,
  PortIcon,
  PortObjectIcon,
  WavePortIcon,
} from './ToolIcons.jsx'
import ToolHelp from './ToolHelp.jsx'
import {
  UM_PER_UNIT,
  collectSegments,
  collectVertices,
  constrainOrtho,
  fitView,
  formatCoord,
  formatLength,
  junctionGapPolygon,
  nearestMetalEdge,
  measure,
  snapToWire,
  niceScaleBar,
  panBy,
  pieceAt,
  piecesFromCuts,
  polygonsToPath,
  screenToWorld,
  shapeCategory,
  shapeToPath,
  snapMeasurePoint,
  viewBoxOf,
  worldToScreen,
  zoomAt,
} from '../utils/geometry.js'
import { isShapeMode } from '../utils/modes.js'
import { CHIP_COLORS } from '../utils/stackDoc.js'
import { bumpPolygon, padsOf, underbumpRects } from '../utils/bumpRules.js'
import './DesignViewer.css'

const DRAG_THRESHOLD_PX = 4
const WHEEL_ZOOM_SPEED = 0.0015
const BUTTON_ZOOM_FACTOR = 1.5
const SNAP_RADIUS_PX = 8
const RULER_TICK_PX = 6
// Measure marker half-size (px): the marker is 12 px across.
const MARKER_PX = 6
const SNAP_LABELS = { corner: 'corner', midpoint: 'edge midpoint', edge: 'edge' }

// The select tool's dropdown: what a click picks up.
const SELECT_KINDS = [
  { key: 'component', label: 'Object', help: 'Whole Qiskit Metal components', shortcut: '1', icon: MousePointer2 },
  { key: 'metal', label: 'Metal', help: 'Individual metal shapes', shortcut: '2', icon: Square },
  { key: 'gap', label: 'Gap', help: 'Gap (cutout) regions between the metal', shortcut: '3', icon: SquareDashed },
  { key: 'portobj', label: 'Port', help: 'Wave / lumped ports and RLC boundaries', shortcut: '4', icon: PortObjectIcon },
]
// `title` = the short hover text, `aria` = the accessible name (tests select by it).
const MEASURE = {
  key: 'measure',
  label: 'Measure (hold Shift for horizontal/vertical)',
  title: 'Measure (M)',
  shortcut: 'M',
  icon: Ruler,
}
const CUT = { key: 'cut', label: 'Cut chip', title: 'Cut chip (C)', shortcut: 'C', icon: Scissors }
const JUNCTION = { key: 'junction', label: 'Junctions', title: 'Junction (J)', shortcut: 'J', icon: JunctionIcon }
const JJ_TOOLS = [
  { key: 'wire', aria: 'Draw wire', title: 'Draw wire', icon: Waypoints },
  { key: 'point', aria: 'Place junction point', title: 'Junction point', icon: CircleDot },
  { key: 'circuit', aria: 'Place junction circuit', title: 'Junction circuit: a template placed in a metal gap', icon: Component },
]
const CIRCUIT_TEMPLATE_OPTIONS = [
  { value: 'single', label: 'Single' },
  { value: 'squid', label: 'Two-pad SQUID' },
]
const OPEN_END = { key: 'open', label: 'Open end', title: 'Open to ground (O)', shortcut: 'O', icon: OpenEndIcon }
const PORT = { key: 'port', label: 'Ports', title: 'Ports (P)', shortcut: 'P', icon: PortIcon }
const PORT_TOOLS = [
  { key: 'lumped-line', aria: 'Lumped port', title: 'Lumped port', icon: LumpedPortIcon },
  { key: 'lumped-edge', aria: 'Lumped port from a metal edge', title: 'Port from edge', icon: EdgePortIcon },
  { key: 'wave', aria: 'Wave port', title: 'Wave port', icon: WavePortIcon },
]
// The toolbar's tool buttons after the select tool, in order; `label` is the accessible name.
const MODE_TOOLS = [MEASURE, CUT, JUNCTION, OPEN_END, PORT]
const NO_CUTS = { x: [], y: [] }
const NO_LIST = []
const NO_OBJ = {}
// Modes in which moving the pointer over the drawing does not hover components or shapes.
const NO_HOVER_MODES = new Set(['measure', 'junction', 'open', 'bandedge', 'meshcut', 'port', 'xsec'])
// The footer's name for what a junction point snapped to on a wire.
const WIRE_SNAP_LABELS = { corner: 'vertex', midpoint: 'segment midpoint' }

// Design points [[x, y], ...] as an SVG points list (the drawing's y axis points down).
function svgPoints(points) {
  return points.map(([x, y]) => `${x},${-y}`).join(' ')
}

// The x / y / width / height of an SVG rect drawing the box [x0, y0, x1, y1].
function rectOf([x0, y0, x1, y1]) {
  return { x: x0, y: -y1, width: x1 - x0, height: y1 - y0 }
}

// The box [x0, y0, x1, y1] as a closed ring, its first corner repeated at the end.
function closedRing([x0, y0, x1, y1]) {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]
}

// Design units per mm, for a chip stack's fixtures (kept in mm).
function unitsPerMm(design) {
  return 1000 / (UM_PER_UNIT[design.units || 'mm'] ?? 1000)
}

// A line from (x0, y0) to (x1, y1) with an arrowhead of length h and half-width w at its end: the triangle
// [[x1, y1], ...] and the point (bx, by) where the shaft meets the head. `ux, uy` is the line's unit direction.
function arrowHead(x1, y1, ux, uy, h, w) {
  const bx = x1 - ux * h
  const by = y1 - uy * h
  return { bx, by, head: [[x1, y1], [bx - uy * w, by + ux * w], [bx + uy * w, by - ux * w]] }
}

const ARROW_PX = 10

/**
 * A port's integration line with an arrowhead at its end, sized in screen pixels.
 *
 * @param {object} props
 * @param {number[][]} props.line [[x0, y0], [x1, y1]] in design units.
 * @param {number} props.scale Screen px per design unit.
 * @param {boolean} [props.auto=false] A default line (not drawn by the user): drawn fainter.
 */
function PortArrow({ line, scale, auto = false }) {
  const [[x0, y0], [x1, y1]] = line
  const L = Math.hypot(x1 - x0, y1 - y0)
  if (!L) return null
  const ux = (x1 - x0) / L
  const uy = (y1 - y0) / L
  const h = Math.min(ARROW_PX / scale, L * 0.6) // never longer than the line
  const { bx, by, head } = arrowHead(x1, y1, ux, uy, h, h * 0.55)
  return (
    <g className={auto ? 'port-intline auto' : 'port-intline'}>
      <line className="port-line" x1={x0} y1={-y0} x2={bx} y2={-by} />
      <polygon className="port-arrow" points={svgPoints(head)} />
    </g>
  )
}

// Junction point marker radius (px).
const JJ_MARKER_PX = 5

// Which shapes a shape-select mode may pick: metal (incl. junctions) or gaps.
function selectableIn(mode, shape) {
  if (!shape || shape.helper) return false
  return mode === 'gap' ? shape.subtract : !shape.subtract
}

/**
 * One layer of shapes as SVG paths.
 *
 * Memoized on the shapes array and className, so panning and zooming, which only change the <svg viewBox>, never
 * re-render the thousands of paths.
 *
 * @param {object} props
 * @param {object[]} props.shapes Prepared shapes ({ id, d, isLine, layer, component }).
 * @param {string} props.className The layer's class.
 * @param {Map|null} [props.colors=null] A chip stack's layer -> its chip's color, set on each path as --chip (the
 *   Design tab's colors: blue for the bottom chip, pink for the one above).
 */
const ShapeLayer = memo(function ShapeLayer({ shapes, className, colors = null }) {
  return (
    <g className={className}>
      {shapes.map((s) => {
        const chip = colors?.get(s.layer)
        return (
          <path
            key={s.id}
            d={s.d}
            className={s.isLine ? 'line' : undefined}
            style={chip ? { '--chip': chip } : undefined}
            data-comp={s.component}
            data-shape={s.id}
          />
        )
      })}
    </g>
  )
})

// The ground planes, each tinted with its chip's color in a chip stack.
const GroundLayer = memo(function GroundLayer({ planes, colors = null }) {
  return (
    <g className="layer-ground">
      {planes.map((p, i) => {
        const chip = colors?.get(p.layer)
        return <path key={i} d={p.d} className={chip ? 'tinted' : undefined} style={chip ? { '--chip': chip } : undefined} data-ground-layer={p.layer} />
      })}
    </g>
  )
})

// The cross-section line: a dashed line from A to B with an arrowhead at B (the direction the section is read in)
// and the letters at its ends, sized in pixels.
function CrossSectionLine({ line, scale }) {
  const [[x0, y0], [x1, y1]] = line
  const L = Math.hypot(x1 - x0, y1 - y0)
  if (!L) return null
  const ux = (x1 - x0) / L
  const uy = (y1 - y0) / L
  const h = Math.min((ARROW_PX * 1.5) / scale, L * 0.4)
  const { bx, by, head } = arrowHead(x1, y1, ux, uy, h, h * 0.5)
  const font = 12 / scale
  return (
    <g className="xsec-line" data-testid="xsec-line">
      <line x1={x0} y1={-y0} x2={bx} y2={-by} />
      <polygon points={svgPoints(head)} />
      <text x={x0 - ux * font * 1.4 - font * 0.3} y={-(y0 - uy * font * 1.4) + font * 0.35} fontSize={font}>A</text>
      <text x={x1 + ux * font * 1.4 - font * 0.3} y={-(y1 + uy * font * 1.4) + font * 0.35} fontSize={font}>B</text>
    </g>
  )
}

// A measure ruler from a to b ({ x, y }, design units) with end ticks of constant screen size.
function RulerGraphic({ a, b, scale, preview }) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy) || 1
  // Perpendicular end ticks, constant size on screen.
  const tx = (-dy / len) * (RULER_TICK_PX / scale)
  const ty = (dx / len) * (RULER_TICK_PX / scale)
  return (
    <g className={'ruler' + (preview ? ' preview' : '')}>
      <line x1={a.x} y1={-a.y} x2={b.x} y2={-b.y} />
      <line x1={a.x - tx} y1={-(a.y - ty)} x2={a.x + tx} y2={-(a.y + ty)} />
      <line x1={b.x - tx} y1={-(b.y - ty)} x2={b.x + tx} y2={-(b.y + ty)} />
    </g>
  )
}

// The measure cursor at (x, y): a circle (free), square (corner), diamond (edge) or triangle (edge midpoint).
function MeasureMarker({ x, y, kind, scale }) {
  const r = MARKER_PX / scale
  const cy = -y
  let shape
  if (kind === 'corner') {
    shape = <rect x={x - r} y={cy - r} width={r * 2} height={r * 2} />
  } else if (kind === 'edge') {
    shape = <polygon points={`${x},${cy - r} ${x + r},${cy} ${x},${cy + r} ${x - r},${cy}`} />
  } else if (kind === 'midpoint') {
    // Equilateral, centroid on the snap point.
    shape = (
      <polygon points={`${x},${cy - r} ${x + r * 0.866},${cy + r / 2} ${x - r * 0.866},${cy + r / 2}`} />
    )
  } else {
    shape = <circle cx={x} cy={cy} r={r} />
  }
  const t = 2 / scale
  return (
    <g className={'measure-cursor' + (kind ? ` snapped snapped-${kind}` : '')}>
      {shape}
      {/* Small crosshair marks the exact point. */}
      <line x1={x - t} y1={cy} x2={x + t} y2={cy} />
      <line x1={x} y1={cy - t} x2={x} y2={cy + t} />
    </g>
  )
}

// Split button: the main half activates select with the last-used kind, the
// caret opens the Object / Metal / Gap / Port dropdown.
function SelectTool({ mode, lastSelect, open, setOpen, menuRef, onModeChange, kinds = SELECT_KINDS }) {
  const current = kinds.find((k) => k.key === lastSelect) || kinds[0]
  const active = kinds.some((k) => k.key === mode)
  return (
    <div className="select-split" ref={menuRef}>
      <button
        type="button"
        className={'select-main' + (active ? ' active' : '')}
        onClick={() => onModeChange(current.key)}
        title={`Select ${current.label} (${current.shortcut})`}
        aria-label={`Select ${current.label}`}
        aria-pressed={active}
      >
        <current.icon size={17} strokeWidth={1.75} />
        <span className="select-kind">{current.label}</span>
      </button>
      {kinds.length > 1 && <button
        type="button"
        className={'select-caret' + (active ? ' active' : '')}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Choose what the select tool picks"
        title="What to select"
      >
        <ChevronDown size={13} strokeWidth={2} />
      </button>}
      {open && kinds.length > 1 && (
        <div className="select-menu" role="menu" aria-label="Select tool">
          {kinds.map((k) => (
            <button
              key={k.key}
              type="button"
              role="menuitemradio"
              data-tour={`select-kind-${k.key}`}
              aria-checked={mode === k.key}
              className={mode === k.key ? 'checked' : ''}
              onClick={() => {
                onModeChange(k.key)
                setOpen(false)
              }}
            >
              <k.icon size={16} strokeWidth={1.75} />
              <span className="select-menu-text">
                <strong>{k.label}</strong>
                <span>{k.help}</span>
              </span>
              <kbd>{k.shortcut}</kbd>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// The layers of a comma-joined key (how layer lists are memoized on): '' is none.
function layerSetOf(key) {
  return new Set(key ? key.split(',').map(Number) : [])
}

// Key presses in a text field belong to it, not to the viewer's shortcuts.
function isTypingTarget(el) {
  return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
}

/**
 * Native (non-Qt) viewer for an exported Qiskit Metal design.
 *
 * Drag pans and the wheel zooms. The toolbar's tools select components or single shapes, measure, cut the chip, draw
 * junctions, mark open ends, place ports and draw fine-mesh cut lines and cross-section lines. The view fits once per
 * newly loaded design (`fitKey`), so edits and resizes keep the user's pan and zoom.
 *
 * @param {object} props
 * @param {object} props.design The exported design: shapes, components, ground, chips, bounds and units.
 * @param {React.ReactNode} [props.extraControls=null] Buttons under zoom in / out / fit (the Simulate page's 3D model).
 * @param {*} props.fitKey Changes when a new design is loaded; the view fits once per key.
 * @param {object} props.visibility What is drawn: hiddenLayers, ground, metal, cutouts, junctions, helpers, chips,
 *   bumps and underbumps.
 * @param {string} props.mode The tool in use: a key of SELECT_KINDS or MODE_TOOLS, or a page's own mode ('xsec',
 *   'meshcut', 'bandedge').
 * @param {Function} props.onModeChange (mode): a tool was picked.
 * @param {string|null} props.hovered The component under the pointer.
 * @param {Function} props.onHover (name | null): the component under the pointer changed.
 * @param {Function} props.onSelect (name | null, additive): a component was clicked.
 * @param {string[]} [props.selectedComponents=[]] The selected components.
 * @param {number[]} props.selectedShapes The selected shape ids.
 * @param {Function} props.onShapeClick (id | null, additive): a shape was clicked in Metal or Gap mode.
 * @param {Function} props.onEscape (): Esc with nothing to cancel in the viewer.
 * @param {object|null} props.focus { bounds }: frame these bounds once per new object.
 * @param {object} [props.cuts] The chip cut lines, { x: [...], y: [...] } in design units.
 * @param {Function} props.onAddCut ('x' | 'y', value): a cut line was drawn.
 * @param {boolean} [props.pickPiece=false] Cut mode picks the piece of the chip to keep instead of drawing lines.
 * @param {Function} props.onPickPiece (piece): the piece clicked.
 * @param {object|null} [props.regionOverlay=null] { outer, inner } boxes drawn over the design.
 * @param {object[]} [props.jjWires] Junction wires: [{ id, name, points, width_um }].
 * @param {object[]} [props.jjPoints] Junction points: [{ id, name, wire, pos }].
 * @param {string} [props.jjTool='wire'] The junction tool: 'wire', 'point', 'circuit' or 'line'.
 * @param {Function} props.onJjToolChange (tool): a junction tool was picked.
 * @param {Function} props.onAddWire ([[x, y], ...]): a junction wire was drawn.
 * @param {Function} props.onAddPoint (wire id, [x, y]): a junction point was placed on a wire.
 * @param {Function} props.onAddJjLine (a, b): jjTool 'line' drew a junction's integration line (two clicks).
 * @param {string|null} [props.jjHighlight=null] The junction wire, point or circuit to highlight.
 * @param {object[]} [props.jjCircuits] Junction circuits (design.jj_circuits), drawn from design.jj_preview.circuits.
 * @param {string} [props.circuitTemplate='single'] The junction circuit template jjTool 'circuit' places.
 * @param {Function} props.onCircuitTemplateChange (template): a template was picked.
 * @param {number} [props.circuitAngle=0] The direction of the circuit to place, degrees.
 * @param {Function} props.onPlaceCircuit ([x, y]): a click in a gap placed a junction circuit.
 * @param {Function} props.onFineMesh (): the toolbar's Fine mesh action (not a mode) adds a rule for the selection.
 * @param {boolean} [props.fineMeshEnabled=false] The Fine mesh button can be pressed.
 * @param {boolean} [props.fineMeshBusy=false] A Fine mesh rule is being added.
 * @param {string} [props.fineMeshHint=''] The Fine mesh button's hover text.
 * @param {object[]} [props.openEnds] Open ends: [{ id, polygon }].
 * @param {Function} props.onPickEdge (edge, layer): an edge was picked in Open end mode.
 * @param {string|null} [props.openHighlight=null] The open end to highlight.
 * @param {number[]} [props.highlightShapeIds] Shapes to light up (a fine-mesh rule's).
 * @param {number[][][][]|null} [props.highlightBand=null] A rule's ground band preview, polygons.
 * @param {object[]|null} [props.highlightBandSteps=null] The band's divisions: [{ polygons, k, gap, metal, active }].
 * @param {number[][]|null} [props.highlightJoin=null] A join line to preview, [[x, y], [x, y]].
 * @param {number[][]|null} [props.crossSection=null] The 2D cross-section line (Q2D / Palace mode analysis),
 *   [[x, y], [x, y]] in design units, drawn whenever it is given. Mode 'xsec' draws it with two clicks.
 * @param {Function} props.onSetCrossSection (a, b): a cross-section line was drawn.
 * @param {object[]|null} [props.highlightPieces=null] A subdivided fine-mesh rule's width classes: [{ polygons, k,
 *   gap, active }].
 * @param {number[][][]} [props.meshCuts] Mode 'meshcut': the rule's lines drawn so far, which split its metal.
 * @param {number|null} [props.meshCutHighlight=null] Index into meshCuts of the one hovered in the Fine mesh table.
 * @param {Function} props.onAddMeshCut ([[x, y], ...]): a mesh cut line was drawn.
 * @param {object[]} [props.ports] Driven-modal ports (services/ports.py): [{ id, name, kind, polygon, line, error }].
 * @param {string} [props.portTool='lumped-line'] The port tool in use.
 * @param {Function} props.onPortToolChange (tool): a port tool was picked.
 * @param {Function} props.onAddPortLine (a, b): a port line was drawn.
 * @param {Function} props.onPickPortEdge (tool, edge, layer, [x, y], source): an edge was picked for a port.
 * @param {string|null} [props.portHighlight=null] The port to highlight.
 * @param {object} [props.portMeshWindows] Fine-mesh windows of wave ports, from their port rules: { port id: [[x, y],
 *   [x, y]] }.
 * @param {boolean} [props.waveLines=true] False for Driven Terminal, where wave ports have no integration line to show.
 * @param {object[]|null} [props.allBands=null] Every rule's ground band at once (Fine mesh: Show all bands): [{ key,
 *   polygons, k }].
 * @param {number[][][]|null} [props.bandEdges=null] Edges a rule's band inside the metal leaves out, drawn red.
 * @param {Function} props.onPickBandEdge (edge, source): mode 'bandedge' picked a metal edge, to leave it out of the
 *   band or put it back.
 * @param {number[][]|null} [props.bandCutLines=null] Mode 'bandedge': the rule's cut lines (edges of its regions),
 *   pickable too.
 * @param {number[][][]|null} [props.bandIncluded=null] Cut lines the band runs along (picked), drawn purple.
 * @param {string[]} [props.selectedPortObjects] Mode 'portobj': ports and junctions picked for Fine mesh, as
 *   'port:<id>' / 'jj:<id>'.
 * @param {Function} props.onPortObjectClick (key | null, additive): a port or junction was clicked in Port select mode.
 * @param {number[]} [props.xrayLayers] A chip stack: the layers of the chips hidden in the Display panel. Their metal is
 *   drawn as a faint, never pickable x-ray outline so the pads facing each other across the gap line up.
 * @param {string[]|null} [props.tools=null] The modes this page offers (keys of SELECT_KINDS / MODE_TOOLS), or null
 *   for all. A page that only picks components (Modules) passes ['component', 'measure'].
 * @param {object[]} [props.overlay] Outlines a page lays over the design to point at something: [{ polygons, tone }]
 *   with tone 'self' (the meander's coupled block), 'single' (a connecting line), 'bend' or 'main' (the module's
 *   Meander resonator, From the design).
 */
export default function DesignViewer({
  design,
  extraControls = null,
  fitKey,
  visibility,
  mode,
  onModeChange,
  hovered,
  onHover,
  onSelect,
  selectedComponents = [],
  selectedShapes,
  onShapeClick,
  onEscape,
  focus,
  cuts = NO_CUTS,
  onAddCut,
  pickPiece = false,
  onPickPiece,
  regionOverlay = null,
  jjWires = NO_LIST,
  jjPoints = NO_LIST,
  jjTool = 'wire',
  onJjToolChange,
  onAddWire,
  onAddPoint,
  onAddJjLine,
  jjHighlight = null,
  jjCircuits = NO_LIST,
  circuitTemplate = 'single',
  onCircuitTemplateChange,
  circuitAngle = 0,
  onPlaceCircuit,
  onFineMesh,
  fineMeshEnabled = false,
  fineMeshBusy = false,
  fineMeshHint = '',
  openEnds = NO_LIST,
  onPickEdge,
  openHighlight = null,
  highlightShapeIds = NO_LIST,
  overlay = NO_LIST,
  highlightBand = null,
  highlightBandSteps = null,
  highlightJoin = null,
  crossSection = null,
  onSetCrossSection,
  highlightPieces = null,
  meshCuts = NO_LIST,
  meshCutHighlight = null,
  onAddMeshCut,
  ports = NO_LIST,
  portTool = 'lumped-line',
  onPortToolChange,
  onAddPortLine,
  onPickPortEdge,
  portHighlight = null,
  portMeshWindows = NO_OBJ,
  waveLines = true,
  allBands = null,
  bandEdges = null,
  onPickBandEdge,
  bandCutLines = null,
  bandIncluded = null,
  selectedPortObjects = NO_LIST,
  onPortObjectClick,
  xrayLayers = NO_LIST,
  tools = null,
}) {
  const selectKinds = useMemo(() => (tools ? SELECT_KINDS.filter((k) => tools.includes(k.key)) : SELECT_KINDS), [tools])
  const modeTools = useMemo(() => (tools ? MODE_TOOLS.filter((t) => tools.includes(t.key)) : MODE_TOOLS), [tools])
  const containerRef = useRef(null)
  const svgRef = useRef(null)
  const dragRef = useRef(null)
  const hoveredRef = useRef(hovered)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [view, setView] = useState(null)
  const [cursor, setCursor] = useState(null) // { px, py, x, y } or null
  const [dragging, setDragging] = useState(false)
  const [hoverShape, setHoverShape] = useState(null)
  const [hoverPortObj, setHoverPortObj] = useState(null)
  const [shiftDown, setShiftDown] = useState(false)
  const [snap, setSnap] = useState(true)
  const [rulers, setRulers] = useState([]) // [{ a, b }]
  const [rulerStart, setRulerStart] = useState(null)
  const [wireDraft, setWireDraft] = useState([]) // [[x, y], ...] while drawing a junction wire
  const fittedKeyRef = useRef(null)
  const appliedFocusRef = useRef(null)

  useEffect(() => {
    hoveredRef.current = hovered
  }, [hovered])
  const units = design.units || 'mm'

  // --- Precomputed geometry (once per design payload) -------------------------
  const prepared = useMemo(
    () => design.shapes.map((s) => ({ ...s, d: shapeToPath(s), isLine: s.polygons.length === 0, cat: shapeCategory(s) })),
    [design],
  )
  const componentsByName = useMemo(() => new Map(design.components.map((c) => [c.name, c])), [design])
  const shapesById = useMemo(() => new Map(prepared.map((s) => [s.id, s])), [prepared])

  const hiddenLayersKey = visibility.hiddenLayers.join(',')
  const layers = useMemo(() => {
    const hidden = layerSetOf(hiddenLayersKey)
    const byCategory = { metal: [], cutouts: [], junctions: [], helpers: [], vcut: [], vmetal: [] }
    // Shapes merged into ground are drawn as part of the ground plane.
    for (const s of prepared) if (!hidden.has(s.layer) && !s.ground) byCategory[s.cat].push(s)
    return byCategory
  }, [prepared, hiddenLayersKey])
  // A chip stack: each layer in its chip's color, as the Design tab draws them.
  const chipColors = useMemo(() => {
    const s = design.stack
    if (!(s?.whole && (s.chips?.length ?? 0) > 1)) return null
    const m = new Map()
    s.chips.forEach((c, k) => {
      for (const l of Object.values(c.layers ?? {})) m.set(Number(l), CHIP_COLORS[(c.index ?? k) % CHIP_COLORS.length])
    })
    return m.size ? m : null
  }, [design])
  // A chip stack: its bumps and hardstops, never pickable. They come in the stack's frame in mm, which is this design's
  // frame in mm, and are drawn as the Design tab draws them (a round bump as its 64-vertex outline).
  const fixtureMarks = useMemo(() => {
    const s = design.stack
    if (!(s?.whole && s.fixtures?.length)) return NO_LIST
    const k = unitsPerMm(design)
    return s.fixtures.map((f) => {
      const [x, y, size] = [f.x * k, f.y * k, f.size * k]
      const round = f.kind === 'bump' && f.shape !== 'square'
      return {
        id: f.id,
        kind: f.kind,
        points: round ? bumpPolygon(x, y, size).map(([px, py]) => `${px},${-py}`).join(' ') : null,
        rect: round ? null : { x: x - size / 2, y: -y - size / 2, width: size, height: size },
      }
    })
  }, [design])
  // And the underbumps: the UBM square under each bump, one rectangle for a merged group, as the Design tab draws them.
  const underbumpMarks = useMemo(() => {
    const s = design.stack
    if (!(s?.whole && s.fixtures?.length)) return NO_LIST
    const k = unitsPerMm(design)
    return underbumpRects(s.fixtures, s.bump_groups, padsOf({ bump_pads: s.bump_pads })).map((u) => {
      const [x0, y0, x1, y1] = u.middle.map((v) => v * k)
      return { id: u.owner, merged: u.members.length > 1, x: x0, y: -y1, width: x1 - x0, height: y1 - y0 }
    })
  }, [design])
  const xrayKey = xrayLayers.join(',')
  const xrayShapes = useMemo(() => {
    const on = layerSetOf(xrayKey)
    return on.size ? prepared.filter((s) => on.has(s.layer) && s.cat === 'metal' && !s.isLine) : NO_LIST
  }, [prepared, xrayKey])
  const groundPlanes = useMemo(() => {
    const hidden = layerSetOf(hiddenLayersKey)
    return design.ground.filter((g) => !hidden.has(g.layer)).map((g) => ({ layer: g.layer, d: polygonsToPath(g.polygons) }))
  }, [design, hiddenLayersKey])
  const pathsByComponent = useMemo(() => {
    const m = new Map()
    for (const s of prepared) {
      if (!m.has(s.component)) m.set(s.component, [])
      m.get(s.component).push(s)
    }
    return m
  }, [prepared])
  const selectedShapeList = useMemo(
    () => (selectedShapes || []).map((id) => shapesById.get(id)).filter(Boolean),
    [selectedShapes, shapesById],
  )
  // Snap targets for the measure tool: every vertex and every edge of the visible geometry, including ground-plane holes
  // and chip outlines.
  const snapTargets = useMemo(() => {
    const visible = [...layers.metal, ...layers.cutouts, ...layers.junctions, ...(visibility.helpers ? layers.helpers : [])]
    const chipRings = design.chips.map(({ bounds }) => [closedRing(bounds)])
    const ground = visibility.ground ? design.ground.flatMap((g) => g.polygons) : []
    const extra = [...chipRings, ...ground]
    return {
      vertices: collectVertices([...visible, { polygons: extra, lines: [] }]),
      segments: collectSegments(visible, extra),
    }
  }, [layers, visibility.helpers, visibility.ground, design])

  // --- Size tracking + fit -----------------------------------------------------
  useEffect(() => {
    const el = containerRef.current
    if (!el) return undefined
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setSize({ w: Math.round(width), h: Math.round(height) })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const hasSize = size.w > 0 && size.h > 0

  // Fit once per newly loaded design (fitKey), not after boolean edits or resizes, which should keep the user's pan and
  // zoom.
  useEffect(() => {
    if (!hasSize || fittedKeyRef.current === fitKey) return
    fittedKeyRef.current = fitKey
    setView(fitView(design.bounds, size.w, size.h))
    setRulers([])
    setRulerStart(null)
  }, [fitKey, design, hasSize, size.w, size.h])

  useEffect(() => {
    if (!focus || !hasSize || appliedFocusRef.current === focus) return
    appliedFocusRef.current = focus
    setView(fitView(focus.bounds, size.w, size.h, 0.35))
  }, [focus, hasSize, size.w, size.h])

  // Switching tools drops a half-placed ruler, a half-drawn wire and any shape hover. The state is adjusted during
  // render, React's recommended alternative to an effect for this.
  const [menuOpen, setMenuOpen] = useState(false)
  const [lastSelect, setLastSelect] = useState(SELECT_KINDS.some((k) => k.key === mode) ? mode : 'component')
  const menuRef = useRef(null)
  const [helpOpen, setHelpOpen] = useState(false)
  const helpBtnRef = useRef(null)
  const [prevMode, setPrevMode] = useState(mode)
  if (prevMode !== mode) {
    setPrevMode(mode)
    if (SELECT_KINDS.some((k) => k.key === mode)) setLastSelect(mode)
    setRulerStart(null)
    setHoverShape(null)
    setWireDraft([])
  }
  const [prevJjTool, setPrevJjTool] = useState(jjTool)
  if (prevJjTool !== jjTool) {
    setPrevJjTool(jjTool)
    setWireDraft([])
  }

  // --- Wheel zoom (needs a non-passive listener to preventDefault) ------------
  const svgReady = view !== null
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return undefined
    const onWheel = (e) => {
      e.preventDefault()
      const rect = svg.getBoundingClientRect()
      const factor = Math.exp(-e.deltaY * WHEEL_ZOOM_SPEED)
      setView((v) => v && zoomAt(v, rect.width, rect.height, e.clientX - rect.left, e.clientY - rect.top, factor))
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [svgReady]) // attach once the <svg> exists (it only renders after the first fit)

  // --- Keyboard: Shift (ortho ruler), Esc, mode shortcuts ----------------------
  const rulerStartRef = useRef(rulerStart)
  useEffect(() => {
    rulerStartRef.current = rulerStart
  }, [rulerStart])
  const menuOpenRef = useRef(menuOpen)
  useEffect(() => {
    menuOpenRef.current = menuOpen
  }, [menuOpen])
  const helpOpenRef = useRef(helpOpen)
  useEffect(() => {
    helpOpenRef.current = helpOpen
  }, [helpOpen])

  // Close the select dropdown on any click outside it.
  useEffect(() => {
    if (!menuOpen) return undefined
    const onDown = (e) => {
      if (!menuRef.current?.contains(e.target) && !e.target.closest?.('.tour-layer')) setMenuOpen(false) // the tour card is not 'outside'
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [menuOpen])

  // Finish the junction wire being drawn (needs >= 2 distinct vertices).
  function finishWire(draft = wireDraft) {
    const pts = draft.filter((p, i) => i === 0 || p[0] !== draft[i - 1][0] || p[1] !== draft[i - 1][1])
    if (pts.length >= 2) {
      if (mode === 'port') onAddPortLine?.(pts[0], pts.at(-1))
      else if (mode === 'xsec') onSetCrossSection?.(pts[0], pts.at(-1))
      else if (mode === 'junction' && jjTool === 'line') onAddJjLine?.(pts[0], pts.at(-1))
      else (mode === 'meshcut' ? onAddMeshCut : onAddWire)?.(pts)
    }
    setWireDraft([])
  }
  const wireDraftRef = useRef(wireDraft)
  const finishWireRef = useRef(finishWire)
  useEffect(() => {
    wireDraftRef.current = wireDraft
    finishWireRef.current = finishWire
  })

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Shift') setShiftDown(true)
      // While the tool-help dialog is open only Esc does anything (it closes it).
      if (helpOpenRef.current) {
        if (e.key === 'Escape') {
          setHelpOpen(false)
          helpBtnRef.current?.focus()
        }
        return
      }
      if (isTypingTarget(e.target)) return
      if (wireDraftRef.current.length) {
        if (e.key === 'Escape') {
          setWireDraft([])
          return
        }
        if (e.key === 'Enter') {
          finishWireRef.current()
          return
        }
        if (e.key === 'Backspace') {
          e.preventDefault()
          setWireDraft((d) => d.slice(0, -1))
          return
        }
      }
      if (e.key === 'Escape') {
        if (menuOpenRef.current) setMenuOpen(false)
        else if (rulerStartRef.current) setRulerStart(null)
        else onEscape?.()
        return
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const m = [...selectKinds, ...modeTools].find((x) => x.shortcut.toLowerCase() === e.key.toLowerCase())
      if (m) onModeChange(m.key)
    }
    const onKeyUp = (e) => {
      if (e.key === 'Shift') setShiftDown(false)
    }
    const onBlur = () => setShiftDown(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [onEscape, onModeChange, selectKinds, modeTools])

  // --- Measure: where the next ruler point would land -------------------------
  function measurePoint(world, ortho, start = rulerStart) {
    const p = { x: world.x, y: world.y }
    if (!view) return { ...p, snapped: null }
    if (!snap) return { ...(ortho && start ? constrainOrtho(start, p) : p), snapped: null }
    return snapMeasurePoint(p, {
      ...snapTargets,
      radius: SNAP_RADIUS_PX / view.scale,
      start,
      ortho,
    })
  }

  // Junction tools: wire vertices snap like the ruler (Shift: horizontal or vertical from the previous vertex), and
  // junction points snap onto a wire. Mesh cut lines, port lines and cross-section lines are drawn like junction wires.
  const umPerUnit = UM_PER_UNIT[units] ?? 1e3
  const drawingWire =
    (mode === 'junction' && (jjTool === 'wire' || jjTool === 'line')) ||
    mode === 'meshcut' ||
    mode === 'xsec' ||
    (mode === 'port' && (portTool === 'lumped-line' || portTool === 'wave-line'))
  const placingPoint = mode === 'junction' && jjTool === 'point'
  const draftLast = wireDraft.length ? { x: wireDraft.at(-1)[0], y: wireDraft.at(-1)[1] } : null
  // Junction points snap onto a wire, shown with the measure tool's markers: a vertex (square), a segment midpoint
  // (triangle), or anywhere else on it (diamond).
  function wirePointAt(world) {
    if (!view) return null
    return snapToWire(world, jjWires, (SNAP_RADIUS_PX * 2) / view.scale, snap ? SNAP_RADIUS_PX / view.scale : 0)
  }

  const drawing = mode === 'measure' || (mode === 'cut' && !pickPiece) || drawingWire
  // Where a click of a drawing tool would put its next point. Cut lines are always horizontal or vertical: the ruler's
  // point logic with Shift held for good.
  function livePointAt() {
    if (!drawing || !cursor || dragging) return null
    if (drawingWire) return measurePoint(cursor, shiftDown, draftLast)
    return measurePoint(cursor, mode === 'cut' || shiftDown)
  }
  const livePoint = livePointAt()
  const liveWirePoint = placingPoint && cursor && !dragging ? wirePointAt(cursor) : null
  const chipBounds = design.chips?.[0]?.bounds || design.bounds
  // Cut lines run across every chip of a stack, since a piece is cut through the whole assembly.
  const cutBounds = useMemo(() => {
    const bs = design.stack?.whole ? (design.chips ?? []).map((c) => c.bounds).filter(Boolean) : []
    if (bs.length < 2) return chipBounds
    return [Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])), Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3]))]
  }, [design.stack, design.chips, chipBounds])
  // Wave ports can also stand on the chip outline itself (beside a trace).
  const chipEdges = useMemo(() => {
    return [{ layer: design.layers?.[0] ?? 1, polygons: [[closedRing(chipBounds)]] }]
  }, [chipBounds, design.layers])
  // Edge tools (open end, lumped port from an edge, wave port, band edges): the edge under the cursor. A metal edge wins
  // over the chip outline it lies on.
  function edgeAt(world) {
    if (!view) return null
    const r = SNAP_RADIUS_PX / view.scale
    const metal = nearestMetalEdge(world, layers.metal, r)
    if (mode === 'bandedge') {
      // A gap's edges are the metal's and its cutout's (the ground side), and a cut line bounds the rule's regions.
      // The nearest of all of them is picked.
      const candidates = [metal && { ...metal, source: 'metal' }]
      const outline = nearestMetalEdge(world, layers.cutouts, r)
      if (outline) candidates.push({ ...outline, source: 'gap' })
      if (bandCutLines?.length) {
        const cut = nearestMetalEdge(world, [{ polygons: [bandCutLines], layer: null }], r)
        if (cut) candidates.push({ ...cut, source: 'cut' })
      }
      return candidates.filter(Boolean).sort((a, b) => a.d - b.d)[0] ?? null
    }
    if (mode !== 'port' || portTool !== 'wave') return metal && { ...metal, source: 'metal' }
    const chip = nearestMetalEdge(world, chipEdges, r)
    if (metal && (!chip || metal.d <= chip.d + r * 0.25)) return { ...metal, source: 'metal' }
    return chip && { ...chip, source: 'chip' }
  }
  const pickingEdge = mode === 'open' || mode === 'bandedge' || (mode === 'port' && (portTool === 'lumped-edge' || portTool === 'wave'))
  const hoverEdge = pickingEdge && cursor && !dragging && view ? edgeAt(cursor) : null
  const pieces = useMemo(() => piecesFromCuts(cutBounds, cuts), [cutBounds, cuts])
  const hoveredPiece = mode === 'cut' && pickPiece && cursor && !dragging ? pieceAt(pieces, cursor) : null

  // --- Pointer: drag to pan, click to select / place ruler points ------------
  function hitAt(target) {
    const el = target?.closest?.('[data-shape]')
    if (!el) return { comp: null, shapeId: null }
    const shapeId = Number(el.getAttribute('data-shape'))
    return {
      comp: el.getAttribute('data-comp'),
      // In Metal or Gap mode a hit on the other kind picks nothing: clicking a trace in Gap mode must not select the
      // cutout underneath, and the other way round.
      shapeId: isShapeMode(mode) && !selectableIn(mode, shapesById.get(shapeId)) ? null : shapeId,
    }
  }

  // Shapes can overlap (a Metal junction drawn over a pad or a ground extension), so clicking the same spot again
  // selects the next shape underneath, as in KLayout.
  function pickShape(clientX, clientY, topId) {
    if (typeof document.elementsFromPoint !== 'function') return topId
    const ids = []
    for (const el of document.elementsFromPoint(clientX, clientY)) {
      const hit = el.closest?.('[data-shape]')
      if (!hit) continue
      const id = Number(hit.getAttribute('data-shape'))
      if (!ids.includes(id) && selectableIn(mode, shapesById.get(id))) ids.push(id)
    }
    if (ids.length < 2) return ids[0] ?? topId
    const current = (selectedShapes || []).length === 1 ? selectedShapes[0] : null
    const k = ids.indexOf(current)
    return k >= 0 ? ids[(k + 1) % ids.length] : ids[0]
  }

  function setHover(name) {
    if (hoveredRef.current !== name) onHover(name)
  }

  function onPointerDown(e) {
    if (e.button !== 0) return
    dragRef.current = {
      x: e.clientX, y: e.clientY, view, moved: false, ...hitAt(e.target),
      portObj: e.target?.closest?.('[data-portobj]')?.getAttribute('data-portobj') ?? null,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function onPointerMove(e) {
    const rect = e.currentTarget.getBoundingClientRect()
    const px = e.clientX - rect.left
    const py = e.clientY - rect.top
    if (view) setCursor({ px, py, ...screenToWorld(view, rect.width, rect.height, px, py) })
    if (e.shiftKey !== shiftDown) setShiftDown(e.shiftKey)

    const drag = dragRef.current
    if (drag) {
      const dx = e.clientX - drag.x
      const dy = e.clientY - drag.y
      if (!drag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
        drag.moved = true
        setDragging(true)
        setHover(null)
        setHoverShape(null)
      }
      if (drag.moved) setView(panBy(drag.view, dx, dy))
      return
    }
    if (mode === 'portobj') {
      const key = e.target?.closest?.('[data-portobj]')?.getAttribute('data-portobj') ?? null
      if (key !== hoverPortObj) setHoverPortObj(key)
      return
    }
    if (NO_HOVER_MODES.has(mode)) return
    const hit = hitAt(e.target)
    if (mode === 'component') setHover(hit.comp)
    else if (hoverShape !== hit.shapeId) setHoverShape(hit.shapeId)
  }

  // The design point under a pointer event on the drawing.
  function worldAt(e) {
    const rect = e.currentTarget.getBoundingClientRect()
    return screenToWorld(view, rect.width, rect.height, e.clientX - rect.left, e.clientY - rect.top)
  }

  function onPointerUp(e) {
    const drag = dragRef.current
    dragRef.current = null
    setDragging(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    if (!drag || drag.moved) return

    const additive = e.ctrlKey || e.metaKey || e.shiftKey
    if (mode === 'component') {
      onSelect(drag.comp, additive)
    } else if (mode === 'cut' && view) {
      const world = worldAt(e)
      if (pickPiece) {
        const piece = pieceAt(pieces, world)
        if (piece) onPickPiece?.(piece)
        return
      }
      const p = measurePoint(world, true)
      if (!rulerStart) {
        setRulerStart({ x: p.x, y: p.y })
      } else {
        const dx = p.x - rulerStart.x
        const dy = p.y - rulerStart.y
        // A drawn line cuts the whole chip along its direction.
        if (Math.hypot(dx, dy) > 0) {
          if (Math.abs(dx) >= Math.abs(dy)) onAddCut?.('y', rulerStart.y)
          else onAddCut?.('x', rulerStart.x)
        }
        setRulerStart(null)
      }
    } else if (mode === 'portobj') {
      onPortObjectClick?.(drag.portObj, additive)
    } else if (isShapeMode(mode)) {
      onShapeClick(pickShape(e.clientX, e.clientY, drag.shapeId), additive)
    } else if (pickingEdge && view) {
      const world = worldAt(e)
      const hit = edgeAt(world)
      if (!hit) return
      if (mode === 'open') onPickEdge?.(hit.edge, hit.layer)
      else if (mode === 'bandedge') onPickBandEdge?.(hit.edge, hit.source)
      else onPickPortEdge?.(portTool, hit.edge, hit.layer, [world.x, world.y], hit.source)
    } else if ((mode === 'junction' || mode === 'meshcut' || mode === 'port' || mode === 'xsec') && view) {
      const world = worldAt(e)
      if (drawingWire) {
        // The second click of a double-click lands on the last vertex again, and finishWire drops the duplicate.
        const p = measurePoint(world, e.shiftKey, draftLast)
        if ((mode === 'port' || mode === 'xsec' || (mode === 'junction' && jjTool === 'line')) && wireDraft.length >= 1) {
          // A port / integration / cross-section line is just its two ends: the second click finishes it.
          finishWire([...wireDraft, [p.x, p.y]])
          return
        }
        setWireDraft((d) => [...d, [p.x, p.y]])
      } else if (mode === 'junction' && jjTool === 'circuit') {
        onPlaceCircuit?.([world.x, world.y])
      } else {
        const hit = wirePointAt(world)
        if (hit) onAddPoint?.(hit.wire.id, [hit.x, hit.y])
      }
    } else if (mode === 'measure' && view) {
      const world = worldAt(e)
      const p = measurePoint(world, e.shiftKey)
      const point = { x: p.x, y: p.y }
      if (!rulerStart) {
        setRulerStart(point)
      } else {
        if (measure(rulerStart, point).d > 0) setRulers((rs) => [...rs, { a: rulerStart, b: point }])
        setRulerStart(null)
      }
    }
  }

  function onPointerLeave() {
    if (!dragRef.current) {
      setCursor(null)
      setHover(null)
      setHoverShape(null)
      setHoverPortObj(null)
    }
  }

  function fitAll() {
    setView(fitView(design.bounds, size.w, size.h))
  }

  function zoomButton(factor) {
    setView((v) => v && zoomAt(v, size.w, size.h, size.w / 2, size.h / 2, factor))
  }

  // The magnet toggle of a drawing tool; `title` says what snaps.
  const snapButton = (title) => (
    <button
      type="button"
      className={snap ? 'active' : ''}
      onClick={() => setSnap((v) => !v)}
      title={title}
      aria-label="Snap to vertices and edges"
      aria-pressed={snap}
    >
      <Magnet size={18} strokeWidth={1.75} />
    </button>
  )

  // The footer line: where the cursor is and what a click does there, or (cursor outside) how to use the tool.
  function footerText() {
    if (livePoint) {
      return `x ${formatCoord(livePoint.x, units)}   y ${formatCoord(livePoint.y, units)}${livePoint.snapped ? `  (${SNAP_LABELS[livePoint.snapped]})` : ''}${drawingWire ? drawingHint() : ''}`
    }
    if (hoverEdge) {
      return `${hoverEdge.source === 'chip' ? 'chip edge' : 'edge'} ${formatLength(Math.hypot(hoverEdge.edge[1][0] - hoverEdge.edge[0][0], hoverEdge.edge[1][1] - hoverEdge.edge[0][1]), units)} long · ${edgeHint(hoverEdge)}`
    }
    if (liveWirePoint) {
      const on = WIRE_SNAP_LABELS[liveWirePoint.snapped] ?? 'wire'
      return `on ${liveWirePoint.wire.name} (${on}): x ${formatCoord(liveWirePoint.x, units)}   y ${formatCoord(liveWirePoint.y, units)}  · click to place a junction`
    }
    if (cursor) {
      return `x ${formatCoord(cursor.x, units)}   y ${formatCoord(cursor.y, units)}${cursorHint()}`
    }
    return toolHint()
  }

  // A junction tool over the drawing, away from a wire: what to do next.
  function cursorHint() {
    if (placingPoint) return '  · move onto a wire'
    if (mode === 'junction' && jjTool === 'circuit') return `  · click in a metal gap to place the junction circuit (${circuitAngle}°)`
    return ''
  }

  // A line / wire tool: what the next click does.
  function drawingHint() {
    if (wireDraft.length) {
      if (mode === 'junction' && jjTool === 'line') return '  · click the other end of the integration line · Esc cancels'
      return mode === 'port' || mode === 'xsec'
        ? `  · click the other end of the ${mode === 'xsec' ? 'cross-section' : 'port'} line · Esc cancels`
        : '  · double-click / Enter finishes · Backspace undoes a point · Esc cancels'
    }
    if (mode === 'xsec') return '  · click the first end of the cross-section line, across the conductors'
    if (mode === 'port') return '  · click the first end of the port line'
    if (mode === 'meshcut') return '  · click to start a cut line across the metal or gap · Esc when done'
    return '  · click to start a wire'
  }

  // An edge tool over an edge: what clicking it does.
  function edgeHint(edge) {
    if (mode === 'open') return 'click to leave it open to ground'
    if (mode === 'bandedge') {
      return edge.source === 'cut' ? 'click to run the band along this cut line (or take it off)' : 'click to leave it out of the band (or put it back)'
    }
    return portTool === 'wave' ? 'click to place a wave port here' : 'click to extend a lumped port from it to ground'
  }

  // The cursor is off the drawing: how the tool in use works.
  function toolHint() {
    if (mode === 'port') {
      if (portTool === 'lumped-line') return 'Click the two ends of a lumped port line (signal to ground)'
      if (portTool === 'wave-line') {
        return 'Click the two ends of the port\'s integration line (x-y plane; wave ports use it along the port edge, lumped ports need it on the port) · Esc cancels'
      }
      if (portTool === 'wave') return 'Click a CPW end (or the chip outline) on the chip region edge for a wave port'
      return 'Click a metal edge (e.g. a launch pad end) to extend a lumped port from it to ground'
    }
    if (mode === 'portobj') return 'Click a wave port, lumped port or junction (Ctrl/Shift adds) · then press Fine mesh'
    if (mode === 'open') return 'Click a metal edge (e.g. a CPW end at the region cut) to leave it open to ground'
    if (mode === 'bandedge') {
      return 'Click an edge to leave it out of the band (red), a cut line to run the band along it (purple); click again to undo · Esc when done'
    }
    if (mode === 'xsec') return 'Click the two ends of the cross-section line, across the conductors · Shift = horizontal/vertical · Esc cancels'
    if (mode === 'meshcut') {
      return 'Draw a line across the metal (or gap) to split its fine mesh - a gap rule ignores the metal the line crosses · snaps like the junction wire tool · Esc when done'
    }
    if (mode === 'junction') {
      if (jjTool === 'wire') return 'Click points to draw a junction wire · Shift = horizontal/vertical'
      if (jjTool === 'circuit') {
        return 'Click in a metal gap to place the junction circuit: the island\'s edge is behind the click, against its direction'
      }
      if (jjTool === 'line') {
        return 'Click the two ends of the junction integration line - its direction sets the current direction · Esc cancels'
      }
      return 'Click on a wire to place a junction'
    }
    if (mode === 'cut') return pickPiece ? 'Click the piece of the chip to keep' : 'Click two points to draw a cut line across the chip · Esc cancels'
    if (mode === 'measure') return 'Click two points to measure · Shift = horizontal/vertical · Esc cancels'
    if (mode === 'metal') return 'Click a metal shape (click again for the one underneath) · Ctrl/Shift+click to add to selection'
    if (mode === 'gap') return 'Click a gap region (click again for the one underneath) · Ctrl/Shift+click to add to selection'
    return 'Drag to pan · scroll to zoom · click to select'
  }

  const vb = view && hasSize ? viewBoxOf(view, size.w, size.h) : null
  const bar = view ? niceScaleBar(view.scale) : null
  const hoveredComp = mode === 'component' && hovered ? componentsByName.get(hovered) : null
  const hoveredShapeObj = isShapeMode(mode) && hoverShape !== null ? shapesById.get(hoverShape) : null
  const showShapeSelection = mode !== 'component'
  const hoveredShapeShown =
    hoveredShapeObj && !(selectedShapes || []).includes(hoveredShapeObj.id) ? hoveredShapeObj : null
  // Gap highlights go under the metal so only the actual gap lights up, not the trace sitting inside a CPW cutout.
  // Metal highlights go on top.
  const selectedGaps = useMemo(() => (showShapeSelection ? selectedShapeList.filter((s) => s.subtract) : NO_LIST), [showShapeSelection, selectedShapeList])
  const selectedMetal = useMemo(() => (showShapeSelection ? selectedShapeList.filter((s) => !s.subtract) : NO_LIST), [showShapeSelection, selectedShapeList])
  const highlightShapes = useMemo(() => highlightShapeIds.map((id) => shapesById.get(id)).filter(Boolean), [highlightShapeIds, shapesById])

  const allRulers = mode === 'cut' ? [] : [...rulers]
  if (mode === 'measure' && rulerStart && livePoint) allRulers.push({ a: rulerStart, b: { x: livePoint.x, y: livePoint.y }, preview: true })

  // A junction circuit's junction by its port-object id '<circuit id>:<junction id>': {name, circuit}.
  function circuitJunction(pid) {
    const cut = pid.lastIndexOf(':')
    const c = jjCircuits.find((x) => x.id === pid.slice(0, cut))
    const j = c?.junctions?.find((x) => x.id === pid.slice(cut + 1))
    return j ? { name: j.name, circuit: c.name } : null
  }

  // The hover card for a port object key 'port:<id>' or 'jj:<id>', or null when nothing matches it.
  function portObjectTooltip(key) {
    const colon = key.indexOf(':')
    const type = key.slice(0, colon)
    const id = key.slice(colon + 1)
    const port = type === 'port' ? ports.find((x) => x.id === id) : null
    const jj = type === 'jj' ? jjPoints.find((x) => x.id === id) : null
    const cj = type === 'jj' && !jj ? circuitJunction(id) : null
    if (port) return { title: port.name, sub: port.kind === 'wave' ? 'wave port' : 'lumped port' }
    if (jj) return { title: jj.name, sub: 'junction' }
    if (cj) return { title: cj.name, sub: `junction of ${cj.circuit}` }
    return null
  }

  // The hover card: the component, port, junction or shape under the pointer, or null.
  function tooltipContent() {
    if (!cursor || dragging) return null
    if (hoveredComp) return { title: hoveredComp.name, sub: hoveredComp.class_name }
    if (mode === 'portobj' && hoverPortObj) return portObjectTooltip(hoverPortObj)
    if (!hoveredShapeObj) return null
    return {
      title: `${hoveredShapeObj.component} · ${hoveredShapeObj.element}`,
      sub: `layer ${hoveredShapeObj.layer} · ${hoveredShapeObj.subtract ? 'cutout' : hoveredShapeObj.kind}`,
    }
  }
  const tooltip = tooltipContent()

  // A double-click finishes the wire being drawn. Otherwise it fits the design, except in the tools where it would
  // land on the point being placed.
  let onDoubleClick = fitAll
  if (drawingWire) onDoubleClick = () => finishWire()
  else if (mode === 'measure' || mode === 'cut' || mode === 'open' || placingPoint) onDoubleClick = undefined

  return (
    <div className={`design-viewer mode-${mode}` + (mode === 'cut' && pickPiece ? ' picking' : '')} ref={containerRef}>
      {vb && (
        <svg
          ref={svgRef}
          className={'design-svg' + (dragging ? ' dragging' : '')}
          viewBox={vb.join(' ')}
          preserveAspectRatio="none"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={onPointerLeave}
          onDoubleClick={onDoubleClick}
          onContextMenu={(e) => {
            // Right-click cancels a half-placed ruler or wire (like Esc).
            if (rulerStart || wireDraft.length) {
              e.preventDefault()
              setRulerStart(null)
              setWireDraft([])
            }
          }}
          role="img"
          aria-label="Design layout"
        >
          {visibility.ground && <GroundLayer planes={groundPlanes} colors={chipColors} />}
          {xrayShapes.length > 0 && <ShapeLayer shapes={xrayShapes} className="layer-xray" colors={chipColors} />}
          <ShapeLayer shapes={layers.cutouts} className={'layer-cutouts' + (visibility.cutouts ? '' : ' hit-only')} />
          {/* Open-end gaps: invisible, but the Gap tool can pick them (their dashed box is drawn below). */}
          {layers.vcut.length > 0 && (
            <ShapeLayer shapes={layers.vcut} className={'layer-vshapes' + (isShapeMode(mode) ? ' active' : '')} />
          )}
          {selectedGaps.length > 0 && <ShapeLayer shapes={selectedGaps} className="overlay-selected" />}
          {hoveredShapeShown?.subtract && <ShapeLayer shapes={[hoveredShapeShown]} className="overlay-hovered" />}
          {visibility.metal && <ShapeLayer shapes={layers.metal} className={chipColors ? 'layer-metal chips' : 'layer-metal'} colors={chipColors} />}
          {/* Junction wires: invisible, but the Metal tool can pick them (they are drawn with the junctions). */}
          {layers.vmetal.length > 0 && (
            <ShapeLayer shapes={layers.vmetal} className={'layer-vshapes' + (isShapeMode(mode) ? ' active' : '')} />
          )}
          {visibility.junctions && (
            <ShapeLayer shapes={layers.junctions} className={'layer-junctions' + (jjPoints.length ? ' superseded' : '')} />
          )}
          {visibility.helpers && <ShapeLayer shapes={layers.helpers} className="layer-helpers" />}
          {visibility.underbumps !== false && underbumpMarks.length > 0 && (
            <g className="layer-underbumps">
              {underbumpMarks.map(({ id, merged, ...r }) => <rect key={id} className={merged ? 'merged' : undefined} {...r} data-underbump={id} />)}
            </g>
          )}
          {visibility.bumps !== false && fixtureMarks.length > 0 && (
            <g className="layer-fixtures">
              {fixtureMarks.map((m) =>
                m.points ? (
                  <polygon key={m.id} className={m.kind} points={m.points} data-fixture={m.id} />
                ) : (
                  <rect key={m.id} className={m.kind} {...m.rect} data-fixture={m.id} />
                ),
              )}
            </g>
          )}
          {visibility.chips && (
            <g className="layer-chips">
              {design.chips.map((c) => (
                <rect key={c.name} {...rectOf(c.bounds)} />
              ))}
            </g>
          )}

          {mode === 'component' &&
            selectedComponents
              .filter((c) => pathsByComponent.has(c))
              .map((c) => <ShapeLayer key={c} shapes={pathsByComponent.get(c)} className="overlay-selected" />)}
          {mode === 'component' && hovered && !selectedComponents.includes(hovered) && pathsByComponent.has(hovered) && (
            <ShapeLayer shapes={pathsByComponent.get(hovered)} className="overlay-hovered" />
          )}
          {selectedMetal.length > 0 && <ShapeLayer shapes={selectedMetal} className="overlay-selected" />}
          {overlay.map((o, i) =>
            o.polygons?.length ? (
              <path key={`ov${i}`} className={`viewer-overlay viewer-overlay-${o.tone || 'main'}`} d={polygonsToPath(o.polygons)} />
            ) : null,
          )}
          {highlightBand?.length > 0 && !highlightBandSteps && (
            <path className="mesh-band-preview" d={polygonsToPath(highlightBand)} />
          )}
          {highlightJoin && (
            <line className="mesh-join-preview" x1={highlightJoin[0][0]} y1={-highlightJoin[0][1]}
              x2={highlightJoin[1][0]} y2={-highlightJoin[1][1]} />
          )}
          {highlightPieces?.map((p) =>
            p.polygons.length ? (
              <path key={p.k} className={`mesh-piece-preview ${p.gap ? `mesh-gap-piece mesh-gap-piece-${p.k % 2}` : `mesh-piece-${p.k % 4}`}${p.active ? ' active' : ''}`}
                d={polygonsToPath(p.polygons)} />
            ) : null,
          )}
          {/* band divisions over the region shading, so a band inside the metal shows on top */}
          {highlightBandSteps?.map((st) =>
            st.polygons.length ? (
              <path key={`band${st.k}`}
                className={`mesh-band-step ${st.gap ? 'mesh-gapband-step mesh-gapband-step' : st.metal ? 'mesh-metal-step mesh-metal-step' : 'mesh-band-step'}-${Math.min(st.k, 3)}${st.active ? ' active' : ''}`}
                d={polygonsToPath(st.polygons)} />
            ) : null,
          )}
          {/* every band at once (Show all bands / inner bands): on top of any region shading */}
          {allBands?.length > 0 && (
            <g className="layer-all-bands">
              {allBands.map((b) =>
                b.polygons.length ? (
                  <path key={b.key}
                    className={`mesh-band-all ${b.gap ? 'mesh-gapband-all mesh-gapband-step' : b.metal ? 'mesh-metal-all mesh-metal-step' : 'mesh-band-step'}-${Math.min(b.k, 3)}`}
                    d={polygonsToPath(b.polygons)} />
                ) : null,
              )}
            </g>
          )}
          {highlightShapeIds.length > 0 && (
            <ShapeLayer
              shapes={highlightShapes}
              className="overlay-mesh"
            />
          )}
          {hoveredShapeShown && !hoveredShapeShown.subtract && (
            <ShapeLayer shapes={[hoveredShapeShown]} className="overlay-hovered" />
          )}

          {regionOverlay?.outer && <rect className="region-outer" {...rectOf(regionOverlay.outer)} />}
          {regionOverlay?.inner && <rect className="region-inner" {...rectOf(regionOverlay.inner)} />}
          {hoveredPiece && <rect className="piece-hover" {...rectOf(hoveredPiece)} />}
          {(cuts.x.length > 0 || cuts.y.length > 0 || (mode === 'cut' && rulerStart)) && (
            <g className="layer-cuts">
              {cuts.x.map((x, i) => (
                <line key={`x${i}`} x1={x} y1={-cutBounds[3]} x2={x} y2={-cutBounds[1]} />
              ))}
              {cuts.y.map((y, i) => (
                <line key={`y${i}`} x1={cutBounds[0]} y1={-y} x2={cutBounds[2]} y2={-y} />
              ))}
              {mode === 'cut' && rulerStart && livePoint && (
                // Preview: the full-chip line the current drag would create.
                Math.abs(livePoint.x - rulerStart.x) >= Math.abs(livePoint.y - rulerStart.y) ? (
                  <line className="preview" x1={cutBounds[0]} y1={-rulerStart.y} x2={cutBounds[2]} y2={-rulerStart.y} />
                ) : (
                  <line className="preview" x1={rulerStart.x} y1={-cutBounds[3]} x2={rulerStart.x} y2={-cutBounds[1]} />
                )
              )}
            </g>
          )}
          {view && (jjWires.length > 0 || wireDraft.length > 0 || jjCircuits.length > 0) && (
            <g className="layer-jj">
              {jjCircuits.map((c) => {
                const built = design.jj_preview?.circuits?.[c.id]
                if (!built) return null
                const hl = jjHighlight === c.id
                const r = JJ_MARKER_PX / view.scale
                return (
                  <g key={c.id} className={'jj-circuit' + (c.simulate ? '' : ' off')} data-circuit={c.id}>
                    <g className={'jj-wire' + (hl ? ' highlight' : '')}>
                      {built.metal?.length > 0 && <path className="jj-wire-metal" d={polygonsToPath(built.metal)} />}
                    </g>
                    {built.sheets.map((s) => {
                      const [[x0, y0], [x1, y1]] = s.line
                      const cx = (x0 + x1) / 2
                      const cy = (y0 + y1) / 2
                      const key = `jj:${s.point_id}`
                      return (
                        <g key={s.point_id} {...(c.simulate ? { 'data-portobj': key } : {})}
                          className={'jj-point jj-sheet' + (hl || jjHighlight === s.point_id ? ' highlight' : '')
                            + (selectedPortObjects.includes(key) ? ' selected' : '')
                            + (hoverPortObj === key ? ' hover' : '')}>
                          <path className="jj-gap" d={polygonsToPath(s.gap)} />
                          <PortArrow line={s.line} scale={view.scale} auto />
                          <circle cx={cx} cy={-cy} r={r} />
                          <circle className="portobj-hit" cx={cx} cy={-cy} r={r * 2.2} />
                        </g>
                      )
                    })}
                  </g>
                )
              })}
              {jjWires.map((w) => {
                const pts = svgPoints(w.points)
                const hl = jjHighlight === w.id
                // As built (a SQUID's loop included), when the backend sent it.
                const metal = design.jj_preview?.wires?.[w.id]
                return (
                  <g key={w.id} className={'jj-wire' + (hl ? ' highlight' : '')}>
                    {metal ? (
                      <path className="jj-wire-metal" d={polygonsToPath(metal)} />
                    ) : (
                      <polyline className="jj-wire-body" points={pts} strokeWidth={w.width_um / umPerUnit} />
                    )}
                    <polyline className="jj-wire-line" points={pts} />
                  </g>
                )
              })}
              {jjPoints.map((p) => {
                const w = jjWires.find((x) => x.id === p.wire)
                const built = design.jj_preview?.points?.[p.id]
                const gap = !built && w && junctionGapPolygon(p, w, umPerUnit)
                const r = JJ_MARKER_PX / view.scale
                return (
                  <g key={p.id} data-portobj={`jj:${p.id}`}
                    className={'jj-point' + (jjHighlight === p.id ? ' highlight' : '')
                      + (selectedPortObjects.includes(`jj:${p.id}`) ? ' selected' : '')
                      + (hoverPortObj === `jj:${p.id}` ? ' hover' : '')}>
                    {built?.map((j) => (
                      <g key={j.name}>
                        <path className="jj-gap" d={polygonsToPath(j.gap)} />
                        {/* Integration line: default (pad -> ground) faint, drawn solid. */}
                        <PortArrow line={j.line} scale={view.scale} auto={!j.drawn} />
                      </g>
                    ))}
                    {gap && <polygon className="jj-gap" points={svgPoints(gap)} />}
                    <circle cx={p.pos[0]} cy={-p.pos[1]} r={r} />
                    {/* A larger invisible target, so a small junction is easy to pick in Port mode. */}
                    <circle className="portobj-hit" cx={p.pos[0]} cy={-p.pos[1]} r={r * 2.2} />
                  </g>
                )
              })}
              {wireDraft.length > 0 && (
                <polyline
                  className="jj-draft"
                  points={svgPoints([...wireDraft, ...(livePoint ? [[livePoint.x, livePoint.y]] : [])])}
                />
              )}
            </g>
          )}
          {view && meshCuts.length > 0 && (
            <g className="layer-mesh-cuts">
              {meshCuts.map((c, i) => (
                <polyline key={i} className={'mesh-cut-line' + (meshCutHighlight === i ? ' highlight' : '')}
                  points={svgPoints(c)} />
              ))}
            </g>
          )}
          {ports.length > 0 && (
            <g className="layer-ports">
              {ports.map((pt) => {
                const hl = portHighlight === pt.id
                // A wave port stands on the chip edge. It is drawn as a thin dotted line along its footprint's first
                // side, for display only.
                const [[wx0, wy0], [wx1, wy1]] = pt.polygon[0]
                return (
                  <g key={pt.id} data-portobj={`port:${pt.id}`}
                    className={`port port-${pt.kind}` + (pt.error ? ' port-error' : '') +
                      (hl ? ' highlight' : '') + (selectedPortObjects.includes(`port:${pt.id}`) ? ' selected' : '') +
                      (hoverPortObj === `port:${pt.id}` ? ' hover' : '')}>
                    {pt.kind === 'wave' ? (
                      <>
                        <line className="port-wave-line" x1={wx0} y1={-wy0} x2={wx1} y2={-wy1} />
                        {/* A wide invisible line to pick it in Port mode. */}
                        <line className="portobj-hit" x1={wx0} y1={-wy0} x2={wx1} y2={-wy1} />
                        {/* Its local mesh window (around the CPW), when its fine-mesh rule has one. */}
                        {portMeshWindows[pt.id] && (
                          <line className="port-mesh-band" x1={portMeshWindows[pt.id][0][0]} y1={-portMeshWindows[pt.id][0][1]}
                            x2={portMeshWindows[pt.id][1][0]} y2={-portMeshWindows[pt.id][1][1]} />
                        )}
                      </>
                    ) : (
                      <polygon points={svgPoints(pt.polygon[0])} />
                    )}
                    {pt.line && view && (waveLines || pt.kind !== 'wave') && (
                      // A wave port's default line (not drawn by the user): fainter, dashed.
                      <PortArrow line={pt.line} scale={view.scale} auto={!pt.line_user} />
                    )}
                  </g>
                )
              })}
            </g>
          )}
          {openEnds.length > 0 && (
            <g className="layer-open-ends">
              {openEnds.map((o) => (
                <polygon
                  key={o.id}
                  className={'open-end' + (openHighlight === o.id ? ' highlight' : '')}
                  points={svgPoints(o.polygon[0])}
                />
              ))}
            </g>
          )}
          {(bandEdges?.length > 0 || bandIncluded?.length > 0) && (
            <g className="layer-band-edges">
              {(bandEdges ?? []).map(([[x0, y0], [x1, y1]], i) => (
                <line key={`x${i}`} className="band-edge-excluded" x1={x0} y1={-y0} x2={x1} y2={-y1} />
              ))}
              {(bandIncluded ?? []).map(([[x0, y0], [x1, y1]], i) => (
                <line key={`i${i}`} className="band-edge-included" x1={x0} y1={-y0} x2={x1} y2={-y1} />
              ))}
            </g>
          )}
          {hoverEdge && (
            <line
              className={mode === 'port' ? 'open-edge-hover port-edge-hover' : 'open-edge-hover'}
              x1={hoverEdge.edge[0][0]}
              y1={-hoverEdge.edge[0][1]}
              x2={hoverEdge.edge[1][0]}
              y2={-hoverEdge.edge[1][1]}
            />
          )}
          {crossSection && view && <CrossSectionLine line={crossSection} scale={view.scale} />}
          {liveWirePoint && view && (
            <MeasureMarker x={liveWirePoint.x} y={liveWirePoint.y} kind={liveWirePoint.snapped} scale={view.scale} />
          )}
          {view && allRulers.length > 0 && (
            <g className="layer-rulers">
              {allRulers.map((r, i) => (
                <RulerGraphic key={i} a={r.a} b={r.b} scale={view.scale} preview={r.preview} />
              ))}
            </g>
          )}
          {livePoint && view && (
            <MeasureMarker x={livePoint.x} y={livePoint.y} kind={livePoint.snapped} scale={view.scale} />
          )}
        </svg>
      )}

      {view &&
        allRulers.map((r, i) => {
          const m = measure(r.a, r.b)
          const s = worldToScreen(view, size.w, size.h, (r.a.x + r.b.x) / 2, (r.a.y + r.b.y) / 2)
          return (
            <div key={i} className={'ruler-label' + (r.preview ? ' preview' : '')} style={{ left: s.px, top: s.py }}>
              <strong>{formatLength(m.d, units)}</strong>
              {m.dx !== 0 && m.dy !== 0 && (
                <span>
                  dx {formatLength(m.dx, units)} · dy {formatLength(m.dy, units)}
                </span>
              )}
            </div>
          )
        })}

      <div className="viewer-modes" role="toolbar" aria-label="Viewer tools">
        <SelectTool
          mode={mode}
          lastSelect={lastSelect}
          open={menuOpen}
          setOpen={setMenuOpen}
          menuRef={menuRef}
          onModeChange={onModeChange}
          kinds={selectKinds}
        />
        {(!tools || onFineMesh) && <button
          type="button"
          className="fine-mesh-btn"
          onClick={() => onFineMesh?.()}
          disabled={!fineMeshEnabled || fineMeshBusy}
          title={fineMeshHint || 'Fine mesh'}
          aria-label="Fine-mesh selection"
          aria-busy={fineMeshBusy || undefined}
        >
          {fineMeshBusy ? <Loader2 size={18} strokeWidth={1.75} className="spin" /> : <FineMeshIcon size={18} strokeWidth={1.75} />}
        </button>}
        {modeTools.map((t) => (
          <button
            key={t.key}
            type="button"
            className={mode === t.key ? 'active' : ''}
            onClick={() => onModeChange(t.key)}
            title={t.title}
            aria-label={t.label}
            aria-pressed={mode === t.key}
          >
            <t.icon size={18} strokeWidth={1.75} />
          </button>
        ))}
        {mode === 'port' && (
          <>
            <span className="viewer-modes-sep" />
            {PORT_TOOLS.map((t) => (
              <button
                key={t.key}
                type="button"
                className={portTool === t.key ? 'active' : ''}
                onClick={() => {
                  setWireDraft([])
                  onPortToolChange?.(t.key)
                }}
                title={t.title}
                aria-label={t.aria}
                aria-pressed={portTool === t.key}
              >
                <t.icon size={18} strokeWidth={1.75} />
              </button>
            ))}
            {portTool === 'lumped-line' && snapButton('Snap port line ends to vertices and edges')}
          </>
        )}
        {mode === 'junction' && (
          <>
            <span className="viewer-modes-sep" />
            {JJ_TOOLS.map((t) => (
              <button
                key={t.key}
                type="button"
                className={jjTool === t.key ? 'active' : ''}
                onClick={() => onJjToolChange?.(t.key)}
                title={t.title}
                aria-label={t.aria}
                aria-pressed={jjTool === t.key}
              >
                <t.icon size={18} strokeWidth={1.75} />
              </button>
            ))}
            {jjTool === 'circuit' ? (
              <select className="viewer-select" value={circuitTemplate} aria-label="Circuit template"
                title="The junction circuit to place" onChange={(e) => onCircuitTemplateChange?.(e.target.value)}>
                {CIRCUIT_TEMPLATE_OPTIONS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            ) : snapButton('Snap wire points to vertices and edges')}
          </>
        )}
        {mode === 'meshcut' && (
          <>
            <span className="viewer-modes-sep" />
            {snapButton('Snap cut points to vertices and edges')}
          </>
        )}
        {mode === 'measure' && (
          <>
            <span className="viewer-modes-sep" />
            {snapButton('Snap to vertices and edges')}
            <button
              type="button"
              onClick={() => {
                setRulers([])
                setRulerStart(null)
              }}
              disabled={rulers.length === 0 && !rulerStart}
              title="Clear rulers"
              aria-label="Clear rulers"
            >
              <Trash2 size={18} strokeWidth={1.75} />
            </button>
          </>
        )}
        <span className="viewer-modes-sep" />
        <button
          type="button"
          ref={helpBtnRef}
          className={helpOpen ? 'active' : ''}
          onClick={() => setHelpOpen((o) => !o)}
          title="Tool help"
          aria-label="Tool help"
          aria-haspopup="dialog"
          aria-expanded={helpOpen}
        >
          <CircleHelp size={18} strokeWidth={1.75} />
        </button>
      </div>
      {helpOpen && <ToolHelp onClose={() => setHelpOpen(false)} anchorRef={helpBtnRef} />}

      <div className="viewer-controls">
        <button type="button" onClick={() => zoomButton(BUTTON_ZOOM_FACTOR)} title="Zoom in" aria-label="Zoom in">
          <ZoomIn size={18} strokeWidth={1.75} />
        </button>
        <button type="button" onClick={() => zoomButton(1 / BUTTON_ZOOM_FACTOR)} title="Zoom out" aria-label="Zoom out">
          <ZoomOut size={18} strokeWidth={1.75} />
        </button>
        <button type="button" onClick={fitAll} title="Fit design (double-click)" aria-label="Fit design">
          <Maximize size={18} strokeWidth={1.75} />
        </button>
        {extraControls}
      </div>

      {tooltip && (
        <div
          className="viewer-tooltip"
          style={{ left: Math.min(cursor.px + 14, size.w - 240), top: Math.max(cursor.py - 40, 4) }}
        >
          <strong>{tooltip.title}</strong>
          <span>{tooltip.sub}</span>
        </div>
      )}

      <div className="viewer-footer">
        {bar && (
          <div className="scale-bar" aria-label="Scale bar">
            <div className="scale-bar-line" style={{ width: bar.px }} />
            <span>{formatLength(bar.length, units)}</span>
          </div>
        )}
        <div className="viewer-coords">
          {footerText()}
        </div>
      </div>
    </div>
  )
}
