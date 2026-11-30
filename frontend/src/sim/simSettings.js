// Defaults, merging, validation and persistence of the simulation settings, whose schema is in simSchema.js.
//
// The settings are kept per design script in the workspace's browser storage. normalizeSettings gives the typed copy
// that a build sends to the backend.
import {
  ALL_TABS,
  DEFAULT_PALACE_SIM,
  MAX_SWEEP_POINTS,
  PALACE_TABS,
  SIM_TABS,
  SUBSTRATE_PROPS,
  SUBSTRATES,
  XSEC_KEYS,
} from './simSchema.js'
import { wsStorage } from '../workspace/workspace.js'

// The version stored with the settings. When the stored shape changes, raise it and add a step to
// migrateSettings that upgrades settings saved with an earlier version.
export const SETTINGS_VERSION = 1

// The simulation built by default, and preferred when settings without a choice have several on.
export const DEFAULT_SIM = 'q3d'
const SIM_KEYS = SIM_TABS.filter((t) => !t.shared).map((t) => t.key)

// The simulators the common design can go to. Both run on this computer or on the HPC (Palace runs here, or as a
// bundle sent to Slurm). Each simulator has its own list of simulations and its own choice among them.
export const SIMULATORS = ['ansys', 'palace']

/**
 * The simulator the settings send the design to.
 *
 * @param {object} settings The simulation settings.
 * @returns {'ansys'|'palace'}
 */
export function simulatorOf(settings) {
  return SIMULATORS.includes(settings?.model?.simulator) ? settings.model.simulator : 'ansys'
}

/**
 * Where the simulation runs.
 *
 * @param {object} settings The simulation settings.
 * @returns {'local'|'hpc'}
 */
export function runOnOf(settings) {
  return settings?.model?.run_on === 'hpc' ? 'hpc' : 'local'
}

/**
 * The Palace simulation chosen (model.palace_sim), kept apart from the Ansys choice.
 *
 * @param {object} settings The simulation settings.
 * @returns {string} A Palace tab key.
 */
export function palaceSim(settings) {
  const chosen = settings?.model?.palace_sim
  return PALACE_TABS.some((t) => t.key === chosen) ? chosen : DEFAULT_PALACE_SIM
}

/**
 * The cross-section line of Q2D and Palace mode analysis.
 *
 * @param {object} model The Model & GDS tab's values.
 * @returns {number[][]|null} [[x1, y1], [x2, y2]] in mm, or null while it is not set (a blank end, or both ends at the
 *   same point).
 */
export function crossSectionLine(model) {
  const ends = XSEC_KEYS.map((k) => (model?.[k] === '' || model?.[k] == null ? NaN : Number(model[k])))
  if (!ends.every(Number.isFinite)) return null
  if (ends[0] === ends[2] && ends[1] === ends[3]) return null
  return [[ends[0], ends[1]], [ends[2], ends[3]]]
}

/**
 * The model values that hold a cross-section line.
 *
 * @param {number[][]|null} line [[x1, y1], [x2, y2]] in mm; null clears the line.
 * @returns {object} The XSEC_KEYS values.
 */
export function crossSectionValues(line) {
  // Key i is end i >> 1 (0 or 1), coordinate i & 1 (x or y).
  return Object.fromEntries(XSEC_KEYS.map((k, i) => [k, line ? line[i >> 1][i & 1] : '']))
}

/**
 * The one Ansys simulation a Build creates.
 *
 * It is stored as a single value (model.build_sim), so the tab radios and the Build button can never disagree.
 * Settings without it, such as an edited settings file, fall back to their `enabled` flags.
 *
 * @param {object} settings The simulation settings.
 * @returns {string} An Ansys tab key.
 */
export function buildSim(settings) {
  const chosen = settings?.model?.build_sim
  if (SIM_KEYS.includes(chosen)) return chosen
  const enabled = SIM_KEYS.filter((k) => settings?.[k]?.enabled)
  if (enabled.includes(DEFAULT_SIM) || enabled.length === 0) return DEFAULT_SIM
  return enabled[0]
}

