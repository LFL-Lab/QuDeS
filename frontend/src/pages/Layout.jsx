import { Fragment, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { AlertTriangle, Box, Copy, FileDown, History, LayoutTemplate, RefreshCw, RotateCcw, RotateCw, SaveAll, FileCode2, FileInput, FilePlus2, X, FolderOpen, Loader2, Lock, Unlock, PencilRuler, Play, Redo2, Save, ScanEye, Target, Trash2, Undo2 } from 'lucide-react'
import { api } from '../api/client.js'
import useStickyOffset from '../hooks/useStickyOffset.js'
import { askText, identifierError } from '../ui/askText.js'
import { anyErrorText, stripStatusLoose } from '../api/errors.js'
import GdsImportDialog from '../components/GdsImportDialog.jsx'
import { MenuButton } from '../components/ToolbarMenu.jsx'
import SquaddsDialog, { targetsFromSearch } from '../components/SquaddsDialog.jsx'
import LayoutCanvas from '../components/LayoutCanvas.jsx'
import ComponentThumb from '../components/ComponentThumb.jsx'
import ConnectionPadsEditor from '../components/ConnectionPadsEditor.jsx'
import DrcPanel, { DrcButton, DrcEngine, DrcServiceButton } from '../components/DrcPanel.jsx'
import DrcFixList from '../components/DrcFixList.jsx'
import ResonatorCalc from '../components/ResonatorCalc.jsx'
import StackPanel from '../components/StackPanel.jsx'
import OppositeCutoutField from '../components/OppositeCutoutField.jsx'
import { useDrc } from '../drc/useDrc.js'
import { useDrcFixList } from '../drc/useDrcFixList.js'
import { markerBox } from '../drc/markers.js'
import { lyrdbOf } from '../drc/lyrdb.js'
import { flattenHandles, newNumber, storeValue } from '../utils/paramHandles.js'
import { anchorsOf, autoPath, routeThroughLocked, filletOf, isLocked, keepLength, leadMm, leadText, leadTip, makePoint, moveAt, moveLead, pieceLengths, roundPoint, setAllLocked, setLength, targetCount, totalMm } from '../utils/routeEdit.js'
import { nearestOnChain, placeOnRoute, routePiecesOf, slideAlongRoute, splitRoute, throughPins } from '../utils/routeInsert.js'
import { addAttachment, setAttachment } from '../utils/layoutDoc.js'
import { alignShift, heldAlong, junctionGapChange } from '../utils/attach.js'
import { describeSelection, duplicateGroup, moveGroup, movingSet, pivotOf, rotateGroup, sizeOf, toggled, united } from '../utils/groupEdit.js'
import {
  addFixtures, addHoles, applyPreset, bumpProblemsOf, copyMarkers, groupOfBump, rotateMarkers, bottomChipId, bumpRefusal, bumpZonesIn, chipById, chipLabel, chipOfInstance, chipView, colorOfChip, fillGrid, isStacked, markerById, placeDefaults, presetOf,
  addPinAt, facingChip, PIN_COMPONENT, moveBumps, removeMarkers, setBumpPads, setGroupMargins, setInstanceChip, sharedOf, stackOf, updateFixtureChecked, updateHole,
  toLocal as chipLocal, toShared as chipShared, addCornerFillets, convertFilletRegion, groundFilletsOf, addGroundPatch, groundPatchesOf, bridgeColorOf,
  applyStackParts, followStackParts, PART_FILE, hardstopGridIn, nearestHardstopPosition, placeMissing, placeOf,
} from '../utils/stackDoc.js'
import { isAirbridgeClass } from '../utils/airbridges.js'
import { withNetlist } from '../utils/connectivity.js'
import GroundFilletsPanel from '../components/GroundFilletsPanel.jsx'
import GroundPatchesPanel from '../components/GroundPatchesPanel.jsx'
import AirbridgePanel, { AirbridgeOptions } from '../components/AirbridgePanel.jsx'
import GdsLayerField from '../components/GdsLayerField.jsx'
import { useStoredSwitch } from '../utils/storedSwitch.js'
import { padsOf } from '../utils/bumpRules.js'
import { bumpRulesOf, chipOf, foundryOf, presetSizes, presetsOf, useFoundries } from '../utils/foundry.js'
import { setBumpRules } from '../utils/bumpRules.js'
import { round4, roundNm } from '../utils/round.js'
import { gridSteps, gridUnitUm, setGdsGrid } from '../utils/gdsGrid.js'
import GdsGridControl from '../components/GdsGridControl.jsx'
import { isEdgePort } from '../utils/edgeAnchor.js'
import { lengthUm, storedLength, umShown } from '../utils/umText.js'
import { LEAD_MODES, TURNS, cutoutClassesOf, junctionClassesOf, junctionParts, withNested } from '../utils/junctionConnection.js'
import { MAX_STEPS, describeStep, diffDocs, docPrint, rebuildHistory, revertStep } from '../utils/docHistory.js'
import { mismatchedEnds, removePart, smoothConnect, taperedEnds, taperProblemsOf, taperSpecsOf, umOf, unsmoothConnect } from '../utils/routeTaper.js'
import designState from '../state/designState.js'
import { builtFor, rememberBuild } from '../state/layoutBuildCache.js'
import { loadLayoutDoc, loadLayoutHistory, persistLayoutDoc, persistLayoutHistory } from '../state/layoutState.js'
import {
  TOOLS,
  TERMINATION_REACH,
  addConnection,
  addEdgeSnap,
  addInstance,
  addTermination,
  duplicateInstance,
  buildKey,
  emptyDoc,
  fmtMm,
  freePorts,
  isValidId,
  portKey,
  portsFor,
  removeConnection,
  removeInstance,
  renameInstance,
  setConnectionKind,
  removeTermination,
  setConnectionParam,
  setEtchBias,
  setParam,
  setTerminationMethod,
  terminationsOf,
  updateInstance,
} from '../utils/layoutDoc.js'
import JunctionCircuitPanel from '../components/JunctionCircuitPanel.jsx'
import { padSizesOf, specOf } from '../utils/junctionCircuit.js'
import '../components/SimSettings.css'
import './Design.css'
import './Layout.css'
import { onStored, wsStorage } from '../workspace/workspace.js'
import OptionalToolSetup from '../components/OptionalToolSetup.jsx'

// The optional tool each layout tool needs, set up where it is first needed (backend/services/optional_tools.py).
const SETUP_TOOL = { gdswell: 'layout-env', gdsfactory: 'layout-env', devicelayout: 'devicelayout' }

// The 3D view of a chip stack (three.js) loads when it is first opened.
const StackView3D = lazy(() => import('../components/StackView3D.jsx'))

// Design tab: place components from a tool's library, join their pins, and see the layout the tool builds. The tool is
// a choice (Qiskit Metal, gdswell, gdsfactory, DeviceLayout.jl). The document and the connections are the same for all
// of them (see utils/layoutDoc.js). Saving writes a script that the Simulate tab loads like any other design script.

// Delay (ms) after the last edit before the layout is rebuilt.
const BUILD_DELAY_MS = 350
// Shorter rebuild delay (ms) while a parameter handle is dragged, so the layout follows the drag quickly.
const DRAG_BUILD_DELAY_MS = 100
// Delay (ms) before the selected component's parameter handles are fetched.
const HANDLE_DELAY_MS = 300
// Delay (ms) after the design stops changing before it is written to browser storage. Under the test runner it is
// written at once, because the checks read it right after each edit.
const PERSIST_DELAY_MS = import.meta.env?.MODE === 'test' ? 0 : 300
// One shared empty list. Kept as one value so the canvas's marker layer is not drawn again on every render.
const NONE = []
const ROTATIONS = [0, 90, 180, 270]
// Smallest view (mm) the canvas zooms to around a DRC violation: 50 um across.
const DRC_FOCUS_MIN_MM = 0.05
// Distance (mm) between an inserted component's pins and the route's line above which the user is told the routes
// bend there: 5 um.
const PIN_OFF_ROUTE_MM = 0.005
// Storage key for the fingerprint of the design as last opened or saved here. Coming back to the page, it still tells
// whether the canvas has changes not saved to its file. The fingerprint is taken of the design in the form it is read
// back in (state/layoutState.js fills in missing fields first), so an unchanged design matches after a reopen.
const CLEAN_KEY = 'qudes.layout.clean.v1'
const docHash = (d) => docPrint({ ...emptyDoc(d.tool, d.name), ...d })
// Storage key for the folder the design was saved to or opened from, with the name it was saved under.
const FILE_DIR_KEY = 'qudes.layout.fileDir'
// Largest ground fillet radius Pick corners accepts, in µm.
const MAX_FILLET_RADIUS_UM = 100

// The error message without the HTTP status ("400 ...") that the API client puts in front of it.
const errorText = (err) => stripStatusLoose(err.message)
// The canvas's name for the component the build makes of route connection `id`.
const routeName = (id) => `${id}_route`

/**
 * The design moved to foundry `f`.
 *
 * An empty design takes the foundry's standard chip and preset stacks, from its profile (utils/foundry.js). A design
 * with components keeps its sizes. A stack the foundry does not offer is left as it is, and the stack box says so.
 *
 * @param {object} doc the layout document
 * @param {string} f the foundry key
 * @returns {object} the new document
 */
function withFoundry(doc, f) {
  const moved = { ...doc, foundry: f }
  if (doc.instances.length) return moved
  const stacked = isStacked(doc)
  const preset = stacked ? presetOf(doc) : 'single'
  const offered = (presetsOf(f) ?? []).includes(preset)
  if (!offered) return stacked ? moved : { ...moved, chip: chipOf(f) }
  if (preset === 'single' && !stacked) return { ...moved, chip: chipOf(f) }
  return applyPreset(moved, preset, presetSizes(f, preset))
}

/**
 * While `active` is truthy, Escape calls `cancel(null)`.
 *
 * Used to drop a half-made connection or to stop putting bumps down.
 *
 * @param {*} active whether Escape is listened for
 * @param {Function} cancel called with null on Escape
 */
function useEscapeWhile(active, cancel) {
  useEffect(() => {
    if (!active) return undefined
    const onKey = (e) => e.key === 'Escape' && cancel(null)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, cancel])
}

// A stored value as text, with every kind of "no value" as ''.
function storedText(value) {
  if (value === undefined || value === null || value === '') return ''
  return String(value)
}
const sameStored = (a, b) => storedText(a) === storedText(b)
// The number typed, or undefined while the text is empty or not a number yet.
const numberOrNothing = (t) => (t.trim() === '' || !Number.isFinite(Number(t)) ? undefined : Number(t))

/**
 * A text box that keeps what is typed while it is edited.
 *
 * It keeps even an empty box, so clearing it to type another value never makes the old value or the default jump back
 * in. For each text it can take it sends `parse(text)`. When the box is left it shows `shown` again. It follows
 * `stored` when that changes from elsewhere (undo, a handle dragged), but not when the change is what the box itself
 * sent.
 *
 * @param {*} props.stored the value in the document
 * @param {*} props.shown what the box shows when it is not being edited
 * @param {Function} props.parse text to value, or undefined to send nothing yet
 * @param {Function} props.onValue receives each parsed value
 * @param {Function} [props.onBlur] called when the box is left
 * @param {Function} [props.onDraft] hears what is typed, and null when the box is left (for example to say why a
 *   text is not taken)
 */
function DraftInput({ stored, shown, parse, onValue, onBlur, onDraft, ...rest }) {
  const [text, setText] = useState(null) // null: not being edited
  const sent = useRef(stored)
  useEffect(() => {
    if (text !== null && !sameStored(stored, sent.current)) setText(null)
  }, [stored]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input
      {...rest}
      value={text ?? String(shown ?? '')}
      onChange={(e) => {
        setText(e.target.value)
        onDraft?.(e.target.value)
        const v = parse(e.target.value)
        if (v === undefined) return
        sent.current = v
        onValue(v)
      }}
      onBlur={(e) => {
        setText(null)
        onDraft?.(null)
        sent.current = stored
        onBlur?.(e)
      }}
    />
  )
}

// A component's class name, breakable at an underscore or before a capital that follows a lowercase letter or digit
// (LaunchpadWirebond wraps as Launchpad / Wirebond), so a card never splits a word in the middle.
function componentLabel(text) {
  const parts = String(text).split(/(?<=_)|(?<=[a-z0-9])(?=[A-Z])/)
  return parts.map((part, i) => (
    <Fragment key={i}>
      {part}
      {i < parts.length - 1 && <wbr />}
    </Fragment>
  ))
}

// A parameter's name, breakable after each underscore, so a long one (pad_gap_north) wraps
// in its column instead of running into the next.
function paramLabel(text) {
  const parts = String(text).split('_')
  return parts.map((part, i) => (i < parts.length - 1 ? [part, '_', <wbr key={i} />] : part))
}

/**
 * The input for one component parameter, chosen by the parameter's type.
 *
 * Flags, side sets, choices, pairs, JSON values, numbers, lengths and plain text each get their own control.
 *
 * @param {object} props.spec the parameter's spec from the library (name, type, default, unit, choices, ...)
 * @param {*} props.value the value in the document, or undefined for the default
 * @param {Function} props.onChange receives the new value
 * @param {JSX.Element|null} [props.trailing] a tool shown after a text or length box
 * @param {string} [props.component] the component's name, for messages
 */
function ParamField({ spec, value, onChange, trailing = null, component = '' }) {
  const shown = value === undefined ? spec.default : value
  const unit = spec.unit ? ` (${spec.unit})` : ''
  // the unit is shown after the label: a label that already ends with it does not say it twice
  const written = spec.label || spec.name
  const label = unit && written.endsWith(unit) ? written.slice(0, -unit.length) : written
  const shownJson = spec.type === 'json' ? JSON.stringify(shown ?? {}, null, 1) : ''
  const [text, setText] = useState(shownJson)
  const [bad, setBad] = useState(false)
  const editingJson = useRef(false)
  useEffect(() => {
    // The value changed another way (the junction circuit editor, undo). Show it, unless the box is being typed in.
    if (!editingJson.current) {
      setText(shownJson)
      setBad(false)
    }
  }, [shownJson])

  if (spec.type === 'boolean') {
    // A flag is picked as True or False, like the flags Metal keeps as text.
    return (
      <label className="lp-field" data-tour={`param-${spec.name}`}>
        <span className="lp-name" title={spec.name}>{paramLabel(label)}</span>
        <select className="sim-input" value={shown ? 'True' : 'False'} onChange={(e) => onChange(e.target.value === 'True')}>
          <option value="True">True</option>
          <option value="False">False</option>
        </select>
      </label>
    )
  }
  if (spec.type === 'sides') {
    // The sides of a Component Builder component that carry an attachment (the claw of a cross), stored as text such
    // as 'east,north'.
    const raw = String(shown ?? '').trim()
    const on = new Set(raw === 'all' ? spec.choices : raw.split(',').map((x) => x.trim()).filter(Boolean))
    const toggle = (side) => {
      const next = new Set(on)
      if (next.has(side)) next.delete(side)
      else next.add(side)
      // No side ticked is stored as 'none', because an empty value would bring back the component's default sides.
      onChange(spec.choices.filter((x) => next.has(x)).join(',') || 'none')
    }
    return (
      <div className="lp-field lp-sides" role="group" aria-label={label} data-tour={`param-${spec.name}`}>
        <span className="lp-name" title={spec.name}>{paramLabel(label)}</span>
        <span className="lp-sides-list">
          {spec.choices.map((c) => (
            <label key={c} className="lp-check">
              <input type="checkbox" aria-label={`${label}: ${c}`} checked={on.has(c)} onChange={() => toggle(c)} /> {c}
            </label>
          ))}
          {(spec.blocked ?? []).map((c) => (
            // A side the builder says cannot carry the attachment is shown but not offered.
            <label key={c} className="lp-check lp-blocked" title={`Not possible: ${component || 'this component'} has something else on its ${c} side`}>
              <input type="checkbox" aria-label={`${label}: ${c} (not possible)`} checked={false} disabled readOnly /> <s>{c}</s> ✕
            </label>
          ))}
        </span>
      </div>
    )
  }
  if (spec.type === 'choice') {
    // Match the value to a choice regardless of case: a saved Metal 'false' is the choice 'False'.
    const picked = spec.choices.find((c) => String(c).toLowerCase() === String(shown ?? '').toLowerCase()) ?? shown ?? ''
    return (
      <label className="lp-field" data-tour={`param-${spec.name}`}>
        <span className="lp-name" title={spec.name}>{paramLabel(label)}</span>
        <select className="sim-input" value={picked} onChange={(e) => onChange(e.target.value)}>
          {spec.choices.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
    )
  }
  if (spec.type === 'pair') {
    const pair = Array.isArray(shown) ? shown : [0, 0]
    const set = (index, v) => onChange(index === 0 ? [v, pair[1]] : [pair[0], v])
    return (
      <div className="lp-field lp-pair-field" data-tour={`param-${spec.name}`}>
        <span className="lp-name" title={spec.name}>{paramLabel(label)}{unit}</span>
        <span className="lp-pair">
          <DraftInput className="sim-input" type="number" step="any" aria-label={`${label} 1`} stored={pair[0]} shown={pair[0]} parse={numberOrNothing} onValue={(v) => set(0, v)} />
          <DraftInput className="sim-input" type="number" step="any" aria-label={`${label} 2`} stored={pair[1]} shown={pair[1]} parse={numberOrNothing} onValue={(v) => set(1, v)} />
        </span>
      </div>
    )
  }
  if (spec.name === 'connection_pads' && spec.pad_defaults) return <ConnectionPadsEditor spec={spec} value={value} onChange={onChange} component={component} />
  if (spec.type === 'json') {
    return (
      <label className="lp-field lp-json" data-tour={`param-${spec.name}`}>
        <span className="lp-name" title={spec.name}>{paramLabel(label)}</span>
        <textarea
          className={`sim-input${bad ? ' invalid' : ''}`}
          rows={4}
          value={text}
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => {
            editingJson.current = true
          }}
          onBlur={() => {
            editingJson.current = false
            try {
              onChange(JSON.parse(text))
              setBad(false)
            } catch {
              setBad(true)
            }
          }}
        />
        {bad && <small className="lp-error">Not valid JSON - the design keeps the last valid value.</small>}
      </label>
    )
  }
  if (spec.type === 'number' || spec.type === 'integer') {
    return (
      <label className="lp-field" data-tour={`param-${spec.name}`}>
        <span className="lp-name" title={spec.name}>{paramLabel(label)}{unit}</span>
        <DraftInput
          className="sim-input"
          type="number"
          step={spec.type === 'integer' ? 1 : 'any'}
          stored={value}
          shown={shown}
          parse={(t) => (t.trim() === '' ? '' : numberOrNothing(t))}
          onValue={onChange}
        />
      </label>
    )
  }
  // A length, recognized by its value or its default ('30um'), is typed as a plain number of micrometers.
  if (spec.type === 'string' && (lengthUm(shown) !== null || lengthUm(spec.default) !== null)) {
    return <LengthField spec={spec} label={label} value={value} shown={shown} onChange={onChange} trailing={trailing} />
  }
  const input = <DraftInput className="sim-input" type="text" stored={value} shown={shown} parse={(t) => t} onValue={onChange} />
  return (
    <label className="lp-field" data-tour={`param-${spec.name}`}>
      <span className="lp-name" title={spec.name}>{paramLabel(label)}</span>
      {trailing ? (
        <span className="lp-with-tool">
          {input}
          {trailing}
        </span>
      ) : (
        input
      )}
    </label>
  )
}

/**
 * A length parameter, typed as a plain number of micrometers.
 *
 * What is typed stays as typed ("1." on the way to "1.5") and is stored as '<number>um'. An empty box stores the
 * default, and a name such as cpw_width is stored as it is. The box follows the document when it changes another way
 * (a handle dragged, undo).
 *
 * @param {object} props.spec the parameter's spec
 * @param {string} props.label the label shown
 * @param {*} props.value the value in the document
 * @param {*} props.shown the value or the default
 * @param {Function} props.onChange receives the stored text
 * @param {JSX.Element|null} props.trailing a tool shown after the box
 */
function LengthField({ spec, label, value, shown, onChange, trailing }) {
  const um = lengthUm(shown)
  const fallback = lengthUm(spec.default)
  const input = (
    <DraftInput
      className="sim-input"
      type="text"
      inputMode="decimal"
      aria-label={label}
      stored={value}
      shown={um === null ? String(shown ?? '') : umShown(um)}
      placeholder={fallback !== null ? umShown(fallback) : String(spec.default ?? '')}
      parse={storedLength}
      onValue={onChange}
    />
  )
  return (
    <label className="lp-field" data-tour={`param-${spec.name}`}>
      <span className="lp-name" title={`${spec.name} - in micrometers`}>{paramLabel(label)} (µm)</span>
      {trailing ? (
        <span className="lp-with-tool">
          {input}
          {trailing}
        </span>
      ) : (
        input
      )}
    </label>
  )
}

/**
 * The etch bias box, in micrometers.
 *
 * It keeps what is typed ("0." on the way to "0.3") and follows the document when it changes another way (undo).
 *
 * @param {number} props.value the etch bias in the document (um)
 * @param {Function} props.onChange receives the typed text
 */
function EtchBiasField({ value, onChange }) {
  const [text, setText] = useState(value ? String(value) : '')
  useEffect(() => {
    if ((Number(text) || 0) !== (value || 0)) setText(value ? String(value) : '')
  }, [value]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input
      className="sim-input"
      type="text"
      inputMode="decimal"
      aria-label="Etch bias (µm)"
      placeholder="0"
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        onChange(e.target.value)
      }}
    />
  )
}

/**
 * A button that locks every waypoint of path `id`, or unlocks them all when all are locked.
 *
 * @param {string} props.id the connection id
 * @param {object[]} props.points the path's waypoints
 * @param {Function} props.onChange receives the new waypoints
 */
function LockPointsButton({ id, points, onChange }) {
  const all = points.every(isLocked)
  return (
    <button
      type="button"
      className="btn btn-small"
      aria-pressed={all}
      aria-label={`${all ? 'Unlock' : 'Lock'} the points of ${id}`}
      title="Lock every waypoint of this path so it cannot be moved by accident (or by Smart measure); right-click a single waypoint to lock just that one"
      onClick={() => onChange(setAllLocked(points, !all))}
    >
      {all ? 'Unlock points' : 'Lock points'}
    </button>
  )
}

/**
 * A banner saying what the last script import brought in, and how.
 *
 * @param {object} props.report the import report (script, editable, routes, polygons, drawn_differently, warning)
 * @param {string} props.toolLabel the name of the tool the script was read with
 * @param {Function} props.onClose closes the banner
 */
function ImportReport({ report, toolLabel, onClose }) {
  return (
    <div className="layout-banner layout-import-report" role="status" aria-label="Import report">
      <span>
        <strong>Imported {report.script.split(/[\\/]/).pop()}</strong> ({toolLabel}): {report.editable.length} editable component
        {report.editable.length === 1 ? '' : 's'}
        {report.routes.length ? `, ${report.routes.length} route${report.routes.length === 1 ? '' : 's'}` : ''}
        {report.polygons.length ? `, ${report.polygons.length} as fixed polygons` : ''}.
        {report.drawn_differently?.length > 0 && ` The route${report.drawn_differently.length === 1 ? '' : 's'} ${report.drawn_differently.join(', ')} keep${report.drawn_differently.length === 1 ? 's' : ''} its pins, length and size, but bend${report.drawn_differently.length === 1 ? 's' : ''} the Design tab's way.`}
        {report.warning && <span className="lp-error"> The script ended with an error after building its design: {report.warning}</span>}
      </span>
      {report.polygons.length > 0 && (
        <details>
          <summary>Why some came in as polygons</summary>
          <ul>
            {report.polygons.map((x) => (
              <li key={x.id}>
                <code>{x.id}</code>: {x.why}
              </li>
            ))}
          </ul>
          <span className="muted">Polygons can be moved, copied and deleted, not re-parameterized.</span>
        </details>
      )}
      <button type="button" className="btn-icon" aria-label="Close the import report" onClick={onClose}>
        <X size={14} />
      </button>
    </div>
  )
}

/**
 * A drop-down of one instance's pins, for making a connection.
 *
 * @param {string} props.label the accessible label
 * @param {string} props.instanceId the instance whose pins are listed; the list is disabled without one
 * @param {string[]} props.ports the pin names
 * @param {string} props.value the picked pin, or ''
 * @param {Function} props.onChange receives the picked pin
 * @param {boolean} props.disabled whether the list is disabled
 */
function PortSelect({ label, instanceId, ports, value, onChange, disabled }) {
  return (
    <select
      className="sim-input"
      aria-label={label}
      value={value}
      disabled={disabled || !instanceId}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">pin…</option>
      {ports.map((p) => (
        <option key={p} value={p}>
          {p}
        </option>
      ))}
    </select>
  )
}

/**
 * The Design tab.
 *
 * It holds the layout document (components, connections, chip and stack), its undo history, the builds of the chosen
 * layout tool, DRC, and every editing tool of the canvas and the side lists. The document is kept in browser storage
 * and shared with connected tabs; saving writes a design script for the Simulate tab.
 *
 * @returns {JSX.Element}
 */
