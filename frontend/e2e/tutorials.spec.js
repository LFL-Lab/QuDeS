// Tutorials: every guided tutorial is played through the real tour UI against the real app.
//
// A tutorial passes when each step's target is on the page, its `do` actions satisfy its `done`
// condition and the tour reaches "Tutorial complete". This keeps the guided tutorials in step with
// the UI: rename a button and the tutorial that points at it fails here.
//
//   npm run test:e2e:isolated -- e2e/tutorials.spec.js                      all tutorials
//   TUTORIALS=toggle-light-dark-mode,hpc-connect npm run test:e2e:isolated -- e2e/tutorials.spec.js
//   TUTORIALS=getting-started ...                                           a whole section
//
// Real backend + Qiskit Metal for the Simulate tutorials (see TESTING.md); HPC and sim jobs mocked.
import { test } from '@playwright/test'
import { loadRegistry, loadSetups, runTutorial } from './tutorials/runner.js'

const registry = await loadRegistry()
const setups = await loadSetups()
const only = process.env.TUTORIALS?.split(',').filter(Boolean)
// TUTORIAL_VIEWPORT=1280x800 replays at another window size (the written-guide capture uses 1280x800)
if (process.env.TUTORIAL_VIEWPORT) {
  const [width, height] = process.env.TUTORIAL_VIEWPORT.split('x').map(Number)
  test.use({ viewport: { width, height } })
}

test('the tutorial catalog is valid', () => {
  if (registry.problems.length) throw new Error(registry.problems.join('\n'))
})

for (const section of registry.sections) {
  test.describe(section.id, () => {
    for (const t of section.tutorials) {
      if (only?.length && !only.includes(t.id) && !only.includes(section.id)) continue // TUTORIALS= (empty) runs them all
      test(t.id, async ({ page }) => {
        test.skip(!!t.noAutomation, String(t.noAutomation))
        test.setTimeout(300_000)
        await runTutorial(page, t, setups)
      })
    }
  })
}
