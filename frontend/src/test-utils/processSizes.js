// Illustrative process thicknesses for the tests: the app has none of its own (Simulate's substrate thickness and a 3D-solid
// metal layer's thickness are the user's). Made-up numbers for exercising the code, not a process's values.
import { SETTINGS_VERSION } from '../sim/simSettings.js'
import { METAL_NM, SUBSTRATE_UM } from './processNumbers.js'

export { METAL_NM, SUBSTRATE_UM }

/** Settings with the thicknesses typed: the substrate's and every layer row's that is a 3D solid without one. */
export function withThickness(settings) {
  const m = settings.model
  return {
    ...settings,
    model: {
      ...m,
      substrate_thickness: m.substrate_thickness === '' ? SUBSTRATE_UM : m.substrate_thickness,
      layers: (m.layers || []).map((r) => (r.model !== 'sheet' && (r.thickness === '' || r.thickness == null) ? { ...r, thickness: METAL_NM } : r)),
    },
  }
}

/**
 * What a user types before building: the substrate's and each layer's thickness, stored as the Simulate settings of
 * `scriptPath` (the page then loads them). `layers`: the design's GDS layers; `model`: more model values to store. Settings
 * already stored for the script are left as they are.
 */
export function storeThickness(scriptPath, layers = [1], model = {}) {
  if (localStorage.getItem(`ansysSim.simSettings.v1:${scriptPath}`)) return
  const settings = {
    model: { substrate_thickness: SUBSTRATE_UM, layers: layers.map((l) => ({ key: String(l), layer: l, thickness: METAL_NM })), ...model },
  }
  localStorage.setItem(`ansysSim.simSettings.v1:${scriptPath}`, JSON.stringify({ version: SETTINGS_VERSION, settings }))
}
