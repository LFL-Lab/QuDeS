// The assistant's tools on the Simulate page's settings and on starting a simulation.
//
// The settings are kept in the browser per design script (sim/simSettings.js). A change is stored and announced like a
// connected tab's change, so an open Simulate page shows it at once (SimSettings listens for it).

import { api } from '../api/client.js'
import { ALL_TABS, PALACE_TABS, SIM_TABS } from '../sim/simSchema.js'
import {
  buildSim,
  defaultRow,
  designContext,
  isVisible,
  loadSettings,
  normalizeSettings,
  palaceSim,
  runOnOf,
  saveSettings,
  settingsKey,
  simulatorOf,
  tabFields,
  validateTab,
} from '../sim/simSettings.js'
import { announce } from './announce.js'
import { editRecord, snapshot } from './edits.js'

// Values the shared tab holds besides its fields: the simulator and simulation pickers.
const PICKERS = ['build_sim', 'palace_sim', 'simulator', 'run_on']
// Field properties passed on to the model as they are (unless the schema computes them).
const DESCRIBED_PROPS = ['unit', 'min', 'max', 'integer', 'optional', 'help']

async function loaded() {
  const current = await api.design.current()
  if (!current?.ok || !current.script_path) {
    throw new Error('No design is loaded on the Simulate page. Load one first (load_design_in_simulate).')
  }
  return { scriptPath: current.script_path, ctx: designContext(current.design, current.script_path) }
}

function store(scriptPath, settings) {
  saveSettings(scriptPath, settings)
  window.dispatchEvent(new CustomEvent('qudes:storage', { detail: { key: settingsKey(scriptPath), value: null } }))
}

const tabsFor = (simulator) => (simulator === 'palace' ? [SIM_TABS.find((t) => t.shared), ...PALACE_TABS] : SIM_TABS)
const problems = (tab, settings) => validateTab(tab, settings[tab.key] ?? {})

/** The problems of each of `tabs`, leaving out the tabs that have none. */
function blockingProblems(tabs, settings) {
  return Object.fromEntries(tabs.map((t) => [t.key, problems(t, settings)]).filter(([, found]) => Object.keys(found).length))
}

const isRowChange = (change) => change.row !== undefined && change.row !== null

/** A settings field as the model sees it: its schema (no functions) and its current value or rows. */
function describe(f, values) {
  const described = { key: f.key, label: f.label, type: f.type }
  for (const prop of DESCRIBED_PROPS) {
    if (f[prop] !== undefined && typeof f[prop] !== 'function') described[prop] = f[prop]
  }
  const options = typeof f.options === 'function' ? f.options(values) : f.options
  if (Array.isArray(options)) described.options = options.map((o) => (o && typeof o === 'object' ? o.value : o))
  if (f.type !== 'table') {
    described.value = values[f.key]
    return described
  }
  described.columns = f.columns.map((c) => describe(c, values))
  described.rows = values[f.key] ?? []
  if (f.rowsFrom) described.note = 'Rows come from the design (no adding or removing): change their cells.'
  return described
}

/** The overview get_sim_settings gives without a tab: the simulator, the chosen builds and each tab's problem count. */
function settingsOverview(scriptPath, settings) {
  const simulator = simulatorOf(settings)
  const tabs = tabsFor(simulator)
  return {
    script_path: scriptPath,
    simulator,
    run_on: runOnOf(settings),
    builds: simulator === 'palace' ? palaceSim(settings) : buildSim(settings),
    project: { name: settings.model?.project_name, folder: settings.model?.project_dir || '(simulations/ beside the design script)' },
    tabs: tabs.map((t) => ({ key: t.key, label: t.label, problems: Object.keys(problems(t, settings)).length })),
    other_tabs: ALL_TABS.filter((t) => !tabsFor(simulator).includes(t)).map((t) => t.key),
  }
}

/**
 * The get_sim_settings tool: the overview of the loaded design's settings, or one tab's visible fields.
 *
 * @param {{tab?: string}} input The tool input; without `tab` it gives the overview.
 * @returns {Promise<object>} What goes back to the model.
 * @throws {Error} When no design is loaded or the tab does not exist.
 */
