import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Box, Eraser, FileCode, FileInput, FileUp, FlaskConical, Focus, FolderX, Info, Loader2, Redo2, RotateCw, Undo2, X } from 'lucide-react'
import { api } from '../api/client.js'
import { MEASURED, templateMissing } from '../utils/junctionCircuit.js'
import { apiErrorText } from '../api/errors.js'
import { designContext, flushSettings, forgetSettings, loadSettings, normalizeSettings, saveSettings, stackOf } from '../sim/simSettings.js'
import GdsImportDialog from '../components/GdsImportDialog.jsx'
import StatesPanel from '../components/StatesPanel.jsx'
import DesignViewer from '../components/DesignViewer.jsx'
import { createStore, useStoreValue } from '../utils/smallStore.js'
import JunctionPanel from '../components/JunctionPanel.jsx'
import OpenEndsPanel from '../components/OpenEndsPanel.jsx'
import PortsPanel from '../components/PortsPanel.jsx'
import MeshPanel from '../components/MeshPanel.jsx'
import { isShapeMode } from '../utils/modes.js'
import OptionsTree from '../components/OptionsTree.jsx'
import RegionPanel from '../components/RegionPanel.jsx'
import ShapeSelection from '../components/ShapeSelection.jsx'
import SimSettings from '../components/SimSettings.jsx'
import designState, { persistDesignState } from '../state/designState.js'
import { boundsOfShapes } from '../utils/geometry.js'
import { onChanged } from '../workspace/workspace.js'
import './Design.css'

// Simulate tab: load a Qiskit Metal design script, draw the design it builds, and set up what is simulated. The page
// edits the design's lists (ground merges, junctions, open ends, ports, fine-mesh rules, the simulation region) through
// the backend, which keeps them next to the loaded script. The simulation settings live in SimSettings.

// Millimeters per design unit. The cross-section line is stored in mm.
const MM_PER_UNIT = { m: 1000, cm: 10, mm: 1, um: 1e-3, nm: 1e-6 }

// One shared empty list, so an absent list does not change identity on every render.
const NO_RULES = []
// A stack's region keeps its bumps and leaves its hardstops out by default (backend region.py FIXTURE_DEFAULTS).
const REGION_FIXTURES = { bumps: true, hardstops: false }
// Shape ids from here up are virtual (open-end gaps, junction wires). Matches backend virtual_shapes.BASE_ID.
const VIRTUAL_ID_BASE = 1_000_000
// The elapsed-time counter ticks this often (ms) but only re-renders when the whole second changes.
const ELAPSED_TICK_MS = 250
// Width (um) a lumped port drawn with the line tool starts with.
const NEW_LUMPED_PORT_WIDTH_UM = 10

const CATEGORY_TOGGLES = [
  { key: 'ground', label: 'Ground plane' },
  { key: 'metal', label: 'Metal' },
  { key: 'cutouts', label: 'Cutout outlines' },
  { key: 'junctions', label: 'Junctions' },
  { key: 'helpers', label: 'Helpers' },
  { key: 'chips', label: 'Chip outline' },
  { key: 'bumps', label: 'Bumps & hardstops', stack: true },
  { key: 'underbumps', label: 'Underbumps', stack: true },
]

function fileName(path) {
  return path ? path.split(/[\\/]/).pop() : ''
}

function uniqueName(prefix, taken) {
  let n = 1
  while (taken.has(`${prefix}${n}`)) n++
  return `${prefix}${n}`
}

/** The first free id and name for a new entry of `list` (ports, wires, junction points, open ends). */
function freshIdAndName(list, idPrefix, namePrefix) {
  return {
    id: uniqueName(idPrefix, new Set(list.map((x) => x.id))),
    name: uniqueName(namePrefix, new Set(list.map((x) => x.name))),
  }
}

/** A region extension of zero on every side, as a fresh object. */
function zeroExtend() {
  return { left: 0, right: 0, top: 0, bottom: 0 }
}

/** The viewer's tooltip on its Fine mesh button. */
function fineMeshHintFor(meshBusy, selectionCount, mode) {
  if (meshBusy) return 'Sizing the mesh from the geometry...'
  if (selectionCount === 0) {
    return 'Select metal (Metal or Object mode), gaps (Gap mode) or ports and junctions (Port mode) first'
  }
  if (mode === 'portobj') return 'Fine mesh the selected ports / junctions'
  if (mode === 'gap') return 'Fine mesh the selected gaps'
  return 'Fine mesh the selected metal'
}

/**
 * The region outline the viewer draws over the design.
 *
 * On the base a cut is made in, only the picked piece shows. On the full chip, a picked piece that differs from the
 * applied one shows alone; otherwise the applied region shows with its outer box. Nothing shows while a piece is being
 * picked or when the viewer already shows the region itself.
 */
function regionOverlayFor({ onCutBase, showFull, pickPiece, pieceRect, regionMethod, region }) {
  if (onCutBase) {
    if (pickPiece || !pieceRect) return null
    return { inner: pieceRect }
  }
  if (!showFull || pickPiece) return null
  if (regionMethod === 'cut' && pieceRect && pieceRect !== region?.inner) return { inner: pieceRect }
  if (region) return { inner: region.inner, outer: region.outer }
  return null
}

/**
 * The band the viewer highlights in green for the fine-mesh rule under the pointer.
 *
 * It shows for the rule as a whole and for one of its band joins ('^k'). A gap rule shows its gap, unless it has cut
 * regions: their cyan shading already shows the gap, and green over them would hide it.
 */
function highlightBandFor(subKey, rule, highlightPieces) {
  if (subKey !== undefined && !subKey?.startsWith('^')) return null
  if (rule?.kind === 'gap') {
    if (highlightPieces) return null
    return rule.gap_preview ?? null
  }
  return rule?.band_preview ?? null
}

/**
 * The side panel's Display section.
 *
 * It chooses which categories are drawn and, for a chip stack or a design with several layers, which chips and layers
 * are shown. A hidden chip's metal is drawn as the viewer's x-ray outline.
 *
 * @param {object} props.design the design as simulated
 * @param {object|null} props.stack the chip stack, or null for a single chip
 * @param {object} props.visibility the viewer's visibility flags and `hiddenLayers`
 * @param {Function} props.setVisibility state setter for `visibility`
 * @param {number[]} props.xrayLayers hidden layers that belong to a stack chip
 */
