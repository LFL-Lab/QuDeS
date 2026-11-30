import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  Boxes, FilePlus, FolderOpen, Maximize, MousePointer2, Pentagon, Redo2, Route, Save, SaveAll, Spline, Square, Type, Undo2,
} from 'lucide-react'
import { api } from '../api/client.js'
import { anyErrorText } from '../api/errors.js'
import GdsCanvas from '../components/GdsCanvas.jsx'
import GdsGridControl from '../components/GdsGridControl.jsx'
import BooleanPanel from '../components/gdsfab/BooleanPanel.jsx'
import CellsPanel from '../components/gdsfab/CellsPanel.jsx'
import CornerCutoutPanel from '../components/gdsfab/CornerCutoutPanel.jsx'
import DrcPanel, { DrcButton } from '../components/DrcPanel.jsx'
import DrcFixList from '../components/DrcFixList.jsx'
import LayerLibrary from '../components/gdsfab/LayerLibrary.jsx'
import JunctionPanel from '../components/gdsfab/JunctionPanel.jsx'
import {
  JUNCTION_PICK_TOL_UM, addJunction, addPad, addWire, deletePart, flipJunction, handlesOf, moveHandle, setPart,
} from '../gdsfab/circuitEdit.js'
import { JUNCTION_FIELDS, MEASURED, missingOf, padSizesOf, templateMissing } from '../utils/junctionCircuit.js'
import LayersPanel from '../components/gdsfab/LayersPanel.jsx'
import { isDeviceLayer } from '../gdsfab/layers.js'
import SelectionPanel from '../components/gdsfab/SelectionPanel.jsx'
import { useDrc } from '../drc/useDrc.js'
import { gdsFixPlace, useDrcFixList } from '../drc/useDrcFixList.js'
import { fmtUm, selectionBox } from '../gdsfab/geometry.js'
import { markerBox } from '../drc/markers.js'
import './GdsFab.css'

const TOOLS = [
  { id: 'select', label: 'Select', icon: MousePointer2, hint: 'Click to select (Shift adds), drag a box, drag a selection to move it (Ctrl copies)' },
  { id: 'rect', label: 'Rectangle', icon: Square, hint: 'Drag a rectangle on the active layer' },
  { id: 'polygon', label: 'Polygon', icon: Pentagon, hint: 'Click the corners; Enter or double-click finishes' },
  { id: 'path', label: 'Path', icon: Route, hint: 'Click the points of a wire of the set width; Enter or double-click finishes' },
  { id: 'text', label: 'Text', icon: Type, hint: 'Click to place the label text' },
  { id: 'instance', label: 'Instance', icon: Boxes, hint: 'Click to place an instance of the chosen cell' },
  { id: 'junction', label: 'Junction', icon: Spline, hint: 'Click in a gap between metal edges: a junction template is shown there (single junction or SQUID), to edit and add to the layout' },
]
// Layer names that mark a base metal layer.
const BASE_METAL_NAME = /^(m1|metal|base|gnd|ground)/i

/**
 * The base metal a junction's cut-outs go into when none is chosen: a non-device layer named like a metal layer, else
 * layer 1/0, else ''.
 */
const baseMetalOf = (layers) => {
  const named = layers.find((l) => BASE_METAL_NAME.test(l.name || '') && !isDeviceLayer(l))
  const layer = named ?? layers.find((l) => l.key === '1/0')
  return layer?.key ?? ''
}

// View box (µm) fitted when there is nothing to fit to.
const EMPTY_BOX = [-50, -50, 50, 50]
// The layout open in this browser tab (backend id and cell), so leaving the tab and coming back shows it again.
const OPEN_KEY = 'qudes.gdsfab.open'
// The layouts opened or saved last, newest first, opened again with one click instead of a file dialog.
const RECENT_KEY = 'qudes.gdsfab.recent.v1'
const RECENT_MAX = 8
const BACKSLASH = String.fromCharCode(92)
/** The last part of a file path, with either slash as the separator. */
const baseName = (p) => p.split('/').pop().split(BACKSLASH).pop()
/** A JSON value from Web Storage, or `fallback` when it is missing or unreadable. */
const readStore = (store, key, fallback) => {
  try {
    const value = JSON.parse(store.getItem(key))
    return value ?? fallback
  } catch {
    return fallback
  }
}
/** Stores a JSON value in Web Storage, or removes the key for null. */
const writeStore = (store, key, value) => {
  try {
    if (value === null) store.removeItem(key)
    else store.setItem(key, JSON.stringify(value))
  } catch {
    // Storage unavailable: nothing is remembered.
  }
}
const NO_MARKERS = []

