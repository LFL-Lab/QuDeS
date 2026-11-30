// Module-level singleton that survives the Design page unmounting on route navigation (React Router unmounts route
// components).
//
// The loaded design itself is not persisted to storage. It can be megabytes, and the backend keeps the current one
// anyway (GET /api/design/current on a fresh page load). Only the viewer's layer toggles and the simulation-settings
// tab state are mirrored into localStorage. The settings themselves are in sim/simSettings.js.
import { onChanged } from '../workspace/workspace.js'

const STORAGE_KEY = 'ansysSim.designViewer.v1'

/** Which layers the design viewer shows until the user toggles them. */
export const DEFAULT_VISIBILITY = {
  ground: true,
  metal: true,
  cutouts: false,
  junctions: true,
  helpers: false,
  chips: true,
  bumps: true, // a chip stack's bumps and hardstops
  underbumps: true, // the UBM square under each bump (a merged group's rectangle)
  hiddenLayers: [],
}

function loadPersisted() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

const persisted = loadPersisted()

const designState = {
  result: null,
  selected: null,
  selectedComps: [],
  selectedShapes: [],
  selectedPortObjs: [], // Port mode: 'port:<id>' or 'jj:<id>'
  exportGds: false, // File > Export GDS asked Simulate to write the GDS once
  mode: 'component', // 'component' (Object), 'metal', 'gap', 'portobj' (Port), 'measure', ...
  visibility: { ...DEFAULT_VISIBILITY, ...persisted.visibility },
  simTab: typeof persisted.simTab === 'string' ? persisted.simTab : 'model',
  simCollapsed: persisted.simCollapsed === true,
}

/** Saves the layer toggles and the simulation-settings tab state to localStorage. */
export function persistDesignState() {
  try {
    const { visibility, simTab, simCollapsed } = designState
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ visibility, simTab, simCollapsed }))
  } catch {
    // Storage is unavailable (private mode and the like), so the toggles just do not persist.
  }
}

export default designState

// A connected browser tab loaded or edited the design in Simulate, so what is kept here is stale and the page fetches
// it again.
onChanged('design', () => {
  designState.result = null
})
