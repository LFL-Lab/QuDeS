// Records the media of the written guides: a screenshot of every step (with the highlight ring) and
// a short video clip for gesture steps, by replaying each tutorial through the real tour UI.
//
//   npm run tutorials:capture                          every tutorial (slow: minutes to an hour)
//   TUTORIALS=toggle-light-dark-mode,hpc npm run tutorials:capture
//
// Output (committed, served by Vite from public/): public/tutorials/media/<tutorial>/<step>.webp|.webm and
// manifest.json (which files exist, read by the guide so it never asks for a missing file).
// Not a test: it is skipped unless CAPTURE=1 (set by scripts/capture-tutorials.mjs).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@playwright/test'
import { loadRegistry, loadSetups, runTutorial } from './tutorials/runner.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MEDIA = path.join(HERE, '..', 'public', 'tutorials', 'media')
const FFMPEG = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright')
// CAPTURE_VIEWPORT=1280x720 for tutorials whose canvas clicks were tuned at the default Playwright size
const [VW, VH] = (process.env.CAPTURE_VIEWPORT || '1280x800').split('x').map(Number)
const VIEWPORT = { width: VW, height: VH }

function findFfmpeg() {
  if (process.env.FFMPEG) return process.env.FFMPEG
  // Playwright's own ffmpeg (VP8 encoder) lives next to its browsers: ms-playwright/ffmpeg-*/ffmpeg-<os>
  const roots = [FFMPEG, path.join(os.homedir(), '.cache', 'ms-playwright'), path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')]
  for (const root of roots) {
    if (!fs.existsSync(root)) continue
    for (const d of fs.readdirSync(root).filter((n) => n.startsWith('ffmpeg-'))) {
      for (const f of fs.readdirSync(path.join(root, d))) if (/^ffmpeg-(win64\.exe|linux|mac)/.test(f)) return path.join(root, d, f)
    }
  }
  return null
}

// A cursor that is visible in recordings, and CSS that hides the coach card (the guide's own text
// replaces it) while keeping a calm highlight ring around the target.
const NO_CURSOR = `
(() => {
  const css = document.createElement('style')
  css.textContent = '.tour-card { opacity: 0 !important; pointer-events: none !important; } .tour-ring { animation: none !important; transition: none !important; box-shadow: 0 0 0 4px rgba(47,111,237,.30) !important; }'
  const start = () => document.head.appendChild(css)
  if (document.head) start(); else document.addEventListener('DOMContentLoaded', start)
})()`

const INIT = `
(() => {
  const css = document.createElement('style')
  css.textContent = \`
    .tour-card { opacity: 0 !important; pointer-events: none !important; }
    .tour-ring { animation: none !important; transition: none !important;
      box-shadow: 0 0 0 4px rgba(47,111,237,.30) !important; }
    #__cursor { position: fixed; z-index: 2147483647; width: 22px; height: 22px; margin: -3px 0 0 -3px; pointer-events: none;
      transition: left .8s ease-in-out, top .8s ease-in-out; left: -50px; top: -50px;
      background: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path d='M3 2l7 19 3-8 8-3z' fill='white' stroke='black' stroke-width='1.5' stroke-linejoin='round'/></svg>") no-repeat; }
    .__ripple { position: fixed; z-index: 2147483646; width: 30px; height: 30px; margin: -15px 0 0 -15px; border-radius: 50%;
      border: 2px solid #2f6fed; pointer-events: none; animation: __rip .5s ease-out forwards; }
    @keyframes __rip { from { transform: scale(.3); opacity: 1 } to { transform: scale(1.4); opacity: 0 } }\`
  const start = () => {
    document.head.appendChild(css)
    const c = document.createElement('div'); c.id = '__cursor'; document.body.appendChild(c)
    window.addEventListener('mousemove', (e) => { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px' }, true)
    window.addEventListener('mousedown', (e) => {
      const r = document.createElement('div'); r.className = '__ripple'; r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px'
      document.body.appendChild(r); setTimeout(() => r.remove(), 600)
    }, true)
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start)
})()`

async function toWebp(page, png, { maxWidth = 1000, quality = 0.74 } = {}) {
  const b64 = await page.evaluate(
    async ({ data, maxWidth, quality }) => {
      const img = new Image()
      img.src = 'data:image/png;base64,' + data
      await img.decode()
      const s = Math.min(1, maxWidth / img.width)
      const c = document.createElement('canvas')
      c.width = Math.round(img.width * s)
      c.height = Math.round(img.height * s)
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
      return c.toDataURL('image/webp', quality).split(',')[1]
    },
    { data: png.toString('base64'), maxWidth, quality },
  )
  return Buffer.from(b64, 'base64')
}

// step.shot: omitted/'full' = whole window; 'target' = zoom on the step's target; { around: spec, pad: px } = zoom on another element
async function shotClip(pg, step) {
  const s = step.shot
  if (!s || s === 'full') return undefined
  const spec = typeof s === 'object' ? s.around : step.target
  const pad = (typeof s === 'object' && s.pad) || 16
  const el = (await pg.evaluateHandle((sp) => window.__tt.resolveTarget(sp), spec)).asElement()
  const box = el && (await el.boundingBox())
  if (!box) return undefined
  const x = Math.max(0, box.x - pad)
  const y = Math.max(0, box.y - pad)
  return { x, y, width: Math.min(VIEWPORT.width - x, box.width + 2 * pad), height: Math.min(VIEWPORT.height - y, box.height + 2 * pad) }
}

const wantsClip = (step) => step.clip !== false && (step.clip === true || (step.do || []).some((a) => 'world' in a || 'drag' in a))

function sliceClip(ffmpeg, raw, out, startS, durS) {
  const r = spawnSync(ffmpeg, ['-y', '-loglevel', 'error', '-ss', String(Math.max(0, startS)), '-t', String(durS), '-i', raw, '-vf', 'scale=960:-2', '-r', '12', '-c:v', 'libvpx', '-b:v', '220k', '-crf', '36', '-an', out])
  return r.status === 0 && fs.existsSync(out)
}

const registry = await loadRegistry()
const setups = await loadSetups()
const only = process.env.TUTORIALS?.split(',').filter(Boolean)

test.describe('capture', () => {
  test.skip(!process.env.CAPTURE, 'media capture only runs through scripts/capture-tutorials.mjs')
  const ffmpeg = findFfmpeg()
  const manifestFile = path.join(MEDIA, 'manifest.json')

  for (const t of registry.tutorials) {
    if (only?.length && !only.includes(t.id) && !only.includes(t.sectionId)) continue
    test(t.id, async ({ browser }, testInfo) => {
      test.skip(!!t.noAutomation, String(t.noAutomation))
      test.setTimeout(Number(process.env.CAPTURE_TIMEOUT || 600_000))
      const videoDir = testInfo.outputPath('video')
      const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: 'light', deviceScaleFactor: Number(process.env.CAPTURE_DPR || 2), ...(process.env.CAPTURE_VIDEO === '0' ? {} : { recordVideo: { dir: videoDir, size: VIEWPORT } }) })
      const page = await context.newPage()
      // CAPTURE_CURSOR=0: no fake cursor / click ripple (a few drag gestures behave differently with it)
      await page.addInitScript(process.env.CAPTURE_CURSOR === '0' ? NO_CURSOR : INIT)
      const t0 = Date.now()
      const dir = path.join(MEDIA, t.id)
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(dir, { recursive: true })
      const made = {}
      const spans = []
      let mark = 0
      try {
        await runTutorial(page, t, setups, {
          pace: Number(process.env.CAPTURE_PACE ?? 700),
          slow: Number(process.env.CAPTURE_SLOW ?? 1800), // the cursor glides to each target and rests before the click
          async beforeStep(pg, tut, step) {
            await pg.waitForTimeout(700) // let the ring settle and the viewer read
            if (step.shot !== false && (step.target || step.route)) {
              // A typed password is never shown in a recorded image, not even after the eye reveals it.
              const mask = [pg.locator('[aria-label="Password"]'), pg.locator('input[type="password"]')]
              const png = await pg.screenshot({ type: 'png', clip: await shotClip(pg, step), mask, maskColor: '#9aa0a6' })
              fs.writeFileSync(path.join(dir, `${step.id}.webp`), await toWebp(pg, png))
              made[step.id] = { ...(made[step.id] || {}), image: true }
            }
            mark = Date.now() - t0
          },
          async afterActions(pg, tut, step) {
            await pg.waitForTimeout(500)
            if (wantsClip(step)) spans.push({ step, from: mark, to: Date.now() - t0 })
          },
        })
      } finally {
        await context.close()
      }
      const raw = process.env.CAPTURE_VIDEO === '0' ? null : await page.video().path()
      if (ffmpeg && raw) {
        for (const { step, from, to } of spans) {
          const dur = Math.min(25, (to - from) / 1000 + 0.8)
          if (sliceClip(ffmpeg, raw, path.join(dir, `${step.id}.webm`), from / 1000 - 0.3, dur)) made[step.id] = { ...(made[step.id] || {}), clip: true }
        }
      }
      // manifest: replace this tutorial's entries
      const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : {}
      for (const k of Object.keys(manifest)) if (k.startsWith(`${t.id}/`)) delete manifest[k]
      for (const [sid, v] of Object.entries(made)) manifest[`${t.id}/${sid}`] = v
      fs.mkdirSync(MEDIA, { recursive: true })
      fs.writeFileSync(manifestFile, JSON.stringify(Object.fromEntries(Object.entries(manifest).sort()), null, 0))
    })
  }
})