const STORAGE_PREFIX = 'ansysSim.simSettings.v1:'
// The key a design script's entry is stored under.
const storageKey = (scriptPath) => STORAGE_PREFIX + (scriptPath || '')

const UNIT_TO_UM = { m: 1e6, cm: 1e4, mm: 1e3, um: 1, nm: 1e-3 }

function round(v, digits = 6) {
  const factor = 10 ** digits
  return Math.round(v * factor) / factor
}

/**
 * The junction rows of a design: only drawn junctions are simulated, never Qiskit Metal's rect_jj.
 *
 * A symmetric SQUID has one row (for both its junctions) and an asymmetric one has two, with the same keys as the
 * backend's junctions.layout. Each junction of a simulated junction circuit (backend junctions.normalize_circuits) has
 * a row keyed by its full name, <circuit>_<junction>.
 */
function junctionRows(design) {
  const rows = []
  for (const p of design?.jj_points || []) {
    if (p.kind === 'squid_asym') {
      rows.push({ key: `jj/${p.name}/a`, label: `${p.name} · junction A (asymmetric SQUID)` })
      rows.push({ key: `jj/${p.name}/b`, label: `${p.name} · junction B (asymmetric SQUID)` })
    } else if (p.kind === 'squid_sym') {
      rows.push({ key: `jj/${p.name}`, label: `${p.name} (symmetric SQUID: each junction)` })
    } else {
      rows.push({ key: `jj/${p.name}`, label: p.name })
    }
  }
  for (const circuit of design?.jj_circuits || []) {
    if (!circuit.simulate) continue
    for (const j of circuit.junctions || []) rows.push({ key: `jj/${j.name}`, label: `${j.name} (${circuit.name})` })
  }
  return rows
}

/** Every component pin of a design, with its middle in mm and its width and gap in um. */
function pinRows(design, toMm, toUm) {
  const rows = []
  for (const component of design?.components || []) {
    for (const p of component.pins || []) {
      rows.push({
        key: `${component.name}.${p.name}`,
        component: component.name,
        pin: p.name,
        x: toMm(p.middle[0]),
        y: toMm(p.middle[1]),
        normal: p.normal,
        width: toUm(p.width),
        gap: toUm(p.gap),
      })
    }
  }
  return rows
}

/**
 * The defaults' view of a loaded design: geometry only.
 *
 * A chip stack loaded as one design (backend stack_sim.py) also gives a row per chip for the Chip stack section, and
 * each of its layer rows says its chip and is named after its level (L2_metal_L1). A single chip has neither.
 *
 * @param {object} design The loaded design, as the backend describes it.
 * @param {string} scriptPath The design script's path.
 * @returns {object} { scriptStem, chip, toUm, layers, stackChips, junctions, pins }.
 */
export function designContext(design, scriptPath) {
  const units = design?.units || 'mm'
  const scale = UNIT_TO_UM[units] ?? 1e3
  const toUm = (v) => round(v * scale)
  const toMm = (v) => round((v * scale) / 1e3)
  const stem = scriptPath ? scriptPath.split(/[\\/]/).pop().replace(/\.py$/i, '') : ''

  const junctions = junctionRows(design)
  const pins = pinRows(design, toMm, toUm)

  const stack = stackOf(design)
  const chipOfLayer = new Map()
  for (const chip of stack?.chips ?? []) {
    for (const [own, layer] of Object.entries(chip.layers ?? {})) chipOfLayer.set(Number(layer), { c: chip, own })
  }
  const stackChips = (stack?.chips ?? []).map((chip) => ({
    key: chip.id,
    label: chip.label,
    faces: chip.flipped ? 'down (flip chip)' : 'up',
    thickness: String(round(chip.thickness * 1000, 3)),
    face_z: String(round(chip.z_face * 1000, 3)),
    material: chip.material || 'silicon',
  }))
  const layers = (design?.layers || []).map((layer) => {
    const on = chipOfLayer.get(layer)
    if (!on) return { key: String(layer), layer }
    return {
      key: String(layer),
      layer,
      chip: `${on.c.label} · ${on.c.flipped ? 'face down' : 'face up'}`,
      name: `L${on.c.index + 1}_metal_L${on.own}`,
    }
  })

  return {
    scriptStem: stem,
    chip: design?.chips?.[0] ?? null,
    toUm,
    layers,
    stackChips,
    junctions,
    pins,
  }
}

