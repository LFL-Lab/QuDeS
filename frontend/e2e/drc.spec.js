// Design rule check (the DRC panel), on the GDS 4 Fab page against the REAL backend's checks (KLayout).
//
// Rules
//   - The rule sets are the open QPDK decks that ship with the app (built in, first in the picker, the default) and the
//     decks of the backend's DRC vault. The pages cannot edit rules. The isolated e2e backend's vault is a scratch folder
//     (e2e/scratch.js: user_data/e2e/drc-vault-<port>), empty to begin with, never the app's own vault.
//     This spec writes its own decks there before the page opens (the vault is listed again on every request) because
//     it tests the vault path: a deck by its name, a deck that cannot be read, and the engine saying the vault's rules
//     are read locally. It removes them afterwards. It only runs isolated: by hand, the backend's vault is unknown and
//     is left alone.
//   - The rule set picker offers each deck by its name; Run DRC checks the open cell against the one picked. A check
//     answers with rule codes, severities, counts and regions only (never the rules' wording or values): the summary
//     counts errors and warnings, the violations are grouped by rule code, each one at the center of its region, and a
//     click zooms to it. "KLayout report" saves the markers as a .lyrdb file.
//   - A deck that cannot be used is still offered, and checking with it says what is wrong with it.
//   - The layout is a GDS file written here with exact geometry, opened through GDS 4 Fab's Open (its native file
//     dialog answered by page.route), so the expected violations are known:
//       layer 1/0: A  1 x 100 um at (0, 0)        narrower than QPDK's 2 um and the test deck's 20 um  -> MET.W.1 (error)
//                  B, C 50 x 50 um, 10 um apart     closer than the test deck's 30 um spacing rule       -> MET.S.1 (warning)
//                  D 50 x 50 um, far from the rest  clean
//       layer 77/0: a pad no rule looks at
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { expectNoConsoleErrors, watchConsole } from './console-helpers.js'
import { drcVaultDir, isolated } from './scratch.js'

// ---------------------------------------------------------------- a GDSII stream, written by hand

function record(type, dataType, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(4)
  head.writeUInt16BE(4 + payload.length, 0)
  head.writeUInt8(type, 2)
  head.writeUInt8(dataType, 3)
  return Buffer.concat([head, payload])
}
const int2 = (...v) => { const b = Buffer.alloc(2 * v.length); v.forEach((x, i) => b.writeInt16BE(x, 2 * i)); return b }
const int4 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeInt32BE(x, 4 * i)); return b }
const ascii = (s) => { const b = Buffer.from(s, 'ascii'); return b.length % 2 ? Buffer.concat([b, Buffer.alloc(1)]) : b }
// GDSII 8-byte real: sign, excess-64 base-16 exponent, 56-bit fraction
function real8(v) {
  const b = Buffer.alloc(8)
  if (v === 0) return b
  let e = 0
  let m = Math.abs(v)
  while (m >= 1) { m /= 16; e += 1 }
  while (m < 1 / 16) { m *= 16; e -= 1 }
  b.writeUInt8((v < 0 ? 0x80 : 0) | (e + 64), 0)
  let frac = BigInt(Math.round(m * 2 ** 52)) << 4n // 56 bits
  for (let i = 7; i >= 1; i -= 1) { b.writeUInt8(Number(frac & 0xffn), i); frac >>= 8n }
  return b
}
// rectangles in um -> a GDS with one cell, TOP (database unit 1 nm)
function writeGds(file, rects) {
  const now = [2026, 1, 1, 0, 0, 0]
  const parts = [
    record(0x00, 0x02, int2(600)),
    record(0x01, 0x02, int2(...now, ...now)),
    record(0x02, 0x06, ascii('E2E')),
    record(0x03, 0x05, Buffer.concat([real8(1e-3), real8(1e-9)])),
    record(0x05, 0x02, int2(...now, ...now)),
    record(0x06, 0x06, ascii('TOP')),
  ]
  for (const { layer, datatype = 0, x0, y0, x1, y1 } of rects) {
    const nm = (v) => Math.round(v * 1000)
    parts.push(
      record(0x08, 0x00),
      record(0x0d, 0x02, int2(layer)),
      record(0x0e, 0x02, int2(datatype)),
      record(0x10, 0x03, int4(nm(x0), nm(y0), nm(x1), nm(y0), nm(x1), nm(y1), nm(x0), nm(y1), nm(x0), nm(y0))),
      record(0x11, 0x00),
    )
  }
  parts.push(record(0x07, 0x00), record(0x04, 0x00))
  fs.writeFileSync(file, Buffer.concat(parts))
}

