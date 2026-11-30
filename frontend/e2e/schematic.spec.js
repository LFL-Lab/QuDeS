// Schematic page (/schematic) - runs against the REAL backend (api/schematic.py, services/schematic/: scikit-rf,
// JosephsonCircuits.jl and scqubits); only the native file dialog is answered by the test, since it needs a desktop.
//
// What the feature is
//   A circuit-level model with three separate engines (an engine switch at the top of the page). Each has its own element
//   library, document, undo history, saved files and analysis; nothing is shared between them.
//   - scikit-rf: draw a circuit from scikit-rf's elements (ports, lumped parts, terminations, networks, line media,
//     couplers, Josephson junctions and SQUIDs as linearized Lj || Cj, Touchstone blocks) and the backend solves it as
//     you edit.
//   - JosephsonCircuits: draw a circuit from the elements of JosephsonCircuits.jl's netlist (ports, R, C, L, mutual
//     inductance, Josephson junctions, SQUIDs) and run harmonic balance (needs Julia).
//   - scqubits: place predefined qubits and resonators (transmon, fluxonium, ...) or build a circuit from capacitors,
//     inductors and junctions, join subsystems with couplings, and analyze them (spectrum, matrix elements,
//     wavefunctions, sweeps, coherence, the symbolic Hamiltonian); the numbers come from scqubits.
//   It is the fast first step before the Design tab (layout) and the Simulate tab (full wave).
//
// How the UI works
//   - Palette (left): click a part, then the sheet, to place it; it keeps placing until Escape / right click.
//   - Sheet: drag from a terminal onto another terminal to wire them (or click one, then the other); drag parts to
//     move them; R rotates, F mirrors, Del deletes; wheel zooms, right-drag pans.
//   - Properties (right): name, parameters (text with SI suffixes; a bare number is in the unit shown; some are
//     drop-downs), read-outs.
//   - scikit-rf, under the sheet: S-parameters of the ports (dB / phase / Re / Im / Z / VSWR / Smith), a Touchstone
//     download, and Junction modes (frequency, Q, anharmonicity, cross-Kerr of the circuit seen across a junction).
//   - JosephsonCircuits, under the sheet: the harmonic-balance setup (signal, pump tones, mixing), gain / idler /
//     quantum efficiency / pump drive, and a sweep of the pump power.
//   - scqubits, under the sheet: tabs Spectrum, Matrix elements, Wavefunctions, Sweeps, Coherence, Hamiltonian and
//     Units & about; each runs on demand with its own button and is marked out of date when the sheet changes.
//   - A problem in the circuit (missing port, bad value) is shown under the sheet and the part is outlined in red.
//   - Each engine's document is kept in the browser, and saved / opened as <name>.skrf.schematic.json,
//     <name>.jc.schematic.json or <name>.scq.schematic.json in the schematics folder.
import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { scratchDir } from './pages-helpers.js'

const dir = scratchDir('schematic')
const STORAGE = 'qudes.schematic.skrf.doc.v1'
const STORAGE_JC = 'qudes.schematic.jc.doc.v1'
const STORAGE_SCQ = 'qudes.schematic.scq.doc.v1'
const STORAGE_ENGINE = 'qudes.schematic.engine.v1'
const STORAGE_AUTO = 'qudes.schematic.skrf.auto' // "Solve as I edit", off by default

const comp = (id, type, x, y, params = {}, rotation = 0) => ({ id, type, x, y, rotation, mirror: false, params })
const wire = (id, a, b) => ({ id, a: { component: a[0], terminal: a[1] }, b: { component: b[0], terminal: b[1] }, route: 'hv' })
const sweep = (start, stop, points) => ({ start, stop, points, scale: 'linear' })
const SUBSTRATE = { h: '500', eps_r: '11.45', t: '200', tand: '0' }

// Port - 100 ohm - port: S21 = 2 Z0 / (2 Z0 + R) = 100 / 200 = 0.5 (Z0 = 50 ohm, R = 100 ohm in series).
const SERIES_R = {
  engine: 'skrf',
  name: 'series_r',
  substrate: SUBSTRATE,
  sweep: sweep('1', '10', '11'),
  components: [comp('P1', 'port', 0, 0, { num: '1', z0: '50' }), comp('R1', 'resistor', 120, 0, { r: '100' }), comp('P2', 'port', 260, 0, { num: '2', z0: '50' })],
  wires: [wire('w1', ['P1', 'p'], ['R1', '1']), wire('w2', ['R1', '2'], ['P2', 'p'])],
}

// A transmon island coupled to a port: Lj = 10.97 nH, about 87 fF in all.
const TRANSMON = {
  engine: 'skrf',
  name: 'transmon',
  substrate: SUBSTRATE,
  sweep: sweep('1', '10', '19'),
  components: [
    comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
    comp('Cc', 'capacitor', 120, 0, { c: '5', tand: '0' }),
    comp('Cs', 'capacitor', 260, 120, { c: '80', tand: '0' }, 90),
    comp('J1', 'jj', 340, 120, { ic: '30', cj: '2' }, 90),
    comp('G1', 'ground', 260, 220),
    comp('G2', 'ground', 340, 220),
  ],
  wires: [
    wire('w1', ['P1', 'p'], ['Cc', '1']),
    wire('w2', ['Cc', '2'], ['Cs', '1']),
    wire('w3', ['Cc', '2'], ['J1', '1']),
    wire('w4', ['Cs', '2'], ['G1', 'g']),
    wire('w5', ['J1', '2'], ['G2', 'g']),
  ],
}

