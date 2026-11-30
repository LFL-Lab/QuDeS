// Plays a tutorial the way a user would, through the REAL guided-tour UI, to prove that
//  * every step's target exists on the page,
//  * doing the step's `do` actions really satisfies its `done` condition (the tour advances),
//  * the whole tutorial reaches "Tutorial complete".
// The same pass records the screenshots and clips shown in the written guides (capture mode).
//
// Not a spec (no .spec.js suffix); e2e/tutorials.spec.js and scripts/capture-tutorials.mjs use it.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect } from '@playwright/test'
import { freshDesignCopy, worldToScreen } from '../helpers.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(HERE, '..', '..', 'src', 'tutorials')

// ------------------------------------------------------------------ catalog

export async function loadRegistry() {
  const { buildRegistry, validateRegistry } = await import(pathToFileURL(path.join(SRC, 'registry.js')).href)
  const dir = path.join(SRC, 'content')
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !f.startsWith('_'))
  const modules = []
  for (const f of files) modules.push(await import(pathToFileURL(path.join(dir, f)).href))
  const registry = buildRegistry(modules)
  return { ...registry, problems: validateRegistry(registry) }
}

// Setup presets: named functions that put the app into the state a tutorial starts from.
// Shared ones live in setups.js; every section may add its own in setups.<section>.js.
export async function loadSetups() {
  const all = {}
  for (const f of fs.readdirSync(HERE).filter((n) => /^setups(\..+)?\.js$/.test(n))) {
    Object.assign(all, (await import(pathToFileURL(path.join(HERE, f)).href)).default)
  }
  return all
}

// ------------------------------------------------------------------ element resolution

// The page uses the app's own resolver (src/tutorials/engine/target.js) so the automation
// finds exactly the element the tour highlights.
const TARGET_JS = fs.readFileSync(path.join(SRC, 'engine', 'target.js'), 'utf8').replace(/^export /gm, '')

async function installResolver(page) {
  await page.addInitScript(`(function(){ ${TARGET_JS}\n window.__tt = { resolveTarget, resolveAll } })()`)
}

async function element(page, spec, timeout = 10_000) {
  try {
    await page.waitForFunction((s) => !!window.__tt.resolveTarget(s), spec, { timeout })
  } catch {
    throw new Error(`no visible element for ${JSON.stringify(spec)}`)
  }
  return (await page.evaluateHandle((s) => window.__tt.resolveTarget(s), spec)).asElement()
}

// ------------------------------------------------------------------ actions

// Capture mode (hooks.slow = ms): the cursor first glides to the element and rests there, so a clip shows where
// the user is about to click instead of a jump-and-click.
async function approach(page, el) {
  if (!page.__slow) return
  await el.hover({ timeout: ACT })
  await page.waitForTimeout(page.__slow)
}

// An action on an element that cannot be done (covered by another element, disabled) fails after this long, so the
// failure names the step (and FAIL_SHOT_DIR keeps a screenshot) instead of using up the whole test timeout.
const ACT = 30_000

