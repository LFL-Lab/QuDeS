// Domain thesaurus: groups of words and phrases that mean "the same thing" for this app.
//
// A user describing a problem rarely uses the words of the tutorial that fixes it ("my job sits there forever" versus
// "Check how busy the queue is"). Each group below is a concept. When any of its words or phrases appears in a query
// or in a tutorial's text, the concept is present, and the search matches queries to tutorials through shared
// concepts as well as shared words. Single words are matched on their stem ("meshing" is "mesh"), and phrases on
// consecutive stems of all their words, function words included, so "log in" and "log out" stay different.
//
// There are two kinds of groups:
//   things    parts of the app and of the physics (mesh, port, junction, queue, ...)
//   symptoms  how people describe trouble (stuck, slow, greyed out, missing, wrong, ...)
//
// Keep groups tight, because a word in two groups links unrelated tutorials. Add words here whenever the search
// benchmark (search/engine.test.js) shows a phrasing that is not understood.
import { allStems, core } from './text.js'

/** The concept groups, each { id, terms }. */
export const CONCEPTS = [
  // ---------------------------------------------------------------- symptoms
  { id: 'stuck', terms: ['stuck', 'hang', 'hung', 'freeze', 'frozen', 'unresponsive', 'not responding', 'spinning', 'forever', 'never finish', 'never ends', 'endless', 'no progress', 'ages', 'sits there', 'nothing happens', 'does nothing'] },
  { id: 'slow', terms: ['slow', 'sluggish', 'takes long', 'too long', 'long time', 'speed up', 'faster', 'quicker', 'performance', 'hours', 'lag', 'laggy', 'optimise', 'optimize'] },
  { id: 'waiting', terms: ['pending', 'wait', 'queue', 'queued', 'in line', 'ahead of me', 'priority', 'eta', 'start time', 'when will', 'how long until', 'busy', 'crowded'] },
  { id: 'fail', terms: ['crashes', 'crashed', 'blows up', 'throws', 'explodes', 'fail', 'failed', 'failure', 'error', 'crash', 'exception', 'broken', 'bug', 'not working', 'doesnt work', 'does not work', 'wont work', 'cant', 'cannot', 'unable', 'problem', 'issue', 'refuses', 'traceback', 'red message', 'warning', 'invalid', 'rejected'] },
  { id: 'missing', terms: ['missing', 'gone', 'disappeared', 'vanished', 'lost', 'empty', 'blank', 'nothing shows', 'not showing', 'invisible', 'cant see', 'not visible', 'not found', 'absent', 'where did', 'where is', 'where are', 'cannot find', 'cant find', 'hidden'] },
  { id: 'disabled', terms: ['greyed out', 'grayed out', 'grey', 'gray', 'disabled', 'unavailable', 'inactive', 'cant click', 'wont click', 'not clickable', 'locked'] },
  { id: 'wrong', terms: ['wrong', 'incorrect', 'unexpected', 'odd', 'weird', 'strange', 'flipped', 'backwards', 'reversed', 'opposite', 'mirrored', 'upside down', 'not what i expected'] },
  { id: 'undo', terms: ['deleted the wrong', 'go back one step', 'take it back', 'revert the last', 'step back', 'undo', 'revert', 'go back', 'mistake', 'oops', 'restore', 'previous', 'redo', 'take back'] },
  { id: 'save', terms: ['compare with yesterday', 'how things were', 'as it was', 'earlier version', 'previous version', 'save', 'keep', 'store', 'persist', 'remember', 'backup', 'preserve', 'dont lose', 'not lose'] },
  { id: 'delete', terms: ['delete', 'remove', 'erase', 'clear', 'get rid', 'discard', 'trash', 'wipe', 'drop', 'dismiss', 'clean up'] },
  { id: 'rename', terms: ['rename', 'relabel', 'change name', 'new name', 'called'] },
  { id: 'change', terms: ['edit', 'modify', 'change', 'adjust', 'tweak', 'update', 'configure', 'alter', 'customise', 'customize'] },
  { id: 'create', terms: ['add', 'create', 'new', 'place', 'insert', 'put', 'draw', 'make', 'build up', 'set up', 'setup', 'start'] },
  { id: 'copy', terms: ['copy', 'paste', 'clipboard', 'duplicate', 'clone', 'ctrl c', 'ctrl v'] },
  { id: 'open', terms: ['open', 'load', 'import', 'browse', 'pick file', 'choose file', 'file dialog', 'reopen', 'bring in'] },
  { id: 'download', terms: ['to my laptop', 'to my computer', 'to my machine', 'finished data', 'results back', 'copy to my pc', 'bring the data', 'download', 'fetch', 'retrieve', 'get back', 'pull', 'bring back', 'copy back', 'transfer back', 'grab'] },
  { id: 'upload', terms: ['upload', 'send', 'push', 'transfer', 'submit', 'ship'] },
  { id: 'view', terms: ['zoom', 'pan', 'scroll', 'fit', 'navigate', 'camera', 'magnify', 'zoomed', 'move around', 'look around', 'drag the view'] },
  { id: 'select', terms: ['select', 'pick', 'choose', 'click on', 'highlight', 'hover', 'multi select', 'ctrl click', 'selection'] },
  { id: 'measure', terms: ['how far apart', 'distance between', 'how far is', 'gap width', 'how long is', 'length of', 'measure', 'ruler', 'distance', 'dimension', 'how far', 'how big', 'how wide', 'size of'] },
  { id: 'shortcut', terms: ['shortcut', 'hotkey', 'keyboard', 'keystroke', 'key press', 'press key'] },
  { id: 'confirm', terms: ['confirm', 'are you sure', 'popup', 'dialog', 'prompt', 'ask me', 'asked if'] },

  // ---------------------------------------------------------------- the app
  { id: 'theme', terms: ['dark mode', 'light mode', 'theme', 'night mode', 'dark', 'bright', 'eyes', 'contrast', 'colour scheme', 'color scheme', 'appearance', 'white screen', 'too bright', 'black background'] },
  { id: 'navigation', terms: ['sidebar', 'navigate', 'menu', 'home page', 'which page', 'switch page', 'go to', 'where do i start', 'getting started', 'overview', 'tour', 'new user', 'first time', 'beginner'] },
  { id: 'layoutpage', terms: ['design tab', 'design page', 'layout', 'draw chip', 'chip layout', 'schematic', 'floorplan'] },
  { id: 'engine', terms: ['engine', 'qiskit metal', 'metal', 'gdsfactory', 'gdswell', 'devicelayout', 'julia', 'layout tool', 'library', 'pdk'] },
  { id: 'component', terms: ['component', 'qubit', 'transmon', 'resonator', 'pad', 'launchpad', 'launcher', 'coupler', 'object', 'instance', 'cell', 'cpw', 'feedline', 'feed line', 'readout', 'claw'] },
  { id: 'connect', terms: ['snap', 'pin', 'connection', 'connect pins', 'join', 'route', 'wire up', 'waveguide', 'meander', 'link', 'bend', 'attach', 'hook up', 'wirebond'] },
  { id: 'chipsize', terms: ['chip size', 'dimensions', 'substrate size', 'chip width', 'chip height', 'area of chip', 'bigger chip', 'smaller chip'] },
  { id: 'simulatepage', terms: ['simulate tab', 'simulate page', 'script', 'python file', 'import script', 'practice design', 'sample design', 'example design'] },
  { id: 'simulate', terms: ['simulate', 'simulation', 'solve', 'solver', 'analysis', 'run simulation', 'solution'] },
  { id: 'ansys', terms: ['ansys', 'aedt', 'hfss', 'q3d', 'maxwell', 'electronic desktop', 'driven modal', 'eigenmode', 'driven terminal'] },
  { id: 'palace', terms: ['palace', 'meshwell', 'aws', 'apptainer', 'open source solver', 'electrostatic'] },
  { id: 'build', terms: ['send my model to', 'send to ansys', 'push to ansys', 'generate the ansys', 'create the ansys project', 'open in ansys', 'build', 'generate', 'construct', 'make model', 'create project', 'aedt project', 'export to ansys'] },
  { id: 'settings', terms: ['settings', 'parameters', 'options', 'configuration', 'preferences', 'setup tab', 'defaults', 'reset to default'] },
  { id: 'sweep', terms: ['sweep', 'frequency sweep', 'range', 'interpolating', 'discrete', 'band', 'frequencies', 'step size', 'ghz', 'start frequency', 'stop frequency'] },
  { id: 'convergence', terms: ['convergence', 'converge', 'converged', 'passes', 'delta s', 'adaptive', 'tolerance', 'accuracy', 'max passes', 'not converging'] },
  { id: 'sparam', terms: ['s parameter', 's11', 's21', 'sparameter', 'scattering', 'transmission', 'reflection', 'return loss', 'trace', 'touchstone', 'resonance', 'dip', 'db'] },
  { id: 'results', terms: ['result', 'outcome', 'output data', 'plot', 'chart', 'graph', 'curve', 'view results', 'see results'] },
  { id: 'lom', terms: ['frequency of my transmon', 'frequency of the qubit', 'what frequency', 'qubit parameters', 'transmon frequency', 'how anharmonic', 'lom', 'lumped oscillator', 'capacitance matrix', 'chi', 'anharmonicity', 'ej', 'ec', 'hamiltonian', 'dispersive shift', 'modes', 'qubit frequency', 'coupling strength', 'circuit model', 'josephson energy', 'charging energy'] },
  { id: 'states', terms: ['saved state', 'snapshot', 'checkpoint', 'version', 'bookmark', 'preset', 'earlier setup', 'previous setup', 'go back to my'] },

  // ---------------------------------------------------------------- geometry & mesh
  { id: 'mesh', terms: ['refinement rule', 'element sizes', 'smaller elements', 'finer elements', 'tetrahedra', 'triangles', 'how fine', 'too coarse', 'mesh', 'meshing', 'refinement', 'refine', 'coarse', 'fine', 'finer', 'resolution', 'element size', 'density', 'discretization', 'discretisation', 'max length', 'mesh size', 'mesh rule'] },
  { id: 'port', terms: ['port', 'excitation', 'source', 'drive', 'lumped port', 'wave port', 'signal in', 'launch', 'integration line', 'impedance port', '50 ohm', 'termination'] },
  { id: 'junction', terms: ['nonlinear element', 'inductor', 'inductive element', 'josephson element', 'tunnel junction', 'two junctions', 'junction', 'josephson', 'jj', 'squid', 'inductance', 'lj', 'cj', 'nonlinear', 'flux tunable', 'dolan', 'bridge'] },
  { id: 'openend', terms: ['should float', 'leave open', 'unconnected end', 'not shorted', 'end of the line', 'end of my resonator', 'not grounded at the end', 'open end', 'open to ground', 'floating', 'dangling', 'stub', 'end of line', 'end of trace', 'unterminated', 'open circuit'] },
  { id: 'cut', terms: ['cut', 'cutline', 'cut line', 'crop', 'trim', 'slice', 'subset', 'part of the chip', 'partial', 'region', 'smaller', 'section', 'only part', 'half of the chip', 'reduce size', 'smaller model', 'simulation region'] },
  { id: 'ground', terms: ['part of the ground', 'into ground', 'become ground', 'connect to ground plane', 'make it ground', 'ground', 'ground plane', 'merge', 'unite', 'subtract', 'boolean', 'union', 'difference', 'combine shapes', 'cut out', 'fuse'] },
  { id: 'gap', terms: ['gap', 'cutout', 'slot', 'trench', 'etch', 'pocket', 'clearance'] },
  { id: 'layer', terms: ['layer', 'show hide', 'visibility', 'display', 'toggle', 'layers', 'turn off', 'turn on'] },
  { id: 'shape', terms: ['shape', 'polygon', 'metal', 'geometry', 'trace', 'outline', 'rectangle', 'path'] },

  // ---------------------------------------------------------------- cluster
  { id: 'login', terms: ['let me in', 'let me into', 'get in', 'get into', 'access denied', 'locked out', 'wont let me', 'not let me', 'log in', 'login', 'sign in', 'connect to', 'password', 'ssh', 'credentials', 'authenticate', 'passphrase', 'username', 'host key', 'authenticity', 'private key', 'permission denied'] },
  { id: 'logout', terms: ['log out', 'logout', 'disconnect', 'sign out', 'switch account', 'end session'] },
  { id: 'cluster', terms: ['the cloud', 'big computer', 'remote computer', 'compute server', 'supercomputing cluster', 'batch system', 'hpc', 'cluster', 'supercomputer', 'slurm', 'sbatch', 'squeue', 'scancel', 'node', 'partition', 'login node', 'remote', 'server', 'high performance', 'compute', 'supercomputing'] },
  { id: 'job', terms: ['job', 'submission', 'batch', 'scheduled', 'running job', 'job list', 'job id', 'state'] },
  { id: 'memory', terms: ['memory', 'ram', 'out of memory', 'oom', 'mem', 'gigabytes', 'gb'] },
  { id: 'walltime', terms: ['time limit', 'walltime', 'timeout', 'time out', 'timed out', 'duration', 'how many hours', 'run time', 'runtime'] },
  { id: 'cpu', terms: ['cores', 'cpus', 'cpu', 'threads', 'parallel', 'tasks', 'nodes', 'parallelism', 'processes', 'how many cores'] },
  { id: 'log', terms: ['log', 'logs', 'stdout', 'stderr', 'error file', 'output file', 'slurm output', 'why did it fail', 'job output'] },
  { id: 'terminal', terms: ['terminal', 'shell', 'command line', 'console', 'prompt', 'ssh session', 'type commands', 'bash'] },
  { id: 'folder', terms: ['folder', 'directory', 'path', 'location', 'storage', 'scratch', 'home', 'subfolder', 'where do my files', 'file browser'] },
  { id: 'account', terms: ['account', 'allocation', 'billing', 'project account', 'group'] },
  { id: 'script', terms: ['job script', 'sbatch script', 'slurm script', 'preview script', 'batch script', 'script preview'] },
]