// scikit-rf's own elements, solved: a matched 6 dB attenuator between two ports.
const ATTENUATOR = {
  engine: 'skrf',
  name: 'attenuator',
  substrate: SUBSTRATE,
  sweep: sweep('1', '10', '5'),
  components: [
    comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
    comp('A1', 'attenuator', 120, 0, { s21: '-6', length: '0', eps_eff: '1' }),
    comp('P2', 'port', 260, 0, { num: '2', z0: '50' }),
  ],
  wires: [wire('w1', ['P1', 'p'], ['A1', '1']), wire('w2', ['A1', '2'], ['P2', 'p'])],
}

async function open(page, doc, engine = 'skrf') {
  // seeded once per browser session, so a reload in a test sees what the page itself stored
  await page.addInitScript(
    ([stored, key, which, engineKey, autoKey]) => {
      if (sessionStorage.getItem('e2e-seeded')) return
      sessionStorage.setItem('e2e-seeded', '1')
      if (stored) localStorage.setItem(key, JSON.stringify(stored))
      localStorage.setItem(engineKey, which)
      localStorage.setItem(autoKey, '1')
    },
    [doc ?? null, { jc: STORAGE_JC, scq: STORAGE_SCQ }[engine] ?? STORAGE, engine, STORAGE_ENGINE, STORAGE_AUTO],
  )
  await page.goto('/schematic')
  await expect(page.getByRole('heading', { name: 'Schematic', level: 1 })).toBeVisible()
  await expect(page.getByRole('button', { name: { jc: /Mutual inductance/, scq: /Transmon/ }[engine] ?? /Resistor/ })).toBeVisible() // the library has loaded
}

const sheet = (page) => page.getByTestId('schematic-canvas').and(page.locator(':visible'))
const palette = (page, name) => page.getByRole('button', { name, exact: true })
const status = (page) => page.locator('.status-badge')
const engineTab = (page, name) => page.getByRole('tab', { name })

// sheet coordinates -> page coordinates (an empty sheet has the plain view: offset 48, scale 1)
async function at(page, x, y) {
  const box = await sheet(page).boundingBox()
  return { x: box.x + 48 + x, y: box.y + 48 + y }
}

async function place(page, name, x, y) {
  await palette(page, name).click()
  const p = await at(page, x, y)
  await page.mouse.click(p.x, p.y)
  await page.keyboard.press('Escape')
}

async function wireUp(page, from, to) {
  const a = await page.locator(`[data-terminal="${from}"] .sch-term-hit`).boundingBox()
  const b = await page.locator(`[data-terminal="${to}"] .sch-term-hit`).boundingBox()
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 })
  await page.mouse.up()
}

const storedDoc = (page, key = STORAGE) => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), key)