const ACTIONS = {
  async click(page, a) {
    // The tour's own Next button: a direct DOM click, so it works wherever the card sits (and when the capture run hides it)
    if (a.click === '.tour-btn--primary') {
      await page.waitForSelector('.tour-btn--primary', { state: 'attached', timeout: 10_000 })
      await page.evaluate(() => document.querySelector('.tour-btn--primary').click())
      return
    }
    const el = await element(page, a.click)
    if (a.at) {
      // A point inside the element, clicked with the mouse. The element may not take pointer events itself (a marker
      // the canvas finds by position), so its own hover and click checks are not used.
      const box = await el.boundingBox()
      const x = box.x + box.width * a.at[0]
      const y = box.y + box.height * a.at[1]
      await page.mouse.move(x, y)
      if (page.__slow) await page.waitForTimeout(page.__slow)
      await page.mouse.click(x, y)
    } else {
      await approach(page, el)
      await el.click({ ...(a.modifiers ? { modifiers: a.modifiers } : {}), timeout: ACT })
    }
  },
  async dblclick(page, a) {
    const el = await element(page, a.dblclick)
    await approach(page, el)
    await el.dblclick({ timeout: ACT })
  },
  async hover(page, a) {
    await (await element(page, a.hover)).hover({ timeout: ACT })
  },
  async fill(page, a) {
    const el = await element(page, a.fill)
    await approach(page, el)
    await el.fill(String(a.value), { timeout: ACT })
  },
  async select(page, a) {
    const el = await element(page, a.select)
    await approach(page, el)
    await el.selectOption(a.value, { timeout: ACT })
  },
  async check(page, a) {
    const el = await element(page, a.check)
    await approach(page, el)
    await el.check({ timeout: ACT })
  },
  async uncheck(page, a) {
    await (await element(page, a.uncheck)).uncheck({ timeout: ACT })
  },
  async press(page, a) {
    await page.keyboard.press(a.press)
  },
  async type(page, a) {
    await page.keyboard.type(a.type)
  },
  // Click design coordinates (mm, y up) on the Simulate viewer; a list of points = several clicks.
  async world(page, a) {
    const pts = typeof a.world[0] === 'number' ? [a.world] : a.world
    for (const [x, y] of pts) {
      const p = await worldToScreen(page, x, y)
      await page.mouse.move(p.x, p.y)
      if (page.__slow) await page.waitForTimeout(page.__slow)
      for (const m of a.modifiers || []) await page.keyboard.down(m)
      if (a.double) await page.mouse.dblclick(p.x, p.y)
      else await page.mouse.click(p.x, p.y)
      for (const m of (a.modifiers || []).slice().reverse()) await page.keyboard.up(m)
    }
  },
  // Drag inside an element, fractional coordinates: { drag: spec, from: [fx,fy], to: [fx,fy] }
  async drag(page, a) {
    const box = await (await element(page, a.drag)).boundingBox()
    const at = ([fx, fy]) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy })
    const s = at(a.from)
    const e = at(a.to)
    await page.mouse.move(s.x, s.y)
    await page.mouse.down()
    await page.mouse.move(e.x, e.y, { steps: 12 })
    await page.mouse.up()
  },
  // Mouse wheel over an element (zoom a chart / canvas): { wheel: spec, dy: -300 } (negative = zoom in)
  async wheel(page, a) {
    const box = await (await element(page, a.wheel)).boundingBox()
    await page.mouse.move(box.x + box.width * (a.at?.[0] ?? 0.5), box.y + box.height * (a.at?.[1] ?? 0.5))
    await page.mouse.wheel(a.dx ?? 0, a.dy ?? -300)
  },
  async wait(page, a) {
    await page.waitForTimeout(a.wait)
  },
  // Wait until an element is on the page, for work of unknown length such as a script load (timeout in ms).
  async until(page, a) {
    await page.waitForSelector(a.until, { state: 'visible', timeout: a.timeout ?? 180_000 })
  },
  async goto(page, a) {
    await page.goto(a.goto)
    await installReady(page)
  },
  // Answer the NEXT native confirm()/alert() differently from the default (accept).
  async dialog(page, a) {
    page.__nextDialog = a.dialog
  },
  async note() {},
}

async function runAction(page, a) {
  const key = Object.keys(ACTIONS).find((k) => k in a)
  if (!key) throw new Error(`unknown action ${JSON.stringify(a)}`)
  await ACTIONS[key](page, a)
}

async function installReady(page) {
  await page.waitForFunction(() => !!window.__qudesTutorials, null, { timeout: 30_000 })
}

// ------------------------------------------------------------------ running a tutorial

export async function prepare(page, tutorial, setups, { startRoute } = {}) {
  const env = { scriptPath: freshDesignCopy() }
  await installResolver(page)
  // Native dialogs: the app uses confirm(); a user clicks OK. `{ dialog: 'dismiss' }` flips the next one.
  page.on('dialog', async (d) => {
    const how = page.__nextDialog || 'accept'
    page.__nextDialog = null
    if (how === 'dismiss') await d.dismiss()
    else await d.accept()
  })
  // The practice design and the native file picker both answer with a private copy of the chip.
  await page.route('**/api/design/sample', (r) => r.fulfill({ json: { path: env.scriptPath } }))
  await page.route('**/api/design/pick-file', (r) => r.fulfill({ json: { path: env.scriptPath } }))
  // The Design page's Save asks where to keep the design (a native "save as" dialog, which the test backend refuses):
  // answer like a user who accepts the suggested name in the layouts folder the dialog opens in.
  await page.route('**/api/layout/pick-save', async (r) => {
    const req = r.request().postDataJSON() || {}
    let dir = req.initial_dir
    if (!dir) dir = (await (await page.request.get('/api/layout/documents')).json()).directory
    const name = String(req.name || 'design').replace(/\.design\.json$/i, '').replace(/[^A-Za-z0-9_]/g, '_') || 'design'
    await r.fulfill({ json: { path: `${dir}/${name}.design.json`, directory: dir, name } })
  })
  // Simulate's Export GDS and Build ask where to save the GDS / AEDT project (a native "save as" dialog): answer like a
  // user who keeps what it suggests - the GDS file setting, else <project folder, or the script's folder>/<project name>.
  await page.route('**/api/sim/pick-aedt-save', async (r) => {
    const { settings, kind } = r.request().postDataJSON() || {}
    const m = settings?.model || {}
    const name = (m.project_name || '').trim() || 'simulation'
    const dir = (m.project_dir || '').trim() || path.dirname(env.scriptPath)
    const file = kind === 'gds' ? (m.gds_file || '').trim() || path.join(dir, `${name}.gds`) : path.join(dir, `${name}.aedt`)
    await r.fulfill({ json: { path: file, directory: path.dirname(file), name: path.parse(file).name } })
  })
  const clear = await page.request.post('/api/design/clear')
  expect(clear.ok()).toBeTruthy()
  for (const name of tutorial.setup || []) {
    if (!setups[name]) throw new Error(`unknown setup preset "${name}" (see e2e/tutorials/setups*.js)`)
    await setups[name](page, env)
  }
  await page.goto(startRoute || tutorial.steps[0].route || '/')
  await installReady(page)
  return env
}

