import { beforeEach, describe, expect, it } from 'vitest'
import { insideTarget, isVisible, resolveAll, resolveTarget } from './target.js'

// Target specs: how a tutorial step names the element it points at. Rules: only VISIBLE matches count;
// a spec may narrow by text / aria-label / title; an array is a list of fallbacks (first match wins).
beforeEach(() => {
  document.body.innerHTML = `
    <button id="a" class="b">Save</button>
    <button id="b" class="b" aria-label="Save as">icon</button>
    <button id="c" class="b" style="display:none">Hidden save</button>
    <div hidden><button id="d" class="b">Save too</button></div>
    <button id="e" class="b" title="Delete me">x</button>`
})

describe('resolveTarget', () => {
  it('returns the first visible match of a selector', () => {
    expect(resolveTarget('.b').id).toBe('a')
  })
  it('skips display:none and [hidden] subtrees', () => {
    expect(resolveAll('.b').map((e) => e.id)).toEqual(['a', 'b', 'e'])
  })
  it('narrows by text, aria-label or title (case-insensitive substring)', () => {
    expect(resolveTarget({ sel: '.b', text: 'save as' }).id).toBe('b')
    expect(resolveTarget({ sel: '.b', text: 'delete' }).id).toBe('e')
  })
  it('exact: true needs the whole text to equal', () => {
    expect(resolveTarget({ sel: '.b', text: 'Save', exact: true }).id).toBe('a')
    expect(resolveTarget({ sel: '.b', text: 'Sav', exact: true })).toBeNull()
  })
  it('nth picks the n-th match', () => {
    expect(resolveTarget({ sel: '.b', nth: 1 }).id).toBe('b')
  })
  it('an array falls back in order', () => {
    expect(resolveTarget(['.nope', '#e']).id).toBe('e')
  })
  it('no spec, bad selector or no match gives null', () => {
    expect(resolveTarget(null)).toBeNull()
    expect(resolveTarget('###')).toBeNull()
    expect(resolveTarget('.zzz')).toBeNull()
  })
  it('insideTarget is true for the element and its descendants', () => {
    document.body.innerHTML = '<div id="p"><span id="s"></span></div><i id="o"></i>'
    expect(insideTarget(document.getElementById('s'), '#p')).toBe(true)
    expect(insideTarget(document.getElementById('o'), '#p')).toBe(false)
  })
  it('isVisible is false for detached elements', () => {
    expect(isVisible(document.createElement('div'))).toBe(false)
  })
})
