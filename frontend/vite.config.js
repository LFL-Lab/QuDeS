import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { createLogger, defineConfig } from 'vite'
import { qudesGate } from './qudesGate.js'

// Vitest keeps each run's transformed modules in <os temp>/<random id>/ and deletes the folder only when the run
// exits cleanly. Killed runs (timeouts, interrupted CI jobs) can leave thousands of these in the system temp folder, so
// test runs use a temp folder inside node_modules, on the project's drive, instead. Node's os.tmpdir() reads TEMP/TMP,
// and Vitest picks the folder after loading this config. Leftovers older than a day are removed at the start of each
// run (a run in progress is never that old). The dev server and builds keep the system temp.
if (process.env.VITEST) {
  // (a test that imports this config sees a non-file import.meta.url: then the folder of the running tests)
  let here = process.cwd()
  try {
    here = fileURLToPath(new URL('.', import.meta.url).href)
  } catch {
    // the test environment's URL is not Node's: the folder of the running tests is this one
  }
  const testTmp = join(here, 'node_modules', '.tmp', 'vitest')
  mkdirSync(testTmp, { recursive: true })
  const dayAgo = Date.now() - 24 * 3600 * 1000
  for (const name of readdirSync(testTmp)) {
    const path = join(testTmp, name)
    try {
      if (statSync(path).mtimeMs < dayAgo) rmSync(path, { recursive: true, force: true })
    } catch {
      // another run removed it first, or a file is still open: leave it for next time
    }
  }
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = testTmp
}

// A WebSocket (the HPC terminal) whose browser side goes away - page reload,
// navigating off the HPC page, HMR - makes Vite's proxy log "ws proxy error:
// write ECONNABORTED" with a stack trace. That's just a closed tab: the
// terminal reconnects and the backend session is unaffected. Drop exactly
// those (aborted / reset / broken-pipe on a ws proxy); everything else is
// still logged.
const logger = createLogger()
const logError = logger.error
const CLOSED_SOCKET = /\b(ECONNABORTED|ECONNRESET|EPIPE)\b/
logger.error = (msg, options) => {
  const code = options?.error?.code
  if (/ws proxy (socket )?error/.test(msg) && (CLOSED_SOCKET.test(code || '') || CLOSED_SOCKET.test(msg))) return
  logError(msg, options)
}

// https://vite.dev/config/
// Ports 5174 / 8767; QUDES_WEB_PORT / ANSYS_SIM_WEB_PORT override them (the
// desktop launcher, launcher/launcher.py).
const WEB_PORT = Number(process.env.QUDES_WEB_PORT || 5174)
const API_PORT = Number(process.env.ANSYS_SIM_WEB_PORT || 8767)
// The HPC login lives in its own process (backend/hpc_server.py) when the launcher starts it: it then sets
// ANSYS_SIM_HPC_PORT, and the paths below go there so a restart of the main backend does not end the login.
// Unset: one backend serves everything (`uv run python backend/run.py`).
const HPC_PORT = Number(process.env.ANSYS_SIM_HPC_PORT || 0)
// The sidebar's Claude Code sessions likewise run in their own process (backend/assistant_server.py) when the launcher
// starts it: ANSYS_SIM_ASSISTANT_PORT, and their paths go there, so a restart of the main backend does not end the chats.
// The bridge and /mcp stay with the main backend (the tools act on its state).
const ASSISTANT_PORT = Number(process.env.ANSYS_SIM_ASSISTANT_PORT || 0)
const ASSISTANT_PATHS = ['/api/assistant/sessions', '/api/assistant/term', '/api/assistant/events', '/api/assistant/status',
  '/api/assistant/upload', '/api/assistant/pick-file', '/api/assistant/hook']
