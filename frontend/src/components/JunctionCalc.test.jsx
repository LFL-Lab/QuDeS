import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import JunctionCalc from './JunctionCalc.jsx'

// JunctionCalc is the little calculator popover next to a junction's Lj / Cj
// box (JunctionPanel renders one per value). It needs no API: it computes
// locally (sim/junctionValues.js) and hands the result to onApply. The seven
// inputs (size, Jc, two C/A calibration points) are shared by the Lj and Cj
// calculators and remembered in localStorage under 'qudes.jjCalc'.
const STORE_KEY = 'qudes.jjCalc'

function renderCalc(props = {}) {
  const onApply = vi.fn()
  const utils = render(<JunctionCalc kind="lj" label="JJ1 Lj" onApply={onApply} {...props} />)
  return { onApply, ...utils }
}
const open = (label = 'JJ1 Lj') => fireEvent.click(screen.getByRole('button', { name: `${label} calculator` }))
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const stored = () => JSON.parse(localStorage.getItem(STORE_KEY))

beforeEach(() => localStorage.clear())
afterEach(() => vi.restoreAllMocks())

describe('JunctionCalc: opening and closing', () => {
  it('is closed until its calculator button is pressed; the button reports aria-expanded', () => {
    renderCalc()
    const btn = screen.getByRole('button', { name: 'JJ1 Lj calculator' })
    expect(btn).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('dialog', { name: 'JJ1 Lj calculator' })).toBeInTheDocument()
    fireEvent.click(btn) // pressing it again toggles it shut
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('the button title explains which value it calculates', () => {
    const { unmount } = renderCalc()
    expect(screen.getByRole('button', { name: 'JJ1 Lj calculator' })).toHaveAttribute('title',
      'Calculate Lj from the junction size and Jc')
    unmount()
    renderCalc({ kind: 'cj', label: 'JJ1 Cj' })
    expect(screen.getByRole('button', { name: 'JJ1 Cj calculator' }).title).toMatch(/two points/)
  })

  it('a disabled calculator (busy panel / no settings row) cannot be opened', () => {
    renderCalc({ disabled: true })
    expect(screen.getByRole('button', { name: 'JJ1 Lj calculator' })).toBeDisabled()
  })

  it('closes with its X button, with Escape, and on a pointer-down outside it', () => {
    renderCalc()
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()

    open()
    fireEvent.keyDown(document, { key: 'Enter' }) // other keys: stays open
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()

    open()
    fireEvent.pointerDown(screen.getByLabelText('Length (µm)')) // inside: stays open
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('removes its document listeners when closed', () => {
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    renderCalc()
    open()
    expect(add.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['pointerdown', 'keydown']))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(remove.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['pointerdown', 'keydown']))
  })
})

describe('JunctionCalc: Lj', () => {
  it('shows only length, width and Jc, and asks to fill them in before calculating', () => {
    renderCalc()
    open()
    expect(screen.getByText('Lj from Jc')).toBeInTheDocument()
    expect(screen.getByLabelText('Length (µm)')).toBeInTheDocument()
    expect(screen.getByLabelText('Width (µm)')).toBeInTheDocument()
    expect(screen.getByLabelText('Jc (µA/µm²)')).toBeInTheDocument()
    expect(screen.queryByLabelText('Point 1: Jc (µA/µm²)')).toBeNull()
    expect(screen.getByText('Fill in the fields.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Calculate' })).toBeDisabled()
    type('Length (µm)', '0.2')
    type('Width (µm)', '0.15')
    expect(screen.getByText('Fill in the fields.')).toBeInTheDocument() // Jc still empty
  })

  it('Ic = Jc x area, Lj = Phi0 / (2 pi Ic) = 0.32911 / Ic[uA] nH; Calculate applies it (4 decimals) and closes', () => {
    const { onApply } = renderCalc()
    open()
    type('Length (µm)', '1')
    type('Width (µm)', '1')
    type('Jc (µA/µm²)', '1') // Ic = 1 uA
    expect(screen.getByText('1 µm²', { exact: false })).toBeInTheDocument() // "Area 1 µm² · ..."
    expect(screen.getByText('1 µA')).toBeInTheDocument()
    expect(screen.getByText('0.3291 nH')).toBeInTheDocument()
    type('Jc (µA/µm²)', '0.1') // Ic = 0.1 uA -> 3.2911 nH
    expect(screen.getByText('0.1 µA')).toBeInTheDocument()
    expect(screen.getByText('3.2911 nH')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Calculate' }))
    expect(onApply).toHaveBeenCalledWith(3.2911) // a number, rounded to 4 decimals
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Ic is shown with up to 6 decimals (tiny junctions)', () => {
    renderCalc()
    open()
    type('Length (µm)', '0.1')
    type('Width (µm)', '0.1')
    type('Jc (µA/µm²)', '0.5') // 0.005 uA
    expect(screen.getByText('0.005 µA')).toBeInTheDocument()
    expect(screen.getByText('65.8212 nH')).toBeInTheDocument()
  })

  it('a non-positive size or Jc shows the error and keeps Calculate disabled', () => {
    const { onApply } = renderCalc()
    open()
    type('Length (µm)', '0')
    type('Width (µm)', '1')
    type('Jc (µA/µm²)', '1')
    expect(screen.getByText('Length, width and Jc must be positive numbers.')).toBeInTheDocument()
    const calc = screen.getByRole('button', { name: 'Calculate' })
    expect(calc).toBeDisabled()
    fireEvent.click(calc)
    expect(onApply).not.toHaveBeenCalled()
  })
})

describe('JunctionCalc: Cj', () => {
  function fillCj({ jc = '2', p1jc = '1', p1c = '50', p2jc = '3', p2c = '70', length = '1', width = '2' } = {}) {
    type('Length (µm)', length)
    type('Width (µm)', width)
    type('Jc (µA/µm²)', jc)
    type('Point 1: Jc (µA/µm²)', p1jc)
    type('Point 1: C/A (fF/µm²)', p1c)
    type('Point 2: Jc (µA/µm²)', p2jc)
    type('Point 2: C/A (fF/µm²)', p2c)
  }

  it('adds the two (Jc, C/A) calibration points and needs all seven fields', () => {
    renderCalc({ kind: 'cj', label: 'JJ1 Cj' })
    open('JJ1 Cj')
    expect(screen.getByText('Cj from Jc')).toBeInTheDocument()
    expect(screen.getByText(/a straight line through them/)).toBeInTheDocument()
    fillCj({ p2c: '' })
    expect(screen.getByText('Fill in the fields.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Calculate' })).toBeDisabled()
  })

  it('C/A is interpolated linearly in Jc between the points, Cj = C/A x area', () => {
    const { onApply } = renderCalc({ kind: 'cj', label: 'JJ1 Cj' })
    open('JJ1 Cj')
    fillCj() // Jc 2 is halfway between 1 (50) and 3 (70): 60 fF/um^2 x 2 um^2
    expect(screen.getByText('60 fF/µm²')).toBeInTheDocument()
    expect(screen.getByText('120 fF')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Calculate' }))
    expect(onApply).toHaveBeenCalledWith(120)
  })

  it('rounds the applied Cj to 4 decimals', () => {
    const { onApply } = renderCalc({ kind: 'cj', label: 'JJ1 Cj' })
    open('JJ1 Cj')
    // C/A = 50 + 20 * (1.5 - 1) / 3 = 53.3333...; x 0.03 um^2 = 1.6
    fillCj({ jc: '1.5', p2jc: '4', length: '0.2', width: '0.15' })
    fireEvent.click(screen.getByRole('button', { name: 'Calculate' }))
    expect(onApply).toHaveBeenCalledWith(1.6)
    expect(onApply.mock.calls[0][0]).toBe(Number((((50 + 20 * 0.5 / 3) * 0.03)).toFixed(4)))
  })

  it('shows the calculator errors: equal Jc points, or a negative extrapolated C/A', () => {
    renderCalc({ kind: 'cj', label: 'JJ1 Cj' })
    open('JJ1 Cj')
    fillCj({ p2jc: '1' })
    expect(screen.getByText('The two points need different Jc values.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Calculate' })).toBeDisabled()
    fillCj({ jc: '-10' })
    expect(screen.getByText(/negative capacitance per area \(-60 fF\/µm²\)/)).toBeInTheDocument()
  })
})