/**
 * The stack of a design loaded as a whole chip stack.
 *
 * @param {object} design The loaded design.
 * @returns {object|null} { whole, chips, fixtures, layer_base }, or null for a single chip.
 */
export function stackOf(design) {
  const stack = design?.stack
  return stack && stack.whole && (stack.chips?.length ?? 0) > 1 ? stack : null
}

function resolveDefault(field, args) {
  return typeof field.default === 'function' ? field.default(args) : field.default ?? ''
}

// The fields of some sections, each key once: a key may appear in two mutually exclusive sections.
function uniqueFields(sections) {
  const byKey = new Map()
  for (const section of sections) {
    for (const f of section.fields) if (!byKey.has(f.key)) byKey.set(f.key, f)
  }
  return [...byKey.values()]
}

/**
 * The fields of a settings tab, each key once.
 *
 * @param {object} tab A tab of the schema.
 * @returns {object[]}
 */
export function tabFields(tab) {
  return uniqueFields(tab.sections)
}

function freshRowKey() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

/**
 * A table row with the defaults of the columns `seed` does not set, and a fresh key when it has none.
 *
 * @param {object} field The table field.
 * @param {object} seed The row's given values.
 * @param {number} index The row's position, passed to computed defaults.
 * @param {object} ctx The design context (designContext).
 * @returns {object}
 */
export function defaultRow(field, seed, index, ctx) {
  const row = { ...seed }
  for (const col of field.columns) {
    if (col.type === 'readonly' || col.key in row) continue
    row[col.key] = resolveDefault(col, { ...ctx, row, index })
  }
  if (!row.key) row.key = freshRowKey()
  return row
}

function defaultTab(tab, ctx) {
  const values = tab.shared
    ? { build_sim: DEFAULT_SIM, palace_sim: DEFAULT_PALACE_SIM, simulator: 'ansys', run_on: 'local' }
    : {}
  for (const f of tabFields(tab)) {
    if (f.type === 'computed') continue
    if (f.type === 'table') {
      const seeds = f.rowsFrom ? ctx[f.rowsFrom] || [] : f.defaultRows || []
      values[f.key] = seeds.map((seed, i) => defaultRow(f, seed, i, ctx))
    } else {
      values[f.key] = resolveDefault(f, ctx)
    }
  }
  return values
}

/**
 * The default settings of every tab for a design.
 *
 * @param {object} ctx The design context (designContext).
 * @returns {object} Settings keyed by tab.
 */
export function defaultSettings(ctx) {
  return Object.fromEntries(ALL_TABS.map((t) => [t.key, defaultTab(t, ctx)]))
}

/**
 * The values the settings took from the Design tab.
 *
 * They are every field and table column marked `fromDesign`, keyed by path (tab.field, tab.table.row.column). They
 * are kept with the settings as `_inherited`, so mergeSettings can tell a value the user set on this page from one the
 * design gave it.
 *
 * @param {object} settings The simulation settings.
 * @returns {object} Values by path.
 */
export function inheritedOf(settings) {
  const inherited = {}
  for (const tab of ALL_TABS) {
    const values = settings?.[tab.key] || {}
    for (const f of tabFields(tab)) {
      if (f.fromDesign && f.key in values) inherited[`${tab.key}.${f.key}`] = values[f.key]
      if (f.type !== 'table' || !Array.isArray(values[f.key])) continue
      for (const column of f.columns.filter((col) => col.fromDesign)) {
        for (const row of values[f.key]) {
          if (row && column.key in row) inherited[`${tab.key}.${f.key}.${row.key}.${column.key}`] = row[column.key]
        }
      }
    }
  }
  return inherited
}

