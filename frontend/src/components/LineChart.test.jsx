import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LineChart, { seriesCsv, visibleIndices } from './LineChart.jsx'

// LineChart is the app's rectangular SVG plot (Results S-parameters / convergence, schematic sweeps, ...).
//   series: [{id, label, color, x: number[], y: (number | null)[]}], xLabel, yLabel, logX, logY, xFormat, markers, fit, padX
// The axes cover all finite points (a single value gets +-5 % room; a linear y axis gets 5 % padding, a log one x/÷1.2);
// on a log axis values <= 0 are ignored. Ticks are round numbers (decades on a log axis); x ticks use `xFormat`.
// A line breaks at a missing value; every point gets a dot when a series has at most 60 points. `markers` are
// horizontal reference lines with a label; the y axis always takes them in (a target no sample reaches is still seen). Hovering shows the nearest point within 30 px in a readout
// ("label: xLabel x, yLabel y"); dragging a box larger than 6 x 6 px zooms into it, "Reset zoom" or a double-click
// goes back. With `fit` the drawing takes the measured size of its box (at least 320 x 160) instead of 860 x 380.
// The drawing area inside the 860 x 380 box is 62..844 across and 12..336 down.

const W = 860
const H = 380
afterEach(() => vi.restoreAllMocks())

function mount(props = {}) {
  const r = render(<LineChart series={[{ id: 'a', label: 'A', color: '#f00', x: [0, 5, 10], y: [0, 1, 2] }]} xLabel="f" yLabel="v" {...props} />)
  const svg = screen.queryByRole('img')
  if (svg) svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: W, height: H, right: W, bottom: H })
  return { ...r, svg }
}
const xTicks = () => [...document.querySelectorAll('text.lch-tick[text-anchor="middle"]')].map((t) => t.textContent)
const yTicks = () => [...document.querySelectorAll('text.lch-tick[text-anchor="end"]')].map((t) => t.textContent)
const readout = () => document.querySelector('.linechart-readout').textContent
// x = 0..10 over 62..844 px; y = -0.1..2.1 (0..2 padded by 5 %) over 336..12 px
const sx = (v) => 62 + (v / 10) * 782
const sy = (v) => 336 - ((v + 0.1) / 2.2) * 324

describe('LineChart axes', () => {
  it('is named "y versus x" (with defaults) and has nothing to plot without finite points', () => {
    mount()
    expect(screen.getByRole('img', { name: 'v versus f' })).toBeInTheDocument()
    document.body.innerHTML = ''
    render(<LineChart series={[{ id: 'a', label: 'A', color: '#f00', x: [1, 2], y: [null, NaN] }]} />)
    expect(screen.getByText('Nothing to plot.')).toBeInTheDocument()
    document.body.innerHTML = ''
    render(<LineChart series={[]} />)
    expect(screen.getByText('Nothing to plot.')).toBeInTheDocument()
  })

  it('round ticks over the data range; the x labels use xFormat', () => {
    mount({ xFormat: (v) => `${v} GHz` })
    expect(xTicks()).toEqual(['0 GHz', '2 GHz', '4 GHz', '6 GHz', '8 GHz', '10 GHz'])
    expect(yTicks()).toEqual(['0', '0.5', '1', '1.5', '2'])
    expect(screen.getByRole('img', { name: 'v versus f' }).getAttribute('viewBox')).toBe('0 0 860 380')
  })

  it('a constant series gets 5 % room around its value (or +-1 around zero)', () => {
    mount({ series: [{ id: 'a', label: 'A', color: '#f00', x: [1, 2], y: [100, 100] }] })
    expect(yTicks()).toEqual(['96', '98', '100', '102', '104']) // 95..105, padded to 94.5..105.5
    document.body.innerHTML = ''
    mount({ series: [{ id: 'a', label: 'A', color: '#f00', x: [1, 2], y: [0, 0] }] })
    expect(yTicks()).toContain('-1')
    expect(yTicks()).toContain('1')
  })

  it('series equal up to rounding (S11 = S21 = -6.0206 dB) count as constant and get the same 5 % room', () => {
    const v = 20 * Math.log10(0.5) // -6.0206 dB
    mount({
      series: [
        { id: 's11', label: 'S11', color: '#f00', x: [1, 2, 3], y: [v, v, v] },
        { id: 's21', label: 'S21', color: '#00f', x: [1, 2, 3], y: [v + 1e-15, v + 1e-15, v + 1e-15] },
      ],
    })
    expect(screen.getByRole('img')).toBeInTheDocument()
    expect(yTicks().length).toBeGreaterThan(2)
    expect(yTicks()).toContain('-6')
  })

  it('a log axis has decade ticks and ignores values that are not positive', () => {
    mount({ series: [{ id: 'a', label: 'A', color: '#f00', x: [1, 10, 100, 1000], y: [0.001, 0.01, -1, 0.1] }], logX: true, logY: true })
    expect(xTicks()).toEqual(['1', '10', '100', '1000'])
    expect(yTicks()).toEqual(['0.001', '0.01', '0.1'])
    // the non-positive point breaks the line in two
    expect(document.querySelectorAll('polyline')).toHaveLength(2)
  })
})