export async function getSimSettings({ tab }) {
  const { scriptPath, ctx } = await loaded()
  const settings = loadSettings(scriptPath, ctx)
  if (!tab) return settingsOverview(scriptPath, settings)
  const t = ALL_TABS.find((x) => x.key === tab)
  if (!t) throw new Error(`No settings tab ${JSON.stringify(tab)}. Tabs: ${ALL_TABS.map((x) => x.key).join(', ')}`)
  const values = settings[t.key] ?? {}
  const fields = []
  for (const section of t.sections) {
    if (!isVisible(section, values)) continue
    for (const f of section.fields) {
      if (isVisible(f, values) && !fields.some((x) => x.key === f.key)) fields.push({ section: section.title, ...describe(f, values) })
    }
  }
  return {
    tab: t.key,
    label: t.label,
    ...(t.shared ? { pickers: Object.fromEntries(PICKERS.map((k) => [k, values[k]])) } : {}),
    fields,
    problems: problems(t, settings),
  }
}

/** Change one cell of a table row, found by the row's key in any of the tab's tables. */
function applyRowChange(t, values, change, at) {
  const table = tabFields(t).find((f) => f.type === 'table' && (values[f.key] ?? []).some((r) => String(r.key) === String(change.row)))
  if (!table) throw new Error(`${at}: no table row ${JSON.stringify(change.row)} in ${t.key}`)
  if (!table.columns.some((col) => col.key === change.key)) throw new Error(`${at}: ${table.key} has no column ${JSON.stringify(change.key)}`)
  values[table.key] = values[table.key].map((r) => (String(r.key) === String(change.row) ? { ...r, [change.key]: change.value } : r))
}

/** Change one field of a tab; a table field takes a whole new list of rows. */
function applyFieldChange(t, values, change, at, ctx) {
  const field = tabFields(t).find((f) => f.key === change.key)
  if (!field) throw new Error(`${at}: ${t.key} has no field ${JSON.stringify(change.key)}; read it with get_sim_settings first`)
  if (field.type !== 'table') {
    values[field.key] = change.value
    return
  }
  if (!Array.isArray(change.value)) throw new Error(`${at}: ${field.key} is a table: give a list of rows`)
  if (field.rowsFrom) throw new Error(`${at}: the rows of ${field.key} come from the design; change their cells with row`)
  values[field.key] = change.value.map((row, j) => defaultRow(field, row, j, ctx))
}

/**
 * The set_sim_settings tool: apply a list of changes to the loaded design's settings as one undoable edit.
 *
 * Nothing is stored when one change fails.
 *
 * @param {{summary: string, changes: object[]}} input Each change has `tab`, `key`, `value` and, for a table cell,
 *   `row`.
 * @param {function(object): void} [onEdit] Lists the change with an Undo.
 * @returns {Promise<object>} What goes back to the model, with the problems left after the change.
 * @throws {Error} When a change names a tab, field, row or column that does not exist.
 */
export async function setSimSettings({ summary, changes }, onEdit) {
  const { scriptPath, ctx } = await loaded()
  const before = loadSettings(scriptPath, ctx)
  const beforeRaw = snapshot(settingsKey(scriptPath))
  const next = JSON.parse(JSON.stringify(before))
  for (const [i, change] of changes.entries()) {
    const at = `change ${i + 1}`
    const t = ALL_TABS.find((x) => x.key === change.tab)
    if (!t) throw new Error(`${at}: no settings tab ${JSON.stringify(change.tab)}`)
    const values = (next[t.key] = next[t.key] ?? {})
    if (t.shared && PICKERS.includes(change.key) && !isRowChange(change)) values[change.key] = change.value
    else if (isRowChange(change)) applyRowChange(t, values, change, at)
    else applyFieldChange(t, values, change, at, ctx)
  }
  store(scriptPath, next)
  onEdit?.(editRecord(summary, settingsKey(scriptPath), beforeRaw))
  const left = blockingProblems(tabsFor(simulatorOf(next)), next)
  return { ok: true, ...(Object.keys(left).length ? { problems: left } : { problems: 'none' }) }
}

/**
 * Whether two paths name the same file, as Windows compares them.
 *
 * Separators, case, quotes and doubled or trailing separators do not matter.
 *
 * @param {string} a A path.
 * @param {string} b Another path.
 * @returns {boolean} False when either is empty.
 */
