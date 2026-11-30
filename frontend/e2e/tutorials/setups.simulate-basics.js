// Start-state presets of the "simulate-basics" tutorials (content/simulate-basics.js).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect } from '@playwright/test'
import { FIXTURES } from '../helpers.js'

const BROKEN_SCRIPT = path.join(FIXTURES, 'e2e_broken.py')
const LAYERS_SCRIPT = path.join(FIXTURES, 'e2e_layers.py')

// ---- a tiny GDS file, written by hand (no GDS library needed): records are [length, type, datatype, data...]
const rec = (type, dtype, data = Buffer.alloc(0)) => {
  const head = Buffer.alloc(4)
  head.writeUInt16BE(4 + data.length, 0)
  head.writeUInt8(type, 2)
  head.writeUInt8(dtype, 3)
  return Buffer.concat([head, data])
}
const int2 = (...v) => {
  const b = Buffer.alloc(2 * v.length)
  v.forEach((x, i) => b.writeInt16BE(x, 2 * i))
  return b
}
const int4 = (...v) => {
  const b = Buffer.alloc(4 * v.length)
  v.forEach((x, i) => b.writeInt32BE(x, 4 * i))
  return b
}
const ascii = (s) => Buffer.from(s.length % 2 ? s + '\0' : s, 'latin1')
// GDS real8: sign, 7-bit excess-64 base-16 exponent, 56-bit mantissa
function real8(x) {
  let exp = 0
  let m = x
  while (m >= 1) { m /= 16; exp++ }
  while (m < 1 / 16) { m *= 16; exp-- }
  const b = Buffer.alloc(8)
  b.writeUInt8(exp + 64, 0)
  let frac = BigInt(Math.round(m * 2 ** 56))
  for (let i = 7; i >= 1; i--) { b.writeUInt8(Number(frac & 0xffn), i); frac >>= 8n }
  return b
}
const rect = (layer, datatype, x0, y0, x1, y1) => {
  const u = (v) => Math.round(v * 1000) // um -> database units (1 nm)
  return Buffer.concat([
    rec(0x08, 0x00),
    rec(0x0d, 0x02, int2(layer)),
    rec(0x0e, 0x02, int2(datatype)),
    rec(0x10, 0x03, int4(u(x0), u(y0), u(x1), u(y0), u(x1), u(y1), u(x0), u(y1), u(x0), u(y0))),
    rec(0x11, 0x00),
  ])
}

// A flat file in micrometers: two pads (layer 1/0, metal) inside a square pocket (1/1, cut-out) and a small
// marker (90/0, a helper layer): the practice chip's qubit without its feed line.
export function writeTutorialGds() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-e2e-gds-'))
  const file = path.join(dir, 'tutorial_chip.gds')
  const date = int2(2026, 1, 1, 0, 0, 0, 2026, 1, 1, 0, 0, 0)
  const buf = Buffer.concat([
    rec(0x00, 0x02, int2(600)),
    rec(0x01, 0x02, date),
    rec(0x02, 0x06, ascii('TUTORIAL')),
    rec(0x03, 0x05, Buffer.concat([real8(0.001), real8(1e-9)])),
    rec(0x05, 0x02, date),
    rec(0x06, 0x06, ascii('TOP')),
    rect(1, 0, -227.5, 15, 227.5, 105),
    rect(1, 0, -227.5, -105, 227.5, -15),
    rect(1, 1, -325, -325, 325, 325),
    rect(90, 0, -5, -5, 5, 5),
    rec(0x07, 0x00),
    rec(0x04, 0x00),
  ])
  fs.writeFileSync(file, buf)
  return file
}

export default {
  // A script with a syntax error is what "Import Python file" picks, so the red "Could not load" box appears.
  // The user then "fixes the file": the next load request (Reload) runs the practice chip instead.
  'load-error-script': async (page, env) => {
    await page.route('**/api/design/pick-file', (route) => route.fulfill({ json: { path: BROKEN_SCRIPT } }))
    let loads = 0
    await page.route('**/api/design/load', (route) => {
      loads += 1
      if (loads === 1) return route.continue()
      return route.continue({ postData: JSON.stringify({ path: env.scriptPath }) })
    })
  },

  // The file window of the GDS import ("Choose GDS file...") answers with a small GDS file written for the run.
  'gds-file-picked': async (page, env) => {
    env.gdsPath = writeTutorialGds()
    await page.route('**/api/gdsfab/pick-open', (route) => route.fulfill({ json: { path: env.gdsPath } }))
  },

  // Q1 only is simulated (Simulation region -> Selected objects), the state "Apply region" leaves behind.
  // Runs after 'design-loaded' (the region needs a loaded design).
  'region-q1': async (page) => {
    const res = await page.request.post('/api/design/region', {
      data: { region: { method: 'objects', components: ['Q1'], extend: { left: 0, right: 0, top: 0, bottom: 0 } } },
      timeout: 60_000,
    })
    expect(res.ok(), await res.text()).toBeTruthy()
  },

  // The two-layer fixture design (Q1 on layer 1, Q2 on layer 2) instead of the practice chip: the Display
  // section then has Layer 1 / Layer 2 checkboxes.
  'layers-design-loaded': async (page) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-e2e-layers-'))
    const dest = path.join(dir, 'e2e_layers.py')
    fs.copyFileSync(LAYERS_SCRIPT, dest)
    const res = await page.request.post('/api/design/load', { data: { path: dest }, timeout: 180_000 })
    expect(res.ok(), await res.text()).toBeTruthy()
    const body = await res.json()
    expect(body.ok, body.error).toBeTruthy()
  },
}
