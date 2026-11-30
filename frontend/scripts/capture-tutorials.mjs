// `npm run tutorials:capture [-- playwright args]`: re-record the screenshots and clips of the written
// tutorial guides (public/tutorials/media). Starts its own backend + Vite (see e2e/run-isolated.mjs);
// TUTORIALS=id1,section2 limits what is recorded. A wrapper only because `VAR=1 cmd` is not portable to Windows.
import { spawnSync } from 'node:child_process'

const r = spawnSync('npx', ['playwright', 'test', 'e2e/tutorials-capture.spec.js', ...process.argv.slice(2)], {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, E2E_ISOLATED: '1', CAPTURE: '1' },
})
process.exit(r.status ?? 1)