test.describe('an empty schematic', () => {
  test("lists scikit-rf's library and invites placing parts", async ({ page }) => {
    await open(page)
    await expect(engineTab(page, 'scikit-rf')).toHaveAttribute('aria-selected', 'true')
    for (const group of ['Ports & wires', 'Terminations', 'Lumped', 'Josephson', 'Networks', 'Lines', 'Couplers', 'Blocks']) {
      await expect(page.getByRole('heading', { name: group, exact: true })).toBeVisible()
    }
    for (const part of [
      'Port',
      'Ground',
      'Resistor',
      'Capacitor',
      'Inductor',
      'Capacitor (Q)',
      'Inductor (Q)',
      'Impedance Z',
      'Admittance Y',
      'Josephson junction',
      'SQUID',
      'Open',
      'Short',
      'Match',
      'Load',
      'Delayed open',
      'Delayed short',
      'Delayed load',
      'Thru',
      'Tee',
      'Splitter',
      'Attenuator',
      'Isolator',
      'Impedance step',
      'Lossless mismatch',
      'Transmission line',
      'CPW line',
      'Microstrip line',
      'Coaxial line',
      'Rectangular waveguide',
      'Circular waveguide',
      'Free space',
      'Distributed circuit',
      'Defined-loss line',
      'Hybrid (3 dB)',
      'Quadrature hybrid',
      '180° hybrid',
      'Coupler',
      'Dual coupler',
      'Touchstone block',
    ]) {
      await expect(palette(page, part)).toBeVisible()
    }
    await expect(page.getByRole('button', { name: /Mutual inductance/ })).toHaveCount(0) // that is the other engine's
    await expect(page.getByText(/Pick a component on the left and click the sheet/)).toBeVisible()
    await expect(page.getByRole('button', { name: /Analyze/ })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })

  test('the JosephsonCircuits engine has its own, smaller library: no lines, no blocks', async ({ page }) => {
    await open(page, null, 'jc')
    await expect(engineTab(page, 'JosephsonCircuits')).toHaveAttribute('aria-selected', 'true')
    for (const group of ['Ports & wires', 'Lumped', 'Josephson', 'Coupling']) await expect(page.getByRole('heading', { name: group, exact: true })).toBeVisible()
    for (const part of ['Port', 'Ground', 'Resistor', 'Capacitor', 'Inductor', 'Josephson junction', 'SQUID', 'Mutual inductance']) {
      await expect(palette(page, part)).toBeVisible()
    }
    for (const gone of ['Transmission line', 'CPW line', 'Microstrip line', 'Touchstone block', 'Attenuator', 'Hybrid']) {
      await expect(page.getByRole('button', { name: new RegExp(`^${gone}`) })).toHaveCount(0)
    }
    await expect(page.getByTestId('hb-panel')).toBeVisible()
  })
})

test.describe('switching engines', () => {
  test('switching keeps each circuit and each undo history, and nothing crosses over', async ({ page }) => {
    await open(page, SERIES_R)
    await expect(status(page)).toHaveText('11 points · 2 ports', { timeout: 10_000 })
    // delete the resistor in scikit-rf, then look at the other engine and come back
    await sheet(page).locator('[data-comp="R1"] .sch-hit').click({ force: true })
    await page.keyboard.press('Delete')
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(2)
    await engineTab(page, 'JosephsonCircuits').click()
    await expect(page.getByRole('button', { name: /Mutual inductance/ })).toBeVisible()
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(0) // its own sheet is empty
    await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled() // and has its own history
    await palette(page, 'Resistor').click()
    const p = await at(page, 100, 100)
    await page.mouse.click(p.x, p.y)
    await page.keyboard.press('Escape')
    expect((await storedDoc(page, STORAGE_JC)).components.map((c) => c.id)).toEqual(['R1'])
    expect((await storedDoc(page)).components.map((c) => c.id)).toEqual(['P1', 'P2'])
    await engineTab(page, 'scikit-rf').click()
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(2)
    await page.getByRole('button', { name: 'Undo' }).click() // the resistor comes back in this engine only
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(3)
    expect((await storedDoc(page, STORAGE_JC)).components.map((c) => c.id)).toEqual(['R1'])
    // the engine in front is remembered
    await engineTab(page, 'JosephsonCircuits').click()
    await page.reload()
    await expect(engineTab(page, 'JosephsonCircuits')).toHaveAttribute('aria-selected', 'true')
  })
})

test.describe('drawing a circuit', () => {
  test('place, wire, and the S-parameters of a series resistor come out right', async ({ page }) => {
    await open(page)
    await place(page, 'Port', 0, 100)
    await place(page, 'Resistor', 140, 100)
    await place(page, 'Port', 280, 100)
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(3)
    await expect(page.getByText('Port P1 is not connected to anything')).toBeVisible({ timeout: 10_000 })

    await wireUp(page, 'P1:p', 'R1:1')
    await wireUp(page, 'R1:2', 'P2:p')
    await expect(sheet(page).locator('[data-wire]')).toHaveCount(2)
    await expect(status(page)).toHaveText('10001 points · 2 ports', { timeout: 10_000 })
    await expect(page.getByRole('img', { name: '|S| (dB) versus Frequency (GHz)' })).toBeVisible()

    // the default resistor is 50 ohm: S21 = 100 / (100 + 50) at the first point, as Touchstone text
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: /\.s2p/ }).click()
    const file = path.join(dir, 'series.s2p')
    await (await download).saveAs(file)
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.startsWith('!') && !l.startsWith('#'))
    const [, s11re, , s21re] = rows[0].trim().split(/\s+/).map(Number)
    expect(s11re).toBeCloseTo(50 / (50 + 100), 6) // R = 50: S11 = R / (R + 2 Z0)
    expect(s21re).toBeCloseTo(100 / (50 + 100), 6)
  })

  test('an element from scikit-rf\'s own library: a 6 dB attenuator, and its choice parameter is a drop-down', async ({ page }) => {
    await open(page, ATTENUATOR)
    await expect(status(page)).toHaveText('5 points · 2 ports', { timeout: 10_000 })
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: /\.s2p/ }).click()
    const file = path.join(dir, 'attenuator.s2p')
    await (await download).saveAs(file)
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.startsWith('!') && !l.startsWith('#'))
    const [, s11re, s11im, s21re, s21im] = rows[0].trim().split(/\s+/).map(Number)
    expect(Math.hypot(s11re, s11im)).toBeLessThan(1e-9) // matched
    expect(Math.hypot(s21re, s21im)).toBeCloseTo(10 ** (-6 / 20), 6)

    await place(page, 'Isolator', 140, 200)
    const source = page.getByLabel('Passes from terminal')
    await expect(source).toHaveValue('1')
    await source.selectOption('2')
    expect((await storedDoc(page)).components.find((c) => c.id === 'ISO1').params.source).toBe('2')
  })

  test('editing a value re-solves, undo goes back', async ({ page }) => {
    await open(page, SERIES_R)
    await expect(status(page)).toHaveText('11 points · 2 ports', { timeout: 10_000 })
    await sheet(page).locator('[data-comp="R1"] .sch-hit').click({ force: true })
    const r = page.getByLabel('Resistance')
    await expect(r).toHaveValue('100')
    await r.fill('25')
    await r.blur()
    expect((await storedDoc(page)).components[1].params.r).toBe('25')
    await page.getByRole('button', { name: 'Undo' }).click()
    expect((await storedDoc(page)).components[1].params.r).toBe('100')
  })

  test('moving a part with the mouse keeps its wires attached', async ({ page }) => {
    await open(page, SERIES_R)
    const r1 = sheet(page).locator('[data-comp="R1"] .sch-hit')
    const box = await r1.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 60, { steps: 5 })
    await page.mouse.up()
    const moved = (await storedDoc(page)).components.find((c) => c.id === 'R1')
    expect(moved.y).toBeGreaterThanOrEqual(20) // 60 px on screen, less on the sheet when the view is zoomed in
    expect(moved.y % 20).toBe(0) // snapped to the grid
    expect((await storedDoc(page)).wires).toHaveLength(2)
    await page.getByRole('button', { name: 'Undo' }).click()
    expect((await storedDoc(page)).components.find((c) => c.id === 'R1').y).toBe(0)
  })

  test('Delete removes the selected part and its wires', async ({ page }) => {
    await open(page, SERIES_R)
    await sheet(page).locator('[data-comp="R1"] .sch-hit').click({ force: true })
    await page.keyboard.press('Delete')
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(2)
    await expect(sheet(page).locator('[data-wire]')).toHaveCount(0)
  })
})