describe('JunctionCalc: remembered inputs (localStorage qudes.jjCalc)', () => {
  it('saves the inputs while open, as strings, under qudes.jjCalc', () => {
    renderCalc()
    expect(localStorage.getItem(STORE_KEY)).toBeNull() // nothing written while closed
    open()
    type('Length (µm)', '0.2')
    expect(stored()).toEqual({ length: '0.2', width: '', jc: '', p1jc: '', p1c: '', p2jc: '', p2c: '' })
  })

  it('starts from what is stored (e.g. from an earlier session)', () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ length: '0.3', width: '0.2', jc: '0.5', p1jc: '1' }))
    renderCalc({ kind: 'cj', label: 'JJ1 Cj' })
    open('JJ1 Cj')
    expect(screen.getByLabelText('Length (µm)')).toHaveValue(0.3)
    expect(screen.getByLabelText('Jc (µA/µm²)')).toHaveValue(0.5)
    expect(screen.getByLabelText('Point 1: Jc (µA/µm²)')).toHaveValue(1)
    expect(screen.getByLabelText('Point 2: C/A (fF/µm²)')).toHaveValue(null) // missing keys: empty
  })

  it('re-reads the store on every open: the other calculator may have changed the shared inputs', () => {
    render(
      <>
        <JunctionCalc kind="lj" label="JJ1 Lj" onApply={() => {}} />
        <JunctionCalc kind="cj" label="JJ1 Cj" onApply={() => {}} />
      </>,
    )
    open('JJ1 Cj')
    type('Length (µm)', '0.4')
    type('Jc (µA/µm²)', '2')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    open('JJ1 Lj') // mounted before those edits, but opens with them
    expect(screen.getByLabelText('Length (µm)')).toHaveValue(0.4)
    expect(screen.getByLabelText('Jc (µA/µm²)')).toHaveValue(2)
  })

  it('a corrupt stored value is ignored (empty fields)', () => {
    localStorage.setItem(STORE_KEY, '{not json')
    renderCalc()
    open()
    expect(screen.getByLabelText('Length (µm)')).toHaveValue(null)
    expect(screen.getByText('Fill in the fields.')).toBeInTheDocument()
  })

  it('blocked storage (private window) still works, just not remembered', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    const { onApply } = renderCalc()
    open()
    type('Length (µm)', '1')
    type('Width (µm)', '1')
    type('Jc (µA/µm²)', '1')
    fireEvent.click(screen.getByRole('button', { name: 'Calculate' }))
    expect(onApply).toHaveBeenCalledWith(0.3291)
  })
})

