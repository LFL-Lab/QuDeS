import fs from 'node:fs'
import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'
import { seedComponents } from './e2e/components.js'
import { API_PORT, SCRATCH, drcVaultDir, isolated } from './e2e/scratch.js'

// Two ways to run the e2e specs (both need a REAL FastAPI backend - see
// e2e/helpers.js for why it must not be the app you are working in):
//
//  1. By hand (the project convention): start Vite on :5174 and the backend on
//     :8767 yourself, then `npm run test:e2e`.
//  2. Isolated (`npm run test:e2e:isolated`, i.e. E2E_ISOLATED=1): Playwright
//     starts its OWN backend + Vite on other ports (E2E_API_PORT / E2E_WEB_PORT,
//     default 8867 / 5274) with a scratch ANSYS_SIM_STATE_DIR, and stops them
//     afterwards. Safe to run while the real app is up on 5174 / 8767.
//     Two agents/people can run in parallel by giving each different ports.
const WEB_PORT = Number(process.env.E2E_WEB_PORT || (isolated ? 5274 : 5174))

// The e2e backend's DRC vault: an empty scratch folder. The DRC button checks the open QPDK rules that ship with the app;
// only e2e/drc.spec.js puts decks here, to test the vault path.
function e2eDrcVault() {
  const dir = drcVaultDir()
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const webServer = isolated
  ? [
      {
        // cwd = frontend/; the uv project (pyproject.toml) is one level up.
        command: 'uv run --project .. python ../backend/run.py',
        url: `http://127.0.0.1:${API_PORT}/api/health`,
        timeout: 180_000,
        reuseExistingServer: false,
        env: {
          ANSYS_SIM_WEB_PORT: String(API_PORT),
          ANSYS_SIM_WEB_HOST: '127.0.0.1',
          ANSYS_SIM_WEB_RELOAD: '0',
          ANSYS_SIM_STATE_DIR: path.join(SCRATCH, `sim-e2e-state-${API_PORT}`),
          // The app saves into its own folder (backend/services/app_paths.py): keep e2e runs out of the real one,
          // user_data (layouts, schematics, settings) and the Component builder's custom_components.
          QUDES_DATA_DIR: path.join(SCRATCH, `sim-e2e-data-${API_PORT}`),
          // A native file dialog would wait for a person: every picker refuses instead (a spec answers pick requests
          // with page.route).
          QUDES_NO_NATIVE_DIALOGS: '1',
          QUDES_LAYOUT_DIR: path.join(SCRATCH, `sim-e2e-layouts-${API_PORT}`),
          // ... without a bump or hardstop shape, as the app ships (e2e/components.js)
          QUDES_SKETCH_DIR: seedComponents(path.join(SCRATCH, `sim-e2e-components-${API_PORT}`)),
          QUDES_SCHEMATIC_DIR: path.join(SCRATCH, `sim-e2e-schematics-${API_PORT}`),
          // The vault of the decks that are not built in: empty (e2e/drc.spec.js fills it for its own tests).
          // In-process: never the DRC service.
          QUDES_DRC_VAULT: e2eDrcVault(),
          // no foundry profiles of the user (the app ships only QPDK): never the app's own user_data/foundries
          QUDES_FOUNDRIES: path.join(SCRATCH, `foundries-${API_PORT}`),
          QUDES_DRC_SERVICE: 'http://127.0.0.1:9',
          // ... and the decks that spec writes are made up and meant to be readable: no security warning across the pages
          QUDES_DRC_UNPROTECTED_OK: '1',
        },
      },
      {
        command: 'npm run dev',
        url: `http://localhost:${WEB_PORT}/`,
        timeout: 60_000,
        reuseExistingServer: false,
        env: { QUDES_WEB_PORT: String(WEB_PORT), ANSYS_SIM_WEB_PORT: String(API_PORT) },
      },
    ]
  : undefined

export default defineConfig({
  testDir: './e2e',
  // These tests all hit the same live dev backend (a single FastAPI process,
  // not a fresh instance per test) - running many workers in parallel
  // stampedes it with concurrent design loads (each a full Qiskit Metal import) and causes spurious
  // timeouts under load, not real bugs. Keep this serial.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  webServer,
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
