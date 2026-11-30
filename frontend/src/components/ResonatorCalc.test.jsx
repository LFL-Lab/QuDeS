import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ResonatorCalc from './ResonatorCalc.jsx'

describe('the resonator calculator', () => {
  beforeEach(() => localStorage.clear())
  afterEach(cleanup)

  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Resonator length calculator' }))
  const type = (name, value) => fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } })

  it('is a small button until clicked, then a popup with the silicon values', () => {
    render(<ResonatorCalc />)
    expect(screen.queryByRole('dialog')).toBeNull()
    open()
    expect(screen.getByRole('dialog', { name: 'Resonator length calculator' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Substrate permittivity' })).toHaveValue('11.45')
    expect(screen.getByRole('textbox', { name: 'Loss tangent' })).toHaveValue('1e-7')
    expect(screen.getByRole('textbox', { name: 'Center trace width (µm)' })).toHaveValue('10')
    expect(screen.getByRole('textbox', { name: 'Gap (µm)' })).toHaveValue('6')
    expect(screen.getByText('Enter a frequency, a width and a gap.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use as total length' })).toBeDisabled()
  })

  it('gives the length of a quarter-wave resonator for a frequency, and of a half-wave one', () => {
    render(<ResonatorCalc />)
    open()
    type('Frequency (GHz)', '6')
    const result = screen.getByLabelText('Result')
    expect(within(result).getByText(/^5\.00\d\d? mm$/)).toBeInTheDocument()
    expect(within(result).getByText('6.225')).toBeInTheDocument() // the effective permittivity of 10 / 6 um on silicon
    expect(within(result).getByText('2.00e+7')).toBeInTheDocument() // dielectric-limited Q
    fireEvent.change(screen.getByRole('combobox', { name: 'Resonator type' }), { target: { value: 'half' } })
    expect(within(screen.getByLabelText('Result')).getByText(/^10\.0\d+ mm$/)).toBeInTheDocument()
  })

  it('a bad value takes the result away', () => {
    render(<ResonatorCalc />)
    open()
    type('Frequency (GHz)', '6')
    type('Substrate thickness (µm)', '100')
    expect(screen.getByLabelText('Result')).toBeInTheDocument()
    type('Gap (µm)', 'x')
    expect(screen.queryByLabelText('Result')).toBeNull()
  })

  it('puts the length in the box and closes', () => {
    const onApply = vi.fn()
    render(<ResonatorCalc onApply={onApply} />)
    open()
    type('Frequency (GHz)', '6')
    fireEvent.click(screen.getByRole('button', { name: 'Use as total length' }))
    expect(onApply).toHaveBeenCalledWith(expect.closeTo(5.0, 1))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes with Escape, with its close button and by a click outside', () => {
    render(
      <div>
        <ResonatorCalc />
        <button type="button">elsewhere</button>
      </div>,
    )
    open()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    open()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'elsewhere' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('can be disabled', () => {
    render(<ResonatorCalc disabled />)
    expect(screen.getByRole('button', { name: 'Resonator length calculator' })).toBeDisabled()
  })

  it('remembers what was typed', () => {
    const { unmount } = render(<ResonatorCalc />)
    open()
    type('Frequency (GHz)', '7.5')
    unmount()
    render(<ResonatorCalc />)
    open()
    expect(screen.getByRole('textbox', { name: 'Frequency (GHz)' })).toHaveValue('7.5')
  })
})

// The popup is fixed below its button, or above it when there is no room. It grows when the result appears (the first
// frequency), so it is placed again then, and Use as total length stays inside a short window.
describe('the resonator calculator popup position', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('moves above the button when the result makes it too tall to fit below', () => {
    localStorage.clear()
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(720)
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1280)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
      return this.getAttribute?.('aria-label') === 'Resonator length calculator' && this.tagName === 'BUTTON'
        ? { top: 280, bottom: 300, left: 1200, right: 1220, width: 20, height: 20 }
        : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(336)
    // without a result the popup is 300 px high, with one 500 px
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function height() {
      return this.querySelector?.('[aria-label="Result"]') ? 500 : 300
    })
    render(<ResonatorCalc />)
    fireEvent.click(screen.getByRole('button', { name: 'Resonator length calculator' }))
    const pop = () => screen.getByRole('dialog', { name: 'Resonator length calculator' })
    expect(pop().style.top).toBe('304px') // 300 + 4 + 300 fits below the button
    fireEvent.change(screen.getByRole('textbox', { name: 'Frequency (GHz)' }), { target: { value: '6' } })
    expect(pop().style.top).toBe('8px') // 500 px no longer fits below: above the button, kept on screen
  })
})
