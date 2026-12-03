// The assistant's tools that run in the browser, where the state is (services/assistant/tools.py lists them): what
// the user sees, moving between pages, tutorials, and edits of the Design tab's document.
//
// A design edit goes through the browser storage the Design page keeps its document in (state/layoutState.js). It
// announces itself the way a connected tab's change does ('qudes:storage'), so an open Design page shows it at once.

import { api } from '../api/client.js'
import { loadLayoutDoc, persistLayoutDoc } from '../state/layoutState.js'
import { hpcCancel, hpcFetch, hpcGet, hpcJobLog, hpcJobs, hpcPut, hpcQueue, hpcRerun, hpcRun, hpcStatus, hpcSubmit, palaceSubmit } from './hpcTools.js'
import { getSimSettings, palaceBundle, palaceRunLocal, setSimSettings, startSimulation } from './simTools.js'
import { editRecord, snapshot } from './edits.js'
import {
  TOOLS,
  addConnection,
  addInstance,
  emptyDoc,
  removeConnection,
  removeInstance,
  renameInstance,
  setConnectionParam,
  setParam,
  updateInstance,
} from '../utils/layoutDoc.js'
import { airbridgesOf, isAirbridgeClass, linkAirbridges, placeAirbridges, removeAirbridges, routeLine, spanOption, stations, strayAirbridges } from '../utils/airbridges.js'
import { chipOfInstance } from '../utils/stackDoc.js'

const DOC_KEY = 'qudes.layout.doc.v1'
const UM_PER_MM = 1000

/**
 * Replace the Design tab's document and tell an open Design page to show it.
 *
 * The connected tabs hear of it through the storage event.
 *
 * @param {object} doc The new design document.
 */
export function storeDesign(doc) {
  persistLayoutDoc(doc)
  window.dispatchEvent(new CustomEvent('qudes:storage', { detail: { key: DOC_KEY, value: JSON.stringify(doc) } }))
}

// The component library of each build tool, fetched once. A failed fetch is forgotten so the next call tries again.
const libraries = new Map() // tool -> Promise<library>
function library(tool) {
  if (!libraries.has(tool)) {
    const pending = api.layout.library(tool).catch((e) => {
      libraries.delete(tool)
      throw e
    })
    libraries.set(tool, pending)
  }
  return libraries.get(tool)
}

/** An instance as the model sees it; the optional flags only when set. */
function instanceSummary({ id, component, params, x, y, rotation, mirror, chip, locked, on_route }) {
  return {
    id,
    component,
    params,
    x,
    y,
    rotation,
    mirror,
    ...(chip ? { chip } : {}),
    ...(locked ? { locked } : {}),
    ...(on_route ? { on_route } : {}),
  }
}

function designSummary(doc) {
  return {
    tool: doc.tool,
    name: doc.name || '(unsaved)',
    foundry: doc.foundry,
    chip: doc.chip,
    ...(doc.stack ? { stack: doc.stack } : {}),
    instances: doc.instances.map(instanceSummary),
    connections: doc.connections,
    ...(doc.terminations?.length ? { terminations: doc.terminations } : {}),
  }
}

/** What a build says, made small: each component's ports, and what failed. */
function buildSummary(result) {
  const summary = { instances: {} }
  for (const [id, instance] of Object.entries(result?.instances ?? {})) {
    summary.instances[id] = {
      x: instance.x,
      y: instance.y,
      rotation: instance.rotation,
      ports: (instance.ports ?? []).map((p) => p.name),
      ...(instance.placed_by ? { placed_by: instance.placed_by } : {}),
    }
  }
  const failed = (result?.connections ?? []).filter((c) => c.ok === false).map((c) => ({ id: c.id, error: c.error }))
  if (failed.length) summary.connection_errors = failed
  for (const key of ['errors', 'error', 'warnings', 'notes']) {
    if (result?.[key]?.length) summary[key] = result[key]
  }
  return summary
}

function need(cond, message) {
  if (!cond) throw new Error(message)
}

function requireInstance(doc, id, at) {
  need(doc.instances.some((x) => x.id === id), `${at}: no component ${JSON.stringify(id)} in the design`)
}

function requireConnection(doc, id, at) {
  need(doc.connections.some((c) => c.id === id), `${at}: no connection ${JSON.stringify(id)}`)
}

