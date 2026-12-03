import { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileDown,
  Hammer,
  Info,
  Loader2,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Server,
  Sparkles,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react'
import { api } from '../api/client.js'
import { visibleInterval } from '../utils/visibleInterval.js'
import { apiErrorText } from '../api/errors.js'
import usePlatformCaps from '../hooks/usePlatformCaps.js'
import { download } from '../utils/download.js'
import CrossSectionPreview from './CrossSectionPreview.jsx'
import { PALACE_TABS, SIM_TABS, SUBSTRATE_PROPS, XSEC_KEYS, XSEC_TABS } from '../sim/simSchema.js'
import { useSimJob } from '../sim/useSimJob.js'
import SimBuild from './SimBuild.jsx'
import {
  FLUSH_SETTINGS_EVENT,
  SETTINGS_VERSION,
  defaultRow,
  defaultSettings,
  designContext,
  isVisible,
  loadSettings,
  buildSim,
  crossSectionLine,
  crossSectionValues,
  mergeSettings,
  migrateSettings,
  newSetup,
  palaceSim,
  normalizeSettings,
  setupErrors,
  setupFields,
  setupSections,
  setupsOf,
  portFromPin,
  portsOnlyChange,
  runOnOf,
  saveSettings,
  settingsKey,
  simulatorOf,
  validateAll,
} from '../sim/simSettings.js'
import designState, { persistDesignState } from '../state/designState.js'
import { onStored } from '../workspace/workspace.js'
import SaveSimulationButton from './SaveSimulation.jsx'
import { gridLabel, gridSteps } from '../utils/gdsGrid.js'
import './SimSettings.css'

// The 3D model view (three.js) loads when it is first opened.
const SimModel3D = lazy(() => import('./SimModel3D.jsx'))

// The setups of an Ansys simulation: pick the one the setup sections below show, add one (a copy of the one shown),
// delete the one shown. Every setup is built (and solved); in HFSS driven each has its own sweeps - none, one or several.
function SetupsBar({ setups, index, errors, onPick, onAdd, onDelete, driven }) {
  const problems = (i) => Object.keys(setupErrors(errors, i)).filter((k) => !k.startsWith('more_setups.')).length
  return (
    <fieldset className="sim-section wide sim-setups" data-tour="section-setups">
      <legend>Setups ({setups.length})</legend>
      <div className="sim-setups-row" role="tablist" aria-label="Setups">
        {setups.map((s, i) => {
          const n = i === 0 ? 0 : problems(i)
          const name = s.setup_name || `Setup ${i + 1}`
          const sweeps = (s.sweeps || []).length
          return (
            <button key={i} type="button" role="tab" aria-selected={i === index}
              className={'sim-setup-chip' + (i === index ? ' active' : '')} onClick={() => onPick(i)}
              title={driven ? `${name}: ${s.ports_only ? 'ports only, no sweeps' : `${sweeps} sweep(s)`}` : s.setup_name}>
              {name}
              {driven && (
                <span className="muted">
                  {' '}· {s.ports_only ? 'ports only' : `${sweeps} sweep${sweeps === 1 ? '' : 's'}`}
                </span>
              )}
              {n > 0 && <span className="sim-tab-errors" aria-label={problemCount(n)}>{n}</span>}
            </button>
          )
        })}
        <button type="button" className="btn btn-small" onClick={onAdd} title="Add a setup: a copy of the one shown, under a new name">
          <Plus size={13} /> Add setup
        </button>
        {setups.length > 1 && (
          <button type="button" className="btn btn-small" onClick={onDelete} title="Delete the setup shown">
            <Trash2 size={13} /> Delete this setup
          </button>
        )}
      </div>
      <p className="sim-hint">
        Every setup is built and solved. The setup sections below are the one picked here
        {driven ? '; each setup has its own frequency sweeps - none, one or several.' : '.'}
      </p>
    </fieldset>
  )
}

// How long after the last edit the settings are saved (ms). Tests read the stored settings right after an edit, so
// they save at once.
const SAVE_DELAY_MS = import.meta.env?.MODE === 'test' ? 0 : 300
// Not a settings tab: the job status, log and results of the last build.
const BUILD_TAB = { key: 'build', label: 'Build & results' }
// The simulation tab: whichever simulation the dropdown picks.
const SIM_TAB = 'sim'
const DRIVEN_KEYS = ['drivenmodal', 'driventerminal']
// The tabs of a simulator: Palace shares only the Model & GDS tab with Ansys.
const PALACE_SIDE_TABS = [SIM_TABS.find((t) => t.shared), ...PALACE_TABS]

// Names joined as "A, B and C".
function joinWithAnd(names) {
  if (names.length > 1) return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  return names.join('')
}

// The Palace types that can be run, from the schema, such as "Electrostatic, Eigenmode, Driven and Mode analysis".
const PALACE_RUNNABLE_LABELS = joinWithAnd(PALACE_TABS.filter((t) => t.runnable).map((t) => t.label))
const tabsOf = (simulator) => (simulator === 'palace' ? PALACE_SIDE_TABS : SIM_TABS)

const problemCount = (n) => `${n} problem${n > 1 ? 's' : ''}`

// The data-tour name of a section, from its title: "Mesh & ports" becomes "mesh-ports".
function sectionSlug(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '')
}

// What a field shows: its computed value, the locked value while it is locked, else what is stored.
function fieldValue(field, values) {
  if (field.type === 'computed') return field.compute(values)
  if (field.locked?.(values)) return field.lockedValue(values)
  return values[field.key]
}

// The hover text of a Run on button.
function runOnTitle(simulator, runOn) {
  if (simulator === 'palace') {
    if (runOn === 'hpc') return 'Write the bundle here, solve it on the cluster (Slurm): Build & send to HPC'
    return 'Solve on this computer with the local Palace (through WSL on Windows): Run here'
  }
  if (runOn === 'hpc') return 'Build here, solve on the cluster (Slurm)'
  return 'Build and solve on this computer'
}

// The Palace note above the settings: how Palace runs on the Build tab, else what the Palace tab shown can do.
function palaceNote(onBuildTab, isPalaceTab, tab) {
  if (onBuildTab) {
    return 'Palace runs on this computer or on the HPC. Run here writes the bundle (GDS, manifest, runner) and solves it here with the local Palace (site.json palace_local, through WSL on Windows). Build & send to HPC writes the same bundle for a cluster job, which you submit on the HPC page. Either way the job meshes with Meshwell when no current mesh comes along, then solves with Palace.'
  }
  if (isPalaceTab && !tab.runnable) {
    return `${tab.about} Its settings can be prepared here, but Palace ${tab.label} cannot be run yet - only ${PALACE_RUNNABLE_LABELS} can.`
  }
  if (isPalaceTab) {
    return `${tab.about} Meshed with Meshwell and solved with Palace on this computer (Run here) or on the HPC; the Model & GDS tab (geometry, layer stack) is shared with Ansys.`
  }
  return 'Palace uses the geometry and layer stack set here. Junctions are not part of the Palace electrostatic model.'
}