describe('LineChart lines and markers', () => {
  it('breaks the line at a missing value and puts a dot on every point of a short series', () => {
    mount({ series: [{ id: 'a', label: 'A', color: '#0a0', x: [0, 1, 2, 3, 4], y: [1, 2, null, 3, 4] }] })
    const lines = document.querySelectorAll('polyline')
    expect(lines).toHaveLength(2)
    expect(lines[0].getAttribute('points').split(' ')).toHaveLength(2)
    expect(document.querySelectorAll('circle')).toHaveLength(4)
    expect(lines[0].closest('g')).toHaveAttribute('stroke', '#0a0')
  })

  it('a series of more than 60 points has no dots', () => {
    const x = Array.from({ length: 61 }, (_, i) => i)
    mount({ series: [{ id: 'a', label: 'A', color: '#f00', x, y: x }] })
    expect(document.querySelectorAll('circle')).toHaveLength(0)
  })

  it('puts the first point at the plot corner it belongs to', () => {
    mount()
    const [first] = document.querySelector('polyline').getAttribute('points').split(' ')
    const [px, py] = first.split(',').map(Number)
    expect(px).toBeCloseTo(sx(0))
    expect(py).toBeCloseTo(sy(0))
  })

  it('draws a labeled horizontal marker line', () => {
    mount({ markers: [{ y: 1, label: 'target' }] })
    const line = document.querySelector('line.lch-marker')
    expect(Number(line.getAttribute('y1'))).toBeCloseTo(sy(1))
    expect(Number(line.getAttribute('x1'))).toBe(62)
    expect(Number(line.getAttribute('x2'))).toBe(844)
    expect(screen.getByText('target')).toHaveClass('lch-marker-label')
  })

  it('padX leaves room left and right of the first and last points', () => {
    mount({ padX: 0.1 }) // x = 0..10 padded by 1 on each side: -1..11 over 62..844 px
    const pts = document.querySelector('polyline').getAttribute('points').split(' ').map((q) => Number(q.split(',')[0]))
    expect(pts[0]).toBeCloseTo(62 + (1 / 12) * 782)
    expect(pts[2]).toBeCloseTo(62 + (11 / 12) * 782)
  })

  it('a marker outside the data still gets into view', () => {
    mount({ markers: [{ y: 5, label: 'target' }] }) // the data stop at 2
    const line = document.querySelector('line.lch-marker')
    const y = Number(line.getAttribute('y1'))
    expect(y).toBeGreaterThanOrEqual(12)
    expect(y).toBeLessThanOrEqual(336)
    expect(Number(document.querySelector('polyline').getAttribute('points').split(' ')[2].split(',')[1])).toBeGreaterThan(y)
  })

  it('writes the axis labels', () => {
    mount()
    const labels = [...document.querySelectorAll('text.lch-label')].map((t) => t.textContent)
    expect(labels).toEqual(['f', 'v'])
  })
})