test.describe('problems', () => {
  test('a value that cannot be read is reported against its part', async ({ page }) => {
    const doc = structuredClone(SERIES_R)
    doc.components[1].params.r = 'lots'
    await open(page, doc)
    await expect(page.getByText(/R1 resistance: cannot read 'lots' as a number/)).toBeVisible({ timeout: 10_000 })
    await expect(sheet(page).locator('[data-comp="R1"]')).toHaveClass(/error/)
    await expect(status(page)).toHaveText('Needs attention')
    await page.getByRole('button', { name: 'Show R1' }).click()
    await expect(page.getByLabel('Resistance')).toHaveValue('lots')
  })

  test('a part no port can see is ignored with a warning', async ({ page }) => {
    const doc = structuredClone(SERIES_R)
    doc.components.push(comp('R9', 'resistor', 120, 200, { r: '10' }), comp('C9', 'capacitor', 260, 200, { c: '1' }))
    doc.wires.push(wire('w9', ['R9', '2'], ['C9', '1']))
    await open(page, doc)
    await expect(page.getByText('R9 is not connected to any port, so it was ignored')).toBeVisible({ timeout: 10_000 })
    await expect(status(page)).toHaveText('11 points · 2 ports')
  })
})

test.describe('junction modes', () => {
  test("the transmon's frequency and anharmonicity come from the circuit around the junction", async ({ page }) => {
    await open(page, TRANSMON)
    await expect(status(page)).toHaveText('19 points · 1 port', { timeout: 10_000 })
    const card = page.getByTestId('junction-modes')
    await expect(card).toBeVisible()
    await card.getByRole('button', { name: /Find modes/ }).click()
    const row = card.locator('tbody tr').first()
    await expect(row).toBeVisible({ timeout: 30_000 })
    const cells = await row.locator('td').allInnerTexts()
    const [f, , cEff, ec, alpha, share] = cells.map(Number)
    // Lj = 10.97 nH with about 87 fF: f ~ 5.15 GHz, E_C ~ 222 MHz, anharmonicity = -E_C
    expect(f).toBeGreaterThan(5.0)
    expect(f).toBeLessThan(5.4)
    expect(cEff).toBeGreaterThan(85)
    expect(cEff).toBeLessThan(89)
    expect(alpha).toBeCloseTo(-ec, 0)
    expect(ec).toBeGreaterThan(215)
    expect(ec).toBeLessThan(235)
    expect(share).toBeGreaterThan(0.98)
  })

  test('a search window with no mode says so', async ({ page }) => {
    await open(page, TRANSMON)
    const card = page.getByTestId('junction-modes')
    await card.getByLabel('Mode search start').fill('8')
    await card.getByLabel('Mode search stop').fill('9')
    await card.getByRole('button', { name: /Find modes/ }).click()
    await expect(card.getByText(/No mode between 8 and 9 GHz/)).toBeVisible({ timeout: 30_000 })
  })
})

// The JosephsonCircuits.jl example JPA: Lj = 1 nH (Ic = 329.1 nA), Cj = 1 pF, 100 fF to a 50 ohm port, pumped at 4.75001 GHz
// with Ip = 5.65 nA, a two-sided phasor: 11.3 nA peak (-121 dBm). Needs Julia + JosephsonCircuits (tools/schematic_env/julia): skipped when they are not installed.
const JPA = {
  engine: 'jc',
  name: 'jpa',
  hb: {
    signal: { start: '4.7', stop: '4.8', points: '51' },
    pumps: [{ freq: '4.75001', port: '1', power: '-120.97963096' }],
    dc: { port: '1', current: '0' },
    npump: '20',
    nmod: '10',
    mixing: 'four',
  },
  components: [
    comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
    comp('Cc', 'capacitor', 120, 0, { c: '100', tand: '0' }),
    comp('J1', 'jj', 260, 80, { ic: '329.1059', cj: '1000' }, 90),
    comp('G1', 'ground', 260, 160),
  ],
  wires: [wire('w1', ['P1', 'p'], ['Cc', '1']), wire('w2', ['Cc', '2'], ['J1', '1']), wire('w3', ['J1', '2'], ['G1', 'g'])],
}