const stepLabel = (t, i) => `${t.id} step ${i + 1} "${t.steps[i].id}"`

export async function runTutorial(page, tutorial, setups, hooks = {}) {
  if (tutorial.noAutomation) return
  const env = await prepare(page, tutorial, setups, hooks)
  page.__slow = hooks.slow || 0
  await page.evaluate((id) => window.__qudesTutorials.start(id), tutorial.id)
  const layer = page.getByTestId('tour-layer')
  const ids = tutorial.steps.map((x) => x.id)
  // The tour moves on at once when a step's condition is already true as it begins (a step that has nothing left to
  // do). The runner cannot watch such a step go by, so it accepts any LATER step (or the finish card) as proof that
  // the steps in between were completed, and reports which ones were skipped that way.
  const where = () =>
    page.evaluate(
      ({ ids }) => {
        if (document.querySelector('.tour-title--done')) return ids.length
        const cur = document.querySelector('[data-testid="tour-layer"]')?.getAttribute('data-step')
        return cur ? ids.indexOf(cur) : -1
      },
      { ids },
    )
  const skipped = []
  let i = 0
  while (i < tutorial.steps.length) {
    const step = tutorial.steps[i]
    const at = stepLabel(tutorial, i)
    try {
      await expect(layer, 'tour is not showing this step (requirements unmet?)').toHaveAttribute('data-step', step.id, { timeout: 20_000 })
      if (step.target) await expect(page.getByTestId('tour-ring'), 'target not found by the tour').toBeVisible({ timeout: 15_000 })
      await hooks.beforeStep?.(page, tutorial, step, i, env)
      const actions = step.do ?? (step.done && !step.done.next && !step.done.any ? null : [{ click: '.tour-btn--primary' }])
      if (!actions) throw new Error('step has no "do" (what a user does to finish it)')
      for (const a of actions) {
        await runAction(page, a)
        if (hooks.pace) await page.waitForTimeout(hooks.pace)
      }
      await hooks.afterActions?.(page, tutorial, step, i, env)
      let at2 = i
      const t0 = Date.now()
      while (Date.now() - t0 < 15_000) {
        at2 = await where()
        if (at2 > i) break
        await page.waitForTimeout(100)
      }
      if (!(at2 > i)) {
        throw new Error(`"done" not satisfied after the "do" actions: ${JSON.stringify(step.done ?? { click: true })}`)
      }
      for (let k = i + 1; k < at2 && k < tutorial.steps.length; k++) skipped.push(ids[k])
      i = at2
    } catch (err) {
      err.message = `${at}: ${err.message}`
      // FAIL_SHOT_DIR=<dir>: keep a screenshot of the page at the moment a step failed
      if (process.env.FAIL_SHOT_DIR) await page.screenshot({ path: path.join(process.env.FAIL_SHOT_DIR, `${tutorial.id}-${step.id}.png`) }).catch(() => {})
      throw err
    }
  }
  await expect(page.locator('.tour-title--done'), 'tutorial did not finish').toBeAttached({ timeout: 15_000 }) // attached, not visible: the capture run hides the card
  if (skipped.length) console.log(`[tutorial ${tutorial.id}] steps that were already satisfied when reached: ${skipped.join(', ')}`)
  return env
}