function DisplaySection({ design, stack, visibility, setVisibility, xrayLayers }) {
  const chipLayers = (chip) => Object.values(chip.layers ?? {}).map(Number).filter((l) => design.layers.includes(l))
  function setChipShown(chip, shown) {
    const mine = chipLayers(chip)
    setVisibility((v) => ({
      ...v,
      hiddenLayers: shown ? v.hiddenLayers.filter((l) => !mine.includes(l)) : [...new Set([...v.hiddenLayers, ...mine])],
    }))
  }
  function showOnlyChip(chip) {
    const mine = chipLayers(chip)
    setVisibility((v) => ({ ...v, hiddenLayers: design.layers.filter((l) => !mine.includes(l)) }))
  }
  function toggleLayer(layer) {
    setVisibility((v) => ({
      ...v,
      hiddenLayers: v.hiddenLayers.includes(layer) ? v.hiddenLayers.filter((l) => l !== layer) : [...v.hiddenLayers, layer],
    }))
  }

  return (
    <section data-tour="sim-display">
      <h3>Display</h3>
      <div className="toggle-list">
        {CATEGORY_TOGGLES.filter((t) => !t.stack || stack).map((t) => (
          <label key={t.key} className="toggle">
            <input
              type="checkbox"
              checked={visibility[t.key]}
              onChange={() => setVisibility((v) => ({ ...v, [t.key]: !v[t.key] }))}
            />
            <span className={`swatch swatch-${t.key}`} />
            {t.label}
          </label>
        ))}
      </div>
      {stack && (
        <div className="toggle-list chip-toggles" aria-label="Chips">
          {stack.chips.map((c) => {
            const mine = chipLayers(c)
            const shown = mine.some((l) => !visibility.hiddenLayers.includes(l))
            return (
              <div key={c.id} className="chip-toggle">
                <label className="toggle">
                  <input type="checkbox" checked={shown} disabled={!mine.length} onChange={() => setChipShown(c, !shown)} />
                  {c.label} · {c.flipped ? 'face down' : 'face up'}
                </label>
                <button type="button" className="btn btn-small" onClick={() => showOnlyChip(c)} disabled={!mine.length}
                  title={`Show ${c.label} alone (the others as an x-ray outline): its metal is what the tools pick`}>
                  Only
                </button>
                {mine.length > 1 && (
                  <div className="toggle-list layer-toggles">
                    {mine.map((layer) => (
                      <label key={layer} className="toggle">
                        <input type="checkbox" checked={!visibility.hiddenLayers.includes(layer)} onChange={() => toggleLayer(layer)} />
                        Layer {layer}
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
          {xrayLayers.length > 0 && <p className="muted chip-xray-hint">Hidden chips show as an x-ray outline.</p>}
        </div>
      )}
      {!stack && design.layers.length > 1 && (
        <div className="toggle-list layer-toggles">
          {design.layers.map((layer) => (
            <label key={layer} className="toggle">
              <input type="checkbox" checked={!visibility.hiddenLayers.includes(layer)} onChange={() => toggleLayer(layer)} />
              Layer {layer}
            </label>
          ))}
        </div>
      )}
    </section>
  )
}

/**
 * The design viewer, reading the hovered component from the hover store.
 *
 * Reading the store here instead of in Design means a hover re-renders the viewer, not the whole page.
 *
 * @param {object} props.hoverStore small store holding the hovered component's name
 * @param {...object} props the remaining props go to DesignViewer unchanged
 */
function HoverViewer({ hoverStore, ...props }) {
  const hovered = useStoreValue(hoverStore)
  return <DesignViewer {...props} hovered={hovered} onHover={hoverStore.set} />
}

/**
 * One row of the component list.
 *
 * It re-renders on a hover only when it becomes, or stops being, the hovered row.
 *
 * @param {object} props.c the component (name, class_name)
 * @param {object} props.hoverStore small store holding the hovered component's name
 * @param {boolean} props.selected whether the row is drawn as selected
 * @param {Function} props.onClick click handler, given the event
 * @param {Function} props.onDoubleClick double-click handler
 */
function ComponentRow({ c, hoverStore, selected, onClick, onDoubleClick }) {
  const hovered = useStoreValue(hoverStore, (h) => h === c.name)
  return (
    <li>
      <button
        type="button"
        data-name={c.name}
        className={'component-item' + (selected ? ' selected' : '') + (hovered ? ' hovered' : '')}
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        onMouseEnter={() => hoverStore.set(c.name)}
        onMouseLeave={() => hoverStore.set(null)}
      >
        <span className="component-name">{c.name}</span>
        <span className="component-class">{c.class_name}</span>
      </button>
    </li>
  )
}

/**
 * The Simulate page.
 *
 * It loads a design script, shows the design in the viewer, and holds the editing state for the simulation setup:
 * selections, the simulation region, junctions, open ends, ports, fine-mesh rules and saved states. Module state in
 * `designState` keeps the loaded result and the selections across page visits.
 *
 * @returns {JSX.Element}
 */
export default function Design() {
  const [result, setResult] = useState(designState.result)
  // The Design tab's File > Export GDS sends its design here to be written to GDS once, as Simulate's Export GDS does.
  const [exportReq, setExportReq] = useState(() => {
    const asked = designState.exportGds ? 1 : 0
    designState.exportGds = false
    return asked
  })
  const [failure, setFailure] = useState(null) // the last failed load result (ok: false)
  const [requestError, setRequestError] = useState(null)
  const [busy, setBusy] = useState(null) // null | 'picking' | 'loading'
  const [loadingPath, setLoadingPath] = useState(null)
  const [gdsImportOpen, setGdsImportOpen] = useState(false) // the Import GDS dialog, which recreates a GDS file as a script
  const [visibility, setVisibility] = useState(designState.visibility)
  const [selected, setSelected] = useState(designState.selected)
  // The component under the pointer, in the viewer or the list. It is a store so that a hover re-renders the viewer
  // and two list rows, not the page.
  const hoverStore = useMemo(() => createStore(null), [])
  const [focus, setFocus] = useState(null)
  const [filter, setFilter] = useState('')
  const [elapsed, setElapsed] = useState(0)
  // Drawing the cross-section line (mode 'xsec') is not kept across visits.
  const [mode, setMode] = useState(designState.mode === 'xsec' ? 'component' : designState.mode)
  const [selectedShapes, setSelectedShapes] = useState(designState.selectedShapes)
  // Port mode: wave ports, lumped ports and junctions picked for Fine mesh, as 'port:<id>' or 'jj:<id>'.
  const [selectedPortObjs, setSelectedPortObjs] = useState(designState.selectedPortObjs)
  const [editBusy, setEditBusy] = useState(null) // null | 'unite' | 'subtract' | 'ground' | 'undo' | 'redo'
  const [editError, setEditError] = useState(null)
  const [dismissedNotice, setDismissedNotice] = useState(null)
  // Object-mode multi-select (Ctrl/Shift+click). `selected` is the last one clicked and drives the options inspector.
  const [selectedComps, setSelectedComps] = useState(designState.selectedComps)

  // The simulation region being edited.
  const [regionView, setRegionView] = useState('region') // 'region' | 'full'
  const [regionMethod, setRegionMethod] = useState(result?.region?.method || 'objects')
  const [cuts, setCuts] = useState(result?.region?.cuts || { x: [], y: [] })
  const [pieceRect, setPieceRect] = useState(result?.region?.method === 'cut' ? result.region.inner : null)
  const [pickPiece, setPickPiece] = useState(false)
  const [extend, setExtend] = useState(result?.region?.extend || zeroExtend())
  // For a chip stack: whether the region keeps its bumps and hardstops (backend region.py FIXTURE_DEFAULTS).
  const [regionFixtures, setRegionFixtures] = useState(result?.region?.fixtures || REGION_FIXTURES)
  const [regionBusy, setRegionBusy] = useState(false)
  const [regionError, setRegionError] = useState(null)
  // Where cut lines are drawn: inside the applied objects region (that region), across the whole chip (null), or
  // inside the objects region when there is one (undefined).
  const [cutWithin, setCutWithin] = useState(undefined)
  const listRef = useRef(null)

  // `design` is what is simulated, with the region applied. The viewer shows the full chip instead while a region is
  // being edited or when asked to.
  const design = result?.design ?? null
  const region = result?.region ?? null
  // The objects region a cut can be made in: the one applied, or the one an applied cut was made in.
  let objectsRegion = region?.within ?? null
  if (region?.method === 'objects') {
    objectsRegion = { method: 'objects', components: region.components, extend: region.extend }
    if (region.fixtures) objectsRegion.fixtures = region.fixtures
  }
  const cutIn = cutWithin === undefined ? objectsRegion : cutWithin
  // That region as drawn: the design simulated now, or the one the applied cut was made in.
  let cutBase = null
  if (cutIn) cutBase = region?.method === 'objects' ? design : (result?.region_base ?? null)
  const editingCut = mode === 'cut' || (regionMethod === 'cut' && pickPiece)
  const onCutBase = editingCut && !!cutBase
  const showFull = !onCutBase && (!region || regionView === 'full' || mode === 'cut' || pickPiece)
  let baseView = design
  if (onCutBase) baseView = cutBase
  else if (showFull) baseView = result?.full_design ?? design
  // Open-end gaps and junction wires come as extra virtual shapes (backend virtual_shapes.py), so the Gap and Metal
  // tools can pick them and Fine mesh can rule them like any shape.
  const viewDesign = useMemo(
    () => (baseView?.virtual_shapes?.length ? { ...baseView, shapes: [...baseView.shapes, ...baseView.virtual_shapes] } : baseView),
    [baseView],
  )
  // Junction wiring is edited on the whole chip, since the region view shows a clipped copy. Edits always start from
  // the full design's lists.
  const fullDesign = result?.full_design ?? design
  const jjWires = fullDesign?.jj_wires ?? []
  const jjPoints = fullDesign?.jj_points ?? []
  const jjCircuits = fullDesign?.jj_circuits ?? NO_RULES
  const [circuitTemplate, setCircuitTemplate] = useState('single')
  const [circuitAngle, setCircuitAngle] = useState(0)
  // No size is filled in: the next junction circuit's template settings ({ template: { name: value } }), the width of the
  // next junction wire and the length of the next junction point are the user's, empty until set
  const [circuitSettings, setCircuitSettings] = useState({})
  const [jjNew, setJjNew] = useState({ width_um: null, length_um: null })
  const [jjTemplates, setJjTemplates] = useState(null) // the templates' setting names (backend jj_circuit.py, all empty)
  useEffect(() => {
    let live = true
    Promise.resolve(api.gdsfab?.junctionTemplates?.()).then((t) => live && t && setJjTemplates(t)).catch(() => {})
    return () => {
      live = false
    }
  }, [])
  const circuitKeys = Object.keys(jjTemplates?.[circuitTemplate]?.settings ?? {})
  const [jjTool, setJjTool] = useState('wire')
  const [jjLineFor, setJjLineFor] = useState(null) // {point, arm} of the integration line being drawn
  const [jjHighlight, setJjHighlight] = useState(null)
  const [jjBusy, setJjBusy] = useState(false)
  const [jjError, setJjError] = useState(null)
  const openEnds = fullDesign?.open_ends ?? []
  const [openHighlight, setOpenHighlight] = useState(null)
  const [openBusy, setOpenBusy] = useState(false)
  const [openError, setOpenError] = useState(null)
  // Driven-modal ports are checked against the design as simulated, so errors such as a wave port left inside the
  // model by a cut come with them.
  const ports = design?.ports ?? NO_RULES
  const [portTool, setPortTool] = useState('lumped-line')
  const [portLineFor, setPortLineFor] = useState(null) // the port (wave or lumped) whose integration line is being drawn
  const [portHighlight, setPortHighlight] = useState(null)
  const [portPinned, setPortPinned] = useState(null) // clicked in the Ports list, so it stays highlighted
  const [portBusy, setPortBusy] = useState(false)
  const [portError, setPortError] = useState(null)
  const [showSimTab, setShowSimTab] = useState(null)
  const meshRules = fullDesign?.mesh_rules ?? NO_RULES
  const [meshHighlight, setMeshHighlight] = useState(null)
  const [meshPinned, setMeshPinned] = useState(null) // the clicked fine-mesh entry, which stays highlighted
  const [meshBusy, setMeshBusy] = useState(false)
  const [meshError, setMeshError] = useState(null)

  // Re-sync the editing draft whenever the backend's region changes (fresh page load, script reload, reset). This is
  // the React pattern of adjusting state during render, so the draft never shows stale for one frame.
  const regionKey = JSON.stringify(region)
  const [syncedRegionKey, setSyncedRegionKey] = useState(regionKey)
  if (syncedRegionKey !== regionKey) {
    setSyncedRegionKey(regionKey)
    setCutWithin(undefined)
    if (region) {
      setRegionMethod(region.method)
      setExtend(region.extend)
      setRegionFixtures(region.fixtures || REGION_FIXTURES)
      if (region.method === 'cut') {
        setCuts(region.cuts)
        setPieceRect(region.inner)
      } else {
        setSelectedComps(region.components)
      }
    }
  }

  // Fresh page load: pick up whatever the backend already has loaded.
  useEffect(() => {
    if (designState.result) return undefined
    let cancelled = false
    api.design
      .current()
      .then((cur) => {
        if (!cancelled && cur) {
          designState.result = cur
          setResult(cur)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  // A connected browser tab loaded or edited the design: show it here too.
  useEffect(
    () =>
      onChanged('design', () => {
        api.design
          .current()
          .then((cur) => {
            designState.result = cur
            setResult(cur)
          })
          .catch(() => {})
      }),
    [],
  )

  useEffect(() => {
    designState.visibility = visibility
    persistDesignState()
  }, [visibility])

  useEffect(() => {
    designState.selected = selected
  }, [selected])

  useEffect(() => {
    designState.selectedShapes = selectedShapes
  }, [selectedShapes])

  useEffect(() => {
    designState.selectedComps = selectedComps
  }, [selectedComps])

  useEffect(() => {
    designState.selectedPortObjs = selectedPortObjs
  }, [selectedPortObjs])

  useEffect(() => {
    designState.mode = mode
  }, [mode])

  const running = busy === 'loading'
  useEffect(() => {
    if (!running) return undefined
    const startedAt = performance.now()
    const timer = setInterval(() => setElapsed(Math.floor((performance.now() - startedAt) / 1000)), ELAPSED_TICK_MS)
    return () => clearInterval(timer)
  }, [running])

  async function loadPath(path) {
    setElapsed(0)
    setBusy('loading')
    setLoadingPath(path)
    setRequestError(null)
    try {
      const res = await api.design.load(path)
      if (res.ok) {
        designState.result = res
        setResult(res)
        setFailure(null)
        setSelectedShapes([])
        setEditError(null)
        if (selected && !res.design.components.some((c) => c.name === selected)) setSelected(null)
      } else {
        setFailure(res)
      }
    } catch (err) {
      setRequestError(err.message)
    } finally {
      setBusy(null)
      setLoadingPath(null)
    }
  }

  async function importFile() {
    setBusy('picking')
    setRequestError(null)
    let path = null
    try {
      path = (await api.design.pickFile()).path
    } catch (err) {
      setRequestError(err.message)
    }
    setBusy(null)
    if (path) await loadPath(path)
  }

  // The bundled practice chip (what the Tutorials tab works on), loaded without a file dialog.
  async function openPractice() {
    setRequestError(null)
    try {
      await loadPath((await api.design.sample()).path)
    } catch (err) {
      setRequestError(err.message)
    }
  }

  function reload() {
    const path = failure?.script_path || result?.script_path
    if (path) loadPath(path)
  }

  // What the app keeps for the loaded design beyond the script itself. It lives only in the app, so Close and Clear
  // saved data drop it.
  function savedEdits() {
    const kept = fullDesign
    if (!kept) return []
    const merged = kept.shapes.filter((x) => x.ground).length
    const edits = []
    if (result?.can_undo) edits.push('unite/subtract edits')
    if (merged) edits.push(`${merged} shape(s) merged into ground`)
    if ((kept.jj_wires ?? []).length) edits.push(`${kept.jj_wires.length} junction wire(s) and their points`)
    if ((kept.open_ends ?? []).length) edits.push(`${kept.open_ends.length} open end(s)`)
    if ((kept.ports ?? []).length) edits.push(`${kept.ports.length} port(s)`)
    if ((kept.mesh_rules ?? []).length) edits.push(`${kept.mesh_rules.length} fine-mesh rule(s) with their cut lines`)
    if (result?.region) edits.push('the simulation region')
    return edits
  }

  // Unload the script from the app, back to the blank page. Nothing on disk is touched and AEDT is not closed. The
  // edits live only in the app, so ask before dropping them.
  async function closeDesign() {
    const edits = savedEdits()
    if (edits.length &&
        !window.confirm(`Close this design in the app? These are discarded:\n\n- ${edits.join('\n- ')}\n\n(The script file is not changed, and AEDT is not closed.)`)) {
      return
    }
    try {
      await api.design.clear()
    } catch (err) {
      setRequestError(err.message)
      return
    }
    designState.result = null
    setResult(null)
    setFailure(null)
    setRequestError(null)
    setSelected(null)
    setSelectedComps([])
    setSelectedShapes([])
    hoverStore.set(null)
    setEditError(null)
    clearCutDraft()
    setExtend(zeroExtend())
    setRegionFixtures(REGION_FIXTURES)
    setRegionError(null)
    if (mode === 'cut') setMode('component')
  }

  // Forget everything saved for this script, then load it fresh. That covers its edits (ground merges, junctions, open
  // ends, fine-mesh rules, region) and its simulation settings in this browser.
  const [settingsEpoch, setSettingsEpoch] = useState(0)
  async function clearSavedData() {
    const path = failure?.script_path || result?.script_path
    if (!path) return
    const edits = savedEdits()
    const what = [...edits, 'the simulation settings for this script (all tabs)']
    if (!window.confirm(`Clear everything saved for ${fileName(path)} and reload it fresh from the script?\n\n- ${what.join('\n- ')}\n\n(The script, GDS and AEDT files are not touched.)`)) {
      return
    }
    try {
      await api.design.clear()
    } catch (err) {
      setRequestError(err.message)
      return
    }
    forgetSettings(path)
    designState.result = null
    setResult(null)
    setSelected(null)
    setSelectedComps([])
    setSelectedShapes([])
    clearCutDraft()
    setRegionError(null)
    setMode('component')
    setSettingsEpoch((n) => n + 1) // remounts the settings panel on the defaults
    await loadPath(path)
  }

  // Saved states: the design setup and the simulation settings, stored next to the script.
  const [states, setStates] = useState([])
  const [statesBusy, setStatesBusy] = useState(null) // null | 'save' | 'load:<id>'
  const [statesError, setStatesError] = useState(null)
  const statesScript = result?.ok ? result.script_path : null
  async function refreshStates() {
    try {
      setStates(await api.design.listStates())
    } catch {
      setStates([])
    }
  }
  useEffect(() => {
    if (!statesScript) {
      setStates([])
      return
    }
    let stale = false
    api.design
      .listStates()
      .then((list) => {
        if (!stale) setStates(list)
      })
      .catch(() => {
        if (!stale) setStates([])
      })
    return () => {
      stale = true
    }
  }, [statesScript])

  async function saveState(name) {
    setStatesError(null)
    setStatesBusy('save')
    try {
      // The settings as the Simulation panel has them; it keeps them in storage.
      flushSettings()
      const path = result.script_path
      const current = loadSettings(path, designContext(design, path))
      // `_inherited` records what the design supplied, so a loaded state keeps only the values changed from it.
      const settings = { ...normalizeSettings(current), _inherited: current._inherited }
      await api.design.saveState(name, settings)
      await refreshStates()
      return true
    } catch (err) {
      setStatesError(apiErrorText(err))
      return false
    } finally {
      setStatesBusy(null)
    }
  }

  async function loadState(state) {
    const edits = savedEdits()
    if (!window.confirm(`Load the saved state "${state.name}"?\n\nIt replaces the current design setup${edits.length ? ` (${edits.join(', ')})` : ''} and the simulation settings for this script.${state.script_changed ? '\n\nThe script has changed since it was saved: you get the geometry as it was then.' : ''}`)) {
      return
    }
    setStatesError(null)
    setStatesBusy(`load:${state.id}`)
    try {
      const res = await api.design.loadState(state.id)
      flushSettings() // an edit still waiting to be stored must not be written over the loaded settings
      if (res.settings) saveSettings(res.design.script_path, res.settings)
      setSelected(null)
      setSelectedComps([])
      clearCutDraft()
      setMode('component')
      applyEdit(res.design, [])
      setSettingsEpoch((n) => n + 1) // remounts the settings panel on the loaded settings
    } catch (err) {
      setStatesError(apiErrorText(err))
    } finally {
      setStatesBusy(null)
    }
  }

  async function deleteState(state) {
    if (!window.confirm(`Delete the saved state "${state.name}"? This removes its file next to the script.`)) return
    setStatesError(null)
    try {
      await api.design.deleteState(state.id)
    } catch (err) {
      setStatesError(apiErrorText(err))
    }
    await refreshStates()
  }

  function applyEdit(res, select) {
    designState.result = res
    setResult(res)
    const full = res.full_design ?? res.design
    // Virtual shapes (open-end gaps, junction wires) are selectable too. Shapes that are gone drop out of the selection.
    const shapeIds = new Set([...full.shapes, ...(full.virtual_shapes ?? [])].map((s) => s.id))
    setSelectedShapes((cur) => (select !== undefined ? select : cur.filter((id) => shapeIds.has(id))))
    // Port objects likewise: a deleted port or junction is no longer picked.
    const portObjectKeys = new Set([
      ...(res.design.ports ?? []).map((p) => `port:${p.id}`),
      ...(full.jj_points ?? []).map((p) => `jj:${p.id}`),
      ...(full.jj_circuits ?? []).flatMap((c) => (c.junctions ?? []).map((j) => `jj:${c.id}:${j.id}`)),
    ])
    setSelectedPortObjs((cur) => (cur.every((k) => portObjectKeys.has(k)) ? cur : cur.filter((k) => portObjectKeys.has(k))))
  }

  // Send one edit of the design's lists (junctions, fine-mesh rules, open ends, ports) to the backend. Its busy flag is
  // on while it runs and its error shows when it fails. Returns true when it went through.
  async function sendEdit(setBusy, setError, request) {
    setBusy(true)
    setError(null)
    try {
      applyEdit(await request())
      return true
    } catch (err) {
      setError(apiErrorText(err))
      return false
    } finally {
      setBusy(false)
    }
  }

  async function runBoolean(op, keepTools) {
    setEditError(null)
    if (selectedShapes.some((id) => id >= VIRTUAL_ID_BASE)) {
      setEditError('Open ends and junction wires cannot be united, subtracted or merged into ground - they are edited in the Model & GDS tab.')
      return
    }
    setEditBusy(op)
    try {
      const res = await api.design.boolean(op, selectedShapes, keepTools)
      applyEdit(res, res.new_shape_id == null ? [] : [res.new_shape_id])
    } catch (err) {
      setEditError(apiErrorText(err))
    } finally {
      setEditBusy(null)
    }
  }

  async function saveJunctions(wires, points) {
    await sendEdit(setJjBusy, setJjError, () => api.design.setJunctions(wires, points))
  }

  // Junction circuits are saved as the full list, with the wires and points as they are.
  async function saveCircuits(circuits) {
    await sendEdit(setJjBusy, setJjError, () => api.design.setJunctions(jjWires, jjPoints, circuits))
  }

  // The junction circuit tool: a click in a metal gap places the chosen template there, pointing in the chosen
  // direction. The backend finds the metal edges around the click.
  async function placeCircuit(at) {
    if (jjBusy) return
    const given = circuitSettings[circuitTemplate] ?? {}
    const left = templateMissing(circuitKeys, given, MEASURED)
    if (left.length) {
      setJjError(`Set the junction circuit's settings first (Josephson junctions section): ${left.join(', ')}.`)
      return
    }
    setJjBusy(true)
    setJjError(null)
    let found
    try {
      found = await api.design.fitCircuit(circuitTemplate, at, circuitAngle, given)
    } catch (err) {
      setJjError(apiErrorText(err))
      setJjBusy(false)
      return
    }
    setJjBusy(false)
    const { id, name } = freshIdAndName(jjCircuits, 'c', 'SQ')
    await saveCircuits([...jjCircuits, { ...found, id, name, simulate: true, source: 'drawn' }])
  }

  // What Fine mesh acts on: the picked port objects (Port mode), the selected shapes (Metal and Gap modes), or all metal
  // of the selected components (Object mode).
  const meshSelection = (() => {
    if (!viewDesign) return []
    if (mode === 'portobj') return selectedPortObjs
    if (isShapeMode(mode)) return selectedShapes
    const comps = new Set(selectedComps)
    return viewDesign.shapes
      .filter((s) => comps.has(s.component) && !s.subtract && !s.helper && s.kind !== 'junction' && s.polygons.length)
      .map((s) => s.id)
  })()

  const fineMeshHint = fineMeshHintFor(meshBusy, meshSelection.length, mode)

  async function saveMeshRules(rules) {
    await sendEdit(setMeshBusy, setMeshError, () => api.design.setMeshRules(rules))
  }

  // The cross-section line of the Q2D or Palace mode analysis (viewer mode 'xsec'). The Model & GDS settings hold it in
  // mm; the viewer draws and edits it in the design's units.
  const [xsecMm, setXsecMm] = useState(null) // [[x, y], [x, y]] in mm, as the settings hold it
  // The simulation the settings will build. Driven Terminal's wave ports have no integration line.
  const [buildSimKey, setBuildSimKey] = useState(null)
  const [open3d, setOpen3d] = useState(0) // counts clicks on the viewer's 3D model button; each asks SimSettings to open it
  const terminal = buildSimKey === 'driventerminal'
  const [xsecSet, setXsecSet] = useState(null) // {n, line}: a line drawn in the viewer, on its way into the settings
  const mmPerUnit = MM_PER_UNIT[design?.units || 'mm'] ?? 1
  const xsecView = useMemo(
    () => (xsecMm ? xsecMm.map(([x, y]) => [x / mmPerUnit, y / mmPerUnit]) : null),
    [xsecMm, mmPerUnit],
  )
  function toggleXsec() {
    setMode((m) => (m === 'xsec' ? 'component' : 'xsec'))
  }
  function setCrossSection(a, b) {
    setXsecSet((cur) => ({ n: (cur?.n ?? 0) + 1, line: [a, b].map(([x, y]) => [x * mmPerUnit, y * mmPerUnit]) }))
    setMode('component')
  }

  // Drawing cut lines for one fine-mesh rule (viewer mode 'meshcut').
  const [meshCutRule, setMeshCutRule] = useState(null)
  const meshCutRuleObj = mode === 'meshcut' ? meshRules.find((r) => r.id === meshCutRule) : null
  useEffect(() => {
    if (mode === 'meshcut' && !meshCutRuleObj) setMode('component') // the rule was deleted
  }, [mode, meshCutRuleObj])

  function toggleMeshCut(ruleId) {
    if (mode === 'meshcut' && meshCutRule === ruleId) {
      setMode('component')
      return
    }
    setMeshCutRule(ruleId)
    setMode('meshcut')
  }

  // Picking the edges that a rule's band inside the metal leaves out (viewer mode 'bandedge').
  const [bandEdgeRule, setBandEdgeRule] = useState(null)
  const bandEdgeRuleObj = mode === 'bandedge' ? meshRules.find((r) => r.id === bandEdgeRule) : null
  useEffect(() => {
    if (mode === 'bandedge' && !bandEdgeRuleObj) setMode('component') // the rule was deleted
  }, [mode, bandEdgeRuleObj])
  function toggleBandEdges(ruleId) {
    if (mode === 'bandedge' && bandEdgeRule === ruleId) {
      setMode('component')
      return
    }
    setBandEdgeRule(ruleId)
    setMode('bandedge')
  }
  // A clicked metal edge toggles between left out of the band and back in. A clicked cut line, which has no band by
  // default, toggles the band running along it.
  function pickBandEdge(edge, source) {
    const rule = bandEdgeRuleObj
    if (!rule) return
    const field = source === 'cut' ? 'metal_band_include' : 'metal_band_exclude'
    const list = rule[field] ?? []
    // Two edge ends match within a millionth of the design's size.
    const [x0, y0, x1, y1] = viewDesign?.bounds ?? [0, 0, 1, 1]
    const tolerance = 1e-6 * Math.max(x1 - x0, y1 - y0, 1e-9)
    const same = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tolerance
    const index = list.findIndex(([a, b]) => (same(a, edge[0]) && same(b, edge[1])) || (same(a, edge[1]) && same(b, edge[0])))
    const next = index >= 0 ? list.filter((_, j) => j !== index) : [...list, [edge[0], edge[1]]]
    saveMeshRules(meshRules.map((r) => (r.id === rule.id ? { ...r, [field]: next } : r)))
  }

  function addMeshCut(points) {
    saveMeshRules(meshRules.map((r) => (r.id === meshCutRule ? { ...r, cuts: [...(r.cuts ?? []), points] } : r)))
  }

  async function addMeshRule() {
    setMeshError(null)
    setMeshBusy(true) // sizing the mesh from the geometry takes a moment
    let proposed
    try {
      // One rule per metal body in the selection, or per port object, each sized on its own.
      if (mode === 'portobj') {
        // 'port:<id>' and 'jj:<id>' keys become [kind, id] pairs. A circuit junction's id holds a colon of its own.
        const objects = selectedPortObjs.map((k) => [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)])
        proposed = await api.design.proposeMeshRule([], objects)
      } else {
        proposed = await api.design.proposeMeshRule(meshSelection)
      }
    } catch (err) {
      setMeshError(apiErrorText(err))
      setMeshBusy(false)
      return
    }
    // A body that already has a rule keeps it; the user edits that one instead. The key includes the kind, because a
    // gap rule and a metal rule may name the same element.
    const kindOf = (rule) => {
      if (rule.kind === 'gap' || rule.kind === 'port') return rule.kind
      return 'metal'
    }
    const has = new Set(meshRules.flatMap((r) => r.shapes.map(([c, e]) => `${kindOf(r)}\u0000${c}\u0000${e}`)))
    const ids = new Set(meshRules.map((r) => r.id))
    const names = new Set(meshRules.map((r) => r.name))
    const added = []
    for (const prop of proposed) {
      if (prop.shapes.every(([c, e]) => has.has(`${kindOf(prop)}\u0000${c}\u0000${e}`))) continue
      const id = uniqueName('m', ids)
      const name = uniqueName('mesh', names)
      ids.add(id)
      names.add(name)
      added.push({ ...prop, id, name })
    }
    if (!added.length) {
      setMeshError('The selection already has fine-mesh rules - edit them in the Fine mesh list.')
      setMeshBusy(false)
      return
    }
    await saveMeshRules([...meshRules, ...added])
  }

  // The fine-mesh item under the pointer, as a key: a rule ('id'), one of its width classes ('id#k'), one region
  // ('id@n'), one band division ('id>k'), one cut line ('id~n'), one band join ('id^k') or its band inside the metal
  // ('id<...'). While cuts are drawn, that rule's regions show.
  const hlKey = meshHighlight ?? meshPinned ?? (meshCutRuleObj ? meshCutRuleObj.id : '')
  const [meshHlRule, meshHlSub] = hlKey.split(/(?=[#@~>^<])/)
  // The rule's previews (gap, band, pieces) as shown: on the region when the viewer shows the region, else on the
  // whole chip.
  const meshHlRuleObj = (viewDesign?.mesh_rules ?? meshRules).find((r) => r.id === meshHlRule) ?? meshRules.find((r) => r.id === meshHlRule)
  const meshHighlightPieces = useMemo(() => {
    if (!meshHlRuleObj?.pieces_preview?.length) return null
    // While its band inside the metal shows, region shading over it would bury the strips' magenta.
    if (meshHlSub?.startsWith('<')) return null
    const widthClass = meshHlSub?.startsWith('#') ? Number(meshHlSub.slice(1)) : null
    const onlyRegion = meshHlSub?.startsWith('@') ? Number(meshHlSub.slice(1)) : null
    // A gap rule's regions get their own light shading, never the metal's greens, and are told apart by position.
    const gap = meshHlRuleObj.kind === 'gap'
    const isActive = (piece, n) => {
      if (widthClass !== null) return piece.k === widthClass
      if (onlyRegion !== null) return n === onlyRegion
      return true
    }
    return meshHlRuleObj.pieces_preview.map((p, n) => ({
      polygons: p.polygons,
      k: gap ? n : (p.k ?? n),
      gap,
      active: isActive(p, n),
    }))
  }, [meshHlRuleObj, meshHlSub])
  // The Fine mesh list's "Show all" switches. Outer ground bands: the band of every rule that has one, drawn as shown
  // (on the region when the region is shown). Inner metal bands: every band inside a metal, in magenta. Gap bands:
  // every band inside a gap, in orange.
  const [showAllBands, setShowAllBands] = useState(false)
  const [showAllInner, setShowAllInner] = useState(false)
  const [showAllGap, setShowAllGap] = useState(false)
  const allBands = useMemo(() => {
    if (!showAllBands && !showAllInner && !showAllGap) return null
    const bands = []
    for (const rule of viewDesign?.mesh_rules ?? meshRules) {
      if (rule.kind === 'port') continue
      if (showAllBands && rule.kind !== 'gap' && rule.band) {
        // A band of several divisions is drawn division by division.
        const steps = rule.band_steps_preview?.length > 1 ? rule.band_steps_preview : null
        if (steps) steps.forEach((division, k) => bands.push({ key: `${rule.id}>${k}`, polygons: division.polygons ?? [], k }))
        else if (rule.band_preview?.length) bands.push({ key: rule.id, polygons: rule.band_preview, k: 0 })
      }
      const showInside = rule.kind === 'gap' ? showAllGap : showAllInner
      if (showInside) {
        ;(rule.metal_band_preview ?? []).forEach((strip, i) =>
          bands.push({
            key: `${rule.id}<${strip.owner ?? 'rule'}:${strip.k ?? i}`,
            polygons: strip.polygons ?? [],
            k: strip.k ?? i,
            metal: true,
            gap: rule.kind === 'gap',
          }))
      }
    }
    return bands
  }, [showAllBands, showAllInner, showAllGap, viewDesign, meshRules])
  const meshBandSteps = useMemo(() => {
    // The band inside the metal. '<' shows every strip, '<k' division k of the rule's band, and '<n:k' division k of
    // region n's own band.
    if (meshHlSub?.startsWith('<')) {
      const strips = meshHlRuleObj?.metal_band_preview ?? []
      const rest = meshHlSub.slice(1)
      let owner = 'rule'
      let k = rest === '' ? null : Number(rest)
      if (rest.includes(':')) {
        owner = Number(rest.split(':')[0])
        k = Number(rest.split(':')[1])
      }
      // A strip without owner or k belongs to the rule, and its division is its
      // position.
      const pick = (strip, i) => rest === '' || ((strip.owner ?? 'rule') === owner && (strip.k ?? i) === k)
      // `metal` strips are drawn in their own color, apart from the green of the selection and the ground band. A gap
      // rule's band, inside the gap, is orange to set it apart from the metal's magenta.
      const gap = meshHlRuleObj?.kind === 'gap'
      if (!strips.length) return null
      return strips.map((strip, i) => ({ polygons: strip.polygons, k: strip.k ?? i, active: pick(strip, i), metal: true, gap }))
    }
    // A ground band of several divisions is drawn division by division: all of them, or the one hovered ('>k').
    const steps = meshHlRuleObj?.band_steps_preview
    if (!steps || steps.length < 2 || meshHlSub?.startsWith('#') || meshHlSub?.startsWith('@') || meshHlSub?.startsWith('~')) return null
    const onlyDivision = meshHlSub?.startsWith('>') ? Number(meshHlSub.slice(1)) : null
    return steps.map((division, k) => ({ polygons: division.polygons, k, active: onlyDivision === null || onlyDivision === k }))
  }, [meshHlRuleObj, meshHlSub])
  const meshHighlightIds = useMemo(() => {
    const rule = meshHlRuleObj
    if (!rule || !viewDesign || rule.pieces_preview?.length || rule.kind === 'gap' || rule.kind === 'port') return []
    // While its band inside the metal shows, green over the metal would bury the strips' color.
    if (meshHlSub?.startsWith('<')) return []
    const keys = new Set(rule.shapes.map(([c, e]) => `${c}\u0000${e}`))
    return viewDesign.shapes.filter((s) => keys.has(`${s.component}\u0000${s.element}`)).map((s) => s.id)
  }, [meshHlRuleObj, meshHlSub, viewDesign])

  // The fine-mesh window of each wave port whose port rule has one, drawn along the port.
  const portMeshWindows = useMemo(
    () => Object.fromEntries(
      meshRules.filter((r) => r.kind === 'port' && r.window_preview && r.shapes[0]?.[0] === 'port')
        .map((r) => [r.shapes[0][1], r.window_preview]),
    ),
    [meshRules],
  )

  // A port rule hovered in the Fine mesh list lights up its port or junction in the viewer.
  const ruleObj = meshHlRuleObj?.kind === 'port' ? meshHlRuleObj.shapes[0] : null
  const ruleHlPort = ruleObj?.[0] === 'port' ? ruleObj[1] : null
  const ruleHlJj = ruleObj?.[0] === 'jj' ? ruleObj[1] : null

  async function saveOpenEnds(ends) {
    await sendEdit(setOpenBusy, setOpenError, () => api.design.setOpenEnds(ends))
  }

  // Open-end tool: the backend sizes the cutout from the gap next to the picked edge. It works on the design as
  // simulated, so a region's extra ground counts.
  async function pickEdge(edge, layer) {
    setOpenError(null)
    try {
      const prop = await api.design.proposeOpenEnd(edge, layer)
      const { id, name } = freshIdAndName(openEnds, 'o', 'open')
      await saveOpenEnds([...openEnds, { ...prop, id, name }])
    } catch (err) {
      setOpenError(apiErrorText(err))
    }
  }

  async function savePorts(list) {
    // The backend recomputes the derived fields (footprint, integration line, error), so they are not sent.
    return sendEdit(setPortBusy, setPortError, () => api.design.setPorts(list.map(({ polygon: _p, line: _l, error: _e, ...rest }) => rest)))
  }

  // Lumped-line port tool: a port between the two clicked ends. While a port's integration line is being drawn (wave
  // or lumped), the two clicks set that line instead.
  function addPortLine(a, b) {
    if (portTool === 'wave-line' && portLineFor) {
      savePorts(ports.map((x) => (x.id === portLineFor ? { ...x, line_user: [a, b], ...(x.kind === 'lumped' ? { line_flip: false } : {}) } : x)))
      setPortLineFor(null)
      setPortTool(portToolOf(portLineFor))
      return
    }
    const port = { kind: 'lumped', method: 'line', a, b, width_um: NEW_LUMPED_PORT_WIDTH_UM, layer: design.layers?.[0] }
    savePorts([...ports, { ...port, ...freshIdAndName(ports, 'p', 'Port') }])
  }

  // Edge port tools: the backend extends the edge to ground (lumped) or sizes the wave port from the CPW at the edge.
  async function pickPortEdge(tool, edge, layer, at, source) {
    setPortError(null)
    try {
      const prop = await api.design.proposePort(tool === 'wave' ? 'wave' : 'edge', edge, at, layer, source)
      await savePorts([...ports, { ...prop, ...freshIdAndName(ports, 'p', 'Port') }])
    } catch (err) {
      setPortError(apiErrorText(err))
    }
  }

  // The sub-tool a port was made with, which the tool goes back to after its integration line is drawn.
  const portToolOf = (id) => (ports.find((x) => x.id === id)?.kind === 'lumped' ? 'lumped-line' : 'wave')

  function drawPortLine(id) {
    if (portLineFor === id) {
      setPortLineFor(null)
      setPortTool(portToolOf(id))
      return
    }
    setPortLineFor(id)
    setPortTool('wave-line')
    setMode('port')
  }
  useEffect(() => {
    if (portLineFor && (mode !== 'port' || portTool !== 'wave-line')) setPortLineFor(null)
  }, [mode, portTool, portLineFor])

  // The Port, Junction and Open-end tools open the settings tab that lists what they draw. For ports that is the driven
  // simulation (Driven Modal, or Driven Terminal when that is picked).
  function changeMode(m) {
    setMode(m)
    let tab = null
    if (m === 'port') tab = 'drivenmodal'
    else if (m === 'junction' || m === 'open') tab = 'model'
    if (tab) setShowSimTab((t) => ({ key: tab, n: (t?.n ?? 0) + 1 }))
  }

  function addWire(points) {
    if (!(Number(jjNew.width_um) > 0)) {
      setJjError('Set the width of new wires (µm) in the Josephson junctions section first: it is the width the wire is drawn with.')
      return false
    }
    const { id, name } = freshIdAndName(jjWires, 'w', 'wire')
    const layer = fullDesign.layers?.[0] ?? 1
    saveJunctions([...jjWires, { id, name, layer, width_um: Number(jjNew.width_um), points }], jjPoints)
    return true
  }

  // Junction integration lines: Draw on a junction (a SQUID arm) in the panel, then two clicks in the viewer. Only the
  // line's direction is used.
  function drawJjLine(pointId, arm) {
    if (jjLineFor?.point === pointId && jjLineFor?.arm === arm) {
      setJjLineFor(null)
      setJjTool('point')
      return
    }
    setJjLineFor({ point: pointId, arm })
    setJjTool('line')
    setMode('junction')
  }

  function addJjLine(a, b) {
    if (!jjLineFor) return
    const { point, arm } = jjLineFor
    saveJunctions(jjWires, jjPoints.map((p) => {
      if (p.id !== point) return p
      const lines = [...(p.lines_user ?? [])]
      while (lines.length <= arm) lines.push(null)
      lines[arm] = [a, b]
      return { ...p, lines_user: lines }
    }))
    setJjLineFor(null)
    setJjTool('point')
  }
  useEffect(() => {
    if (jjLineFor && (mode !== 'junction' || jjTool !== 'line')) setJjLineFor(null)
  }, [mode, jjTool, jjLineFor])

  function addPoint(wireId, pos) {
    if (!(Number(jjNew.length_um) > 0)) {
      setJjError('Set the length of new junctions (µm) in the Josephson junctions section first: it is the gap the junction cuts in its wire.')
      return
    }
    const { id, name } = freshIdAndName(jjPoints, 'p', 'JJ')
    saveJunctions(jjWires, [...jjPoints, { id, name, wire: wireId, pos, length_um: Number(jjNew.length_um) }])
    setJjTool('point')
  }

  async function step(which) {
    if (editBusy || busy || !result) return
    if (which === 'undo' ? !result.can_undo : !result.can_redo) return
    setEditBusy(which)
    setEditError(null)
    try {
      applyEdit(await api.design[which]())
    } catch (err) {
      setEditError(apiErrorText(err))
    } finally {
      setEditBusy(null)
    }
  }

  // Ctrl+Z undoes a boolean edit and Ctrl+Y (or Ctrl+Shift+Z) redoes it. Text fields keep their own undo. The listener
  // is added once and calls the latest `step` through a ref.
  const stepRef = useRef(step)
  useEffect(() => {
    stepRef.current = step
  })
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return
      const key = e.key.toLowerCase()
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault()
        stepRef.current('undo')
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        e.preventDefault()
        stepRef.current('redo')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  function handleShapeClick(id, additive) {
    setEditError(null)
    if (id === null) {
      if (!additive) setSelectedShapes([])
      return
    }
    setSelectedShapes((cur) => {
      if (!additive) return [id]
      return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
    })
  }

  // Escape ends drawing mesh cuts, the cross-section, a port's or junction's integration line and picking band edges,
  // then clears every selection.
  const handleEscape = useCallback(() => {
    setMode((m) => (m === 'meshcut' || m === 'xsec' || m === 'bandedge' ? 'component' : m))
    setPortTool((t) => (t === 'wave-line' ? portToolOf(portLineFor) : t))
    setJjTool((t) => (t === 'line' ? 'point' : t))
    setSelectedShapes([])
    setSelectedPortObjs([])
    setSelected(null)
    setSelectedComps([])
    setPickPiece(false)
  }, [portLineFor, ports])

  // A Port mode click replaces the selection, Ctrl/Shift+click adds or removes one, and a click on empty space clears it.
  function handlePortObjectClick(key, additive) {
    setEditError(null)
    if (!key) {
      if (!additive) setSelectedPortObjs([])
      return
    }
    setSelectedPortObjs((cur) => {
      if (!additive) return [key]
      return cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key]
    })
  }

  function selectComponentFromList(name, e) {
    const additive = e && (e.ctrlKey || e.metaKey || e.shiftKey)
    if (mode === 'component' || !isShapeMode(mode)) {
      if (!additive && selectedComps.length === 1 && selectedComps[0] === name) handleSelect(null, false)
      else handleSelect(name, additive)
      return
    }
    const next = name === selected ? null : name
    setSelected(next)
    // In Metal/Gap mode, picking a component selects all of its shapes of that kind.
    if (next) {
      const wantGap = mode === 'gap'
      setSelectedShapes(
        viewDesign.shapes.filter((s) => s.component === next && !s.helper && s.subtract === wantGap).map((s) => s.id),
      )
    }
  }

  function handleSelect(name, additive) {
    if (!name) {
      if (!additive) {
        setSelected(null)
        setSelectedComps([])
      }
      return
    }
    if (additive) {
      // Toggling one off leaves the last remaining one inspected (none when it was the only one).
      const next = selectedComps.includes(name) ? selectedComps.filter((c) => c !== name) : [...selectedComps, name]
      setSelectedComps(next)
      setSelected(next.includes(name) ? name : (next[next.length - 1] ?? null))
    } else {
      setSelectedComps([name])
      setSelected(name)
    }
  }

  function addCut(axis, value) {
    setCuts((c) => ({ ...c, [axis]: [...c[axis], value] }))
    setPieceRect(null)
    beginCut()
  }

  // When the objects region is cut, its extra ground is already in what is cut, so none is added again unless asked.
  function beginCut() {
    if (regionMethod !== 'cut' && region?.method === 'objects' && cutIn) setExtend(zeroExtend())
    setRegionMethod('cut')
  }

  // Drop the cut lines drawn, the piece picked and any picking in progress.
  function clearCutDraft() {
    setCuts({ x: [], y: [] })
    setPieceRect(null)
    setPickPiece(false)
  }

  function chooseCutWithin(inside) {
    setCutWithin(inside ? objectsRegion : null)
    clearCutDraft()
    setExtend(inside || region?.method !== 'objects' ? zeroExtend() : region.extend)
  }

  function removeCut(axis, index) {
    setCuts((c) => ({ ...c, [axis]: c[axis].filter((_, i) => i !== index) }))
    setPieceRect(null)
  }

  async function sendRegion(spec) {
    setRegionBusy(true)
    setRegionError(null)
    try {
      const res = await api.design.setRegion(spec)
      applyEdit(res)
      setRegionView('region')
      setPickPiece(false)
      if (mode === 'cut') setMode('component')
    } catch (err) {
      setRegionError(apiErrorText(err))
    } finally {
      setRegionBusy(false)
    }
  }

  function applyRegion() {
    // The extension boxes hold text; an empty or invalid one counts as zero.
    const extendNumbers = Object.fromEntries(Object.entries(extend).map(([side, v]) => [side, Number(v) || 0]))
    const fixtures = stackFixtures ? { fixtures: regionFixtures } : {}
    if (regionMethod === 'objects') {
      sendRegion({ method: 'objects', components: selectedComps, extend: extendNumbers, ...fixtures })
    } else {
      sendRegion({ method: 'cut', rect: pieceRect, cuts, extend: extendNumbers, ...fixtures, ...(cutIn ? { within: cutIn } : {}) })
    }
  }

  function zoomToBounds(bounds) {
    setFocus({ bounds })
  }

  function zoomTo(name) {
    const bounds = boundsOfShapes(viewDesign.shapes.filter((s) => s.component === name))
    // Always a new object, so zooming to the same component twice still fires.
    if (bounds) setFocus({ bounds, name })
  }

  // A chip stack loaded as one design. DisplaySection shows or hides each chip's layers together, and a hidden chip's
  // metal is drawn as the x-ray.
  const stack = stackOf(design)
  // How many bumps and hardstops the whole stack has. The region's design has only those it keeps.
  const stackFixtures = useMemo(() => {
    const fixtures = stackOf(fullDesign)?.fixtures
    if (!fixtures) return null
    return { bumps: fixtures.filter((f) => f.kind === 'bump').length, hardstops: fixtures.filter((f) => f.kind === 'hardstop').length }
  }, [fullDesign])
  const xrayLayers = useMemo(
    () => (stack ? visibility.hiddenLayers.filter((l) => stack.chips.some((c) => Object.values(c.layers ?? {}).map(Number).includes(l))) : []),
    [stack, visibility.hiddenLayers],
  )
  // One chip of a stack loaded on its own, through its script's stack line: offer to load the whole stack.
  const wholeStack = !stack && design?.stack?.stack_script && (design.stack.chips?.length ?? 0) > 1 ? design.stack : null

  // Keep the component clicked in the canvas visible in the list.
  useEffect(() => {
    if (!selected || !listRef.current) return
    const row = listRef.current.querySelector(`[data-name="${CSS.escape(selected)}"]`)
    row?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const components = useMemo(() => {
    if (!viewDesign) return []
    const query = filter.trim().toLowerCase()
    if (!query) return viewDesign.components
    return viewDesign.components.filter((c) => c.name.toLowerCase().includes(query) || c.class_name.toLowerCase().includes(query))
  }, [viewDesign, filter])

  const selectedComp = viewDesign && selected ? viewDesign.components.find((c) => c.name === selected) : null
  const scriptPath = loadingPath || failure?.script_path || result?.script_path

  return (
    <div className="design-page">
      <header className="design-toolbar">
        <h1>Simulate</h1>
        <button type="button" className="btn btn-primary" onClick={importFile} disabled={busy !== null}>
          {busy === 'picking' ? <Loader2 size={17} className="spin" /> : <FileUp size={17} />}
          {busy === 'picking' ? 'Choose a file…' : 'Import Python file'}
        </button>
        <button type="button" className="btn" onClick={() => setGdsImportOpen(true)} disabled={busy !== null} title="Recreate a GDS file in Qiskit Metal, gdswell or gdsfactory (library components where they match, polygons elsewhere) and load it">
          <FileInput size={17} />
          Import GDS
        </button>
        <button type="button" className="btn" onClick={reload} disabled={busy !== null || !scriptPath} title="Re-run the script. Your other edits are kept; unite/subtract edits are reset.">
          <RotateCw size={17} />
          Reload
        </button>
        <button
          type="button"
          className="btn btn-icon"
          onClick={() => step('undo')}
          disabled={!result?.can_undo || editBusy !== null || busy !== null}
          title="Undo boolean operation (Ctrl+Z)"
          aria-label="Undo"
        >
          {editBusy === 'undo' ? <Loader2 size={17} className="spin" /> : <Undo2 size={17} />}
        </button>
        <button
          type="button"
          className="btn btn-icon"
          onClick={() => step('redo')}
          disabled={!result?.can_redo || editBusy !== null || busy !== null}
          title="Redo (Ctrl+Y)"
          aria-label="Redo"
        >
          {editBusy === 'redo' ? <Loader2 size={17} className="spin" /> : <Redo2 size={17} />}
        </button>
        <button
          type="button"
          className="btn"
          onClick={closeDesign}
          disabled={busy !== null || (!result && !failure)}
          title="Close this design in the app (the file is not deleted, and AEDT is not closed)"
        >
          <FolderX size={17} />
          Close
        </button>
        <button
          type="button"
          className="btn"
          onClick={clearSavedData}
          disabled={busy !== null || !scriptPath}
          title="Forget everything saved for this script (edits, fine-mesh rules, region, simulation settings) and reload it fresh"
        >
          <Eraser size={17} />
          Clear saved data
        </button>
        {scriptPath && (
          <span className="script-path" title={scriptPath}>
            <FileCode size={15} />
            {fileName(scriptPath)}
          </span>
        )}
        <span className="toolbar-status">
          {busy === 'loading' && (
            <span className="status-badge">
              <Loader2 size={14} className="spin" /> Running script… {elapsed.toFixed(0)} s
            </span>
          )}
          {busy !== 'loading' && result && !failure && (
            <span className="status-badge status-ok">
              {design.components.length} components · loaded in {result.elapsed_s?.toFixed(1)} s
            </span>
          )}
        </span>
      </header>
      <GdsImportDialog
        open={gdsImportOpen}
        save
        tool="metal"
        title="Import a GDS file"
        doneLabel="Load in Simulate"
        onClose={() => setGdsImportOpen(false)}
        onDone={(res) => {
          setGdsImportOpen(false)
          if (res?.files?.script_path) loadPath(res.files.script_path)
        }}
      />

      {requestError && (
        <div className="banner banner-error">
          <AlertTriangle size={16} /> {requestError}
          <button type="button" className="banner-close" onClick={() => setRequestError(null)} aria-label="Dismiss">
            <X size={15} />
          </button>
        </div>
      )}
      {wholeStack && !failure && (
        <div className="banner banner-info">
          <Info size={16} />
          <span>
            This is {wholeStack.chips.find((c) => c.id === wholeStack.active)?.label ?? 'one chip'} of a {wholeStack.chips.length}-chip
            stack, loaded on its own.
          </span>
          <button type="button" className="btn btn-small" onClick={() => loadPath(wholeStack.stack_script)} disabled={busy !== null}>
            Load the whole stack
          </button>
        </div>
      )}
      {result?.notice && !failure && dismissedNotice !== result.loaded_at && (
        <div className="banner banner-info">
          <Info size={16} />
          <span>{result.notice}</span>
          <button type="button" className="banner-close" onClick={() => setDismissedNotice(result.loaded_at)} aria-label="Dismiss">
            <X size={15} />
          </button>
        </div>
      )}
      {result?.warning && !failure && (
        <div className="banner banner-warn">
          <AlertTriangle size={16} />
          <span>
            The design was built, but the script raised an error afterwards: <code>{result.warning}</code>
          </span>
        </div>
      )}
      {failure && (
        <div className="load-failure">
          <div className="load-failure-head">
            <AlertTriangle size={18} />
            <strong>Could not load {fileName(failure.script_path)}</strong>
            <button type="button" className="banner-close" onClick={() => setFailure(null)} aria-label="Dismiss">
              <X size={15} />
            </button>
          </div>
          <p>{failure.error}</p>
          {failure.traceback && <pre className="code-block">{failure.traceback}</pre>}
          {failure.log && (
            <details>
              <summary>Script output</summary>
              <pre className="code-block">{failure.log}</pre>
            </details>
          )}
          {design && <p className="muted">Still showing the previously loaded design.</p>}
        </div>
      )}

      <div className="design-body">
        {design ? (
          <div className="design-main">
            <HoverViewer
              hoverStore={hoverStore}
              design={viewDesign}
              extraControls={
                <button type="button" onClick={() => setOpen3d((n) => n + 1)} data-tour="sim-3d-model"
                  title="3D model: the substrate, the vacuum box, the metal and the ports the build makes" aria-label="3D model">
                  <Box size={18} strokeWidth={1.75} />
                </button>
              }
              // Refit when a new script loads and when switching between the region and the full chip.
              fitKey={`${result.loaded_at ?? result.script_path}|${showFull ? 'full' : JSON.stringify(region?.outer)}`}
              visibility={visibility}
              xrayLayers={xrayLayers}
              mode={mode}
              onModeChange={changeMode}
              onSelect={handleSelect}
              selectedComponents={selectedComps}
              selectedShapes={selectedShapes}
              onShapeClick={handleShapeClick}
              selectedPortObjects={selectedPortObjs}
              onPortObjectClick={handlePortObjectClick}
              onFineMesh={addMeshRule}
              fineMeshEnabled={meshSelection.length > 0 && !meshBusy}
              fineMeshBusy={meshBusy}
              fineMeshHint={fineMeshHint}
              onEscape={handleEscape}
              crossSection={xsecView}
              onSetCrossSection={setCrossSection}
              focus={focus}
              cuts={(showFull || onCutBase) && regionMethod === 'cut' ? cuts : undefined}
              onAddCut={addCut}
              pickPiece={pickPiece}
              onPickPiece={(rect) => {
                setPieceRect(rect)
                setPickPiece(false)
              }}
              jjWires={viewDesign.jj_wires ?? []}
              jjPoints={viewDesign.jj_points ?? []}
              jjTool={jjTool}
              onJjToolChange={setJjTool}
              onAddWire={(pts) => {
                if (addWire(pts)) setJjTool('point') // refused (no width set yet): the wire tool stays
              }}
              onAddPoint={addPoint}
              onAddJjLine={addJjLine}
              jjCircuits={viewDesign.jj_circuits ?? NO_RULES}
              circuitTemplate={circuitTemplate}
              onCircuitTemplateChange={setCircuitTemplate}
              circuitAngle={circuitAngle}
              onPlaceCircuit={placeCircuit}
              jjHighlight={jjHighlight ?? ruleHlJj}
              openEnds={viewDesign.open_ends ?? []}
              onPickEdge={pickEdge}
              openHighlight={openHighlight}
              highlightShapeIds={meshHighlightIds}
              highlightBand={highlightBandFor(meshHlSub, meshHlRuleObj, meshHighlightPieces)}
              highlightBandSteps={meshBandSteps}
              highlightJoin={meshHlSub?.startsWith('^') ? (meshHlRuleObj?.band_joins?.[Number(meshHlSub.slice(1))]?.line ?? null) : null}
              highlightPieces={meshHighlightPieces}
              meshCuts={(meshCutRuleObj ?? meshHlRuleObj)?.cuts ?? []}
              meshCutHighlight={meshHlSub?.startsWith('~') ? Number(meshHlSub.slice(1)) : null}
              onAddMeshCut={addMeshCut}
              ports={ports}
              portTool={portTool}
              onPortToolChange={setPortTool}
              onAddPortLine={addPortLine}
              onPickPortEdge={pickPortEdge}
              portHighlight={portHighlight ?? portPinned ?? ruleHlPort}
              portMeshWindows={portMeshWindows}
              waveLines={!terminal}
              allBands={allBands}
              bandEdges={(bandEdgeRuleObj ?? meshHlRuleObj)?.metal_band_exclude ?? null}
              onPickBandEdge={pickBandEdge}
              bandCutLines={bandEdgeRuleObj?.cuts ?? null}
              bandIncluded={(bandEdgeRuleObj ?? meshHlRuleObj)?.metal_band_include ?? null}
              regionOverlay={regionOverlayFor({ onCutBase, showFull, pickPiece, pieceRect, regionMethod, region })}
            />
            {/* Keyed on the script: settings are stored per design script. */}
            <SimSettings
              key={`${result.script_path}#${settingsEpoch}`}
              design={design}
              scriptPath={result.script_path}
              onDrawCrossSection={toggleXsec}
              drawingCrossSection={mode === 'xsec'}
              crossSectionSet={xsecSet}
              onCrossSection={setXsecMm}
              onBuildSim={setBuildSimKey}
              open3dRequest={open3d}
              exportRequest={exportReq}
              onExportStarted={() => setExportReq(0)}
              modelExtra={[
                {
                  title: `Open ends (${openEnds.length})`,
                  node: (
                    <OpenEndsPanel
                      ends={openEnds}
                      busy={openBusy}
                      error={openError}
                      onChange={saveOpenEnds}
                      highlight={openHighlight}
                      onHighlight={setOpenHighlight}
                      active={mode === 'open'}
                    />
                  ),
                },
                {
                  title: `Fine mesh (${meshRules.length})`,
                  node: (
                    <MeshPanel
                      rules={meshRules}
                      busy={meshBusy}
                      error={meshError}
                      onChange={saveMeshRules}
                      highlight={meshHighlight}
                      onHighlight={setMeshHighlight}
                      selected={meshPinned}
                      onSelect={setMeshPinned}
                      cutting={mode === 'meshcut' ? meshCutRule : null}
                      onToggleCut={toggleMeshCut}
                      showAllBands={showAllBands}
                      onShowAllBands={setShowAllBands}
                      showAllInner={showAllInner}
                      onShowAllInner={setShowAllInner}
                      showAllGap={showAllGap}
                      onShowAllGap={setShowAllGap}
                      pickingEdges={mode === 'bandedge' ? bandEdgeRule : null}
                      onTogglePickEdges={toggleBandEdges}
                    />
                  ),
                },
              ]}
              // Both driven simulations list the ports drawn in the viewer.
              tabExtras={Object.fromEntries(['drivenmodal', 'driventerminal'].map((simKey) => [simKey, {
                title: `Ports drawn in the viewer (${ports.length})`,
                node: (
                  <PortsPanel
                    ports={ports}
                    busy={portBusy}
                    error={portError}
                    onChange={savePorts}
                    highlight={portHighlight}
                    onHighlight={setPortHighlight}
                    tool={mode === 'port' ? portTool : null}
                    lineFor={portLineFor}
                    selected={portPinned}
                    onSelect={setPortPinned}
                    onDrawLine={drawPortLine}
                    terminal={terminal}
                  />
                ),
              }]))}
              showTab={showSimTab}
              customSections={{
                // Junction geometry (drawn) next to each junction's Lj / Cj / Rj.
                junctions: ({ rows, setRows, errors, settings }) => (
                  <JunctionPanel
                    wires={jjWires}
                    points={jjPoints}
                    layers={fullDesign.layers ?? []}
                    busy={jjBusy}
                    error={jjError}
                    onChange={saveJunctions}
                    highlight={jjHighlight}
                    onHighlight={setJjHighlight}
                    tool={mode === 'junction' ? jjTool : null}
                    lineFor={jjLineFor}
                    onDrawLine={drawJjLine}
                    rows={rows}
                    setRows={setRows}
                    errors={errors}
                    defaultAs={settings?.[settings?.model?.build_sim === 'driventerminal' ? 'driventerminal' : 'drivenmodal']?.junction_mode || 'port'}
                    circuits={jjCircuits}
                    circuitPreviews={fullDesign.jj_preview?.circuits ?? null}
                    onCircuitsChange={saveCircuits}
                    circuitTemplate={circuitTemplate}
                    onCircuitTemplate={setCircuitTemplate}
                    circuitAngle={circuitAngle}
                    onCircuitAngle={setCircuitAngle}
                    onPlaceCircuit={() => {
                      setJjTool(mode === 'junction' && jjTool === 'circuit' ? 'point' : 'circuit')
                      setMode('junction')
                    }}
                    circuitTemplateKeys={circuitKeys}
                    circuitSettings={circuitSettings[circuitTemplate] ?? {}}
                    onCircuitSetting={(k, v) => setCircuitSettings((all) => ({ ...all, [circuitTemplate]: { ...(all[circuitTemplate] ?? {}), [k]: v } }))}
                    newWire={jjNew}
                    onNewWire={(patch) => {
                      setJjNew((cur) => ({ ...cur, ...patch }))
                      setJjError(null)
                    }}
                  />
                ),
              }}
            />
          </div>
        ) : busy === 'loading' ? (
          // A script is running (an import, a reload, Clear saved data): say so instead of "No design loaded".
          <div className="design-loading" role="status" aria-live="polite">
            <Loader2 size={42} strokeWidth={1.25} className="spin" />
            <h2>Running {fileName(loadingPath || '') || 'the script'}…</h2>
            <p>
              {elapsed.toFixed(0)} s - the script builds the design on this machine; the buttons come back when it is
              done.
            </p>
          </div>
        ) : (
          <div className="design-empty">
            <FileCode size={42} strokeWidth={1.25} />
            <h2>No design loaded</h2>
            <p>
              Import a Python file with Qiskit Metal code that builds a design (typically ending in{' '}
              <code>gui = MetalGUI(design)</code>). The script runs on this machine with the Metal GUI disabled, and the
              design is drawn here instead.
            </p>
            <button type="button" className="btn btn-primary" onClick={importFile} disabled={busy !== null}>
              <FileUp size={17} /> Import Python file
            </button>
            <button type="button" className="btn" onClick={openPractice} disabled={busy !== null}>
              <FlaskConical size={17} /> Open practice design
            </button>
          </div>
        )}

        {design && (
          <aside className="design-panel" data-scroll-home>
            <StatesPanel
              states={states}
              busy={statesBusy}
              error={statesError}
              onSave={saveState}
              onLoad={loadState}
              onDelete={deleteState}
            />

            <DisplaySection
              design={design}
              stack={stack}
              visibility={visibility}
              setVisibility={setVisibility}
              xrayLayers={xrayLayers}
            />

            {(isShapeMode(mode) || selectedShapes.length > 0) && (
              <ShapeSelection
                design={viewDesign}
                selectedIds={selectedShapes}
                onChange={setSelectedShapes}
                onBoolean={runBoolean}
                busy={['unite', 'subtract', 'ground'].includes(editBusy) ? editBusy : null}
                error={editError}
                onZoom={zoomToBounds}
              />
            )}

            <RegionPanel
              units={design.units || 'mm'}
              region={region}
              method={regionMethod}
              setMethod={(m) => {
                if (m === 'cut') beginCut()
                else setRegionMethod(m)
                setPickPiece(false)
              }}
              cutIn={cutIn}
              cutRegion={objectsRegion}
              setCutIn={chooseCutWithin}
              selectedComps={selectedComps}
              cuts={cuts}
              onRemoveCut={removeCut}
              onClearCuts={() => {
                setCuts({ x: [], y: [] })
                setPieceRect(null)
              }}
              pickPiece={pickPiece}
              setPickPiece={(on) => {
                setPickPiece(on)
                if (on) setMode('cut')
              }}
              pieceRect={pieceRect}
              extend={extend}
              setExtend={setExtend}
              view={regionView}
              setView={setRegionView}
              onApply={applyRegion}
              onReset={() => sendRegion(null)}
              busy={regionBusy}
              error={regionError || result.region_error}
              onUseCutTool={() => {
                beginCut()
                setMode('cut')
              }}
              stack={stackFixtures}
              fixtures={regionFixtures}
              setFixtures={setRegionFixtures}
            />

            <section className="component-section">
              <h3>
                Components <span className="muted">({viewDesign.components.length})</span>
              </h3>
              <input
                className="filter-input"
                type="search"
                placeholder="Filter by name or type"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              <ul className="component-list" ref={listRef}>
                {components.map((c) => (
                  <ComponentRow
                    key={c.name}
                    c={c}
                    hoverStore={hoverStore}
                    selected={c.name === selected || (mode === 'component' && selectedComps.includes(c.name))}
                    onClick={(e) => selectComponentFromList(c.name, e)}
                    onDoubleClick={() => zoomTo(c.name)}
                  />
                ))}
              </ul>
            </section>

            {selectedComp && mode === 'component' && (
              <section className="inspector">
                <div className="inspector-head">
                  <div>
                    <h3>{selectedComp.name}</h3>
                    <span className="muted" title={selectedComp.module}>
                      {selectedComp.class_name} · {selectedComp.shape_count} shapes
                    </span>
                  </div>
                  <button type="button" className="btn btn-small" onClick={() => zoomTo(selectedComp.name)}>
                    <Focus size={15} /> Zoom
                  </button>
                </div>
                <OptionsTree value={selectedComp.options} />
              </section>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}
