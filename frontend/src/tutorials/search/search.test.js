import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cosine, embedderFromFiles, preTokenize, wordPiece } from './embed.js'
import { buildIndex, search } from './engine.js'
import { conceptsOf } from './thesaurus.js'
import { buildRegistry } from '../registry.js'
import { editDistance, nearestTerm, stem, terms } from './text.js'

// Search building blocks: text handling, the offline sentence-embedding model, the thesaurus, and the
// ranking on a small synthetic catalog (the benchmark on the REAL catalog is engine.test.js).

describe('text', () => {
  it('stems plurals and verb endings to one form', () => {
    expect(stem('meshes')).toBe(stem('meshing'))
    expect(stem('ports')).toBe(stem('port'))
    expect(stem('sized')).toBe(stem('sizing'))
    expect(stem('stopped')).toBe(stem('stop'))
  })
  it('leaves short words and numbers alone', () => {
    expect(stem('via')).toBe('via')
    expect(stem('50')).toBe('50')
  })
  it('terms drops stop words', () => {
    expect(terms('How do I add the ports?')).toEqual([stem('add'), stem('ports')])
  })
  it('edit distance counts a swap as one edit', () => {
    expect(editDistance('mesh', 'mehs')).toBe(1)
    expect(editDistance('mesh', 'mash')).toBe(1)
    expect(editDistance('mesh', 'queue', 2)).toBeGreaterThan(2)
  })
  it('nearestTerm repairs typos of longer words only', () => {
    expect(nearestTerm('juction', ['junction', 'port'])).toBe('junction')
    expect(nearestTerm('prt', ['port'])).toBeNull()
    expect(nearestTerm('zzzzzz', ['junction'])).toBeNull()
  })
})

describe('WordPiece + static embeddings', () => {
  const vocab = new Map(Object.entries({ '[UNK]': 1, un: 2, '##able': 3, '##believ': 4, hello: 5, ',': 6 }))
  it('pre-tokenizes: lowercases, strips accents, splits punctuation', () => {
    expect(preTokenize('Héllo, World!')).toEqual(['hello', ',', 'world', '!'])
  })
  it('matches the longest word piece first', () => {
    expect(wordPiece('unable', vocab)).toEqual([2, 3])
    expect(wordPiece('hello', vocab)).toEqual([5])
  })
  it('gives [UNK] for a word it cannot cover', () => {
    expect(wordPiece('zzz', vocab)).toEqual([1])
  })

  const dir = path.join(__dirname, '..', '..', '..', 'public', 'tutorials', 'search-model')
  const haveModel = fs.existsSync(path.join(dir, 'embeddings.bin'))
  it.skipIf(!haveModel)('the shipped model ranks paraphrases above unrelated text', () => {
    const e = embedderFromFiles({
      meta: JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')),
      vocabText: fs.readFileSync(path.join(dir, 'vocab.txt'), 'utf8'),
      bytes: new Uint8Array(fs.readFileSync(path.join(dir, 'embeddings.bin'))),
    })
    const q = e.embed('my job has been stuck pending forever')
    expect(Math.hypot(...q)).toBeCloseTo(1, 3) // unit length
    const queue = cosine(q, e.embed('waiting in the queue for a node'))
    const theme = cosine(q, e.embed('switch to dark mode'))
    expect(queue).toBeGreaterThan(theme + 0.1)
    expect(Array.from(e.embed('')).every((x) => x === 0)).toBe(true) // empty text: zero vector, no NaN
  })
})

describe('thesaurus', () => {
  const ids = (text) => [...conceptsOf(text).keys()]
  it('maps symptom words to concepts', () => {
    expect(ids('the button is greyed out')).toContain('disabled')
    expect(ids('my job is stuck pending forever')).toEqual(expect.arrayContaining(['stuck', 'waiting', 'job']))
  })
  it('matches multi-word phrases on stems, ignoring small words', () => {
    expect(ids('I want to go to the dark mode')).toContain('theme')
    expect(ids('switch it to dark mode please')).toContain('theme')
  })
  it('keeps phrases apart that differ only in a small word', () => {
    expect(ids('how do I log in')).toContain('login')
    expect(ids('how do I log in')).not.toContain('logout')
    expect(ids('how do I log out')).toContain('logout')
    expect(ids('how do I log out')).not.toContain('login')
  })
  it('finds nothing in unrelated text', () => {
    expect(ids('the quick brown fox')).toEqual([])
  })
})

// ---------------------------------------------------------------- ranking on a tiny catalog
const t = (id, title, summary, questions, extra = {}) => ({
  id,
  title,
  summary,
  level: 'beginner',
  minutes: 1,
  questions,
  steps: [{ id: 's', title: 'Step', text: 'Do the thing.' }],
  ...extra,
})
const registry = buildRegistry([
  {
    id: 'x',
    title: 'X',
    tutorials: [
      t('check-queue', 'Check how busy the queue is', 'Read the jobs ahead of yours and the estimated wait.', ['my job has been pending forever', 'how long will I wait for the cluster']),
      t('dark-mode', 'Switch between light and dark mode', 'Change the color theme.', ['the screen is too bright', 'I want dark mode']),
      t('fine-mesh-metal', 'Refine the mesh of a qubit pad', 'Ask for smaller mesh elements on selected metal.', ['the mesh is too coarse around my qubit']),
      t('add-wave-port', 'Add a wave port to a feedline', 'Place a wave port at the end of a CPW.', ['how do I add a port to my feedline'], { keywords: ['excitation'] }),
    ],
  },
])
const index = buildIndex(registry) // keyword + concept layers only (no model needed)
const top = (q) => search(index, q).map((r) => r.tutorial.id)

describe('ranking (keyword + concept layers)', () => {
  it('finds a tutorial from a description of the problem, not its title', () => {
    expect(top('my job is stuck and never starts')[0]).toBe('check-queue')
    expect(top('too bright at night')[0]).toBe('dark-mode')
  })
  it('understands synonyms through the thesaurus', () => {
    expect(top('how to refine meshing near the qubit')[0]).toBe('fine-mesh-metal')
    expect(top('where do I set the excitation')[0]).toBe('add-wave-port')
  })
  it('tolerates typos', () => {
    expect(top('wave prot on the feedline')[0]).toBe('add-wave-port')
  })
  it('says why a result matched', () => {
    const r = search(index, 'screen too bright')[0]
    expect(r.reason.kind).toBe('question')
    expect(r.reason.text).toMatch(/too bright/)
  })
  it('returns nothing for an empty or meaningless query and honors the level filter', () => {
    expect(search(index, '   ')).toEqual([])
    expect(top('xqzv wplk')).toEqual([])
    expect(search(index, 'dark mode', { level: 'advanced' })).toEqual([])
  })
})