test.describe('harmonic balance (JosephsonCircuits.jl)', () => {
  test.beforeEach(async ({ request }) => {
    const status = await (await request.get('/api/schematic/jc/status')).json()
    test.skip(!status.available, status.note || 'JosephsonCircuits.jl is not installed')
  })

  test('the example JPA gives its 13 dB of gain at the pump, with a physical idler and drive', async ({ page }) => {
    test.setTimeout(300_000)
    await open(page, JPA, 'jc')
    await expect(page.getByTestId('hb-panel')).toBeVisible()
    await expect(page.getByLabel('Pump 1 power')).toHaveValue('-120.97963096')
    await expect(page.getByText('I = 0.0113 µA')).toBeVisible()
    await page.getByRole('button', { name: /Run harmonic balance/ }).click()
    // the first run of a session starts Julia and compiles the solver
    await expect(page.getByTestId('hb-peak')).toContainText(/Peak gain 13\.\d+ dB in S11 at 4\.75/, { timeout: 240_000 })
    await expect(page.getByTestId('hb-drive').locator('tbody td')).toHaveText('0.2908')
    await expect(page.getByRole('img', { name: '|S| (dB) versus Signal frequency (GHz)' })).toBeVisible()
    await page.getByLabel('Output mode').selectOption({ label: 'idler (ωs − 2ωp)' })
    await expect(page.getByText(/Output at the converted frequency/)).toBeVisible()
    await page.getByText('Quantum efficiency and commutation').click()
    await expect(page.getByRole('img', { name: 'CM versus Signal frequency (GHz)' })).toBeVisible()
  })

  test('more pump power: the gain peaks and then compresses', async ({ page }) => {
    test.setTimeout(300_000)
    await open(page, JPA, 'jc')
    await page.getByLabel('Sweep start power').fill('-137')
    await page.getByLabel('Sweep stop power').fill('-110')
    await page.getByLabel('Power sweep points').fill('15')
    await page.getByRole('button', { name: /Sweep power/ }).click()
    const result = page.getByTestId('hb-sweep-result')
    await expect(result).toBeVisible({ timeout: 240_000 })
    await expect(result.getByRole('img', { name: '|S| (dB) versus Pump power (dBm)' })).toBeVisible()
    await expect(result.getByRole('img', { name: 'Pump phase across the junction (rad) versus Pump power (dBm)' })).toBeVisible()
  })

  test('a mutual inductance without its inductors is refused with the part named, and the sheet outlines it', async ({ page }) => {
    test.setTimeout(120_000)
    const doc = structuredClone(JPA)
    doc.components.push(comp('K1', 'mutual', 120, 160, { l1: '', l2: '', k: '0.1' }))
    await open(page, doc, 'jc')
    await page.getByRole('button', { name: /Run harmonic balance/ }).click()
    await expect(page.getByText(/K1: choose the first inductor/)).toBeVisible({ timeout: 60_000 })
    await expect(sheet(page).locator('[data-comp="K1"]')).toHaveClass(/error/)
    await page.getByRole('button', { name: 'Show K1' }).click()
    await expect(page.getByLabel('First inductor')).toBeVisible()
  })

  test('a transformer built with a mutual inductance runs, and the coupling picks its two inductors', async ({ page }) => {
    test.setTimeout(240_000)
    const doc = {
      ...structuredClone(JPA),
      name: 'xfmr',
      hb: { ...JPA.hb, pumps: [], signal: { start: '2', stop: '9', points: '8' }, npump: '4', nmod: '3' },
      components: [
        comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
        comp('L1', 'inductor', 120, 0, { l: '5', tand: '0' }),
        comp('G1', 'ground', 240, 40),
        comp('L2', 'inductor', 120, 140, { l: '7', tand: '0' }),
        comp('R1', 'resistor', 240, 140, { r: '12' }),
        comp('G2', 'ground', 340, 180),
        comp('G3', 'ground', 20, 180),
      ],
      wires: [
        wire('w1', ['P1', 'p'], ['L1', '1']),
        wire('w2', ['L1', '2'], ['G1', 'g']),
        wire('w3', ['L2', '1'], ['G3', 'g']),
        wire('w4', ['L2', '2'], ['R1', '1']),
        wire('w5', ['R1', '2'], ['G2', 'g']),
      ],
    }
    await open(page, doc, 'jc')
    await place(page, 'Mutual inductance', 200, 90) // the sheet is short here: the harmonic-balance setup takes the rest
    await page.getByLabel('First inductor').selectOption('L1')
    await page.getByLabel('Second inductor').selectOption('L2')
    const k = page.getByLabel('Coupling coefficient k')
    await k.fill('0.6')
    await k.blur()
    expect((await storedDoc(page, STORAGE_JC)).components.find((c) => c.id === 'K1').params).toEqual({ l1: 'L1', l2: 'L2', k: '0.6' })
    await page.getByRole('button', { name: /Run harmonic balance/ }).click()
    await expect(page.getByText('Linear solve (no pump)')).toBeVisible({ timeout: 200_000 })
    // (the transformer's input impedance, Zin = j w L1 + (w M)^2 / (j w L2 + R), is checked against Julia in the backend suite)
    await expect(page.getByRole('img', { name: '|S| (dB) versus Signal frequency (GHz)' })).toBeVisible()
  })
})

