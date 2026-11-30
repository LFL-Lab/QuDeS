// Where the isolated e2e backend keeps its scratch folders (not a spec: no .spec.js suffix). playwright.config.js
// starts that backend with these folders, and a spec that has to put a file where the backend reads it (a DRC rule
// deck) finds the folder here. Paths are relative to frontend/, the folder Playwright runs in.
import path from 'node:path'

// inside the app's own user_data (ignored by git), so it stays in the app folder
export const SCRATCH = path.resolve('..', 'user_data', 'e2e')
export const isolated = !!process.env.E2E_ISOLATED
export const API_PORT = Number(process.env.E2E_API_PORT || 8867)

// The isolated backend's DRC vault ($QUDES_DRC_VAULT): a scratch copy, never the app's own vault.
export const drcVaultDir = (port = API_PORT) => path.join(SCRATCH, `drc-vault-${port}`)