// A stored value of a field from the Design tab still follows the design unless it was changed here: it is kept only
// when it differs from what the design gave it then. Settings with no record
// keep their stored values; a field missing from the record follows the design.
function keepsOwn(stored, path, value) {
  const base = stored?._inherited
  if (!base || typeof base !== 'object') return true
  return path in base && String(base[path]) !== String(value)
}

/** A design-seeded table: the current design's rows, each with the cells saved for its key. */
function mergeDesignRows(tab, field, defaultRows, savedRows, stored) {
  const savedByKey = new Map(savedRows.filter((r) => r && r.key != null).map((r) => [String(r.key), r]))
  return defaultRows.map((row) => {
    const saved = savedByKey.get(String(row.key))
    if (!saved) return row
    const editable = Object.fromEntries(
      field.columns
        .filter((c) => c.type !== 'readonly' && c.key in saved)
        .filter((c) => !c.fromDesign || keepsOwn(stored, `${tab.key}.${field.key}.${row.key}.${c.key}`, saved[c.key]))
        .map((c) => [c.key, saved[c.key]]),
    )
    return { ...row, ...editable }
  })
}

/** Each further setup of a tab: its stored setup fields over the defaults of a setup. */
function mergeMoreSetups(tab, storedSetups, defaults) {
  const fields = setupFields(tab)
  return storedSetups.filter((m) => m && typeof m === 'object').map((m) => {
    const setup = {}
    for (const f of fields) {
      if (f.type === 'table') setup[f.key] = Array.isArray(m[f.key]) ? m[f.key].filter((r) => r && typeof r === 'object') : []
      else if (f.type === 'select' && !f.options.some((o) => o.value === m[f.key])) setup[f.key] = defaults[f.key]
      else setup[f.key] = f.key in m ? m[f.key] : defaults[f.key]
    }
    return setup
  })
}

/**
 * Merge stored settings over the defaults, field by field.
 *
 * A stored value wins, except a value from the Design tab that the user has not changed here (keepsOwn), which
 * follows the design. Design-seeded tables (layers, junctions) always follow the current design. Their rows are matched
 * by key, so a reload keeps what was typed for layers and junctions that still exist. A stored select value whose
 * option no longer exists is dropped.
 *
 * @param {object} defaults The defaults (defaultSettings).
 * @param {object|null} stored The stored settings, already migrated.
 * @returns {object} The settings, with `_inherited` recording what the design gives now.
 */
export function mergeSettings(defaults, stored) {
  if (!stored || typeof stored !== 'object') return { ...defaults, _inherited: inheritedOf(defaults) }
  const merged = {}
  for (const tab of ALL_TABS) {
    const tabDefaults = defaults[tab.key]
    const tabStored = stored[tab.key] && typeof stored[tab.key] === 'object' ? stored[tab.key] : {}
    const values = { ...tabDefaults }
    if (tab.shared) {
      values.build_sim = buildSim(stored)
      values.palace_sim = palaceSim(stored)
      values.simulator = simulatorOf(stored)
      values.run_on = stored?.model?.run_on === 'hpc' ? 'hpc' : 'local'
    }
    for (const f of tabFields(tab)) {
      if (!(f.key in tabStored)) continue
      if (f.type === 'table') {
        if (!Array.isArray(tabStored[f.key])) continue
        if (f.rowsFrom) values[f.key] = mergeDesignRows(tab, f, tabDefaults[f.key], tabStored[f.key], stored)
        else values[f.key] = tabStored[f.key].filter((r) => r && typeof r === 'object')
      } else if (f.type === 'select' && !f.options.some((o) => o.value === tabStored[f.key])) {
        continue
      } else if (f.fromDesign && !keepsOwn(stored, `${tab.key}.${f.key}`, tabStored[f.key])) {
        continue
      } else {
        values[f.key] = tabStored[f.key]
      }
    }
    if (Array.isArray(tabStored.more_setups) && setupSections(tab).length) {
      values.more_setups = mergeMoreSetups(tab, tabStored.more_setups, tabDefaults)
    }
    merged[tab.key] = values
  }
  // What the design gives now: a value changed from it on this page is the user's.
  merged._inherited = inheritedOf(defaults)
  return merged
}

