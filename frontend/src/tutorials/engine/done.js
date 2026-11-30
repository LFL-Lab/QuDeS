// "How do we know the user did the step?" These are the completion conditions.
//
// A condition is plain data (see tutorials/README.md for the full list):
//   { next: true }                    the user presses Next (default for steps without a target)
//   { click: spec | true }            a click landed on or inside the element (true means the step's target)
//   { key: 'Escape' | 'Enter' }       a key was pressed (optionally { key, ctrl: true })
//   { appear: spec } / { gone: spec } the element is (not) on the page
//   { count: { sel, gte, lte, eq } }  number of visible matches
//   { grows: spec }                   more matches than when the step began (a row was added)
//   { value: { sel, equals, min, matches } }   an input's value
//   { changed: spec }                 an input's value differs from when the step began
//   { checked: { sel, is: true } }    a checkbox or radio button
//   { text: { sel, includes, matches } }       an element's text
//   { attr: { sel, name, equals } }   an attribute, such as aria-selected or aria-pressed
//   { route: '/hpc' }                 the URL path starts with this ('/' alone means the home page only)
//   { any: [..] } / { all: [..] }     combinations
//
// Click and key conditions are events: once seen they stay satisfied for the step. Everything else is read live from
// the page, so a canvas gesture, which has no DOM click to look for, is detected through what it changes in the page.
import { onRoute } from './route.js'
import { insideTarget, resolveAll, resolveTarget } from './target.js'

const EVENT_KINDS = ['click', 'key']

// Calls `callback` on a condition and on every condition nested in its any / all lists.
function visit(condition, callback) {
  if (!condition) return
  callback(condition)
  for (const child of condition.any || condition.all || []) visit(child, callback)
}

// The page's state when the step began, for the { changed } and { grows } conditions: a Map from each such condition
// to its element's value, or to its match count.
function baselineOf(done) {
  const baseline = new Map()
  visit(done, (condition) => {
    if (condition.changed) {
      const element = resolveTarget(condition.changed)
      baseline.set(condition, element ? element.value ?? element.textContent : undefined)
    }
    if (condition.grows) baseline.set(condition, resolveAll(condition.grows).length)
  })
  return baseline
}

// { count } condition: the number of visible matches lies within the given bounds.
function countMatches(spec) {
  const matches = resolveAll(spec).length
  const { gte, lte, eq } = spec
  return (gte === undefined || matches >= gte) && (lte === undefined || matches <= lte) && (eq === undefined || matches === eq)
}

// { value } condition: the input's value equals, is at least min characters long, or matches. Without a rule, any
// non-empty value passes.
function valueMatches(spec) {
  const element = resolveTarget(spec)
  if (!element) return false
  const value = String(element.value ?? '')
  if (spec.equals !== undefined) return value === String(spec.equals)
  if (spec.min !== undefined) return value.length >= spec.min
  if (spec.matches) return new RegExp(spec.matches, 'i').test(value)
  return value !== ''
}

// { text } condition: the element's text includes a string (ignoring case) or matches. Without a rule, any non-empty
// text passes.
function textMatches(spec) {
  const element = resolveTarget(spec)
  if (!element) return false
  const text = element.textContent || ''
  if (spec.includes !== undefined) return text.toLowerCase().includes(String(spec.includes).toLowerCase())
  if (spec.matches) return new RegExp(spec.matches, 'i').test(text)
  return text.trim() !== ''
}

/**
 * Watches the page for a step's completion condition.
 *
 * @param {object} done The condition, as described at the top of this file.
 * @param {object} options
 * @param {*} options.target The step's target spec, which { click: true } refers to.
 * @param {function(): string} [options.pathname] Gives the current URL path. Defaults to the window's.
 * @returns {{onEvent: function(Event): void, isDone: function(object=): boolean}} `onEvent` takes the page's click
 *   and keydown events. `isDone({ nextPressed })` tells whether the condition holds now.
 */
export function createTracker(done, { target, pathname }) {
  const hits = new Set()
  const baseline = baselineOf(done)
  const getPath = pathname || (() => window.location.pathname)

  function onEvent(event) {
    visit(done, (condition) => {
      if (condition.click !== undefined) {
        const spec = condition.click === true ? target : condition.click
        if (event.type === 'click' && insideTarget(event.target, spec)) hits.add(condition)
      }
      if (condition.key !== undefined && event.type === 'keydown') {
        const wantedKey = typeof condition.key === 'string' ? condition.key : condition.key.key
        const needsCtrl = typeof condition.key === 'object' && condition.key.ctrl
        if (event.key === wantedKey && (!needsCtrl || event.ctrlKey || event.metaKey)) hits.add(condition)
      }
    })
  }

  function test(condition, env) {
    if (condition.next) return env.nextPressed
    if (condition.any) return condition.any.some((child) => test(child, env))
    if (condition.all) return condition.all.every((child) => test(child, env))
    if (EVENT_KINDS.some((kind) => condition[kind] !== undefined)) return hits.has(condition)
    if (condition.appear) return !!resolveTarget(condition.appear)
    if (condition.gone) return !resolveTarget(condition.gone)
    if (condition.route) return onRoute(getPath(), condition.route)
    if (condition.count) return countMatches(condition.count)
    if (condition.grows) return resolveAll(condition.grows).length > (baseline.get(condition) ?? 0)
    if (condition.changed) {
      const element = resolveTarget(condition.changed)
      return !!element && (element.value ?? element.textContent) !== baseline.get(condition)
    }
    if (condition.value) return valueMatches(condition.value)
    if (condition.checked) {
      const element = resolveTarget(condition.checked)
      return !!element && !!element.checked === (condition.checked.is !== false)
    }
    if (condition.text) return textMatches(condition.text)
    if (condition.attr) {
      const element = resolveTarget(condition.attr)
      return !!element && element.getAttribute(condition.attr.name) === String(condition.attr.equals)
    }
    return false
  }

  return {
    onEvent,
    isDone: (env = {}) => test(done, { nextPressed: false, ...env }),
  }
}

/**
 * The condition a step uses: its own, else a click on the target, else "Next".
 *
 * @param {object} step A tutorial step.
 * @returns {object} The completion condition.
 */
export function doneOf(step) {
  if (step.done) return step.done
  return step.target ? { click: true } : { next: true }
}

/**
 * Tells whether a condition accepts the Next button as one way out.
 *
 * @param {object} done The condition.
 * @returns {boolean} True when some part is a next.
 */
export function acceptsNext(done) {
  let accepts = false
  visit(done, (condition) => {
    if (condition.next) accepts = true
  })
  return accepts
}