describe('LineChart hover', () => {
  it('reads out the nearest point within 30 px and rings it', () => {
    const { svg } = mount()
    expect(readout()).toMatch(/Hover for values/)
    fireEvent.mouseMove(svg, { clientX: sx(5) + 5, clientY: sy(1) - 5 })
    expect(readout()).toBe('A: f 5, v 1')
    expect(document.querySelector('circle[r="5"]')).toHaveAttribute('stroke', '#f00')
    fireEvent.mouseMove(svg, { clientX: sx(2.5), clientY: sy(2) }) // far from every point
    expect(readout()).toMatch(/Hover for values/)
  })

  it('nothing outside the plot area, and leaving clears it', () => {
    const { svg } = mount()
    fireEvent.mouseMove(svg, { clientX: sx(5), clientY: sy(1) })
    fireEvent.mouseMove(svg, { clientX: 20, clientY: 200 }) // left of the plot
    expect(readout()).toMatch(/Hover for values/)
    fireEvent.mouseMove(svg, { clientX: sx(5), clientY: sy(1) })
    fireEvent.mouseLeave(svg)
    expect(readout()).toMatch(/Hover for values/)
  })

  it('without axis labels the readout gives just the numbers; missing values are never picked', () => {
    const { svg } = mount({ xLabel: '', yLabel: '', series: [{ id: 'a', label: 'A', color: '#f00', x: [0, 5, 10], y: [0, null, 2] }] })
    fireEvent.mouseMove(svg, { clientX: sx(10), clientY: 12 + 324 * (0.1 / 2.2) })
    expect(readout()).toBe('A: 10, 2')
  })
})

describe('LineChart zoom', () => {
  it('dragging a box zooms into it; Reset zoom goes back', () => {
    const { svg } = mount()
    fireEvent.mouseDown(svg, { clientX: sx(2), clientY: sy(1.8) })
    fireEvent.mouseMove(svg, { clientX: sx(8), clientY: sy(0.2) })
    expect(document.querySelector('rect.lch-zoombox')).not.toBeNull()
    fireEvent.mouseUp(svg)
    expect(document.querySelector('rect.lch-zoombox')).toBeNull()
    expect(xTicks()).toEqual(['2', '3', '4', '5', '6', '7', '8'])
    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }))
    expect(xTicks()).toEqual(['0', '2', '4', '6', '8', '10'])
    expect(screen.queryByRole('button', { name: 'Reset zoom' })).toBeNull()
  })

  it('a double-click also resets the zoom', () => {
    const { svg } = mount()
    fireEvent.mouseDown(svg, { clientX: sx(2), clientY: sy(1.8) })
    fireEvent.mouseMove(svg, { clientX: sx(8), clientY: sy(0.2) })
    fireEvent.mouseUp(svg)
    fireEvent.doubleClick(svg)
    expect(xTicks()).toEqual(['0', '2', '4', '6', '8', '10'])
  })

  it('a drag of 6 px or less, a press outside the plot, or leaving mid-drag does not zoom', () => {
    const { svg } = mount()
    fireEvent.mouseDown(svg, { clientX: sx(2), clientY: sy(1) })
    fireEvent.mouseMove(svg, { clientX: sx(2) + 100, clientY: sy(1) + 4 })
    fireEvent.mouseUp(svg)
    expect(screen.queryByRole('button', { name: 'Reset zoom' })).toBeNull()
    fireEvent.mouseDown(svg, { clientX: 10, clientY: 10 })
    fireEvent.mouseMove(svg, { clientX: sx(8), clientY: sy(0.2) })
    fireEvent.mouseUp(svg)
    expect(screen.queryByRole('button', { name: 'Reset zoom' })).toBeNull()
    fireEvent.mouseDown(svg, { clientX: sx(2), clientY: sy(1.8) })
    fireEvent.mouseMove(svg, { clientX: sx(8), clientY: sy(0.2) })
    fireEvent.mouseLeave(svg)
    fireEvent.mouseUp(svg)
    expect(screen.queryByRole('button', { name: 'Reset zoom' })).toBeNull()
  })

  it('zooms on log axes too', () => {
    const { svg } = mount({ series: [{ id: 'a', label: 'A', color: '#f00', x: [1, 10, 100, 1000], y: [1, 2, 3, 4] }], logX: true })
    // 1..1000 spans 3 decades over 782 px: drag from 10 to 1000
    fireEvent.mouseDown(svg, { clientX: 62 + 782 / 3, clientY: 20 })
    fireEvent.mouseMove(svg, { clientX: 844, clientY: 300 })
    fireEvent.mouseUp(svg)
    expect(xTicks()).toEqual(['10', '100', '1000'])
  })
})