/**
 * Whether a section, field or column shows for the given values.
 *
 * @param {object} item The schema item, with an optional `when(values)`.
 * @param {object} values The tab's values (or a row, for a column).
 * @returns {boolean}
 */
export function isVisible(item, values) {
  return !item.when || item.when(values)
}

// A number with an optional unit, as Ansys takes quantities ("10nH", "1.5e-3 mm").
const QUANTITY_RE = /^-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*[a-zA-Zµ]*$/i
// Field types that cannot hold an invalid value.
const UNCHECKED_TYPES = ['checkbox', 'readonly', 'select', 'computed', 'lockToggle']

// `row` is the table row a column's value is in, since a column can be optional for some rows only (optional(row)).
function checkValue(field, value, row) {
  if (UNCHECKED_TYPES.includes(field.type)) return null
  const blank = value === '' || value === null || value === undefined
  const optional = typeof field.optional === 'function' ? field.optional(row ?? {}) : field.optional
  if (blank) return optional ? null : 'Required'
  if (field.type === 'number') {
    const n = Number(value)
    if (!Number.isFinite(n)) return 'Not a number'
    if (field.integer && !Number.isInteger(n)) return 'Whole number'
    if (field.min !== undefined && n < field.min) return `Min ${field.min}`
    if (field.max !== undefined && n > field.max) return `Max ${field.max}`
  } else if (field.quantity && !QUANTITY_RE.test(String(value).trim())) {
    return 'Value with units, e.g. 10nH'
  }
  return null
}

// Checks that span fields. Only visible fields are checked; a hidden or blank one reads as NaN, which fails every
// comparison.
function crossChecks(values, visible) {
  const errors = {}
  const num = (k) => (visible.has(k) && values[k] !== '' ? Number(values[k]) : NaN)
  if (num('min_passes') > num('max_passes')) errors.min_passes = 'More than maximum passes'
  if (num('min_converged') > num('max_passes')) errors.min_converged = 'More than maximum passes'
  // Palace driven: the sweep runs from start up to stop in steps.
  if (num('min_ghz') >= num('max_ghz')) errors.max_ghz = 'Must be above start'
  if (num('step_ghz') > num('max_ghz') - num('min_ghz')) errors.step_ghz = 'Larger than the sweep'
  if (visible.has('sweeps')) {
    let total = 0
    for (const row of values.sweeps || []) {
      const start = Number(row.start)
      const stop = Number(row.stop)
      if (row.start !== '' && row.stop !== '' && Number.isFinite(start) && Number.isFinite(stop) && start >= stop) {
        errors[`sweeps.${row.key}.stop`] = 'Must be above start'
      }
      total += Number(row.points) || 0
    }
    if (total > MAX_SWEEP_POINTS) {
      errors.sweeps = `${total.toLocaleString('en-US')} points in total - at most ${MAX_SWEEP_POINTS.toLocaleString('en-US')} across all sweeps`
    }
  }
  return errors
}

// --- Setups -----------------------------------------------------------------------------------------------------------
// An Ansys simulation has one or more setups. The first setup is the tab's own values. The
// others are `more_setups`, each holding the fields of the tab's setup sections (`setup: true`): its own adaptive
// settings and, in HFSS driven, its own sweeps (none, one or several).

/**
 * The sections of a tab that each setup holds its own values for.
 *
 * @param {object} tab A tab of the schema.
 * @returns {object[]}
 */
export function setupSections(tab) {
  return (tab?.sections || []).filter((s) => s.setup)
}

/**
 * The fields a setup holds, each key once (it may sit in two exclusive sections).
 *
 * @param {object} tab A tab of the schema.
 * @returns {object[]}
 */
export function setupFields(tab) {
  return uniqueFields(setupSections(tab))
}

