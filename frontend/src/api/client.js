/**
 * Thin fetch wrapper around the FastAPI backend.
 *
 * Every call goes through the same-origin `/api` path. In development vite.config.js proxies it to the backend, and in
 * production the backend serves the built frontend itself, so this module never needs a host name or port.
 *
 * Errors come back as thrown `Error`s whose message is `"<status> <detail>"`. Results the backend reports as a normal
 * outcome (a failed script, a bad schematic value) are returned, not thrown.
 */

import { broadcast, currentWorkspace, isSeparate } from '../workspace/workspace.js'
import { forgetBuild } from '../state/layoutBuildCache.js'
import { DEMO_HEADER } from '../demo/demoMode.js'

// /design calls that change nothing (a file dialog, proposals, saving a named state). They are not announced to the
// other tabs, because each of them would fetch the whole design again.
const DESIGN_READS = /^\/design\/(pick-file|mesh-rules\/propose|ports\/propose|open-ends\/propose|states)$/

// The cluster the HPC calls are for when several are logged in (the HPC page's "Run on" host). It is sent as
// X-QuDeS-Hpc-Host on /hpc and the Palace submit. When empty, the backend uses its connected cluster. A job's own
// actions always go to that job's host.
let hpcHost = ''

/**
 * Sets the cluster that this tab's HPC requests are for.
 *
 * @param {string} host Host name of the cluster. Empty or missing means the backend's connected cluster.
 */
export const setHpcHost = (host) => {
  hpcHost = (host || '').trim()
}

/** The HPC page's "Run on" host in this tab ('' when the page has not set one). The assistant's HPC tools default to it. */
export const getHpcHost = () => hpcHost

/** The X-QuDeS-Hpc-Host header for a request to the HPC routes or the Palace submit, or {} for any other. */
const hpcHeader = (path, host) => {
  const targetHost = host ?? hpcHost
  if (!targetHost) return {}
  if (!path.startsWith('/hpc/') && path !== '/palace/submit-bundle') return {}
  return { 'X-QuDeS-Hpc-Host': targetHost }
}

/** Formats one FastAPI validation error item ({ loc, msg }) as "field.path: message". */
function describeValidationItem(item) {
  if (!item || typeof item !== 'object') return String(item)
  const field = (item.loc ?? []).filter((part) => part !== 'body').join('.')
  const separator = item.loc?.length ? ': ' : ''
  return `${field}${separator}${item.msg ?? JSON.stringify(item)}`
}

/** Turns an error body's detail into readable text, so a 422 never shows as "[object Object]". */
function readableDetail(detail) {
  if (Array.isArray(detail)) return detail.map(describeValidationItem).join('; ')
  if (detail && typeof detail === 'object') return JSON.stringify(detail)
  return detail
}

/** Tells the other tabs about a change, after a successful request. */
function announceChange(path, method) {
  // The connected tabs show the design in Simulate too.
  if (path.startsWith('/design/') && method !== 'GET' && !DESIGN_READS.test(path.split('?')[0])) broadcast('design')
  // A custom component changed in the Component Builder, so the Design tab's kept build may show its old shape.
  if (path.startsWith('/sketch/') && method !== 'GET') forgetBuild()
}

/**
 * Sends one request to the backend.
 *
 * @param {string} path Path below /api, with its query string.
 * @param {object} [options] fetch options, plus `hpcHost` for the cluster an HPC request is for.
 * @returns {Promise<*>} The parsed JSON response, or null for 204.
 * @throws {Error} "<status> <detail>" when the response is not OK.
 */
async function request(path, options = {}) {
  const { hpcHost: host, ...rest } = options
  const response = await fetch(`/api${path}`, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      // A tab kept separate has its own workspace on the backend (see workspace/workspace.js).
      ...(isSeparate() ? { 'X-QuDeS-Workspace': currentWorkspace() } : {}),
      ...hpcHeader(path, host),
      ...rest.headers,
    },
  })
  if (response.ok) announceChange(path, options.method ?? 'GET')
  if (!response.ok) {
    let detail = response.statusText
    // The static demo refuses an action with its own message, which needs no status code in front of it.
    if (response.headers.get(DEMO_HEADER)) {
      throw new Error((await response.json()).detail)
    }
    try {
      const body = await response.json()
      detail = body.detail || body.error || detail
      detail = readableDetail(detail)
    } catch {
      // The response was not JSON: keep the status text.
    }
    throw new Error(`${response.status} ${detail}`)
  }
  if (response.status === 204) return null
  return response.json()
}

/** Sends a POST request, with `body` as JSON when given. `options` adds request options such as hpcHost. */
function post(path, body, options = {}) {
  const init = body === undefined ? { method: 'POST' } : { method: 'POST', body: JSON.stringify(body) }
  return request(path, { ...init, ...options })
}

/**
 * Runs one scqubits analysis of the Schematic tab.
 *
 * `target` is the subsystem the analysis is about (null for the whole system). Resolves to { ok: true, ... } or
 * { ok: false, error, component }.
 */
function scqAnalysis(name, doc, target, options) {
  return post(`/schematic/scq/${name}`, { doc, target, options, run: currentRun ?? undefined })
}

// A Schematic analysis's run id names it for Stop, so a Stop that reaches the backend before the analysis has started
// still stops it. Without a run id the request leaves `run` out and the backend uses its default (None).
let currentRun = null
let runCount = 0

/**
 * Makes a new run id for a Schematic analysis.
 *
 * @param {string} engine The schematic engine ('skrf', 'jc' or 'scq').
 * @returns {string} An id unique within this page.
 */
export const newRunId = (engine) => `${engine}-${Date.now().toString(36)}-${(runCount += 1)}`

