import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Heatmap's cells are painted into an off-screen canvas, one pixel per cell, and shown as an <image>. jsdom cannot
// paint, so the component skips this when it runs under jsdom (it checks the user agent when the module loads).
// Here the user agent is changed before the module is loaded and the canvas is replaced by a recorder, so the color
// mapping can be specified:
//  - the image's top pixel row is the LAST row of z (z[0] is the bottom of the map);
//  - a value maps linearly over the data range onto the color stops (sequential: dark purple -> yellow, viridis-like;
//    diverging: blue -> white at 0 -> red over a range symmetric about zero);
//  - a missing (null / NaN) cell is fully transparent;
//  - the color bar is a 12-stop gradient from the top (maximum) to the bottom (minimum).
// Heatmap.test.jsx covers the axes, ticks and readout.

let painted
let Heatmap
const realUA = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent')

beforeEach(async () => {
  painted = null
  Object.defineProperty(window.navigator, 'userAgent', { configurable: true, get: () => 'Mozilla/5.0 (Windows NT 10.0) Chrome/120' })
  HTMLCanvasElement.prototype.getContext = function getContext() {
    return {
      createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (img) => { painted = img },
    }
  }
  HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,CELLS'
  vi.resetModules()
  Heatmap = (await import('./Heatmap.jsx')).default
})
afterEach(() => {
  if (realUA) Object.defineProperty(window.navigator, 'userAgent', realUA)
  else delete window.navigator.userAgent
})

const pixel = (x, y) => [...painted.data.slice((y * painted.width + x) * 4, (y * painted.width + x) * 4 + 4)]

describe('Heatmap cell image', () => {
  it('paints one pixel per cell and shows the image over the plot area', () => {
    render(<Heatmap x={[0, 1]} y={[0, 1]} z={[[0, null], [1, 0.5]]} />)
    expect(painted.width).toBe(2)
    expect(painted.height).toBe(2)
    const img = document.querySelector('image.heatmap-cells')
    expect(img).toHaveAttribute('href', 'data:image/png;base64,CELLS')
    expect([img.getAttribute('x'), img.getAttribute('y'), img.getAttribute('width'), img.getAttribute('height')]).toEqual(['62', '12', '380', '344'])
    expect(img).toHaveAttribute('preserveAspectRatio', 'none')
  })

  it('sequential scale: the minimum is dark purple, the maximum yellow, the middle teal; the first row of z is at the bottom', () => {
    render(<Heatmap x={[0, 1]} y={[0, 1]} z={[[0, null], [1, 0.5]]} />)
    expect(pixel(0, 0)).toEqual([253, 231, 37, 255]) // z[1][0] = 1, top row of the image
    expect(pixel(1, 0)).toEqual([35, 144, 140, 255]) // z[1][1] = 0.5, half-way between the 5th and 6th stops
    expect(pixel(0, 1)).toEqual([68, 1, 84, 255]) // z[0][0] = 0
    expect(pixel(1, 1)[3]).toBe(0) // z[0][1] missing: transparent
  })

  it('diverging scale: zero is white, the negative end blue, the positive end red', () => {
    render(<Heatmap x={[0, 1, 2]} y={[0]} z={[[-2, 0, 1]]} diverging />)
    expect(pixel(0, 0)).toEqual([33, 102, 172, 255])
    expect(pixel(1, 0)).toEqual([247, 247, 247, 255])
    // +1 on a -2..2 scale is three quarters up: between the 5th and 6th stops
    expect(pixel(2, 0)).toEqual([246, 179, 149, 255])
  })

  it('NaN cells are transparent too', () => {
    render(<Heatmap x={[0, 1]} y={[0]} z={[[NaN, 3]]} />)
    expect(pixel(0, 0)[3]).toBe(0)
    expect(pixel(1, 0)[3]).toBe(255)
  })

  it('without a 2D context there is no image, but the axes still render', () => {
    HTMLCanvasElement.prototype.getContext = () => null
    render(<Heatmap x={[0, 1]} y={[0, 1]} z={[[0, 1], [2, 3]]} zLabel="E" />)
    expect(document.querySelector('image')).toBeNull()
    expect(screen.getByRole('img', { name: 'E over x and y' })).toBeInTheDocument()
  })

  it('the color bar runs from the maximum color at the top to the minimum at the bottom', () => {
    render(<Heatmap x={[0, 1]} y={[0]} z={[[0, 1]]} />)
    const stops = [...document.querySelectorAll('#hm-grad-s stop')]
    expect(stops).toHaveLength(12)
    expect(stops[0]).toHaveAttribute('offset', '0%')
    expect(stops[0]).toHaveAttribute('stop-color', 'rgb(253,231,37)')
    expect(stops[11]).toHaveAttribute('offset', '100%')
    expect(stops[11]).toHaveAttribute('stop-color', 'rgb(68,1,84)')
    expect(document.querySelector('rect[fill="url(#hm-grad-s)"]')).not.toBeNull()
  })

  it('the diverging bar has its own gradient, white in the middle', () => {
    render(<Heatmap x={[0, 1]} y={[0]} z={[[-1, 1]]} diverging />)
    const stops = [...document.querySelectorAll('#hm-grad-d stop')]
    expect(stops[0]).toHaveAttribute('stop-color', 'rgb(178,24,43)')
    expect(stops[11]).toHaveAttribute('stop-color', 'rgb(33,102,172)')
  })

  it('a map with no columns has nothing to plot', () => {
    render(<Heatmap x={[]} y={[0]} z={[[]]} />)
    expect(screen.getByText('Nothing to plot.')).toBeInTheDocument()
  })
})
