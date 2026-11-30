import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import Heatmap from './Heatmap.jsx'
import { valueRange } from '../utils/scqSheet.js'

// The map of a quantity over two axes: z[row][column] with the first row at the bottom, a color bar, and a readout of the cell
// under the pointer. The cells themselves are an image (canvas), which jsdom does not draw; the rest is checked here.

const X = [0, 1, 2]
const Y = [10, 20]
const Z = [
  [0.1, 0.5, 0.2],
  [0.3, 0.9, 0.4],
]
const W = 520
const H = 400

function mount(props = {}) {
  const view = render(<Heatmap x={X} y={Y} z={Z} xLabel="φ" yLabel="θ" zLabel="|ψ|²" {...props} />)
  const svg = screen.getByRole('img')
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: W, height: H, right: W, bottom: H })
  return { ...view, svg }
}

describe('Heatmap', () => {
  it('is described by what it shows and labels its axes and color bar', () => {
    mount()
    expect(screen.getByRole('img', { name: '|ψ|² over φ and θ' })).toBeInTheDocument()
    const texts = [...document.querySelectorAll('text')].map((t) => t.textContent)
    expect(texts).toContain('φ')
    expect(texts).toContain('θ')
    expect(texts).toContain('|ψ|²') // the color bar's title
    expect(texts).toContain('0.4') // a tick of the color bar, which runs over the data's range 0.1 to 0.9
    expect(screen.getByTestId('heatmap-readout')).toHaveTextContent('Hover for values')
  })

  it('reads out the cell under the pointer: x to the right, y upwards, the first row at the bottom', () => {
    const { svg } = mount()
    // the plot area is 62..442 across and 12..356 down in the 520 x 400 box; the right-hand column, the upper row
    fireEvent.mouseMove(svg, { clientX: 400, clientY: 30 })
    expect(screen.getByTestId('heatmap-readout')).toHaveTextContent('φ 2, θ 20: |ψ|² 0.4')
    fireEvent.mouseMove(svg, { clientX: 80, clientY: 340 }) // the left-hand column, the lower row
    expect(screen.getByTestId('heatmap-readout')).toHaveTextContent('φ 0, θ 10: |ψ|² 0.1')
    fireEvent.mouseMove(svg, { clientX: 250, clientY: 300 })
    expect(screen.getByTestId('heatmap-readout')).toHaveTextContent('φ 1, θ 10: |ψ|² 0.5')
    expect(document.querySelector('.heatmap-cursor')).not.toBeNull()
    fireEvent.mouseMove(svg, { clientX: 10, clientY: 30 }) // outside the plot
    expect(screen.getByTestId('heatmap-readout')).toHaveTextContent('Hover for values')
    fireEvent.mouseMove(svg, { clientX: 250, clientY: 300 })
    fireEvent.mouseLeave(svg)
    expect(screen.getByTestId('heatmap-readout')).toHaveTextContent('Hover for values')
  })

  it('has a title when asked and says so when there is nothing to draw', () => {
    mount({ title: 'State 0' })
    expect(screen.getByText('State 0')).toBeInTheDocument()
    const none = render(<Heatmap x={X} y={Y} z={[[null, null, null], [null, NaN, null]]} />)
    expect(none.getByText('Nothing to plot.')).toBeInTheDocument()
  })

  it('shows missing cells as nothing, with no value in the readout of a number that is not there', () => {
    const { svg } = mount({ z: [[0.1, null, 0.2], [0.3, 0.9, 0.4]] })
    fireEvent.mouseMove(svg, { clientX: 250, clientY: 300 })
    expect(screen.getByTestId('heatmap-readout')).toHaveTextContent('φ 1, θ 10: |ψ|² —')
  })

  it('uses a scale symmetric around zero for a signed amplitude', () => {
    expect(valueRange([[-0.5, 0.25]], true)).toEqual([-0.5, 0.5])
    mount({ z: [[-0.5, 0, 0.25], [0.1, 0.2, 0.3]], diverging: true })
    const texts = [...document.querySelectorAll('text')].map((t) => t.textContent)
    expect(texts.some((t) => t.startsWith('-'))).toBe(true) // the bar runs from -0.5 to 0.5, with ticks on both sides of 0
    expect(texts).toContain('0.4')
  })
})
