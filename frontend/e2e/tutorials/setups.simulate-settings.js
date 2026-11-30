// Start-state presets for the "Simulate: settings" tutorials (content/simulate-settings.js).
// Merged with setups.js by the runner. Each is (page, env) => Promise, run BEFORE the first navigation.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect } from '@playwright/test'

const VIEWER_KEY = 'ansysSim.designViewer.v1'

// Put values into the Model & GDS settings the browser keeps for the practice chip (what typing them would do). A key
// that is already stored wins, so a value the user changed is never put back by a reload.
async function storeModel(page, env, patch) {
  const key = `ansysSim.simSettings.v1:${env.scriptPath}`
  await page.addInitScript(
    ([k, p]) => {
      try {
        const cur = JSON.parse(localStorage.getItem(k) || 'null') || { version: 1, settings: {} }
        cur.settings = cur.settings || {}
        const model = cur.settings.model || {}
        for (const name of Object.keys(p)) if (!(name in model)) model[name] = p[name]
        cur.settings.model = model
        localStorage.setItem(k, JSON.stringify(cur))
      } catch {
        // storage blocked: the defaults apply
      }
    },
    [key, patch],
  )
}

// The substrate's and the practice chip's metal layer's thickness, as a user types them on Model & GDS (illustrative
// values: the app has no process thicknesses of its own). Merged into what is stored; a value already there wins. Put it
// after presets that store settings only when none are stored yet.
async function storeThickness(page, env) {
  const key = `ansysSim.simSettings.v1:${env.scriptPath}`
  await page.addInitScript((k) => {
    try {
      const cur = JSON.parse(localStorage.getItem(k) || 'null') || { version: 1, settings: {} }
      cur.settings = cur.settings || {}
      const model = cur.settings.model || {}
      if (!('substrate_thickness' in model) || model.substrate_thickness === '') model.substrate_thickness = 430
      const rows = Array.isArray(model.layers) ? model.layers : []
      const row = rows.find((r) => r && String(r.key) === '1')
      if (!row) rows.push({ key: '1', layer: 1, thickness: 150 })
      else if (row.thickness === '' || row.thickness == null) row.thickness = 150
      model.layers = rows
      cur.settings.model = model
      localStorage.setItem(k, JSON.stringify(cur))
    } catch {
      // storage blocked: the fields stay empty
    }
  }, key)
}

export default {
  // The process thicknesses typed (the same state THICKNESS_SET in content/_simulate-settings-kit.js checks).
  'sim-thickness-set': storeThickness,

  // The cross-section line (Q2D, Palace Mode analysis) across the practice chip's qubit: what drawing it in the
  // viewer or typing A and B would store (mm, design coordinates).
  'sim-xsection-line': (page, env) => storeModel(page, env, { xsec_x1: 0, xsec_y1: -0.4, xsec_x2: 0, xsec_y2: 0.4 }),

  // The settings panel starts on the "Build & results" tab (not on a tab the tutorial is about), so that the
  // first step "open the X tab" is a real step. Only applies while the browser has no stored choice yet.
  'sim-tab-build': async (page) => {
    await page.addInitScript((key) => {
      try {
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ simTab: 'build', simCollapsed: false }))
      } catch {
        // storage blocked: the default tab applies
      }
    }, VIEWER_KEY)
  },

  // The practice chip with one drawn junction (wire from Q1's top pad up into the ground plane, one point
  // on it, named JJ1) - what the Junction tool (J) produces. Run after 'design-loaded'.
  'design-with-junction': async (page) => {
    const res = await page.request.post('/api/design/junctions', {
      data: {
        wires: [{ id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0.06], [0, 0.3]] }],
        points: [{ id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.2], length_um: 2 }],
      },
    })
    expect(res.ok(), await res.text()).toBeTruthy()
  },

  // "Export settings" saves a file (download) and "Import settings" opens the native file dialog: answer the
  // dialog with the file that was just exported, like a user choosing it.
  'settings-file-roundtrip': async (page) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qudes-settings-'))
    let saved = null
    page.on('download', async (d) => {
      const file = path.join(dir, d.suggestedFilename())
      await d.saveAs(file)
      saved = file // only once it is on disk: the file chooser below waits for it
    })
    page.on('filechooser', async (chooser) => {
      for (let i = 0; i < 100 && !saved; i += 1) await page.waitForTimeout(100)
      await chooser.setFiles(saved)
    })
  },
}