// ---------------------------------------------------------------- the decks and the layout

const tag = Date.now().toString(36)
const DECK = { id: `e2e_${tag}`, name: `Vault test deck ${tag}` }
const BROKEN = { id: `e2e_${tag}_bad`, name: `Vault broken deck ${tag}` }
const QPDK = 'QPDK (gdsfactory quantum-rf-pdk) (built in)'
let gds

test.skip(!isolated, 'writes rule decks into the backend vault: only against the isolated e2e backend (npm run test:e2e:isolated)')

test.beforeAll(() => {
  const vault = drcVaultDir()
  fs.mkdirSync(vault, { recursive: true })
  fs.writeFileSync(path.join(vault, `${DECK.id}.json`), JSON.stringify({
    name: DECK.name,
    rules: [
      { id: 'MET.W.1', name: 'Metal minimum width', kind: 'width', layer: '1/0', value: 20, severity: 'error' },
      { id: 'MET.S.1', name: 'Metal minimum spacing', kind: 'space', layer: '1/0', value: 30, severity: 'warning' },
    ],
  }))
  fs.writeFileSync(path.join(vault, `${BROKEN.id}.json`), JSON.stringify({
    name: BROKEN.name,
    rules: [{ id: 'MET.X.1', kind: 'no_such_check', layer: '1/0', value: 1, severity: 'error' }],
  }))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drc-e2e-'))
  gds = path.join(dir, 'drc_chip.gds')
  writeGds(gds, [
    { layer: 1, x0: 0, y0: 0, x1: 1, y1: 100 },
    { layer: 1, x0: 100, y0: 0, x1: 150, y1: 50 },
    { layer: 1, x0: 160, y0: 0, x1: 210, y1: 50 },
    { layer: 1, x0: 300, y0: 0, x1: 350, y1: 50 },
    { layer: 77, x0: 400, y0: 0, x1: 500, y1: 100 },
  ])
})

test.afterAll(() => {
  for (const d of [DECK, BROKEN]) fs.rmSync(path.join(drcVaultDir(), `${d.id}.json`), { force: true })
})

const ruleSets = (page) => page.getByRole('combobox', { name: 'DRC rule set' })
const panel = (page) => page.getByRole('region', { name: 'Design rule check' })

async function openLayout(page) {
  await page.route('**/api/gdsfab/pick-open', (route) => route.fulfill({ json: { path: gds } }))
  await page.goto('/gds4fab')
  await page.getByRole('button', { name: 'Open a layout' }).click()
  await expect(page.getByTestId('gds-file')).toContainText('drc_chip.gds')
  await expect(page.getByTestId('layer-1/0').locator('.gf-count')).toHaveText('4')
}

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000) // a KLayout check on the backend, and the first open of GDS 4 Fab, take a while on a busy machine
  await page.setViewportSize({ width: 1500, height: 900 })
})

test('the rule set picker offers the built-in QPDK first and the decks of the vault by name; the engine says the vault rules are read locally', async ({ page }) => {
  const errors = watchConsole(page)
  await openLayout(page)
  await expect(ruleSets(page).locator('option').first()).toHaveText(QPDK)
  await expect(ruleSets(page)).toHaveValue('qpdk') // the default
  await expect(ruleSets(page).locator('option', { hasText: DECK.name })).toBeAttached()
  await expect(ruleSets(page).locator(`option[value="${BROKEN.id}"]`)).toBeAttached()
  await expect(page.getByTestId('drc-engine')).toContainText('DRC rules NOT protected') // no DRC service in e2e
  await expect(panel(page)).toHaveCount(0) // nothing runs by itself
  expectNoConsoleErrors(errors)
})