/** The ids of concepts that say little on their own because almost every tutorial touches them. They still help, but weigh less. */
export const GENERIC = new Set(['create', 'change', 'select', 'view', 'open', 'save', 'delete', 'wrong', 'fail', 'missing', 'disabled', 'component', 'shape', 'layer', 'settings', 'results', 'job', 'simulate', 'simulatepage', 'navigation', 'states', 'confirm', 'build', 'upload', 'download', 'copy', 'rename', 'layoutpage', 'engine', 'script', 'folder', 'log'])

// The stem-sequence index used for matching: single stems map to concepts, and phrases map to concepts.
const single = new Map() // stem -> Set of concept ids
const phrases = [] // { stems: [...], id }
for (const concept of CONCEPTS) {
  for (const term of concept.terms) {
    const everyStem = allStems(term)
    if (everyStem.length > 1) {
      phrases.push({ stems: everyStem, id: concept.id })
      continue
    }
    const [stem] = core(term)
    if (stem === undefined) continue
    if (!single.has(stem)) single.set(stem, new Set())
    single.get(stem).add(concept.id)
  }
}

/**
 * The concepts present in a text.
 *
 * @param {*} text The text.
 * @returns {Map<string, number>} Each present concept id with how many times it was hit.
 */
export function conceptsOf(text) {
  const hits = new Map()
  const addHit = (id) => hits.set(id, (hits.get(id) || 0) + 1)
  for (const stem of core(text)) for (const id of single.get(stem) || []) addHit(id)
  const stems = allStems(text)
  for (let i = 0; i < stems.length; i++) {
    for (const phrase of phrases) {
      if (phrase.stems.length > stems.length - i) continue
      if (phrase.stems.every((stem, offset) => stems[i + offset] === stem)) addHit(phrase.id)
    }
  }
  return hits
}
