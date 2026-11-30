import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { registry } from '../index.js'
import { CASES } from './benchmark.js'
import { embedderFromFiles } from './embed.js'
import { buildIndex, search } from './engine.js'

// Benchmark of the tutorial search on the REAL catalog, with problems written the way users say them
// (deliberately NOT copied from the tutorials' own `questions`, or it would only test exact matching).
// Each case lists the tutorial(s) that really answer it; one of them must be in the top 3.
// When a phrasing is not understood, fix the tutorial's `questions`/`troubleshooting` or the thesaurus
// (search/thesaurus.js) - and add the phrasing here so it stays understood.
const dir = path.join(__dirname, '..', '..', '..', 'public', 'tutorials', 'search-model')
const haveModel = fs.existsSync(path.join(dir, 'embeddings.bin'))
const embedder = haveModel
  ? embedderFromFiles({
      meta: JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')),
      vocabText: fs.readFileSync(path.join(dir, 'vocab.txt'), 'utf8'),
      bytes: new Uint8Array(fs.readFileSync(path.join(dir, 'embeddings.bin'))),
    })
  : null
const smart = buildIndex(registry, embedder)
const basic = buildIndex(registry, null)
const ids = (index, q) => search(index, q, { limit: 3 }).map((r) => r.tutorial.id)


// The benchmark is a deliberately hard set (jargon-free paraphrases of what the tutorials say), so the gates are
// rates, not "every phrasing": when a rate drops, the message lists exactly which phrasings were lost.
function rates(index) {
  let top1 = 0
  let top3 = 0
  const missed = []
  for (const [q, want] of CASES) {
    const got = ids(index, q)
    if (want.includes(got[0])) top1++
    if (want.some((id) => got.includes(id))) top3++
    else missed.push(q)
  }
  return { top1: top1 / CASES.length, top3: top3 / CASES.length, missed }
}

describe('search benchmark cases', () => {
  it('only name tutorials that exist', () => {
    const missing = CASES.flatMap(([q, want]) => want.filter((id) => !registry.byId.has(id)).map((id) => `${q}: ${id}`))
    expect(missing).toEqual([])
  })
})

describe.skipIf(!haveModel)('search benchmark: real problems -> the right tutorial', () => {
  const r = rates(smart)
  it('puts the right tutorial in the top 3 for at least 78% of the phrasings', () => {
    expect(r.top3, 'missed: ' + r.missed.join(' | ')).toBeGreaterThanOrEqual(0.78)
  })
  it('puts it first for at least 55%', () => {
    expect(r.top1).toBeGreaterThanOrEqual(0.55)
  })
})

describe('search benchmark without the language model (keyword + concepts only)', () => {
  it('still finds most of them (the model is an upgrade, not a dependency)', () => {
    const r = rates(basic)
    expect(r.top3, 'missed: ' + r.missed.join(' | ')).toBeGreaterThan(0.6)
  })
})

describe('search quality rules', () => {
  it('returns nothing for text that is not about the app', () => {
    for (const q of ['zzz qqq', 'what is the weather like today', 'banana bread recipe']) expect(search(smart, q), q).toEqual([])
  })
  it('a single topic word returns tutorials about that topic', () => {
    for (const w of ['mesh', 'junction', 'queue']) expect(search(smart, w).length, w).toBeGreaterThan(0)
  })
  it('answers in a few milliseconds', () => {
    // the best of a few rounds after a warm-up: a busy machine (or coverage instrumentation) slows single rounds
    search(smart, 'my port points the wrong way')
    let best = Infinity
    for (let round = 0; round < 5; round++) {
      const t0 = performance.now()
      for (let i = 0; i < 5; i++) search(smart, 'my port points the wrong way')
      best = Math.min(best, (performance.now() - t0) / 5)
    }
    expect(best).toBeLessThan(60)
  })
  it('respects the level filter', () => {
    for (const r of search(smart, 'mesh', { level: 'advanced' })) expect(r.tutorial.level).toBe('advanced')
  })
})