// The icon on the Build & results tab for the last job's state.
function jobStatusIcon(job, running) {
  if (running) return <Loader2 size={13} className="spin" />
  if (job.status === 'succeeded') return <CheckCircle2 size={13} />
  if (job.status === 'failed') return <XCircle size={13} />
  return null
}

// The results folder of a local Palace run, with the run folder's own path separator.
function localResultsPath(dir) {
  const separator = dir.includes('\\') ? '\\' : '/'
  return `${dir}${separator}results`
}

// The line with whatever ends are typed so far (blank ends stay ''), so typing an end point is not undone.
function partialLine(model) {
  return [[model.xsec_x1 ?? '', model.xsec_y1 ?? ''], [model.xsec_x2 ?? '', model.xsec_y2 ?? '']]
}

// The input of one field, chosen by its type. `compact` is a table cell, labeled by its column.
function Control({ field, value, onChange, error, id, compact, locked }) {
  const cls = 'sim-input' + (error ? ' invalid' : '') + (locked ? ' locked' : '')
  // Table cells have no <label>; the column name labels them.
  const ariaLabel = compact ? field.label : undefined
  let input
  if (field.type === 'computed') {
    input = <span className="sim-computed">{String(value ?? '')}</span>
  } else if (field.type === 'readonly') {
    input = <span className="sim-readonly">{String(value ?? '')}</span>
  } else if (field.type === 'checkbox') {
    input = (
      <input id={id} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} aria-label={ariaLabel} />
    )
  } else if (field.type === 'select') {
    input = (
      <select id={id} className={cls} value={value} onChange={(e) => onChange(e.target.value)} aria-label={ariaLabel}>
        {field.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    )
  } else {
    input = (
      <input
        id={id}
        className={cls}
        type={field.type === 'number' ? 'number' : 'text'}
        step={field.type === 'number' ? (field.integer ? 1 : 'any') : undefined}
        value={value ?? ''}
        placeholder={field.placeholder}
        readOnly={locked}
        tabIndex={locked ? -1 : undefined}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-label={ariaLabel}
        title={error || undefined}
      />
    )
  }
  return (
    <span className="sim-control">
      {input}
      {field.unit && !compact && <span className="sim-unit">{field.unit}</span>}
    </span>
  )
}

// Edit / Reset button for a group of locked fields (substrate material).
function LockToggle({ field, values, onToggle }) {
  const locked = field.lockedWhen(values)
  // A custom material's properties are always editable.
  const always = values.substrate_material === 'custom'
  let control
  if (always) {
    control = <span className="sim-unit">editable (custom material)</span>
  } else if (locked) {
    control = (
      <button type="button" className="btn btn-small" onClick={() => onToggle(true)}>
        <Pencil size={13} /> Edit
      </button>
    )
  } else {
    control = (
      <button type="button" className="btn btn-small" onClick={() => onToggle(false)}>
        <RotateCcw size={13} /> Reset to material defaults
      </button>
    )
  }
  return (
    <div className="sim-field sim-lock-toggle" data-tour={`field-${field.key}`}>
      <span className="sim-lock-label">
        {field.label}
        {field.help && (
          <span className="sim-help" title={field.help}>
            <Info size={13} />
          </span>
        )}
      </span>
      <span className="sim-control">{control}</span>
    </div>
  )
}

// Option or placeholder text longer than this (characters) puts the control under its label (see FieldRow).
const LONG_VALUE_CHARS = 17

/**
 * One labeled settings field with its help icon, input, unit and error.
 *
 * @param {object} props
 * @param {object} props.field The schema field: key, label, type, help, unit, options.
 * @param {*} props.value The value shown.
 * @param {(value: *) => void} props.onChange Receives the new value.
 * @param {string} [props.error] The field's problem, if any.
 * @param {boolean} [props.locked] Shows the value read-only.
 */
export function FieldRow({ field, value, onChange, error, locked }) {
  const id = useId()
  // A select with a long option or an input with a long placeholder gets the full width of the section under its label,
  // so what it shows is not cut at the column edge.
  const wide = field.type === 'select'
    ? field.options.some((o) => String(o.label ?? '').length > LONG_VALUE_CHARS)
    : String(field.placeholder ?? '').length > LONG_VALUE_CHARS
  return (
    <div className={'sim-field' + (field.type === 'checkbox' ? ' sim-field-check' : '') + (wide ? ' sim-field-wide' : '')}
      data-tour={`field-${field.key}`}>
      <label htmlFor={id}>
        {field.label}
        {field.help && (
          <span className="sim-help" title={field.help}>
            <Info size={13} />
          </span>
        )}
      </label>
      <Control field={field} value={value} onChange={onChange} error={error} id={id} locked={locked} />
      {error && <span className="sim-error">{error}</span>}
    </div>
  )
}

