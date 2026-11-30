// Shared setup presets for the tutorial automation: a tutorial lists names in `setup: [...]`
// and each preset puts the app into the state the tutorial starts from (the same state a real
// user is told to reach by its `requires` / prerequisites). A preset is (page, env) => Promise,
// run BEFORE the first navigation, so it may install page.route mocks. env.scriptPath is a
// private copy of the practice chip (fresh saved edits / states / settings every run).
//
// Add section-specific presets in e2e/tutorials/setups.<section>.js (default export an object);
// they are merged with these automatically.
import { expect } from '@playwright/test'
import { mockHpc } from '../pages-helpers.js'

async function loadPracticeDesign(page, env) {
  const res = await page.request.post('/api/design/load', { data: { path: env.scriptPath }, timeout: 180_000 })
  expect(res.ok(), await res.text()).toBeTruthy()
  const body = await res.json()
  expect(body.ok, body.error).toBeTruthy()
}

export default {
  // The practice chip (Q1 + feed) is loaded in Simulate.
  'design-loaded': loadPracticeDesign,
  // The HPC page with a mocked cluster, not logged in / logged in.
  'hpc-mock': async (page, env) => {
    env.hpc = await mockHpc(page)
  },
  'hpc-connected': async (page, env) => {
    env.hpc = await mockHpc(page)
    env.hpc.status = { type: 'status', state: 'connected', host: 'login.cluster.edu', user: 'tutorial' }
  },
}