test('Run DRC with a vault deck: an error and a warning, by rule code, where the geometry breaks them', async ({ page }) => {
  const errors = watchConsole(page)
  await openLayout(page)
  await ruleSets(page).selectOption({ label: DECK.name })
  await page.getByRole('button', { name: 'Run DRC' }).click()
  await expect(page.getByTestId('drc-summary')).toContainText(/\d+ errors?, \d+ warnings?/, { timeout: 20_000 })
  const list = page.getByTestId('drc-violations')
  // grouped by rule code: the check says codes, never the rules' names or values
  const width = list.locator('details').filter({ has: page.locator('summary', { hasText: 'MET.W.1' }) })
  const space = list.locator('details').filter({ has: page.locator('summary', { hasText: 'MET.S.1' }) })
  await expect(width.locator('summary')).toHaveClass(/error/)
  await expect(space.locator('summary')).toHaveClass(/warning/)
  await expect(list).not.toContainText('Metal minimum')
  // each violation at the center of its region: the thin strip A, the gap between B and C; D is clean
  await width.locator('summary').click()
  await expect(width.getByRole('button').first()).toContainText('at (0.5, 50)')
  await space.locator('summary').click()
  await expect(space.getByRole('button').first()).toContainText('at (155, 25)')
  await expect(list).not.toContainText('at (325, 25)')

  // a click zooms to it
  await space.getByRole('button').first().click()
  await expect(space.getByRole('button').first()).toHaveClass(/on/)

  // the markers as a KLayout report
  const download = page.waitForEvent('download')
  await panel(page).getByRole('button', { name: /KLayout report/ }).click()
  const file = await (await download).path()
  const lyrdb = fs.readFileSync(file, 'utf8')
  expect(lyrdb).toContain('MET.W.1')
  expect(lyrdb).toContain('MET.S.1')
  expectNoConsoleErrors(errors)
})

test('the built-in QPDK rules break the thin strip only, and another deck gives another answer', async ({ page }) => {
  const errors = watchConsole(page)
  await openLayout(page)
  // QPDK is the default: its minimum metal width of 2 um breaks the 1 um strip A, and nothing else
  await page.getByRole('button', { name: 'Run DRC' }).click()
  await expect(page.getByTestId('drc-summary')).toContainText('1 error', { timeout: 20_000 })
  await expect(page.getByTestId('drc-violations')).toContainText('MET.W.1')
  await expect(page.getByTestId('drc-violations')).not.toContainText('MET.S.1')
  // picking another rule set drops the result: it was not checked against it
  await ruleSets(page).selectOption({ label: DECK.name })
  await expect(page.getByTestId('drc-violations')).toHaveCount(0)
  await page.getByRole('button', { name: 'Run DRC' }).click()
  await expect(page.getByTestId('drc-violations')).toContainText('MET.S.1', { timeout: 20_000 })
  expectNoConsoleErrors(errors)
})

test('a deck that cannot be used is offered, and checking with it says why', async ({ page }) => {
  const errors = watchConsole(page)
  await openLayout(page)
  await ruleSets(page).selectOption(BROKEN.id) // a deck that cannot be read is offered under its id
  await page.getByRole('button', { name: 'Run DRC' }).click()
  await expect(panel(page).getByRole('alert')).toContainText(/unknown kind "no_such_check"/, { timeout: 20_000 })
  await expect(page.getByTestId('drc-violations')).toHaveCount(0)
  // the check answers 400 with the reason: the browser logs that failed request
  expectNoConsoleErrors(errors, [/Failed to load resource: the server responded with a status of 400/])
})

test('with no deck in the vault the engine says the built-in rules need no service, and Run DRC still checks', async ({ page }) => {
  const errors = watchConsole(page)
  for (const d of [DECK, BROKEN]) fs.rmSync(path.join(drcVaultDir(), `${d.id}.json`), { force: true })
  await page.waitForTimeout(4500) // the backend keeps one answer of the engine state for a few seconds
  await openLayout(page)
  await expect(page.getByTestId('drc-engine')).toContainText('Built-in DRC rules')
  await expect(ruleSets(page).locator('option')).toHaveCount(1) // qpdk
  await page.getByRole('button', { name: 'Run DRC' }).click()
  await expect(page.getByTestId('drc-violations')).toContainText('MET.W.1', { timeout: 20_000 })
  expectNoConsoleErrors(errors)
})