function requireRoute(doc, id, at) {
  const route = doc.connections.find((c) => c.id === id && c.kind === 'route')
  need(route, `${at}: no route ${JSON.stringify(id)}`)
  return route
}

/** The chip a route lies on: that of the instance at its first end, or null when that instance is gone. */
function chipOfRoute(doc, route) {
  const first = doc.instances.find((x) => x.id === route.a.instance)
  return first ? chipOfInstance(doc, first) : null
}

async function addComponent(doc, op, at, notes) {
  const lib = await library(doc.tool)
  const entry = lib.components.find((c) => c.name === op.component && !c.internal)
  need(entry, `${at}: ${JSON.stringify(op.component)} is not in the ${doc.tool} library`)
  const added = addInstance(doc, op.component)
  let next = added.doc
  let id = added.id
  if (op.id && op.id !== id) {
    const renamed = renameInstance(next, id, op.id)
    need(!renamed.error, `${at}: ${renamed.error}`)
    next = renamed.doc
    id = op.id
  }
  next = place(next, id, op)
  next = withParams(next, id, op.params, entry)
  notes.push(`added ${id}`)
  return next
}

/**
 * Put airbridges down along a route, as the Design tab's Airbridges tool does.
 *
 * They are linked to their route, so the Design tab selects, places again and removes them with it. Their stations
 * come from the route's centerline as built, so the design so far is built first.
 */
async function placeAirbridgesOnRoute(doc, op, at, notes) {
  const route = requireRoute(doc, op.route, at)
  need(doc.tool === 'metal', `${at}: airbridges are put down with Qiskit Metal only`)
  const lib = await library(doc.tool)
  const component = op.component ?? lib.components.find((c) => isAirbridgeClass(c.name) && !c.internal)?.name
  const entry = lib.components.find((c) => c.name === component)
  need(entry && isAirbridgeClass(component), `${at}: ${JSON.stringify(component)} is not an airbridge class of the library`)
  const built = routeLine((await api.layout.build(doc))?.design, route.id)
  need(built, `${at}: route ${route.id} did not build (or is not a CPW route)`)
  // There are no sizes of our own: the spacing, the margin, the straight-stretch rule and the overhang are the user's.
  const straight = op.prefer_straight !== false
  need(op.spacing_um != null && op.margin_um != null, `${at}: give spacing_um and margin_um (the user's values; there are no defaults)`)
  need(!straight || (op.min_straight_um != null && op.straight_clear_um != null),
    `${at}: with prefer_straight give min_straight_um and straight_clear_um (the user's rule), or set prefer_straight false`)
  const places = stations(built.line, {
    spacing: Number(op.spacing_um) / UM_PER_MM,
    margin: Number(op.margin_um) / UM_PER_MM,
    straight,
    minRun: straight ? Number(op.min_straight_um) / UM_PER_MM : null,
    clear: straight ? Number(op.straight_clear_um) / UM_PER_MM : null,
    maxShift: op.max_move_um == null ? null : Number(op.max_move_um) / UM_PER_MM,
  })
  // With fit_span each bridge spans the trace and both gaps of the route as built.
  const fitSpan = op.fit_span !== false && entry.params.some((p) => p.name === 'crossover_length')
  need(!fitSpan || op.overhang_um != null, `${at}: give overhang_um for fit_span (the user's value), or set fit_span false`)
  const spanParams = fitSpan ? { crossover_length: spanOption(built.span, Number(op.overhang_um) / UM_PER_MM) } : {}
  const params = { ...spanParams, ...(op.params ?? {}) }
  const placed = placeAirbridges(doc, route.id, component, places, { params, chip: chipOfRoute(doc, route) })
  need(!placed.error, `${at}: ${placed.error}`)
  const span = params.crossover_length ? ` (crossover_length ${params.crossover_length})` : ''
  notes.push(`${placed.ids.length} ${component} on ${route.id}: ${placed.ids.join(', ')}${span}`)
  return placed.doc
}

/** Link airbridges to a route: the ones named, or else every unlinked airbridge over it. */
async function linkAirbridgesToRoute(doc, op, at, notes) {
  const route = requireRoute(doc, op.route, at)
  let ids = op.ids
  if (!ids?.length) {
    const built = (await api.layout.build(doc))?.design
    ids = strayAirbridges(doc, built, route.id, { chip: chipOfRoute(doc, route), chipOf: (i) => chipOfInstance(doc, i) })
  }
  for (const id of ids) requireInstance(doc, id, at)
  const linked = linkAirbridges(doc, ids, route.id)
  notes.push(ids.length ? `linked to ${route.id}: ${ids.join(', ')}` : `no unlinked airbridge over ${route.id}`)
  return linked
}

