import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FIXTURE_PARTS, seedComponents } from './e2e/components.js'

// The isolated e2e backend's components folder starts without a bump or hardstop shape (playwright.config.js), as the app
// ships: a shape left there by an earlier run is removed, so the size boxes of the Chip stack panel are the user's.
describe('e2e components folder', () => {
  let tmp
  afterEach(() => tmp && fs.rmSync(tmp, { recursive: true, force: true }))

  it('has a designs folder and no IndiumBump or HardStop, also when an earlier run left them', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qudes-e2e-components-'))
    const designs = path.join(tmp, 'components', 'designs')
    fs.mkdirSync(designs, { recursive: true })
    fs.writeFileSync(path.join(designs, 'IndiumBump.sketch.json'), '{}')
    fs.writeFileSync(path.join(designs, 'Other.sketch.json'), '{}')
    const dir = seedComponents(path.join(tmp, 'components'))
    expect(FIXTURE_PARTS).toEqual(['IndiumBump', 'HardStop'])
    for (const name of FIXTURE_PARTS) expect(fs.existsSync(path.join(dir, 'designs', `${name}.sketch.json`))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'designs', 'Other.sketch.json'))).toBe(true)
  })

  it('is what the isolated backend is pointed at', () => {
    const config = fs.readFileSync(path.join(__dirname, 'playwright.config.js'), 'utf8')
    expect(config).toMatch(/QUDES_SKETCH_DIR:\s*seedComponents\(/)
  })
})
