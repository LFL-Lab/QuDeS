// The tutorial catalog: sections, their tutorials, and their steps, assembled from the files in ./content. There is one
// file per section, and each default-exports a section object. This module is pure data and helpers, with no React
// and no import.meta, so Node scripts such as media capture and validation can use it too.

/** The levels a tutorial can have, easiest first. */
export const LEVELS = ['beginner', 'intermediate', 'advanced']

/**
 * Assembles the catalog.
 *
 * @param {Array<object>} sectionModules The section files, each a section object or a module whose default export
 *   is one.
 * @returns {{sections: Array<object>, tutorials: Array<object>, byId: Map<string, object>}} The sections sorted by
 *   order and title, every tutorial (each with its sectionId and sectionTitle), and the tutorials by id.
 */
export function buildRegistry(sectionModules) {
  const sections = sectionModules
    .map((sectionModule) => sectionModule.default ?? sectionModule)
    .sort((a, b) => (a.order ?? 99) - (b.order ?? 99) || a.title.localeCompare(b.title))
  const tutorials = []
  const byId = new Map()
  for (const section of sections) {
    for (const tutorial of section.tutorials) {
      const full = { ...tutorial, sectionId: section.id, sectionTitle: section.title }
      tutorials.push(full)
      byId.set(tutorial.id, full)
    }
  }
  return { sections, tutorials, byId }
}

// The condition keys a step's "done" object can use. Exactly one is allowed.
const DONE_KEYS = [
  'next',
  'click',
  'key',
  'appear',
  'gone',
  'count',
  'grows',
  'value',
  'changed',
  'checked',
  'text',
  'attr',
  'route',
  'any',
  'all',
]

function checkDone(done, where, problems) {
  if (!done || typeof done !== 'object' || Array.isArray(done)) {
    problems.push(`${where}: "done" must be an object`)
    return
  }
  const keys = Object.keys(done).filter((key) => DONE_KEYS.includes(key))
  if (keys.length !== 1) {
    problems.push(`${where}: "done" needs exactly one of ${DONE_KEYS.join(', ')} (has ${keys.join(', ') || 'none'})`)
  }
  for (const child of done.any || done.all || []) checkDone(child, where, problems)
}

const KEBAB_CASE = /^[a-z0-9]+(-[a-z0-9]+)*$/

/**
 * Checks the catalog for everything that would make a tutorial misbehave at runtime.
 *
 * @param {{sections: Array<object>, tutorials: Array<object>, byId: Map<string, object>}} registry The catalog
 *   from buildRegistry().
 * @returns {string[]} One readable message per problem; empty when the catalog is fine.
 */
export function validateRegistry({ sections, tutorials, byId }) {
  const problems = []
  const sectionIds = new Set()
  for (const section of sections) {
    if (sectionIds.has(section.id)) problems.push(`section ${section.id}: duplicate id`)
    sectionIds.add(section.id)
    if (!section.title) problems.push(`section ${section.id}: no title`)
  }
  const seen = new Set()
  for (const tutorial of tutorials) {
    const at = `tutorial ${tutorial.id}`
    if (!KEBAB_CASE.test(tutorial.id)) problems.push(`${at}: id must be kebab-case`)
    if (seen.has(tutorial.id)) problems.push(`${at}: duplicate id`)
    seen.add(tutorial.id)
    for (const field of ['title', 'summary', 'level']) {
      if (!tutorial[field]) problems.push(`${at}: missing ${field}`)
    }
    if (!LEVELS.includes(tutorial.level)) problems.push(`${at}: level must be one of ${LEVELS.join('/')}`)
    if (!(tutorial.minutes > 0)) problems.push(`${at}: minutes must be > 0`)
    if (!tutorial.steps?.length) problems.push(`${at}: no steps`)
    if (!tutorial.questions?.length) problems.push(`${at}: no "questions" (problem phrasings for search)`)
    for (const field of ['prerequisites', 'related']) {
      for (const id of tutorial[field] || []) {
        if (!byId.has(id)) problems.push(`${at}: ${field} refers to unknown tutorial "${id}"`)
      }
    }
    const stepIds = new Set()
    for (const [index, step] of (tutorial.steps || []).entries()) {
      const stepAt = `${at} step ${index + 1}${step.id ? ` (${step.id})` : ''}`
      if (!step.id || !KEBAB_CASE.test(step.id)) problems.push(`${stepAt}: needs a kebab-case id`)
      if (stepIds.has(step.id)) problems.push(`${stepAt}: duplicate step id`)
      stepIds.add(step.id)
      if (!step.title) problems.push(`${stepAt}: missing title`)
      if (!step.text) problems.push(`${stepAt}: missing text`)
      if (step.done) checkDone(step.done, stepAt, problems)
      if (step.done?.click === true && !step.target) problems.push(`${stepAt}: done.click=true needs a target`)
    }
  }
  return problems
}

/**
 * The section a tutorial belongs to.
 *
 * @param {object} registry The catalog from buildRegistry().
 * @param {object} tutorial A tutorial of the catalog.
 * @returns {?object} The section, or undefined when there is none.
 */
export function sectionOf(registry, tutorial) {
  return registry.sections.find((section) => section.id === tutorial.sectionId)
}

/**
 * The tutorials that list a tutorial as a prerequisite, which is what to do next.
 *
 * @param {object} registry The catalog from buildRegistry().
 * @param {string} id The tutorial id.
 * @returns {Array<object>} The follow-up tutorials.
 */
export function followUps(registry, id) {
  return registry.tutorials.filter((tutorial) => (tutorial.prerequisites || []).includes(id))
}