describe('LineChart fit', () => {
  it('takes the measured size of its box, never smaller than 320 x 160', () => {
    let cb
    const observe = vi.fn()
    vi.stubGlobal('ResizeObserver', class { constructor(f) { cb = f } observe(el) { observe(el) } disconnect() {} })
    render(<LineChart fit series={[{ id: 'a', label: 'A', color: '#f00', x: [0, 1], y: [0, 1] }]} />)
    const svg = screen.getByRole('img')
    expect(svg.getAttribute('viewBox')).toBe('0 0 860 380') // not measured yet
    expect(svg.closest('.linechart')).toHaveClass('fit')
    act(() => cb([{ contentRect: { width: 1000.4, height: 500.6 } }]))
    expect(svg.getAttribute('viewBox')).toBe('0 0 1000 501')
    act(() => cb([{ contentRect: { width: 100, height: 50 } }]))
    expect(svg.getAttribute('viewBox')).toBe('0 0 320 160')
    vi.unstubAllGlobals()
  })
})

// With `wheelZoom` the wheel zooms about the pointer: over the plot both axes, over the x axis (below the plot) x alone,
// over the y axis (left of it) y alone; the page does not scroll meanwhile. Without it the wheel is left to the page.
describe('LineChart wheel zoom', () => {
  const zoomIn = (svg, x, y) => fireEvent.wheel(svg, { clientX: x, clientY: y, deltaY: -400 }) // false: the page did not scroll
  const before = { x: ['0', '2', '4', '6', '8', '10'], y: ['0', '0.5', '1', '1.5', '2'] }

  it('over the plot it zooms both axes about the pointer', () => {
    const { svg } = mount({ wheelZoom: true })
    expect(zoomIn(svg, sx(5), sy(1))).toBe(false)
    expect(xTicks()).not.toEqual(before.x)
    expect(yTicks()).not.toEqual(before.y)
    // about the pointer: 5 and 1 stay where they were, the ends come in
    const x = xTicks().map(Number)
    expect(Math.min(...x)).toBeGreaterThan(0)
    expect(Math.max(...x)).toBeLessThan(10)
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toBeInTheDocument()
    expect(readout()).toContain('wheel to zoom (on an axis: that axis alone)')
  })

  it('over the x axis only x, over the y axis only y', () => {
    const { svg } = mount({ wheelZoom: true })
    expect(zoomIn(svg, sx(5), 360)).toBe(false) // the x tick labels, below the plot
    expect(xTicks()).not.toEqual(before.x)
    expect(yTicks()).toEqual(before.y)
    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }))
    expect(zoomIn(svg, 30, sy(1))).toBe(false) // the y tick labels, left of the plot
    expect(yTicks()).not.toEqual(before.y)
    expect(xTicks()).toEqual(before.x)
  })

  it('zooming out widens the view; a log axis zooms in decades', () => {
    const { svg } = mount({ wheelZoom: true })
    fireEvent.wheel(svg, { clientX: sx(5), clientY: 360, deltaY: 400 })
    expect(xTicks().length).toBeLessThan(before.x.length) // 0..10 widened about 5: the ticks are farther apart
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toBeInTheDocument()
    document.body.innerHTML = ''
    const log = mount({ wheelZoom: true, logX: true, series: [{ id: 'a', label: 'A', color: '#f00', x: [1, 10, 100, 1000], y: [0, 1, 2, 3] }] })
    zoomIn(log.svg, 62 + 782 / 2, 360) // the middle of 1..1000 in decades: about 31.6
    const ticks = xTicks()
    expect(ticks.length).toBeGreaterThan(0)
    expect(ticks).not.toContain('1')
    expect(ticks).not.toContain('1000')
  })

  it('without wheelZoom the wheel is left to the page', () => {
    const { svg } = mount()
    expect(zoomIn(svg, sx(5), sy(1))).toBe(true)
    expect(xTicks()).toEqual(before.x)
  })

  it('with tools it is a toggle on the toolbar, off unless wheelZoom', () => {
    const { svg } = mount({ tools: true })
    const toggle = screen.getByRole('button', { name: 'Wheel zoom' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(zoomIn(svg, sx(5), sy(1))).toBe(true)
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(zoomIn(svg, sx(5), sy(1))).toBe(false)
    expect(xTicks()).not.toEqual(before.x)
  })
})

