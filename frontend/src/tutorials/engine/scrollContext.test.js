import { describe, expect, it } from 'vitest'
import { adjustToBlock, resetOtherColumns } from './scrollContext.js'

const base = { visibleTop: 100, limitTop: 100, limitBottom: 500, targetTop: 300, targetBottom: 340 }

describe('adjustToBlock', () => {
  it('leaves a block that is not cut alone', () => {
    expect(adjustToBlock({ ...base, blockTop: 110, blockBottom: 140 })).toBe(0)
    expect(adjustToBlock({ ...base, blockTop: 20, blockBottom: 60 })).toBe(0)
  })

  it('shows a cut block whole when the target stays in view', () => {
    expect(adjustToBlock({ ...base, blockTop: 90, blockBottom: 120 })).toBe(-10)
  })

  it('scrolls a cut block out whole when showing it would push the target out', () => {
    expect(adjustToBlock({ ...base, targetBottom: 495, blockTop: 90, blockBottom: 120 })).toBe(20)
  })

  it('does nothing when neither choice keeps the target in view', () => {
    expect(adjustToBlock({ ...base, targetTop: 105, targetBottom: 495, blockTop: 60, blockBottom: 120 })).toBe(0)
  })
})

describe('resetOtherColumns', () => {
  function setup() {
    document.body.innerHTML = `
      <aside id="side" data-scroll-home><button id="in-side">Calc</button></aside>
      <div id="pop" data-floating><input id="in-pop"></div>
      <main><input id="elsewhere"></main>`
    const side = document.getElementById('side')
    side.scrollTop = 120
    return side
  }

  it('scrolls a side column that does not hold the target back to its top', () => {
    const side = setup()
    resetOtherColumns(document.getElementById('elsewhere'))
    expect(side.scrollTop).toBe(0)
  })

  it('leaves the columns alone when the target is in a floating popup placed at a button in one of them', () => {
    const side = setup()
    resetOtherColumns(document.getElementById('in-pop'))
    expect(side.scrollTop).toBe(120)
  })
})
