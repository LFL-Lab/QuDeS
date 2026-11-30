import { beforeEach, describe, expect, it } from 'vitest'
import { acceptsNext, createTracker, doneOf } from './done.js'

// Completion conditions: how the tour decides the user did the step. Event conditions (click, key) are
// remembered once seen; everything else is read live from the page.
const make = (done, opts = {}) => createTracker(done, { pathname: () => '/simulate', ...opts })
const clickOn = (t, id) => t.onEvent({ type: 'click', target: document.getElementById(id) })

beforeEach(() => {
  document.body.innerHTML = `
    <button id="go">Go</button><button id="other">Other</button>
    <input id="name" value="">
    <input id="chk" type="checkbox">
    <ul id="list"><li class="row">1</li></ul>
    <p id="msg">Saved</p><div id="tab" aria-selected="false"></div>`
})

describe('doneOf', () => {
  it("uses the step's own condition, else a click on the target, else Next", () => {
    expect(doneOf({ done: { gone: '#x' } })).toEqual({ gone: '#x' })
    expect(doneOf({ target: '#go' })).toEqual({ click: true })
    expect(doneOf({})).toEqual({ next: true })
  })
  it('knows when the Next button is part of the way out', () => {
    expect(acceptsNext({ next: true })).toBe(true)
    expect(acceptsNext({ any: [{ click: true }, { next: true }] })).toBe(true)
    expect(acceptsNext({ click: true })).toBe(false)
  })
})

describe('event conditions', () => {
  it('click: true is satisfied by a click on the target, not elsewhere', () => {
    const t = make({ click: true }, { target: '#go' })
    clickOn(t, 'other')
    expect(t.isDone()).toBe(false)
    clickOn(t, 'go')
    expect(t.isDone()).toBe(true)
  })
  it('a click on a different given element', () => {
    const t = make({ click: '#other' }, { target: '#go' })
    clickOn(t, 'other')
    expect(t.isDone()).toBe(true)
  })
  it('key matches the pressed key, and ctrl when asked', () => {
    const t = make({ key: 'Escape' })
    t.onEvent({ type: 'keydown', key: 'a' })
    expect(t.isDone()).toBe(false)
    t.onEvent({ type: 'keydown', key: 'Escape' })
    expect(t.isDone()).toBe(true)
    const z = make({ key: { key: 'z', ctrl: true } })
    z.onEvent({ type: 'keydown', key: 'z', ctrlKey: false })
    expect(z.isDone()).toBe(false)
    z.onEvent({ type: 'keydown', key: 'z', ctrlKey: true })
    expect(z.isDone()).toBe(true)
  })
})

describe('state conditions (read live)', () => {
  it('next only when the button was pressed', () => {
    const t = make({ next: true })
    expect(t.isDone()).toBe(false)
    expect(t.isDone({ nextPressed: true })).toBe(true)
  })
  it('appear / gone', () => {
    expect(make({ appear: '#msg' }).isDone()).toBe(true)
    expect(make({ appear: '#nope' }).isDone()).toBe(false)
    expect(make({ gone: '#nope' }).isDone()).toBe(true)
    expect(make({ gone: '#msg' }).isDone()).toBe(false)
  })
  it('route uses a path prefix', () => {
    expect(make({ route: '/simulate' }).isDone()).toBe(true)
    expect(make({ route: '/hpc' }).isDone()).toBe(false)
  })
  it("route '/' means the home page only, not every page", () => {
    expect(make({ route: '/' }).isDone()).toBe(false) // pathname is /simulate
    expect(make({ route: '/' }, { pathname: () => '/' }).isDone()).toBe(true)
  })
  it('count with gte / lte / eq', () => {
    expect(make({ count: { sel: '.row', eq: 1 } }).isDone()).toBe(true)
    expect(make({ count: { sel: '.row', gte: 2 } }).isDone()).toBe(false)
    expect(make({ count: { sel: '.row', lte: 1 } }).isDone()).toBe(true)
  })
  it('grows compares with the count when the step began', () => {
    const t = make({ grows: '.row' })
    expect(t.isDone()).toBe(false)
    document.getElementById('list').insertAdjacentHTML('beforeend', '<li class="row">2</li>')
    expect(t.isDone()).toBe(true)
  })
  it('value: equals / min / matches / non-empty', () => {
    const input = document.getElementById('name')
    expect(make({ value: { sel: '#name', min: 3 } }).isDone()).toBe(false)
    input.value = 'abcd'
    expect(make({ value: { sel: '#name', min: 3 } }).isDone()).toBe(true)
    expect(make({ value: { sel: '#name', equals: 'abcd' } }).isDone()).toBe(true)
    expect(make({ value: { sel: '#name', matches: '^ab' } }).isDone()).toBe(true)
    expect(make({ value: { sel: '#name' } }).isDone()).toBe(true)
  })
  it('changed compares with the value when the step began', () => {
    const input = document.getElementById('name')
    input.value = 'x'
    const t = make({ changed: '#name' })
    expect(t.isDone()).toBe(false)
    input.value = 'y'
    expect(t.isDone()).toBe(true)
  })
  it('checked, text and attr', () => {
    document.getElementById('chk').checked = true
    expect(make({ checked: { sel: '#chk', is: true } }).isDone()).toBe(true)
    expect(make({ checked: { sel: '#chk', is: false } }).isDone()).toBe(false)
    expect(make({ text: { sel: '#msg', includes: 'saved' } }).isDone()).toBe(true)
    expect(make({ text: { sel: '#msg', matches: '^Sav' } }).isDone()).toBe(true)
    expect(make({ attr: { sel: '#tab', name: 'aria-selected', equals: 'false' } }).isDone()).toBe(true)
    expect(make({ attr: { sel: '#tab', name: 'aria-selected', equals: 'true' } }).isDone()).toBe(false)
  })
})

describe('combinations', () => {
  it('any = one of them, all = every one (clicks stay satisfied)', () => {
    const any = make({ any: [{ click: '#go' }, { appear: '#nope' }] })
    expect(any.isDone()).toBe(false)
    clickOn(any, 'go')
    expect(any.isDone()).toBe(true)

    const all = make({ all: [{ click: '#go' }, { appear: '#msg' }] })
    clickOn(all, 'go')
    expect(all.isDone()).toBe(true)
    const none = make({ all: [{ click: '#go' }, { appear: '#nope' }] })
    clickOn(none, 'go')
    expect(none.isDone()).toBe(false)
  })
  it('an unknown condition is never satisfied', () => {
    expect(make({ bogus: 1 }).isDone()).toBe(false)
  })
})