export function samePath(a, b) {
  const normalize = (p) => String(p || '').trim().replace(/^"|"$/g, '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
  return Boolean(a && b) && normalize(a) === normalize(b)
}

const PALACE_NOT_STARTED = 'The simulator is Palace, which this tool does not start (it builds and solves Ansys AEDT only): use palace_run_local '
  + 'to solve it on this computer, or palace_bundle and then palace_submit to run it on a cluster.'

/**
 * The start_simulation tool: build (and optionally solve) the loaded design's chosen Ansys simulation.
 *
 * The user approved the call with its arguments, so a `project` named there must be the one the settings point at
 * now. An existing project that this build would change is replaced only when the model says so and names it.
 *
 * @param {{solve?: boolean, replace_existing?: boolean, project?: string}} input The tool input.
 * @returns {Promise<object>} What goes back to the model.
 */
export async function startSimulation({ solve = false, replace_existing = false, project }) {
  const { scriptPath, ctx } = await loaded()
  const settings = loadSettings(scriptPath, ctx)
  if (simulatorOf(settings) === 'palace') return { ok: false, error: PALACE_NOT_STARTED }
  const chosenTab = buildSim(settings)
  const checkedTabs = ['model', chosenTab].map((k) => ALL_TABS.find((t) => t.key === k))
  const blocking = blockingProblems(checkedTabs, settings)
  if (Object.keys(blocking).length) return { ok: false, error: 'The settings have problems; fix them first.', problems: blocking }
  const current = normalizeSettings(settings)
  const name = current.model.project_name
  // Where the Simulate page builds: the project folder, or the simulations folder beside the design script.
  const picked = await api.sim.aedtPath(current)
  const dir = picked.directory
  const chosen = { ...current, model: { ...current.model, project_name: name, project_dir: dir } }
  const path = picked.path
  if (project && !samePath(project, path)) {
    return { ok: false, error: `The settings build ${path}, not ${project}. Nothing was built; call again with project ${JSON.stringify(path)} if that is the one.`, project: path }
  }
  const check = await api.sim.saveCheck(chosen, 'aedt', path)
  if (check?.exists && check.changed) {
    if (!replace_existing || !project) {
      return { ok: false, error: `${path} exists and this build would change it. Ask the user; to replace it (its results go too) call again with replace_existing and project ${JSON.stringify(path)}.`, project: path, results_folder: check.results || null }
    }
    await api.sim.deleteProject(chosen)
  }
  const job = await api.sim.startJob(chosen, solve)
  announce('sim-job')
  return { ok: true, job_id: job.id, status: job.status, builds: chosenTab, solve, project: path, note: 'Follow it with get_simulation_job.' }
}

/**
 * The loaded design's Palace settings, checked, as the Simulate page's Palace buttons use them
 * (components/SimSettings.jsx).
 *
 * @returns {Promise<object>} { settings, chosen } or { error, problems? }.
 */
async function palaceSettings() {
  const { scriptPath, ctx } = await loaded()
  const settings = loadSettings(scriptPath, ctx)
  if (simulatorOf(settings) !== 'palace') {
    return { error: 'The simulator of this design is Ansys, not Palace. Switch it first: set_sim_settings with the shared tab\'s simulator = "palace" (ask the user), then set the Palace tab.' }
  }
  const chosen = palaceSim(settings)
  const shared = SIM_TABS.find((t) => t.shared)
  const blocking = blockingProblems([shared, PALACE_TABS.find((t) => t.key === chosen)].filter(Boolean), settings)
  if (Object.keys(blocking).length) return { error: 'The settings have problems; fix them first.', problems: blocking }
  return { settings: normalizeSettings(settings), chosen }
}

/**
 * The palace_bundle tool: write the Palace bundle (GDS, manifest, runner) from the loaded design and its settings.
 *
 * palace_submit (hpcTools.js) then sends it to a cluster.
 *
 * @returns {Promise<object>} What goes back to the model.
 */
export async function palaceBundle() {
  const palace = await palaceSettings()
  if (palace.error) return { ok: false, ...palace }
  const bundle = await api.palace.bundle(palace.settings)
  return { ok: true, simulation: palace.chosen, ...bundle, note: 'Submit it with palace_submit (bundle_dir: dir), or run it here with palace_run_local.' }
}

/**
 * The palace_run_local tool: solve the loaded design with the Palace installed on this computer.
 *
 * @returns {Promise<object>} What goes back to the model.
 */
export async function palaceRunLocal() {
  const found = await api.palace.localAvailable()
  if (!found?.ok) {
    return { ok: false, error: `Palace cannot run on this computer: ${found?.detail || 'no answer from the local Palace'}. Use palace_bundle and palace_submit for a cluster.` }
  }
  const palace = await palaceSettings()
  if (palace.error) return { ok: false, ...palace }
  const run = await api.palace.localStart(palace.settings)
  announce('sim-job')
  return { ok: true, simulation: palace.chosen, ...run, note: 'Follow it with palace_local_status; read the answer with palace_results.' }
}