/**
 * A tiny external store for the cursor position under the canvas.
 *
 * It lives outside React state so that a mouse move re-renders only the readout, not the whole page.
 */
function cursorStore() {
  let at = null
  const subscribers = new Set()
  return {
    set: (position) => {
      at = position
      subscribers.forEach((notify) => notify())
    },
    get: () => at,
    subscribe: (notify) => {
      subscribers.add(notify)
      return () => subscribers.delete(notify)
    },
  }
}

/** The cursor's layout coordinates (µm), read from a cursorStore. */
function CursorReadout({ store }) {
  const position = useSyncExternalStore(store.subscribe, store.get)
  return <span>{position ? `x ${fmtUm(position[0])}  y ${fmtUm(position[1])} um` : ''}</span>
}
/** The folder a file path is in: the path without its last part. */
const folderOf = (path) => path.replace(/[\\/][^\\/]*$/, '')

/** Junction-template settings with every numeric string turned into a number, for the backend. */
function numericSettings(settings) {
  return Object.fromEntries(Object.entries(settings || {}).map(([key, value]) => {
    const isNumeric = typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))
    return [key, isNumeric ? Number(value) : value]
  }))
}

/** "s" for a count other than one. */
function plural(count) {
  return count === 1 ? '' : 's'
}

/**
 * GDS 4 Fab: edit a GDS or OASIS layout the way KLayout does.
 *
 * The page covers layers (add, delete, metadata, booleans), selecting and moving shapes, drawing, cells and the
 * hierarchy, instances, text and junction circuits. The layout lives on the backend in KLayout's database; every edit
 * is one call, and the page redraws from the answer.
 *
 * @returns {JSX.Element}
 */