/** Apply one edit_design operation to `doc` and return the new document. `at` names the operation in errors. */
async function applyOperation(doc, op, at, notes) {
  switch (op.op) {
    case 'new_design':
      need(TOOLS.some((t) => t.id === op.tool), `${at}: tool must be one of ${TOOLS.map((t) => t.id).join(', ')}`)
      return emptyDoc(op.tool, op.name ?? '')
    case 'set_name':
      return { ...doc, name: String(op.name ?? '') }
    case 'add_component':
      return addComponent(doc, op, at, notes)
    case 'set_params': {
      requireInstance(doc, op.id, at)
      const instance = doc.instances.find((x) => x.id === op.id)
      const entry = (await library(doc.tool)).components.find((c) => c.name === instance.component)
      return withParams(doc, op.id, op.params, entry)
    }
    case 'move':
      requireInstance(doc, op.id, at)
      return place(doc, op.id, op)
    case 'remove':
      requireInstance(doc, op.id, at)
      return removeInstance(doc, op.id)
    case 'rename': {
      requireInstance(doc, op.id, at)
      const renamed = renameInstance(doc, op.id, op.new_id)
      need(!renamed.error, `${at}: ${renamed.error}`)
      return renamed.doc
    }
    case 'connect': {
      requireInstance(doc, op.a?.instance, at)
      requireInstance(doc, op.b?.instance, at)
      const connected = addConnection(doc, op.a, op.b, op.kind === 'route' ? 'route' : 'snap')
      need(!connected.error, `${at}: ${connected.error}`)
      notes.push(`connection ${connected.id}: ${op.a.instance}.${op.a.port} - ${op.b.instance}.${op.b.port}`)
      return connected.doc
    }
    case 'disconnect':
      requireConnection(doc, op.id, at)
      return removeConnection(doc, op.id)
    case 'set_connection_params': {
      requireConnection(doc, op.id, at)
      let next = doc
      for (const [name, value] of Object.entries(op.params ?? {})) next = setConnectionParam(next, op.id, name, value)
      return next
    }
    case 'place_airbridges':
      return placeAirbridgesOnRoute(doc, op, at, notes)
    case 'link_airbridges':
      return linkAirbridgesToRoute(doc, op, at, notes)
    case 'remove_airbridges': {
      const count = airbridgesOf(doc, op.route ?? null).length
      const remaining = removeAirbridges(doc, op.route ?? null)
      notes.push(`removed ${count} airbridge${count === 1 ? '' : 's'}${op.route ? ` of ${op.route}` : ''}`)
      return remaining
    }
    default:
      throw new Error(`${at}: unknown operation`)
  }
}

/**
 * Apply the operations of one edit_design call to a design document.
 *
 * Nothing is kept when an operation fails: the caller stores the result only when every operation succeeded.
 *
 * @param {object} start The design document to start from.
 * @param {object[]} operations The operations, each with its `op` name.
 * @returns {Promise<{doc: object, notes: string[]}>} The new document and notes on what was added or linked.
 * @throws {Error} On the first operation that cannot be done, naming it ("operation 2 (move): ...").
 */
export async function applyOperations(start, operations) {
  let doc = start
  const notes = []
  for (const [i, op] of operations.entries()) {
    const at = `operation ${i + 1} (${op.op})`
    doc = await applyOperation(doc, op, at, notes)
  }
  return { doc, notes }
}

function place(doc, id, op) {
  const patch = {}
  for (const key of ['x', 'y', 'rotation']) {
    if (op[key] !== undefined && op[key] !== null) patch[key] = Number(op[key])
  }
  if (op.mirror !== undefined) patch.mirror = Boolean(op.mirror)
  if (!Object.keys(patch).length) return doc
  return updateInstance(doc, id, patch)
}