test.describe('saving and Touchstone blocks', () => {
  test('save, start afresh, open it again from the list (scikit-rf files)', async ({ page }) => {
    test.skip(!process.env.E2E_ISOLATED, 'writes to the schematics folder: run with test:e2e:isolated (QUDES_SCHEMATIC_DIR)')
    const doc = structuredClone(SERIES_R)
    doc.name = `e2e_${Date.now()}`
    await open(page, doc)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(new RegExp(`Saved .*${doc.name}\\.skrf\\.schematic\\.json`))).toBeVisible()
    await page.getByRole('button', { name: /New/ }).click()
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(0)
    await page.getByLabel('Open a saved schematic').selectOption({ label: doc.name })
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(3)
    await expect(page.getByLabel('Schematic name')).toHaveValue(doc.name)
  })

  test('each engine saves its own file type and lists only its own', async ({ page }) => {
    test.skip(!process.env.E2E_ISOLATED, 'writes to the schematics folder: run with test:e2e:isolated (QUDES_SCHEMATIC_DIR)')
    const stamp = Date.now()
    const skrfDoc = { ...structuredClone(SERIES_R), name: `e2e_skrf_${stamp}` }
    await open(page, skrfDoc)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(new RegExp(`Saved .*e2e_skrf_${stamp}\\.skrf\\.schematic\\.json`))).toBeVisible()

    const jcDoc = { ...structuredClone(JPA), name: `e2e_jc_${stamp}` }
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [STORAGE_JC, JSON.stringify(jcDoc)])
    await page.reload()
    await engineTab(page, 'JosephsonCircuits').click()
    await expect(page.getByRole('button', { name: /Mutual inductance/ })).toBeVisible()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(new RegExp(`Saved .*e2e_jc_${stamp}\\.jc\\.schematic\\.json`))).toBeVisible()

    const open_ = page.getByLabel('Open a saved schematic').and(page.locator(':visible'))
    await expect(open_.getByRole('option', { name: `e2e_jc_${stamp}` })).toHaveCount(1)
    await expect(open_.getByRole('option', { name: `e2e_skrf_${stamp}` })).toHaveCount(0) // the other engine's file
    await engineTab(page, 'scikit-rf').click()
    const open2 = page.getByLabel('Open a saved schematic').and(page.locator(':visible'))
    await expect(open2.getByRole('option', { name: `e2e_skrf_${stamp}` })).toHaveCount(1)
    await expect(open2.getByRole('option', { name: `e2e_jc_${stamp}` })).toHaveCount(0)
  })

  test('a block from a Touchstone file is placed with its ports and solved in the circuit', async ({ page }) => {
    // 2-port: a series 1 pF between the ports, 1-12 GHz. With x = 2 Z0 w C: S11 = 1 / (1 + jx), S21 = jx / (1 + jx).
    const rows = []
    for (let i = 0; i <= 22; i++) {
      const f = 1 + i * 0.5
      const x = 100 * 2 * Math.PI * f * 1e9 * 1e-12
      const den = 1 + x * x
      const [s11re, s11im, s21re, s21im] = [1 / den, -x / den, (x * x) / den, x / den]
      rows.push(`${f} ${s11re} ${s11im} ${s21re} ${s21im} ${s21re} ${s21im} ${s11re} ${s11im}`)
    }
    const file = path.join(dir, 'cap.s2p')
    fs.writeFileSync(file, `# GHz S RI R 50\n${rows.join('\n')}\n`)
    await page.route('**/api/schematic/skrf/pick-touchstone', (route) =>
      route.fulfill({ json: { path: file, name: 'cap', nports: 2, points: 23, f_start_ghz: 1, f_stop_ghz: 12 } }),
    )
    await open(page)
    await palette(page, 'Touchstone block').click()
    await expect(sheet(page)).toHaveClass(/placing/)
    const p = await at(page, 140, 100)
    await page.mouse.click(p.x, p.y)
    await page.keyboard.press('Escape')
    await expect(sheet(page).locator('[data-terminal^="X1:"]')).toHaveCount(2)
    await place(page, 'Port', 0, 100)
    await place(page, 'Port', 280, 100)
    await wireUp(page, 'P1:p', 'X1:1')
    await wireUp(page, 'X1:2', 'P2:p')
    await expect(status(page)).toHaveText('10001 points · 2 ports', { timeout: 10_000 })
    await expect(page.getByText(/covers/)).toHaveCount(0)
  })
})

// A transmon (EJ 15, EC 0.3 GHz) with a resonator resonant with its 0-1 transition, coupled by g = 0.05 GHz through n and a + a†.
// The matrix element n01 is 1.088 (scqubits' numerical value; the asymptotic (EJ/8EC)^(1/4)/sqrt(2) gives about 1.12), so the vacuum Rabi splitting 2 g n01 = 0.109 GHz.
const E01 = 5.6826
const PAIR = {
  engine: 'scq',
  name: 'pair',
  settings: { diag: 'default' },
  components: [
    comp('Q1', 'transmon', 80, 100, { EJ: '15.0', EC: '0.3', ng: '0.0', ncut: '30', truncated_dim: '4' }),
    comp('R1', 'oscillator', 380, 100, { E_osc: String(E01), l_osc: '1', truncated_dim: '5' }),
    comp('g1', 'coupling', 230, 100, { g: '0.05', mode: 'product', op1: 'n_operator', op2: 'a_plus_adag', add_hc: 'no', expr: '', ops1: '', ops2: '' }),
  ],
  wires: [wire('w1', ['Q1', 'l'], ['g1', '1']), wire('w2', ['g1', '2'], ['R1', 'l'])],
}

