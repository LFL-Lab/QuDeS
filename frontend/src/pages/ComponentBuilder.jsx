import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  ArrowLeft,
  Circle as CircleIcon,
  CornerDownRight,
  FilePlus2,
  FolderOpen,
  Library,
  Link2,
  MapPin,
  MousePointer2,
  MoveDiagonal,
  Pentagon,
  Redo2,
  Ruler,
  RulerDimensionLine,
  Save,
  Spline,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import { api } from '../api/client.js'
import { askText } from '../ui/askText.js'
import { stripStatusLoose } from '../api/errors.js'
import BuilderCanvas from '../builder/BuilderCanvas.jsx'
import { ConstraintsPanel, CodePanel, ErrorList, MeasuredSizes, ParamsPanel, PinsPanel, ShapePanel, TaperPanel } from '../builder/BuilderPanels.jsx'
import { DraftField, LayerOptions } from '../builder/fields.jsx'
import { useHistory } from '../builder/history.js'
import { evaluateDetailed, faceOf, isFlipChip, TARGET_CODE, TARGETS, withDefaults } from '../sketch/model.js'
import { paramCue } from '../sketch/cue.js'
import { addLength, selectionOf } from '../sketch/bind.js'
import FromLibraryDialog from '../builder/FromLibraryDialog.jsx'
import { restacked } from '../builder/viewOrder.js'
import * as ops from '../sketch/ops.js'
import '../components/SimSettings.css'
import './Design.css'
import './Layout.css'
import './ComponentBuilder.css'
import { onStored, wsStorage } from '../workspace/workspace.js'

const DRAFT_KEY = 'qudes.builder.draft.v1'
const LABELS_KEY = 'qudes.builder.labels'
const OFF_SIDES_KEY = 'qudes.builder.showOffSides'
const FACE_KEY = 'qudes.builder.chipsShown'
// Prefix of the per-component draw-order key (`<ORDER_KEY>.<component name>`) used by Bring to front / Send to back.
const ORDER_KEY = 'qudes.builder.order'
// Shapes copied with Ctrl+C, stored with the definition they belong to.
const CLIPBOARD_KEY = 'qudes.builder.clipboard'
// The L key cycles the constraint labels: all, then only the selected shapes', then none.
const NEXT_LABELS = { all: 'selected', selected: 'none', none: 'all' }
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/
const NONE = { shapes: new Set(), points: new Set(), edge: null, pin: null }

const TOOLS = [
  { id: 'select', label: 'Select', icon: MousePointer2, help: 'Select and drag corners, sides, shapes and pins. Double-click a side to add a corner.' },
  { id: 'rect', label: 'Rectangle', icon: Square, help: 'Drag from one corner to the opposite one.' },
  { id: 'polygon', label: 'Polygon', icon: Pentagon, help: 'Click the corners; click the first one, press Enter or double-click to finish.' },
  { id: 'circle', label: 'Circle', icon: CircleIcon, help: 'Drag from the center outwards.' },
  { id: 'path', label: 'Path', icon: Spline, help: 'A line with a width (a transmission line): click the points, Enter or double-click to finish.' },
  { id: 'bridge', label: 'Tangent', icon: Link2, help: 'Click one circle, then another to join them with tangent curves. Make them straight, circular arcs or splines in the shape panel.' },
  { id: 'pin', label: 'Pin', icon: MapPin, help: 'Click an edge to put a pin on it facing outwards, or click anywhere.' },
  { id: 'smart', label: 'Smart dim', icon: RulerDimensionLine, help: 'Pick a corner, a side or the origin, then a second one: what lies between them is measured on the canvas (point at a part to preview it) - a length, a distance and its dx / dy, a corner to a side, two sides apart or the angle between them, a position from the origin. Click the value to type a new one: Constrain holds it there, Move once moves the geometry without a constraint. Esc cancels.' },
  { id: 'dimension', label: 'Dimension', icon: Ruler, help: 'Click two corners, then choose which distance to fix.' },
  { id: 'measure', label: 'Measure', icon: MoveDiagonal, help: 'Click two points to read the distance, its x and y parts and the angle (corners, sides and pins snap; Shift locks horizontal / vertical). Between corners or sides, the distance can then be made a parameter - the gap from a side to the etch around it, say.' },
  { id: 'fillet', label: 'Fillet', icon: CornerDownRight, help: 'Click a corner to round it, then drag its grip or type a radius.' },
  { id: 'delete', label: 'Delete', icon: Trash2, help: 'Click a corner, shape or pin to delete it.' },
]

const SIDE_TABS = [['shape', 'Shape'], ['params', 'Parameters'], ['constraints', 'Constraints'], ['pins', 'Pins'], ['code', 'Code']]
// Offset (µm) of a duplicate or paste when the grid is off; with the grid on it is two grid steps.
const COPY_STEP_UM = 10
// A corner clicked with the Fillet tool starts with a radius of a quarter of its shorter side, at most this (µm).
const MAX_START_FILLET_UM = 10
const START_FILLET_FRACTION_OF_SIDE = 4