/**
 * Every setup of a tab as the values it is built with: the tab's values with that setup's fields over them.
 *
 * @param {object} tab A tab of the schema.
 * @param {object} values The tab's values.
 * @returns {object[]} The first entry is the tab's own values.
 */
export function setupsOf(tab, values) {
  if (!setupSections(tab).length) return [values]
  return [values, ...(values?.more_setups || []).map((m) => ({ ...values, ...m }))]
}

/**
 * A new setup: a copy of a setup's values under the next free SetupN name, its table rows with new keys.
 *
 * A copy of a ports-only setup is one too, named PortsOnly, PortsOnly2 and so on.
 *
 * @param {object} tab A tab of the schema.
 * @param {object} values The tab's values.
 * @param {object} from The setup to copy.
 * @returns {object} The new setup's fields.
 */
export function newSetup(tab, values, from) {
  const names = new Set(setupsOf(tab, values).map((s) => s.setup_name))
  let n = names.size + 1
  while (names.has(`Setup${n}`)) n += 1
  const setup = {}
  for (const f of setupFields(tab)) {
    const value = from?.[f.key]
    setup[f.key] = f.type === 'table' ? (value || []).map((r) => ({ ...r, key: freshRowKey() })) : value
  }
  setup.setup_name = `Setup${n}`
  if (setup.ports_only) {
    let k = 2
    while (names.has(`PortsOnly${k}`)) k += 1
    setup.setup_name = names.has('PortsOnly') ? `PortsOnly${k}` : 'PortsOnly'
  }
  return setup
}

/**
 * The fields that change when "Solve ports only" is ticked or unticked on a setup of a driven-terminal tab.
 *
 * Ticking it names the setup PortsOnly (PortsOnly2 and so on when taken); such a setup builds no sweeps. Unticking it
 * gives a setup so named the next free SetupN name.
 *
 * @param {object} tab A tab of the schema.
 * @param {object} values The tab's values.
 * @param {number} i The setup's index (0 is the tab's own).
 * @param {boolean} on Whether the box is now ticked.
 * @returns {object} The setup's changed fields.
 */
export function portsOnlyChange(tab, values, i, on) {
  const all = setupsOf(tab, values)
  const names = new Set(all.filter((_, k) => k !== i).map((s) => s.setup_name))
  const free = (base, first) => {
    if (first && !names.has(base)) return base
    let n = 2
    while (names.has(`${base}${n}`)) n += 1
    return `${base}${n}`
  }
  const current = all[i]?.setup_name ?? ''
  const isPortsOnlyName = /^PortsOnly\d*$/.test(current)
  if (on) return { ports_only: true, setup_name: isPortsOnlyName && !names.has(current) ? current : free('PortsOnly', true) }
  if (!isPortsOnlyName) return { ports_only: false }
  let n = 1
  while (names.has(`Setup${n}`)) n += 1
  return { ports_only: false, setup_name: `Setup${n}` }
}

function validateTableRows(field, values, errors, prefix) {
  const names = new Map()
  for (const row of values[field.key] || []) {
    for (const col of field.columns) {
      if (!isVisible(col, row)) continue
      const message = checkValue(col, row[col.key], row)
      if (message) errors[`${prefix}${field.key}.${row.key}.${col.key}`] = message
    }
    if (!field.rowsFrom && 'name' in row && row.name) {
      if (names.has(row.name)) errors[`${prefix}${field.key}.${row.key}.name`] = 'Duplicate name'
      names.set(row.name, row.key)
    }
  }
}

function validateFields(sections, values, visible, errors, prefix = '') {
  for (const section of sections) {
    if (!isVisible(section, values)) continue
    for (const f of section.fields) {
      if (!isVisible(f, values)) continue
      visible.add(f.key)
      if (f.type === 'table') {
        validateTableRows(f, values, errors, prefix)
      } else if (!f.locked?.(values)) {
        // A locked field shows a fixed value, so there is nothing for the user to fix.
        const message = checkValue(f, values[f.key])
        if (message) errors[`${prefix}${f.key}`] = message
      }
    }
  }
}