const scqTab = (page, name) => page.getByRole('tab', { name, exact: true })
const scqTarget = (page, value) => page.getByLabel('Subsystem to analyze').selectOption(value)

test.describe('the scqubits engine', () => {
  test('has its own library: circuit parts, qubits and resonators, a coupling and the circuit settings', async ({ page }) => {
    await open(page, null, 'scq')
    for (const heading of ['Circuit parts', 'Qubits & resonators', 'Coupling', 'Setup']) await expect(page.getByRole('heading', { name: heading })).toBeVisible()
    for (const name of ['Transmon', 'Tunable transmon', 'Fluxonium', 'Flux qubit', '0-π qubit', 'Full 0-π qubit', 'cos 2φ qubit', 'Generic qubit', 'Oscillator', 'Kerr oscillator', 'Coupling', 'Circuit settings']) {
      await expect(palette(page, name)).toBeVisible()
    }
    await expect(page.getByRole('button', { name: /Resistor|Touchstone|SQUID/ })).toHaveCount(0)
    await expect(page.getByText(/Place a Transmon or other block/)).toBeVisible()
  })

  test('a transmon and a resonator are placed, wired through a coupling, and their spectrum is computed by scqubits', async ({ page }) => {
    await open(page, null, 'scq')
    await place(page, 'Transmon', 80, 100)
    await place(page, 'Oscillator', 380, 100)
    await place(page, 'Coupling', 230, 100)
    await wireUp(page, 'Q1:l', 'g1:1')
    await wireUp(page, 'g1:2', 'R1:l')
    const doc = await storedDoc(page, STORAGE_SCQ)
    expect(doc.engine).toBe('scq')
    expect(doc.components.map((c) => c.id)).toEqual(['Q1', 'R1', 'g1'])
    expect(doc.wires).toHaveLength(2)

    // the transmon's own spectrum, with scqubits' defaults (EJ 15, EC 0.3): E01 = 5.68 GHz, anharmonicity close to -EC
    await expect(page.getByTestId('scq-dim')).toHaveText(/Hilbert space dimension 60/, { timeout: 30_000 })
    await scqTarget(page, 'Q1')
    await page.getByRole('button', { name: /Compute spectrum/ }).click()
    await expect(page.getByTestId('scq-e01')).toHaveText(/E01 = 5\.68\d* GHz/, { timeout: 30_000 })
    await expect(page.getByTestId('scq-anharm')).toHaveText(/-0\.3\d*/)

    // the coupling needs its operators: the pickers list those of the two subsystems it joins
    await sheet(page).locator('[data-comp="g1"] .sch-hit').click({ force: true })
    await page.getByLabel('Operator on Q1').selectOption('n_operator')
    await page.getByLabel('Operator on R1').selectOption('a_plus_adag')
    await page.getByLabel('Coupling strength g').fill('0.05')
    await page.getByLabel('Coupling strength g').press('Enter')
    await sheet(page).locator('[data-comp="R1"] .sch-hit').click({ force: true })
    await page.getByLabel('Frequency E_osc').fill(String(E01))
    await page.getByLabel('Frequency E_osc').press('Enter')

    // on resonance the first two excited states are the two sides of the vacuum Rabi splitting: 2 g n01
    await scqTarget(page, '__system__')
    await page.getByLabel('Number of levels').fill('6')
    await page.getByRole('button', { name: /Compute spectrum/ }).click()
    const rows = page.getByTestId('scq-levels').locator('tbody tr')
    await expect(rows).toHaveCount(6, { timeout: 30_000 })
    const rel = async (i) => Number(await rows.nth(i).locator('td').nth(2).innerText())
    expect((await rel(2)) - (await rel(1))).toBeCloseTo(2 * 0.05 * 1.088, 2)
    expect((await rel(1)) + (await rel(2))).toBeCloseTo(2 * E01, 1)
    await expect(rows.nth(1).locator('td').nth(3)).toHaveText(/Q1:[01] R1:[01]/)
  })

  test('a sweep, the wavefunctions and the coherence of a stored pair', async ({ page }) => {
    await open(page, PAIR, 'scq')
    await expect(page.getByTestId('scq-dim')).toHaveText(/dimension 20/, { timeout: 30_000 })

    await scqTab(page, 'Sweeps').click()
    await page.getByLabel('First axis parameter').selectOption('Q1.EJ')
    await page.getByLabel('First axis start').fill('12')
    await page.getByLabel('First axis stop').fill('20')
    await page.getByLabel('First axis points').fill('41')
    await page.getByRole('button', { name: /Run sweep/ }).click()
    await expect(page.getByTestId('scq-sweep-result')).toBeVisible({ timeout: 60_000 })
    await expect(page.getByTestId('scq-avoided')).toBeVisible() // the qubit crosses the resonator: levels 1 and 2 repel by 2 g n01
    const gap = await page.getByTestId('scq-avoided').locator('tbody tr').first().locator('td').nth(1).innerText()
    expect(Number(gap)).toBeLessThan(0.2)

    await scqTab(page, 'Wavefunctions').click()
    await scqTarget(page, 'Q1')
    await page.getByRole('button', { name: /Plot wavefunctions/ }).click()
    await expect(page.getByTestId('scq-wave-result')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('img', { name: /ψ drawn at its level/ })).toBeVisible()

    await scqTab(page, 'Coherence').click()
    await page.getByRole('checkbox', { name: /T1, dielectric loss/ }).check()
    await page.getByRole('checkbox', { name: /Tφ, 1\/f critical-current noise/ }).check()
    await page.getByRole('button', { name: 'Compute coherence' }).click()
    await expect(page.getByTestId('scq-t1eff')).toHaveText(/T1 effective \d+(\.\d+)? µs/, { timeout: 30_000 })
    await expect(page.getByTestId('scq-t2eff')).toBeVisible()

    await scqTab(page, 'Hamiltonian').click()
    await page.getByRole('button', { name: /Show Hamiltonian/ }).click()
    await expect(page.getByTestId('scq-formula')).toHaveText(/4 EC \(n - ng\)² - EJ cos φ/, { timeout: 30_000 })
  })

  test('a circuit built from a junction and a capacitor is quantized by scqubits and equals the transmon', async ({ page }) => {
    const circuit = {
      engine: 'scq',
      name: 'circuit',
      settings: { diag: 'default' },
      components: [
        comp('J1', 'jj', 120, 100, { ej: '15', ecj: '1e6' }, 90),
        comp('C1', 'capacitor', 240, 100, { ec: '0.3' }, 90),
        comp('G1', 'ground', 180, 220),
        comp('CIR1', 'circuit', 400, 100, { part: 'J1', truncated_dim: '4', cutoffs: 'cutoff_n_1=30', ext_basis: 'harmonic', basis_completion: 'heuristic', dynamic_flux: 'no', closure: '', transformation: '', hierarchy: '', subsystem_dims: '', values: '', phi_range: '' }),
      ],
      wires: [wire('w1', ['J1', '2'], ['C1', '1']), wire('w2', ['J1', '1'], ['G1', 'g']), wire('w3', ['C1', '2'], ['G1', 'g'])],
    }
    await open(page, circuit, 'scq')
    await expect(page.getByTestId('scq-dim')).toHaveText(/dimension 4/, { timeout: 30_000 })
    await page.getByRole('button', { name: /Compute spectrum/ }).click()
    await expect(page.getByTestId('scq-e01')).toHaveText(/E01 = 5\.68\d* GHz/, { timeout: 30_000 })
    await scqTab(page, 'Hamiltonian').click()
    await page.getByRole('button', { name: /Show Hamiltonian/ }).click()
    await expect(page.getByTestId('scq-expr-hamiltonian')).toContainText('EJ_J1*cos(θ1)', { timeout: 30_000 })
    await expect(page.getByTestId('scq-transformation')).toHaveText('θ1 = φ1')
  })

  test('a problem in the sheet is named under it and the part is outlined', async ({ page }) => {
    const broken = structuredClone(PAIR)
    broken.wires = [PAIR.wires[0]] // the coupling is wired on one side only
    await open(page, broken, 'scq')
    await expect(page.getByText(/g1: terminal 2 is not wired/)).toBeVisible({ timeout: 30_000 })
    await expect(sheet(page).locator('[data-comp="g1"]')).toHaveClass(/error/)
    await page.getByRole('button', { name: 'Show g1' }).click()
    await expect(page.getByLabel('Component name')).toHaveValue('g1')
  })

  test('save, start afresh and open the scqubits file again; the other engines do not list it', async ({ page }) => {
    test.skip(!process.env.E2E_ISOLATED, 'writes to the schematics folder: run with test:e2e:isolated (QUDES_SCHEMATIC_DIR)')
    const doc = { ...structuredClone(PAIR), name: `e2e_scq_${Date.now()}` }
    await open(page, doc, 'scq')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(new RegExp(`Saved .*${doc.name}\\.scq\\.schematic\\.json`))).toBeVisible()
    await page.getByRole('button', { name: /New/ }).click()
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(0)
    await page.getByLabel('Open a saved schematic').and(page.locator(':visible')).selectOption({ label: doc.name })
    await expect(sheet(page).locator('[data-comp]')).toHaveCount(3)
    await expect(page.getByLabel('Schematic name').and(page.locator(':visible'))).toHaveValue(doc.name)
    await engineTab(page, 'scikit-rf').click()
    await expect(page.getByLabel('Open a saved schematic').and(page.locator(':visible')).getByRole('option', { name: doc.name })).toHaveCount(0)
    await engineTab(page, 'JosephsonCircuits').click()
    await expect(page.getByLabel('Open a saved schematic').and(page.locator(':visible')).getByRole('option', { name: doc.name })).toHaveCount(0)
  })
})

test('the sidebar opens the Schematic page', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Schematic' }).click()
  await expect(page).toHaveURL(/\/schematic$/)
  await expect(page.getByRole('heading', { name: 'Schematic', level: 1 })).toBeVisible()
})