const blankComponent = () => withDefaults({ name: 'MyComponent' })
// what a chip stack's part drawn from the Design tab's Chip stack panel (Define shape) needs, said when it is started: its shapes
// are found by name (backend/services/layout/fixture_parts.py)
const PART_HINT = {
  IndiumBump: 'Every indium bump of a chip stack takes this shape once it is saved. Draw the bump as a circle (a round bump) or a polygon (a square one) named bump, and the underbump square under it named ubm (ubm_top: the same on the chip above). Give each the GDS layer it is written on.',
  HardStop: 'Every hardstop of a chip stack takes this shape once it is saved. Draw the post named post (a circle or a square) and the opening in the metal around it named clearance. Any other shape with a GDS layer of its own is drawn around every hardstop too.',
}

/** "s" for a count other than one. */
function plural(count) {
  return count > 1 ? 's' : ''
}

/** True for a keyboard event target that takes typed text, where the builder's shortcuts must not fire. */
function isTypingTarget(element) {
  if (!(element instanceof HTMLElement)) return false
  return element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT'
}

/**
 * Reads the builder draft from workspace storage, or starts a blank component.
 *
 * The draft also stores the component as last saved or opened, so that coming back to the page still knows what is
 * unsaved.
 */
function loadDraft() {
  try {
    const raw = wsStorage.getItem(DRAFT_KEY)
    const saved = raw ? JSON.parse(raw) : null
    if (saved?.definition) {
      const definition = withDefaults(saved.definition)
      return { definition, openedName: saved.openedName ?? null, origin: saved.origin ?? null,
        savedDefinition: saved.saved ? withDefaults(saved.saved) : definition }
    }
  } catch {
    // unreadable: start empty
  }
  const definition = blankComponent()
  return { definition, openedName: null, origin: null, savedDefinition: definition }
}

/**
 * A choice remembered in this browser's localStorage.
 *
 * @param {string} key localStorage key.
 * @param {(raw: string|null) => *} parse Turns the stored text (null when there is none) into the value.
 * @param {*} fallback Value used when storage cannot be read.
 * @returns {[*, (value: *) => void]} The value and a setter that also stores it as text.
 */
function useRemembered(key, parse, fallback) {
  const [value, setValue] = useState(() => {
    try {
      return parse(localStorage.getItem(key))
    } catch {
      return fallback
    }
  })
  const remember = (next) => {
    setValue(next)
    try {
      localStorage.setItem(key, String(next))
    } catch {
      // Storage unavailable: the choice lasts for this page only.
    }
  }
  return [value, remember]
}

const targetLabel = (id) => TARGETS.find((t) => t.id === (id ?? 'metal'))?.label ?? 'Qiskit Metal'
const clean = (message) => stripStatusLoose(String(message))

/**
 * Component builder: draw a component and save it as code for the Design tab's library.
 *
 * Rectangles, polygons, circles and paths go on the metal and gap layers of the chip the component is placed on, and
 * of the facing chip for a flip-chip part. Named parameters, constraints, fillets and pins make it a parametric cell.
 * Save writes it as a Qiskit Metal class (or a gdsfactory / gdswell cell), the code you would otherwise write by hand,
 * and it appears in the Design tab's library under Custom. See sketch/ for the model and drag semantics, and builder/
 * for the canvas and panels.
 *
 * @returns {JSX.Element}
 */