/**
 * The problems of a tab's values.
 *
 * @param {object} tab A tab of the schema.
 * @param {object} values The tab's values.
 * @returns {object} Messages keyed by field ('key'), table cell ('table.rowKey.col') or a further setup's field
 *   ('more_setups.<i>.<key>').
 */
export function validateTab(tab, values) {
  const errors = {}
  const visible = new Set()
  validateFields(tab.sections, values, visible, errors)
  const found = { ...crossChecks(values, visible), ...errors }
  const more = values?.more_setups || []
  if (!more.length || !setupSections(tab).length) return found
  const names = new Set([values.setup_name])
  more.forEach((m, i) => {
    const merged = { ...values, ...m }
    const prefix = `more_setups.${i}.`
    const seen = new Set()
    const own = {}
    validateFields(setupSections(tab), merged, seen, own, prefix)
    const cross = crossChecks(merged, seen)
    for (const [k, message] of Object.entries(cross)) {
      if (setupFields(tab).some((f) => k === f.key || k.startsWith(`${f.key}.`))) found[prefix + k] = message
    }
    Object.assign(found, own)
    if (m.setup_name && names.has(m.setup_name)) found[`${prefix}setup_name`] = 'Another setup has this name'
    names.add(m.setup_name)
  })
  return found
}

/**
 * The errors of one setup, keyed like the tab's own fields, for showing them on that setup.
 *
 * @param {object} errors What validateTab returned.
 * @param {number} i The setup's index (0 is the tab's own).
 * @returns {object}
 */
export function setupErrors(errors, i) {
  if (!i) return Object.fromEntries(Object.entries(errors).filter(([k]) => !k.startsWith('more_setups.')))
  const prefix = `more_setups.${i - 1}.`
  return Object.fromEntries(Object.entries(errors).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]))
}

/**
 * The problems of every tab.
 *
 * @param {object} settings The simulation settings.
 * @returns {object} validateTab's result per tab key.
 */
export function validateAll(settings) {
  return Object.fromEntries(ALL_TABS.map((t) => [t.key, validateTab(t, settings[t.key])]))
}

/**
 * The typed copy of the settings that a build sends to the backend.
 *
 * Number fields become numbers ('' becomes null) and the substrate's electrical properties are filled in from the
 * material. A metal layer 0 thick is a 2D sheet whatever "Model as" says. Exactly the chosen Ansys simulation is
 * enabled, because the backend builds every tab with enabled = true.
 *
 * @param {object} settings The simulation settings.
 * @returns {object}
 */
export function normalizeSettings(settings) {
  const typed = {}
  for (const tab of ALL_TABS) {
    const values = typedCopy(settings[tab.key], tabFields(tab))
    if (Array.isArray(values.more_setups)) {
      const fields = setupFields(tab)
      values.more_setups = values.more_setups.map((setup) => typedCopy(setup, fields))
    }
    typed[tab.key] = values
  }
  const model = typed.model
  const preset = SUBSTRATES[model.substrate_material]
  // Locked substrate properties are the material's own values (null keeps the AEDT library value); edited ones are
  // what the user typed.
  const locked = model.substrate_material !== 'custom' && !settings.model.substrate_props_edited
  for (const p of SUBSTRATE_PROPS) {
    model[p.key] = locked ? (preset?.props[p.prop] ?? null) : toNumber(settings.model[p.key])
  }
  model.substrate_aedt_material = preset?.aedt ?? null
  model.layers = (model.layers || []).map((row) => (row.thickness === 0 ? { ...row, model: 'sheet' } : row))
  const chosen = buildSim(settings)
  model.build_sim = chosen
  for (const k of SIM_KEYS) typed[k].enabled = k === chosen
  return typed
}

