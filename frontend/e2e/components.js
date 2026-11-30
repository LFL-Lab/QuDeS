import fs from 'node:fs'
import path from 'node:path'

// The isolated e2e backend gets a scratch components folder (QUDES_SKETCH_DIR), so specs never write into the app's own
// custom_components. The app ships no bump or hardstop shape (backend/services/layout/fixture_parts.py): until a user draws
// IndiumBump / HardStop in the Component Builder, the Design tab uses the sizes typed in the Chip stack panel. A shape left
// in the scratch folder by an earlier run is removed before every run, so every spec and tutorial starts as an installed app.
export const FIXTURE_PARTS = ['IndiumBump', 'HardStop']

/** `dir` (the scratch components folder) with its designs/ folder and no fixture part files in it; returns `dir`. */
export function seedComponents(dir) {
  const designs = path.join(dir, 'designs')
  fs.mkdirSync(designs, { recursive: true })
  for (const name of FIXTURE_PARTS) fs.rmSync(path.join(designs, `${name}.sketch.json`), { force: true })
  return dir
}
