import { describe, expect, it } from 'vitest'
import { buildRegistry, followUps, validateRegistry } from './registry.js'
import { registry } from './index.js'

// The catalog: sections -> tutorials -> steps. validateRegistry() lists everything that would make a
// tutorial misbehave (duplicate ids, dangling links, steps without a way to finish ...); the real content
// must have none, so a broken tutorial file fails here before anyone opens the panel.
const step = (over = {}) => ({ id: 's1', title: 'Do it', text: 'Do it.', ...over })
const tut = (over = {}) => ({
  id: 'a-tutorial',
  title: 'A tutorial',
  summary: 'Sum.',
  level: 'beginner',
  minutes: 1,
  questions: ['how do I'],
  steps: [step()],
  ...over,
})
const build = (...tutorials) => buildRegistry([{ id: 'sec', title: 'Sec', tutorials }])

describe('buildRegistry', () => {
  it('orders sections by `order`, then title, and indexes tutorials by id', () => {
    const r = buildRegistry([
      { id: 'b', title: 'B', order: 2, tutorials: [tut({ id: 'two' })] },
      { id: 'a', title: 'A', order: 1, tutorials: [tut({ id: 'one' })] },
    ])
    expect(r.sections.map((s) => s.id)).toEqual(['a', 'b'])
    expect(r.byId.get('two').sectionTitle).toBe('B')
    expect(r.tutorials.map((t) => t.id)).toEqual(['one', 'two'])
  })
  it('followUps lists the tutorials that name an id as a prerequisite', () => {
    const r = build(tut({ id: 'first' }), tut({ id: 'second', prerequisites: ['first'] }))
    expect(followUps(r, 'first').map((t) => t.id)).toEqual(['second'])
  })
})

describe('validateRegistry', () => {
  it('accepts a well-formed tutorial', () => {
    expect(validateRegistry(build(tut()))).toEqual([])
  })
  it.each([
    ['a non-kebab id', tut({ id: 'Bad_Id' }), /kebab-case/],
    ['no steps', tut({ steps: [] }), /no steps/],
    ['no questions', tut({ questions: [] }), /questions/],
    ['an unknown level', tut({ level: 'expert' }), /level/],
    ['zero minutes', tut({ minutes: 0 }), /minutes/],
    ['a dangling prerequisite', tut({ prerequisites: ['ghost'] }), /unknown tutorial "ghost"/],
    ['a dangling related link', tut({ related: ['ghost'] }), /unknown tutorial "ghost"/],
    ['a step without id', tut({ steps: [step({ id: '' })] }), /kebab-case id/],
    ['duplicate step ids', tut({ steps: [step(), step()] }), /duplicate step id/],
    ['a step without text', tut({ steps: [step({ text: '' })] }), /missing text/],
    ['a done with two conditions', tut({ steps: [step({ target: '#x', done: { click: true, appear: '#y' } })] }), /exactly one/],
    ['click:true without a target', tut({ steps: [step({ done: { click: true } })] }), /needs a target/],
  ])('reports %s', (_name, t, re) => {
    expect(validateRegistry(build(t)).join('\n')).toMatch(re)
  })
  it('reports a duplicate tutorial id across sections', () => {
    const r = buildRegistry([
      { id: 'a', title: 'A', tutorials: [tut()] },
      { id: 'b', title: 'B', tutorials: [tut()] },
    ])
    expect(validateRegistry(r).join('\n')).toMatch(/duplicate id/)
  })
})

describe('the shipped catalog', () => {
  it('has no validation problems', () => {
    expect(validateRegistry(registry)).toEqual([])
  })
  it('has real content in every section', () => {
    for (const s of registry.sections) expect(s.tutorials.length, s.id).toBeGreaterThan(0)
  })
  it('gives every tutorial 5+ search phrasings', () => {
    const thin = registry.tutorials.filter((t) => (t.questions || []).length < 5).map((t) => t.id)
    expect(thin).toEqual([])
  })
  it('points every `route` at a page of the app', () => {
    const ok = /^\/(design(\/builder)?|simulate(\/mesh)?|schematic|results|modules(\/.*)?|tracker|hpc|gds4fab|knowledge(\/.*)?|tutorials(\/.*)?)?$/
    const bad = registry.tutorials.flatMap((t) => t.steps.filter((s) => s.route && !ok.test(s.route)).map((s) => `${t.id}/${s.id}: ${s.route}`))
    expect(bad).toEqual([])
  })
  it('keeps step texts free of raw HTML', () => {
    const bad = registry.tutorials.flatMap((t) => t.steps.filter((s) => /<\/?[a-z][^>]*>/i.test(`${s.title} ${s.text} ${s.detail || ''}`)).map((s) => `${t.id}/${s.id}`))
    expect(bad).toEqual([])
  })
  it('keeps step texts and typed values free of control characters (a lone backslash in a Windows path)', () => {
    // eslint-disable-next-line no-control-regex
    const ctl = /[\u0000-\u001f]/
    const bad = registry.tutorials.flatMap((t) => t.steps
      .filter((s) => ctl.test(`${s.title} ${s.text} ${s.detail || ''}`) || (s.do || []).some((a) => ctl.test(String(a.value ?? ''))))
      .map((s) => `${t.id}/${s.id}`))
    expect(bad).toEqual([])
  })
})