function toNumber(v) {
  if (v === '' || v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// A copy of `values` with its number `fields`, and the number columns of its table fields' rows, as numbers.
function typedCopy(values, fields) {
  const typed = { ...values }
  for (const f of fields) {
    if (f.type === 'number') typed[f.key] = toNumber(typed[f.key])
    if (f.type === 'table') {
      typed[f.key] = (typed[f.key] || []).map((row) => {
        const typedRow = { ...row }
        for (const col of f.columns) if (col.type === 'number') typedRow[col.key] = toNumber(typedRow[col.key])
        return typedRow
      })
    }
  }
  return typed
}

// The direction a port at a pin faces: along the dominant axis of the pin's normal.
function portDirection([nx, ny]) {
  if (Math.abs(nx) >= Math.abs(ny)) return nx >= 0 ? '+x' : '-x'
  return ny >= 0 ? '+y' : '-y'
}

/**
 * A lumped port at a component pin.
 *
 * The pin's middle is the trace end and its normal points away from the trace, so the port faces along the normal's
 * dominant axis.
 *
 * @param {object} pin A pin row (designContext's pins): x, y in mm, width and gap in um.
 * @param {number} index The port's position in the list, from 0.
 * @returns {object} The port row, with a 50 ohm impedance.
 */
export function portFromPin(pin, index) {
  return {
    name: `Port${index + 1}_${pin.component}_${pin.pin}`,
    x: pin.x,
    y: pin.y,
    direction: portDirection(pin.normal),
    width: pin.width,
    gap: pin.gap,
    impedance: 50,
  }
}

/**
 * Bring settings saved with an earlier SETTINGS_VERSION up to date.
 *
 * There is no earlier version yet, so the settings come back as stored. A step added here drops or reshapes what an
 * earlier version stored and keeps every value the user typed.
 *
 * @param {object} settings The stored settings.
 * @param {number} [version] The version they were saved with (1 when unknown).
 * @returns {object}
 */
export function migrateSettings(settings, _version) {
  return settings
}

/**
 * The settings of a design script: what is stored for it, migrated and merged over the design's defaults.
 *
 * @param {string} scriptPath The design script's path.
 * @param {object} ctx The design context (designContext).
 * @returns {object} The settings. Unreadable stored settings give the defaults.
 */
export function loadSettings(scriptPath, ctx) {
  const defaults = defaultSettings(ctx)
  try {
    const raw = wsStorage.getItem(storageKey(scriptPath))
    if (!raw) return mergeSettings(defaults, null)
    const stored = JSON.parse(raw)
    const settings = migrateSettings(stored.settings, stored.version)
    return mergeSettings(defaults, settings)
  } catch {
    return mergeSettings(defaults, null)
  }
}

/** The window event that makes the open settings panel store what it has at once instead of after its short delay. */
export const FLUSH_SETTINGS_EVENT = 'qudes:flush-settings'

/**
 * Make the settings panel store its settings now. A page that reads or replaces the stored settings (saving or loading a
 * state) calls this first, so an edit made a moment ago is neither missed nor written over the new settings later.
 */
export function flushSettings() {
  window.dispatchEvent(new Event(FLUSH_SETTINGS_EVENT))
}

/**
 * Forget the settings stored in this browser for one design script.
 *
 * @param {string} scriptPath The design script's path.
 * @returns {number} How many entries were removed (0 or 1).
 */
export function forgetSettings(scriptPath) {
  try {
    const key = storageKey(scriptPath)
    if (wsStorage.getItem(key) === null) return 0
    wsStorage.removeItem(key)
    return 1
  } catch {
    // Storage is unavailable, so nothing is stored to forget.
    return 0
  }
}

/**
 * The storage key a design script's settings are kept under.
 *
 * onStored hears this key when another tab, or the assistant, changes the settings.
 *
 * @param {string} scriptPath The design script's path.
 * @returns {string}
 */
export function settingsKey(scriptPath) {
  return storageKey(scriptPath)
}

/**
 * Store a design script's settings with the current version.
 *
 * @param {string} scriptPath The design script's path.
 * @param {object} settings The settings to store.
 */
export function saveSettings(scriptPath, settings) {
  try {
    wsStorage.setItem(storageKey(scriptPath), JSON.stringify({ version: SETTINGS_VERSION, settings }))
  } catch {
    // Storage is unavailable, so the settings just will not survive a reload.
  }
}