/**
 * Calls `fn` with `run` as the run id of the scqubits requests it makes synchronously.
 *
 * The scqubits tabs make their requests inside withRun (see hooks/useScqAnalysis.js).
 *
 * @param {string|null} run The run id, from newRunId.
 * @param {Function} fn Makes the request.
 * @returns {*} Whatever `fn` returns.
 */
export function withRun(run, fn) {
  const before = currentRun
  currentRun = run
  try {
    return fn()
  } finally {
    currentRun = before
  }
}

/** Query string with a Palace results folder as its first parameter. */
const P = (path) => `?path=${encodeURIComponent(path)}`

/** Body of a Schematic Stop request: one run, a list of runs, or null for every run in progress. */
const stopBody = (run) => JSON.stringify(Array.isArray(run) ? { runs: run } : { run: run ?? null })

/**
 * Opens a native file or folder dialog on the backend machine.
 *
 * `initialDir` is where the dialog opens (none: the dialog's own default). `extra` holds further request fields after
 * initial_dir, such as a save dialog's suggested name.
 */
function pickDialog(path, initialDir, extra = {}) {
  return post(path, { initial_dir: initialDir || null, ...extra })
}

/** Save, list and open calls for a Schematic engine's files in the schematics folder (or `directory`). */
function schematicFiles(engine) {
  return {
    save: (doc, directory = null) => post(`/schematic/${engine}/save`, { doc, directory }),
    documents: (directory = null) => request(`/schematic/${engine}/documents${directory ? `?directory=${encodeURIComponent(directory)}` : ''}`),
    openDocument: (path) => post(`/schematic/${engine}/documents/open`, { path }),
  }
}

/**
 * Every backend call, grouped by page or service.
 *
 * Each method returns a promise of the parsed JSON response (null for 204).
 */