describe('JunctionCalc: popover position (fixed to the button)', () => {
  // jsdom has no layout: fake the button's rect and the popover's size.
  // Window is jsdom's default 1024 x 768.
  function layout({ top, bottom, right, w = 300, h = 200 }) {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top, bottom, right, left: right - 20 })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(w)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(h)
  }
  const style = () => screen.getByRole('dialog').style

  it('below the button, right-aligned with it, when there is room', () => {
    layout({ top: 80, bottom: 100, right: 500 })
    renderCalc()
    open()
    expect(style().top).toBe('104px') // 4 px under the button
    expect(style().left).toBe('200px') // 500 - 300: right edges line up
    expect(style().visibility).toBe('')
  })

  it('above the button when it would run off the bottom of the window', () => {
    layout({ top: 680, bottom: 700, right: 500 })
    renderCalc()
    open()
    expect(style().top).toBe('476px') // 680 - 4 - 200
  })

  it('kept 8 px inside the window on the left, right and top', () => {
    layout({ top: 100, bottom: 700, right: 100, h: 600 }) // no room below, and above would be off-screen
    renderCalc()
    open()
    expect(style().left).toBe('8px')
    expect(style().top).toBe('8px')
    vi.restoreAllMocks()
    layout({ top: 80, bottom: 100, right: 1020 })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    open()
    expect(style().left).toBe('716px') // 1024 - 300 - 8
  })

  it('is placed again when a value changes: the result line makes it taller', () => {
    // 200 px high while it asks to fill in the fields, 300 px once the result is shown
    layout({ top: 450, bottom: 470, right: 500 })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function height() {
      return this.querySelector?.('.jjc-result strong') ? 300 : 200
    })
    renderCalc()
    open()
    expect(style().top).toBe('474px') // 470 + 4 + 200 fits below the 768 px window
    type('Length (µm)', '1')
    type('Width (µm)', '1')
    type('Jc (µA/µm²)', '1')
    expect(style().top).toBe('146px') // 474 + 300 no longer does: above the button, 450 - 4 - 300
  })

  it('follows the button on scroll (any scroller) and on window resize', () => {
    layout({ top: 80, bottom: 100, right: 500 })
    renderCalc()
    open()
    expect(style().top).toBe('104px')
    vi.restoreAllMocks()
    layout({ top: 180, bottom: 200, right: 600 })
    act(() => {
      document.body.dispatchEvent(new Event('scroll')) // captured: a scrolling panel, not only the window
    })
    expect(style().top).toBe('204px')
    expect(style().left).toBe('300px')
    vi.restoreAllMocks()
    layout({ top: 280, bottom: 300, right: 600 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(style().top).toBe('304px')
  })
})