describe('LineChart hover read-out format', () => {
  it('hoverXFormat writes x in the read-out, the ticks keep xFormat', () => {
    const { svg } = mount({
      series: [{ id: 'a', label: 'A', color: '#f00', x: [6.912345678, 7, 7.5], y: [0, 1, 2] }],
      xFormat: (v) => v.toPrecision(4),
      hoverXFormat: (v) => v.toFixed(9),
    })
    const r = svg.getBoundingClientRect()
    // the first point is at the left edge of the plot, its y at the bottom
    fireEvent.mouseMove(svg, { clientX: r.left + 62, clientY: r.top + 336 - (0.1 / 2.2) * 324 })
    expect(readout()).toContain('6.912345678')
    expect(xTicks().every((t) => t.replace('-', '').replace('.', '').length <= 4)).toBe(true)
  })
})

describe('LineChart picking', () => {
  it('a click (not a drag) on the plot picks its x; vlines are drawn', () => {
    const onPick = vi.fn()
    const { svg } = mount({ onPick, vlines: [{ x: 5, label: 'f' }] })
    fireEvent.mouseDown(svg, { clientX: sx(2.5), clientY: sy(1) })
    fireEvent.mouseUp(svg, { clientX: sx(2.5), clientY: sy(1) })
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick.mock.calls[0][0]).toBeCloseTo(2.5, 6)
    fireEvent.mouseDown(svg, { clientX: sx(2), clientY: sy(1.8) }) // a drag zooms, it does not pick
    fireEvent.mouseMove(svg, { clientX: sx(8), clientY: sy(0.2) })
    fireEvent.mouseUp(svg)
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-vline="5"] line')).not.toBeNull()
  })
})

// A long sweep (ascending x): only what is in view is drawn, at most a few samples per pixel column - the lowest and
// highest of each kept, so a narrow dip is drawn as deep as it is - and hover looks only near the pointer.
describe('LineChart with a long series', () => {
  const N = 200001
  const x = Array.from({ length: N }, (_, i) => i / 20000) // 0 .. 10
  const y = x.map((v) => (Math.abs(v - 5.00003) < 0.00004 ? -30 : 0)) // a dip a couple of samples wide at 5
  const pts = () => [...document.querySelectorAll('polyline')].reduce((n, p) => n + p.getAttribute('points').split(' ').length, 0)

  it('draws a few points per pixel and keeps the dip', () => {
    mount({ series: [{ id: 'a', label: 'A', color: '#f00', x, y }] })
    expect(pts()).toBeLessThan(4 * 782 + 10)
    const ys = [...document.querySelector('polyline').getAttribute('points').split(' ')].map((q) => Number(q.split(',')[1]))
    expect(Math.max(...ys)).toBeGreaterThan(300) // -30 is near the bottom of the plot (336 px)
  })

  it('visibleIndices: the samples in view, one either side, every one when they are few', () => {
    const xs = [0, 1, 2, 3, 4, 5]
    expect(visibleIndices(xs, xs, 2.5, 3.5, (v) => v, 100, () => false)).toEqual([2, 3, 4, 5]) // 3, and those round it
    const idx = visibleIndices(x, y, 4.9, 5.1, (v) => (v - 4.9) * 1000, 200, () => false)
    expect(idx.length).toBeLessThanOrEqual(4 * 201 + 2)
    expect(idx.some((i) => y[i] === -30)).toBe(true)
  })

  it('hovering still finds the nearest sample', () => {
    const { svg } = mount({ series: [{ id: 'a', label: 'A', color: '#f00', x, y: x.map(() => 1) }] })
    fireEvent.mouseMove(svg, { clientX: 62 + 0.5 * 782, clientY: 174 }) // the flat line is at the middle of the plot
    expect(readout()).toMatch(/A: f 5/)
  })
})