export default function ComponentBuilder() {
  const navigate = useNavigate()
  const [initial] = useState(loadDraft)
  const hist = useHistory(initial.definition)
  const defn = hist.present
  const { result, corners } = useMemo(() => evaluateDetailed(defn), [defn])
  const ev = useMemo(() => ({ ...result, corner: corners }), [result, corners])

  const [tool, setTool] = useState('select')
  const [layer, setLayer] = useState('metal')
  const [gridOn, setGridOn] = useState(true)
  const [gridSize, setGridSize] = useState(5)
  const [snapVertices, setSnapVertices] = useState(true)
  // Which constraint labels (H, V, dimensions) the canvas shows.
  const [labels, setLabels] = useRemembered(LABELS_KEY, (raw) => (['all', 'selected', 'none'].includes(raw) ? raw : 'all'), 'all')
  // Whether the canvas draws, faded, an attachment's sides that are off by default.
  const [showOffSides, setShowOffSides] = useRemembered(OFF_SIDES_KEY, (raw) => raw !== 'false', true)
  // A flip-chip component (an alignment mark, say) spans both chips of the stack and has the facing chip's layers too.
  // Which chip a one-chip component sits on is decided where it is placed, in the Design tab.
  const flipChip = isFlipChip(defn)
  // For a component spanning both chips: which chip's shapes the canvas shows and picks.
  const [face, setFace] = useRemembered(FACE_KEY, (raw) => (['both', 'own', 'facing'].includes(raw) ? raw : 'both'), 'both')
  // Layer for new shapes. A facing-chip layer applies only while the component spans both chips.
  const drawLayer = flipChip || faceOf(layer) === 'own' ? layer : 'metal'
  // Picking a layer on the chip that is hidden shows both chips again.
  const chooseLayer = (id) => {
    setLayer(id)
    if (face !== 'both' && faceOf(id) !== face) setFace('both')
  }
  const setFlipChip = (on) => {
    if (on) return commit({ ...defn, flip_chip: true })
    const facing = defn.shapes.filter((s) => faceOf(s.layer) === 'facing')
    if (facing.length) {
      const many = facing.length > 1
      const names = facing.map((s) => s.name).join(', ')
      const verb = many ? 'are' : 'is'
      const pronoun = many ? 'them' : 'it'
      return setNotice(`${names} ${verb} on the facing chip: move ${pronoun} to the placed chip's layers, or delete ${pronoun}, to make the component sit on one chip`)
    }
    const { flip_chip: _gone, ...rest } = defn
    return commit(rest)
  }
  const [selection, setSelection] = useState(NONE)
  // What Ctrl+C copied: { source, ids, pasted }.
  const clipboard = useRef(null)
  const [tab, setTab] = useState('shape')
  const [notice, setNotice] = useState(null)
  const [pendingPoint, setPendingPoint] = useState(null)
  const [dimPair, setDimPair] = useState(null)
  // The Measure tool's measurements, oldest first: [{ fa, fb }].
  const [measured, setMeasured] = useState(null)
  // The parameter pointed at, or clicked to keep it shown, in the Parameters tab; the canvas cues what it stands for.
  const [hoverParam, setHoverParam] = useState(null)
  const [pickedParam, setPickedParam] = useState(null)
  const cueParam = hoverParam ?? pickedParam
  const cue = useMemo(() => {
    if (tab !== 'params' || !cueParam || !defn.params.some((p) => p.name === cueParam)) return null
    return paramCue(defn, ev, cueParam)
  }, [tab, cueParam, defn, ev])
  const [openedName, setOpenedName] = useState(initial.openedName)
  const [savedDefn, setSavedDefn] = useState(initial.savedDefinition ?? initial.definition)
  // Code being edited in the Code tab. It survives visits to other tabs and a save under any name, and is dropped only
  // when another component replaces the one being drawn (open, new, from the library, or another browser tab's).
  const [codeEditing, setCodeEditing] = useState(null)
  const [saved, setSaved] = useState(null)
  const [saving, setSaving] = useState(false)
  const [library, setLibrary] = useState(null)
  const [fromLibrary, setFromLibrary] = useState(false)
  const [fitKey, setFitKey] = useState(0)
  // The library component the draft was started from, and what came of its parameters: { tool, component, notes }.
  const [origin, setOrigin] = useState(initial.origin)

  // Unsaved unless it is the same object as the saved one or, after both were read back from storage, the same content.
  const dirty = useMemo(
    () => hist.committed !== savedDefn && JSON.stringify(hist.committed) !== JSON.stringify(savedDefn),
    [hist.committed, savedDefn],
  )
  const nameOk = NAME_RE.test(defn.name)

  // The draft survives leaving the page and a refresh.
  useEffect(() => {
    try {
      wsStorage.setItem(DRAFT_KEY, JSON.stringify({ definition: hist.committed, openedName, origin, saved: savedDefn }))
    } catch {
      // Storage unavailable: the draft is only a convenience.
    }
  }, [hist.committed, openedName, origin, savedDefn])
  // ?open=<name> opens a saved component, as the Design tab's "Edit IndiumBump / HardStop shape" does. ?new=<name>
  // starts a new, empty component of that name to draw, as its "Define ... shape" does. An unsaved draft asks first.
  const [searchParams, setSearchParams] = useSearchParams()
  const openParam = searchParams.get('open')
  const newParam = searchParams.get('new')
  useEffect(() => {
    if (!openParam) return
    setSearchParams({}, { replace: true })
    if (openParam === openedName && !dirty) return
    if (dirty && !window.confirm(`Open ${openParam}? Changes since the last save are lost.`)) return
    open(openParam)
  }, [openParam]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!newParam || !NAME_RE.test(newParam)) return
    setSearchParams({}, { replace: true })
    if (dirty && !window.confirm(`Start a new ${newParam}? Changes since the last save are lost.`)) return
    // A stack's bump or hardstop spans both chips, with its UBM on the chip above, say, so the facing chip's layers
    // are offered.
    const blank = withDefaults({ name: newParam, ...(PART_HINT[newParam] ? { flip_chip: true } : {}) })
    hist.reset(blank)
    setCodeEditing(null)
    setSavedDefn(withDefaults({ name: '' }))
    setOpenedName(null)
    setOrigin(null)
    setSaved(null)
    setSelection(NONE)
    setFitKey((k) => k + 1)
    setNotice(PART_HINT[newParam] ?? null)
  }, [newParam]) // eslint-disable-line react-hooks/exhaustive-deps
  // When a connected browser tab changes the draft, show its version.
  const committedNow = useRef(hist.committed)
  useEffect(() => {
    committedNow.current = hist.committed
  })
  const resetHist = hist.reset
  useEffect(
    () =>
      onStored(DRAFT_KEY, () => {
        const next = loadDraft()
        if (JSON.stringify(next.definition) === JSON.stringify(committedNow.current)) return
        resetHist(next.definition)
        setCodeEditing(null)
        setOpenedName(next.openedName)
        setSavedDefn(next.savedDefinition)
        setOrigin(next.origin)
      }),
    [resetHist],
  )

  const notify = useCallback((message) => setNotice(message), [])
  const chooseTool = useCallback((id) => {
    setTool(id)
    setPendingPoint(null)
    setDimPair(null)
    setMeasured(null)
    setNotice(null)
  }, [])

  // --- editing ------------------------------------------------------------------------------------------------------
  const draft = hist.setDraft
  const commit = hist.commit

  function onPickPoint(pid) {
    if (!pendingPoint) return setPendingPoint(pid)
    if (pendingPoint === pid) return setPendingPoint(null)
    setDimPair({ a: pendingPoint, b: pid })
    return setPendingPoint(null)
  }

  function makeDimension(kind) {
    const { a, b } = dimPair
    let outcome
    if (kind === 'length') outcome = addLength(defn, ev, a, b)
    else outcome = ops.addConstraint(defn, ev, { type: 'distance', a, b, axis: kind })
    setDimPair(null)
    if (outcome.error) return setNotice(outcome.error)
    commit(outcome.defn)
    setTab('constraints')
    return setTool('select')
  }

  // A clicked corner gets a starting fillet sized to its shorter neighboring side, then is selected for editing.
  function onCornerClick(pid) {
    const found = ops.findPoint(defn, pid)
    if (!found) return
    const points = found.shape.points.map((p) => ev.points[p.id])
    const i = found.index
    const next = points[(i + 1) % points.length]
    const previous = points[(i - 1 + points.length) % points.length]
    const shorterSide = Math.min(
      Math.hypot(points[i][0] - next[0], points[i][1] - next[1]),
      Math.hypot(points[i][0] - previous[0], points[i][1] - previous[1]),
    )
    const radius = ops.round(Math.min(MAX_START_FILLET_UM, shorterSide / START_FILLET_FRACTION_OF_SIDE))
    commit(ops.setCorner(defn, pid, 'fillet', radius))
    setSelection(selectionOf([found.shape.id], [pid]))
    setTab('shape')
    setTool('select')
  }

  function deleteHit(hit) {
    if (!hit) return
    if (hit.type === 'vertex' && hit.pid) {
      const outcome = ops.deletePoint(defn, ev, hit.pid)
      if (outcome.error) setNotice(outcome.error)
      else commit(outcome.defn)
    } else if (hit.type === 'pin') {
      commit(ops.deletePin(defn, hit.name))
    } else if (hit.type === 'shape' || hit.type === 'vertex') {
      commit(ops.deleteShape(defn, ev, hit.sid))
    } else if (hit.type === 'edge') {
      setNotice('Delete a corner or the whole shape')
    }
  }

  // Two circles selected: join them with a tangent connection (straight to start with) and select it to edit its style.
  function connectSelection() {
    const candidate = ops.connectable(defn, selection.shapes)
    if (!candidate.ok) return setNotice(candidate.reason ?? 'Select two circles to connect')
    const outcome = ops.addBridge(defn, candidate.a, candidate.b, ev, layer)
    if (outcome.error) return setNotice(outcome.error)
    commit(outcome.defn)
    setSelection(selectionOf([outcome.shapeId]))
    setTab('shape')
    return undefined
  }

  // --- duplicate / copy / paste ---------------------------------------------------------------------------------------
  // The selected shapes, plus the shapes of corners selected on their own.
  const selectedShapeIds = () => {
    const cornerShapes = [...selection.points].map((pid) => ops.findPoint(defn, pid)?.shape.id).filter(Boolean)
    return [...new Set([...selection.shapes, ...cornerShapes])]
  }
  // How far right and down a copy lands from its original (µm).
  const copyStep = () => (gridOn && gridSize > 0 ? 2 * gridSize : COPY_STEP_UM)

  function placeCopies(outcome, what) {
    if (outcome.error) return setNotice(outcome.error)
    commit(outcome.defn)
    setSelection(selectionOf(outcome.shapeIds))
    setTab('shape')
    const count = outcome.shapeIds.length
    const extra = outcome.all.length - count
    const parts = outcome.all.length > count ? ` (with ${extra} they are made of)` : ''
    return setNotice(`${what} ${count} shape${plural(count)}${parts}`)
  }

  function duplicateSelection() {
    const ids = selectedShapeIds()
    if (!ids.length) return setNotice('Select the shapes to duplicate')
    return placeCopies(ops.duplicateShapes(defn, ev, ids, copyStep(), -copyStep()), 'Duplicated')
  }

  // A copy keeps the definition its shapes came from, so they can be pasted after the originals changed, or into
  // another component.
  function copySelection() {
    const ids = selectedShapeIds()
    if (!ids.length) return setNotice('Select the shapes to copy')
    const clip = { source: hist.committed, ids, pasted: 0 }
    clipboard.current = clip
    try {
      localStorage.setItem(CLIPBOARD_KEY, JSON.stringify({ source: clip.source, ids }))
    } catch {
      // Storage unavailable: the copy is kept in this page only.
    }
    const pronoun = ids.length > 1 ? 'them' : 'it'
    return setNotice(`Copied ${ids.length} shape${plural(ids.length)}: Ctrl+V pastes ${pronoun}`)
  }

  function paste() {
    let clip = clipboard.current
    if (!clip) {
      try {
        const stored = JSON.parse(localStorage.getItem(CLIPBOARD_KEY) || 'null')
        if (stored?.source && stored.ids?.length) {
          clip = { source: withDefaults(stored.source), ids: stored.ids, pasted: 0 }
          clipboard.current = clip
        }
      } catch {
        clip = null
      }
    }
    if (!clip) return setNotice('Nothing copied: select shapes and press Ctrl+C')
    // Each paste lands one step further on than the last.
    clip.pasted += 1
    const step = copyStep() * clip.pasted
    const sourceEvaluation = evaluateDetailed(clip.source).result
    return placeCopies(ops.copyShapes(defn, clip.source, sourceEvaluation, clip.ids, step, -step), 'Pasted')
  }

  // --- draw order (the view only) ---------------------------------------------------------------------------------------
  // Bring to front / Send to back decide which overlapping shape is drawn on top. The order is kept in this browser for
  // each component, never in the definition, because nothing it generates depends on it.
  const orderKey = `${ORDER_KEY}.${defn.name}`
  const [orders, setOrders] = useState({})
  const order = useMemo(() => {
    if (orderKey in orders) return orders[orderKey]
    try {
      return JSON.parse(localStorage.getItem(orderKey) || 'null')
    } catch {
      return null
    }
  }, [orders, orderKey])
  function restack(front) {
    const ids = selectedShapeIds()
    if (!ids.length) return setNotice(`Select the shapes to ${front ? 'bring to the front' : 'send to the back'}`)
    const next = restacked(ev.shapes, order, ids, front)
    setOrders((previous) => ({ ...previous, [orderKey]: next }))
    try {
      localStorage.setItem(orderKey, JSON.stringify(next))
    } catch {
      // Storage unavailable: the order lasts for this page only.
    }
    return setNotice(null)
  }

  // Deletes the selected corners, else the selected shapes, else the selected pin, re-evaluating after each step
  // because later deletions need the geometry left by earlier ones.
  function deleteSelection() {
    let definition = defn
    let evaluation = ev
    if (selection.points.size) {
      for (const pid of selection.points) {
        const outcome = ops.deletePoint(definition, evaluation, pid)
        if (outcome.error) {
          setNotice(outcome.error)
          break
        }
        definition = outcome.defn
        evaluation = evaluateDetailed(definition).result
      }
    } else if (selection.shapes.size) {
      for (const sid of selection.shapes) {
        definition = ops.deleteShape(definition, evaluation, sid)
        evaluation = evaluateDetailed(definition).result
      }
    } else if (selection.pin) {
      definition = ops.deletePin(definition, selection.pin)
    } else {
      return
    }
    commit(definition)
    setSelection(NONE)
  }

  // Keyboard shortcuts, except while typing in a field.
  useEffect(() => {
    const onKey = (e) => {
      if (isTypingTarget(e.target)) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) hist.redo()
        else hist.undo()
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        hist.redo()
      } else if (mod && (e.key === ']' || e.key === '[')) {
        e.preventDefault()
        restack(e.key === ']')
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault()
        duplicateSelection()
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'c') {
        // With text selected on the page, let the browser copy the text.
        if (window.getSelection?.()?.toString()) return
        e.preventDefault()
        copySelection()
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'v') {
        e.preventDefault()
        paste()
      } else if (e.key === 'Delete' || (e.key === 'Backspace' && !hist.dragging)) {
        if (selection.points.size || selection.shapes.size || selection.pin) {
          e.preventDefault()
          deleteSelection()
        }
      } else if (!mod && !e.altKey && e.key.toLowerCase() === 'l') {
        setLabels(NEXT_LABELS[labels])
      } else if (e.key === 'Escape' && !e.defaultPrevented) {
        // The Smart dim tool handles Esc first to cancel its value and picks, and then prevents the default.
        setSelection(NONE)
        setPendingPoint(null)
        setDimPair(null)
        setTool('select')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // --- files --------------------------------------------------------------------------------------------------------
  // Save writes the component under the name in the name field. It never renames or deletes: under a name other than
  // the one opened it is a new component beside the old one, and another saved component of that name is replaced only
  // after asking. Save as asks for the new name.
  async function writeComponent(definition) {
    if (definition.name !== openedName) {
      let taken = false
      try {
        taken = (await api.sketch.list()).components.some((c) => c.name === definition.name)
      } catch {
        // The save itself will report what is wrong.
        taken = false
      }
      if (taken && !window.confirm(`A component named ${definition.name} is already saved. Replace it with this one?`)) return
    }
    setSaving(true)
    setNotice(null)
    try {
      const response = await api.sketch.save(definition, null)
      setSaved({ ...response, kept: openedName && openedName !== response.name ? openedName : null })
      setOpenedName(response.name)
      setSavedDefn(definition)
    } catch (err) {
      setSaved(null)
      setNotice(clean(err.message))
    } finally {
      setSaving(false)
    }
  }

  async function save() {
    if (!nameOk) return setNotice('Give the component a name: letters, digits and underscores, starting with a letter')
    return writeComponent(hist.committed)
  }

  function saveAs() {
    return askText({ title: 'Save as a new component', label: 'Name of the new component',
      initial: openedName === defn.name ? `${defn.name}_2` : defn.name, okLabel: 'Save',
      validate: (v) => (NAME_RE.test(v.trim()) ? null : 'Letters, digits and underscores, starting with a letter') }, (typed) => {
      if (typed === null) return undefined
      const name = typed.trim()
      if (!NAME_RE.test(name)) return setNotice(`${name || 'That'} cannot be a component name: letters, digits and underscores, starting with a letter`)
      const definition = name === hist.committed.name ? hist.committed : { ...hist.committed, name }
      if (definition !== hist.committed) commit(definition)
      return writeComponent(definition)
    })
  }

  async function removeSaved(name) {
    if (!window.confirm(`Delete the saved component ${name}? Its sketch and its generated code are removed; placed copies in designs stop loading.`)) return
    try {
      await api.sketch.remove(name)
      if (name === openedName) setOpenedName(null)
      setLibrary(await api.sketch.list())
    } catch (err) {
      setNotice(clean(err.message))
    }
  }

  async function showLibrary() {
    try {
      setLibrary(await api.sketch.list())
    } catch (err) {
      setNotice(clean(err.message))
    }
  }

  async function open(name) {
    try {
      const loaded = withDefaults(await api.sketch.get(name))
      hist.reset(loaded)
      setCodeEditing(null)
      setSavedDefn(loaded)
      setOpenedName(name)
      setSelection(NONE)
      setSaved(null)
      setLibrary(null)
      setOrigin(null)
      setFitKey((k) => k + 1)
    } catch (err) {
      setNotice(clean(err.message))
    }
  }

  // A new component drawn like a library one (FromLibraryDialog): unsaved, under its own name.
  function startFrom(definition, warnings, from = null) {
    if (dirty && !window.confirm('Start a new component from the library? Changes since the last save are lost.')) return
    const loaded = withDefaults(definition)
    hist.reset(loaded)
    setCodeEditing(null)
    setSavedDefn(withDefaults({ name: loaded.name, target: loaded.target }))
    setOpenedName(null)
    setSelection(NONE)
    setSaved(null)
    setFromLibrary(false)
    setFitKey((k) => k + 1)
    setNotice(warnings.length ? warnings.join(' ') : null)
    setOrigin(from ? { ...from, notes: warnings } : null)
    setTab('params')
  }

  // Nothing open: a blank component with fresh history, nothing saved under it and nothing selected.
  function resetToBlank() {
    const blank = blankComponent()
    hist.reset(blank)
    setCodeEditing(null)
    setSavedDefn(blank)
    setOpenedName(null)
    setOrigin(null)
    setSaved(null)
    setSelection(NONE)
  }

  function startNew() {
    if (dirty && !window.confirm('Start a new component? Changes since the last save are lost.')) return
    resetToBlank()
    setFitKey((k) => k + 1)
  }

  // Closes the component, leaving a blank one (in the stored draft too), and goes back to the Design tab.
  function closeComponent() {
    if (dirty && !window.confirm(`Close ${defn.name || 'this component'}? Changes since the last save are lost.`)) return
    try {
      wsStorage.setItem(DRAFT_KEY, JSON.stringify({ definition: blankComponent(), openedName: null, origin: null }))
    } catch {
      // Storage unavailable: the draft is only a convenience.
    }
    resetToBlank()
    navigate('/design')
  }

  // Deletes the open component's sketch and generated code after asking, and leaves the builder blank.
  async function deleteComponent() {
    if (!openedName) return
    if (!window.confirm(`Delete the saved component ${openedName}? Its sketch and its generated code are deleted; designs that place it stop loading it. This cannot be undone.`)) return
    try {
      await api.sketch.remove(openedName)
    } catch (err) {
      setNotice(clean(err.message))
      return
    }
    const name = openedName
    resetToBlank()
    setFitKey((k) => k + 1)
    setNotice(`Deleted ${name}.`)
  }

  const setName = (typed) => commit({ ...defn, name: typed.trim() })
  const grid = gridOn ? gridSize : 0
  const toolHelp = TOOLS.find((t) => t.id === tool)?.help
  // Clicking a problem in the error list selects what it is about, or opens the tab that edits it.
  const pickError = (problem) => {
    if (problem.kind === 'shape') setSelection(selectionOf([problem.id]))
    else if (problem.kind === 'point') setSelection(selectionOf([], [problem.id]))
    else if (problem.kind === 'param') setTab('params')
    else if (problem.kind === 'pin') setTab('pins')
  }

  return (
    <div className="layout-page builder-page">
      <header className="layout-bar">
        <Link to="/design" className="btn btn-small" title="Back to the layout">
          <ArrowLeft size={14} aria-hidden="true" /> Layout
        </Link>
        <h1>Component builder</h1>
        <label className="layout-name">
          Component name
          <DraftField
            ariaLabel="Component name"
            value={defn.name}
            onCommit={setName}
            className={`sim-input${nameOk ? '' : ' invalid'}`}
            title="This names the generated Qiskit Metal class, or the gdsfactory / gdswell cell function (in snake_case)"
          />
        </label>
        <label className="layout-name">
          Code for
          <select className="sim-input" aria-label="Code for" value={defn.target} onChange={(e) => commit({ ...defn, target: e.target.value })}
            title="The tool Save writes the component for; it is in that tool's library in the Design tab, under Custom">
            {TARGETS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <label className="layout-name">
          Spans
          <select className="sim-input" aria-label="Component spans" value={flipChip ? 'both' : 'one'} onChange={(e) => setFlipChip(e.target.value === 'both')}
            title="One chip: the component is on one chip - which one is chosen where it is placed, in the Design tab. Both chips: a flip-chip part (an alignment mark...) with shapes on the chip it is placed on and on the chip facing it across the gap">
            <option value="one">One chip</option>
            <option value="both">Both chips</option>
          </select>
        </label>
        <span className="layout-actions">
          <button type="button" className="btn" onClick={hist.undo} disabled={!hist.canUndo} aria-label="Undo" title="Undo (Ctrl+Z)">
            <Undo2 size={15} aria-hidden="true" />
          </button>
          <button type="button" className="btn" onClick={hist.redo} disabled={!hist.canRedo} aria-label="Redo" title="Redo (Ctrl+Y)">
            <Redo2 size={15} aria-hidden="true" />
          </button>
          <button type="button" className="btn" onClick={startNew}>
            <FilePlus2 size={15} aria-hidden="true" /> New
          </button>
          <button type="button" className="btn" onClick={() => setFromLibrary(true)} title="Start a new component from one in the Qiskit Metal, gdsfactory or gdswell library">
            <Library size={15} aria-hidden="true" /> From library
          </button>
          <button type="button" className="btn" onClick={showLibrary}>
            <FolderOpen size={15} aria-hidden="true" /> Open
          </button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={saving || !nameOk} title={`Write the component and its ${TARGET_CODE[defn.target] ?? TARGET_CODE.metal}`}>
            <Save size={15} aria-hidden="true" /> Save{dirty ? ' *' : ''}
          </button>
          <button type="button" className="btn" onClick={saveAs} disabled={saving} title="Save under a new name, as a new component: the one you opened stays as it was saved">
            Save as…
          </button>
          <button type="button" className="btn" onClick={closeComponent} title="Close this component and go back to the Design tab (asks first when it has unsaved changes)">
            <X size={15} aria-hidden="true" /> Close
          </button>
          <button
            type="button"
            className="btn"
            onClick={deleteComponent}
            disabled={!openedName}
            aria-label="Delete this component"
            title={openedName ? `Delete the saved component ${openedName} (asks first)` : 'Nothing saved to delete: open a saved component, or save this one first'}
          >
            <Trash2 size={15} aria-hidden="true" /> Delete
          </button>
        </span>
      </header>

      {fromLibrary && <FromLibraryDialog initialTool={defn.target} onStart={startFrom} onClose={() => setFromLibrary(false)} />}

      {library && (
        <div className="layout-docs" role="dialog" aria-label="Saved components">
          <strong>Saved components</strong> <span className="muted">{library.directory}</span>
          {library.components.length === 0 && <p className="muted">Nothing saved yet.</p>}
          <ul>
            {library.components.map((c) => (
              <li key={c.name}>
                <button type="button" className="btn btn-small" onClick={() => open(c.name)}>
                  {c.name}
                </button>{' '}
                <span className="muted">{targetLabel(c.target)} · {c.shapes} shapes, {c.params} parameters, {c.pins} pins</span>{' '}
                <button type="button" className="btn-icon" aria-label={`Delete ${c.name}`} title="Delete this saved component" onClick={() => removeSaved(c.name)}>
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="btn btn-small" onClick={() => setLibrary(null)}>
            Close
          </button>
        </div>
      )}

      {notice && (
        <p className="layout-banner" role="status">
          {notice}
        </p>
      )}
      {saved && (
        <div className="layout-saved" role="status">
          <span>
            Saved <strong>{saved.name}</strong> - it is in the Design tab&apos;s {targetLabel(saved.target)} library under <em>Custom</em>
            {saved.library_name && saved.library_name !== saved.name ? <> as <code>{saved.library_name}</code></> : null}.
            {saved.kept ? <> {saved.kept} is still saved as it was.</> : null}
            {saved.module_path ? <> Code: <code>{saved.module_path}</code></> : null}
          </span>
          {saved.warnings.map((w) => (
            <span key={w} className="muted"> · {w}</span>
          ))}
          <button type="button" className="btn btn-small" onClick={() => navigate('/design')}>
            Open the layout
          </button>
        </div>
      )}
      {dimPair && (
        <div className="layout-banner" role="group" aria-label="Choose the dimension">
          Dimension <code>{dimPair.a}</code> → <code>{dimPair.b}</code>:
          <button type="button" className="btn btn-small" onClick={() => makeDimension('x')}>Horizontal</button>
          <button type="button" className="btn btn-small" onClick={() => makeDimension('y')}>Vertical</button>
          <button type="button" className="btn btn-small" onClick={() => makeDimension('length')}>Length</button>
          <button type="button" className="btn btn-small" onClick={() => setDimPair(null)}>Cancel</button>
        </div>
      )}

      <div className="builder-body">
        <aside className="builder-tools" aria-label="Tools">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`builder-tool${tool === t.id ? ' active' : ''}`}
              aria-pressed={tool === t.id}
              title={`${t.label}: ${t.help}`}
              onClick={() => chooseTool(t.id)}
            >
              <t.icon size={17} aria-hidden="true" />
              <span>{t.label}</span>
            </button>
          ))}
          <hr />
          <label className="builder-opt">
            New shapes on
            <select className="sim-input" aria-label="Layer for new shapes" value={drawLayer} onChange={(e) => chooseLayer(e.target.value)}
              title={flipChip ? 'The chip it is placed on, or the chip facing it across the gap - whose shapes are drawn where they are opposite, as seen through it' : undefined}>
              <LayerOptions defn={defn} />
            </select>
          </label>
          {flipChip && (
            <label className="builder-opt" title="Show the shapes of both chips, or of one (the other's faded, and not picked) - to edit patterns that overlap">
              Show
              <select className="sim-input" aria-label="Chips shown" value={face} onChange={(e) => setFace(e.target.value)}>
                <option value="both">Both chips</option>
                <option value="own">Placed chip</option>
                <option value="facing">Facing chip</option>
              </select>
            </label>
          )}
          <label className="builder-opt builder-check">
            <input type="checkbox" checked={gridOn} onChange={(e) => setGridOn(e.target.checked)} /> Snap to grid
          </label>
          <label className="builder-opt">
            Grid (µm)
            <input className="sim-input" type="number" min="0.001" step="any" aria-label="Grid size" value={gridSize} onChange={(e) => setGridSize(Number(e.target.value) || 1)} />
          </label>
          <label className="builder-opt builder-check">
            <input type="checkbox" checked={snapVertices} onChange={(e) => setSnapVertices(e.target.checked)} /> Snap to corners
          </label>
          <label className="builder-opt" title="The H / V marks and dimensions on the canvas: all of them, only the selected shapes' (or corners'), or none. L switches between them.">
            Labels
            <select className="sim-input" aria-label="Constraint labels shown" value={labels} onChange={(e) => setLabels(e.target.value)}>
              <option value="all">All</option>
              <option value="selected">Selected shapes only</option>
              <option value="none">None</option>
            </select>
          </label>
          <label className="builder-opt builder-check" title="An attachment's sides that are off by default (a placed copy can still turn them on): drawn faded, or not at all">
            <input type="checkbox" checked={showOffSides} onChange={(e) => setShowOffSides(e.target.checked)} /> Show sides that are off
          </label>
        </aside>

        <section className="builder-center">
          <BuilderCanvas
            key={fitKey}
            defn={defn}
            ev={ev}
            tool={tool}
            layer={drawLayer}
            selection={selection}
            grid={grid}
            snapVertices={snapVertices}
            labels={labels}
            showOffSides={showOffSides}
            face={flipChip ? face : 'both'}
            order={order}
            pendingPoint={pendingPoint}
            onSelection={setSelection}
            onDraft={draft}
            onCommit={commit}
            onTool={chooseTool}
            onNotice={notify}
            onPickPoint={onPickPoint}
            onCornerClick={onCornerClick}
            onDeleteHit={deleteHit}
            onConnect={connectSelection}
            onMeasured={setMeasured}
            cue={cue}
          />
          <div className="layout-status" aria-live="polite">
            <span className="muted">{toolHelp}</span>
            {pendingPoint && <span> · from {pendingPoint}: click the second corner</span>}
            <span className="muted"> · {defn.shapes.length} shapes, {defn.params.length} parameters, {defn.pins.length} pins</span>
            {!ev.ok && <span className="lp-error"> · {ev.errors.length} problem{ev.errors.length > 1 ? 's' : ''}</span>}
          </div>
        </section>

        <aside className="builder-side">
          <ErrorList errors={ev.errors} onPick={pickError} />
          {tool === 'measure' && measured?.length > 0 && <MeasuredSizes defn={defn} ev={ev} measured={measured} commit={commit} notify={notify} onClose={() => setMeasured(null)} />}
          <div className="builder-tabs" role="tablist">
            {SIDE_TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </div>
          {tab === 'shape' && <ShapePanel defn={defn} ev={ev} selection={selection} setSelection={setSelection} draft={draft} commit={commit} notify={notify} onConnect={connectSelection} onDuplicate={duplicateSelection} onRestack={restack} />}
          {tab === 'params' && <ParamsPanel defn={defn} ev={ev} selection={selection} setSelection={setSelection} draft={draft} commit={commit} notify={notify} origin={origin} onCue={setHoverParam} picked={pickedParam} onPick={setPickedParam} onShowShape={() => setTab('shape')} />}
          {tab === 'constraints' && <ConstraintsPanel defn={defn} ev={ev} selection={selection} draft={draft} commit={commit} notify={notify} />}
          {tab === 'pins' && <PinsPanel defn={defn} ev={ev} selection={selection} setSelection={setSelection} draft={draft} commit={commit} notify={notify} />}
          {tab === 'pins' && <TaperPanel defn={defn} commit={commit} />}
          {tab === 'code' && <CodePanel defn={hist.committed} commit={commit} notify={notify} saved={Boolean(openedName) && openedName === defn.name && !dirty}
            editing={codeEditing} setEditing={setCodeEditing} />}
        </aside>
      </div>
    </div>
  )
}