export default function GdsFab() {
  const [doc, setDoc] = useState(null)
  const [cell, setCell] = useState(null)
  const [view, setView] = useState(null)
  const [visible, setVisible] = useState({})
  const [activeLayer, setActiveLayer] = useState(null)
  const [selection, setSelection] = useState([])
  const [tool, setTool] = useState('select')
  const [grid, setGrid] = useState('0.5')
  const [pathWidth, setPathWidth] = useState('1')
  const [text, setText] = useState({ string: 'Label', size: '5' })
  const [place, setPlace] = useState({ cell: '', rot: '0', mirror: false })
  const [jj, setJj] = useState({ metal: '', jj_layer: '11/0', device: true, device_layer: '12/0', angle: 0, template: 'single', settings: {} })
  // The junction being placed or edited, not in the layout yet: {spec, template, settings, place, replace, shapes,
  // tool, selected, wireWidth, jjSizes, padSizes, padDir, busy}, or null. The sizes of new wires, junctions and pads
  // are the user's, empty until set.
  const [jjDraft, setJjDraft] = useState(null)
  const [jjTemplates, setJjTemplates] = useState(null)
  // Sequence number of the latest circuit_shapes request made by a hand edit.
  const jjSeq = useRef(0)
  useEffect(() => {
    api.gdsfab.junctionTemplates().then(setJjTemplates).catch(() => {})
  }, [])
  const [side, setSide] = useState('layers')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [note, setNote] = useState(null)
  const [fit, setFit] = useState(null)
  const cursor = useMemo(cursorStore, [])
  const drc = useDrc()
  // A changed layout makes the last DRC result stale, so edits clear it.
  const { clear: clearDrc } = drc
  const [focusMarker, setFocusMarker] = useState(null)
  // The DRC history and fix list live beside the GDS file, in <its folder>/drc/<file>.<cell>_DRC_<date>_<time>/
  // (see drc/useDrcFixList.js).
  const drcFix = useDrcFixList(drc, gdsFixPlace(doc?.path, cell))
  const fitId = useRef(0)
  // The latest doc and cell, for callbacks that outlive a render.
  const ref = useRef({ doc: null, cell: null })
  useLayoutEffect(() => { ref.current = { doc, cell } })
  const [recent, setRecent] = useState(() => readStore(localStorage, RECENT_KEY, []).filter((p) => typeof p === 'string'))
  const remember = useCallback((path) => {
    if (!path) return
    setRecent((current) => {
      const others = current.filter((p) => p.toLowerCase() !== path.toLowerCase())
      const next = [path, ...others].slice(0, RECENT_MAX)
      writeStore(localStorage, RECENT_KEY, next)
      return next
    })
  }, [])
  // What is open is kept for this browser tab. A layout is never closed to nothing here; one replaces another.
  useEffect(() => {
    if (doc) writeStore(sessionStorage, OPEN_KEY, { id: doc.id, cell })
  }, [doc, cell])

  const requestFit = useCallback((box) => {
    fitId.current += 1
    setFit({ id: fitId.current, box: box || EMPTY_BOX })
  }, [])

  const loadView = useCallback(async (id, name, { refit = false } = {}) => {
    const v = await api.gdsfab.view(id, name)
    setView(v)
    if (refit) requestFit(v.bbox)
    return v
  }, [requestFit])

  // Show a described document (after open / new / any edit): keep the cell if it still exists, else the first top cell.
  const show = useCallback(async (described, { refit = false, keepSelection = false } = {}) => {
    const names = described.cells.map((c) => c.name)
    const sameDocument = ref.current.doc?.id === described.id
    let want = described.top_cells[0] || names[0]
    if (names.includes(ref.current.cell) && sameDocument) want = ref.current.cell
    setDoc(described)
    setCell(want)
    if (!keepSelection) setSelection([])
    clearDrc()
    setActiveLayer((current) => {
      if (described.layers.some((l) => l.key === current)) return current
      return described.layers[0]?.key || null
    })
    // Layers stay visible unless they were hidden; new layers start visible.
    setVisible((current) => Object.fromEntries(described.layers.map((l) => [l.key, current[l.key] !== false])))
    setPlace((previous) => {
      if (names.includes(previous.cell)) return previous
      return { ...previous, cell: names.find((n) => n !== want) || '' }
    })
    await loadView(described.id, want, { refit: refit || want !== ref.current.cell })
  }, [loadView, clearDrc])

  const guard = useCallback(async (fn) => {
    setBusy(true)
    setError(null)
    try {
      return await fn()
    } catch (err) {
      setError(anyErrorText(err))
      return undefined
    } finally {
      setBusy(false)
    }
  }, [])

  // One edit on the backend, then redraw. `args` gets the cell being edited unless it names its own.
  const run = useCallback((op, args = {}, { refit = false, say, keepSelection = false } = {}) => guard(async () => {
    const described = await api.gdsfab.op(ref.current.doc.id, op, args)
    await show(described, { refit, keepSelection })
    if (say) setNote(typeof say === 'function' ? say(described.result) : say)
    return described.result
  }), [guard, show])

  const openDoc = useCallback(async (described) => {
    const previous = ref.current.doc
    if (previous) api.gdsfab.close(previous.id).catch(() => {})
    ref.current = { doc: null, cell: null }
    setNote(null)
    await show(described, { refit: true })
  }, [show])

  // Coming back to the tab shows the layout that was open, if the backend still has it (it does not after a restart).
  useEffect(() => {
    const kept = readStore(sessionStorage, OPEN_KEY, null)
    if (!kept?.id) return undefined
    let live = true
    api.gdsfab.describe(kept.id).then(
      (described) => {
        if (!live) return
        ref.current = { doc: described, cell: kept.cell }
        show(described, { refit: true }).catch(() => {})
      },
      () => writeStore(sessionStorage, OPEN_KEY, null),
    )
    return () => { live = false }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Opens a layout file and adds it to the recent list; callers wrap it in guard.
  const openAndRemember = async (path) => {
    const described = await api.gdsfab.open(path)
    remember(described.path || path)
    await openDoc(described)
  }
  const onNew = () => guard(async () => openDoc(await api.gdsfab.create('TOP')))
  const openPath = (path) => guard(async () => {
    await openAndRemember(path)
  })
  const onOpen = () => guard(async () => {
    const { path } = await api.gdsfab.pickOpen(doc?.path ? folderOf(doc.path) : null)
    if (path) await openAndRemember(path)
  })
  const showSaved = (described) => {
    setDoc(described)
    remember(described.saved)
    if (described.unchanged) {
      setNote(`Nothing changed since ${described.saved} was opened or saved, so the file was left as it is.`)
    } else {
      const backup = described.backup ? ` (the version it replaced is kept as ${described.backup})` : ''
      setNote(`Saved ${described.saved}${backup}`)
    }
  }
  const saveAs = () => guard(async () => {
    const { path } = await api.gdsfab.pickSave(doc.path ? folderOf(doc.path) : null, doc.name)
    if (!path) return
    showSaved(await api.gdsfab.save(doc.id, path))
  })
  const onSave = () => {
    if (!doc.path) return saveAs()
    return guard(async () => showSaved(await api.gdsfab.save(doc.id)))
  }
  const history = (which) => guard(async () => {
    const described = await api.gdsfab[which](doc.id)
    if (described.changed) await show(described)
  })

  // -------------------------------------------------------------------- canvas callbacks
  const onDraw = (kind, pts, width) => {
    if (!activeLayer) {
      setError('Pick (or add) a layer in the Layers list first - shapes are drawn on the active layer.')
      return
    }
    const args = { cell_name: cell, layer_key: activeLayer, kind, pts }
    if (kind === 'path') args.width = Number(width ?? pathWidth) || 1
    if (kind === 'text') Object.assign(args, { text: text.string, size: Number(text.size) || 1 })
    run('draw', args)
  }
  // -------------------------------------------------------------------- junction circuits (the Junction tool)
  const jjMetal = () => jj.metal || baseMetalOf(doc?.layers || [])
  // Read-only calls change nothing in the layout, so the view is not reloaded.
  const jjAsk = (op, args) => guard(async () => (await api.gdsfab.op(ref.current.doc.id, op, args)).result)
  // Shows a template placed at the click `place` without adding it. `replace` is the drawn junction it will replace.
  const jjPreview = async (place, template, settings, replace) => {
    const metal = jjMetal()
    if (!metal) {
      setError('Choose the base metal layer in the Junction panel first.')
      return
    }
    const preview = await jjAsk('junction_preview', {
      cell_name: cell, metal, x: place.x, y: place.y, angle: place.angle, template, settings: numericSettings(settings),
    })
    if (!preview) return
    // A new spec: any hand edit's answer still on its way belongs to the old one.
    jjSeq.current += 1
    setJjDraft((current) => ({
      tool: 'move', selected: null, wireWidth: '', jjSizes: {}, padSizes: {}, padDir: 0, ...current,
      spec: preview.spec, template, settings: preview.settings, place, replace: replace ?? current?.replace ?? null,
      shapes: preview.shapes,
    }))
  }
  // A spec changed by hand is shown again, and from then on it is a junction drawn by hand, not the template.
  // Only the latest edit's answer is used, because an older one landing late would draw an earlier spec's shapes.
  const jjEdited = async (spec, patch = {}) => {
    jjSeq.current += 1
    const requestId = jjSeq.current
    setJjDraft((current) => current && { ...current, ...patch, spec, template: 'custom', busy: true })
    const shapes = await jjAsk('circuit_shapes', { spec })
    if (requestId !== jjSeq.current) return
    setJjDraft((current) => {
      if (!current) return current
      if (shapes) return { ...current, shapes, busy: false }
      return { ...current, busy: false }
    })
  }
  const onJjSetting = (key, value) => {
    const settings = { ...(jj.settings?.[jj.template] || {}), [key]: value }
    setJj({ ...jj, settings: { ...jj.settings, [jj.template]: settings } })
    // Shown again where it was placed, once every setting is set; a field emptied while typing waits.
    const templateKeys = Object.keys(jjTemplates?.[jj.template]?.settings || {})
    const complete = !templateMissing(templateKeys, settings, MEASURED).length
    if (complete && jjDraft && jjDraft.template === jj.template && jjDraft.place) {
      jjPreview(jjDraft.place, jj.template, settings, jjDraft.replace)
    }
  }
  // Handles drags, clicks, drawn wires and deletes on the junction overlay, according to the draft's edit tool.
  const onOverlay = (event) => {
    const draft = jjDraft
    if (!draft) return
    if (event.type === 'drag') {
      jjEdited(moveHandle(draft.spec, event.key, event.at), { selected: event.key })
    } else if (event.type === 'click' && event.key) {
      setJjDraft({ ...draft, selected: event.key })
    } else if (event.type === 'click' && draft.tool === 'junction') {
      const missing = missingOf(draft.jjSizes, JUNCTION_FIELDS)
      if (missing.length) {
        const names = missing.map((key) => (key === 'width' ? 'finger width' : key.replace(/_/g, ' ')))
        setError(`Set the new junction's sizes first: ${names.join(', ')}.`)
      } else {
        const spec = addJunction(draft.spec, event.at, draft.jjSizes)
        if (spec) jjEdited(spec, { selected: `jj:${spec.junctions.at(-1).id}` })
        else setError(`Click on a wire (within ${JUNCTION_PICK_TOL_UM} um of its middle line) to put a junction on it.`)
      }
    } else if (event.type === 'click' && draft.tool === 'pad') {
      const { sizes, missing } = padSizesOf(draft.padSizes)
      if (missing.length) {
        setError(`Set the new pad's sizes first: ${missing.join(', ')}.`)
      } else {
        const spec = addPad(draft.spec, event.at, draft.padDir, sizes)
        jjEdited(spec, { selected: `pad:${spec.pads.at(-1).id}` })
      }
    } else if (event.type === 'click') {
      setJjDraft({ ...draft, selected: null })
    } else if (event.type === 'wire') {
      const width = Number(draft.wireWidth)
      if (!(width > 0)) {
        setError('Set the new wire\'s width first (above 0).')
      } else {
        const spec = addWire(draft.spec, event.points, width)
        jjEdited(spec, { selected: `pt:${spec.wires.at(-1).id}:0` })
      }
    } else if (event.type === 'delete' && draft.selected) {
      jjEdited(deletePart(draft.spec, draft.selected), { selected: null })
    }
  }
  const jjAdd = async () => {
    const draft = jjDraft
    const added = await run('circuit_add', {
      cell_name: cell, metal: jjMetal(), spec: draft.spec, jj_layer: jj.jj_layer, device_layer: jj.device ? jj.device_layer : null,
      template: draft.template, settings: draft.template === 'custom' ? {} : draft.settings, replace: draft.replace,
      place: draft.place,
    }, {
      keepSelection: true,
      say: (result) => (draft.replace ? 'The junction was drawn again' : `Junction added (${result.shapes} shapes)`),
    })
    if (added) setJjDraft(null)
  }
  // Opens a junction circuit already in the layout for editing; a template-based one also restores its settings.
  const jjEdit = async (circuit) => {
    let templateFields = {}
    if (circuit.template !== 'custom') {
      templateFields = { template: circuit.template, settings: { ...jj.settings, [circuit.template]: circuit.settings } }
    }
    setJj({
      ...jj, metal: circuit.metal, jj_layer: circuit.jj_layer, device: !!circuit.device_layer,
      device_layer: circuit.device_layer || jj.device_layer, ...templateFields,
    })
    const shapes = await jjAsk('circuit_shapes', { spec: circuit.spec })
    if (!shapes) return
    jjSeq.current += 1
    setJjDraft({ tool: 'move', selected: null, wireWidth: '', jjSizes: {}, padSizes: {}, padDir: 0,
      spec: circuit.spec, template: circuit.template, settings: circuit.settings, place: circuit.place,
      replace: circuit.id, shapes })
  }
  const jjOverlay = useMemo(() => (tool === 'junction' && jjDraft
    ? { shapes: jjDraft.shapes, handles: handlesOf(jjDraft.spec, jjDraft.selected), tool: jjDraft.tool }
    : null), [tool, jjDraft])

  const onPlace = (point) => {
    if (tool === 'junction') {
      // Nothing is filled in for the user: the template is placed only once its settings are all set.
      const given = jj.settings?.[jj.template] || {}
      const missing = templateMissing(Object.keys(jjTemplates?.[jj.template]?.settings || {}), given, MEASURED)
      if (missing.length) {
        setError(`Set the junction template's settings first (Junction panel): ${missing.join(', ')}.`)
        return
      }
      jjPreview({ x: point[0], y: point[1], angle: jj.angle }, jj.template, given, null)
      return
    }
    if (!place.cell) {
      setError('Choose the cell to place first (Instance tool options).')
      return
    }
    run('instance_add', {
      cell_name: cell, child: place.cell, x: point[0], y: point[1], rot: Number(place.rot) || 0, mirror: place.mirror,
    })
  }
  // A move, rotate or mirror keeps the shapes' places in the layer lists, so the selection stays; a copy adds new ones.
  const transform = (extra) => run('transform', { cell_name: cell, items: selection, dx: 0, dy: 0, ...extra }, { keepSelection: !extra.copy })
  const remove = () => run('delete', { cell_name: cell, items: selection })

  // -------------------------------------------------------------------- keyboard: undo / redo
  useEffect(() => {
    const onKey = (e) => {
      if (!ref.current.doc || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return
      const key = e.key.toLowerCase()
      if (e.ctrlKey && !e.shiftKey && key === 'z') {
        e.preventDefault()
        history('undo')
      } else if (e.ctrlKey && (key === 'y' || (e.shiftKey && key === 'z'))) {
        e.preventDefault()
        history('redo')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // A focused marker that is no longer among the DRC results is dropped.
  useEffect(() => {
    if (focusMarker && !drc.result?.markers?.includes(focusMarker)) setFocusMarker(null)
  }, [drc.result, focusMarker])
  // The violations drawn: the DRC panel's Highlight switches (errors, warnings), plus the one clicked in the list.
  const { error: hlErrors, warning: hlWarnings } = drc.highlight
  const drcMarkers = useMemo(() => (drc.result?.markers ? drc.onCanvas(drc.result.markers, focusMarker) : NO_MARKERS),
    [drc.result, focusMarker, hlErrors, hlWarnings]) // eslint-disable-line react-hooks/exhaustive-deps
  const focusViolation = (marker) => {
    setFocusMarker(marker)
    // null: the one shown was clicked again and is deselected, and the view stays.
    if (marker) requestFit(markerBox(marker))
  }

  const layers = doc?.layers || []
  const dashed = useMemo(() => new Set(layers.filter(isDeviceLayer).map((l) => l.key)), [layers])
  const foundries = drc.rulesets.filter((r) => r.library)
  const foundry = foundries.find((f) => f.id === drc.ruleset) ?? foundries[0]
  // Adds a layer of the foundry's table to the open layout, with its name, color, description and purpose (datatype).
  const addFromLibrary = async (libraryLayer, purpose) => {
    const datatype = purpose?.datatype ?? libraryLayer.datatype ?? 0
    const key = `${libraryLayer.gds}/${datatype}`
    const added = await run('layer_add', { layer: libraryLayer.gds, datatype, name: libraryLayer.name })
    if (added === undefined) return
    const meta = {
      key, name: libraryLayer.name, color: libraryLayer.color, description: libraryLayer.description,
      purpose: (purpose?.name ?? '').toLowerCase(),
    }
    await run('layer_meta', meta, { say: `Added layer ${libraryLayer.name} (${key})` })
    setActiveLayer(key)
  }
  const booleanNote = (target) => (count) => `Result: ${count} polygon${plural(count)} on ${target}`
  const cutoutNote = (cutout) => (count) => {
    if (!count) return 'Nothing to cut: no metal in that corner'
    return `Cut the ${cutout.width} x ${cutout.height} um corner out of ${count} layer${plural(count)}`
  }
  const openCell = (name) => {
    setCell(name)
    setSelection([])
    clearDrc()
    loadView(doc.id, name, { refit: true }).catch((err) => setError(anyErrorText(err)))
  }

  return (
    <div className="gf-page">
      <header className="gf-bar">
        <h1>GDS 4 Fab</h1>
        <button type="button" className="gf-btn" onClick={onNew} disabled={busy}><FilePlus size={14} /> New</button>
        <button type="button" className="gf-btn" onClick={onOpen} disabled={busy}><FolderOpen size={14} /> Open</button>
        <button type="button" className="gf-btn" onClick={onSave} disabled={busy || !doc}><Save size={14} /> Save</button>
        <button type="button" className="gf-btn" onClick={saveAs} disabled={busy || !doc}><SaveAll size={14} /> Save as</button>
        <span className="gf-sep" />
        <button type="button" className="gf-btn" onClick={() => history('undo')} disabled={busy || !doc?.can_undo} aria-label="Undo"><Undo2 size={14} /></button>
        <button type="button" className="gf-btn" onClick={() => history('redo')} disabled={busy || !doc?.can_redo} aria-label="Redo"><Redo2 size={14} /></button>
        <span className="gf-sep" />
        <DrcButton drc={drc} className="gf-btn" disabled={busy || !doc} check={() => drc.run((ruleset) => api.drc.checkDoc(doc.id, cell, ruleset), (ruleset) => ({ ruleset, cell }))} />
        {doc && (
          <span className="gf-file" data-testid="gds-file">
            {doc.name}{doc.dirty ? ' *' : ''} <span className="muted">- database unit {fmtUm(doc.dbu * 1000)} nm</span>
          </span>
        )}
        {doc && (
          <GdsGridControl
            steps={doc.grid_um ?? [doc.dbu]}
            defaultUnitUm={doc.dbu}
            title="GDS grid applied when the layout is saved: one database unit, or a two-step snap (every coordinate to the coarse grid, then the fine one, which becomes the file's database unit)."
            onChange={(steps) => run('grid_set', { grid_um: steps }, { say: 'GDS grid set: it is applied when the layout is saved.' })}
          />
        )}
      </header>

      {error && <div className="gf-alert" role="alert">{error} <button type="button" className="gf-mini" onClick={() => setError(null)}>Dismiss</button></div>}

      {!doc ? (
        <div className="gf-start" data-testid="gds-start">
          <p>Open a GDS or OASIS layout, or start an empty one.</p>
          <div className="gf-row">
            <button type="button" className="gf-btn primary" onClick={onOpen} disabled={busy}><FolderOpen size={14} /> Open a layout</button>
            <button type="button" className="gf-btn" onClick={onNew} disabled={busy}><FilePlus size={14} /> New layout</button>
          </div>
          {recent.length > 0 && (
            <section className="gf-recent" aria-label="Recent layouts">
              <h3>Recent layouts</h3>
              <ul>
                {recent.map((p) => (
                  <li key={p}>
                    <button type="button" className="link-button" onClick={() => openPath(p)} disabled={busy} title={p}>
                      {baseName(p)}
                    </button>{' '}
                    <span className="muted">{p.slice(0, Math.max(0, p.length - baseName(p).length - 1))}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      ) : (
        <div className="gf-main">
          <aside className="gf-side">
            <LayerLibrary foundries={foundries} foundry={drc.ruleset} onFoundry={drc.setRuleset} layers={layers} busy={busy} onAdd={addFromLibrary} />
            <div className="gf-tabs" role="tablist">
              {['layers', 'cells'].map((id) => (
                <button key={id} type="button" role="tab" aria-selected={side === id} className={side === id ? 'active' : ''} onClick={() => setSide(id)}>
                  {id === 'layers' ? 'Layers' : 'Cells'}
                </button>
              ))}
            </div>
            {side === 'layers' ? (
              <LayersPanel layers={layers} visible={visible} setVisible={setVisible} active={activeLayer} onActive={setActiveLayer} busy={busy}
                onAdd={(layer, datatype, name) => run('layer_add', { layer, datatype, name }).then(() => setActiveLayer(`${layer}/${datatype}`))}
                onDelete={(key) => run('layer_delete', { key }, { say: (n) => `Deleted layer ${key} (${n} shapes)` })}
                onMeta={(key, fields) => run('layer_meta', { key, ...fields }, { say: `Saved the metadata of layer ${key}` })}
                onRenumber={(key, layer, datatype) => run('layer_renumber', { key, layer, datatype }).then((k) => k && setActiveLayer(k))} />
            ) : (
              <CellsPanel cells={doc.cells} active={cell} onOpen={openCell} busy={busy}
                onAdd={(name) => run('cell_add', { name })}
                onRename={(name, nw) => run('cell_rename', { name, new: nw }).then((k) => k && setCell(k))}
                onDelete={(name) => run('cell_delete', { name }, { refit: true })} />
            )}
          </aside>

          <section className="gf-center">
            <div className="gf-tools" role="toolbar" aria-label="Tools">
              {TOOLS.map((t) => (
                <button key={t.id} type="button" className={'gf-btn' + (tool === t.id ? ' on' : '')} aria-pressed={tool === t.id}
                  onClick={() => setTool(t.id)} title={t.hint}>
                  <t.icon size={14} /> {t.label}
                </button>
              ))}
              <span className="gf-sep" />
              <label className="gf-inline">Grid
                <input className="gf-in narrow" type="number" min="0" step="any" value={grid} onChange={(e) => setGrid(e.target.value)} aria-label="Snap grid (um)" />
              </label>
              <button type="button" className="gf-btn" onClick={() => requestFit(view?.bbox)}><Maximize size={14} /> Fit</button>
            </div>
            <div className="gf-options">
              {tool === 'path' && (
                <label className="gf-inline">Width (um)
                  <input className="gf-in narrow" type="number" min="0" step="any" value={pathWidth} onChange={(e) => setPathWidth(e.target.value)} aria-label="Path width (um)" />
                </label>
              )}
              {tool === 'text' && (
                <>
                  <label className="gf-inline">Text
                    <input className="gf-in" value={text.string} onChange={(e) => setText({ ...text, string: e.target.value })} aria-label="Label text" />
                  </label>
                  <label className="gf-inline">Size (um)
                    <input className="gf-in narrow" type="number" min="0" step="any" value={text.size} onChange={(e) => setText({ ...text, size: e.target.value })} aria-label="Label size (um)" />
                  </label>
                </>
              )}
              {tool === 'instance' && (
                <>
                  <label className="gf-inline">Cell
                    <select className="gf-in" value={place.cell} onChange={(e) => setPlace({ ...place, cell: e.target.value })} aria-label="Cell to place">
                      <option value="">(choose)</option>
                      {doc.cells.filter((c) => c.name !== cell).map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                    </select>
                  </label>
                  <label className="gf-inline">Rotation
                    <select className="gf-in" value={place.rot} onChange={(e) => setPlace({ ...place, rot: e.target.value })} aria-label="Rotation">
                      {[0, 90, 180, 270].map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </label>
                  <label className="gf-check"><input type="checkbox" checked={place.mirror} onChange={(e) => setPlace({ ...place, mirror: e.target.checked })} /> Mirror</label>
                </>
              )}
              {tool === 'junction' && (
                <span className="muted">{jjDraft
                  ? 'Drag the handles, or use the edit tools on the right; Add to layout draws it'
                  : `Click in a gap between metal edges (${jj.metal || baseMetalOf(layers) || 'choose the base metal'}): the template is shown there`}</span>
              )}
              {['rect', 'polygon', 'path', 'text'].includes(tool) && (
                <span className="muted">Drawing on layer <b>{activeLayer || '(none - pick one)'}</b></span>
              )}
            </div>
            <GdsCanvas view={view} layers={layers} visible={visible} selection={selection} tool={tool} grid={Number(grid) || 0} fit={fit}
              pathWidth={Number(pathWidth) || 1} onSelect={setSelection} onCursor={cursor.set} dashed={dashed}
              overlay={jjOverlay} onOverlay={onOverlay}
              markers={drcMarkers} focusMarker={focusMarker}
              onMove={(dx, dy, copy) => transform({ dx, dy, copy })} onDraw={onDraw} onPlace={onPlace} onDelete={remove} />
            <footer className="gf-status">
              <span data-testid="gds-cell">Cell <b>{cell}</b></span>
              <CursorReadout store={cursor} />
              {view?.truncated && <span className="gf-warn">Large layout: only the first shapes are drawn</span>}
              {note && <span className="muted">{note}</span>}
            </footer>
          </section>

          <aside className="gf-side">
            {tool === 'junction' && (
              <JunctionPanel jj={{ ...jj, metal: jj.metal || baseMetalOf(layers) }} layers={layers} templates={jjTemplates} onChange={setJj}
                draft={jjDraft} busy={busy} onDraft={(patch) => setJjDraft({ ...jjDraft, ...patch })} onSetting={onJjSetting}
                onAdd={jjAdd} onCancel={() => setJjDraft(null)}
                onPart={(kind, id, field, v) => jjEdited(setPart(jjDraft.spec, kind, id, field, v))}
                onDeletePart={(key) => jjEdited(deletePart(jjDraft.spec, key), { selected: null })}
                onFlip={(id) => jjEdited(flipJunction(jjDraft.spec, id))}
                circuits={(doc?.circuits || []).filter((c) => c.cell === cell)} onEdit={jjEdit}
                onDelete={(c) => run('circuit_delete', { circuit_id: c.id }, { keepSelection: true, say: `Deleted ${c.name}` })}
                onZoom={(c) => c.bbox && requestFit(c.bbox)} />
            )}
            <SelectionPanel view={view} selection={selection} busy={busy} onTransform={transform} onDelete={remove}
              onFlatten={() => run('flatten', { cell_name: cell, items: selection })}
              onZoom={() => requestFit(selectionBox(view || {}, selection))} />
            <BooleanPanel layers={layers} busy={busy}
              onRun={(p) => run('boolean', { cell_name: cell, ...p }, { say: booleanNote(p.target) })} />
            <CornerCutoutPanel corner={foundry?.library?.chip_corner} layers={layers} busy={busy}
              onRun={(p) => run('corner_cutout', { cell_name: cell, ...p }, { refit: false, say: cutoutNote(p) })} />
            <DrcPanel drc={drc} cell={cell} focused={focusMarker} onFocus={focusViolation} />
            <DrcFixList list={drcFix.list} markers={drcFix.markers} focused={focusMarker} onFocus={focusViolation}
              onRestart={drcFix.restart} onWaive={drcFix.waive} onUnwaive={drcFix.unwaive}
              unsaved={!doc?.path && Boolean(drc.result)} error={drcFix.error} what="layout" />
          </aside>
        </div>
      )}
    </div>
  )
}