// The app's per-start secret (the launcher sets QUDES_TOKEN): the backends serve only requests that carry it
// (backend/services/local_guard.py), so the proxy adds it to every request and WebSocket it forwards, and the gate in
// qudesGate.js forwards only those from the browser the launcher opened (its cookie, this origin). Unset (a frontend or
// backend started by hand), nothing is added and nothing is asked for.
const TOKEN = process.env.QUDES_TOKEN || ''
const API_PROXY = {
  changeOrigin: true,
  ...(TOKEN ? { headers: { 'X-QuDeS-Token': TOKEN } } : {}),
  // WebSockets (the HPC terminal), and the real client address so the
  // backend can keep HPC access to this machine (api/hpc.py).
  ws: true,
  xfwd: true,
  // Loading a design runs a whole Qiskit Metal script server-side.
  timeout: 15 * 60 * 1000,
  proxyTimeout: 15 * 60 * 1000,
}
// Order matters: the first matching prefix wins, so the HPC paths come before the catch-all '/api'.
export const proxy = {
  ...(HPC_PORT
    ? Object.fromEntries(
        ['/api/hpc', '/api/palace/submit-bundle'].map((path) => [
          path,
          { ...API_PROXY, target: `http://127.0.0.1:${HPC_PORT}` },
        ]),
      )
    : {}),
  ...(ASSISTANT_PORT
    ? Object.fromEntries(ASSISTANT_PATHS.map((path) => [path, { ...API_PROXY, target: `http://127.0.0.1:${ASSISTANT_PORT}` }]))
    : {}),
  // Same-origin from the browser's point of view; the FastAPI backend
  // itself never needs to be reachable directly by the frontend code.
  '/api': { ...API_PROXY, target: `http://127.0.0.1:${API_PORT}` },
}

// A build carries the project's license files, and Vite writes the licenses of every bundled package to
// THIRD_PARTY_LICENSES.md, so the published demo has the notices the libraries it contains ask for.
const NOTICE_FILES = ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']
function licenseFiles() {
  return {
    name: 'qudes-license-files',
    apply: 'build',
    generateBundle() {
      for (const name of NOTICE_FILES) {
        this.emitFile({ type: 'asset', fileName: name, source: readFileSync(new URL(`../${name}`, import.meta.url)) })
      }
    },
  }
}

// The static demo (GitHub Pages) is `vite build --mode demo`: the same app with no backend (src/demo). It is written to
// dist-demo, and `--base=/<repository>/` sets the path of a project page.
// Inside a GitHub Codespace (QUDES_CODESPACES=1) the browser reaches Vite through the Codespace's port forwarding, under
// a host name of that one Codespace, so Vite accepts that name and the hot-reload socket connects through port 443.
const CODESPACE_NAME = process.env.QUDES_CODESPACES === '1' ? process.env.CODESPACE_NAME || '' : ''
const CODESPACE_DOMAIN = process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev'

export default defineConfig(({ mode }) => ({
  customLogger: logger,
  plugins: [react(), qudesGate(TOKEN, WEB_PORT), licenseFiles()].filter(Boolean),
  define: { 'import.meta.env.VITE_QUDES_DEMO': JSON.stringify(mode === 'demo' ? '1' : '') },
  // The manifest (.vite/manifest.json) lists each chunk's imports: scripts/bundle-report.mjs reads it.
  build: {
    outDir: mode === 'demo' ? 'dist-demo' : 'dist',
    license: { fileName: 'THIRD_PARTY_LICENSES.md' },
    manifest: true,
  },
  server: {
    // Only this computer by default: the app runs design scripts and opens cluster and Claude Code shells, so it must not be
    // reachable from the network unless asked. QUDES_LAN=1 listens on every interface (another device on the LAN at
    // http://<this-machine's-LAN-IP>:5174; the backends then accept it too, services/local_guard.py).
    host: process.env.QUDES_LAN === '1' ? true : '127.0.0.1',
    port: WEB_PORT,
    strictPort: true,
    ...(CODESPACE_NAME
      ? {
          allowedHosts: [`${CODESPACE_NAME}-${WEB_PORT}.${CODESPACE_DOMAIN}`],
          hmr: { clientPort: 443 },
        }
      : {}),
    proxy,
  },
  test: {
    environment: 'jsdom',
    // the heavy page tests (Design, Layout) take a few seconds each when the whole suite runs in parallel on a busy
    // machine: 5 s (the default) timed out there although each passes on its own in about one second
    testTimeout: 15000,
    globals: true,
    setupFiles: ['./vitest.setup.js'],
    exclude: ['node_modules', 'e2e'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/**/*.test.{js,jsx}', 'src/test-utils/**', 'src/main.jsx'],
      reporter: ['text', 'text-summary'],
    },
  },
}))