export default function Layout() {
  // the selection row of the chip stack panel sticks under these tabs, not over them
  const sideTabsRef = useStickyOffset('--side-tabs-h')
  const navigate = useNavigate()
  const location = useLocation()
  // The Schematic tab's "Find a layout (SQuADDS)" links to /design?squadds=1&qubit_frequency_GHz=..., which opens the
  // From targets dialog with those targets.
  useEffect(() => {
    const targets = targetsFromSearch(location.search)
    if (!targets) return
    setSquaddsTargets(targets)
    setSquaddsOpen(true)
    navigate('/design', { replace: true })
  }, [location.search, navigate])
  const [doc, setDocState] = useState(loadLayoutDoc)
  const gridUnit = gridUnitUm(doc) // lengths set by hand are kept to the design's GDS unit
  const [tools, setTools] = useState(null)
  const [libraries, setLibraries] = useState({}) // tool -> { components, route_params }
  const [libraryError, setLibraryError] = useState(null)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState(null)
  const [closedClasses, setClosedClasses] = useState(() => new Set()) // classes folded away in the component list
  const byClass = useMemo(() => {
    // The component list: one group per class (A to Z), its components in natural order (CLT2 before CLT10).
    const groups = new Map()
    for (const i of doc.instances) groups.set(i.component, [...(groups.get(i.component) ?? []), i])
    return [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([cls, list]) => [cls, [...list].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))])
  }, [doc.instances])
  const selectedClass = doc.instances.find((i) => i.id === selected)?.component
  useEffect(() => {
    // A component picked on the canvas unfolds its group, so it shows in the list.
    if (selectedClass) setClosedClasses((s) => (s.has(selectedClass) ? new Set([...s].filter((c) => c !== selectedClass)) : s))
  }, [selected, selectedClass])
  // The picked component's properties open under its row, and the row scrolls into view, also when picked on the
  // canvas.
  const selectedRow = useRef(null)
  useEffect(() => {
    if (selected) selectedRow.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])
  const drc = useDrc()
  // Run DRC checks the rules of the design's foundry.
  const { clear: clearDrc } = drc
  const [drcFocus, setDrcFocus] = useState(null)
  const [focusBox, setFocusBox] = useState(null)
  const [pending, setPending] = useState(null) // the first pin of a connection being made on the canvas
  // The last successful build. Coming back to the page, it is the build made of this design before
  // (state/layoutBuildCache.js).
  const [lastResult, setResult] = useState(() => builtFor(buildKey(doc)))
  const [building, setBuilding] = useState(false)
  // The buildKey of the document the last result was built from.
  const [resultKey, setResultKey] = useState(() => (builtFor(buildKey(doc)) ? buildKey(doc) : null))
  // New path connections waiting for a build of the current document, to be shaped from its pins.
  const shapeQueue = useRef(new Set())
  const [lastError, setBuildError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [chipDraft, setChipDraft] = useState({}) // the text in the chip size boxes ({ x, y }), null once a box is left
  const [insertWait, setInsertWait] = useState(null) // the route whose "Insert a component…" waits for the build
  const [saving, setSaving] = useState(null) // 'save' | 'simulate' | null
  const [saved, setSaved] = useState(null)
  const [docs, setDocs] = useState(null)
  const [templateList, setTemplateList] = useState(null) // the templates to start from, while their list is open
  // The connection being made in the Connections form. `ending` is a new route's end (a round socket).
  const [newConn, setNewConn] = useState({ a: '', ap: '', b: '', bp: '', kind: 'route', ending: 'none' })
  // The canvas's Handles switch, next to Pins: whether the selected component's parameter handles (purple diamonds)
  // show. It is remembered in the browser.
  const [showHandles, setShowHandles] = useStoredSwitch('qudes.layout.showHandles')
  const [handleState, setHandleState] = useState({ loading: false, data: null, error: null })
  const [handleDragging, setHandleDragging] = useState(false)
  const handleSeq = useRef(0)
  const [insertPanel, setInsertPanel] = useState(null) // { connId, inst, pinIn, pinOut, snap } while a component goes into a route
  const [dropSuggest, setDropSuggest] = useState(null) // { instId, connId } after a component was dropped on a route
  // Path editing tools.
  const [routeAlign, setRouteAlign] = useState(false) // make two pieces colinear
  const [routeCorner, setRouteCorner] = useState(false) // a diagonal to a corner, or two pieces to a diagonal
  const [routePoints, setRoutePoints] = useState(false) // line two points up horizontally or vertically
  // The right column's tab (components, connections, ground tools and checks, chip stack), remembered in the browser.
  const [sideTab, setSideTabState] = useState(() => {
    try {
      return localStorage.getItem('qudes.layout.sideTab') || 'parts'
    } catch {
      return 'parts'
    }
  })
  const setSideTab = (t) => {
    setSideTabState(t)
    try {
      localStorage.setItem('qudes.layout.sideTab', t)
    } catch {
      // Storage is blocked (a private window), so the tab is just not remembered.
    }
  }
  const [cornerPick, setCornerPick] = useState(false) // Ground fillets' Pick corners: corners to round shown on the canvas
  const [cornerSel, setCornerSel] = useState(() => new Map()) // picked corners, key -> corner, kept when panned out of view
  const [cornerList, setCornerList] = useState(null) // { list: [{ key, at, kind, wedge }], loading, error } for the chip shown
  const [viewBox, setViewBox] = useState(null) // the canvas view (mm) where corners are looked for while Pick corners is on
  const viewRectRef = useRef(null) // the canvas view at all times, kept in a ref so it causes no re-render
  const [filletSel, setFilletSel] = useState(null) // the ground fillet picked in the list, drawn thicker
  const [filletRadiusUm, setFilletRadiusUm] = useState('5') // the radius (um) the picked corners get
  // Whether the canvas marks Check ground's findings, with their fix previews and patches. Remembered in this browser;
  // hidden findings stay listed in their panels.
  const [showGroundFlags, setShowGroundFlags] = useStoredSwitch('qudes.layout.showGroundFlags')
  // Whether the canvas marks the ground edits (corners the fillets rounded, patches applied). Off by default, so the
  // canvas shows the ground plane as it is; on, to find the edits and change or remove them.
  const [showFilletMarks, setShowFilletMarks] = useStoredSwitch('qudes.layout.showGroundEdits', false)
  const [pendingFix, setPendingFix] = useState(null) // { marker, fix }: a Check ground fix being previewed, not applied yet
  const [recheckGround, setRecheckGround] = useState(null) // { after }: a fix went into that build; check again once rebuilt
  useEffect(() => {
    if (!cornerPick) return undefined
    setViewBox(viewRectRef.current)
    const onKey = (e) => e.key === 'Escape' && setCornerPick(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cornerPick])
  const [freeAngle, setFreeAngle] = useState(false) // path editing: let pieces turn diagonal
  const [hover, setHover] = useState(null) // {instance} or {conn} under the pointer in the side lists, lit on the chip
  const [gdsOpen, setGdsOpen] = useState(false) // the Import GDS dialog
  const [squaddsOpen, setSquaddsOpen] = useState(false) // the From targets (SQuADDS) dialog
  const [squaddsTargets, setSquaddsTargets] = useState(null) // targets From targets opens with, from a Schematic tab link
  const [importing, setImporting] = useState(false) // a design script is being read
  const [importReport, setImportReport] = useState(null) // what the last script import brought in, and how
  const [connOpen, setConnOpen] = useState(null) // the connection whose settings are open in the list
  const [airbridgeRoute, setAirbridgeRoute] = useState(null) // the route the Airbridges tool works on (unset: the open one)
  const [routeSel, setRouteSel] = useState(null) // the route (connection id) whose path is being edited on the canvas
  useEffect(() => {
    // The Airbridges tool follows the route opened in the list or picked on the canvas.
    const picked = routeSel ?? connOpen
    if (picked && doc.connections.some((c) => c.id === picked && c.kind === 'route')) setAirbridgeRoute(picked)
  }, [connOpen, routeSel]) // eslint-disable-line react-hooks/exhaustive-deps
  // The junction tool of a custom junction connection: { id, mode: 'path' | 'junction' } while its paths or junctions
  // are drawn.
  const [jdraw, setJdraw] = useState(null)
  // The circuit editor of a JunctionCircuit instance (template 'custom'):
  // { id, mode: 'select' | 'pad' | 'wire' | 'junction', picked: { type, id } | null }.
  const [cdraw, setCdraw] = useState(null)
  // The sizes of the next wire, junction and pad the circuit editor draws. They are the user's, empty until set.
  const [circuitTool, setCircuitTool] = useState({ wireWidth: undefined, junction: {}, pad: {} })
  // Components and routes selected together with the Select tool or Ctrl+click.
  const [group, setGroup] = useState({ inst: [], route: [] })
  const [rotateBy, setRotateBy] = useState('15')
  const [moveBy, setMoveBy] = useState({ dx: '0.1', dy: '0' })
  const [activeParam, setActiveParam] = useState(null) // { param, index } of the parameter whose dimension is drawn
  const [paramsOpen, setParamsOpen] = useState(false) // a component's Parameters section, folded until opened, then kept open
  const [activeChipId, setActiveChipId] = useState(null) // the stack chip being designed; null is the bottom chip
  const [showHardstopGrid, setShowHardstopGrid] = useState(false) // show the predetermined hardstop positions (not placed)
  const [view3d, setView3d] = useState(false) // the 3D view of the stack instead of the chip's canvas
  const [xrayOn, setXrayOn] = useState(true) // draw the structures of the other chips through this one
  // By default every chip is seen from the top of the stack, through the ones above, so a face-down chip is not flipped
  // over to be worked on. Unticked, a face-down chip is seen from its own patterned face.
  const [topDown, setTopDown] = useState(true)
  // Bumps, hardstops and flux holes: what is put down and how (mm), whether the canvas is putting them down, and which
  // are selected. The sizes are the user's, null until typed.
  const [place, setPlace] = useState(() => ({ kind: 'bump', on: null, ...placeDefaults('bump') }))
  // A pin over or under a component on the facing chip: its CPW width and gap, the user's (µm).
  const [pinSize, setPinSize] = useState({ width: '', gap: '' })
  const [placing, setPlacing] = useState(null) // 'single' (a click puts one down) | 'area' (a dragged rectangle gets a grid) | null
  const [selMarkers, setSelMarkers] = useState(() => new Set())
  const selectMarker = (id, additive = false) => {
    if (id == null) return setSelMarkers(new Set())
    setSelMarkers((cur) => {
      if (!additive) return new Set([id])
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    return undefined
  }
  const selectMarkers = (ids, additive) => setSelMarkers((cur) => new Set([...(additive ? cur : []), ...ids]))
  useEffect(() => setActiveParam(null), [selected])

  // Undo and redo of the document. Edits that arrive as a stream (a handle being dragged, a field being typed in) pass
  // the same `key` and count as one step. Each step also keeps what it changed (`steps`, beside `past`; see
  // utils/docHistory.js), so the History list can take one step back out on its own and keep the steps after it.
  const docRef = useRef(doc)
  const hist = useRef(null)
  if (hist.current === null) {
    // The history is stored with the design, so a refresh keeps it. The undo and redo designs are rebuilt from its steps.
    const kept = loadLayoutHistory()
    if (kept && kept.print === docPrint(doc)) {
      const { past, future } = rebuildHistory(doc, kept.steps, kept.undone)
      hist.current = { past, future, steps: kept.steps, undone: kept.undone, key: null, n: kept.n ?? kept.steps.length }
    } else {
      hist.current = { past: [], future: [], steps: [], undone: [], key: null, n: 0 }
    }
  }
  const [, bumpHistory] = useState(0)
  const setDoc = useCallback((next, key = null, revertOf = null) => {
    const h = hist.current
    if (key && h.key === key && h.steps.length) {
      // The same stream of edits: the last step grows.
      const last = h.steps[h.steps.length - 1]
      h.steps = [...h.steps.slice(0, -1), { ...last, diff: diffDocs(h.past[h.past.length - 1], next), at: Date.now() }]
    } else {
      h.past = [...h.past, docRef.current].slice(-MAX_STEPS)
      h.n += 1
      h.steps = [...h.steps, { n: h.n, at: Date.now(), diff: diffDocs(docRef.current, next), revertOf }].slice(-MAX_STEPS)
    }
    h.future = []
    h.undone = []
    h.key = key
    docRef.current = next
    setDocState(next)
    bumpHistory((n) => n + 1)
  }, [])
  // The shapes of a stack's bumps and hardstops come from their Component Builder files (IndiumBump, HardStop), once
  // the user has drawn them. They are read each time the page opens, so a file just drawn or edited in the builder
  // counts. Every bump and hardstop of the design then follows them, as one undo step with a notice. Without the files,
  // the sizes typed in the Chip stack panel are used.
  const [stackParts, setStackParts] = useState(null)
  useEffect(() => {
    let live = true
    Promise.resolve().then(() => api.layout.stackParts()).then((parts) => {
      if (!live || !parts) return
      applyStackParts(parts)
      setStackParts(parts)
      if (parts.notes?.length) setNotice(parts.notes.join(' · '))
    }).catch(() => {}) // the sizes typed in the Chip stack panel stay
    return () => { live = false }
  }, [])
  useEffect(() => {
    if (!stackParts) return
    const followed = followStackParts(doc, stackParts)
    if (!followed.changed.length) return
    setDoc(followed.doc)
    setNotice(`The bumps and hardstops follow ${PART_FILE.bump} / ${PART_FILE.hardstop} (Component Builder): ${followed.changed.join(', ')}`)
  }, [stackParts, doc, setDoc])
  const undo = useCallback(() => {
    const h = hist.current
    if (!h.past.length) return
    h.future = [docRef.current, ...h.future]
    h.undone = [h.steps[h.steps.length - 1], ...h.undone]
    docRef.current = h.past[h.past.length - 1]
    h.past = h.past.slice(0, -1)
    h.steps = h.steps.slice(0, -1)
    h.key = null
    setDocState(docRef.current)
    bumpHistory((n) => n + 1)
  }, [])
  const redo = useCallback(() => {
    const h = hist.current
    if (!h.future.length) return
    h.past = [...h.past, docRef.current]
    if (h.undone[0]) h.steps = [...h.steps, h.undone[0]]
    h.undone = h.undone.slice(1)
    docRef.current = h.future[0]
    h.future = h.future.slice(1)
    h.key = null
    setDocState(docRef.current)
    bumpHistory((n) => n + 1)
  }, [])
  // Take one History step back out of the design as it is now. The revert is a new step itself, so it can be undone.
  const revertHistoryStep = (n) => {
    const step = hist.current.steps.find((s) => s.n === n)
    if (!step?.diff) return
    const reverted = revertStep(docRef.current, step.diff)
    const what = describeStep(step.diff)
    if (!window.confirm(`Revert "${step.revertOf ? `Reverted: ${step.revertOf}` : what}"?

Only this change is taken back; the changes made after it stay.`)) return
    if (JSON.stringify(reverted.doc) === JSON.stringify(docRef.current)) {
      setNotice(`Nothing to revert for "${what}": ${reverted.skipped.join('; ') || 'it is already undone'}.`)
      return
    }
    setDoc(reverted.doc, null, what)
    if (reverted.skipped.length) setNotice(`Reverted "${what}", except: ${reverted.skipped.join('; ')}.`)
    else setNotice(`Reverted "${what}".`)
  }
  const [historyOpen, setHistoryOpen] = useState(false)
  useEffect(() => {
    // Ctrl+Z undoes, Ctrl+Y or Ctrl+Shift+Z redoes. Form fields keep their own undo.
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const key = e.key.toLowerCase()
      const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)
      if (typing || (key !== 'z' && key !== 'y')) return
      e.preventDefault()
      if (key === 'y' || e.shiftKey) redo()
      else undo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo])
  // The design is written to browser storage a moment after it stops changing, and at once when the page is left or
  // hidden. Writing on every keystroke or drag frame would serialize the whole design and its history each time and
  // wake every other tab of the app.
  const persistTimer = useRef(null)
  const lastStored = useRef(null) // what this tab wrote last, so its own storage event is nothing new
  const flushPersist = useRef(() => {})
  flushPersist.current = () => {
    clearTimeout(persistTimer.current)
    persistTimer.current = null
    const current = docRef.current
    persistLayoutDoc(current)
    lastStored.current = current
    const h = hist.current
    // The history goes with it: its steps, and the print of the design they lead to.
    persistLayoutHistory({ steps: h.steps, undone: h.undone, n: h.n, print: docPrint(current) })
  }
  useEffect(() => {
    if (lastStored.current === doc) return undefined
    clearTimeout(persistTimer.current)
    if (PERSIST_DELAY_MS <= 0) flushPersist.current()
    else persistTimer.current = setTimeout(() => flushPersist.current(), PERSIST_DELAY_MS)
    return undefined
  }, [doc])
  useEffect(() => {
    const flush = () => persistTimer.current && flushPersist.current()
    const onHide = () => document.visibilityState === 'hidden' && flush()
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onHide)
      flush() // the other pages read the design from browser storage once this one is left
    }
  }, [])
  // A connected browser tab changed the design: show its version. This tab's undo steps no longer apply to it.
  const docNow = useRef(doc)
  useEffect(() => {
    docNow.current = doc
  })
  useEffect(
    () =>
      onStored('qudes.layout.doc.v1', () => {
        const next = loadLayoutDoc()
        if (JSON.stringify(next) === JSON.stringify(docNow.current)) return
        hist.current = { past: [], future: [], steps: [], undone: [], key: null, n: hist.current.n }
        docRef.current = next // the build and undo read the design from here
        lastStored.current = next
        setDocState(next)
      }),
    [],
  )
  // An empty design has no build to show.
  const hasInstances = doc.instances.length > 0
  const result = hasInstances ? lastResult : null
  const buildError = hasInstances ? lastError : null

  // Which layout tools can run on this machine; asked again once a tool has been set up here.
  const refreshTools = useCallback(() => {
    api.layout.tools(true).then(setTools).catch((e) => setLibraryError(errorText(e)))
  }, [])
  useEffect(() => {
    let live = true
    api.layout.tools().then((t) => live && setTools(t)).catch((e) => live && setLibraryError(errorText(e)))
    return () => {
      live = false
    }
  }, [])

  // The component library of the current tool.
  const tool = doc.tool
  const toolInfo = tools?.[tool]
  const library = libraries[tool]
  useEffect(() => {
    if (!toolInfo?.available || libraries[tool]) return undefined
    let live = true
    setLibraryError(null)
    api.layout
      .library(tool)
      .then((lib) => live && setLibraries((l) => ({ ...l, [tool]: lib })))
      .catch((e) => live && setLibraryError(errorText(e)))
    return () => {
      live = false
    }
  }, [tool, toolInfo?.available, libraries])

  // Rebuild shortly after the document stops changing. The layout engine does one thing at a time and a build of a big
  // design takes seconds, so builds never queue up behind each other. While one runs, further edits only mark the
  // document as changed, and when it answers, the latest document is built next. Each answer is drawn at once, since it
  // is nearer to the design than nothing.
  const key = useMemo(() => buildKey(doc), [doc])
  const inflight = useRef(false)
  const changed = useRef(false)
  const pump = useRef(null)
  pump.current = async () => {
    if (inflight.current) {
      changed.current = true
      return
    }
    inflight.current = true
    setBuilding(true)
    try {
      do {
        changed.current = false
        const sent = docRef.current
        try {
          const res = await api.layout.build(sent)
          rememberBuild(buildKey(sent), res)
          setResult(res)
          setResultKey(buildKey(sent))
          setBuildError(null)
        } catch (err) {
          setBuildError(errorText(err))
        }
      } while (changed.current)
    } finally {
      inflight.current = false
      setBuilding(false)
    }
  }
  useEffect(() => {
    if (!hasInstances || !toolInfo?.available) return undefined
    if (builtFor(key)) {
      // Built already, because the page came back to it, so it is shown as it is. If a build of another version is
      // running, its answer would be drawn over this one, so this version is built again after it.
      if (inflight.current) changed.current = true
      return undefined
    }
    const timer = setTimeout(() => pump.current(), handleDragging ? DRAG_BUILD_DELAY_MS : BUILD_DELAY_MS)
    return () => clearTimeout(timer)
  }, [key, hasInstances, toolInfo?.available, handleDragging])

  // Reload shows the design as the app keeps it now (what the assistant or another tab wrote) and builds it afresh.
  function reloadDesign() {
    const next = loadLayoutDoc()
    if (JSON.stringify(next) !== JSON.stringify(docRef.current)) {
      hist.current = { past: [], future: [], steps: [], undone: [], key: null, n: hist.current.n }
      docRef.current = next
      setDocState(next)
    }
    if (next.instances.length && toolInfo?.available) pump.current()
  }

  // Run DRC checks what was last built, so a new build makes the last DRC result stale.
  const builtDesign = result?.design ?? null
  useEffect(() => { clearDrc() }, [builtDesign, clearDrc, activeChipId])
  useEffect(() => {
    if (drcFocus && !drc.result?.markers?.includes(drcFocus)) setDrcFocus(null)
  }, [drc.result, drcFocus])
  const focusViolation = (m) => {
    setDrcFocus(m)
    if (!m) return // the one shown was clicked again and is deselected, and the view stays
    setFocusBox((f) => ({ id: (f?.id ?? 0) + 1, box: markerBox(m, DRC_FOCUS_MIN_MM) }))
  }

  // Escape cancels a half-made connection.
  useEscapeWhile(pending, setPending)

  const entries = useMemo(() => library?.components ?? [], [library])
  const entryOf = (name) => entries.find((c) => c.name === name)
  // the user's route tapers (QUDES_TAPER = True): what Smooth connect can put at a route's ends, and what Remove takes out with its route
  const taperSpecs = useMemo(() => taperSpecsOf(entries), [entries])
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase()
    // An internal component (the GDS import's ImportedPolygons) is known to the page, so its instances have their
    // properties, but it is not offered in the library.
    const offered = entries.filter((c) => !c.internal)
    let list = offered
    if (query) list = offered.filter((c) => c.name.toLowerCase().includes(query) || c.category.toLowerCase().includes(query))
    const byCategory = new Map()
    for (const c of list) byCategory.set(c.category, [...(byCategory.get(c.category) ?? []), c])
    return [...byCategory.entries()]
  }, [entries, search])

  const inst = doc.instances.find((i) => i.id === selected) ?? null

  // Several components and routes selected together.
  //
  // `group` is the selection when it holds two or more parts. A single part is `selected` (a component) or `routeSel`
  // (a route). A route's drawn name is `<connection id>_route`. Dragging any part of the group moves all of them, and
  // rotating turns them about their middle. utils/groupEdit.js decides what moves: components nothing places, what a
  // snap places with them, and the waypoints of the routes between them.
  const multi = sizeOf(group) >= 2
  const selectableRoutes = useMemo(() => new Map(doc.connections.filter((c) => c.kind === 'route').map((c) => [routeName(c.id), c.id])), [doc.connections])
  const movingNow = useMemo(() => (multi ? movingSet(doc, group) : null), [doc, group, multi])
  const selectionForCanvas = useMemo(() => ({ parts: new Set([...group.inst, ...group.route.map(routeName)]), size: sizeOf(group) }), [group])
  const movingForCanvas = useMemo(
    () => (movingNow ? { names: new Set([...movingNow.insts, ...movingNow.drawn.map(routeName)]), roots: movingNow.roots } : null),
    [movingNow],
  )
  const clearGroup = () => setGroup({ inst: [], route: [] })
  const currentSelection = () => (multi ? group : { inst: selected ? [selected] : [], route: routeSel ? [routeSel] : [] })
  function commitSelection(sel) {
    if (sizeOf(sel) >= 2) {
      setGroup(sel)
      setSelected(null)
      setRouteSel(null)
    } else {
      clearGroup()
      setSelected(sel.inst[0] ?? null)
      setRouteSel(sel.route[0] ?? null)
    }
  }
  // A drawn name as a selection part: ['inst', id], ['route', connection id], or null.
  const partOf = (name) => {
    if (doc.instances.some((i) => i.id === name)) return ['inst', name]
    if (selectableRoutes.has(name)) return ['route', selectableRoutes.get(name)]
    return null
  }
  function toggleSelect(name) {
    const part = partOf(name)
    if (part) commitSelection(toggled(currentSelection(), part[0], part[1]))
  }
  function selectMany(names, additive) {
    const sel = { inst: [], route: [] }
    for (const n of names) {
      const part = partOf(n)
      if (part) sel[part[0]].push(part[1])
    }
    commitSelection(additive ? united(currentSelection(), sel) : sel)
  }
  // The notice for parts a move left in place, or null when everything moved.
  const stayedPut = (m) => (m.skipped.length ? `${m.skipped.join(', ')} stayed: it is locked or placed by a snap connection.` : null)
  function groupMove(dx, dy) {
    if (!movingNow || (!movingNow.roots.length && !movingNow.routes.length)) {
      return setNotice('Nothing in the selection can be moved: its components are locked or placed by a snap connection.')
    }
    setDoc(moveGroup(doc, movingNow, dx, dy))
  }
  // Turn the selection: several parts about their middle, or one selected component about its own origin. Components
  // that snap connections place on them follow, as when moving.
  function rotateSelection(deg) {
    let moving = movingNow
    if (!moving && selected && doc.instances.some((i) => i.id === selected)) moving = movingSet(doc, { inst: [selected], route: [] })
    if (!moving || !Number.isFinite(deg) || deg === 0) return
    if (tool !== 'metal' && deg % 90) return setNotice('This tool places components at multiples of 90 degrees.')
    if (!moving.roots.length) return setNotice('Nothing in the selection can be turned: its components are locked or placed by a snap connection.')
    setDoc(rotateGroup(doc, moving, deg, pivotOf(doc, moving, result?.instances)))
  }
  function removeSelection() {
    if (!window.confirm(`Remove ${describeSelection(group)}?`)) return
    let next = doc
    for (const id of group.route) next = removeConnection(next, id)
    for (const id of group.inst) next = removePart(next, id, taperSpecs)
    setDoc(next)
    clearGroup()
  }
  useEffect(() => {
    // A part picked in a list takes the selection back to one part.
    if ((selected || routeSel) && sizeOf(group) > 0) clearGroup()
    // A picked component is the selection, not the route as well.
    if (selected && routeSel) setRouteSel(null)
  }, [selected, routeSel]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Parts that are gone (removed, undone) leave the selection.
    const live = {
      inst: group.inst.filter((id) => doc.instances.some((i) => i.id === id)),
      route: group.route.filter((id) => doc.connections.some((c) => c.id === id)),
    }
    if (live.inst.length !== group.inst.length || live.route.length !== group.route.length) commitSelection(live)
  }, [doc]) // eslint-disable-line react-hooks/exhaustive-deps
  // The page's plain keys (no modifier). The listener is added once and calls the latest handler through this ref.
  const keysRef = useRef(null)
  keysRef.current = (e) => {
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (e.defaultPrevented) return // a route waypoint already took the key
      if (jdraw || cdraw) return // the junction tools use these keys for a path point or the picked pad, wire or junction
      // Remove what is selected: several parts (after asking), a component, a route, or bumps and hardstops.
      if (multi) removeSelection()
      else if (selected && doc.instances.some((i) => i.id === selected)) {
        setDoc(removePart(doc, selected, taperSpecs))
        setSelected(null)
      } else if (routeSel && doc.connections.some((c) => c.id === routeSel)) {
        setDoc(removeConnection(doc, routeSel))
        setRouteSel(null)
      } else if (selMarkers.size && [...selMarkers].some((id) => markerById(doc, id))) {
        setDoc(removeMarkers(doc, [...selMarkers]))
        setSelMarkers(new Set())
      } else if (connOpen && doc.connections.some((c) => c.id === connOpen)) {
        setDoc(removeConnection(doc, connOpen))
        setConnOpen(null)
      } else return
      e.preventDefault()
      return
    }
    if (e.key === 'Escape') {
      clearGroup()
      setRouteSel(null)
      return
    }
    if (e.key.toLowerCase() === 'r' && !multi && !selected && selMarkers.size && [...selMarkers].some((id) => markerById(doc, id))) {
      // R turns the selected bumps, hardstops and flux holes about their middle, merged groups as a whole.
      e.preventDefault()
      const turned = rotateMarkers(doc, [...selMarkers], e.shiftKey ? -90 : 90)
      if (turned.error) setNotice(`Not turned: ${turned.error}`)
      else setDoc(turned.doc)
      return
    }
    if (e.key.toLowerCase() === 'r' && (multi || selected)) {
      e.preventDefault()
      rotateSelection(e.shiftKey ? -90 : 90)
    }
  }
  useEffect(() => {
    const onKey = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName) || e.target?.isContentEditable) return
      keysRef.current?.(e)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // A stack of chips. The canvas shows one chip, in its own frame, with the others seen through it. Everything placed
  // goes on that chip, and selecting something on another chip brings that chip up.
  const stacked = isStacked(doc)
  const foundries = useFoundries()
  const foundry = foundryOf(doc)
  setBumpRules(bumpRulesOf(foundry)) // the foundry's bump rules for every check below (bumpRules.js)
  const { setRuleset } = drc
  useEffect(() => {
    if (foundry !== 'none') setRuleset(foundry)
  }, [foundry, setRuleset])
  const activeId = stacked ? (chipById(doc, activeChipId) ? activeChipId : bottomChipId(doc)) : null
  // The chip key under which the build reports ground fillets. A single chip's is '' (ground_fillets.SINGLE_CHIP).
  const filletChip = activeId ?? ''
  const chipOfId = (id) => {
    const instance = doc.instances.find((x) => x.id === id)
    return instance ? chipOfInstance(doc, instance) : null
  }
  const onActiveChip = (id) => !stacked || chipOfId(id) === activeId
  useEffect(() => {
    if (!stacked) return
    const own = selected ?? doc.connections.find((c) => c.id === routeSel)?.a.instance
    const chip = own && chipOfId(own)
    if (chip && chip !== activeId) setActiveChipId(chip)
  }, [selected, routeSel]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => clearGroup(), [activeId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!stacked) {
      setView3d(false)
      // A single chip only has flux holes.
      setPlace((pl) => (pl.kind === 'hole' ? pl : { ...pl, kind: 'hole', ...placeDefaults('hole') }))
    }
  }, [stacked])
  // The chip a new bump stands on: the one asked for, else the chip under the one shown, or the bottom chip when the
  // one shown is the bottom one.
  const belowIds = stackOf(doc).slice(0, -1).map((c) => c.id)
  const standsOn = belowIds.includes(place.on) ? place.on : (() => {
    const ids = stackOf(doc).map((c) => c.id)
    const shownIndex = ids.indexOf(activeId)
    return shownIndex > 0 ? ids[shownIndex - 1] : belowIds[0] ?? null
  })()
  // The part file's size and shape win over the panel's.
  const placeNow = { ...placeOf(place), on: place.kind === 'hole' ? activeId : standsOn }
  // Every size is the user's, so the canvas stops putting parts down when a size it needs is no longer set.
  const placeBlocked = placing ? placeMissing(doc, placeNow, placing === 'area' ? 'grid' : 'single').length > 0 : false
  useEffect(() => {
    if (placeBlocked) setPlacing(null)
  }, [placeBlocked])
  // Fill a grid over the rectangle drawn on the canvas (in the frame of the chip shown), or over the whole chip when
  // none is drawn.
  const fillGridNow = (area) => {
    const filled = fillGrid(doc, designReady, { ...placeNow, area, frame: activeId })
    if (filled.error) return setNotice(filled.error)
    const ruled = filled.refused ? filled.refused.zone + filled.refused.gap : 0
    // Of the points left out, the ones the bump rules refused: in a corner zone, or too near a bump already there.
    let rules = ''
    if (ruled) {
      const reasons = [
        filled.refused.zone && `${filled.refused.zone} in a corner zone`,
        filled.refused.gap && `${filled.refused.gap} too near another bump`,
      ]
      rules = ` - ${reasons.filter(Boolean).join(', ')}`
    }
    if (!filled.ids.length) {
      return setNotice(`No room for more: every grid point is taken, off the chip, too near a structure or against the bump rules${filled.skipped ? ` (${filled.skipped} left out${rules})` : ''}.`)
    }
    setDoc(filled.doc)
    setSelMarkers(new Set(filled.ids))
    setNotice(`${filled.ids.length} placed${filled.skipped ? `; ${filled.skipped} grid points left out (taken, on or near a structure, or against the bump rules${rules})` : ''}. Delete removes them while they are selected.`)
    return undefined
  }
  // Why a bump may not go to (lx, ly) of the chip shown, or null. Checks a new bump (as the panel defines new ones), or
  // bump `id` moved there.
  const bumpCheck = useCallback((lx, ly, id = null) => {
    const [x, y] = sharedOf(doc, activeId, [lx, ly])
    if (id != null) return updateFixtureChecked(doc, id, { x: round4(x), y: round4(y) }).error ?? null
    if (placeNow.kind !== 'bump') return null
    return bumpRefusal(doc, { kind: 'bump', shape: placeNow.shape, size: placeNow.size, x: round4(x), y: round4(y), chip: placeNow.on }, null)
  }, [doc, activeId, placeNow.kind, placeNow.shape, placeNow.size, placeNow.on])
  const bumpZones = useMemo(() => (placing && placeNow.kind === 'bump' ? bumpZonesIn(doc, activeId) : []), [placing, placeNow.kind, doc, activeId])
  useEscapeWhile(placing, setPlacing)
  const instResult = inst ? result?.instances?.[inst.id] : null
  const instEntry = inst ? entryOf(inst.component) : null
  const instError = inst ? result?.errors?.[inst.id] : null
  const snapParent = inst ? doc.connections.find((c) => c.kind === 'snap' && c.b.instance === inst.id) : null
  const isMetal = tool === 'metal'

  // Drag handles for the selected component's parameters. The backend measures which edge each numeric parameter moves
  // (services/layout/sensitivity.py), and dragging that edge changes the parameter (utils/paramHandles.js).
  const pose = instResult ? { x: instResult.x, y: instResult.y, rotation: instResult.rotation, mirror: instResult.mirror } : null
  const handleKey = inst && pose ? JSON.stringify([inst.id, inst.component, inst.params, pose]) : null
  useEffect(() => {
    if (!showHandles || !handleKey || !toolInfo?.available || handleDragging) return undefined
    const [id, , , where] = JSON.parse(handleKey)
    const seq = ++handleSeq.current
    const timer = setTimeout(async () => {
      setHandleState((s) => ({ ...s, loading: true, error: null }))
      try {
        const data = await api.layout.sensitivity(docRef.current, id, where)
        if (seq === handleSeq.current) setHandleState({ loading: false, data, error: null })
      } catch (err) {
        if (seq === handleSeq.current) setHandleState({ loading: false, data: null, error: errorText(err) })
      }
    }, HANDLE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [handleKey, showHandles, toolInfo?.available, handleDragging])
  const handles = showHandles && inst && handleState.data?.instance === inst.id ? flattenHandles(handleState.data) : []

  // Set a parameter of any placed part to a number. Smart measure uses it to set the parameter a measured gap or width
  // is made of. The parameter may be a plain option or, for a claw length, a value inside the connection_pads option.
  function setInstanceParam(instId, spec, number) {
    // A junction connection's drawing is set through its connection, not here.
    if (junctionComponents?.has(instId)) return false
    const route = doc.connections.find((c) => c.kind === 'route' && `${c.id}_route` === instId)
    if (route) {
      // A route's length (a lead, the meander spacing, ...) is set on the connection, with its unit.
      const stored = storeValue({ param: spec.name, index: null, unit: spec.unit }, number, route.params?.[spec.name] ?? '')
      setDoc(setConnectionParam(doc, route.id, stored.name, stored.value))
      return true
    }
    const target = doc.instances.find((i) => i.id === instId)
    const entry = target && entryOf(target.component)
    const top = spec.path ? spec.path[0] : spec.name
    const param = entry?.params.find((p) => p.name === top)
    if (!target || !param) return false
    const current = target.params[top] ?? param.default
    const stored = storeValue({ param: spec.name, index: spec.index ?? null, unit: spec.unit, path: spec.path }, number, current)
    setDoc(setParam(doc, instId, stored.name, stored.value, param.default))
    return true
  }

  // The parameters Smart measure offers for a measured span from `a` to `b` on part `instId`.
  async function rulerParamsOf(instId, a, b, axis = null) {
    // A junction connection's drawing is placed by the build and is not measured alone.
    if (junctionComponents?.has(instId)) return []
    // Where the build put every component, so a route on the measured one is built with the component at its far end.
    const poseOf = (info) => ({ x: info.x, y: info.y, rotation: info.rotation ?? 0, mirror: Boolean(info.mirror) })
    const poses = Object.fromEntries(Object.entries(result?.instances ?? {}).map(([id, info]) => [id, poseOf(info)]))
    const info = result?.instances?.[instId]
    return (await api.layout.rulerParams(doc, instId, [a, b], info ? poseOf(info) : null, axis, poses)).params
  }

  function applyHandle(handle, number, key) {
    const top = handle.path ? handle.path[0] : handle.param
    const spec = instEntry?.params.find((p) => p.name === top)
    if (!inst || !spec) return false
    const current = inst.params[top] ?? spec.default
    const stored = storeValue(handle, number, current)
    setDoc(setParam(doc, inst.id, stored.name, stored.value, spec.default), key)
    return true
  }

  function onParamDrag(handle, delta, final) {
    if (!applyHandle(handle, newNumber(handle, delta), `drag:${inst?.id}:${handle.key}`)) return
    setHandleDragging(!final)
    if (final) hist.current.key = null
  }

  // A value typed into a handle's box sets the parameter to exactly that value.
  function onParamType(handle, number) {
    applyHandle(handle, number)
  }

  // A Qiskit Metal route of the default "path" style is a straight line between its pins, bent through waypoints
  // (`anchors`, mm). It has no total length, and its guide is edited on the canvas.
  const isPathRoute = (c) => tool === 'metal' && c.kind === 'route' && (c.params?.style ?? 'path') === 'path'
  // Paths and meanders both run through waypoints (`anchors`) that can be moved, locked, and given leads and fillets on
  // the canvas.
  const isEditableRoute = (c) => tool === 'metal' && c.kind === 'route' && ['path', 'meander'].includes(c.params?.style ?? 'path')
  const pinOf = (end) => result?.instances?.[end.instance]?.ports?.find((p) => p.name === end.port)
  // Where a built pin is and the direction out of it.
  const outOf = (pin) => {
    const rad = ((pin.angle ?? 0) * Math.PI) / 180
    return { pin: [pin.x, pin.y], dir: [Math.cos(rad), Math.sin(rad)] }
  }
  // Where a path starts and ends: out of each pin by its lead, which is at least half the trace width (Metal's minimum).
  function routeEnds(c) {
    const [pa, pb] = [pinOf(c.a), pinOf(c.b)]
    if (!pa || !pb) return null
    const end = (pin, text) => {
      const mm = leadMm(text)
      const half = (pin.width || 0.01) / 2
      return { ...outOf(pin), mm, half, tip: leadTip([pin.x, pin.y], pin.angle ?? 0, mm, half) }
    }
    // A lead nobody set is as long as the fillet, since anything shorter leaves a sharp turn.
    const fillet = c.params?.fillet ?? globalFillet
    // Out of a round socket the route runs straight past the socket, its gap and its fillet before the first corner,
    // as the build does.
    const socket = c.params?.socket ?? 'none'
    const clear = socket === 'none' ? 0 : leadMm(c.params?.socket_radius ?? '50um') + leadMm(c.params?.trace_gap || '6um') + leadMm(c.params?.socket_fillet ?? '10um') + leadMm(fillet)
    const lead = (text, which) => (socket === which || socket === 'both' ? `${Math.max(leadMm(text), clear) * 1000}um` : text)
    return { a: end(pa, lead(c.params?.start_lead ?? fillet, 'start')), b: end(pb, lead(c.params?.end_lead ?? fillet, 'end')) }
  }
  useEffect(() => {
    if (routeSel) setConnOpen(routeSel) // selecting a route on the canvas opens it in the list
  }, [routeSel])
  const routeConn = routeSel ? doc.connections.find((c) => c.id === routeSel && isEditableRoute(c)) : null
  const globalFillet = (library?.route_params ?? []).find((sp) => sp.name === 'fillet')?.default
  // The length (mm) asked of the piece that ends at the second pin's lead, the one piece with no waypoint to hold it.
  const lastLength = (c) => {
    const asked = c?.params?.last_piece_length
    return Number.isFinite(asked) && asked > 0 ? asked : null
  }

  // The length (mm) of a route drawn pin to pin without any meander: its pieces, with rounded corners, and both leads.
  const pinToPin = (edit) => {
    const chain = [edit.a, ...edit.points, edit.b]
    const fillet = edit.fillet ? leadMm(edit.fillet) : 0.04
    const lead = (l) => Math.max(l.mm, l.half)
    return pieceLengths(chain, edit.points, fillet).reduce((a, b) => a + b, 0) + lead(edit.leads.a) + lead(edit.leads.b)
  }

  // A meander, or any route with a length asked of a piece, is generated: the build says where its corners are, from
  // lead tip to lead tip. The guide follows them, so every piece of the drawn route has its own handle.
  //
  // The first edit makes those points the route's waypoints (commitRoute). A meander stays a meander with its total
  // length, now in 'edited' mode: the points stay as they are, and the unlocked U-turns move to keep the length when a
  // piece is moved. Any other route becomes a plain path through the points.
  const generatedPoints = (c) => {
    const guide = result?.connections?.find((x) => x.id === c.id)?.guide
    // A route with no waypoints is drawn with right angles between the leads; the corners the build adds are its points
    // to edit.
    const unedited = (c.params?.style ?? 'path') === 'meander' && c.params?.meander_mode !== 'edited'
    const generates = unedited || targetCount(anchorsOf(c), lastLength(c)) > 0 || anchorsOf(c).length === 0
    if (!(generates && Array.isArray(guide) && guide.length >= 3)) return null
    // A corner of the drawn route that is one of its waypoints shows as that waypoint, with its lock and its fillet.
    const own = anchorsOf(c)
    return guide.slice(1, -1).map((p) => own.find((a) => Math.abs(a[0] - p[0]) < 1e-5 && Math.abs(a[1] - p[1]) < 1e-5) ?? roundPoint([p[0], p[1]]))
  }
  const editPoints = (c) => generatedPoints(c) ?? anchorsOf(c)

  const routeEdit = (() => {
    const ends = routeConn && routeEnds(routeConn)
    if (!ends) return null
    // The component at each end with everything snapped to it (a taper and the short to ground it sits on). Align
    // points takes a click on any of them for that end.
    const snapped = (id) => {
      const group = new Set([id])
      for (let grew = true; grew; ) {
        grew = false
        for (const x of doc.connections) {
          if (x.kind !== 'snap') continue
          const [p, q] = [x.a.instance, x.b.instance]
          if (group.has(p) !== group.has(q)) {
            group.add(group.has(p) ? q : p)
            grew = true
          }
        }
      }
      return [...group]
    }
    return {
      id: routeConn.id,
      a: ends.a.tip,
      b: ends.b.tip,
      points: editPoints(routeConn),
      last: generatedPoints(routeConn) ? null : lastLength(routeConn),
      generated: Boolean(generatedPoints(routeConn)),
      fillet: routeConn.params?.fillet ?? globalFillet,
      leads: { a: ends.a, b: ends.b },
      endParts: { a: snapped(routeConn.a.instance), b: snapped(routeConn.b.instance) },
    }
  })()
  // Every path route with its ends (the lead tips) and waypoints. Smart measure moves pieces of them.
  const routeGuides = tool === 'metal'
    ? new Map(
        doc.connections
          .filter((c) => isEditableRoute(c) && onActiveChip(c.a.instance) && routeEnds(c))
          .map((c) => {
            const ends = routeEnds(c)
            return [routeName(c.id), { id: c.id, a: ends.a.tip, b: ends.b.tip, points: anchorsOf(c), leads: { a: ends.a, b: ends.b } }]
          }),
      )
    : null
  const highlightNames = useMemo(() => {
    if (!hover) return null
    if (hover.instance) return { parts: new Set([hover.instance]), links: new Set() }
    const c = doc.connections.find((x) => x.id === hover.conn)
    return c ? { parts: new Set([c.a.instance, c.b.instance]), links: new Set([routeName(c.id)]) } : null
  }, [hover, doc.connections])
  // A junction connection's drawing (its junctions `<id>_jj`, `<id>_jj2`, ... and cut-outs `<id>_cut_a` and `_b`, as
  // the build reports them): a click on one opens the connection. Drawn route names map back to their connections the
  // same way.
  let junctionComponents = null
  let routeComponents = null
  if (tool === 'metal') {
    const onChip = doc.connections.filter((c) => onActiveChip(c.a.instance))
    junctionComponents = junctionParts(onChip.filter((c) => c.kind === 'junction'), result?.connections)
    routeComponents = new Map(onChip.filter((c) => isEditableRoute(c)).map((c) => [routeName(c.id), c.id]))
  }

  // Putting a component into the middle of a route.
  //
  // The route is divided in two (A to the component's first pin, its second pin to B). When asked, the component is
  // snapped onto the route's line and turned to run along it. A component dropped on a route offers this, and each
  // route has a panel for it.
  const DROP_MM = 0.25 // how near (mm) a dropped component must be to a route to offer inserting it
  const chainOfRoute = (c) => {
    const ends = routeEnds(c)
    if (!ends) return null
    return isPathRoute(c) ? [ends.a.tip, ...anchorsOf(c), ends.b.tip] : [ends.a.pin, ends.b.pin]
  }
  // The built pins of `instId` that no connection uses.
  const openPins = (instId) => {
    const used = (c, p) => (c.a.instance === instId && c.a.port === p.name) || (c.b.instance === instId && c.b.port === p.name)
    return (result?.instances?.[instId]?.ports ?? []).filter((p) => !doc.connections.some((c) => used(c, p)))
  }
  // The middle of the built bounding box of `instId`'s drawn shapes, or null when it has none.
  const centerOf = (instId) => {
    const shapes = (result?.design?.shapes ?? []).filter((sh) => sh.component === instId && !sh.helper)
    const xs = shapes.flatMap((sh) => sh.polygons.flatMap((poly) => poly.flatMap((ring) => ring.map((pt) => pt[0]))))
    const ys = shapes.flatMap((sh) => sh.polygons.flatMap((poly) => poly.flatMap((ring) => ring.map((pt) => pt[1]))))
    return xs.length ? [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2] : null
  }

  function insertInto(connId, instId, pinIn, pinOut, snap = true) {
    const c = doc.connections.find((x) => x.id === connId)
    const inst = doc.instances.find((i) => i.id === instId)
    const info = result?.instances?.[instId]
    if (!c || !inst || !info) return
    const chain = chainOfRoute(c)
    let next = doc
    let piece = 0
    if (chain) {
      const here = centerOf(instId) ?? [info.x, info.y]
      const near = nearestOnChain(chain, here)
      piece = near.piece
      if (snap) {
        if (inst.locked) return setNotice(`${instId} is locked: unlock it so it can be snapped onto the route, or insert it without snapping.`)
        if (info.placed_by) return setNotice(`${instId} is positioned by a connection, so it cannot be snapped onto the route.`)
        const [a, b] = [chain[near.piece], chain[near.piece + 1]]
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
        const placed = placeOnRoute({
          pose: { x: info.x, y: info.y, rotation: info.rotation ?? 0 },
          ports: info.ports,
          pinIn,
          pinOut,
          at: near.point,
          dir: [(b[0] - a[0]) / len, (b[1] - a[1]) / len],
          snap90: tool !== 'metal',
        })
        next = updateInstance(next, instId, { x: placed.x, y: placed.y, rotation: placed.rotation })
        // Tools other than Metal turn components by right angles only, so the pins can end up off the line.
        if (placed.off > PIN_OFF_ROUTE_MM) setNotice(`${instId}'s pins are ${(placed.off * 1000).toFixed(0)} µm off the route's line (this tool turns components by right angles only), so the routes bend there.`)
        else setNotice(null)
      }
    }
    const split = splitRoute(next, connId, instId, pinIn, pinOut, piece)
    if (split.error) return setNotice(split.error)
    setDoc(split.doc)
    setSelected(instId)
    setInsertPanel(null)
    setDropSuggest(null)
  }

  // Move a sliding component that sits in a route (two route pieces end at its pins). Moved, it goes to the nearest
  // point of the route as it is, instead of the routes following it: the route keeps its path and its waypoints are
  // shared out again. Returns the new document, or null when the component cannot slide.
  function slideMove(id, x, y) {
    const inst = doc.instances.find((i) => i.id === id)
    const info = result?.instances?.[id]
    const pieces = routePiecesOf(doc, id)
    if (!inst?.slide || !info || !pieces) return null
    const [chainIn, chainOut] = [chainOfRoute(pieces.into), chainOfRoute(pieces.out)]
    const base = centerOf(id) ?? [info.x, info.y]
    const slid = slideAlongRoute({
      chainIn, chainOut, here: [base[0] + (x - inst.x), base[1] + (y - inst.y)],
      pose: { x: info.x, y: info.y, rotation: info.rotation ?? 0 }, ports: info.ports ?? [],
      pinIn: pieces.into.b.port, pinOut: pieces.out.a.port, snap90: tool !== 'metal',
    })
    if (!slid) return null
    let next = updateInstance(doc, id, { x: slid.x, y: slid.y, rotation: slid.rotation })
    if (isPathRoute(pieces.into)) next = setConnectionParam(next, pieces.into.id, 'anchors', slid.anchorsIn.length ? slid.anchorsIn : null)
    if (isPathRoute(pieces.out)) next = setConnectionParam(next, pieces.out.id, 'anchors', slid.anchorsOut.length ? slid.anchorsOut : null)
    return next
  }

  // A component that can go into route `c`: not one of its ends, and with two free pins.
  const insertable = (c, i) => i.id !== c.a.instance && i.id !== c.b.instance && openPins(i.id).length >= 2

  function openInsertPanel(connId, instId) {
    const pins = throughPins(openPins(instId)) ?? ['', '']
    setInsertPanel({ connId, inst: instId, pinIn: pins[0], pinOut: pins[1], snap: true })
  }

  // "Insert a component…" on route `c`. Free pins come from the build, and a component added since the last build has
  // none yet. So while the design is building, or waiting to build, the click waits and opens the panel when the build
  // is in.
  const NO_INSERTABLE = 'Add a component with two free pins to put into this route.'
  const STILL_BUILDING = 'The design is still building: the component list opens when it has finished.'
  const upToDate = !building && resultKey === key
  function startInsert(c) {
    const first = doc.instances.find((i) => insertable(c, i))
    if (first) {
      setInsertWait(null)
      return openInsertPanel(c.id, first.id)
    }
    if (!upToDate && !buildError) {
      setInsertWait(c.id)
      return setNotice(STILL_BUILDING)
    }
    setInsertWait(null)
    return setNotice(NO_INSERTABLE)
  }
  useEffect(() => {
    if (!insertWait || (!upToDate && !buildError)) return
    const c = doc.connections.find((x) => x.id === insertWait)
    setInsertWait(null)
    setNotice((n) => (n === STILL_BUILDING ? null : n))
    if (c) startInsert(c)
  }, [insertWait, upToDate, buildError]) // eslint-disable-line react-hooks/exhaustive-deps

  // After a component is moved on the canvas, offer to insert it when it now lies on a route it could go into.
  function suggestInsert(id, x, y) {
    const inst = doc.instances.find((i) => i.id === id)
    const info = result?.instances?.[id]
    const used = doc.connections.some((c) => c.a.instance === id || c.b.instance === id)
    if (!inst || !info || info.placed_by || used || openPins(id).length < 2) return setDropSuggest(null)
    const base = centerOf(id) ?? [inst.x, inst.y]
    const here = [base[0] + (x - inst.x), base[1] + (y - inst.y)]
    let best = null
    for (const c of doc.connections) {
      if (c.kind !== 'route') continue
      const chain = chainOfRoute(c)
      const near = chain && nearestOnChain(chain, here)
      if (near && near.dist < DROP_MM && (!best || near.dist < best.dist)) best = { connId: c.id, dist: near.dist }
    }
    setDropSuggest(best ? { instId: id, connId: best.connId } : null)
  }

  // Shorts to ground.
  //
  // A termination is stored as a point on the end edge in the component's own frame, so it follows the component. The
  // backend finds the end edge again at every build (services/layout/terminations.py).
  const poseOfInstance = (id) => {
    const info = result?.instances?.[id]
    const inst = doc.instances.find((i) => i.id === id)
    if (info && Number.isFinite(info.x)) return { x: info.x, y: info.y, rotation: info.rotation ?? 0 }
    return inst ? { x: inst.x, y: inst.y, rotation: inst.rotation ?? 0 } : null
  }
  const rotated = (v, degrees) => {
    const rad = (degrees * Math.PI) / 180
    return [v[0] * Math.cos(rad) - v[1] * Math.sin(rad), v[0] * Math.sin(rad) + v[1] * Math.cos(rad)]
  }
  const toLocal = (pose, p) => rotated([p[0] - pose.x, p[1] - pose.y], -pose.rotation)
  const toWorld = (pose, local) => {
    const turned = rotated(local, pose.rotation)
    return [pose.x + turned[0], pose.y + turned[1]]
  }

  function onTerminate(instId, point, method) {
    const pose = poseOfInstance(instId)
    if (!pose) return
    const hint = toLocal(pose, point)
    if (method === 'open') {
      const here = terminationsOf(doc, instId).filter((t) => Math.hypot(t.hint[0] - hint[0], t.hint[1] - hint[1]) < TERMINATION_REACH)
      if (!here.length) return setNotice('There is no short to ground at that end.')
      setDoc(here.reduce((d, t) => removeTermination(d, t.id), doc))
      return setNotice(null)
    }
    setDoc(addTermination(doc, instId, hint, method).doc)
    return setNotice(null)
  }

  // Split body: the line drawn on the canvas splits the imported bodies it separates (backend split_body). The new
  // document goes in through setDoc, so Undo takes it back. Returns the message to show when nothing was split or the
  // split failed, else null.
  async function onSplit(points) {
    try {
      const answer = await api.layout.splitBody(doc, points, activeId)
      if (!answer.split?.length) return answer.message || 'The line does not separate any imported body.'
      setDoc(answer.doc)
      setNotice(answer.message)
      return null
    } catch (err) {
      return anyErrorText(err)
    }
  }

  const terminationMarks = (doc.terminations ?? [])
    .filter((t) => onActiveChip(t.instance))
    .map((t) => {
      const pose = poseOfInstance(t.instance)
      const status = result?.terminations?.find((s) => s.id === t.id)
      return pose ? { id: t.id, at: toWorld(pose, t.hint), method: t.method, ok: status ? status.ok : true } : null
    })
    .filter(Boolean)

  // A pin's lead dragged on the canvas. It is stored as the connection's start_lead or end_lead, and the piece that
  // leaves the lead's end at a right angle moves along with it (utils/routeEdit.js moveLead).
  function onLeadChange(id, which, mm, final) {
    const c = doc.connections.find((x) => x.id === id)
    const ends = c && routeEnds(c)
    if (!ends) return
    const [mine, other] = which === 'a' ? [ends.a, ends.b] : [ends.b, ends.a]
    const len = Math.max(mm, mine.half)
    const tipNew = [mine.pin[0] + mine.dir[0] * len, mine.pin[1] + mine.dir[1] * len]
    const moved = moveLead(mine.pin, mine.tip, tipNew, editPoints(c), other.tip, { reverse: which === 'b' })
    // How far the lead got along its direction; a locked point may stop it short.
    const reached = Math.max(0, (moved.tip[0] - mine.pin[0]) * mine.dir[0] + (moved.tip[1] - mine.pin[1]) * mine.dir[1])
    // A lead no longer than half the trace width is Metal's minimum, stored as '0um'.
    const longerThanMinimum = reached > mine.half + 1e-9
    let next = setConnectionParam(doc, id, which === 'a' ? 'start_lead' : 'end_lead', longerThanMinimum ? leadText(reached) : '0um')
    const leadMmNow = longerThanMinimum ? reached : mine.half
    const leads = which === 'a' ? { a: leadMmNow } : { b: leadMmNow }
    next = commitRoute(next, c, moved.points, null, leads)
    setDoc(next, `lead:${id}:${which}`)
    if (final) hist.current.key = null
  }

  // The length (mm) a meander has to have from pin to pin: what is asked for, as typed.
  const totalOf = (c) => totalMm(c.params?.total_length ?? (library?.route_params ?? []).find((sp) => sp.name === 'total_length')?.default ?? '4mm')

  // The corner radius of a route (mm): its own fillet, else the library's, else 40 um.
  const filletMmOf = (c) => {
    const fillet = c.params?.fillet ?? globalFillet
    return fillet ? leadMm(fillet) : 0.04
  }
  // The pieces between the lead tips `ends`, through `points`, added up (mm).
  const piecesMm = (ends, points, fillet) => pieceLengths([ends.a.tip, ...points, ends.b.tip], points, fillet).reduce((x, y) => x + y, 0)

  // The length (mm) of the route drawn through `points`, pin to pin: the pieces with rounded corners, both leads, and
  // what a coupled line tee at the start adds.
  function drawnLength(c, points, leads = null) {
    const ends = routeEnds(c)
    if (!ends) return 0
    const lead = (e, mm) => Math.max(mm ?? e.mm, e.half)
    const pieces = piecesMm(ends, points, filletMmOf(c))
    return pieces + lead(ends.a, leads?.a) + lead(ends.b, leads?.b) + (result?.connections?.find((x) => x.id === c.id)?.extra_length ?? 0)
  }

  // `points` adjusted so the meander measures `total` mm from pin to pin. The unlocked U-turns that were not just moved
  // (the points that differ from `before`) are pushed out or in. A notice says so when that cannot be done.
  function keepTotal(c, points, before, total, leads = null) {
    const ends = routeEnds(c)
    if (!ends) return points // the pins are not built yet, so there is nothing to measure against
    const fillet = filletMmOf(c)
    const pieces = piecesMm(ends, points, fillet)
    // The leads and what a tee adds; the pieces make up the rest.
    const around = drawnLength(c, points, leads) - pieces
    const near = (p, q) => Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(p[1] - q[1]) < 1e-9
    const touched = new Set(points.map((p, i) => (before.some((q) => near(p, q)) ? -1 : i)).filter((i) => i >= 0))
    const kept = keepLength(ends.a.tip, points, ends.b.tip, { fillet, target: total - around, touched })
    if (!kept.reached) {
      if (kept.adjustable) setNotice(`The total length of ${c.id} cannot be kept: the U-turns that are free cannot take up the difference.`)
      else setNotice(`The total length of ${c.id} cannot be kept: no U-turn of the meander is unlocked and free to take up the difference. Unlock one, or change the total length.`)
    }
    return kept.points
  }

  // The doc with the connection's waypoints set to `points`.
  //
  // `baseline` is the points they were changed from, when that is not what is stored (during a drag). `leads` holds the
  // lead lengths when they changed too. For a generated route (a drawn meander), `points` are the points of the route
  // as drawn. Those that were waypoints keep their lock and fillet, the lengths asked of its pieces (which the drawing
  // already carries out) are dropped, and a meander becomes an 'edited' one, kept to its total length.
  function commitRoute(base, c, points, baseline = null, leads = null, baseAnchors = null) {
    const style = c.params?.style ?? 'path'
    const gen = generatedPoints(c)
    // A meander with its spacing locked stays a meander to its total length, and the build draws its U-turns at that
    // spacing. Only the route's own corners (its waypoints) move: each dragged one goes where it was dragged, and the
    // meander is drawn again in the room the route then has. The same goes for a drawn meander whose lead was dragged:
    // the U-turns as drawn would stay put while the piece at the lead moved and could cross it, so the build draws them
    // again, clear of the route.
    const spacingLocked = c.params?.spacing_locked && c.params?.meander_mode !== 'free'
    if (gen && style === 'meander' && (spacingLocked || leads)) {
      const before = baseline ?? editPoints(c)
      const anchors = baseAnchors ?? anchorsOf(c)
      const near = (p, q) => Math.abs(p[0] - q[0]) < 1e-5 && Math.abs(p[1] - q[1]) < 1e-5
      let moved = false
      let next = anchors
      if (points.length === before.length) {
        next = anchors.map((a) => {
          const i = before.findIndex((q) => near(q, a))
          if (i < 0 || (near(points[i], before[i]) && isLocked(points[i]) === isLocked(a))) return a
          moved = true // moved, locked or unlocked
          return makePoint(points[i][0], points[i][1], isLocked(points[i]), filletOf(a))
        })
      }
      if (!moved) {
        if (!leads) setNotice(`The spacing of ${c.id}'s meander is locked: the build draws its U-turns. Move the route's own corners (the squares the meander does not make) or its leads - or unlock the spacing to edit the U-turns.`)
        return base
      }
      return setConnectionParam(base, c.id, 'anchors', next)
    }
    const keeps = style === 'meander' && (gen || c.params?.meander_mode === 'edited')
    const before = baseline ?? editPoints(c)
    let next = base
    let pts = points
    if (gen) {
      const old = anchorsOf(c)
      pts = points.map((p) => {
        const waypoint = p.length === 2 && old.find((q) => Math.abs(q[0] - p[0]) < 1e-6 && Math.abs(q[1] - p[1]) < 1e-6)
        return waypoint ? makePoint(p[0], p[1], isLocked(waypoint), filletOf(waypoint)) : p
      })
      next = setConnectionParam(next, c.id, 'last_piece_length', null)
      if (keeps) {
        // The length it has to measure: as asked, or as drawn for a free meander, which has no length asked for.
        if (c.params?.meander_mode === 'free') next = setConnectionParam(next, c.id, 'total_length', `${Math.round(drawnLength(c, gen) * 1e4) / 1e4}mm`)
        next = setConnectionParam(next, c.id, 'meander_mode', 'edited')
      } else {
        next = setConnectionParam(next, c.id, 'style', 'path')
        setNotice(`${c.id} is now a plain path through the points of the route as it was drawn: move, push or lock any piece.`)
      }
    }
    if (keeps && pts.length) {
      const total = c.params?.meander_mode === 'free' ? drawnLength(c, gen) : totalOf(c)
      pts = keepTotal(c, pts, before, total, leads)
    }
    return setConnectionParam(next, c.id, 'anchors', pts.length ? pts : null)
  }

  // A new total length for an edited meander, typed or from the calculator. The U-turns take up the change.
  function setTotalLength(base, c, mm) {
    let next = setConnectionParam(base, c.id, 'total_length', `${mm}mm`)
    if (c.params?.meander_mode === 'edited' && anchorsOf(c).length) {
      const pts = keepTotal(c, anchorsOf(c), anchorsOf(c), mm)
      next = setConnectionParam(next, c.id, 'anchors', pts)
    }
    return next
  }

  // A piece of a route is given the length it has to be. A null length gives it back its own length.
  function onPieceLength(id, piece, mm) {
    const c = doc.connections.find((x) => x.id === id)
    if (!c) return
    const points = editPoints(c)
    if (piece < points.length) {
      onRouteChange(id, setLength(points, piece, mm), true)
      return
    }
    setDoc(setConnectionParam(commitRoute(doc, c, points), id, 'last_piece_length', mm), `route:${id}`)
    hist.current.key = null
  }

  // The points a change started from. During a drag every move is a change until the last one, so this holds where the
  // drag began. That way what the drag moved can be told apart from what the length-keeping moved.
  const gestureBase = useRef(null)
  function onRouteChange(id, points, final) {
    const c = doc.connections.find((x) => x.id === id)
    if (!c) return
    const sameGesture = hist.current.key === `route:${id}` && gestureBase.current?.id === id
    if (!sameGesture) gestureBase.current = { id, points: editPoints(c), anchors: anchorsOf(c) }
    setDoc(commitRoute(doc, c, points, gestureBase.current.points, null, gestureBase.current.anchors), `route:${id}`)
    if (final) {
      hist.current.key = null
      gestureBase.current = null
    }
  }

  // Align points: the second of two of the route's points gets the first one's y ('h') or x ('v'). A waypoint is moved.
  // An end moves its component, with all that is snapped to it. When that component is placed by a snap, the
  // component the snaps start from moves instead.
  function alignRoutePoints(id, first, second, axis) {
    const c = doc.connections.find((x) => x.id === id)
    if (!c || routeEdit?.id !== id) return
    const chain = [routeEdit.a, ...routeEdit.points, routeEdit.b]
    const pointOf = (ref) => {
      if (ref.kind === 'wp') return chain[ref.index + 1]
      return ref.which === 'a' ? chain[0] : chain[chain.length - 1]
    }
    const coord = axis === 'h' ? 1 : 0
    const from = pointOf(first)
    const to = pointOf(second)
    if (!from || !to) return
    const offset = from[coord] - to[coord]
    if (Math.abs(offset) < 1e-7) {
      const already = axis === 'h' ? 'level' : 'one above the other'
      return setNotice(`They are ${already} already.`)
    }
    if (second.kind === 'wp') {
      if (isLocked(routeEdit.points[second.index])) return setNotice('The point to move is locked.')
      const moved = [...to]
      moved[coord] = from[coord]
      return onRouteChange(id, moveAt(routeEdit.points, second.index, moved), true)
    }
    const endInstance = c[second.which].instance
    let root = endInstance
    for (let n = 0; n < 50 && result?.instances?.[root]?.placed_by; n += 1) {
      const snap = doc.connections.find((x) => x.id === result.instances[root].placed_by)
      if (!snap) break
      root = snap.a.instance === root ? snap.b.instance : snap.a.instance
    }
    const inst = doc.instances.find((i) => i.id === root)
    if (!inst) return undefined
    if (inst.locked) return setNotice(`${root} is locked.`)
    const patch = axis === 'h' ? { y: roundNm(inst.y + offset, gridUnit) } : { x: roundNm(inst.x + offset, gridUnit) }
    setDoc(updateInstance(doc, root, patch))
    if (root === endInstance) return setNotice(`Moved ${root} to line up.`)
    return setNotice(`Moved ${root} (and what is snapped to it, ${endInstance} too) to line up.`)
  }

  // A junction's metal gap was typed. Its ground-side end (b) moves along the junction, and what is attached to it
  // follows. When a snap holds that end, the snap's gap changes; when it is free, the component itself moves.
  function setJunctionGap(c, input) {
    const state = connState(c.id)
    const gapUm = Number(input.value)
    if (input.value.trim() === '' || !Number.isFinite(gapUm) || gapUm <= 0) {
      input.value = String(state?.metal_gap_um ?? '')
      return undefined
    }
    if (!Number.isFinite(state?.metal_gap_um) || Math.abs(gapUm - state.metal_gap_um) < 1e-6) return undefined
    const pin = (end) => result?.instances?.[end.instance]?.ports?.find((p) => p.name === end.port)
    const pinA = pin(c.a)
    const pinB = pin(c.b)
    if (!pinA || !pinB) return setNotice('Build first: the gap is measured on the built pins.')
    const holder = doc.connections.find((x) => x.kind === 'snap' && x.b.instance === c.b.instance)
    const hold = holder && connState(holder.id)?.hold
    if (holder && !hold) return setNotice(`${c.b.instance} is held by ${holder.id}: build first.`)
    const holdWithGap = hold ? { ...hold, gap: holder.params?.gap ?? 0 } : null
    const change = junctionGapChange([pinA.x, pinA.y], [pinB.x, pinB.y], state.metal_gap_um, gapUm, holdWithGap)
    if (change.error) {
      return setNotice(`${c.b.instance} is held by ${holder.id} across the junction: move ${holder.a.instance}, or change ${holder.id}'s edge.`)
    }
    if (holder) {
      setDoc(setAttachment(doc, holder.id, { gap: roundNm(change.gap, gridUnit) }))
      return setNotice(`${c.id}: metal gap ${gapUm} \u00b5m - ${holder.id} now holds ${c.b.instance} ${roundNm(change.gap * 1000)} \u00b5m off its edge.`)
    }
    const inst = doc.instances.find((i) => i.id === c.b.instance)
    if (!inst) return undefined
    if (inst.locked) return setNotice(`${inst.id} is locked.`)
    setDoc(updateInstance(doc, inst.id, { x: roundNm(inst.x + change.shift[0], gridUnit), y: roundNm(inst.y + change.shift[1], gridUnit) }))
    return setNotice(`${c.id}: metal gap ${gapUm} \u00b5m - ${inst.id} moved ${roundNm(Math.hypot(...change.shift) * 1000)} \u00b5m along the junction.`)
  }

  // Align edges, the canvas tool. The first edge's component is moved once so its edge lines up with the second, or,
  // with `keep`, attached there for good.
  function alignEdges({ first, second, face, gap, keep }) {
    const mirrorOf = (id) => Boolean(doc.instances.find((i) => i.id === id)?.mirror)
    if (keep) {
      // It is held by its edge's middle at the point of the other edge where it is now. Only the gap across changes,
      // not where it sits along the edge.
      const mirrors = { mirror1: mirrorOf(first.instance), mirror2: mirrorOf(second.instance) }
      const along = roundNm(heldAlong(first, second, mirrors), gridUnit)
      const out = addAttachment(doc, second.instance, { ...second.edge, along }, first.instance, { ...first.edge, along: 0 }, { gap, face })
      if (out.error) return setNotice(out.error)
      setDoc(out.doc)
      return setNotice(`${first.instance} is attached to ${second.instance} (${out.id}): it follows it from now on. Its gap and facing are under Connections.`)
    }
    const inst = doc.instances.find((i) => i.id === first.instance)
    if (!inst) return undefined
    if (inst.locked) return setNotice(`${inst.id} is locked.`)
    const placedBy = result?.instances?.[inst.id]?.placed_by
    if (placedBy) {
      return setNotice(`${inst.id} is positioned by ${placedBy}: change that connection (its gap, its edge), or move what it is attached to.`)
    }
    const [dx, dy] = alignShift(first, second, gap)
    if (Math.hypot(dx, dy) < 1e-9) return setNotice('They are lined up already.')
    setDoc(updateInstance(doc, inst.id, { x: roundNm(inst.x + dx, gridUnit), y: roundNm(inst.y + dy, gridUnit) }))
    const offNote = gap ? ` (${roundNm(gap * 1000)} \u00b5m off)` : ''
    return setNotice(`Moved ${inst.id} ${roundNm(Math.hypot(dx, dy) * 1000)} \u00b5m to line its edge up with ${second.label}'s${offNote}.`)
  }

  function chooseTool(next) {
    if (next === tool) return
    if (doc.instances.length) {
      const label = TOOLS.find((t) => t.id === next).label
      if (!window.confirm(`Switch to ${label}? Each tool has its own components, so the current design is cleared.`)) return
    }
    // The foundry, the stack of chips, the etch bias and the GDS grid carry over to the new tool.
    setDoc({
      ...emptyDoc(next, doc.name, foundryOf(doc)),
      chip: doc.chip,
      ...(doc.stack ? { stack: doc.stack } : {}),
      ...(doc.etch_bias ? { etch_bias: doc.etch_bias } : {}),
      ...(doc.gds_grid_um ? { gds_grid_um: doc.gds_grid_um } : {}),
    })
    clearEditor()
  }

  // A design was replaced by another: nothing is selected or half-connected, there is no build and nothing is saved
  // yet. `notice` says what happened.
  function clearEditor(notice = null) {
    setSelected(null)
    setPending(null)
    setResult(null)
    setSaved(null)
    setNotice(notice)
  }

  // The docHash of the design as last opened or saved here, to tell whether the canvas has changes not saved to its
  // file.
  const cleanDoc = useRef(undefined)
  if (cleanDoc.current === undefined) cleanDoc.current = wsStorage.getItem(CLEAN_KEY)
  const markClean = (saved) => {
    cleanDoc.current = docHash(saved)
    try {
      wsStorage.setItem(CLEAN_KEY, cleanDoc.current)
    } catch {
      // Storage is full or blocked. This visit of the page still knows.
    }
  }

  // New and Close both leave an empty, untitled design. Close passes a question that says it closes the open one.
  function newDesign(ask = 'Start a new design? The current one is cleared (save it first to keep it).') {
    if (doc.instances.length && !window.confirm(ask)) return
    // No name until it is saved. The foundry stays.
    setDoc(emptyDoc(tool, '', foundryOf(doc)))
    setFileDir(null)
    clearEditor()
  }

  function duplicate(sourceId = inst?.id, carry = false) {
    const src = doc.instances.find((i) => i.id === sourceId)
    if (!src) return
    const placedAt = result?.instances?.[src.id]
    const parent = doc.connections.find((c) => c.kind === 'snap' && c.b.instance === src.id)
    // A snapped component's stored position is not where it is drawn, so its copy starts where the build put it.
    const at = parent && placedAt ? [placedAt.x, placedAt.y] : null
    const next = duplicateInstance(doc, src.id, at)
    setDoc(next.doc)
    setSelected(next.id)
    // A pasted copy follows the pointer until it is put down, like a component from the library.
    if (carry) setCarrying(next.id)
  }

  // Ctrl+S saves, Ctrl+Shift+S saves as.
  const saveKeys = useRef(null)
  saveKeys.current = (e) => {
    if (!doc.instances.length || saving !== null) return
    e.preventDefault() // not the browser's own "save page"
    doSave(false, e.shiftKey)
  }
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 's') return
      saveKeys.current?.(e)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Several parts at once: copies of the components and of the routes between them, a little to the side, selected.
  // Each paste of the same copy lands a step further on, so the copies do not sit on top of each other.
  const pasted = useRef(0)
  function duplicateGroupOf(sel, step = 1) {
    const copy = duplicateGroup(doc, sel, result?.instances, [0.3 * step, -0.3 * step])
    if (!copy.sel.inst.length) return false
    setDoc(copy.doc)
    commitSelection(copy.sel)
    return true
  }

  // The Duplicate button and Ctrl+D: a copy of what is selected.
  function duplicateSelection() {
    if (multi) {
      duplicateGroupOf(group)
    } else if (selected && doc.instances.some((i) => i.id === selected)) {
      duplicate(selected, false)
    }
  }

  // True when some of the selected stack markers still exist in the design.
  const hasLiveMarkers = () => selMarkers.size > 0 && [...selMarkers].some((id) => markerById(doc, id))

  // Bumps, hardstops and flux holes moved together by (dx, dy), in mm in the frame of the chip shown, or in the shared
  // frame with `shared`. A bump of a merged group brings the whole group. Bumps and hardstops move under the bump
  // rules, and when those refuse nothing moves. Flux holes on the chip shown move with them.
  function moveMarkers(ids, dx, dy, shared = false) {
    const bumpIds = new Set()
    const holes = []
    for (const id of ids) {
      const marker = markerById(doc, id)
      if (!marker) continue
      if (marker.kind === 'hole') {
        holes.push(marker.item)
        continue
      }
      bumpIds.add(id)
      if (marker.kind === 'bump') {
        for (const member of groupOfBump(doc, id)?.members ?? []) bumpIds.add(member)
      }
    }
    const [x0, y0] = shared ? [0, 0] : sharedOf(doc, activeId, [0, 0])
    const [x1, y1] = shared ? [dx, dy] : sharedOf(doc, activeId, [dx, dy])
    let next = doc
    if (bumpIds.size) {
      const moved = moveBumps(doc, [...bumpIds], x1 - x0, y1 - y0)
      if (moved.error) return setNotice(`Nothing was moved: ${moved.error}`)
      next = moved.doc
    }
    for (const hole of holes) next = updateHole(next, hole.id, { x: round4(hole.x + dx), y: round4(hole.y + dy) })
    return setDoc(next)
  }

  // The Move tool: everything selected moved by (dx, dy), in mm in the frame of the chip shown.
  function moveSelectionBy(dx, dy) {
    if (hasLiveMarkers()) return moveMarkers([...selMarkers], dx, dy)
    if (multi) return groupMove(dx, dy)
    const one = selected && doc.instances.find((i) => i.id === selected)
    if (one) {
      if (one.locked) return setNotice(`${one.id} is locked.`)
      return setDoc(updateInstance(doc, one.id, { x: round4(one.x + dx), y: round4(one.y + dy) }))
    }
    return setNotice('Select what to move first: click it, Ctrl / Shift click more, or drag a box with the Select tool.')
  }

  // Ctrl+C remembers the selection and Ctrl+V puts a copy of it down. Ctrl+D duplicates it at once. A single
  // component's copy follows the pointer: a click places it, Escape drops it.
  const copied = useRef(null)
  const isInstance = (id) => doc.instances.some((i) => i.id === id)

  function copySelection() {
    // Text selected elsewhere (a note) keeps its own copy. Text left selected in the component list, for example by a
    // press on a row, is not what the user means: they copy the selected component.
    const picked = window.getSelection?.()
    if (picked?.toString() && !picked.anchorNode?.parentElement?.closest('.layout-instances')) return
    if (!multi && !selected && hasLiveMarkers()) {
      // Bumps, hardstops and flux holes, the markers of a stack.
      copied.current = { markers: [...selMarkers] }
      pasted.current = 0
    } else if (multi) {
      copied.current = { group: { inst: [...group.inst], route: [...group.route] } }
      pasted.current = 0
    } else if (selected && isInstance(selected)) {
      copied.current = selected
    }
  }

  // The copied markers are pasted as a whole set, each paste a step of 0.1 mm further on. A pasted bump that breaks
  // the bump rules where it lands (too near a bump, in a corner zone) is kept and flagged, drawn red and listed, for
  // the user to move.
  function pasteMarkers() {
    pasted.current += 1
    const step = 0.1 * pasted.current
    const live = copied.current.markers.filter((id) => markerById(doc, id))
    const copy = copyMarkers(doc, live, [step, -step])
    if (!copy.ids.length) return setNotice('Nothing could be pasted.')
    setDoc(copy.doc)
    setSelMarkers(new Set(copy.ids))
    const problems = bumpProblemsOf(copy.doc) // bump id -> the rule it breaks
    const broken = copy.ids.filter((id) => problems.has(id))
    if (broken.length) {
      setNotice(`${broken.length} of the pasted bumps break the bump rules where they landed (shown in red): ${broken[0]} ${problems.get(broken[0])}. Move them, or leave them if that is intended.`)
    }
    return undefined
  }

  const clipboardKeys = useRef(null)
  clipboardKeys.current = (e) => {
    const key = e.key.toLowerCase()
    if (key === 'd') {
      if (!multi && !selected) return
      e.preventDefault() // not the browser's bookmark
      duplicateSelection()
      return
    }
    if (key === 'c') {
      copySelection()
      return
    }
    if (key !== 'v') return
    if (copied.current?.markers) {
      e.preventDefault()
      pasteMarkers()
      return
    }
    if (copied.current?.group) {
      e.preventDefault()
      pasted.current += 1
      const live = { inst: copied.current.group.inst.filter(isInstance), route: copied.current.group.route }
      duplicateGroupOf(live, pasted.current)
      return
    }
    if (!copied.current || !isInstance(copied.current)) return
    e.preventDefault()
    duplicate(copied.current, true)
  }
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      const key = e.key.toLowerCase()
      const target = e.target
      if (key !== 'c' && key !== 'v' && key !== 'd') return
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable) return
      clipboardKeys.current?.(e)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // A component picked from the library is added and then carried by the pointer. A click puts it down, Escape takes
  // it away again.
  const [carrying, setCarrying] = useState(null)
  function add(component) {
    const next = addInstance(doc, component, activeId)
    setDoc(next.doc)
    setSelected(next.id)
    setCarrying(next.id)
  }
  function cancelCarry(id) {
    setCarrying(null)
    setDoc(removeInstance(doc, id))
    setSelected(null)
  }

  // Routes made before their pins were built are shaped once the build has caught up with the document.
  useEffect(() => {
    if (!shapeQueue.current.size || resultKey !== key) return
    let next = doc
    for (const id of shapeQueue.current) {
      const c = doc.connections.find((x) => x.id === id)
      if (c && isEditableRoute(c)) next = shapeNewPath(next, c)
    }
    shapeQueue.current.clear()
    if (next !== doc) setDoc(next)
  }, [resultKey, key]) // eslint-disable-line react-hooks/exhaustive-deps

  // A new path leaves each pin straight and turns in right angles, so there is no sharp corner at a pin.
  function shapeNewPath(d, c) {
    const pinA = pinOf(c.a)
    const pinB = pinOf(c.b)
    if (!pinA || !pinB) return d
    // A meander drawn again is a meander to its total length again. An edited one's points are gone, and with them
    // its U-turns.
    if ((c.params?.style ?? 'path') === 'meander' && c.params?.meander_mode === 'edited') {
      d = setConnectionParam(d, c.id, 'meander_mode', null)
    }
    // Locked waypoints stay. Only the stretches between them, and the leads, are drawn again.
    const locked = anchorsOf(c).filter(isLocked)
    const ends = locked.length ? routeEnds(c) : null
    if (ends) {
      const through = routeThroughLocked(ends.a.tip, ends.a.dir, locked, ends.b.tip, ends.b.dir)
      return setConnectionParam(d, c.id, 'anchors', through)
    }
    const halfWidth = Math.min(pinA.width || 0.01, pinB.width || 0.01) / 2
    const radius = leadMm(c.params?.fillet ?? globalFillet) || 0.04
    const path = autoPath(outOf(pinA), outOf(pinB), radius, halfWidth)
    // A lead no longer than half the trace width is written as no lead at all.
    const leadOf = (mm) => (mm > halfWidth + 1e-9 ? leadText(mm) : '0um')
    let shaped = setConnectionParam(d, c.id, 'start_lead', leadOf(path.leadA))
    shaped = setConnectionParam(shaped, c.id, 'end_lead', leadOf(path.leadB))
    return setConnectionParam(shaped, c.id, 'anchors', path.points.length ? path.points : null)
  }

  function applyConnection(a, b, kind) {
    const added = addConnection(doc, a, b, kind)
    if (added.error) {
      setNotice(added.error)
      return false
    }
    setNotice(null)
    let made = added.doc
    let fresh = made.connections[made.connections.length - 1]
    // The ending chosen for new routes: a round socket at the start, the end or both (RouterMeanderSocket).
    if (fresh?.kind === 'route' && newConn.ending && newConn.ending !== 'none' && socketSpec) {
      made = setConnectionParam(made, fresh.id, 'socket', newConn.ending)
      fresh = made.connections[made.connections.length - 1]
    }
    if (fresh && isPathRoute(fresh)) {
      if (resultKey === key) {
        made = shapeNewPath(made, fresh)
      } else {
        // The pins are not known for the document as it is now, so it is shaped after the next build.
        shapeQueue.current.add(fresh.id)
      }
    }
    setDoc(made)
    // A new connection opens, to be set up.
    setConnOpen(added.doc.connections[added.doc.connections.length - 1]?.id ?? null)
    return true
  }

  function pinClick(instance, port, event) {
    // While the junction tool draws, a pin is a point to snap to, not one to connect.
    if (jdraw || cdraw) return
    if (!pending) {
      const connected = doc.connections.some((c) => [c.a, c.b].some((e) => e.instance === instance && e.port === port))
      if (connected) {
        // A connected pin (a junction cut-out's, say) can still be held on an edge of another component.
        const alreadyHeld = doc.connections.some((c) => c.kind === 'snap' && c.b.instance === instance)
        if (tool !== 'metal' || alreadyHeld) {
          setNotice(`${portKey(instance, port)} is already connected - remove that connection first.`)
          return
        }
        setNotice(`${portKey(instance, port)} is already connected: click an edge of another component to hold it there (Esc cancels).`)
        setPending({ instance, port })
        setSelected(instance)
        return
      }
      setNotice(null)
      setPending({ instance, port })
      setSelected(instance)
      return
    }
    if (pending.instance === instance && pending.port === port) {
      setPending(null)
      return
    }
    // A click makes a route, whose kind can then be changed to a junction. Shift-click makes a snap, which moves the
    // second component onto the first.
    const kind = event?.shiftKey ? 'snap' : 'route'
    if (applyConnection(pending, { instance, port }, kind)) setPending(null)
  }

  // A click on an edge of another component while a pin is picked holds the pin on that edge (an edge snap, as in
  // Qiskit Metal).
  function edgePick(hit) {
    if (!pending) return
    const next = addEdgeSnap(doc, hit.instance, hit.edge, { instance: pending.instance, port: pending.port })
    if (next.error) {
      setNotice(next.error)
      return
    }
    setNotice(null)
    setDoc(next.doc)
    setPending(null)
    setConnOpen(next.id)
  }

  function rename(id, value) {
    const next = renameInstance(doc, id, value)
    if (next.error) {
      setNotice(next.error)
      return
    }
    setNotice(null)
    setDoc(next.doc)
    setSelected(value)
  }

  // Save asks where to keep the design through a file dialog the first time. The name the user gives it becomes the
  // design's name, shown in the Name box. After that it is written to the same place without asking. Save as asks
  // again, and Send to Simulate saves first in the same way.
  //
  // fileDir is the folder this design was saved to or opened from. It is kept in the browser with the design's name,
  // so leaving the page or reloading does not make the next Save of the same design ask again.
  const [fileDir, setFileDirState] = useState(() => {
    try {
      const stored = JSON.parse(wsStorage.getItem(FILE_DIR_KEY) ?? 'null')
      if (stored && stored.name === doc.name && typeof stored.dir === 'string') return stored.dir
      return null
    } catch {
      return null
    }
  })
  const setFileDir = (dir, name = doc.name) => {
    setFileDirState(dir)
    try {
      if (dir) wsStorage.setItem(FILE_DIR_KEY, JSON.stringify({ dir, name }))
      else wsStorage.removeItem(FILE_DIR_KEY)
    } catch {
      // Storage is unavailable, so the next Save just asks again.
    }
  }

  // With `thenExport`, Simulate writes the GDS for fabrication after the save and the load, through its Export GDS
  // (the design's GDS grid and the GDS layers of its structures).
  async function doSave(thenSimulate, saveAs = false, thenExport = false) {
    setNotice(null)
    let directory = fileDir
    let name = doc.name
    if (saveAs || !directory || !isValidId(name)) {
      setSaving('choose')
      try {
        const picked = await api.layout.pickSave(directory, name)
        if (!picked?.path) return // the dialog was canceled
        directory = picked.directory
        name = picked.name
      } catch (err) {
        setNotice(errorText(err))
        return
      } finally {
        setSaving(null)
      }
    }
    let savingMode = 'save'
    if (thenSimulate) savingMode = 'simulate'
    else if (saveAs) savingMode = 'saveas'
    setSaving(savingMode)
    try {
      const named = name === doc.name ? doc : { ...doc, name }
      if (named !== doc) setDoc(named, 'name')
      const files = await api.layout.save(named, directory)
      markClean(named)
      setFileDir(directory, named.name)
      setSaved(files)
      // A stack has a script for each chip and the stack script for the whole stack. Simulate gets the whole stack
      // as one design.
      const toSimulate = files.stack_script ?? files.chip_scripts?.[activeId] ?? files.script_path
      if (files.chip_scripts && !thenSimulate) setNotice(`A stack of chips is saved as ${named.name}.py - the whole stack, which Send stack to Simulate loads as one design - and a script for each chip (${named.name}_<chip>.py), which also loads on its own.`)
      if (!thenSimulate) return
      const res = await api.design.load(toSimulate)
      if (!res.ok) {
        setNotice(`Simulate could not load the script: ${res.error}`)
        return
      }
      designState.result = res
      if (thenExport) designState.exportGds = true
      navigate('/simulate')
    } catch (err) {
      setNotice(errorText(err))
    } finally {
      setSaving(null)
    }
  }

  // Delete removes the saved files of the open design, after asking, and leaves the editor empty.
  async function deleteDesign() {
    if (!fileDir || !doc.name) return
    const question = `Delete the saved design ${doc.name}? Its ${doc.name}.design.json and its scripts in ${fileDir} are deleted (GDS and AEDT files there stay). This cannot be undone.`
    if (!window.confirm(question)) return
    try {
      await api.layout.deleteDocument(doc.name, fileDir)
    } catch (err) {
      setNotice(errorText(err))
      return
    }
    const name = doc.name
    setDoc(emptyDoc(tool, '', foundryOf(doc)))
    setFileDir(null)
    clearEditor(`Deleted ${name}.`)
  }

  // Templates are designs to start from, kept with the code in design_templates/ under version control. Save as
  // template writes the design there under a name. New from template starts a new, unnamed design from one, so the
  // first Save asks where it goes.
  function saveAsTemplate() {
    setNotice(null)
    const dialog = {
      title: 'Save as template',
      label: 'Name of the template (letters, digits and underscores)',
      initial: doc.name || '',
      okLabel: 'Save template',
      validate: (v) => identifierError(v),
    }
    askText(dialog, (name) => {
      if (name !== null) writeTemplate(name)
    })
  }

  async function writeTemplate(name) {
    if (!isValidId(name)) return setNotice('A template name is letters, digits and underscores, not starting with a digit.')
    try {
      let written
      try {
        written = await api.layout.saveTemplate(doc, name)
      } catch (err) {
        // 409: a template of that name exists. Replace it only when the user says so.
        if (!String(err.message).startsWith('409')) throw err
        if (!window.confirm(`There is a template ${name} already. Replace it with this design?`)) return
        written = await api.layout.saveTemplate(doc, name, true)
      }
      setNotice(`Saved as template ${name} (${written.path}). It is in the repository's design_templates folder: commit and push it to share it.`)
    } catch (err) {
      setNotice(errorText(err))
    }
  }

  async function showTemplates() {
    try {
      setTemplateList(await api.layout.templates())
    } catch (err) {
      setNotice(errorText(err))
    }
  }

  async function newFromTemplate(name) {
    const hasDesign = doc.instances.length || doc.stack
    const question = `Start a new design from the template ${name}? It replaces the design on the canvas (Undo brings it back).`
    if (hasDesign && !window.confirm(question)) return
    try {
      const template = await api.layout.openTemplate(name)
      setDoc(template)
      // A new design: the first Save asks where it goes and under what name.
      setFileDir(null)
      setSelected(null)
      setPending(null)
      setTemplateList(null)
      setSaved(null)
      setNotice(`Started from the template ${name}. Save it under a name of its own; the template stays as it is.`)
    } catch (err) {
      setNotice(errorText(err))
    }
  }

  async function deleteTemplate(name) {
    if (!window.confirm(`Delete the template ${name}? (The design_templates folder is under version control: a commit brings it back.)`)) return
    try {
      await api.layout.deleteTemplate(name)
      setTemplateList(await api.layout.templates())
    } catch (err) {
      setNotice(errorText(err))
    }
  }

  async function showDocuments() {
    try {
      setDocs(await api.layout.documents())
    } catch (err) {
      setNotice(errorText(err))
    }
  }

  // A design script becomes the design to edit. It may be Qiskit Metal, gdswell or gdsfactory, and the backend reads
  // which from the code. What the library has comes in as components and routes, the rest as the script's own
  // polygons, and the import report says which is which.
  async function importScript() {
    setNotice(null)
    let path
    try {
      path = (await api.design.pickFile())?.path
    } catch (err) {
      setNotice(errorText(err))
      return
    }
    if (!path) return
    if (doc.instances.length && !window.confirm('Replace the design on the canvas with the imported one? Undo brings this one back.')) return
    setImporting(true)
    try {
      const imported = await api.layout.importScript(path)
      setDoc(imported.doc)
      // The first Save asks where the design goes. The script itself is left as it is.
      setFileDir(null)
      setSelected(null)
      setPending(null)
      setSaved(null)
      setImportReport(imported.report)
    } catch (err) {
      setNotice(`Could not import the script: ${errorText(err)}`)
    } finally {
      setImporting(false)
    }
  }

  // Opening another design replaces the one on the canvas. The user is asked first when that one has changes not saved
  // to a file: an untitled design with components, or one changed since it was opened or saved here. Undo brings it
  // back either way.
  function hasUnsavedChanges() {
    if (!doc.instances.length && !doc.stack) return false
    if (cleanDoc.current === null) return !fileDir
    return docHash(doc) !== cleanDoc.current
  }

  async function openDocument(path) {
    // The file name, split off at either kind of slash (char code 92 is the Windows backslash).
    const fileName = path.split('/').pop().split(String.fromCharCode(92)).pop()
    const suffix = '.design.json'
    const name = fileName.endsWith(suffix) ? fileName.slice(0, -suffix.length) : fileName
    const question = `Open ${name}? The design on the canvas has changes that are not saved (Undo brings it back).`
    if (hasUnsavedChanges() && !window.confirm(question)) return
    try {
      const opened = await api.layout.openDocument(path)
      markClean(opened)
      setDoc(opened)
      // It is saved back where it was opened from.
      setFileDir(path.replace(/[\\/][^\\/]*$/, ''), opened.name)
      setSelected(null)
      setPending(null)
      setDocs(null)
      setSaved(null)
    } catch (err) {
      setNotice(errorText(err))
    }
  }

  const connState = (id) => result?.connections?.find((c) => c.id === id)
  const instIds = doc.instances.map((i) => i.id)
  const portsOf = (id) => {
    const i = doc.instances.find((x) => x.id === id)
    return i ? portsFor(result, entryOf(i.component), id) : []
  }
  const routeSpecs = library?.route_params ?? []
  // A junction connection's choices: the tool's junction classes (and the user's own), and the cut-outs the user has
  // defined.
  const junctionClasses = junctionClassesOf(entries)
  const cutoutClasses = cutoutClassesOf(entries)
  // The junction tool's drawing of leads drawn by hand: the connection's paths and junction spots, in the frame the
  // build reports (the middle of the gap, x from the first pin to the second).
  const jdrawConn = jdraw
    ? doc.connections.find((c) => c.id === jdraw.id && c.kind === 'junction' && c.params?.leads === 'drawn')
    : null
  const jdrawFrame = jdrawConn ? result?.connections?.find((x) => x.id === jdrawConn.id)?.frame : null
  let junctionDraw = null
  if (jdrawConn && jdrawFrame) {
    junctionDraw = {
      id: jdrawConn.id,
      mode: jdraw.mode,
      pose: { x: jdrawFrame.x, y: jdrawFrame.y, rotation: jdrawFrame.rotation ?? 0 },
      paths: jdrawConn.params.paths ?? [],
      junctions: jdrawConn.params.spots ?? [],
    }
  }
  useEffect(() => {
    // The connection closed, or its leads are drawn another way.
    if (jdraw && (!jdrawConn || connOpen !== jdraw.id)) setJdraw(null)
  }, [jdraw, jdrawConn, connOpen])
  // The circuit editor: the selected JunctionCircuit, drawn where the build put it, or at its own position until it
  // has been built.
  const isCustomCircuit = (i) => i.component === 'JunctionCircuit' && String(i.params?.template ?? '').toLowerCase() === 'custom'
  const cdrawInst = cdraw ? doc.instances.find((i) => i.id === cdraw.id && isCustomCircuit(i)) : null
  useEffect(() => {
    // It was unselected or removed, or it is not a custom circuit.
    if (cdraw && (!cdrawInst || selected !== cdraw.id)) setCdraw(null)
  }, [cdraw, cdrawInst, selected])
  const cdrawPose = cdrawInst ? result?.instances?.[cdrawInst.id] ?? cdrawInst : null
  let circuitDraw = null
  if (cdrawInst) {
    // The next pad is drawn only once all its sizes are set.
    const { sizes: padSizes, missing: padMissing } = padSizesOf(circuitTool.pad)
    circuitDraw = {
      id: cdrawInst.id,
      circuit: true,
      mode: cdraw.mode,
      picked: cdraw.picked ?? null,
      pose: { x: cdrawPose.x, y: cdrawPose.y, rotation: cdrawPose.rotation ?? 0, mirror: Boolean(cdrawPose.mirror) },
      spec: specOf(cdrawInst.params.spec),
      wireWidth: circuitTool.wireWidth,
      junction: circuitTool.junction,
      pad: padMissing.length ? null : padSizes,
    }
  }
  function setInstParams(id, patch) {
    let next = doc
    for (const [name, value] of Object.entries(patch)) next = setParam(next, id, name, value, undefined)
    setDoc(next)
  }
  // The canvas drew on a custom junction, or on the circuit editor's JunctionCircuit when the payload has a spec.
  function onJunctionDraw(id, payload) {
    if (cdraw?.id === id && 'spec' in payload) {
      const current = doc.instances.find((i) => i.id === id)?.params?.spec
      if (JSON.stringify(current ?? {}) !== JSON.stringify(payload.spec)) setInstParams(id, { spec: payload.spec })
      setCdraw((c) => (c ? { ...c, picked: payload.picked ?? null } : c))
      return
    }
    const { paths, junctions } = payload
    let next = setConnectionParam(doc, id, 'paths', paths.length ? paths : null)
    next = setConnectionParam(next, id, 'spots', junctions.length ? junctions : null)
    setDoc(next)
  }
  // Set when the tool can end a route in a round socket.
  const socketSpec = routeSpecs.find((sp) => sp.name === 'socket') ?? null
  const designReady = result?.design ?? null
  const view = useMemo(
    () => chipView(doc, designReady, activeId, { topDown }),
    [doc, designReady, activeId, topDown], // eslint-disable-line react-hooks/exhaustive-deps
  )

  // Check ground: the chip shown, with its ground fillet regions in its own frame, as its design is.
  const runGroundCheck = () => {
    const fillets = groundFilletsOf(doc, activeId).map((f) => ({ radius: f.radius, within: f.local, keep_um: f.keep_um }))
    const design = { ...(stacked ? view.design : builtDesign), ground_fillets: fillets }
    return drc.run(() => api.drc.checkDesign(design, 'ground'), { doc, design, ruleset: 'ground' })
  }
  // Check connectivity: the chip shown, with the design's nets (its pins as built and the connections) packed in.
  const runConnectivity = () => {
    const design = withNetlist(stacked ? view.design : builtDesign, doc, result?.instances, onActiveChip)
    return drc.run(() => api.drc.checkDesign(design, 'connectivity'), { doc, design, ruleset: 'connectivity' })
  }
  // Run DRC: the design shown against the foundry's rules. What was checked stays with the result, for Save result.
  const runDrc = () => {
    const design = stacked ? view.design : builtDesign
    return drc.run((ruleset) => api.drc.checkDesign(design, ruleset), (ruleset) => ({ doc, design, ruleset }))
  }
  // The DRC history and fix list (drc/useDrcFixList.js). Every check of the saved design is recorded in its folder.
  const drcFix = useDrcFixList(drc, fileDir && doc.name ? { directory: fileDir, name: doc.name } : null)
  // Save result fills the check's run folder, recorded above, with the design as it was checked, the built layout and
  // a KLayout report, so the check can be run again.
  let drcSaveBlocked = null
  if (!fileDir || !doc.name) drcSaveBlocked = 'Save the design first: its DRC results are kept in its folder'
  else if (!drc.checked) drcSaveBlocked = 'Run the check again to save its result'
  const drcSave = {
    blocked: drcSaveBlocked,
    run: async () => {
      const recorded = await drcFix.record(drc.result, drc.checked.ruleset)
      const written = await api.drc.save({
        directory: fileDir,
        name: doc.name,
        doc: drc.checked.doc,
        design: drc.checked.design,
        ruleset: drc.checked.ruleset,
        result: drc.result,
        lyrdb: drc.result?.markers?.length ? lyrdbOf(drc.result, { cell: 'DESIGN' }) : null,
        folder: recorded?.folder ?? null,
      })
      drcFix.reload() // the run is now marked saved in the list's checks
      return written
    },
  }
  // Once a fix is applied and the design is built again, the check runs again, so the finding clears or says what is
  // left. It waits for a new build, not the one that was fixed.
  useEffect(() => {
    if (!recheckGround || building || !builtDesign || builtDesign === recheckGround.after) return
    setRecheckGround(null)
    runGroundCheck()
  }, [recheckGround, building, builtDesign]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPendingFix(null) }, [drc.result])
  // Pick corners lists the corners of the chip shown that a fillet of the radius would round, read from its drawing
  // (the backend's ground_fillets.candidates). The list is fetched again when the radius, the chip or the build
  // changes.
  useEffect(() => {
    const radiusUm = Number(filletRadiusUm)
    if (!cornerPick || !builtDesign || building || !(radiusUm > 0 && radiusUm <= MAX_FILLET_RADIUS_UM)) return undefined
    let live = true
    setCornerList((c) => ({ list: c?.list ?? [], loading: true, error: null }))
    const timer = setTimeout(() => {
      const withKey = (c) => ({ ...c, key: `${c.at[0].toFixed(5)},${c.at[1].toFixed(5)}` })
      api.layout.groundCorners(doc, activeId, radiusUm / 1000, viewBox)
        .then((out) => live && setCornerList({ list: out.corners.map(withKey), loading: false, error: null }))
        .catch((err) => live && setCornerList({ list: [], loading: false, error: anyErrorText(err) }))
    }, 300)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [cornerPick, filletRadiusUm, builtDesign, building, activeId, viewBox?.join(',')]) // eslint-disable-line react-hooks/exhaustive-deps
  // The picked corners are cleared on a new mode, chip or radius, but not on a pan.
  useEffect(() => { setCornerSel(new Map()) }, [cornerPick, activeId, filletRadiusUm])
  const pickedCorners = [...cornerSel.values()]
  const applyCorners = () => {
    const radiusUm = Number(filletRadiusUm)
    if (!(radiusUm > 0 && radiusUm <= MAX_FILLET_RADIUS_UM) || !pickedCorners.length) return
    const out = addCornerFillets(doc, activeId, pickedCorners.map((c) => c.at), radiusUm / 1000)
    setDoc(out.doc)
    setCornerSel(new Map())
    const count = pickedCorners.length
    const plural = count === 1 ? '' : 's'
    const idsNote = out.ids.length ? ` (${out.ids.join(', ')})` : ''
    setNotice(`${count} corner${plural} rounded to ${radiusUm} µm${idsNote}.`)
  }
  // A fillet region becomes one entry per corner it rounds.
  const convertRegion = (id) => {
    const corners = (result?.ground_fillets?.[filletChip]?.corners ?? []).filter((c) => c.entry === id)
    const out = convertFilletRegion(doc, id, corners)
    if (!out.ids.length) return
    setDoc(out.doc)
    setNotice(`${id} is now ${out.ids.length} corner entries (${out.ids[0]} to ${out.ids[out.ids.length - 1]}): the same rounding, each corner editable on its own.`)
  }
  // A fix offered by the DRC panel is applied, and the ground check runs again after the next build.
  const applyFix = (m, fix) => {
    if (fix.kind === 'fillet') {
      // Check ground's Round corner: a ground fillet at that corner, as Pick corners makes.
      const out = addCornerFillets(doc, activeId, [fix.at], fix.radius)
      setDoc(out.doc)
      setPendingFix(null)
      setRecheckGround({ after: builtDesign })
      setNotice(`${out.ids[0] ?? 'The corner'}: rounded to ${round4(fix.radius * 1000)} µm as a ground fillet (Ground fillets lists it). Checking again after the build.`)
      return
    }
    const added = addGroundPatch(doc, stacked ? activeId : null, fix.kind, fix.polygon, m.rule, `${fix.label}: ${m.message}`)
    setDoc(added.doc)
    setPendingFix(null)
    setRecheckGround({ after: builtDesign })
    setNotice(`${added.id}: ${fix.label.toLowerCase()} applied as a ground patch (Ground patches lists it; Undo or its bin takes it back). Checking again after the build.`)
  }

  // How the shown chip's view sits over the stack: x_stack = dx + s * x_view, where s is -1 when x runs the other way
  // over the stack.
  function stackFrameOfView() {
    const chip = chipById(doc, activeId)
    if (!chip) return null
    const s = (chip.flipped ? -1 : 1) * (view.mirrored ? -1 : 1)
    return { dx: chip.dx ?? 0, dy: chip.dy ?? 0, s }
  }

  // What the canvas draws under the pointer while placing one marker at a time.
  function placementGhost() {
    const ghost = { kind: placeNow.kind, size: placeNow.size, shape: placeNow.shape }
    if (placeNow.kind === 'bump') return { ...ghost, pads: padsOf(doc) }
    return ghost
  }

  // A click on the canvas while placing puts down a bump, hardstop or flux hole at (lx, ly) in the chip shown.
  function placeFixture(lx, ly) {
    const opts = { size: placeNow.size, shape: placeNow.shape }
    let at = placeNow.kind === 'hole' ? null : sharedOf(doc, activeId, [lx, ly])
    if (placeNow.kind === 'hardstop' && placeNow.useHardstopGrid) {
      // A hardstop on the predetermined positions goes to the one nearest the click. When one stands there already,
      // that is said rather than doubled.
      at = nearestHardstopPosition(doc, at)
      if (!at) return setNotice('This design has no predetermined hardstop positions')
      const taken = (doc.fixtures ?? []).some((f) => f.kind === 'hardstop' && Math.hypot(f.x - at[0], f.y - at[1]) < 1e-6)
      if (taken) return setNotice(`A hardstop stands at the nearest predetermined position (${at[0]}, ${at[1]}) mm already`)
    }
    let placed
    if (placeNow.kind === 'hole') placed = addHoles(doc, activeId, [[lx, ly]], opts)
    else placed = addFixtures(doc, placeNow.kind, [at], placeNow.on, opts)
    // Refused: a bump in a corner zone or too near another one.
    if (!placed.ids.length && placed.reason) return setNotice(placed.reason)
    if (placed.ids.length) {
      setSelMarkers(new Set(placed.ids))
      // A refusal said before is past.
      if (placed.reason === null) setNotice(null)
    }
    return setDoc(placed.doc)
  }

  // A bump, or a merged group's bumps, moved by Smart / Cross measure. (dx, dy) is in the frame of the chip shown.
  // Returns the refusal, or null when it moved.
  function measureMoveBump(id, dx, dy) {
    const group = (view.underbumps ?? []).find((u) => u.owner === id)
    const ids = group ? group.members : [id]
    const [x0, y0] = sharedOf(doc, activeId, [0, 0])
    const [x1, y1] = sharedOf(doc, activeId, [dx, dy])
    const moved = moveBumps(doc, ids, x1 - x0, y1 - y0)
    if (moved.error) {
      setNotice(`${id} stays where it was: ${moved.error}`)
      return moved.error
    }
    setDoc(moved.doc)
    return null
  }

  // Smart / Cross measure across an underbump sets the square's size for every bump, or a merged group's margin.
  // Returns the refusal, or null when it changed.
  function measureUnderbump(change) {
    const patch = { [change.key]: change.value }
    const changed = change.kind === 'pads' ? setBumpPads(doc, patch) : setGroupMargins(doc, change.group, patch)
    if (changed.error) {
      setNotice(`The underbumps stay as they were: ${changed.error}`)
      return changed.error
    }
    setDoc(changed.doc)
    return null
  }

  // A marker dragged on the canvas to (lx, ly) in the chip shown. `final` is true when it is let go.
  function dragFixture(id, lx, ly, final) {
    const found = markerById(doc, id)
    if (found?.kind === 'hole') return setDoc(updateHole(doc, id, { x: round4(lx), y: round4(ly) }), `fx-${id}-move`)
    // A bump moves when it is let go, and only where the bump rules allow; otherwise it stays where it was. Meanwhile
    // the canvas draws it under the pointer, in the error color where it may not go.
    if (found?.kind === 'bump' && !final) return undefined
    const [x, y] = sharedOf(doc, activeId, [lx, ly])
    const group = found?.kind === 'bump' && groupOfBump(doc, id)
    // A merged group moves as one.
    if (group) return moveMarkers(group.members, x - found.item.x, y - found.item.y, true)
    const moved = updateFixtureChecked(doc, id, { x: round4(x), y: round4(y) })
    if (moved.error) return setNotice(`${id} stays where it was: ${moved.error}`)
    return setDoc(moved.doc, `fx-${id}-move`)
  }

  // A component of another chip of the stack, moved by a measured length. (dx, dy) is in the chip shown, so it goes
  // into that chip's own frame, mirrored for a face-down one, through the stack's shared frame.
  function moveOtherChipInstance(id, dx, dy) {
    const inst = doc.instances.find((i) => i.id === id)
    const there = inst && chipById(doc, chipOfInstance(doc, inst))
    const here = chipById(doc, activeId)
    if (!inst || !there || !here) return undefined
    if (inst.locked) return setNotice(`${id} is locked.`)
    const toThere = (p) => chipLocal(there, chipShared(here, p))
    const origin = toThere([0, 0])
    const moved = toThere([dx, dy])
    setDoc(updateInstance(doc, id, { x: roundNm(inst.x + moved[0] - origin[0], gridUnit), y: roundNm(inst.y + moved[1] - origin[1], gridUnit) }))
    return undefined
  }

  // A junction picked on the canvas opens its settings in the Connections list.
  function selectJunction(id) {
    setSelected(null)
    setConnOpen(id)
    setSideTab('connections')
    setNotice(null)
    // The connection may be far down the side list, so it is brought into view once it has opened.
    setTimeout(() => document.querySelector(`[data-conn="${id}"]`)?.scrollIntoView?.({ block: 'nearest' }), 0)
  }

  // The build's ground fillet wedges on the chip shown (µm, in its own frame, turned into mm), each marked at its
  // middle.
  function filletMarkShapes() {
    const wedges = result?.ground_fillets?.[filletChip]
    if (!wedges || !showFilletMarks) return []
    return ['cut', 'fill'].flatMap((kind) => (wedges[kind] ?? []).map((poly) => {
      const ring = poly[0].map(([x, y]) => [x / 1000, y / 1000])
      const at = ring.reduce((a, q) => [a[0] + q[0] / ring.length, a[1] + q[1] / ring.length], [0, 0])
      return { kind, poly: ring, at }
    }))
  }

  // Pick corners: a box drawn on the canvas adds the corners inside it to those picked.
  function pickCornersInBox(rect) {
    const [x0, x1] = [Math.min(rect[0], rect[2]), Math.max(rect[0], rect[2])]
    const [y0, y1] = [Math.min(rect[1], rect[3]), Math.max(rect[1], rect[3])]
    const inside = (cornerList?.list ?? []).filter((c) => c.at[0] >= x0 && c.at[0] <= x1 && c.at[1] >= y0 && c.at[1] <= y1)
    setCornerSel((s) => new Map([...s, ...inside.map((c) => [c.key, c])]))
  }

  // A corner clicked in Pick corners. With `additive` it is added to or taken out of those picked; otherwise it
  // becomes the only one.
  function pickCorner(key, additive) {
    setCornerSel((s) => {
      const next = new Map(additive ? s : [])
      const corner = (cornerList?.list ?? []).find((c) => c.key === key)
      if (additive && s.has(key)) next.delete(key)
      else if (corner) next.set(key, corner)
      return next
    })
  }

  // The canvas zooms to the box around these points (mm, in the chip shown). A fresh id makes it zoom again even to
  // the same box.
  function focusOnPoints(points) {
    const xs = points.map((q) => q[0])
    const ys = points.map((q) => q[1])
    const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
    setFocusBox((previous) => ({ id: (previous?.id ?? 0) + 1, box: markerBox({ bbox }, 0.05) }))
  }

  // The label of a new route's ending: 'none', 'both', or the end that gets a socket.
  function socketEndingLabel(choice) {
    if (choice === 'none') return 'ends at its pins'
    if (choice === 'both') return 'a socket at both ends'
    return `a socket at the ${choice}`
  }

  // The built pins at the two ends of a connection, or null for an end not built yet.
  function builtPinsOf(c) {
    return {
      a: result?.instances?.[c.a.instance]?.ports?.find((p) => p.name === c.a.port) ?? null,
      b: result?.instances?.[c.b.instance]?.ports?.find((p) => p.name === c.b.port) ?? null,
    }
  }

  // Whether a route setting applies to the route's style. The trace width and gap are in CpwFields instead.
  function routeSpecShown(c, spec) {
    const name = spec.name
    if (name === 'trace_width' || name === 'trace_gap') return false
    const style = c.params?.style ?? routeSpecs.find((sp) => sp.name === 'style')?.default
    const free = c.params?.meander_mode === 'free'
    const pathOrMeander = style === 'path' || style === 'meander'
    if (name === 'slanted') return style === 'path'
    if (name === 'socket') return pathOrMeander
    if (name === 'socket_radius' || name === 'socket_fillet') return pathOrMeander && (c.params?.socket ?? 'none') !== 'none'
    if (name === 'total_length') return style === 'meander' && !free
    if (name === 'meander_count' || name === 'meander_height') return style === 'meander' && free
    if (name.startsWith('meander_')) return style === 'meander'
    if (name.endsWith('_lead')) return pathOrMeander
    return true
  }

  // A lock button for a meander setting the route keeps when its corners move.
  function meanderLockButton(c, { param, what, lockedTitle, unlockedTitle, onClick }) {
    const locked = c.params?.[param]
    return (
      <button
        type="button"
        className={`btn btn-small lp-lock-btn${locked ? ' on' : ''}`}
        aria-pressed={Boolean(locked)}
        aria-label={locked ? `Unlock the meander ${what} of ${c.id}` : `Lock the meander ${what} of ${c.id}`}
        title={locked ? lockedTitle : unlockedTitle}
        onClick={onClick}
      >
        {locked ? <Lock size={13} aria-hidden="true" /> : <Unlock size={13} aria-hidden="true" />}
        {locked ? 'Locked' : 'Lock'}
      </button>
    )
  }

  // What follows a route setting's field: the resonator calculator for the total length, and lock buttons for the
  // meander spacing and asymmetry.
  function routeSpecTrailing(c, spec) {
    if (spec.name === 'total_length') {
      const onApply = (mm) => {
        const base = c.params?.meander_mode === 'free' ? setConnectionParam(doc, c.id, 'meander_mode', null) : doc
        setDoc(setTotalLength(base, c, mm))
      }
      return <ResonatorCalc onApply={onApply} />
    }
    if (spec.name === 'meander_spacing') {
      return meanderLockButton(c, {
        param: 'spacing_locked',
        what: 'spacing',
        lockedTitle: 'Locked: the meander keeps this spacing and its total length - moving the route\'s corners draws its U-turns again in the room there is. Click to unlock (then a moved U-turn changes the others).',
        unlockedTitle: 'Lock the spacing: the meander keeps it (and its total length) when the route\'s corners are moved - its U-turns are drawn again rather than pushed together',
        onClick: () => {
          if (c.params?.spacing_locked) return setDoc(setConnectionParam(doc, c.id, 'spacing_locked', null))
          let next = setConnectionParam(doc, c.id, 'spacing_locked', true)
          if (c.params?.meander_mode === 'edited') {
            // Its points were the meander's, so it is drawn again to its total length, keeping its locked corners.
            next = shapeNewPath(next, next.connections.find((x) => x.id === c.id))
            setNotice(`${c.id}'s meander is drawn again to its total length at this spacing, keeping its locked corners.`)
          }
          return setDoc(next)
        },
      })
    }
    if (spec.name === 'meander_asymmetry') {
      return meanderLockButton(c, {
        param: 'asymmetry_locked',
        what: 'asymmetry',
        lockedTitle: 'Locked: the meander keeps this asymmetry - a route that would run into itself is laid out another way without shifting its teeth. Click to unlock.',
        unlockedTitle: 'Unlocked: to keep the route from running into itself, the build may put the teeth of the meander all on one side of their piece. Lock to keep this asymmetry.',
        onClick: () => setDoc(setConnectionParam(doc, c.id, 'asymmetry_locked', c.params?.asymmetry_locked ? null : true)),
      })
    }
    return null
  }

  // A route setting changed in its field.
  function changeRouteSpec(c, spec, value) {
    const editedTotal = spec.name === 'total_length' && c.params?.meander_mode === 'edited' && totalMm(value) > 0
    let next = editedTotal ? setTotalLength(doc, c, totalMm(value)) : setConnectionParam(doc, c.id, spec.name, value)
    // A meander needs right-angled pieces to run along, so they are drawn from the pins unless the path already has
    // points.
    if (spec.name === 'style' && value === 'meander' && !anchorsOf(c).length && c.kind === 'route') {
      next = shapeNewPath(next, next.connections.find((x) => x.id === c.id))
    }
    setDoc(next)
  }

  // The first line of a route's summary under its settings: waypoints, how its length is kept, the pieces with a
  // length of their own, whether it runs into itself, and its length along the trace.
  function routeSummary(c, state, waypoints, withLength) {
    const parts = []
    parts.push(waypoints ? `${waypoints} waypoint${waypoints === 1 ? '' : 's'}` : 'Straight')
    if ((c.params?.style ?? 'path') === 'meander') {
      parts.push(' - the meander goes in the longest piece that has no length of its own. Edit path shows the meander as drawn, piece by piece: move one and the other unlocked U-turns keep the total length')
    } else {
      parts.push(' - no total length. Edit path to bend it')
    }
    if (withLength) {
      parts.push(`; ${withLength} piece${withLength === 1 ? '' : 's'} with a length of their own (right-click a piece's + to set one)`)
    }
    if (state?.overlaps) {
      if (c.params?.meander_mode === 'edited') {
        parts.push('. It runs into itself: its U-turns were moved by hand. Auto-route draws it again, clear of itself')
      } else {
        parts.push('. It runs into itself however the meander is laid out: give it more room, a smaller spacing, or unlock its asymmetry')
      }
    }
    if (Number.isFinite(state?.length_mm)) {
      const teeNote = state.tee_length_mm > 0 ? ' and the trace of the coupled line tee' : ''
      parts.push(`. Length along the middle of the trace (leads${teeNote} included): ${Number((state.length_mm * 1000).toFixed(3))} µm`)
    }
    return parts.join('')
  }

  // The side tab follows what is picked on the canvas: a component or several, a route or a pin, or a check run.
  useEffect(() => { if (selected || multi) setSideTab('parts') }, [selected, multi]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (routeSel || pending) setSideTab('connections') }, [routeSel, pending]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (drc.running) setSideTab('ground') }, [drc.running]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="layout-page">
      <header className="layout-bar">
        <h1>Design</h1>
        <div className="layout-tools" role="radiogroup" aria-label="Layout tool">
          {TOOLS.map((t) => {
            const info = tools?.[t.id]
            const off = info && !info.available
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                data-tour={`engine-${t.id}`}
                aria-checked={tool === t.id}
                className={`layout-tool${tool === t.id ? ' active' : ''}${off ? ' unavailable' : ''}`}
                title={off ? `${t.hint} - not available: ${info.note}` : `${t.hint}${info?.version ? ` (${info.version})` : ''}`}
                onClick={() => chooseTool(t.id)}
              >
                {t.label}
                {off && <AlertTriangle size={13} aria-label="not available" />}
              </button>
            )
          })}
        </div>
        <label className="layout-name">
          Name
          <input
            className="sim-input"
            data-tour="design-name"
            value={doc.name}
            placeholder="untitled"
            aria-invalid={doc.name !== '' && !isValidId(doc.name)}
            onChange={(e) => setDoc({ ...doc, name: e.target.value }, 'name')}
          />
        </label>
        {!stacked && <label className="layout-chip">
          Chip (mm)
          <DraftInput
            className="sim-input"
            type="number"
            step="any"
            min="0.1"
            aria-label="Chip width"
            stored={doc.chip.size_x}
            shown={doc.chip.size_x}
            parse={(t) => (numberOrNothing(t) > 0 ? Number(t) : undefined)}
            onValue={(v) => setDoc({ ...doc, chip: { ...doc.chip, size_x: v } }, 'chip-x')}
            onDraft={(t) => setChipDraft((d) => ({ ...d, x: t }))}
          />
          ×
          <DraftInput
            className="sim-input"
            type="number"
            step="any"
            min="0.1"
            aria-label="Chip height"
            stored={doc.chip.size_y}
            shown={doc.chip.size_y}
            parse={(t) => (numberOrNothing(t) > 0 ? Number(t) : undefined)}
            onValue={(v) => setDoc({ ...doc, chip: { ...doc.chip, size_y: v } }, 'chip-y')}
            onDraft={(t) => setChipDraft((d) => ({ ...d, y: t }))}
          />
          {[chipDraft.x, chipDraft.y].some((t) => t != null && numberOrNothing(t) !== undefined && Number(t) <= 0) && (
            <span className="lp-error layout-chip-note" role="alert">
              Chip size must be above 0 mm: kept at {doc.chip.size_x} × {doc.chip.size_y} mm
            </span>
          )}
        </label>}
        <label className="layout-chip" title="Etch bias: every edge of the metal is taken back this far, perpendicular to itself (a trace is narrower and a gap wider by twice this). One number for the whole chip; it is in the script sent to Simulate too.">
          Etch bias (µm)
          <EtchBiasField value={doc.etch_bias} onChange={(text) => setDoc(setEtchBias(doc, text), 'etch-bias')} />
        </label>
        <GdsGridControl steps={gridSteps(doc)} onChange={(steps) => setDoc(setGdsGrid(doc, steps), 'gds-grid')} />
        <div className="layout-actionbar" role="group" aria-label="Design actions">
          <span className="layout-bar-group">
            <button type="button" className="btn layout-icon-btn" onClick={undo} disabled={!hist.current.past.length} aria-label="Undo" title="Undo (Ctrl+Z)">
              <Undo2 size={16} aria-hidden="true" />
            </button>
            <button type="button" className="btn layout-icon-btn" onClick={redo} disabled={!hist.current.future.length} aria-label="Redo" title="Redo (Ctrl+Y)">
              <Redo2 size={16} aria-hidden="true" />
            </button>
            <span className="layout-history-anchor">
              <button
                type="button"
                className={`btn layout-icon-btn${historyOpen ? ' btn-primary' : ''}`}
                onClick={() => setHistoryOpen((o) => !o)}
                aria-pressed={historyOpen}
                aria-label="History"
                title="History: every change, newest first - revert any one of them on its own, keeping the changes after it"
              >
                <History size={16} aria-hidden="true" />
              </button>
              {historyOpen && (
                <HistoryList steps={hist.current.steps} onRevert={revertHistoryStep} onClose={() => setHistoryOpen(false)} />
              )}
            </span>
            <button
              type="button"
              className="btn layout-icon-btn"
              onClick={reloadDesign}
              disabled={building}
              aria-label="Reload"
              title="Reload: show the design as the app has it now (changes the assistant or another tab made) and build it again"
            >
              <RefreshCw size={16} aria-hidden="true" className={building ? 'spin' : undefined} />
            </button>
          </span>
          <span className="layout-bar-sep" aria-hidden="true" />
          <span className="layout-bar-group">
            <MenuButton
              label="File"
              menuLabel="File"
              dataTour="design-file"
              icon={importing || saving === 'saveas' ? <Loader2 className="spin" size={15} aria-hidden="true" /> : null}
              title="New, Open, Close, Delete, Save as, Import script, Import GDS"
              items={[
                { label: 'New', icon: <FilePlus2 size={15} />, dataTour: 'design-new', title: 'Start an empty design', onSelect: () => newDesign() },
                { label: 'Open…', icon: <FolderOpen size={15} />, dataTour: 'design-open', title: 'Reopen a saved design', onSelect: showDocuments },
                {
                  label: 'New from template…',
                  dataTour: 'design-new-from-template',
                  icon: <LayoutTemplate size={15} />,
                  title: 'Start a new design from a template (the templates in design_templates, kept with the code)',
                  onSelect: showTemplates,
                },
                {
                  label: 'Close',
                  icon: <X size={15} />,
                  dataTour: 'design-close',
                  disabled: !doc.instances.length && !doc.name && !doc.stack,
                  title: 'Close the design that is open: the editor is left empty (save first to keep it)',
                  onSelect: () => newDesign(`Close ${doc.name || 'this design'}? What is not saved is lost.`),
                },
                {
                  label: 'Delete…',
                  ariaLabel: 'Delete this design',
                  icon: <Trash2 size={15} />,
                  dataTour: 'design-delete',
                  disabled: !fileDir || !doc.name,
                  title: fileDir ? `Delete the saved files of ${doc.name || 'this design'} (asks first)` : 'Nothing saved to delete: the design has not been saved or opened from a file',
                  onSelect: deleteDesign,
                },
                { separator: true },
                {
                  label: 'Save as…',
                  icon: <SaveAll size={15} />,
                  dataTour: 'design-save-as',
                  hint: 'Ctrl+Shift+S',
                  disabled: !doc.instances.length || saving !== null,
                  title: 'Save the design under another name or in another folder (Ctrl+Shift+S)',
                  onSelect: () => doSave(false, true),
                },
                {
                  label: 'Export GDS…',
                  icon: <FileDown size={15} />,
                  disabled: (!doc.instances.length && !doc.stack) || saving !== null,
                  title: 'A GDS file for fabrication: the design is saved, opened in Simulate and written there on the GDS grid of the design (1 nm unless set in the top bar) with the GDS layers its structures are given (Simulate keeps the settings)',
                  onSelect: () => doSave(true, false, true),
                },
                {
                  label: 'Save as template…',
                  dataTour: 'design-save-as-template',
                  icon: <LayoutTemplate size={15} />,
                  disabled: (!doc.instances.length && !doc.stack) || saving !== null,
                  title: 'Save this design as a template to start new designs from: in the repository (design_templates), so it is pushed with the code',
                  onSelect: saveAsTemplate,
                },
                { separator: true },
                {
                  label: 'Import script…',
                  icon: <FileCode2 size={15} />,
                  dataTour: 'design-import-script',
                  disabled: importing,
                  title: 'Bring a design script (Qiskit Metal, gdswell or gdsfactory - read from the code) in to edit: components and routes the library has stay editable, the rest comes in as its polygons',
                  onSelect: importScript,
                },
                {
                  label: 'Import GDS…',
                  icon: <FileInput size={15} />,
                  dataTour: 'design-import-gds',
                  title: "Recreate a GDS file with this tool's components (polygons where the library has none) and check it against the file",
                  onSelect: () => setGdsOpen(true),
                },
              ]}
            />
            <button type="button" className="btn" data-tour="design-save" disabled={!doc.instances.length || saving !== null} onClick={() => doSave(false)} title="Save the design (Ctrl+S): the first time you choose where and under what name">
              {saving === 'save' ? <Loader2 className="spin" size={15} aria-hidden="true" /> : <Save size={15} aria-hidden="true" />} Save
            </button>
          </span>
          <span className="layout-bar-sep" aria-hidden="true" />
          <span className="layout-bar-group layout-drc-joined">
            <DrcButton
              drc={drc}
              disabled={!builtDesign || building}
              check={runDrc}
              foundry={{ value: foundry, label: foundries.find((f) => f.id === foundry)?.label ?? `${foundry} (no profile)`, options: foundries.some((f) => f.id === foundry) ? foundries : [...foundries, { id: foundry, label: `${foundry} (no profile)` }], onChange: (f) => setDoc(withFoundry(doc, f)) }}
              engine={false}
            />
            <button
              type="button"
              className="btn"
              data-tour="design-check-ground"
              disabled={!builtDesign || building || drc.running}
              title="Check the ground geometry of the chip shown, whatever the foundry: metal or gaps narrower than 1 µm (slivers, nm rings, near-touching cut-outs), acute corners, and in ground fillet regions the cusps and corners left sharp. Results in the DRC panel."
              onClick={runGroundCheck}
            >
              Check ground
            </button>
            <button
              type="button"
              className="btn"
              disabled={!builtDesign || building || drc.running}
              title="Check the conductors the chip's metal forms against the design's nets, whatever the foundry: shorts (to ground too), opens, junctions shorted or without metal, floating metal and ground islands with no airbridge across. Results in the DRC panel."
              onClick={runConnectivity}
            >
              Check connectivity
            </button>
          </span>
          <DrcEngine engine={drc.engine} />
          <DrcServiceButton drc={drc} />
          <button type="button" className="btn btn-primary layout-send" data-tour="design-send" disabled={!doc.instances.length || saving !== null} onClick={() => doSave(true)} title={stacked ? 'Save the scripts and load the whole stack in the Simulate tab as one design: every chip at its height, the bumps between them' : 'Save the script and load it in the Simulate tab'}>
            {saving === 'simulate' ? <Loader2 className="spin" size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />} {stacked ? 'Send stack to Simulate' : 'Send to Simulate'}
          </button>
        </div>
      </header>
      <SquaddsDialog
        open={squaddsOpen}
        doc={doc}
        selected={inst ? { id: inst.id, component: inst.component } : null}
        chip={activeId}
        initialTargets={squaddsTargets}
        onClose={() => setSquaddsOpen(false)}
        onDone={(next, notes, ids) => {
          const toolChanged = next.tool !== doc.tool
          setSquaddsOpen(false)
          setDoc(next)
          setSelected(ids?.[0] ?? null)
          setPending(null)
          if (toolChanged) {
            setResult(null)
            setSaved(null)
          }
          setNotice(notes.length ? `SQuADDS: ${notes.join(' ')}` : null)
        }}
      />
      <GdsImportDialog
        open={gdsOpen}
        tool={doc.tool}
        doneLabel="Open in Design"
        onClose={() => setGdsOpen(false)}
        onDone={(res) => {
          setGdsOpen(false)
          if (!res?.doc) return
          setDoc(res.doc)
          setSelected(null)
          setPending(null)
          setDocs(null)
          setSaved(null)
        }}
      />

      {templateList && (
        <div className="layout-docs" role="dialog" aria-label="Templates">
          <strong>New from template</strong> <span className="muted">{templateList.directory}</span>
          {templateList.templates.length === 0 && <p className="muted">No templates yet: File → Save as template… makes one from the design that is open.</p>}
          <ul>
            {templateList.templates.map((t) => (
              <li key={t.name}>
                <button type="button" className="btn btn-small" onClick={() => newFromTemplate(t.name)}>
                  {t.name}
                </button>
                <span className="muted"> {TOOLS.find((x) => x.id === t.tool)?.label ?? t.tool}{t.chips > 1 ? ` · ${t.chips} chips` : ''}</span>{' '}
                <button type="button" className="btn-icon" aria-label={`Delete template ${t.name}`} title="Delete this template" onClick={() => deleteTemplate(t.name)}>
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="btn btn-small" onClick={() => setTemplateList(null)}>
            Close
          </button>
        </div>
      )}

      {docs && (
        <div className="layout-docs" role="dialog" aria-label="Saved designs">
          <strong>Saved designs</strong> <span className="muted">{docs.directory}</span>
          {docs.documents.length === 0 && <p className="muted">Nothing saved yet.</p>}
          <ul>
            {docs.documents.map((d) => (
              <li key={d.path}>
                <button type="button" className="btn btn-small" title={d.path} onClick={() => openDocument(d.path)}>
                  {d.folder ? <span className="muted">{d.folder}/</span> : null}
                  {d.name}
                </button>
                <span className="muted"> {TOOLS.find((t) => t.id === d.tool)?.label ?? d.tool}</span>
              </li>
            ))}
          </ul>
          <button type="button" className="btn btn-small" data-tour="saved-designs-close" onClick={() => setDocs(null)}>
            Close
          </button>
        </div>
      )}

      {toolInfo && !toolInfo.available && (
        <p className="layout-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" /> {toolInfo.label} is not available on this machine. {toolInfo.note}
        </p>
      )}
      {toolInfo && !toolInfo.available && SETUP_TOOL[tool] && (
        <OptionalToolSetup tool={SETUP_TOOL[tool]} onReady={refreshTools} />
      )}
      {libraryError && (
        <p className="layout-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" /> {libraryError}
        </p>
      )}
      {(library?.warnings ?? []).map((w) => (
        <p key={w} className="layout-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" /> Custom component not loaded - {w}
        </p>
      ))}
      {((stacked ? lastResult : result)?.notes ?? []).map((n) => (
        <p key={n} className="layout-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" /> {n}
        </p>
      ))}
      {notice && (
        <p className="layout-banner" role="status">
          {notice}
        </p>
      )}
      {importing && (
        <p className="layout-banner" role="status">
          <Loader2 className="spin" size={14} aria-hidden="true" /> Running the script and reading its design… (a Qiskit Metal script takes a few seconds or more)
        </p>
      )}
      {importReport && <ImportReport report={importReport} toolLabel={tools?.[importReport.tool]?.label ?? importReport.tool} onClose={() => setImportReport(null)} />}
      {dropSuggest && (() => {
        // A component dropped on a route is offered to be put into it, through the two pins it would carry the route on.
        const pins = throughPins(openPins(dropSuggest.instId))
        return (
          <div className="layout-suggest" role="status">
            <span>
              {dropSuggest.instId} is on route {dropSuggest.connId}. Put it into the route?
            </span>
            <button type="button" className="btn btn-small btn-primary" disabled={!pins} onClick={() => insertInto(dropSuggest.connId, dropSuggest.instId, pins[0], pins[1])}>
              Insert into the route
            </button>
            <button type="button" className="btn btn-small" onClick={() => { openInsertPanel(dropSuggest.connId, dropSuggest.instId); setDropSuggest(null) }}>
              Choose pins…
            </button>
            <button type="button" className="btn btn-small" onClick={() => setDropSuggest(null)}>
              Not now
            </button>
          </div>
        )
      })()}
      {saved && (
        <p className="layout-saved" role="status">
          Saved <code>{saved.script_path}</code>
        </p>
      )}

      <div className="layout-body">
        <aside className="layout-library" aria-label="Component library">
          <div className="layout-library-head">
            <input
              className="sim-input"
              type="search"
              placeholder="Search components"
              aria-label="Search components"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {/* Other ways to get components: the closest simulated geometries for targets (SQuADDS), or drawing one's own. */}
            <div className="layout-library-get">
              <button type="button" className="btn btn-small" data-tour="design-squadds" onClick={() => setSquaddsOpen(true)} title="Design from targets (SQuADDS): the simulated qubit and resonator geometries closest to the frequencies, anharmonicity, coupling and linewidth you want, placed as Qiskit Metal components">
                <Target size={14} aria-hidden="true" /> From targets
              </button>
              <Link to="/design/builder" className="btn btn-small" data-tour="design-builder" aria-label="Component builder" title="Draw your own component: shapes, parameters, constraints, pins">
                <PencilRuler size={14} aria-hidden="true" /> Builder
              </Link>
            </div>
          </div>
          {!library && toolInfo?.available && !libraryError && <p className="muted">Loading the library…</p>}
          {filtered.map(([category, list]) => (
            <details key={category} open={Boolean(search) || filtered.length === 1}>
              <summary>
                {category} <span className="muted">{list.length}</span>
              </summary>
              <ul>
                {list.map((c) => (
                  <li key={c.name}>
                    <button type="button" className="layout-component" title={c.doc || c.name} onClick={() => add(c.name)}>
                      <ComponentThumb tool={tool} name={c.name} thumbKey={c.thumb} />
                      <span className="layout-component-name">{componentLabel(c.name)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </aside>

        <section className="layout-center">
          {stacked && (
            <div className="layout-chip-tabs" role="toolbar" aria-label="Chips of the stack">
              <div role="tablist" aria-label="Chip being designed" className="layout-chip-tablist">
                {[...stackOf(doc)].reverse().map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="tab"
                    aria-selected={!view3d && activeId === c.id}
                    className={`layout-chip-tab${!view3d && activeId === c.id ? ' active' : ''}`}
                    onClick={() => { setActiveChipId(c.id); setView3d(false); setSelected(null) }}
                    title={`Design ${chipLabel(doc, c.id)}${c.flipped ? ' (seen from its patterned face, which looks down)' : ''}`}
                  >
                    <span className="stack-swatch" style={{ background: colorOfChip(doc, c.id) }} aria-hidden="true" /> {chipLabel(doc, c.id)}
                  </button>
                ))}
              </div>
              <label className="layout-handles-toggle" title="See every chip from the top of the stack, through the ones above it - also the face-down top chip, as it lies in the assembly (the default). Untick to flip a face-down chip over and see it from its own patterned face">
                <input type="checkbox" checked={topDown} disabled={view3d} onChange={(e) => setTopDown(e.target.checked)} aria-label="Seen from the top" /> Seen from the top
              </label>
              <label className="layout-handles-toggle" title="Draw the structures of the other chips through this one">
                <input type="checkbox" checked={xrayOn} disabled={view3d} onChange={(e) => setXrayOn(e.target.checked)} /> <ScanEye size={13} aria-hidden="true" /> X-ray
              </label>
              <button type="button" className={`btn btn-small${view3d ? ' btn-primary' : ''}`} aria-pressed={view3d} data-tour="stack-3d-view" onClick={() => setView3d(!view3d)} title="The whole stack in 3D: rotate, pan and zoom">
                <Box size={13} aria-hidden="true" /> 3D view
              </button>
            </div>
          )}
          {view3d && stacked ? <Suspense fallback={<p className="muted">Loading the 3D view…</p>}><StackView3D design={designReady} doc={doc} setDoc={setDoc} /></Suspense> : <LayoutCanvas
            design={view.design}
            instances={result?.instances}
            doc={view.doc}
            xray={xrayOn ? view.xray : []}
            bridges={tool === 'metal' ? { ids: new Set(doc.instances.filter((i) => isAirbridgeClass(i.component)).map((i) => i.id)), color: bridgeColorOf(doc, activeId) } : null}
            snapOthers={view.xray ?? []}
            fixtures={view.fixtures}
            fixtureExtras={view.extras ?? NONE}
            hardstopGrid={stacked && (showHardstopGrid || (placeNow.kind === 'hardstop' && placeNow.useHardstopGrid)) ? hardstopGridIn(doc, activeId, placeNow.size) : []}
            selectedMarkers={selMarkers}
            onSelectFixture={selectMarker}
            onSelectMarkers={selectMarkers}
            placing={placing ? placeNow.kind : null}
            placeMode={placing ?? 'single'}
            mirrored={view.mirrored}
            frame={stacked ? stackFrameOfView() : null}
            metalColor={stacked ? view.color : null}
            onPlaceFixture={placeFixture}
            ghost={placing === 'single' ? placementGhost() : null}
            checkPlace={bumpCheck}
            bumpZones={bumpZones}
            underbumps={view.underbumps ?? NONE}
            onMarkerMove={measureMoveBump}
            onUnderbumpSize={measureUnderbump}
            onPlaceArea={(rect) => fillGridNow(rect)}
            onMarkersMove={(ids, dx, dy) => moveMarkers(ids, dx, dy)}
            onMoveSelection={moveSelectionBy}
            onFixtureMove={dragFixture}
            selected={selected}
            pending={pending}
            onSelect={(id) => {
              clearGroup()
              setSelected(id)
              // A component or the empty canvas was picked, so the route is no longer the selection and its editing
              // controls go.
              setRouteSel(null)
            }}
            selection={selectionForCanvas}
            moving={movingForCanvas}
            selectableRoutes={selectableRoutes}
            onToggleSelect={toggleSelect}
            onSelectMany={selectMany}
            onGroupMove={groupMove}
            onPinClick={pinClick}
            onMove={(id, x, y) => {
              if (doc.instances.find((i) => i.id === id)?.locked) return
              const slid = slideMove(id, x, y) // in a route, set to slide along it
              if (slid) return setDoc(slid)
              setDoc(updateInstance(doc, id, { x, y }))
              suggestInsert(id, x, y)
              return undefined
            }}
            paramHandles={handles}
            onParamDrag={onParamDrag}
            onParamType={onParamType}
            activeParam={activeParam}
            onActiveParam={setActiveParam}
            routeEdit={routeEdit}
            onRouteChange={onRouteChange}
            onPieceLength={onPieceLength}
            routeComponents={routeComponents}
            routeLengths={new Map((result?.connections ?? []).filter((x) => Number.isFinite(x.length_mm)).map((x) => [x.id, x.length_mm]))}
            highlight={highlightNames}
            carrying={carrying}
            onCarryEnd={() => setCarrying(null)}
            onCarryCancel={cancelCarry}
            routeGuides={routeGuides}
            routeFreeAngle={freeAngle}
            routeAlign={routeAlign}
            routeCorner={routeCorner}
            routePoints={routePoints}
            onAlignPoints={alignRoutePoints}
            onRulerParams={rulerParamsOf}
            onTerminate={onTerminate}
            terminationMarks={terminationMarks}
            onSplit={onSplit}
            onSmartParam={setInstanceParam}
            onLeadChange={onLeadChange}
            junctionComponents={junctionComponents}
            onMoveOther={moveOtherChipInstance}
            junctionDraw={circuitDraw ?? junctionDraw}
            onJunctionDraw={onJunctionDraw}
            onEdgePick={tool === 'metal' ? edgePick : undefined}
            openConnection={connOpen}
            onSelectJunction={selectJunction}
            onSelectRoute={(id) => {
              setSelected(null) // the route is the selection now
              setRouteSel(id)
            }}
            drcMarkers={drc.onCanvas(drc.result?.markers, drcFocus).filter((m) => showGroundFlags || m.kind !== 'ground')}
            groundFlagsSwitch={{ on: showGroundFlags, set: setShowGroundFlags }}
            filletRegions={groundFilletsOf(doc, activeId).filter((f) => f.local).map((f) => ({ ...f, selected: f.id === filletSel }))}
            filletPoints={groundFilletsOf(doc, activeId).filter((f) => f.localAt && (showFilletMarks || f.id === filletSel)).map((f) => ({ id: f.id, at: f.localAt, selected: f.id === filletSel }))}
            cornerHandles={cornerPick ? (cornerList?.list ?? []).map((c) => ({ key: c.key, at: c.at, selected: cornerSel.has(c.key) })) : []}
            onAlignEdges={alignEdges}
            canAttach={isMetal}
            snapHolds={isMetal ? new Map(doc.connections.filter((x) => x.kind === 'snap' && connState(x.id)?.hold).map((x) => [x.b.instance, { conn: x.id, hold: connState(x.id).hold, gap: x.params?.gap ?? 0 }])) : null}
            onSnapGap={(conn, gap) => {
              setDoc(setAttachment(doc, conn, { gap: roundNm(gap, gridUnit) }))
              setNotice(`${conn} now holds ${doc.connections.find((x) => x.id === conn)?.b.instance} ${roundNm(gap * 1000)} \u00b5m off (its gap).`)
            }}
            onCornerPick={pickCorner}
            cornerPreview={cornerPick ? pickedCorners.map((c) => c.wedge) : []}
            onViewRect={(rect) => {
              // Only Pick corners reads the view rectangle. Otherwise it is kept quietly in a ref, so panning does not re-render
              // the whole page.
              viewRectRef.current = rect.map((v) => Math.round(v * 1e4) / 1e4)
              if (cornerPick) setViewBox(viewRectRef.current)
            }}
            filletMarks={filletMarkShapes()}
            regionDraw={cornerPick}
            patches={showFilletMarks ? groundPatchesOf(doc, stacked ? activeId : null) : []}
            groundEditsSwitch={{ on: showFilletMarks, set: setShowFilletMarks }}
            handlesSwitch={{ on: showHandles, set: setShowHandles }}
            onFilletPick={(id) => setFilletSel(id)}
            patchPreview={pendingFix && showGroundFlags ? { kind: pendingFix.fix.kind, poly: pendingFix.fix.polygon } : null}
            onRegion={pickCornersInBox}
            drcFocus={drcFocus}
            focusBox={focusBox}
          />}
          <div className="layout-status" aria-live="polite">
            {showHandles && inst && handleState.loading && (
              <span className="muted">
                <Loader2 className="spin" size={13} aria-hidden="true" /> Measuring {inst.id}…
              </span>
            )}
            {showHandles && inst && !handleState.loading && handleState.error && <span className="lp-error">{handleState.error}</span>}
            {showHandles && inst && !handleState.loading && handleState.data?.instance === inst.id && (
              <span className="muted">
                {handleState.data.note ?? (handles.length ? `${handles.length} handle${handles.length > 1 ? 's' : ''}: drag a diamond to change a parameter` : 'no parameter of this component moves its outline')}
              </span>
            )}
            {building && (
              <span>
                <Loader2 className="spin" size={13} aria-hidden="true" /> Building…
              </span>
            )}
            {buildError && <span className="lp-error">{buildError}</span>}
            {!building && !buildError && result && <span className="muted">{result.design.components.length} components, {result.design.shapes.length} shapes</span>}
          </div>
        </section>

        <aside className="layout-side" data-scroll-home>
          <div className="layout-side-tabs" ref={sideTabsRef} role="tablist" aria-label="Design panels">
            {[
              ['parts', `Components (${doc.instances.length})`, 'The components: the list, the one picked and its properties, a selection of several'],
              ['connections', `Connections (${doc.connections.length})`, 'The connections between pins: snaps, routes and junctions, and making a new one'],
              ['ground', 'Ground & checks', 'Tools for the ground plane - round corners, the patches applied - and the DRC / Check ground results'],
              ['stack', stacked ? 'Chip stack' : 'Chip', 'The chip, or the chips of the stack: sizes, gaps, bumps and hardstops'],
            ].map(([id, label, title]) => (
              <button key={id} type="button" role="tab" data-tour={`side-tab-${id}`} aria-selected={sideTab === id} className={`layout-side-tab${sideTab === id ? ' active' : ''}`} title={title} onClick={() => setSideTab(id)}>
                {label}
              </button>
            ))}
          </div>
          {sideTab === 'parts' && (
            <>
              {multi && (
                <section aria-label="Selection" className="layout-selection">
                  <h2>Selection</h2>
                  <p>
                    <strong>{describeSelection(group)}</strong> selected. Drag any of them to move them all; Esc clears the selection.
                  </p>
                  {movingNow && movingNow.skipped.length > 0 && <p className="muted">{stayedPut(movingNow)}</p>}
                  <div className="layout-selection-row" role="group" aria-label="Rotate the selection">
                    <button type="button" className="btn btn-small" aria-label="Rotate selection 90° counter-clockwise" title="Turn 90° counter-clockwise about the middle of the selection (R)" onClick={() => rotateSelection(90)}>
                      <RotateCcw size={14} aria-hidden="true" /> 90°
                    </button>
                    <button type="button" className="btn btn-small" aria-label="Rotate selection 90° clockwise" title="Turn 90° clockwise (Shift+R)" onClick={() => rotateSelection(-90)}>
                      <RotateCw size={14} aria-hidden="true" /> 90°
                    </button>
                    {isMetal && (
                      <>
                        <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Rotate by (degrees)" value={rotateBy} onChange={(e) => setRotateBy(e.target.value)} />
                        <button type="button" className="btn btn-small" onClick={() => rotateSelection(Number(rotateBy))} title="Turn counter-clockwise by this many degrees (negative: clockwise)">
                          Rotate
                        </button>
                      </>
                    )}
                  </div>
                  <div className="layout-selection-row" role="group" aria-label="Move the selection">
                    <label>
                      dx (mm)
                      <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Move by dx (mm)" value={moveBy.dx} onChange={(e) => setMoveBy({ ...moveBy, dx: e.target.value })} />
                    </label>
                    <label>
                      dy (mm)
                      <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Move by dy (mm)" value={moveBy.dy} onChange={(e) => setMoveBy({ ...moveBy, dy: e.target.value })} />
                    </label>
                    <button type="button" className="btn btn-small" onClick={() => groupMove(Number(moveBy.dx) || 0, Number(moveBy.dy) || 0)}>
                      Move
                    </button>
                  </div>
                  {tool === 'metal' && <AirbridgeOptions doc={doc} setDoc={setDoc} entries={entries} ids={group.inst} />}
                  <div className="layout-selection-row">
                    <button type="button" className="btn btn-small" onClick={duplicateSelection} title="Copies of the selected components and the routes between them (Ctrl+D; Ctrl+C then Ctrl+V pastes them again)">
                      <Copy size={14} aria-hidden="true" /> Duplicate selection
                    </button>
                    <button type="button" className="btn btn-small" onClick={clearGroup}>
                      Clear selection
                    </button>
                    <button type="button" className="btn btn-danger btn-small" onClick={removeSelection}>
                      <Trash2 size={14} aria-hidden="true" /> Remove selection
                    </button>
                  </div>
                </section>
              )}
              <section aria-label="Components in the design">
                <h2>Components</h2>
                {doc.instances.length === 0 && <p className="muted">None yet - pick one from the library.</p>}
                {byClass.map(([cls, list]) => (
                  <details
                    key={cls}
                    className="layout-instance-group"
                    open={!closedClasses.has(cls)}
                    onToggle={(e) => {
                      const open = e.currentTarget.open
                      setClosedClasses((s) => {
                        if (open === !s.has(cls)) return s
                        const next = new Set(s)
                        if (open) next.delete(cls)
                        else next.add(cls)
                        return next
                      })
                    }}
                  >
                    <summary>
                      {cls} <span className="muted">{list.length}</span>
                    </summary>
                    <ul className="layout-instances">
                      {list.map((i) => (
                        <li key={i.id} ref={selected === i.id ? selectedRow : undefined}>
                          <button
                            type="button"
                            className={`layout-instance${selected === i.id ? ' active' : ''}`}
                            onClick={() => setSelected(i.id)}
                            onMouseEnter={() => setHover({ instance: i.id })}
                            onMouseLeave={() => setHover(null)}
                            onFocus={() => setHover({ instance: i.id })}
                            onBlur={() => setHover(null)}
                          >
                            <strong>{i.id}</strong>
                            {stacked && <span className="muted"> · {chipLabel(doc, chipOfInstance(doc, i))}</span>}
                            {result?.errors?.[i.id] && <AlertTriangle size={13} aria-label="error" />}
                          </button>
                          {selected === i.id && inst && (
                            <section aria-label={`Properties of ${inst.id}`} className="layout-inspector">
                              <h2>{inst.id}</h2>
                              <div className="layout-inspector-actions">
                                <button
                                  type="button"
                                  className={`btn btn-small${inst.locked ? ' btn-primary' : ''}`}
                                  data-tour="instance-lock"
                                  aria-pressed={Boolean(inst.locked)}
                                  aria-label={inst.locked ? `Unlock ${inst.id}` : `Lock ${inst.id}`}
                                  title={inst.locked ? 'Locked: position and orientation cannot change. Click to unlock.' : 'Lock the position and orientation so they cannot be changed by accident'}
                                  onClick={() => setDoc(updateInstance(doc, inst.id, { locked: !inst.locked }))}
                                >
                                  {inst.locked ? <Lock size={14} aria-hidden="true" /> : <Unlock size={14} aria-hidden="true" />} {inst.locked ? 'Locked' : 'Lock'}
                                </button>
                                <button type="button" className="btn btn-small" data-tour="instance-duplicate" aria-label={`Duplicate ${inst.id}`} onClick={() => duplicate()} title="Add a copy of this component, with the same parameters, beside it">
                                  <Copy size={14} aria-hidden="true" /> Duplicate
                                </button>
                                <button type="button" className="btn btn-danger btn-small" data-tour="instance-remove" aria-label={`Remove ${inst.id}`} onClick={() => { setDoc(removePart(doc, inst.id, taperSpecs)); setSelected(null) }}>
                                  <Trash2 size={14} aria-hidden="true" /> Remove
                                </button>
                              </div>
                              {stacked && (
                                <label className="lp-field">
                                  <span>On chip</span>
                                  <select
                                    className="sim-input"
                                    aria-label="On chip"
                                    value={chipOfInstance(doc, inst)}
                                    onChange={(e) => {
                                      const moved = setInstanceChip(doc, inst.id, e.target.value)
                                      if (moved.error) return setNotice(moved.error)
                                      setDoc(moved.doc)
                                      // It is shown on the chip it is on now, where it was over the stack.
                                      setActiveChipId(e.target.value)
                                      const outsideNote = `${inst.id} is now on ${chipLabel(doc, e.target.value)}, where it was over the stack - which is outside that chip: move it onto it.`
                                      setNotice(moved.outside ? outsideNote : null)
                                      return undefined
                                    }}
                                  >
                                    {stackOf(doc).map((c) => (
                                      <option key={c.id} value={c.id}>
                                        {chipLabel(doc, c.id)}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              )}
                              {stacked && (
                                <OppositeCutoutField
                                  doc={doc}
                                  id={inst.id}
                                  setDoc={setDoc}
                                  parts={[...new Set((result?.design?.shapes ?? []).filter((sh) => sh.component === inst.id && !sh.subtract && !sh.helper).map((sh) => String(sh.element)))]}
                                />
                              )}
                              <GdsLayerField
                                doc={doc}
                                id={inst.id}
                                setDoc={setDoc}
                                parts={[...new Set((result?.design?.shapes ?? []).filter((sh) => sh.component === inst.id && !sh.helper).map((sh) => String(sh.element)))]}
                              />
                              {stacked && isMetal && inst.component !== PIN_COMPONENT && facingChip(doc, chipOfInstance(doc, inst)) && (() => {
                                // A metal-free pin on the facing chip, right over or under this component, as a point
                                // to route to.
                                const other = facingChip(doc, chipOfInstance(doc, inst))
                                // the pin's width and gap: those of the CPW that will end at it, typed here (none built in)
                                const pinOk = Number(pinSize.width) > 0 && pinSize.gap !== '' && Number(pinSize.gap) >= 0
                                return (
                                  <div className="lp-pin-under" role="group" aria-label={`Pin ${other.flipped ? 'over' : 'under'} ${inst.id}`}>
                                  <label className="lp-field" title="The width of the CPW that will end at the pin">
                                    <span>Pin width (µm)</span>
                                    <input className="sim-input" inputMode="decimal" aria-label="Pin width" placeholder="set" value={pinSize.width} onChange={(e) => setPinSize((p) => ({ ...p, width: e.target.value }))} />
                                  </label>
                                  <label className="lp-field" title="The gap of the CPW that will end at the pin">
                                    <span>Pin gap (µm)</span>
                                    <input className="sim-input" inputMode="decimal" aria-label="Pin gap" placeholder="set" value={pinSize.gap} onChange={(e) => setPinSize((p) => ({ ...p, gap: e.target.value }))} />
                                  </label>
                                  <button
                                    type="button"
                                    className="btn btn-small"
                                    disabled={!pinOk}
                                    title={pinOk ? `A pin with no metal on ${chipLabel(doc, other.id)}, right ${other.flipped ? 'over' : 'under'} the middle of ${inst.id} seen from the top: a point to route to (a route's socket centered on it)` : 'Set the pin\'s width and gap first: those of the CPW that will end at it'}
                                    onClick={() => {
                                      const pinSizes = { width: `${Number(pinSize.width)}um`, gap: `${Number(pinSize.gap)}um` }
                                      const added = addPinAt(doc, chipOfInstance(doc, inst), centerOf(inst.id) ?? [inst.x, inst.y], other.id, pinSizes)
                                      if (!added.id) return
                                      setDoc(added.doc)
                                      setActiveChipId(other.id)
                                      setSelected(added.id)
                                      setNotice(`${added.id} is a pin on ${chipLabel(doc, other.id)} right ${other.flipped ? 'over' : 'under'} ${inst.id}: connect a route to its pin (a socket ending centers the socket on it). Turn it to set which way the route leaves.`)
                                    }}
                                  >
                                    Pin {other.flipped ? 'over' : 'under'} it on {chipLabel(doc, other.id)}
                                  </button>
                                  </div>
                                )
                              })()}
                              {routePiecesOf(doc, inst.id) && (
                                <label className="lp-field" title="It sits in a route (the route ends at one of its pins and carries on from another). Moved on the canvas: the routes follow it - or it slides along the route as it is, to the point of it nearest to where it is dropped">
                                  <span>When moved</span>
                                  <select
                                    className="sim-input"
                                    aria-label={`When ${inst.id} is moved`}
                                    value={inst.slide ? 'slide' : 'carry'}
                                    onChange={(e) => setDoc(updateInstance(doc, inst.id, { slide: e.target.value === 'slide' || undefined }))}
                                  >
                                    <option value="carry">the routes follow it</option>
                                    <option value="slide">it slides along its route</option>
                                  </select>
                                </label>
                              )}
                              <label className="lp-field">
                                <span>Name</span>
                                <input
                                  className="sim-input"
                                  data-tour="instance-name"
                                  key={inst.id}
                                  defaultValue={inst.id}
                                  onBlur={(e) => e.target.value !== inst.id && rename(inst.id, e.target.value)}
                                  onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                                />
                              </label>
                              {terminationsOf(doc, inst.id).length > 0 && (
                                <div className="layout-terms" role="group" aria-label={`Short to ground on ${inst.id}`}>
                                  <strong>Short to ground</strong>
                                  {terminationsOf(doc, inst.id).map((t) => {
                                    const status = result?.terminations?.find((s) => s.id === t.id)
                                    return (
                                      <div key={t.id} className="layout-term">
                                        <select className="sim-input" aria-label={`Method of ${t.id}`} value={t.method} onChange={(e) => setDoc(setTerminationMethod(doc, t.id, e.target.value))}>
                                          <option value="extend">extend the trace</option>
                                          <option value="ground">bring the ground to the trace</option>
                                        </select>
                                        <button type="button" className="btn-icon" aria-label={`Remove termination ${t.id}`} title="Open this end again" onClick={() => setDoc(removeTermination(doc, t.id))}>
                                          <Trash2 size={14} aria-hidden="true" />
                                        </button>
                                        {status && !status.ok && <small className="lp-error" role="alert">{status.error}</small>}
                                        {status?.ok && <small className="muted">{t.method === 'extend' ? `adds ${(status.gap * 1000).toFixed(1)} µm of trace` : 'no trace added'}</small>}
                                      </div>
                                    )
                                  })}
                                </div>
                              )}
                              {instError && <p className="lp-error" role="alert">{instError}</p>}
                              {snapParent ? (
                                <p className="muted">
                                  Positioned by {snapParent.id} ({portKey(snapParent.a.instance, snapParent.a.port)} ↔ {portKey(snapParent.b.instance, snapParent.b.port)}).
                                  {instResult && <> Now at ({fmtMm(instResult.x)}, {fmtMm(instResult.y)}) mm, {fmtMm(instResult.rotation)}°.</>}
                                </p>
                              ) : (
                                <div className="lp-row">
                                  <label className="lp-field">
                                    <span>x (mm)</span>
                                    <DraftInput className="sim-input" data-tour="instance-x" disabled={inst.locked} type="number" step="any" stored={inst.x} shown={fmtMm(inst.x)} parse={numberOrNothing} onValue={(v) => setDoc(updateInstance(doc, inst.id, { x: v }), `${inst.id}.x`)} />
                                  </label>
                                  <label className="lp-field">
                                    <span>y (mm)</span>
                                    <DraftInput className="sim-input" data-tour="instance-y" disabled={inst.locked} type="number" step="any" stored={inst.y} shown={fmtMm(inst.y)} parse={numberOrNothing} onValue={(v) => setDoc(updateInstance(doc, inst.id, { y: v }), `${inst.id}.y`)} />
                                  </label>
                                  <label className="lp-field" title="R turns the selected component 90° counter-clockwise, Shift+R clockwise">
                                    <span>Rotation (°)</span>
                                    {isMetal ? (
                                      <DraftInput className="sim-input" data-tour="instance-rotation" disabled={inst.locked} type="number" step="any" stored={inst.rotation} shown={fmtMm(inst.rotation)} parse={numberOrNothing} onValue={(v) => setDoc(updateInstance(doc, inst.id, { rotation: v }), `${inst.id}.rotation`)} />
                                    ) : (
                                      <select className="sim-input" data-tour="instance-rotation" disabled={inst.locked} value={inst.rotation} onChange={(e) => setDoc(updateInstance(doc, inst.id, { rotation: Number(e.target.value) }), `${inst.id}.rotation`)}>
                                        {ROTATIONS.map((r) => (
                                          <option key={r} value={r}>
                                            {r}
                                          </option>
                                        ))}
                                      </select>
                                    )}
                                  </label>
                                  <label className="lp-field lp-check" title={isMetal ? 'Mirrored across its own x axis (flip y, then turn) - Qiskit Metal has no mirroring: the drawn component is reflected, in the script too' : 'Mirrored across its own x axis (flip y, then turn)'}>
                                    <input type="checkbox" data-tour="instance-mirror" disabled={inst.locked} checked={Boolean(inst.mirror)} onChange={(e) => setDoc(updateInstance(doc, inst.id, { mirror: e.target.checked }))} />
                                    <span>Mirror</span>
                                  </label>
                                </div>
                              )}
                              {inst.component === 'JunctionCircuit' && (
                                <JunctionCircuitPanel
                                  inst={inst}
                                  entry={instEntry}
                                  info={instResult?.info ?? null}
                                  setParams={(patch) => setInstParams(inst.id, patch)}
                                  draw={cdraw}
                                  onDraw={setCdraw}
                                  tool={circuitTool}
                                  onTool={setCircuitTool}
                                />
                              )}
                              {(instEntry?.params ?? []).length > 0 && (
                                <details
                                  className="lp-params"
                                  open={paramsOpen || Boolean(activeParam)}
                                  onToggle={(e) => setParamsOpen(e.currentTarget.open)}
                                >
                                  <summary>Parameters ({instEntry.params.length})</summary>
                                  <div className="lp-grid">
                                    {/* A JunctionCircuit's template and settings are edited in its own panel above. */}
                                    {(instEntry?.params ?? []).filter((spec) => inst.component !== 'JunctionCircuit' || !['template', 'settings'].includes(spec.name)).map((spec) => (
                                      <div key={`${inst.id}.${spec.name}`} style={{ display: 'contents' }} onFocusCapture={() => setActiveParam({ param: spec.name, index: null })}>
                                        <ParamField
                                          spec={spec}
                                          component={inst.component}
                                          value={inst.params[spec.name]}
                                          onChange={(v) => setDoc(setParam(doc, inst.id, spec.name, v, spec.default), `${inst.id}.param.${spec.name}`)}
                                        />
                                      </div>
                                    ))}
                                  </div>
                                </details>
                              )}
                            </section>
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                ))}
              </section>

            </>
          )}
          {sideTab === 'connections' && (
            <>
              {tool === 'metal' && (
                <AirbridgePanel
                  doc={doc}
                  setDoc={setDoc}
                  routes={doc.connections.filter((c) => c.kind === 'route' && onActiveChip(c.a.instance)).map((c) => ({ id: c.id, label: `${c.id}: ${portKey(c.a.instance, c.a.port)} to ${portKey(c.b.instance, c.b.port)}` }))}
                  routeId={airbridgeRoute}
                  onRoute={setAirbridgeRoute}
                  design={view.design}
                  entries={entries}
                  chip={activeId}
                  chipOf={(i) => chipOfInstance(doc, i)}
                  onSelect={(ids) => commitSelection({ inst: ids, route: [] })}
                />
              )}
              <section aria-label="Connections">
                <h2>Connections</h2>
                {doc.connections.length === 0 && <p className="muted">Click a pin, then another pin, on the canvas - or use the form below. Shift-click makes a snap; a route can be changed to a junction.</p>}
                <ul className="layout-connections">
                  {doc.connections.map((c) => {
                    const st = connState(c.id)
                    const open = connOpen === c.id
                    const waypoints = anchorsOf(c).length
                    const withLength = targetCount(anchorsOf(c), lastLength(c)) // pieces with a length of their own
                    return (
                      <li key={c.id} className={st && !st.ok ? 'bad' : ''} data-conn={c.id}>
                        <div className="lc-row">
                          <button
                            type="button"
                            className={`layout-instance layout-conn-head${open ? ' active' : ''}`}
                            onMouseEnter={() => setHover({ conn: c.id })}
                            onMouseLeave={() => setHover(null)}
                            onFocus={() => setHover({ conn: c.id })}
                            onBlur={() => setHover(null)}
                            aria-expanded={open}
                            aria-label={`Connection ${portKey(c.a.instance, c.a.port)} to ${portKey(c.b.instance, c.b.port)}`}
                            onClick={() => {
                              setConnOpen(open ? null : c.id)
                            }}
                          >
                            <strong>{portKey(c.a.instance, c.a.port)}</strong> <span className="muted">↔ {portKey(c.b.instance, c.b.port)}</span>
                            {st && !st.ok && <AlertTriangle size={13} aria-label="error" />}
                          </button>
                        </div>
                        {open && <div className="layout-conn-body">
                        {stacked && c.kind === 'route' && <OppositeCutoutField doc={doc} id={c.id} setDoc={setDoc} />}
                        {c.kind === 'route' && <GdsLayerField doc={doc} id={c.id} setDoc={setDoc} />}
                        <div className="lc-row">
                          <select
                            className="sim-input"
                            aria-label={`Kind of ${c.id}`}
                            value={c.kind}
                            disabled={isEdgePort(c.a.port)}
                            title={isEdgePort(c.a.port) ? 'A pin held on an edge is a snap' : undefined}
                            onChange={(e) => {
                              const next = setConnectionKind(doc, c.id, e.target.value)
                              if (next.error) setNotice(next.error)
                              else setDoc(next.doc)
                            }}
                          >
                            <option value="snap">snap</option>
                            <option value="route">route</option>
                            {(tool === 'metal' || c.kind === 'junction') && <option value="junction">junction</option>}
                          </select>
                          <button type="button" className="btn-icon" aria-label={`Remove connection ${c.id}`} onClick={() => setDoc(removeConnection(doc, c.id))}>
                            <Trash2 size={14} aria-hidden="true" />
                          </button>
                          {isEditableRoute(c) && (
                            <button
                              type="button"
                              className={`btn btn-small${routeSel === c.id ? ' btn-primary' : ''}`}
                              aria-pressed={routeSel === c.id}
                              aria-label={`Edit path of ${c.id}`}
                              title="Show the route's guide on the canvas: drag the + to break the line, drag the squares to move the points"
                              onClick={() => {
                                setSelected(null)
                                setRouteSel(routeSel === c.id ? null : c.id)
                              }}
                            >
                              Edit path
                            </button>
                          )}
                          {isEditableRoute(c) && (
                            <button
                              type="button"
                              className="btn btn-small"
                              title="Draw this path again from its pins: a straight lead out of each, then right angles - no sharp corner at a pin. Replaces the waypoints and leads."
                              onClick={() => setDoc(shapeNewPath(doc, c))}
                            >
                              Auto-route
                            </button>
                          )}
                          {isEditableRoute(c) && routeSel === c.id && (
                            <button
                              type="button"
                              className={`btn btn-small${freeAngle ? ' btn-primary' : ''}`}
                              aria-pressed={freeAngle}
                              title="Let pieces turn diagonal when a point is dragged (hold Alt for one drag). Off: dragging keeps the right angles."
                              onClick={() => setFreeAngle(!freeAngle)}
                            >
                              Diagonals
                            </button>
                          )}
                          {isEditableRoute(c) && routeSel === c.id && (
                            <button
                              type="button"
                              className={`btn btn-small${routeAlign ? ' btn-primary' : ''}`}
                              aria-pressed={routeAlign}
                              title="Make two parallel pieces one straight line: click the piece to keep, then the piece to move onto it"
                              onClick={() => {
                                setRouteAlign(!routeAlign)
                                setRouteCorner(false)
                                setRoutePoints(false)
                              }}
                            >
                              Make colinear
                            </button>
                          )}
                          {isEditableRoute(c) && routeSel === c.id && (
                            <button
                              type="button"
                              className={`btn btn-small${routeCorner ? ' btn-primary' : ''}`}
                              aria-pressed={routeCorner}
                              title="Click a diagonal piece's + to make it a vertical and a horizontal piece (Shift: the other corner); click two pieces to make them one diagonal"
                              onClick={() => {
                                setRouteCorner(!routeCorner)
                                setRouteAlign(false)
                                setRoutePoints(false)
                              }}
                            >
                              Diagonal / corner
                            </button>
                          )}
                          {isEditableRoute(c) && routeSel === c.id && (
                            <button
                              type="button"
                              className={`btn btn-small${routePoints ? ' btn-primary' : ''}`}
                              aria-pressed={routePoints}
                              title="Click two of the route's points - waypoints, or the component at an end (a short to ground, say; or its lead's diamond) - then Horizontal or Vertical: the second gets the first one's y or x"
                              onClick={() => {
                                setRoutePoints(!routePoints)
                                setRouteAlign(false)
                                setRouteCorner(false)
                              }}
                            >
                              Align points
                            </button>
                          )}
                        </div>
                        {c.kind === 'route' && routeSpecs.some((sp) => sp.name === 'trace_width') && (
                          <CpwFields
                            conn={c}
                            pins={builtPinsOf(c)}
                            tapers={taperSpecs}
                            taperProblems={taperProblemsOf(entries)}
                            onSmooth={(lengthUm, taperName) => {
                              const taper = taperSpecs[taperName] ? { name: taperName, ...taperSpecs[taperName] } : null
                              const smoothed = smoothConnect(doc, c.id, builtPinsOf(c), lengthUm, taper)
                              if (!smoothed.tapers.length) return setNotice('Both ends already match the route: nothing to smooth.')
                              setDoc(smoothed.doc)
                              setNotice(`Added ${smoothed.tapers.join(' and ')}: a ${lengthUm} µm ${taperName} from the pin's CPW to the route's at each end that differed (a component of its own: its length and sizes can be changed).`)
                              return undefined
                            }}
                            tapered={Object.values(taperedEnds(doc, c, taperSpecs)).map((e) => e.taper)}
                            onUnsmooth={() => {
                              const unsmoothed = unsmoothConnect(doc, c.id, taperSpecs)
                              if (!unsmoothed.tapers.length) return undefined
                              setDoc(unsmoothed.doc)
                              setNotice(`Removed ${unsmoothed.tapers.join(' and ')}: the route ends on the pins again.`)
                              return undefined
                            }}
                            onSet={(changes) => {
                              // The values come in µm, and null clears a setting.
                              const toParam = (um) => (um === null ? null : `${um}um`)
                              setDoc(Object.entries(changes).reduce((d, [key, um]) => setConnectionParam(d, c.id, key, toParam(um)), doc))
                            }}
                          />
                        )}
                        {c.kind === 'route' &&
                          routeSpecs.filter((spec) => routeSpecShown(c, spec)).map((spec) => (
                            <ParamField
                              key={`${c.id}.${spec.name}`}
                              spec={spec.name.endsWith('_lead') ? { ...spec, default: c.params?.fillet ?? globalFillet ?? spec.default } : spec}
                              value={c.params[spec.name]}
                              trailing={routeSpecTrailing(c, spec)}
                              onChange={(v) => changeRouteSpec(c, spec, v)}
                            />
                          ))}
                        {c.kind === 'route' && (
                          <div className="layout-insert">
                            <button
                              type="button"
                              className={`btn btn-small${insertPanel?.connId === c.id ? ' btn-primary' : ''}`}
                              aria-pressed={insertPanel?.connId === c.id}
                              title="Divide this route at a component, e.g. a line tee, and snap the component onto it"
                              onClick={() => {
                                if (insertPanel?.connId === c.id) return setInsertPanel(null)
                                return startInsert(c)
                              }}
                            >
                              Insert a component…
                            </button>
                            {insertPanel?.connId === c.id && (() => {
                              const choices = doc.instances.filter((i) => insertable(c, i))
                              const pinOptions = openPins(insertPanel.inst).map((p) => (
                                <option key={p.name} value={p.name}>
                                  {p.name}
                                </option>
                              ))
                              const set = (patch) => setInsertPanel({ ...insertPanel, ...patch })
                              return (
                                <div className="layout-insert-form" role="group" aria-label={`Insert a component into ${c.id}`}>
                                  <label className="lp-field">
                                    <span>Component</span>
                                    <select
                                      className="sim-input"
                                      aria-label="Component to insert"
                                      value={insertPanel.inst}
                                      onChange={(e) => {
                                        const both = throughPins(openPins(e.target.value)) ?? ['', '']
                                        set({ inst: e.target.value, pinIn: both[0], pinOut: both[1] })
                                      }}
                                    >
                                      {choices.map((i) => (
                                        <option key={i.id} value={i.id}>
                                          {i.id}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                  <label className="lp-field">
                                    <span>Pin toward {c.a.instance}</span>
                                    <select className="sim-input" aria-label="Pin toward the first end" value={insertPanel.pinIn} onChange={(e) => set({ pinIn: e.target.value })}>
                                      {pinOptions}
                                    </select>
                                  </label>
                                  <label className="lp-field">
                                    <span>Pin toward {c.b.instance}</span>
                                    <select className="sim-input" aria-label="Pin toward the second end" value={insertPanel.pinOut} onChange={(e) => set({ pinOut: e.target.value })}>
                                      {pinOptions}
                                    </select>
                                  </label>
                                  <label className="lp-field lp-check">
                                    <input type="checkbox" aria-label="Snap onto the route" checked={insertPanel.snap} onChange={(e) => set({ snap: e.target.checked })} />
                                    <span>Snap onto the route</span>
                                  </label>
                                  <button type="button" className="btn btn-small btn-primary" onClick={() => insertInto(c.id, insertPanel.inst, insertPanel.pinIn, insertPanel.pinOut, insertPanel.snap)}>
                                    Insert
                                  </button>
                                </div>
                              )
                            })()}
                          </div>
                        )}
                        {isEditableRoute(c) && editPoints(c).length > 0 && (
                          <LockPointsButton id={c.id} points={editPoints(c)} onChange={(points) => onRouteChange(c.id, points, true)} />
                        )}
                        {isEditableRoute(c) && (
                          <small className="muted">
                            {routeSummary(c, st, waypoints, withLength)}
                            {routeSel === c.id && routeEdit ? `; about ${pinToPin(routeEdit).toFixed(3)} mm from pin to pin, leads included` : ''}.
                            {st?.extra_length ? ` The secondary trace of the coupled line tee adds ${st.extra_length} mm to the resonator and counts towards the total length.` : ''}
                          </small>
                        )}
                        {c.kind === 'snap' && !isEdgePort(c.a.port) && <small className="muted">{c.b.instance} moves so its pin meets {c.a.instance}'s.</small>}
                        {c.kind === 'snap' && isEdgePort(c.a.port) && (() => {
                          // An edge snap: the pin stays on that edge of the other component, whatever its sizes become.
                          const e = c.params?.edge ?? {}
                          const setEdge = (patch) => setDoc(setConnectionParam(doc, c.id, 'edge', { ...e, ...patch }))
                          const alongUm = Number(((e.along ?? 0) * 1000).toFixed(4))
                          const commit = (input) => {
                            const v = Number(input.value)
                            if (input.value.trim() === '' || !Number.isFinite(v)) input.value = String(alongUm)
                            else if (v !== alongUm) setEdge({ along: roundNm(v / 1000, gridUnit) })
                          }
                          return (
                            <>
                              <small className="muted">
                                {c.b.instance}'s pin {c.b.port} is held on an edge of {c.a.instance}'s {e.element} - {(e.level ?? 0) === 0 ? 'the outermost' : `line ${e.level + 1} from the outside`} of
                                those facing {Number((e.angle ?? 0).toFixed(3))}° in {c.a.instance}'s own frame: it stays on that edge when {c.a.instance}'s sizes change.
                              </small>
                              <div className="lc-row">
                                <label className="lp-field">
                                  <span>From the edge's middle (µm)</span>
                                  <input
                                    key={alongUm}
                                    className="sim-input"
                                    aria-label={`Along the edge of ${c.id}`}
                                    defaultValue={alongUm}
                                    onBlur={(ev) => commit(ev.target)}
                                    onKeyDown={(ev) => ev.key === 'Enter' && commit(ev.target)}
                                  />
                                </label>
                                <button type="button" className="btn btn-small" disabled={alongUm === 0} onClick={() => setEdge({ along: 0 })}>Middle</button>
                              </div>
                            </>
                          )
                        })()}
                        {c.kind === 'snap' && isMetal && (() => {
                          // How the child sits: a gap off the pin or edge, and touching it or flush with it (the
                          // backend's edge_anchor.check_attachment).
                          const gapUm = Number(((c.params?.gap ?? 0) * 1000).toFixed(4))
                          const commitGap = (input) => {
                            const v = Number(input.value)
                            if (input.value.trim() === '' || !Number.isFinite(v)) input.value = String(gapUm)
                            else if (v !== gapUm) setDoc(setAttachment(doc, c.id, { gap: roundNm(v / 1000, gridUnit) }))
                          }
                          return (
                            <div className="lc-row" role="group" aria-label={`Attachment of ${c.id}`}>
                              {c.params?.child_edge && (
                                <small className="muted">{c.b.instance} is held by its own edge ({c.params.child_edge.element}, facing {Number((c.params.child_edge.angle ?? 0).toFixed(3))}° in its frame): it follows {c.a.instance}.</small>
                              )}
                              <label className="lp-field" title="How far off the pin or edge it is held, along the way that faces (negative: the other way)">
                                <span>Gap (µm)</span>
                                <input key={gapUm} className="sim-input" aria-label={`Gap of ${c.id}`} defaultValue={gapUm} onBlur={(ev) => commitGap(ev.target)} onKeyDown={(ev) => ev.key === 'Enter' && commitGap(ev.target)} />
                              </label>
                              <label className="lp-field" title="Touch: facing each other, the shapes on either side. Flush: facing the same way, the edges in one line">
                                <span>Edges</span>
                                <select className="sim-input" aria-label={`Facing of ${c.id}`} value={c.params?.face ?? 'touch'} onChange={(ev) => setDoc(setAttachment(doc, c.id, { face: ev.target.value }))}>
                                  <option value="touch">touch</option>
                                  <option value="flush">flush</option>
                                </select>
                              </label>
                            </div>
                          )
                        })()}
                        {c.kind === 'junction' && (() => {
                          const p = c.params ?? {}
                          const set = (name, value) => setDoc(setConnectionParam(doc, c.id, name, value), `${c.id}.param.${name}`)
                          const jEntry = p.junction_class ? entryOf(p.junction_class) : null
                          const cEntry = p.cutout_class ? entryOf(p.cutout_class) : null
                          const leads = p.leads ?? 'straight'
                          const widthUm = lengthUm(p.lead_width)
                          const commitUm = (name, input) => {
                            const raw = input.value.trim()
                            const v = Number(raw)
                            if (raw === '') return set(name, null)
                            if (!Number.isFinite(v) || (name === 'lead_width' && v <= 0)) {
                              input.value = name === 'lead_width' ? (widthUm === null ? '' : umShown(widthUm)) : umShown(lengthUm(p[name]) ?? 0)
                              return undefined
                            }
                            return set(name, `${v}um`)
                          }
                          const nestedField = (entry, key) => (spec) => (
                            <ParamField
                              key={`${c.id}.${key}.${spec.name}`}
                              spec={spec}
                              component={entry.name}
                              value={p[key]?.[spec.name]}
                              onChange={(v) => set(key, withNested(p[key], spec.name, JSON.stringify(v) === JSON.stringify(spec.default) ? null : v))}
                            />
                          )
                          return (
                            <div className="lp-junction" role="group" aria-label={`Junction ${c.id}`}>
                              <small className="muted">
                                A junction from {portKey(c.a.instance, c.a.port)} to {portKey(c.b.instance, c.b.port)}: a junction drawing of the design tool, in the
                                gap between the two pins{Number.isFinite(st?.metal_gap_um) ? ` (${st.metal_gap_um} µm)` : ''}, with a lead from each pin to it.
                              </small>
                              {Number.isFinite(st?.metal_gap_um) && (
                                <label className="lp-field" title={`The gap between the two pins. Changing it moves ${c.b.instance} along the junction, and what is attached to it with it`}>
                                  <span>Metal gap (µm)</span>
                                  <input
                                    key={st.metal_gap_um}
                                    className="sim-input"
                                    aria-label={`Metal gap of ${c.id}`}
                                    defaultValue={st.metal_gap_um}
                                    onBlur={(ev) => setJunctionGap(c, ev.target)}
                                    onKeyDown={(ev) => ev.key === 'Enter' && setJunctionGap(c, ev.target)}
                                  />
                                </label>
                              )}
                              <div className="lp-grid">
                                <label className="lp-field" title="The junction drawing: one of the design tool's junction classes, or a component of your own that says QUDES_JUNCTION = True">
                                  <span>Junction class</span>
                                  <select
                                    className="sim-input"
                                    aria-label={`Junction class of ${c.id}`}
                                    value={p.junction_class ?? ''}
                                    onChange={(ev) => setDoc(setConnectionParam(setConnectionParam(doc, c.id, 'junction_class', ev.target.value || null), c.id, 'junction', null))}
                                  >
                                    <option value="">choose…</option>
                                    {junctionClasses.map((e) => <option key={e.name} value={e.name}>{e.category === 'Custom' ? `${e.name} (yours)` : e.name}</option>)}
                                  </select>
                                </label>
                                <label className="lp-field" title="Turn the junction on its spot (a class with no natural axis is laid with its longer side from pin to pin)">
                                  <span>Turn (°)</span>
                                  <select className="sim-input" aria-label={`Turn of ${c.id}`} value={String(Number(p.turn ?? 0))} onChange={(ev) => set('turn', Number(ev.target.value) || null)}>
                                    {TURNS.map((a) => <option key={a} value={String(a)}>{a}</option>)}
                                  </select>
                                </label>
                                <label className="lp-field" title="The leads from each pin to the junction">
                                  <span>Leads</span>
                                  <select className="sim-input" aria-label={`Leads of ${c.id}`} value={leads} onChange={(ev) => set('leads', ev.target.value === 'straight' ? null : ev.target.value)}>
                                    {LEAD_MODES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                                  </select>
                                </label>
                                {leads !== 'none' && (
                                  <label className="lp-field" title="The width of the leads - yours to set: they are drawn once it is set">
                                    <span>Lead width (µm)</span>
                                    <input
                                      key={`lw${p.lead_width ?? ''}`}
                                      className={`sim-input${widthUm === null ? ' invalid' : ''}`}
                                      inputMode="decimal"
                                      aria-label={`Lead width of ${c.id} (µm)`}
                                      placeholder="set it"
                                      defaultValue={widthUm === null ? '' : umShown(widthUm)}
                                      onBlur={(ev) => commitUm('lead_width', ev.target)}
                                      onKeyDown={(ev) => ev.key === 'Enter' && commitUm('lead_width', ev.target)}
                                    />
                                  </label>
                                )}
                                {leads !== 'drawn' && (
                                  <label className="lp-field" title="Where the junction sits: this far from the middle of the gap, towards the second pin">
                                    <span>Offset (µm)</span>
                                    <input
                                      key={`off${p.offset ?? ''}`}
                                      className="sim-input"
                                      inputMode="decimal"
                                      aria-label={`Offset of ${c.id} (µm)`}
                                      placeholder="0"
                                      defaultValue={lengthUm(p.offset) === null ? '' : umShown(lengthUm(p.offset))}
                                      onBlur={(ev) => commitUm('offset', ev.target)}
                                      onKeyDown={(ev) => ev.key === 'Enter' && commitUm('offset', ev.target)}
                                    />
                                  </label>
                                )}
                                <label className="lp-field" title="A cut-out of your own at each pin, in the metal behind it: the lead starts on its pin">
                                  <span>Cut-out</span>
                                  <select
                                    className="sim-input"
                                    aria-label={`Cut-out of ${c.id}`}
                                    value={p.cutout_class ?? ''}
                                    disabled={!cutoutClasses.length && !p.cutout_class}
                                    onChange={(ev) => setDoc(setConnectionParam(setConnectionParam(doc, c.id, 'cutout_class', ev.target.value || null), c.id, 'cutout', null))}
                                  >
                                    <option value="">none</option>
                                    {cutoutClasses.map((e) => <option key={e.name} value={e.name}>{e.cutout ? `${e.name} (cut-out)` : e.name}</option>)}
                                    {p.cutout_class && !cutoutClasses.some((e) => e.name === p.cutout_class) && <option value={p.cutout_class}>{p.cutout_class} (not found)</option>}
                                  </select>
                                </label>
                              </div>
                              {!cutoutClasses.length && (
                                <small className="muted" data-testid="cutout-define-first">
                                  To use a cut-out, define it first in the Component Builder: its shape on the gap layer, and a pin where the lead starts.
                                </small>
                              )}
                              {leads === 'drawn' && (
                                <div className="lp-jdraw">
                                  <small className="muted">
                                    Draw the paths of the leads, then click on them where the junctions go ({(p.paths ?? []).length} path{(p.paths ?? []).length === 1 ? '' : 's'}, {(p.spots ?? []).length} junction{(p.spots ?? []).length === 1 ? '' : 's'}).
                                  </small>
                                  <div className="lc-row">
                                    {[['path', 'Draw paths'], ['junction', 'Place junctions']].map(([m, label]) => (
                                      <button
                                        key={m}
                                        type="button"
                                        className={`btn btn-small${jdraw?.id === c.id && jdraw.mode === m ? ' btn-primary' : ''}`}
                                        aria-pressed={jdraw?.id === c.id && jdraw.mode === m}
                                        disabled={!st?.frame}
                                        title={st?.frame ? undefined : 'Build the junction first'}
                                        onClick={() => setJdraw(jdraw?.id === c.id && jdraw.mode === m ? null : { id: c.id, mode: m })}
                                      >
                                        {label}
                                      </button>
                                    ))}
                                    <button
                                      type="button"
                                      className="btn btn-small"
                                      disabled={!(p.paths?.length || p.spots?.length)}
                                      onClick={() => {
                                        if (!window.confirm(`Clear the paths and junctions drawn for ${c.id}?`)) return
                                        onJunctionDraw(c.id, { paths: [], junctions: [] })
                                      }}
                                    >
                                      Clear
                                    </button>
                                  </div>
                                </div>
                              )}
                              {jEntry && (
                                <>
                                  <small className="muted">{jEntry.name}: its own options (the design tool's defaults until you change them)</small>
                                  <div className="lp-grid">{jEntry.params.map(nestedField(jEntry, 'junction'))}</div>
                                </>
                              )}
                              {cEntry && (
                                <>
                                  <small className="muted">The cut-out {cEntry.name}: its options</small>
                                  <div className="lp-grid">{cEntry.params.map(nestedField(cEntry, 'cutout'))}</div>
                                </>
                              )}
                            </div>
                          )
                        })()}
                        </div>}
                        {st && !st.ok && <small className="lp-error" role="alert">{st.error}</small>}
                      </li>
                    )
                  })}
                </ul>
                {instIds.length >= 2 && (
                  <form
                    className="layout-newconn"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (applyConnection({ instance: newConn.a, port: newConn.ap }, { instance: newConn.b, port: newConn.bp }, newConn.kind)) {
                        setNewConn({ a: '', ap: '', b: '', bp: '', kind: newConn.kind, ending: newConn.ending })
                      }
                    }}
                  >
                    <div className="lc-row">
                      <select className="sim-input" aria-label="From component" value={newConn.a} onChange={(e) => setNewConn({ ...newConn, a: e.target.value, ap: '' })}>
                        <option value="">from…</option>
                        {instIds.map((i) => <option key={i} value={i}>{i}</option>)}
                      </select>
                      <PortSelect label="From pin" instanceId={newConn.a} ports={freePorts(doc, portsOf(newConn.a), newConn.a)} value={newConn.ap} onChange={(v) => setNewConn({ ...newConn, ap: v })} />
                    </div>
                    <div className="lc-row">
                      <select className="sim-input" aria-label="To component" value={newConn.b} onChange={(e) => setNewConn({ ...newConn, b: e.target.value, bp: '' })}>
                        <option value="">to…</option>
                        {instIds.filter((i) => i !== newConn.a).map((i) => <option key={i} value={i}>{i}</option>)}
                      </select>
                      <PortSelect label="To pin" instanceId={newConn.b} ports={freePorts(doc, portsOf(newConn.b), newConn.b)} value={newConn.bp} onChange={(v) => setNewConn({ ...newConn, bp: v })} />
                    </div>
                    <div className="lc-row lc-row-kind">
                      <select className="sim-input" aria-label="New connection kind" value={newConn.kind} onChange={(e) => setNewConn({ ...newConn, kind: e.target.value })}>
                        <option value="route">route (draw a waveguide)</option>
                        <option value="snap">snap (move “to” onto “from”)</option>
                        {tool === 'metal' && <option value="junction">junction (a Josephson junction between the two pins)</option>}
                      </select>
                      {newConn.kind === 'route' && socketSpec && (
                        <select
                          className="sim-input"
                          aria-label="New route ending"
                          title="How a new route ends - also one made by clicking two pins on the canvas: plainly at its pins, or in a round socket centered on the pin (at the start, the end or both). Its radius and fillet are in the route's settings."
                          value={newConn.ending}
                          onChange={(e) => setNewConn({ ...newConn, ending: e.target.value })}
                        >
                          {socketSpec.choices.map((c) => (
                            <option key={c} value={c}>{socketEndingLabel(c)}</option>
                          ))}
                        </select>
                      )}
                      <button type="submit" className="btn btn-small" data-tour="connection-connect" disabled={!newConn.ap || !newConn.bp}>
                        Connect
                      </button>
                    </div>
                  </form>
                )}
              </section>
            </>
          )}
          {sideTab === 'ground' && (
            <>
              <GroundFilletsPanel
                doc={doc}
                setDoc={setDoc}
                chipId={activeId}
                chipName={stacked ? chipLabel(doc, activeId) : 'the chip'}
                picking={cornerPick}
                onPick={setCornerPick}
                corners={cornerList}
                picked={pickedCorners.length}
                onApply={applyCorners}
                onClearPicked={() => setCornerSel(new Map())}
                onConvert={convertRegion}
                radiusUm={filletRadiusUm}
                setRadiusUm={setFilletRadiusUm}
                selected={filletSel}
                onSelect={(id) => {
                  // A fillet picked in the list is marked on the canvas, even with the ground edits hidden, and
                  // brought into view.
                  setFilletSel(id)
                  const fillet = id && groundFilletsOf(doc, activeId).find((x) => x.id === id)
                  let points = []
                  if (fillet) points = fillet.localAt ? [fillet.localAt] : fillet.local.flat()
                  if (points.length) focusOnPoints(points)
                }}
                added={result?.ground_fillets?.[filletChip]}
                marks={{ on: showFilletMarks, set: setShowFilletMarks }}
              />

              <GroundPatchesPanel
                doc={doc}
                setDoc={setDoc}
                chipId={stacked ? activeId : null}
                onShow={(patch) => focusOnPoints(patch.local)}
              />

              <DrcPanel
                drc={drc}
                cell="DESIGN"
                focused={drcFocus}
                onFocus={focusViolation}
                onFix={(m, fix) => {
                  focusViolation(m)
                  setPendingFix({ marker: m, fix })
                  // A preview that was asked for is shown, so the ground flags come back on.
                  if (!showGroundFlags) setShowGroundFlags(true)
                }}
                groundFlags={drc.result?.markers?.some((m) => m.kind === 'ground') ? { on: showGroundFlags, set: setShowGroundFlags } : null}
                pending={pendingFix}
                onApply={applyFix}
                onCancel={() => setPendingFix(null)}
                save={drcSave}
              />
              <DrcFixList list={drcFix.list} markers={drcFix.markers} focused={drcFocus} onFocus={focusViolation}
                onRestart={drcFix.restart} onWaive={drcFix.waive} onUnwaive={drcFix.unwaive}
                unsaved={!fileDir && Boolean(drc.result)} error={drcFix.error} />

            </>
          )}
          {sideTab === 'stack' && (
            <>
              <StackPanel
                doc={doc}
                setDoc={setDoc}
                activeId={activeId}
                onActive={(id) => { setActiveChipId(id); setView3d(false) }}
                place={placeNow}
                onPlace={(pl) => setPlace(pl)}
                placing={placing}
                onPlacing={(m) => { setPlacing(m); setView3d(false) }}
                onFillChip={() => fillGridNow(null)}
                selection={selMarkers}
                onSelection={setSelMarkers}
                showHardstopGrid={showHardstopGrid}
                onShowHardstopGrid={setShowHardstopGrid}
                onDefinePart={(kind) => navigate(`/design/builder?new=${PART_FILE[kind]}`)}
                onEditPart={(kind) => navigate(`/design/builder?open=${PART_FILE[kind]}`)}
              />
            </>
          )}
        </aside>
      </div>
    </div>
  )
}

/**
 * The History list: the design's steps, newest first.
 *
 * Each step shows what it changed and a Revert button that takes only that step back out.
 *
 * @param {object[]} props.steps the history steps ({ n, at, diff, revertOf })
 * @param {Function} props.onRevert receives the number `n` of the step to revert
 * @param {Function} props.onClose closes the list
 */
function HistoryList({ steps, onRevert, onClose }) {
  const shown = steps.filter((s) => s.diff).slice().reverse()
  const time = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  return (
    <div className="layout-history" role="dialog" aria-label="Design history">
      <div className="layout-history-head">
        <strong>History</strong>
        <span className="muted">Revert one change; the ones after it stay</span>
        <button type="button" className="icon-btn" aria-label="Close history" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {shown.length ? (
        <ol className="layout-history-list">
          {shown.map((s) => (
            <li key={s.n}>
              <span className="layout-history-time">{time(s.at)}</span>
              <span className="layout-history-what">{s.revertOf ? `Reverted: ${s.revertOf}` : describeStep(s.diff)}</span>
              <button type="button" className="btn btn-small" onClick={() => onRevert(s.n)} title="Take this change back out of the design, keeping the changes after it">
                Revert
              </button>
            </li>
          ))}
        </ol>
      ) : (
        <p className="muted">No changes yet.</p>
      )}
    </div>
  )
}

// A pin size from the build in mm, as um rounded to 0.1 nm.
function pinUm(mm) {
  return Math.round(mm * 1e7) / 1e4
}

/**
 * A route's CPW: its trace width and its gap to the ground on each side, in micrometers.
 *
 * A blank box is the design's default (10 um trace, 6 um gap). The first pin's own width and gap, read from the build,
 * can be taken in one click. Smooth connect puts a taper of the user's (`tapers`: the library's taper classes that say
 * QUDES_TAPER = True) of the typed length at each end whose pin is of another size. The app ships none, so until one is
 * defined and chosen, and a length typed, the button is off and a note says what to do.
 *
 * @param {object} props.conn the route connection
 * @param {object} props.pins the built pins at the route's ends ({ a, b }), with width and gap in mm
 * @param {object} [props.tapers] the taper classes by name
 * @param {{name: string, problem: string}[]} [props.taperProblems] why taper classes could not be read
 * @param {string[]} [props.tapered] the ends that already have a taper
 * @param {Function} props.onSet receives the params to change
 * @param {Function} props.onSmooth receives the taper length (um) and the taper's name
 * @param {Function} props.onUnsmooth removes the tapers
 */
function CpwFields({ conn, pins, tapers = {}, taperProblems = [], tapered = [], onSet, onSmooth, onUnsmooth }) {
  const pin = pins.a
  const [taperUm, setTaperUm] = useState('')
  const [taperName, setTaperName] = useState('')
  const taperNames = Object.keys(tapers).sort()
  const chosen = taperNames.includes(taperName) ? taperName : ''
  const taperLen = Number(taperUm)
  const lengthOk = taperUm.trim() !== '' && Number.isFinite(taperLen) && taperLen > 0
  const uneven = mismatchedEnds(conn, pins)
  const pinW = pin?.width > 0 ? pinUm(pin.width) : null
  const pinG = pin?.gap > 0 ? pinUm(pin.gap) : null
  const field = (key, label, fallback) => {
    const shown = conn.params?.[key] ?? ''
    return (
      <label className="lp-field">
        <span>{label} (µm)</span>
        <input
          key={`${conn.id}.${key}.${shown}`}
          className="sim-input"
          type="text"
          inputMode="decimal"
          aria-label={`${label} of ${conn.id}`}
          defaultValue={shown === '' ? '' : umOf(shown) ?? shown}
          placeholder={String(fallback)}
          onBlur={(e) => {
            const t = e.target.value.trim()
            if (t === '') return shown !== '' && onSet({ [key]: null })
            const v = umOf(t)
            if (v === null || v <= 0) {
              e.target.value = shown === '' ? '' : umOf(shown) ?? shown
              return undefined
            }
            if (v !== umOf(shown)) onSet({ [key]: v })
            return undefined
          }}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        />
      </label>
    )
  }
  const differs = pinW !== null && (umOf(conn.params?.trace_width) !== pinW || (pinG !== null && umOf(conn.params?.trace_gap) !== pinG))
  return (
    <div className="layout-cpw" role="group" aria-label={`CPW of ${conn.id}`}>
      <strong>CPW</strong>
      <div className="layout-cpw-row">
        {field('trace_width', 'Trace width', 10)}
        {field('trace_gap', 'Gap', 6)}
      </div>
      {pinW !== null && (
        <div className="layout-cpw-pin">
          <span className="muted">
            {conn.a.instance}.{conn.a.port}: {pinW} µm{pinG !== null ? ` / ${pinG} µm` : ''}
          </span>
          {differs && (
            <button
              type="button"
              className="btn btn-small"
              title="Make the route's trace width and gap those of the pin it starts from"
              onClick={() => onSet({ trace_width: pinW, ...(pinG !== null ? { trace_gap: pinG } : {}) })}
            >
              Match the pin
            </button>
          )}
        </div>
      )}
      {uneven.length > 0 && (
        <div className="layout-cpw-pin">
          <label className="layout-cpw-taper" title="The taper Smooth connect puts at each end: a component of yours that says QUDES_TAPER = True">
            Taper
            <select className="sim-input" aria-label={`Taper of ${conn.id}`} value={chosen} disabled={!taperNames.length} onChange={(e) => setTaperName(e.target.value)}>
              <option value="">{taperNames.length ? 'Choose a taper' : 'None defined'}</option>
              {taperNames.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label className="layout-cpw-taper">
            over
            <input className="sim-input" type="text" inputMode="decimal" aria-label={`Taper length of ${conn.id}`} placeholder="length" value={taperUm} onChange={(e) => setTaperUm(e.target.value)} />
            µm
          </label>
          <button
            type="button"
            className="btn btn-small"
            disabled={!chosen || !lengthOk}
            title={!chosen ? 'Choose a taper first' : !lengthOk ? 'Type the taper length first' : "Join the route to the pins of another size smoothly: a taper at each such end, from the pin's trace width and gap to the route's"}
            onClick={() => chosen && lengthOk && onSmooth(taperLen, chosen)}
          >
            Smooth connect
          </button>
        </div>
      )}
      {uneven.length > 0 && !taperNames.length && (
        <p className="muted" role="note" aria-label={`Taper note of ${conn.id}`}>
          Define a taper first: in the Component builder, draw it with parameters for the trace width and gap at each end and its length and a pin at each end, then tick
          Route taper in its Pins tab (or write a class that says QUDES_TAPER = True, see custom_components/README.md).
          {taperProblems.map((q) => ` ${q.problem}.`).join('')}
        </p>
      )}
      {tapered.length > 0 && (
        <div className="layout-cpw-pin">
          <span className="muted">Tapered: {tapered.join(', ')}</span>
          <button
            type="button"
            className="btn btn-small"
            title="Undo Smooth connect: remove the taper at each end and join the route to the pins directly again"
            onClick={onUnsmooth}
          >
            Remove tapers
          </button>
        </div>
      )}
    </div>
  )
}