function withParams(doc, id, params, entry) {
  const defaults = Object.fromEntries((entry?.params ?? []).map((p) => [p.name, p.default]))
  for (const [name, value] of Object.entries(params ?? {})) {
    if (entry && !(name in defaults)) throw new Error(`${entry.name} has no parameter ${JSON.stringify(name)}; see describe_component`)
    doc = setParam(doc, id, name, value, defaults[name])
  }
  return doc
}

/** What get_app_state answers: the page, the Design tab's design, a running tour and the other busy chats. */
function appState(ctx) {
  const tour = ctx.tutorials?.tour
  return {
    page: ctx.pathname,
    design_tab_design: designSummary(loadLayoutDoc()),
    ...(tour && !tour.finished ? { guided_tutorial_running: tour.id } : {}),
    // Other chats of this tab share the design and the settings, so the model re-reads before changing them.
    ...(ctx.otherChats?.length ? { other_chats_working: ctx.otherChats } : {}),
  }
}

async function openTutorial(input, ctx) {
  const tutorials = ctx.tutorials
  const registry = tutorials?.registry ?? (await tutorials?.loadRegistry?.().catch(() => null))
  if (!registry?.byId?.has(input.id)) return { ok: false, error: `No tutorial ${JSON.stringify(input.id)}; use find_tutorials.` }
  if (input.mode === 'guide') tutorials.startTour(input.id)
  else tutorials.showTutorial(input.id)
  return { ok: true, opened: input.id, mode: input.mode ?? 'read' }
}

/**
 * The edit_design tool: apply the operations, build the result, and keep it.
 *
 * A document the backend refuses outright (HTTP 400) is not stored. Any other build error is reported with the kept
 * edit.
 */
async function editDesign(input, ctx) {
  const before = loadLayoutDoc()
  const beforeRaw = snapshot(DOC_KEY)
  const { doc, notes } = await applyOperations(before, input.operations)
  let build
  try {
    build = buildSummary(await api.layout.build(doc))
  } catch (e) {
    if (/^400\b/.test(e.message)) return { ok: false, error: `The design was not changed: ${e.message.replace(/^400 /, '')}` }
    build = { error: e.message }
  }
  storeDesign(doc)
  ctx.onEdit?.(editRecord(input.summary, DOC_KEY, beforeRaw))
  return { ok: true, notes, design: designSummary(doc), build }
}

/**
 * Run one of the assistant's browser-side tools.
 *
 * @param {string} name The tool's name.
 * @param {object} input The tool's input, as the model gave it.
 * @param {object} ctx { navigate, pathname, tutorials, otherChats, onEdit(record) }. `onEdit` lists a change of the
 *   user's work under the chat with an Undo; the record (edits.js) holds the storage key and what it held before and
 *   after.
 * @returns {Promise<object>} What goes back to the model.
 * @throws {Error} For an unknown tool, or an input the tool cannot use.
 */
export async function runClientTool(name, input, ctx) {
  // the app asks before every costly tool, whoever calls it; the text ends with the exact arguments (backend mcp.py)
  if (name === 'approve_tool') {
    return { approved: window.confirm(`${input.agent_label || input.agent || 'The assistant'} wants to:\n\n${input.text}\n\nAllow it?`) }
  }
  switch (name) {
    case 'get_app_state':
      return appState(ctx)
    case 'navigate':
      ctx.navigate(input.page)
      return { ok: true, page: input.page }
    case 'open_tutorial':
      return openTutorial(input, ctx)
    case 'edit_design':
      return editDesign(input, ctx)
    case 'get_sim_settings':
      return getSimSettings(input)
    case 'set_sim_settings':
      return setSimSettings(input, ctx.onEdit)
    case 'start_simulation':
      return startSimulation(input)
    case 'palace_bundle':
      return palaceBundle(input)
    case 'palace_run_local':
      return palaceRunLocal(input)
    default:
      if (Object.hasOwn(HPC, name)) return HPC[name](input)
      throw new Error(`Unknown tool ${name}`)
  }
}

const HPC = {
  hpc_status: hpcStatus,
  hpc_queue: hpcQueue,
  hpc_jobs: hpcJobs,
  hpc_job_log: hpcJobLog,
  hpc_submit: hpcSubmit,
  palace_submit: palaceSubmit,
  hpc_run: hpcRun,
  hpc_put: hpcPut,
  hpc_get: hpcGet,
  hpc_cancel: hpcCancel,
  hpc_fetch: hpcFetch,
  hpc_rerun: hpcRerun,
}