// The toolbar (`tools`): box zoom or pan for a drag, zoom in / out, reset, full screen, export (PNG, SVG, CSV).
describe('LineChart tools', () => {
  const tool = (name) => screen.getByRole('button', { name })

  it('pan: a drag moves the view, and reset brings it back', () => {
    const { svg } = mount({ tools: true })
    expect(screen.queryByRole('toolbar', { name: 'Plot tools' })).not.toBeNull()
    fireEvent.click(tool('Pan'))
    expect(tool('Pan')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.mouseDown(svg, { clientX: sx(5), clientY: sy(1) })
    fireEvent.mouseMove(svg, { clientX: sx(7), clientY: sy(1) }) // 2 to the right: the view goes 2 to the left
    fireEvent.mouseUp(svg)
    expect(xTicks()).toEqual(['-2', '0', '2', '4', '6', '8'])
    expect(document.querySelector('rect.lch-zoombox')).toBeNull() // a pan draws no box
    fireEvent.click(tool('Reset view'))
    expect(xTicks()).toEqual(['0', '2', '4', '6', '8', '10'])
  })

  it('zoom in and out about the middle; full screen and back (Esc)', () => {
    const { container } = mount({ tools: true })
    fireEvent.click(tool('Zoom in'))
    expect(xTicks()).toEqual(['2', '3', '4', '5', '6', '7', '8'])
    fireEvent.click(tool('Zoom out'))
    expect(xTicks()).toEqual(['0', '2', '4', '6', '8', '10'])
    fireEvent.click(tool('Full screen'))
    expect(container.querySelector('.linechart')).toHaveClass('full')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(container.querySelector('.linechart')).not.toHaveClass('full')
  })

  it('no toolbar without tools', () => {
    mount()
    expect(screen.queryByRole('toolbar', { name: 'Plot tools' })).toBeNull()
  })

  it('CSV: one x column when the series share it, else series rows; every sample', () => {
    const x = [1, 2, 3]
    expect(seriesCsv([{ label: 'S11', x, y: [1, null, 3] }, { label: 'S21', x, y: [4, 5, 6] }], 'f (GHz)', 'dB')).toBe('f (GHz),S11 dB,S21 dB\n1,1,4\n2,,5\n3,3,6\n')
    expect(seriesCsv([{ label: 'a', x: [1], y: [2] }, { label: 'b, c', x: [5], y: [6] }], 'x', 'y')).toBe('series,x,y\na,1,2\n"b, c",5,6\n')
  })

  it('exports the plot as a standalone SVG: its looks inline, a legend, the hover mark left out', async () => {
    const saved = []
    URL.createObjectURL = vi.fn((b) => {
      saved.push(b)
      return 'blob:x'
    })
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const { svg } = mount({ tools: true, exportName: 'my plot' })
    fireEvent.mouseMove(svg, { clientX: sx(5), clientY: sy(1) }) // a hover mark on the screen
    const svgs = document.querySelectorAll('svg').length
    fireEvent.click(tool('Export'))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: /SVG/ }))
    })
    const text = await saved[0].text()
    expect(saved[0].type).toBe('image/svg+xml')
    expect(text).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(text).toContain('viewBox="0 0 860 380"')
    expect(text).not.toContain('class=') // its looks are in each element's style
    expect(text).toContain('>A</text>') // the legend
    expect(text.match(/<circle/g)?.length ?? 0).toBe(3) // the 3 sample dots, not the hover mark
    fireEvent.click(tool('Export')) // (the menu, closed, had no icons of its own)
    expect(document.querySelectorAll('svg').length).toBe(svgs) // the working copy is gone again
  })
})

describe('LineChart equal aspect', () => {
  it('one unit is as long across as up: a circle is drawn round', () => {
    const t = Array.from({ length: 73 }, (_, k) => (k * Math.PI) / 36)
    mount({ equalAspect: true, series: [{ id: 'c', label: 'c', color: '#f00', x: t.map((a) => Math.cos(a)), y: t.map((a) => Math.sin(a)) }] })
    const pts = document.querySelector('polyline').getAttribute('points').split(' ').map((q) => q.split(',').map(Number))
    const xs = pts.map((p) => p[0])
    const ys = pts.map((p) => p[1])
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(Math.max(...ys) - Math.min(...ys), 0)
  })
})

describe('LineChart: several charts in one page', () => {
  it('each clips to a clip path of its own, as every url(#id) finds the first id in the page', () => {
    render(
      <>
        <LineChart series={[{ id: 'a', label: 'A', color: '#f00', x: [0, 5], y: [0, 1] }]} xLabel="f" yLabel="v" />
        <LineChart series={[{ id: 'b', label: 'B', color: '#00f', x: [0, 5], y: [0, 1] }]} xLabel="f" yLabel="v" />
      </>,
    )
    const ids = [...document.querySelectorAll('clipPath')].map((c) => c.id)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    const clipped = [...document.querySelectorAll('g[clip-path]')].map((g) => g.getAttribute('clip-path'))
    expect(clipped).toEqual(ids.map((id) => `url(#${id})`))
  })
})