export const api = {
  health: () => request('/health'),
  info: () => request('/info'),
  // What the backend's OS lets the app do: { os, machine, aedt_supported, aedt_note, palace_via_wsl }.
  platform: () => request('/platform'),

  design: {
    // A native "Open file" dialog on the backend machine. Resolves to { path }, with path null when canceled.
    pickFile: () => post('/design/pick-file'),
    // Path of the bundled practice chip (backend/samples/practice_chip.py), for the tutorials.
    sample: () => request('/design/sample'),
    // Runs the script on the server, which takes seconds to minutes. A script failure is a normal result
    // ({ ok: false, error, traceback, log }), not a throw.
    load: (path) => post('/design/load', { path }),
    current: () => request('/design/current'),
    clear: () => post('/design/clear'),
    // Boolean edits on the loaded geometry. The server keeps the undo and redo history. For subtract, ids[0] is the
    // target and the rest are tools.
    boolean: (op, ids, keepTools = false) =>
      post('/design/boolean', { op, ids, keep_tools: keepTools }),
    // Simulate only part of the chip. null means the full chip (services/region.py).
    setRegion: (region) => post('/design/region', { region }),
    undo: () => post('/design/undo'),
    // Fine-mesh rules (services/mesh_rules.py): the full list, and a proposal.
    setMeshRules: (rules) => post('/design/mesh-rules', { rules }),
    // Rules for the selected shapes (Metal or Gap, by shape id) or, in Port mode, for port objects ([[type, id], ...]).
    proposeMeshRule: (shapeIds, objects = []) =>
      post('/design/mesh-rules/propose', { shape_ids: shapeIds, objects }),
    // Driven-modal ports (services/ports.py): the full list, and a proposal from an edge.
    setPorts: (ports) => post('/design/ports', { ports }),
    proposePort: (kind, edge, at, layer, source) =>
      post('/design/ports/propose', { kind, edge, at, layer, source }),
    // Open-end ground cutouts (services/open_ends.py): the full list, and a proposal.
    setOpenEnds: (ends) => post('/design/open-ends', { ends }),
    proposeOpenEnd: (edge, layer) =>
      post('/design/open-ends/propose', { edge, layer }),
    // Drawn junction wires and points (services/junctions.py), as full lists. `circuits` is the full list of junction
    // circuits and is optional. When it is left out, the backend keeps the circuits it has.
    setJunctions: (wires, points, circuits) =>
      post('/design/junctions', { wires, points, circuits }),
    // A junction-circuit template placed from a click in a metal gap, in design units.
    fitCircuit: (template, at, angle, settings = {}, layer = null) =>
      post('/design/junction-circuits/fit', { template, at, angle, settings, layer }),
    redo: () => post('/design/redo'),
    // Saved states (services/design_states.py): named snapshots of the design setup and simulation settings, kept next
    // to the script rather than in the cache.
    listStates: () => request('/design/states'),
    saveState: (name, settings, note = '') =>
      post('/design/states', { name, note, settings }),
    loadState: (id) => post(`/design/states/${encodeURIComponent(id)}/load`),
    deleteState: (id) => request(`/design/states/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  },

  // Ansys build. The geometry always comes from the backend's current (edited) design, so only normalized settings are
  // sent.
  sim: {
    exportGds: (settings) => post('/sim/export-gds', { settings }),
    // What a Q2D build cuts along the cross-section line: substrates (one per chip of a stack), layers, conductors.
    crossSection: (settings) => post('/sim/cross-section', { settings }),
    // The 3D model a build makes: substrate, vacuum box, each layer's metal and the ports (um).
    scene: (settings) => post('/sim/scene', { settings }),
    // The native "save as" dialog (kind "gds" for Export GDS). Resolves to { path, directory, name }, or
    // { path: null } when canceled.
    pickAedtSave: (settings, kind = 'aedt') => post('/sim/pick-aedt-save', { settings, kind }),
    // Where a build saves the AEDT project without a dialog, from the settings' project folder and name.
    aedtPath: (settings) => post('/sim/aedt-path', { settings }),
    // What saving over a file would do: { exists, changed, results }, comparing the file with what would be written.
    saveCheck: (settings, kind, path) => post('/sim/save-check', { settings, kind, path }),
    startJob: (settings, run) => post('/sim/jobs', { settings, run }),
    currentJob: (since = 0) => request(`/sim/jobs/current?since=${since}`),
    job: (id, since = 0) => request(`/sim/jobs/${id}?since=${since}`),
    cancel: (id) => post(`/sim/jobs/${id}/cancel`),
    deleteProject: (settings, dryRun = false) =>
      post('/sim/delete-project', { settings, dry_run: dryRun }),
    reveal: (path) => post('/sim/reveal', { path }),
  },

  // Schematic tab (services/schematic/). Three independent engines, each with its own element library, documents and
  // analyses: skrf (scikit-rf circuits), jc (JosephsonCircuits.jl harmonic balance) and scq (scqubits circuits,
  // qubits, oscillators and couplings). Each engine refuses the documents of the others. A problem in the schematic,
  // such as a bad value or a missing port, is a normal result { ok: false, error, component }. Only unusable requests
  // are HTTP errors.
  schematic: {
    skrf: {
      catalog: () => request('/schematic/skrf/catalog'),
      // S-parameters of the ports over the document's sweep.
      solve: (doc, run = null) => post('/schematic/skrf/solve', { doc, run: run ?? undefined }),
      // The circuit as a transmon coupled to oscillators (every mode below f_stop, GHz), its scqubits document and
      // what scqubits finds: { ej_ghz, ec_ghz, oscillators, scq_doc, summary: { f01_ghz, alpha_mhz, oscillators } }.
      qubit: (doc, component, fStopGhz = null, run = null) =>
        post('/schematic/skrf/qubit', { doc, component, f_stop_ghz: fStopGhz, run: run ?? undefined }),
      // Modes of the circuit seen across one Josephson junction or SQUID, optionally within f_start..f_stop (GHz).
      modes: (doc, component, fStartGhz = null, fStopGhz = null, run = null) =>
        post('/schematic/skrf/modes', { doc, component, f_start_ghz: fStartGhz, f_stop_ghz: fStopGhz, run: run ?? undefined }),
      // Harmonic balance of one junction in the circuit (services/schematic/skrf/hb.py). `body` holds component,
      // analysis ('drive' | 'pumped'), port, signal_port, pump_ghz, power_dbm, dc_ua, freq { start, stop, points },
      // sweep { var ('power' | 'dc' | 'none'), start, stop, points }, harmonics, sidebands and direction
      // ('up' | 'down' | 'both').
      hb: (doc, body, run = null) => post('/schematic/skrf/hb', { doc, ...body, run: run ?? undefined }),
      // A native dialog for a Touchstone file. Resolves to { path, name, nports, points, f_start_ghz, f_stop_ghz },
      // with path null when canceled.
      pickTouchstone: (initialDir) => pickDialog('/schematic/skrf/pick-touchstone', initialDir),
      touchstone: (path) => post('/schematic/skrf/touchstone', { path }),
      // Stops solves and mode searches, which then answer { ok: false, stopped: true }. `run` is the run (or list of
      // runs) to stop, including one that has not started yet. Without it, every run in progress stops.
      stop: (run = null) => request('/schematic/skrf/stop', { method: 'POST', body: stopBody(run) }),
      // Fits one resonance of a trace (services/schematic/skrf/resfit.py). `body` holds f_ghz, s_re, s_im, method
      // ('circle' | 'magnitude' | 'conformal'), kind ('notch' | 'reflection') and optional center_ghz and width_ghz.
      // Resolves to { ok, fr, ql, qc, phi, qi, errors, ... }.
      fit: (body) => post('/schematic/skrf/fit', body),
      // <name>.skrf.schematic.json in the schematics folder. Files named <name>.schematic.json are listed as well.
      ...schematicFiles('skrf'),
    },
    jc: {
      catalog: () => request('/schematic/jc/catalog'),
      // Harmonic balance with JosephsonCircuits.jl, which needs Julia. status gives { available, version, note }.
      // solve gives the S-parameters (signal, idler or conversion, quantum efficiency, pump drive), and pumpSweep
      // sweeps one pump tone's power.
      status: () => request('/schematic/jc/status'),
      solve: (doc, run = null) => post('/schematic/jc/solve', { doc, run: run ?? undefined }),
      pumpSweep: (doc, { startDbm, stopDbm, points, signalGhz = null, tone = 1 }, run = null) =>
        post('/schematic/jc/pump-sweep', { doc, start_dbm: startDbm, stop_dbm: stopDbm, points, signal_ghz: signalGhz, tone, run: run ?? undefined }),
      // Stops the run in progress, which answers { ok: false, stopped: true }. The Julia process is ended and the next
      // run starts it again.
      stop: (run = null) => request('/schematic/jc/stop', { method: 'POST', body: stopBody(run) }),
      // <name>.jc.schematic.json in the schematics folder.
      ...schematicFiles('jc'),
    },
    scq: {
      catalog: () => request('/schematic/scq/catalog'),
      // Versions of scqubits and qutip, and the settings in force.
      about: () => request('/schematic/scq/about'),
      // Unit helper. kind is 'frequency' (unit GHz, MHz, kHz, Hz, K, eV, ns or rad/ns), 'capacitance', 'inductance',
      // 'current', 'EC', 'EL' or 'EJ'.
      convert: (kind, value, unit = 'GHz') => post('/schematic/scq/convert', { kind, value, unit }),
      // The subsystems, operators and sweepable parameters of the document, for the analysis panel's lists.
      describe: (doc) => scqAnalysis('describe', doc, null, {}),
      // options { evals, labeling }: levels, plus bare labels and dispersive coefficients for the whole system.
      spectrum: (doc, target = null, options = {}) => scqAnalysis('spectrum', doc, target, options),
      // options { operator, evals, labeling }: matrix elements between eigenstates.
      matrix: (doc, target = null, options = {}) => scqAnalysis('matrix', doc, target, options),
      // options { which: [0, 1], mode, basis, grid: { min, max, points }, variables }: 1D curves or a 2D map.
      wavefunction: (doc, target = null, options = {}) => scqAnalysis('wavefunction', doc, target, options),
      potential: (doc, target = null, options = {}) => scqAnalysis('potential', doc, target, options),
      // options { kind: 'spectrum' | 'map' | 'matelem' | 'dispersion' | 'transitions', params: [{ id, start, stop,
      // points }], ... }.
      sweep: (doc, target = null, options = {}) => scqAnalysis('sweep', doc, target, options),
      // options { list: true } gives the channels, { channels: [{ name, params }], levels, total } gives T1 and Tphi,
      // and { params } sweeps against a parameter.
      coherence: (doc, target = null, options = {}) => scqAnalysis('coherence', doc, target, options),
      // Symbolic Hamiltonian, Lagrangian and variable transformation of a circuit, or the formula of a block.
      hamiltonian: (doc, target = null) => scqAnalysis('hamiltonian', doc, target, {}),
      // Stops the analyses in progress, which answer { ok: false, stopped: true }.
      stop: (run = null) => request('/schematic/scq/stop', { method: 'POST', body: stopBody(run) }),
      // <name>.scq.schematic.json in the schematics folder.
      ...schematicFiles('scq'),
    },
  },

  // Design tab (services/layout/). Builds a layout from placed components and pin-to-pin connections with Qiskit
  // Metal, gdswell, gdsfactory or DeviceLayout.jl. Build errors are HTTP errors (400 bad document, 409 tool unavailable,
  // 502 engine failure). A single bad instance or connection comes back in the result.
  layout: {
    groundCorners: (doc, chip, radius, within = null) => post('/layout/ground_corners', { doc, chip, radius, within }),
    tools: (refresh = false) => request(`/layout/tools${refresh ? '?refresh=true' : ''}`),
    library: (tool) => request(`/layout/library/${encodeURIComponent(tool)}`),
    // A library component's palette picture: { ok, key, view, metal, gap } (SVG paths) or { ok: false, error }. `key`
    // is the one the library gave (`thumb`), so the browser keeps the answer until the component's file changes.
    thumbnail: (tool, name, key = null) =>
      request(`/layout/thumbnail/${encodeURIComponent(tool)}/${encodeURIComponent(name)}${key ? `?key=${encodeURIComponent(key)}` : ''}`),
    // The shapes of a stack's bumps and hardstops, from their Component Builder files (IndiumBump, HardStop).
    stackParts: () => request('/layout/stack-parts'),
    build: (doc) => post('/layout/build', { doc }),
    // Drag handles for one component's numeric parameters: which edge each moves, and how far per unit. `pose` is where
    // the component really is ({ x, y, rotation, mirror }) when a snap placed it. `instance` may be a route
    // ('<connection id>_route'). `poses` is where the build put every component, so an end on a route that leaves the
    // component is measured with the route and its far end in place.
    rulerParams: (doc, instance, points, pose = null, axis = null, poses = null) =>
      post('/layout/ruler_params', { doc, instance, points, pose, ...(axis ? { axis } : {}), ...(poses ? { poses } : {}) }),
    // Splits the imported bodies (imported_polygons) that the line `points` ([[x, y], ...] in mm, in the frame of
    // `chip`, null for a single chip) separates into one component per piece. Resolves to
    // { doc, split: [ids], new: [ids], message }.
    splitBody: (doc, points, chip = null) =>
      post('/layout/split_body', { doc, points, chip }),
    sensitivity: (doc, instance, pose = null) =>
      post('/layout/sensitivity', { doc, instance, pose }),
    // Writes <name>.py (what Simulate loads) and <name>.design.json (to reopen). Resolves to
    // { script_path, document_path }.
    save: (doc, directory = null) => post('/layout/save', { doc, directory }),
    // Deletes a saved design, its .design.json and its scripts. Resolves to { deleted: [path] }.
    deleteDocument: (name, directory = null) => post('/layout/documents/delete', { name, directory }),
    // A design script (Qiskit Metal, gdswell or gdsfactory) as a document to edit: { doc, report }.
    importScript: (path) => post('/layout/import-script', { path }),
    // The native "save as" dialog of the machine running the backend. Resolves to { path, directory, name }, or
    // { path: null } when canceled.
    pickSave: (initialDir = null, name = null) => pickDialog('/layout/pick-save', initialDir, { name: name || null }),
    // Templates are designs to start from, kept with the code (design_templates/).
    templates: () => request('/layout/templates'),
    saveTemplate: (doc, name, overwrite = false) => post('/layout/templates/save', { doc, name, overwrite }),
    openTemplate: (name) => post('/layout/templates/open', { name }),
    deleteTemplate: (name) => post('/layout/templates/delete', { name }),
    documents: () => request('/layout/documents'),
    openDocument: (path) => post('/layout/documents/open', { path }),
  },

  // Component Builder (services/sketch/). Components drawn visually from shapes, named parameters, constraints and
  // pins are saved as a definition plus generated code for their tool. definition.target is a Qiskit Metal class by
  // default, or a gdsfactory or gdswell cell. The component appears under Custom in that tool's library in the Design
  // tab.
  sketch: {
    // The geometry (um) of a definition, with formula problems in `errors`. `params` replaces parameter values.
    evaluate: (definition, params = null) => post('/sketch/evaluate', { definition, params }),
    codegen: (definition) => post('/sketch/codegen', { definition }),
    // previousName is the name the component was opened under, when it is being renamed.
    save: (definition, previousName = null) =>
      post('/sketch/save', { definition, previous_name: previousName }),
    list: () => request('/sketch/list'),
    // A new definition drawn like a library component of a Design-tab tool, built with `params`:
    // { definition, warnings }.
    fromLibrary: (tool, component, params = {}) =>
      post('/sketch/from-library', { tool, component, params }),
    get: (name) => request(`/sketch/${encodeURIComponent(name)}`),
    remove: (name) => request(`/sketch/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    // The saved code of a component: { source, path, exists, edited }. writeCode saves code written by hand, or with
    // source null generates it again.
    code: (name, target) => request(`/sketch/${encodeURIComponent(name)}/code?target=${encodeURIComponent(target)}`),
    writeCode: (name, target, source) => request(`/sketch/${encodeURIComponent(name)}/code`, { method: 'PUT', body: JSON.stringify({ target, source }) }),
  },

  // HPC: one SSH login per cluster, several at once, and Slurm jobs. The terminal is the WebSocket
  // /api/hpc/terminal?host=.
  hpc: {
    status: (host) => request('/hpc/status', { hpcHost: host }),
    // Every cluster logged in to, or tried: [{ state, message, host, user }].
    sessions: () => request('/hpc/sessions'),
    // The site's settings of the cluster on `host` (the first cluster when none is given), with its list of clusters.
    config: (host = '') => request('/hpc/config' + (host ? `?host=${encodeURIComponent(host)}` : '')),
    aedtSetups: (path) => request(`/hpc/aedt-setups?path=${encodeURIComponent(path)}`),
    pickAedt: (initialDir) => pickDialog('/hpc/pick-aedt', initialDir),
    userInfo: (host) => request('/hpc/user-info', { hpcHost: host }),
    // The nodes of these partitions as the cluster describes them now: { nodes: [{ name, arch, cpus, gpus, ... }] }.
    nodes: (partitions) => request(`/hpc/nodes?partitions=${encodeURIComponent(partitions.join(','))}`),
    accountUsage: (accounts) => request(`/hpc/account-usage?accounts=${encodeURIComponent(accounts.join(','))}`),
    queue: (partition, cpus = 1, host) => request(`/hpc/queue?partition=${encodeURIComponent(partition)}&cpus=${cpus}`, { hpcHost: host }),
    // One finite command on the cluster (bash -lc): its exit code and the last `lines` lines of each stream.
    run: (req, host) => post('/hpc/run', req, { hpcHost: host }),
    // SFTP over the login: {local, remote} up, {remote, local, exclude} down.
    put: (req, host) => post('/hpc/files/put', req, { hpcHost: host }),
    get: (req, host) => post('/hpc/files/get', req, { hpcHost: host }),
    ls: (path) => request(`/hpc/ls?path=${encodeURIComponent(path || '')}`),
    mkdir: (parent, name) => post('/hpc/mkdir', { parent, name }),
    connect: (opts) => post('/hpc/connect', opts),
    disconnect: (host) => post('/hpc/disconnect', undefined, { hpcHost: host }),
    // Closes another terminal tab's shell on the login to `host`.
    closeShell: (host, id) => request(`/hpc/shells/${encodeURIComponent(id)}`, { method: 'DELETE', hpcHost: host }),
    script: (aedtName, slurm) => post('/hpc/script', { aedt_name: aedtName, slurm }),
    jobs: (refresh = false) => request(`/hpc/jobs${refresh ? '?refresh=true' : ''}`),
    submit: (req, host) => post('/hpc/jobs', req, { hpcHost: host }),
    cancel: (id) => post(`/hpc/jobs/${id}/cancel`),
    rerun: (id, slurm = null) => post(`/hpc/jobs/${id}/rerun`, { slurm }),
    memory: (id) => request(`/hpc/jobs/${id}/memory`),
    resweep: (id, design, setup, sweep, slurm = null) =>
      post(`/hpc/jobs/${id}/resweep`, { design, setup, sweep, slurm }),
    fetchInfo: (id, destDir = null) =>
      request(`/hpc/jobs/${id}/fetch-info${destDir ? `?dest_dir=${encodeURIComponent(destDir)}` : ''}`),
    cancelFetch: (id) => post(`/hpc/jobs/${id}/fetch/cancel`),
    fetch: (id, destDir = null) =>
      post(`/hpc/jobs/${id}/fetch`, { dest_dir: destDir || null }),
    pickFolder: (initialDir) => pickDialog('/hpc/pick-folder', initialDir),
    log: (id, lines) => request(`/hpc/jobs/${id}/log${lines ? `?lines=${lines}` : ''}`),
    forget: (id) => request(`/hpc/jobs/${id}`, { method: 'DELETE' }),
  },

  // Palace on the HPC. The Simulate page writes the upload bundle and the HPC page submits it. The jobs themselves are
  // HPC jobs (api.hpc.jobs, cancel, fetch and so on).
  palace: {
    bundle: (settings) => post('/palace/bundle', { settings }),
    script: (slurm) => post('/palace/script', { slurm }),
    // What a bundle folder holds: { kind, mesh: { prebuilt, mesher }, signals, ports, solver, files }.
    bundleInfo: (dir) => request(`/palace/bundle-info?dir=${encodeURIComponent(dir)}`),
    submitBundle: (req, host) => post('/palace/submit-bundle', req, { hpcHost: host }),
    // The same bundle run on this computer, with the local Palace (through WSL on Windows).
    localAvailable: () => request('/palace/local/available'),
    localStart: (settings) => post('/palace/local/start', { settings }),
    localStatus: () => request('/palace/local/status'),
    localCancel: () => post('/palace/local/cancel'),
    // A job's results, final mesh and saved fields, for the Palace side of the Results page. `path` is its bundle or
    // results folder.
    results: (path) => request(`/palace/results${P(path)}`),
    resultsLast: () => request('/palace/results/last'),
    resultsMeshInfo: (path) => request(`/palace/results/mesh/info${P(path)}`),
    resultsMeshSurface: (path, name) => request(`/palace/results/mesh/surface${P(path)}&name=${encodeURIComponent(name)}`),
    resultsMeshSection: (path, axis, pos, groups) =>
      request(`/palace/results/mesh/section${P(path)}&axis=${axis}&pos=${pos}&groups=${encodeURIComponent(groups.join(','))}`),
    resultsFieldsInfo: (path) => request(`/palace/results/fields/info${P(path)}`),
    resultsFieldsSurface: (path, cycle, quantity, groups) =>
      request(`/palace/results/fields/surface${P(path)}&cycle=${cycle}&quantity=${encodeURIComponent(quantity)}&groups=${encodeURIComponent(groups.join(','))}`),
    resultsFieldsSection: (path, cycle, quantity, axis, pos) =>
      request(`/palace/results/fields/section${P(path)}&cycle=${cycle}&quantity=${encodeURIComponent(quantity)}&axis=${axis}&pos=${pos}`),
  },

  // The Modules page's surface loss modules (backend/api/modules.py): surface (TLS) loss of a CPW or pad pair, either
  // analytic or as a 2D Palace cross-section run here as a background job; the junction-admittance analysis of a
  // Touchstone file; and the quantization and transmon modules.
  modules: {
    meanderChen: (opts) => post('/modules/meander-chen', { opts }),
    surfaceLoss: (opts) => post('/modules/surface-loss/analytic', { opts }),
    palaceAvailable: () => request('/modules/surface-loss/palace/available'),
    palaceStart: (opts) => post('/modules/surface-loss/palace', { opts }),
    palaceStatus: () => request('/modules/surface-loss/palace/status'),
    palaceCancel: () => post('/modules/surface-loss/palace/cancel'),
    pickTouchstone: (initialDir) => pickDialog('/modules/admittance/pick', initialDir),
    touchstone: (path) => post('/modules/admittance/info', { path }),
    analyzeAdmittance: (body) => post('/modules/admittance/analyze', body),
    // The finished simulations in a folder that LOM, EPR and Black-box take (kind: capacitance | eigenmode | driven).
    sourcesDefault: () => request('/modules/sources/default'),
    pickSourceFolder: (initialDir) => pickDialog('/modules/sources/pick-folder', initialDir),
    sources: (folder, kind) => post('/modules/sources', { folder, kind }),
    lomLoad: (path) => post('/modules/lom/load', { path }),
    eprLoad: (path) => post('/modules/epr/load', { path }),
    eprAnalyze: (body) => post('/modules/epr/analyze', body),
    eprAedtSetups: (path) => post('/modules/epr/aedt/setups', { path }),
    eprAedtRun: (body) => post('/modules/epr/aedt/run', body),
    eprAedtJob: (since = 0) => request(`/modules/epr/aedt/job?since=${since}`),
    // Transmon design and coherence (backend/services/transmon): targets to circuit, and a T1 and T2 budget.
    transmonSynthesize: (spec) => post('/modules/transmon/synthesize', { spec }),
    transmonCoherence: (circuit, opts = {}, sweep = true) =>
      post('/modules/transmon/coherence', { circuit, opts, sweep }),
  },

  // Modules > Meander resonator, From the design: a CPW resonator of the loaded design mapped onto L. Chen's coupled-line
  // model, with its cross-sections solved on this computer (services/meander_design).
  meanderDesign: {
    palace: () => request('/meander-design/palace'),
    // `gds` ({ doc_id, cell, roles, strip_um }) reads that cell of a layout open in GDS 4 Fab instead of the Simulate design.
    routes: (gds) => post('/meander-design/routes', gds ? { gds } : undefined),
    preview: (route, gds) => post('/meander-design/preview', { opts: { route }, ...(gds ? { gds } : {}) }),
    estimate: (settings, opts, gds) => post('/meander-design/estimate', { settings, opts, ...(gds ? { gds } : {}) }),
    status: () => request('/meander-design/status'),
    cancel: () => post('/meander-design/cancel'),
  },

  // The cell open in GDS 4 Fab as the input of a module (services/gds_source). `ref` is { doc_id, cell, roles, strip_um }.
  gdsSource: {
    // The cell's layers with the role each gets: { path, cell, roles, layers: [{ key, polygons, area_um2, role }] }.
    layers: (ref) => post('/gds-source/layers', ref),
    // The cell's bodies (nets): { bbox, notes, bodies: [{ name, kind, ground, area_um2, bbox, polygons }] }.
    bodies: (ref) => post('/gds-source/bodies', ref),
  },

  // The Mesh page: the initial mesh of the design, made on this machine (Meshwell), and its viewer. It is independent
  // of any solver; Palace takes the mesh file as its input.
  mesh: {
    start: (settings) => post('/mesh', { settings }),
    status: () => request('/mesh/status'),
    cancel: () => post('/mesh/cancel'),
    // Points the viewer at the mesh of these settings, also one made earlier: { dir, exists, stale, environment, ... }.
    open: (settings) => post('/mesh/open', { settings }),
    info: () => request('/mesh/info'),
    surface: (name) => request(`/mesh/surface?name=${encodeURIComponent(name)}`),
    section: (axis, pos, groups) =>
      request(`/mesh/section?axis=${axis}&pos=${pos}&groups=${encodeURIComponent(groups.join(','))}`),
  },

  // Bug reports and feature requests (sidebar). Files are picked with native dialogs on this computer. The backend keeps
  // every report in a local queue and sends it to GitHub by itself.
  reports: {
    list: () => request('/reports'),
    pickFiles: (initialDir) => pickDialog('/reports/pick-files', initialDir),
    pickFolder: (initialDir) => pickDialog('/reports/pick-folder', initialDir),
    inspect: (paths) => post('/reports/inspect', { paths }),
    create: (report) => post('/reports', report),
    sync: () => post('/reports/sync'),
    preview: (id) => request(`/reports/${encodeURIComponent(id)}/preview`),
    send: (id, fingerprint) => post(`/reports/${encodeURIComponent(id)}/send`, { fingerprint }),
    remove: (id) => request(`/reports/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  },

  // Results: AEDT results exported to files by a background job (non-graphical AEDT), then read natively. The export
  // job is polled and canceled through api.sim.job and api.sim.cancel.
  results: {
    pickFile: (initialDir) => pickDialog('/results/pick-file', initialDir),
    startExport: (aedtPath, opts = {}) =>
      post('/results/export', { aedt_path: aedtPath, ...opts }),
    closeAedt: (aedtPath) => post('/results/close-aedt', { aedt_path: aedtPath }),
    currentExport: (since = 0) => request(`/results/jobs/current?since=${since}`),
    index: (aedtPath) => request(`/results/index?aedt_path=${encodeURIComponent(aedtPath)}`),
    setup: (aedtPath, design, setup) =>
      request(`/results/setup?${new URLSearchParams({ aedt_path: aedtPath, design, setup })}`),
    mesh: (aedtPath, design, setup, object) =>
      request(`/results/mesh?${new URLSearchParams({ aedt_path: aedtPath, design, setup, object })}`),
  },

  // Simulation Tracker (backend/services/tracker). Every run is recorded as unsaved and kept 30 days. Runs saved for a
  // design are kept for good, either whole ('full', every file copied) or as their key results only ('results').
  tracker: {
    designs: () => request('/tracker/designs'),
    pin: (name) => post('/tracker/pin', { name: name || null }),
    runs: (design = null) => request(`/tracker/runs${design ? `?design=${encodeURIComponent(design)}` : ''}`),
    // The last run of these kinds in this tab, which is what a page's "Save simulation results" saves.
    latest: (kinds, job = null) =>
      request(`/tracker/runs/latest?${new URLSearchParams([...[].concat(kinds).map((k) => ['kind', k]), ...(job ? [['job', job]] : [])])}`),
    run: (id) => request(`/tracker/runs/${encodeURIComponent(id)}`),
    removeRun: (id) => request(`/tracker/runs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    snapshot: (sha) => request(`/tracker/snapshots/${encodeURIComponent(sha)}`),
    savePreview: (id) => request(`/tracker/runs/${encodeURIComponent(id)}/save-preview`),
    save: (id, body) => post(`/tracker/runs/${encodeURIComponent(id)}/save`, body),
    saved: (design = null) => request(`/tracker/saved${design ? `?design=${encodeURIComponent(design)}` : ''}`),
    savedOne: (sid) => request(`/tracker/saved/${encodeURIComponent(sid)}`),
    updateSaved: (sid, fields) => request(`/tracker/saved/${encodeURIComponent(sid)}`, { method: 'PATCH', body: JSON.stringify(fields) }),
    removeSaved: (sid) => request(`/tracker/saved/${encodeURIComponent(sid)}`, { method: 'DELETE' }),
    savedFile: (sid, name) => request(`/tracker/saved/${encodeURIComponent(sid)}/snapshot/${encodeURIComponent(name)}`),
  },

  // LOM analysis: post-processing of a saved Q3D capacitance export.
  lom: {
    analyze: (circuit) => post('/lom/analyze', circuit),
  },

  // GDS import (services/gds_import/): recreates a GDS file in Qiskit Metal, gdswell or gdsfactory and checks it against
  // the file. convert starts a background job and resolves to { job }. Poll it with job(id) until its status is done,
  // error or canceled.
  gdsImport: {
    analyze: (path, layers = null, top = null) =>
      post('/gds-import/analyze', { path, layers, top }),
    convert: (req) => post('/gds-import/convert', req),
    job: (id) => request(`/gds-import/jobs/${encodeURIComponent(id)}`),
    cancel: (id) => post(`/gds-import/jobs/${encodeURIComponent(id)}/cancel`),
  },

  // GDS 4 Fab: edits a GDS or OASIS layout (layers, shapes, booleans, cells, layer metadata).
  gdsfab: {
    pickOpen: (initialDir) => pickDialog('/gdsfab/pick-open', initialDir),
    pickSave: (initialDir, name) => pickDialog('/gdsfab/pick-save', initialDir, { name: name || null }),
    create: (name = 'TOP', dbu = 0.001) => post('/gdsfab/new', { name, dbu }),
    open: (path) => post('/gdsfab/open', { path }),
    // A layout still open on the backend, for coming back to the tab.
    describe: (id) => request(`/gdsfab/${id}`),
    // The junction templates and their settings (um), all empty: { name: { label, settings } }.
    junctionTemplates: () => request('/gdsfab/junction-templates'),
    view: (id, cell) => request(`/gdsfab/${id}/view?cell=${encodeURIComponent(cell)}`),
    close: (id) => request(`/gdsfab/${id}`, { method: 'DELETE' }),
    save: (id, path = null) => post(`/gdsfab/${id}/save`, { path }),
    undo: (id) => post(`/gdsfab/${id}/undo`),
    redo: (id) => post(`/gdsfab/${id}/redo`),
    // One call for every edit. `op` is the Doc method (layer_add, boolean, transform, draw, ...) and `args` its
    // arguments.
    op: (id, op, args = {}) => post(`/gdsfab/${id}/op`, { op, args }),
  },

  // The foundry profiles the user added (utils/foundry.js): { foundries: [{ id, label, chip, presets, ... }], errors,
  // folder }.
  foundries: () => request('/foundries'),

  // Design rule checks (the Run DRC button of the Design and GDS 4 Fab tabs). The rules live in the backend.
  drc: {
    rules: () => request('/drc/rules'),
    rulesets: () => request('/drc/rulesets'),
    status: () => request('/drc/status'),
    serviceStart: () => post('/drc/service/start'),
    serviceStop: () => post('/drc/service/stop'),
    serviceUnlock: () => post('/drc/service/unlock'),
    // The DRC rules menu: 'edit', 'passphrase', 'recover' or 'start-over'. Each opens a window that asks for administrator rights.
    serviceRules: (action) => post(`/drc/service/rules/${encodeURIComponent(action)}`),
    checkDoc: (docId, cell, ruleset) => post('/drc/check/doc', { doc_id: docId, cell, ruleset }),
    checkDesign: (design, ruleset) => post('/drc/check/design', { design, ruleset }),
    save: (body) => post('/drc/save', body),
    // A design's DRC history and fix list (backend/services/drc_runs.py). Every check of a saved design is recorded
    // beside it, and the fix list follows its violations from run to run (open, fixed, new).
    // record takes { directory, name, ruleset, result } and resolves to { folder, id, fix_list }.
    record: (body) => post('/drc/record', body),
    history: (directory, name) => request(`/drc/history?${new URLSearchParams({ directory, name })}`),
    fixList: (directory, name, ruleset) => request(`/drc/fixlist?${new URLSearchParams({ directory, name, ruleset })}`),
    restartFixList: (body) => post('/drc/fixlist/restart', body),
    // waive records a finding as waived with a reason ({ directory, name, ruleset, rule, bbox, reason }); the backend
    // refuses it for the assistant. unwaive removes a waiver ({ directory, name, ruleset, waiver }). Both resolve to
    // the fix list.
    waive: (body) => post('/drc/fixlist/waive', body),
    unwaive: (body) => post('/drc/fixlist/unwaive', body),
  },

  // SQuADDS (the Design tab's "From targets" panel): simulated qubit and resonator geometries closest to target
  // parameters.
  squadds: {
    // { downloaded, files, data_dir, download: { state, done_bytes, total_bytes, ... }, worker: { state }, systems,
    // targets, metrics }
    status: () => request('/squadds/status'),
    download: (force = false) => post('/squadds/download', { force }),
    cancelDownload: () => post('/squadds/download/cancel'),
    warm: () => post('/squadds/warm'),
    // { system, targets, num_top, metric, interpolate } resolves to { rows, interpolated, ranges, outside, notes }.
    query: (q) => post('/squadds/query', q),
    // opts { mode: 'add' | 'apply', target, system, chip } resolves to { doc, added | changed, notes }.
    toDesign: (doc, design, opts = {}) => post('/squadds/to-design', { doc, design, ...opts }),
  },

  // The optional tools, set up where each is first needed (backend/api/optional_tools.py): { tools: [{ id, label,
  // for, size, state: 'ready' | 'outdated' | 'missing' }], job: { tool, state, error, log } }.
  optionalTools: {
    status: () => request('/optional-tools'),
    setup: (tool) => post(`/optional-tools/${encodeURIComponent(tool)}/setup`),
  },

  // The optional tutorial pack (backend/api/tutorials.py): the tutorials' media and search model.
  tutorials: {
    pack: {
      // { needed, installed, outdated, pack: { file, version, bytes, url }, job: { state, done, total, error } }
      status: () => request('/tutorials/pack'),
      download: () => post('/tutorials/pack/download'),
      // The browser sends the file's bytes; the backend checks them against the SHA-256 the app wants.
      upload: (file) =>
        request('/tutorials/pack', { method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' } }),
      remove: () => request('/tutorials/pack', { method: 'DELETE' }),
    },
  },

  // QCap (SQuADDS's capacitance network) and its Q3D dataset (backend/api/qcap.py): Modules > QCap capacitance and
  // Capacitance database.
  qcap: {
    // { models: [{ key, name, present, warning, reference, ... }], models_download, dataset: { present, download },
    // worker }
    status: () => request('/qcap/status'),
    download: (what, force = false) => post('/qcap/download', { what, force }),
    cancelDownload: (what) => post('/qcap/download/cancel', { what }),
    // { design, instances, method: 'qcap' | 'qcap-fast', margin_um } (or `gds` instead of `design`: a cell open in
    // GDS 4 Fab, and `instances` its body names) resolves to { nets, matrix_fF, junctions, notes,
    // details: { qcap } }.
    estimate: (body) => post('/qcap/estimate', body),
    families: () => request('/qcap/dataset/families'),
    designs: (q = {}) => {
      const params = new URLSearchParams()
      Object.entries(q).forEach(([key, value]) => {
        if (value !== null && value !== undefined && value !== '') params.set(key, String(value))
      })
      return request(`/qcap/dataset/designs?${params}`)
    },
    design: (id) => request(`/qcap/dataset/design?design_id=${encodeURIComponent(id)}`),
    // { design_id, methods: ['qcap', 'qcap-fast'] } resolves to { nets, q3d, results, vs, notes }.
    compare: (body) => post('/qcap/dataset/compare', body),
  },
}