// A table field: one row per item, with add and remove buttons unless its rows come from the design.
function TableField({ field, rows, onChange, errors, ctx }) {
  const fixed = !!field.rowsFrom
  // A column marked hideWhenEmpty shows only when a row has a value in it, such as the layer table's Chip column,
  // which only a chip stack fills.
  const columns = field.columns.filter((c) => !c.hideWhenEmpty || rows.some((r) => r[c.key] != null && r[c.key] !== ''))
  const [pinPick, setPinPick] = useState('')

  function setCell(rowKey, colKey, v) {
    // A column's onSet may change other columns with it, as the layer stack's Model as changes its Thickness.
    const col = field.columns.find((c) => c.key === colKey)
    onChange(rows.map((r) => (r.key === rowKey ? { ...r, [colKey]: v, ...(col?.onSet?.(r, v) ?? {}) } : r)))
  }

  function addRow(seed = {}) {
    onChange([...rows, defaultRow(field, seed, rows.length, ctx)])
  }

  function addFromPin(key) {
    const pin = ctx.pins.find((p) => p.key === key)
    if (pin) addRow(portFromPin(pin, rows.length))
    setPinPick('')
  }

  return (
    <div className="sim-table-wrap" data-tour={`table-${field.key}`}>
      {rows.length === 0 ? (
        <p className="sim-empty">{field.empty || 'No rows.'}</p>
      ) : (
        <div className="sim-table-scroll">
          <table className="sim-table">
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.key} title={c.help}>
                    {c.label}
                    {c.unit && <span className="sim-unit"> ({c.unit})</span>}
                  </th>
                ))}
                {!fixed && <th aria-label="Actions" />}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  {columns.map((c) => {
                    const err = errors[`${field.key}.${row.key}.${c.key}`]
                    return (
                      <td key={c.key}>
                        {isVisible(c, row) ? (
                          <Control
                            field={c}
                            value={row[c.key]}
                            onChange={(v) => setCell(row.key, c.key, v)}
                            error={err}
                            compact
                          />
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    )
                  })}
                  {!fixed && (
                    <td>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => onChange(rows.filter((r) => r.key !== row.key))}
                        aria-label={`Remove ${row.name || 'row'}`}
                        title="Remove"
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!fixed && (
        <div className="sim-table-actions">
          <button type="button" className="btn btn-small" onClick={() => addRow()}>
            <Plus size={14} /> {field.addLabel || 'Add row'}
          </button>
          {field.addFromPins && ctx.pins.length > 0 && (
            <select
              className="sim-input"
              value={pinPick}
              onChange={(e) => addFromPin(e.target.value)}
              aria-label="Add port at a component pin"
            >
              <option value="">Add port at pin…</option>
              {ctx.pins.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.component} · {p.pin}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {field.summary && rows.length > 0 && <p className="sim-hint sim-table-summary">{field.summary(rows)}</p>}
      {errors[field.key] && <p className="sim-error">{errors[field.key]}</p>}
      {field.help && <p className="sim-hint">{field.help}</p>}
    </div>
  )
}

// A coordinate drawn in the viewer is a float with many digits (0.399999981074370): shown to 6 decimals, the stored value is
// not changed. What was typed is a string and is shown as typed.
function shownCoordinate(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v ?? ''
  return Number(v.toFixed(6))
}

// The line a Q2D or Palace mode analysis cuts the design along, edited as two points in mm. It is drawn in the
// viewer or typed. `line` is [[x1, y1], [x2, y2]] or null.
function CrossSectionEditor({ line, complete, onChange, onDraw, drawing }) {
  const cells = line ?? [['', ''], ['', '']]
  function set(end, axis, v) {
    const next = [[...cells[0]], [...cells[1]]]
    next[end][axis] = v
    onChange(next)
  }
  const length = complete ? Math.hypot(line[1][0] - line[0][0], line[1][1] - line[0][1]) : 0
  let drawLabel = 'Draw in the viewer'
  if (drawing) drawLabel = 'Cancel drawing'
  else if (line) drawLabel = 'Redraw in the viewer'
  return (
    <div className="xsection-editor" data-testid="xsection-editor">
      <p className="sim-hint">
        The 2D cross-section is cut along this line through the design: the layer stack and the metal it crosses are
        taken from the Model &amp; GDS tab. Draw it across the conductors, e.g. across the gap and trace of a CPW. A chip
        of a stack (sent from the Design tab) is cut with every chip of the stack - each at its height, the flipped ones
        face down - as drawn below.
      </p>
      {[0, 1].map((end) => (
        <div className="xsection-point" key={end}>
          <b>{end ? 'B' : 'A'}</b>
          {['x', 'y'].map((name, axis) => (
            <label key={name}>
              {name} (mm)
              <input
                type="number"
                step="any"
                aria-label={`Cross-section ${end ? 'B' : 'A'} ${name}`}
                value={shownCoordinate(cells[end][axis])}
                onChange={(e) => set(end, axis, e.target.value)}
              />
            </label>
          ))}
        </div>
      ))}
      <div className="xsection-actions">
        <button type="button" className={'btn' + (drawing ? ' active' : '')} onClick={onDraw}>
          <Pencil size={14} /> {drawLabel}
        </button>
        <button type="button" className="btn" disabled={!line} onClick={() => onChange([line[1], line[0]])}>
          Reverse
        </button>
        <button type="button" className="btn" disabled={!line} onClick={() => onChange(null)}>
          Clear
        </button>
      </div>
      <p className="sim-hint" data-testid="xsection-summary">
        {complete
          ? `Length ${(length * 1000).toLocaleString(undefined, { maximumFractionDigits: 2 })} µm, read from A to B.`
          : 'No line yet: draw one in the viewer or type its two end points.'}
      </p>
    </div>
  )
}

/**
 * The tabbed simulation settings under the viewer.
 *
 * Settings are stored per script, so remount the panel per script by keying it on the script path.
 *
 * @param {object} props
 * @param {object} props.design The design the settings are for.
 * @param {string} props.scriptPath The design script; the settings are stored under it.
 * @param {{title: string, node: React.ReactNode}|Array} [props.modelExtra] Wide sections appended to the Model & GDS
 *   tab, such as the Simulate page's fine-mesh rules, which work with the viewer.
 * @param {Object<string, {title: string, node: React.ReactNode}>} [props.tabExtras=null] The same for other tabs, such
 *   as the driven-modal ports.
 * @param {{key: string, n: number}} [props.showTab=null] Switches to that tab; a new `n` switches again, as when the
 *   viewer's Port tool is picked.
 * @param {Object<string, Function>} [props.customSections=null] Renders a schema section marked `custom`, as
 *   ({rows, setRows, errors, settings}) => node. Its first field is the table the node edits, as for the Design page's
 *   junctions next to their Lj, Cj and Rj. `settings` holds every tab's current values.
 * @param {() => void} [props.onDrawCrossSection=null] Toggles the viewer's line-drawing mode for the cross-section line
 *   of Q2D and Palace mode analysis.
 * @param {boolean} [props.drawingCrossSection=false] Whether that mode is on.
 * @param {{n: number, line: number[][]}} [props.crossSectionSet=null] A line the viewer finished, [[x, y], [x, y]] in
 *   mm, with a new `n` each time; it is stored.
 * @param {(line: number[][]|null) => void} [props.onCrossSection=null] Reports the stored line to the viewer.
 * @param {(key: string) => void} [props.onBuildSim=null] Reports the simulation that will be built.
 * @param {number} [props.open3dRequest=0] A new value opens the 3D model of the current settings.
 * @param {number} [props.exportRequest=0] A new value exports the GDS, as File > Export GDS asks.
 * @param {() => void} [props.onExportStarted=null] Called when that export starts.
 */
export default function SimSettings({
  design, scriptPath, modelExtra, tabExtras = null, showTab = null, customSections = null,
  onDrawCrossSection = null, drawingCrossSection = false, crossSectionSet = null, onCrossSection = null,
  onBuildSim = null, open3dRequest = 0, exportRequest = 0, onExportStarted = null,
}) {
  const ctx = useMemo(() => designContext(design, scriptPath), [design, scriptPath])
  const [settings, setSettings] = useState(() => loadSettings(scriptPath, ctx))
  const [active, setActive] = useState(designState.simTab)
  // The setup each tab's setup sections show, by tab key.
  const [setupPick, setSetupPick] = useState({})
  // The settings the 3D model window was opened with, or null while it is closed.
  const [model3d, setModel3d] = useState(null)
  // The last 3D model request from the viewer's button seen; a new one opens the window on the current settings.
  const seen3d = useRef(open3dRequest)
  const [collapsed, setCollapsed] = useState(designState.simCollapsed)
  const [notice, setNotice] = useState(null)
  const [gdsResult, setGdsResult] = useState(null)
  const [gdsBusy, setGdsBusy] = useState(false)
  const sim = useSimJob()
  const fileRef = useRef(null)
  const navigate = useNavigate()

  // Reloads and boolean edits change the design. Re-seed the layer and junction tables, keeping whatever was typed for
  // rows that still exist.
  const firstCtx = useRef(true)
  useEffect(() => {
    if (firstCtx.current) {
      firstCtx.current = false
      return
    }
    setSettings((cur) => mergeSettings(defaultSettings(ctx), cur))
  }, [ctx])

  // The settings are saved a moment after the last edit, because each save serializes every setting and wakes every
  // connected tab. They are saved at once when the page is hidden, left or switched to another design.
  const pendingSave = useRef(null)
  const flushSave = useCallback(() => {
    const p = pendingSave.current
    if (!p) return
    clearTimeout(p.timer)
    pendingSave.current = null
    saveSettings(p.path, p.settings)
  }, [])
  useEffect(() => {
    if (pendingSave.current && pendingSave.current.path !== scriptPath) flushSave()
    clearTimeout(pendingSave.current?.timer)
    if (!SAVE_DELAY_MS) {
      pendingSave.current = null
      saveSettings(scriptPath, settings)
      return
    }
    pendingSave.current = { path: scriptPath, settings, timer: setTimeout(flushSave, SAVE_DELAY_MS) }
  }, [scriptPath, settings, flushSave])
  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === 'hidden') flushSave()
    }
    window.addEventListener('pagehide', flushSave)
    window.addEventListener(FLUSH_SETTINGS_EVENT, flushSave)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      window.removeEventListener('pagehide', flushSave)
      window.removeEventListener(FLUSH_SETTINGS_EVENT, flushSave)
      document.removeEventListener('visibilitychange', hidden)
      flushSave()
    }
  }, [flushSave])
  // A connected tab or the assistant changed these settings: show its version.
  useEffect(
    () =>
      onStored(settingsKey(scriptPath), () => {
        const next = loadSettings(scriptPath, ctx)
        setSettings((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next))
      }),
    [scriptPath, ctx],
  )

  // Asked to show a simulation's settings, as the Port tool asks for the driven ports. The simulation tab shows the
  // simulation chosen in its dropdown, so a driven one stays as it is (modal or terminal) and anything else switches
  // to the one asked for.
  useEffect(() => {
    if (!showTab?.key) return
    const isSimulation = !SIM_TABS.find((t) => t.key === showTab.key)?.shared && showTab.key !== BUILD_TAB.key
    const alreadyDriven = DRIVEN_KEYS.includes(showTab.key) && DRIVEN_KEYS.includes(buildSim(settings))
    if (isSimulation && !alreadyDriven) {
      setSettings((s) => ({ ...s, model: { ...s.model, build_sim: showTab.key } }))
    }
    setActive(isSimulation ? SIM_TAB : showTab.key)
    setCollapsed(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showTab?.key, showTab?.n])

  useEffect(() => {
    designState.simTab = active
    designState.simCollapsed = collapsed
    persistDesignState()
  }, [active, collapsed])

  const errors = useMemo(() => validateAll(settings), [settings])

  const xsecLine = useMemo(() => crossSectionLine(settings.model), [settings.model])
  useEffect(() => {
    if (crossSectionSet?.n) setSettings((s) => ({ ...s, model: { ...s.model, ...crossSectionValues(crossSectionSet.line) } }))
  }, [crossSectionSet?.n])
  useEffect(() => {
    onCrossSection?.(xsecLine)
  }, [xsecLine && JSON.stringify(xsecLine)])
  // The design and the model tab are common. Each simulator has its own simulation tabs and its own choice among
  // them. Both run locally or on the HPC (for Palace: Run here, or Build & send to HPC).
  const simulator = simulatorOf(settings)
  const runOn = runOnOf(settings)
  // The simulation that will be built. The page needs it too: Driven Terminal's wave ports show no integration line.
  const chosenKey = simulator === 'palace' ? palaceSim(settings) : buildSim(settings)
  useEffect(() => {
    onBuildSim?.(chosenKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosenKey])
  const onBuildTab = active === BUILD_TAB.key
  const tabs = tabsOf(simulator)
  const sharedTabs = tabs.filter((t) => t.shared)
  const simTabs = tabs.filter((t) => !t.shared)

  const chosenTab = tabs.find((t) => t.key === chosenKey)
  const chosenLabel = chosenTab?.label ?? ''
  // The tabs are Model & GDS, then the simulation picked in the dropdown, then Build & results. The simulation tab is
  // 'sim', or any non-shared simulation key. Anything else falls back to Model & GDS.
  const onSimTab = !onBuildTab && (active === SIM_TAB || [...SIM_TABS, ...PALACE_TABS].some((t) => !t.shared && t.key === active))
  let tab
  if (onBuildTab) tab = BUILD_TAB
  else if (onSimTab) tab = chosenTab ?? simTabs[0]
  else tab = sharedTabs.find((t) => t.key === active) ?? sharedTabs[0]
  const isPalaceTab = PALACE_TABS.includes(tab)
  const values = settings[tab.key] || {}
  const tabErrors = errors[tab.key] || {}
  // Anything that would make the build fail: problems on the shared model tab or on the tab that is built, and no
  // cross-section line for a simulation that needs one.
  const blockers = useMemo(() => {
    const out = []
    for (const t of tabsOf(simulator)) {
      if (!t.shared && t.key !== chosenKey) continue
      const n = Object.keys(errors[t.key]).length
      if (n) out.push(`${t.label} has ${problemCount(n)}`)
    }
    // the process thicknesses are the user's (no built-in ones): name each one still blank
    const m = errors.model || {}
    if (m.substrate_thickness === 'Required') out.push('Set the substrate thickness (Model & GDS, Substrate)')
    for (const row of settings.model?.layers || []) {
      if (m[`layers.${row.key}.thickness`] === 'Required') out.push(`Set the thickness of layer ${row.layer} (${row.name || `metal_L${row.layer}`}), a 3D solid (Model & GDS, Layer stack)`)
    }
    if (XSEC_TABS.includes(chosenKey) && !xsecLine) out.push('Draw the cross-section line first')
    return out
  }, [errors, chosenKey, simulator, xsecLine, settings.model?.layers])
  const palaceRunnable = !!PALACE_TABS.find((t) => t.key === chosenKey)?.runnable
  const chosenErrors = Object.keys(errors[chosenKey] || {}).length
  // A build button's hover text: what stops it, else what it does.
  const blockedOr = (text) => (blockers.length ? blockers.join('; ') : text)
  // No AEDT on this OS (macOS): the AEDT builds cannot run here (backend/services/platform_caps.py).
  const platform = usePlatformCaps()
  const aedtOff = !platform.aedt_supported
  const aedtBlockedOr = (text) => (aedtOff ? platform.aedt_note : blockedOr(text))
  const palaceBlockedOr = (text) => (!palaceRunnable ? `Palace ${chosenLabel} cannot be run yet` : blockedOr(text))

  // Exactly one simulation is built per Build. Building another later adds it to the same AEDT project.
  function chooseSim(key) {
    setModel(PALACE_TABS.some((t) => t.key === key) ? 'palace_sim' : 'build_sim', key)
  }
  const gdsBlocked = Object.keys(errors.model).length > 0
  useEffect(() => {
    if (open3dRequest === seen3d.current) return
    seen3d.current = open3dRequest
    if (gdsBlocked) setNotice({ kind: 'error', text: 'Fix the Model & GDS problems first to see the 3D model.' })
    else setModel3d(normalizeSettings(settings))
  }, [open3dRequest]) // eslint-disable-line react-hooks/exhaustive-deps

  function setModel(key, v) {
    setSettings((s) => ({ ...s, model: { ...s.model, [key]: v } }))
  }

  // Ansys on the HPC: build the project here, since creating it needs the local AEDT, then continue on the HPC page
  // with the project and the built design's setup filled in.
  const hpcPending = useRef(false)
  function hpcTarget() {
    const v = settings[chosenKey] || {}
    return v.design_name && v.setup_name ? `${v.design_name}:Nominal:${v.setup_name}` : ''
  }
  function openHpc(aedt, palaceDir) {
    const q = new URLSearchParams()
    if (aedt) q.set('aedt', aedt)
    if (palaceDir) q.set('palace', palaceDir)
    const target = hpcTarget()
    if (target) q.set('target', target)
    navigate(`/hpc?${q}`)
  }
  // Palace: write the upload bundle (GDS, manifest, runner); `send` then opens the HPC page with it ready to submit.
  const [palaceBusy, setPalaceBusy] = useState(false)
  async function palaceBundle(send) {
    setPalaceBusy(true)
    setNotice(null)
    try {
      const b = await api.palace.bundle(normalizeSettings(settings))
      if (send) {
        openHpc(null, b.dir)
        return
      }
      setNotice({
        kind: 'ok',
        text: `Palace bundle written to ${b.dir} (${b.signals.length} signal net${b.signals.length === 1 ? '' : 's'}: ${b.signals.join(', ')}).`,
      })
    } catch (err) {
      setNotice({ kind: 'error', text: apiErrorText(err) })
    } finally {
      setPalaceBusy(false)
    }
  }
  // Palace on this computer: the same bundle, run here by its own runner (meshing, Palace, results.json).
  const [localRun, setLocalRun] = useState(null)
  const [localChecking, setLocalChecking] = useState(false)
  const localRunning = localRun?.state === 'running'
  // The job outlives this page: coming back, pick up a run that is still going so its progress line returns.
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => api.palace.localStatus())
      .then((st) => {
        if (live && st?.state === 'running') setLocalRun(st)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  useEffect(() => {
    if (!localRunning) return undefined
    const id = visibleInterval(async () => {
      try {
        const st = await api.palace.localStatus()
        setLocalRun(st)
        if (st.state === 'done') setNotice({ kind: 'ok', text: `Palace finished on this computer: results in ${localResultsPath(st.dir)}.` })
        if (st.state === 'error') setNotice({ kind: 'error', text: `Palace on this computer: ${st.error}` })
      } catch (err) {
        setNotice({ kind: 'error', text: apiErrorText(err) })
        setLocalRun(null)
      }
    }, 2000)
    return id
  }, [localRunning])
  async function palaceLocal() {
    setNotice(null)
    try {
      if (localRunning) {
        setLocalRun(await api.palace.localCancel())
        return
      }
      // Ask first whether there is a Palace here at all, so a missing Palace or WSL is reported now, not after the
      // meshing.
      setLocalChecking(true)
      let found
      try {
        found = await api.palace.localAvailable()
      } finally {
        setLocalChecking(false)
      }
      if (!found?.ok) {
        setNotice({
          kind: 'error',
          text: `Palace cannot run on this computer: ${String(found?.detail || 'no answer from the local Palace').replace(/\.$/, '')}. Set "palace_local" in site.json, or use Build & send to HPC.`,
        })
        return
      }
      setLocalRun(await api.palace.localStart(normalizeSettings(settings)))
    } catch (err) {
      setNotice({ kind: 'error', text: apiErrorText(err) })
    }
  }
  async function buildForHpc() {
    hpcPending.current = true
    if (!(await startBuild(false))) hpcPending.current = false
  }
  const jobStatus = sim.job?.status
  useEffect(() => {
    const job = sim.job
    if (!hpcPending.current || !job || job.status === 'running') return
    hpcPending.current = false
    const ok = job.status === 'succeeded' && job.result?.designs?.[chosenKey]?.ok
    if (ok && job.paths?.aedt) openHpc(job.paths.aedt)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobStatus])

  // Asked from Design (File > Export GDS): once, on arrival.
  useEffect(() => {
    if (!exportRequest) return
    onExportStarted?.()
    exportGds()
  }, [exportRequest]) // eslint-disable-line react-hooks/exhaustive-deps

  async function exportGds() {
    setGdsBusy(true)
    sim.setError(null)
    try {
      // Ask where to save the GDS first, starting at the folder and name the settings give. Canceling the dialog
      // cancels the export.
      const current = normalizeSettings(settings)
      const picked = await api.sim.pickAedtSave(current, 'gds')
      if (!picked?.path) return
      // An existing file is compared with what would be written, and nothing is asked when it is the same.
      const check = await api.sim.saveCheck(current, 'gds', picked.path)
      if (check?.exists && check.changed && !window.confirm(`${picked.path.split(/[\\/]/).pop()} already exists and would change. Replace it?`)) return
      setGdsResult(await api.sim.exportGds({ ...current, model: { ...current.model, gds_file: picked.path } }))
    } catch (err) {
      setGdsResult(null)
      sim.setError(apiErrorText(err))
    } finally {
      setGdsBusy(false)
    }
    selectTab(BUILD_TAB.key)
  }

  // A build saves the AEDT project where the settings say, without asking: the project folder (blank means the
  // simulations folder beside the design script) and the project name.
  async function startBuild(run) {
    const current = normalizeSettings(settings)
    let picked
    try {
      picked = await api.sim.aedtPath(current)
    } catch (err) {
      sim.setError(apiErrorText(err))
      selectTab(BUILD_TAB.key)
      return false
    }
    if (!picked?.path) return false
    const chosen = { ...current, model: { ...current.model, project_name: picked.name, project_dir: picked.directory } }
    // A project that already exists is compared with what this build would make, and nothing is asked when it would
    // be the same. When it differs, the user is asked to replace it, which deletes the old project and any results
    // folder it has.
    try {
      const check = await api.sim.saveCheck(current, 'aedt', picked.path)
      if (check?.exists && check.changed) {
        const results = check.results ? `\n\nIts results folder, ${check.results.split(/[\\/]/).pop()}, will be deleted too.` : ''
        if (!window.confirm(`${picked.name}.aedt already exists and this build would change it. Replace it?${results}`)) return false
        await api.sim.deleteProject(chosen)
      }
    } catch (err) {
      sim.setError(apiErrorText(err))
      selectTab(BUILD_TAB.key)
      return false
    }
    setGdsResult(null)
    setSettings((s) => ({ ...s, model: { ...s.model, project_name: picked.name, project_dir: picked.directory } }))
    await sim.start(chosen, run)
    selectTab(BUILD_TAB.key)
    return true
  }

  // Delete <name>.aedt, <name>.aedtresults and the exported <name>_results (the GDS stays).
  async function deleteProject() {
    const s = normalizeSettings(settings)
    try {
      const { paths } = await api.sim.deleteProject(s, true)
      if (!paths.length) {
        setNotice({ kind: 'ok', text: 'No AEDT project files to delete.' })
        return
      }
      if (!window.confirm(`Permanently delete these AEDT files?\n\n${paths.join('\n')}`)) return
      const res = await api.sim.deleteProject(s)
      setNotice({ kind: 'ok', text: `Deleted ${res.paths.map((p) => p.split(/[\\/]/).pop()).join(', ')}.` })
    } catch (err) {
      setNotice({ kind: 'error', text: apiErrorText(err) })
    }
  }

  function setValue(key, v) {
    setSettings((s) => {
      const next = { ...s[tab.key], [key]: v }
      // A different substrate material starts from its own property values.
      if (key === 'substrate_material') next.substrate_props_edited = false
      return { ...s, [tab.key]: next }
    })
  }

  // Setups: the setup sections show and edit the setup picked in the Setups bar.
  const hasSetups = setupSections(tab).length > 0
  const allSetups = hasSetups ? setupsOf(tab, values) : [values]
  const setupIdx = Math.min(setupPick[tab.key] ?? 0, allSetups.length - 1)
  const setupValues = allSetups[setupIdx]
  const shownSetupErrors = setupErrors(tabErrors, setupIdx)
  function pickSetup(i) {
    setSetupPick((p) => ({ ...p, [tab.key]: i }))
  }
  function setSetupValue(key, v) {
    setSettings((s) => {
      // "Solve ports only" also names the setup PortsOnly, and back.
      const patch = key === 'ports_only' ? portsOnlyChange(tab, s[tab.key], setupIdx, v) : { [key]: v }
      if (setupIdx === 0) return { ...s, [tab.key]: { ...s[tab.key], ...patch } }
      const more = [...(s[tab.key].more_setups || [])]
      more[setupIdx - 1] = { ...more[setupIdx - 1], ...patch }
      return { ...s, [tab.key]: { ...s[tab.key], more_setups: more } }
    })
  }
  function addSetup() {
    setSettings((s) => {
      const cur = s[tab.key]
      const more = [...(cur.more_setups || []), newSetup(tab, cur, setupsOf(tab, cur)[setupIdx])]
      return { ...s, [tab.key]: { ...cur, more_setups: more } }
    })
    pickSetup(allSetups.length)
  }
  function deleteSetup() {
    if (allSetups.length < 2) return
    if (!window.confirm(`Delete setup ${setupValues.setup_name || setupIdx + 1}${setupValues.sweeps?.length ? ' and its sweeps' : ''}?`)) return
    setSettings((s) => {
      const cur = s[tab.key]
      const more = [...(cur.more_setups || [])]
      if (setupIdx === 0) {
        // The next setup becomes the first, which lives in the tab's own values.
        const [next, ...rest] = more
        const own = Object.fromEntries(setupFields(tab).map((f) => [f.key, next[f.key]]))
        return { ...s, [tab.key]: { ...cur, ...own, more_setups: rest } }
      }
      more.splice(setupIdx - 1, 1)
      return { ...s, [tab.key]: { ...cur, more_setups: more } }
    })
    pickSetup(Math.max(0, setupIdx - 1))
  }

  // Edit: copy the material's values into editable fields. Reset: lock again.
  function toggleSubstrateEdit(edit) {
    setSettings((s) => {
      const m = { ...s.model, substrate_props_edited: edit }
      if (edit) for (const f of SUBSTRATE_PROPS) m[f.key] = f.lockedValue(s.model)
      return { ...s, model: m }
    })
  }

  function selectTab(key) {
    setActive(key)
    setCollapsed(false)
  }

  function resetTab() {
    if (onBuildTab) return
    if (!window.confirm(`Reset all ${tab.label} settings to their defaults?`)) return
    setSettings((s) => ({ ...s, [tab.key]: defaultSettings(ctx)[tab.key] }))
  }

  function exportJson() {
    const name = (settings.model.project_name || 'simulation').replace(/[^\w.-]+/g, '_')
    const payload = { version: SETTINGS_VERSION, script_path: scriptPath, settings: normalizeSettings(settings) }
    download(`${name}_sim_settings.json`, JSON.stringify(payload, null, 2), 'application/json')
  }

  async function importJson(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const parsed = JSON.parse(await file.text())
      setSettings(mergeSettings(defaultSettings(ctx), migrateSettings(parsed.settings ?? parsed, parsed.version)))
      setNotice({ kind: 'ok', text: `Imported settings from ${file.name}.` })
    } catch (err) {
      setNotice({ kind: 'error', text: `Could not read ${file.name}: ${err.message}` })
    }
  }

  // The body of a settings section, after the cross-section editor that an 'xsection' section starts with: the
  // cross-section preview, a page's custom node, or the section's fields.
  function renderSectionBody(section, sectionValues, setSectionValue, sectionErrors) {
    if (section.component === 'xsection') {
      if (xsecLine && !drawingCrossSection) return <CrossSectionPreview settings={settings} complete={!!xsecLine} />
      return null
    }
    if (section.custom && customSections?.[section.custom]) {
      return customSections[section.custom]({
        rows: sectionValues[section.fields[0].key] || [],
        setRows: (rows) => setSectionValue(section.fields[0].key, rows),
        errors: sectionErrors,
        settings,
      })
    }
    return section.fields
      .filter((f) => isVisible(f, sectionValues))
      .map((f) => {
        if (f.type === 'table') {
          return (
            <TableField
              key={f.key}
              field={f}
              rows={sectionValues[f.key] || []}
              onChange={(rows) => setSectionValue(f.key, rows)}
              errors={sectionErrors}
              ctx={ctx}
            />
          )
        }
        if (f.type === 'lockToggle') {
          return <LockToggle key={f.key} field={f} values={sectionValues} onToggle={toggleSubstrateEdit} />
        }
        return (
          <FieldRow
            key={f.key}
            field={f}
            value={fieldValue(f, sectionValues)}
            locked={!!f.locked?.(sectionValues)}
            onChange={(v) => setSectionValue(f.key, v)}
            error={sectionErrors[f.key]}
          />
        )
      })
  }

  // The line the cross-section editor shows: the stored line, or whatever ends are typed so far.
  let editorLine = xsecLine
  if (editorLine === null || editorLine === undefined) {
    editorLine = XSEC_KEYS.some((k) => settings.model[k] !== '') ? partialLine(settings.model) : null
  }

  let localRunIcon = <Play size={14} />
  if (localChecking) localRunIcon = <Loader2 size={14} className="spin" />
  else if (localRunning) localRunIcon = <XCircle size={14} />

  // The wide sections the page adds to the tab shown.
  const modelExtras = tab.key === 'model' ? [].concat(modelExtra ?? []) : []
  const extras = [...modelExtras, tabExtras?.[tab.key]].filter(Boolean)

  return (
    <section className={'sim-settings' + (collapsed ? ' collapsed' : '')} data-tour="sim-panel">
      {model3d && (
        <Suspense fallback={null}>
          <SimModel3D settings={model3d} onClose={() => setModel3d(null)} />
        </Suspense>
      )}
      <div className="sim-tabbar">
        <div className="sim-tabs" role="tablist" aria-label="Simulation settings">
          {sharedTabs.map((t) => {
            const count = Object.keys(errors[t.key] || {}).length
            return (
              <span key={t.key} className="sim-tab-wrap">
                <button
                  type="button"
                  role="tab"
                  aria-selected={t.key === tab.key && !collapsed}
                  className={'sim-tab' + (t.key === tab.key ? ' active' : '')}
                  data-tour={`sim-tab-${t.key}`}
                  onClick={() => (t.key === tab.key && !collapsed ? setCollapsed(true) : selectTab(t.key))}
                  title={t.label}
                >
                  {t.label}
                  {count > 0 && (
                    <span className="sim-tab-errors" aria-label={problemCount(count)}>
                      {count}
                    </span>
                  )}
                </button>
              </span>
            )
          })}
          {/* The simulation: the one picked here is the one built, and its settings are this tab. */}
          <span className={'sim-tab-wrap sim-pick chosen' + (onSimTab ? ' active' : '')} data-tour={`sim-tab-${chosenKey}`}>
            <button
              type="button"
              role="tab"
              aria-selected={onSimTab && !collapsed}
              aria-label={`${chosenLabel} settings`}
              className={'sim-tab' + (onSimTab ? ' active' : '')}
              onClick={() => (onSimTab && !collapsed ? setCollapsed(true) : selectTab(SIM_TAB))}
              title={chosenTab?.about ?? `${chosenLabel} (will be built)`}
            >
              Simulation
              {chosenErrors > 0 && (
                <span className="sim-tab-errors" aria-label={problemCount(chosenErrors)}>
                  {chosenErrors}
                </span>
              )}
            </button>
            <select
              className="sim-pick-select"
              aria-label="Simulation to build"
              value={chosenKey}
              onChange={(e) => {
                chooseSim(e.target.value)
                selectTab(SIM_TAB)
              }}
            >
              {simTabs.map((t) => {
                const n = Object.keys(errors[t.key] || {}).length
                return (
                  <option key={t.key} value={t.key} title={t.about}>
                    {t.label}{n ? ` (${problemCount(n)})` : ''}
                  </option>
                )
              })}
            </select>
          </span>
          <button
            type="button"
            role="tab"
            aria-selected={onBuildTab && !collapsed}
            className={'sim-tab' + (onBuildTab ? ' active' : '')}
            data-tour="sim-tab-build"
            onClick={() => (onBuildTab && !collapsed ? setCollapsed(true) : selectTab(BUILD_TAB.key))}
          >
            {BUILD_TAB.label}
            {sim.job && (
              <span className={`sim-tab-status ${sim.job.status}`}>{jobStatusIcon(sim.job, sim.running)}</span>
            )}
          </button>
        </div>
        <div className="sim-tabbar-actions">
          <span className="sim-engine" role="group" aria-label="Simulator">
            {[
              { key: 'ansys', label: 'Ansys' },
              { key: 'palace', label: 'Palace' },
            ].map((o) => (
              <button
                key={o.key}
                type="button"
                className={simulator === o.key ? 'active' : ''}
                aria-pressed={simulator === o.key}
                onClick={() => setModel('simulator', o.key)}
                title={o.key === 'palace' ? 'AWS Palace (meshed with Meshwell, runs on this computer or on the HPC)' : 'Ansys Electronics Desktop'}
              >
                {o.label}
              </button>
            ))}
          </span>
          <span className="sim-engine" role="group" aria-label="Run on">
            {[
              { key: 'local', label: 'Local' },
              { key: 'hpc', label: 'HPC' },
            ].map((o) => (
              <button
                key={o.key}
                type="button"
                className={runOn === o.key ? 'active' : ''}
                aria-pressed={runOn === o.key}
                onClick={() => setModel('run_on', o.key)}
                title={runOnTitle(simulator, o.key)}
              >
                {o.label}
              </button>
            ))}
          </span>
          <span className="sim-buildbar">
            <span
              className="muted"
              data-testid="sim-gds-grid"
              title="The design's GDS grid (set on the Design tab). Every simulation input, the GDS, the mesh and the cross-section, is made from the geometry snapped to it."
            >
              GDS grid {gridLabel(gridSteps(design))}
            </span>
            <button
              type="button"
              className="btn"
              onClick={exportGds}
              data-tour="sim-export-gds"
              disabled={gdsBusy || gdsBlocked}
              title={gdsBlocked ? 'Fix the Model & GDS problems first' : 'Write the GDS file only'}
            >
              {gdsBusy ? <Loader2 size={14} className="spin" /> : <FileDown size={14} />} Export GDS
            </button>
            {simulator === 'palace' ? (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={() => palaceBundle(false)}
                  data-tour="sim-palace-bundle"
                  disabled={palaceBusy || blockers.length > 0 || !palaceRunnable}
                  title={palaceBlockedOr('Write the upload bundle (GDS, manifest, runner) next to the design, without submitting')}
                >
                  <Hammer size={14} /> Build bundle
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => navigate('/simulate/mesh')}
                  data-tour="sim-palace-mesh"
                  disabled={!palaceRunnable}
                  title="Make the mesh of this design here with Meshwell and look at it (the Mesh subtab)"
                >
                  <Box size={14} /> Mesh
                </button>
                <button
                  type="button"
                  className={runOn === 'local' ? 'btn btn-primary' : 'btn'}
                  onClick={palaceLocal}
                  data-tour="sim-palace-local"
                  disabled={localChecking || (!localRunning && (palaceBusy || blockers.length > 0 || !palaceRunnable))}
                  title={localRunning ? 'Stop the Palace job running on this computer'
                    : palaceBlockedOr(`Write the ${chosenLabel} bundle and run it on this computer with the local Palace (site.json palace_local) - meshing and all`)}
                >
                  {localRunIcon}{' '}
                  {localRunning ? 'Stop local run' : 'Run here'}
                </button>
                <SaveSimulationButton kinds={['em.palace-local']} />
                <button
                  type="button"
                  className={runOn === 'hpc' ? 'btn btn-primary' : 'btn'}
                  onClick={() => palaceBundle(true)}
                  data-tour="sim-palace-send"
                  disabled={palaceBusy || blockers.length > 0 || !palaceRunnable}
                  title={palaceBlockedOr(`Write the ${chosenLabel} bundle, then open the HPC page to submit it to Slurm`)}
                >
                  {palaceBusy ? <Loader2 size={14} className="spin" /> : <Server size={14} />} Build &amp; send to HPC
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={() => startBuild(false)}
                  data-tour="sim-build"
                  disabled={aedtOff || sim.running || blockers.length > 0}
                  title={aedtBlockedOr(`Create the ${chosenLabel} design in the AEDT project, without solving`)}
                >
                  <Hammer size={14} /> Build{chosenTab ? ` ${chosenLabel}` : ''}
                </button>
                {runOn === 'hpc' ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={buildForHpc}
                    data-tour="sim-build-hpc"
                    disabled={aedtOff || sim.running || blockers.length > 0}
                    title={aedtBlockedOr(`Build the ${chosenLabel} design here, then open the HPC page to submit it to Slurm`)}
                  >
                    {sim.running ? <Loader2 size={14} className="spin" /> : <Server size={14} />} Build &amp; send to HPC
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => startBuild(true)}
                    data-tour="sim-build-run"
                    disabled={aedtOff || sim.running || blockers.length > 0}
                    title={aedtBlockedOr(`Create the ${chosenLabel} design in the AEDT project and solve it`)}
                  >
                    {sim.running ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Build &amp; run
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={deleteProject}
                  data-tour="sim-delete-aedt"
                  disabled={sim.running || gdsBlocked}
                  title="Delete the AEDT project (.aedt and .aedtresults) and its exported results (_results folder). The GDS is kept."
                >
                  <Trash2 size={14} /> Delete AEDT
                </button>
              </>
            )}
          </span>
          {!collapsed && !onBuildTab && (
            <>
              <button type="button" className="icon-btn" onClick={() => fileRef.current?.click()} title="Import settings (JSON)">
                <Upload size={15} />
              </button>
              <button type="button" className="icon-btn" onClick={exportJson} title="Export settings (JSON)">
                <Download size={15} />
              </button>
              <button type="button" className="icon-btn" onClick={resetTab} title={`Reset ${tab.label} to defaults`}>
                <RotateCcw size={15} />
              </button>
            </>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={() => setCollapsed((c) => !c)}
            title={collapsed ? 'Show settings' : 'Hide settings'}
            aria-label={collapsed ? 'Show simulation settings' : 'Hide simulation settings'}
          >
            {collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>
          <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={importJson} />
        </div>
      </div>

      {!collapsed && (
        <div className="sim-body" role="tabpanel" aria-label={tab.label}>
          {localRunning && (
            <p className="sim-notice" data-tour="sim-palace-local-progress">
              <Loader2 size={14} className="spin" /> Palace on this computer: {localRun.log?.at(-1) || 'starting'}
            </p>
          )}
          {notice && (
            <p className={`sim-notice sim-notice-${notice.kind}`}>
              {notice.text}
              <button type="button" className="link-btn" onClick={() => setNotice(null)}>
                dismiss
              </button>
            </p>
          )}
          {simulator === 'palace' && (onBuildTab || isPalaceTab) && (
            <div className="sim-palace-note">
              <Sparkles size={18} />
              <div>
                <strong>Palace (AWS), here or on the HPC.</strong>
                <p>{palaceNote(onBuildTab, isPalaceTab, tab)}</p>
              </div>
            </div>
          )}
          {simulator === 'ansys' && aedtOff && (
            <p className="sim-notice sim-notice-error" data-testid="aedt-unsupported">
              <AlertTriangle size={14} /> {platform.aedt_note}
            </p>
          )}
          {onBuildTab && simulator === 'ansys' && runOn === 'hpc' && (
            <p className="sim-notice">
              <Server size={14} /> Runs on the HPC: <strong>Build &amp; send to HPC</strong> builds the project here, then
              opens the HPC page with it ready to submit.
              <button type="button" className="link-btn" onClick={() => openHpc(sim.job?.paths?.aedt)}>
                Open the HPC page
              </button>
            </p>
          )}
          {onBuildTab && (
            <SimBuild
              job={sim.job}
              error={sim.error}
              gdsResult={gdsResult}
              blockers={blockers}
              onCancel={sim.cancel}
            />
          )}
          {tab.shared && (
            <p className="sim-hint sim-tab-intro">
              Shared by all simulations: the design is written to GDS and each Ansys design imports it with this layer
              stack. Each Build adds (or replaces) one simulation's design in the same AEDT project.
            </p>
          )}
          <div className="sim-sections">
            {(tab.sections || [])
              .filter((s) => isVisible(s, s.setup ? setupValues : values))
              .map((section, si, shown) => {
                const sv = section.setup ? setupValues : values
                const setSv = section.setup ? setSetupValue : setValue
                const errs = section.setup ? shownSetupErrors : tabErrors
                const firstSetup = section.setup && shown.findIndex((x) => x.setup) === si
                return [
                firstSetup && (
                  <SetupsBar key="setups" setups={allSetups} index={setupIdx} errors={tabErrors} onPick={pickSetup}
                    onAdd={addSetup} onDelete={deleteSetup} driven={DRIVEN_KEYS.includes(tab.key)} />
                ),
              <fieldset
                key={section.title}
                className={'sim-section' + (section.wide ? ' wide' : '')}
                data-tour={`section-${sectionSlug(section.title)}`}
              >
                <legend>{section.title}</legend>
                {section.component === 'xsection' ? (
                  <CrossSectionEditor
                    line={editorLine}
                    onChange={(line) => setSettings((s) => ({ ...s, model: { ...s.model, ...crossSectionValues(line) } }))}
                    onDraw={() => onDrawCrossSection?.()}
                    complete={!!xsecLine}
                    drawing={drawingCrossSection}
                  />
                ) : null}
                {renderSectionBody(section, sv, setSv, errs)}
              </fieldset>,
                ]
              })}
            {extras.map((x) => (
              <fieldset key={x.title} className="sim-section wide">
                <legend>{x.title}</legend>
                {x.node}
              </fieldset>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
