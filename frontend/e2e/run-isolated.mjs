// `npm run test:e2e:isolated [-- playwright args]`: run the e2e specs against a
// backend + Vite that Playwright starts itself on separate ports (see
// playwright.config.js). A tiny wrapper only because `E2E_ISOLATED=1 cmd` is not
// portable to Windows shells. The temp folder of the specs, the browser and the
// servers is the app's own user_data/e2e/tmp, so everything a run writes stays in the app folder.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const tmp = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'user_data', 'e2e', 'tmp')
fs.mkdirSync(tmp, { recursive: true })

const r = spawnSync('npx', ['playwright', 'test', ...process.argv.slice(2)], {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, E2E_ISOLATED: '1', TEMP: tmp, TMP: tmp, TMPDIR: tmp },
})
process.exit(r.status ?? 1)
