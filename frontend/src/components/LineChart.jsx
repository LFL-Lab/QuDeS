import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Download, Hand, Maximize2, Minimize2, Mouse, RotateCcw, SquareDashedMousePointer, ZoomIn, ZoomOut } from 'lucide-react'
import { download } from '../utils/download.js'
import { flatTolerance, fmt, logTicks, niceTicks } from '../utils/results.js'
import { exportDrawing, fileStem } from '../utils/svgExport.js'
import './LineChart.css'

// The drawing's size when the chart does not fill its parent (SVG px).
const DEFAULT_W = 860
const DEFAULT_H = 380
// The smallest drawing a `fit` chart shrinks to (SVG px).
const MIN_W = 320
const MIN_H = 160
// The margins round the plot area, room for the ticks and axis labels (SVG px).
const M = { left: 62, right: 16, top: 12, bottom: 44 }

// The most samples kept per pixel column when a long sweep is thinned for drawing.
const PER_COLUMN = 4
// A series longer than this with ascending x is drawn and searched only where it is in view.
const THIN_ABOVE_SAMPLES = 1000
// A series this short or shorter also gets a dot on every sample.
const DOTS_UP_TO_SAMPLES = 60
// The hover picks the nearest sample within this distance of the pointer (SVG px).
const HOVER_RADIUS_PX = 30
// A press and release this close together is a click that picks an x, not a drag (SVG px).
const CLICK_SLOP_PX = 3
// A zoom box must be larger than this on both sides to zoom (SVG px).
const MIN_ZOOM_BOX_PX = 6
// One click of the Zoom in button zooms this many times about the middle.
const ZOOM_BUTTON_FACTOR = 1.5
// Headroom above and below the data on a linear y axis, as a fraction of its range.
const Y_PAD_FRACTION = 0.05
// Headroom above and below the data on a log y axis, as a factor.
const LOG_Y_PAD_FACTOR = 1.2
// Half-height of the range drawn for a constant series, as a fraction of its value.
const FLAT_HALF_RANGE = 0.05
// Zoom per wheel pixel: one notch (100 px) is about 16 % out and 14 % in.
const WHEEL_STEP = 0.0015

// The default markers and vlines. One shared array, so the axis range memoized on them is not worked out again each render.
const NONE = []

function lowerBound(x, v) {
  let a = 0
  let b = x.length
  while (a < b) {
    const m = (a + b) >> 1
    if (x[m] < v) a = m + 1
    else b = m
  }
  return a
}

/**
 * The indices of a series' samples to draw over x in [lo, hi], thinned to a few per pixel column.
 *
 * One sample either side of the range is kept so the line runs to the frame. A column with more than `PER_COLUMN`
 * samples keeps its first, lowest, highest and last, so every dip and peak is drawn as it is. Every unplottable sample
 * is kept too, because it breaks the line.
 *
 * @param {number[]} x The sample x values, ascending.
 * @param {(number|null)[]} y The sample y values.
 * @param {number} lo The low end of the x range in view.
 * @param {number} hi The high end of the x range in view.
 * @param {(x: number) => number} column Maps an x to its pixel column (fractional).
 * @param {number} cols The number of pixel columns.
 * @param {(x: number, y: number|null) => boolean} unplottable Whether a sample cannot be drawn.
 * @returns {number[]} The sample indices to draw, ascending.
 */
export function visibleIndices(x, y, lo, hi, column, cols, unplottable) {
  const i0 = Math.max(0, lowerBound(x, lo) - 1)
  const i1 = Math.min(x.length - 1, lowerBound(x, hi) + 1)
  const indices = []
  if (i1 - i0 + 1 <= PER_COLUMN * cols) {
    for (let i = i0; i <= i1; i++) indices.push(i)
    return indices
  }
  let col = null
  let first = -1
  let last = -1
  let min = -1
  let max = -1
  const flush = () => {
    if (first < 0) return
    const keep = [...new Set([first, min, max, last])].filter((k) => k >= 0).sort((a, b) => a - b)
    indices.push(...keep)
  }
  for (let i = i0; i <= i1; i++) {
    if (unplottable(x[i], y[i])) {
      flush()
      indices.push(i)
      first = -1
      last = -1
      min = -1
      max = -1
      col = null
      continue
    }
    const c = Math.floor(column(x[i]))
    if (c !== col) {
      flush()
      col = c
      first = i
      min = i
      max = i
    }
    if (y[i] < y[min]) min = i
    if (y[i] > y[max]) max = i
    last = i
  }
  flush()
  return indices
}

const ascending = (x) => {
  for (let i = 1; i < x.length; i++) if (!(x[i] >= x[i - 1])) return false
  return true
}

function extent(series, key, log) {
  let lo = Infinity
  let hi = -Infinity
  for (const s of series) {
    for (const v of s[key]) {
      if (v === null || v === undefined || !Number.isFinite(v) || (log && v <= 0)) continue
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
  }
  if (lo === Infinity) return null
  // Constant, or equal up to rounding (S11 = S21 of a matched divider, say): draw a small range round it.
  if (hi - lo <= flatTolerance(lo, hi)) {
    const mid = (lo + hi) / 2
    const half = mid === 0 ? 1 : Math.abs(mid) * FLAT_HALF_RANGE
    return [mid - half, mid + half]
  }
  return [lo, hi]
}

/** A value in an axis's own scale: decades on a log axis. */
function toAxis(v, log) {
  return log ? Math.log10(v) : v
}

/** The inverse of `toAxis`. */
function fromAxis(u, log) {
  return log ? 10 ** u : u
}

/** A range zoomed by `factor` (> 1: out) about the point a fraction `at` along it, in the axis's own scale. */
function zoomRangeAt([lo, hi], log, at, factor) {
  const a = toAxis(lo, log)
  const b = toAxis(hi, log)
  const c = a + at * (b - a)
  return [fromAxis(c - (c - a) * factor, log), fromAxis(c + (b - c) * factor, log)]
}

/** A range zoomed `factor` times about its middle (> 1: in), in the axis's own scale. */
function zoomRangeAboutMiddle([lo, hi], log, factor) {
  const a = toAxis(lo, log)
  const b = toAxis(hi, log)
  const c = (a + b) / 2
  return [fromAxis(c - (c - a) / factor, log), fromAxis(c + (b - c) / factor, log)]
}

/** A range moved by `fraction` of its span, in the axis's own scale. */
function shiftRange([lo, hi], log, fraction) {
  const span = toAxis(hi, log) - toAxis(lo, log)
  return [fromAxis(toAxis(lo, log) - fraction * span, log), fromAxis(toAxis(hi, log) - fraction * span, log)]
}

/** A range widened by `factor` about its middle. */
function growRange([lo, hi], factor) {
  return [(lo + hi) / 2 - ((hi - lo) / 2) * factor, (lo + hi) / 2 + ((hi - lo) / 2) * factor]
}

/**
 * Which axes the wheel zooms at a point of the drawing.
 *
 * @returns {''|'x'|'y'|'xy'} Both over the plot, x alone over the x axis below it, y alone over the y axis left of it.
 */
function wheelAxes(px, py, W, H) {
  const inX = px >= M.left && px <= W - M.right
  const inY = py >= M.top && py <= H - M.bottom
  if (inX && inY) return 'xy'
  if (inX && py > H - M.bottom) return 'x'
  if (inY && px < M.left) return 'y'
  return ''
}

function csvQuote(v) {
  const text = String(v)
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

function csvNumber(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return ''
  return String(v)
}

function sameValues(a, b) {
  return a === b || (a.length === b.length && a.every((v, i) => v === b[i]))
}

/**
 * The series as CSV text.
 *
 * Series that share their x (a sweep) give one x column and a column per series. Otherwise every row is series, x, y.
 *
 * @param {{ label: string, x: number[], y: (number|null)[] }[]} series
 * @param {string} [xLabel] The x column's heading.
 * @param {string} [yLabel] The y quantity, added to each series' column heading.
 * @returns {string} The CSV text, ending in a newline.
 */
export function seriesCsv(series, xLabel = 'x', yLabel = 'y') {
  const shared = series.length > 0 && series.every((s) => sameValues(s.x, series[0].x))
  if (shared) {
    const headings = [xLabel, ...series.map((s) => `${s.label}${yLabel ? ` ${yLabel}` : ''}`)]
    const rows = [headings.map(csvQuote).join(',')]
    series[0].x.forEach((xValue, i) => rows.push([csvNumber(xValue), ...series.map((s) => csvNumber(s.y[i]))].join(',')))
    return rows.join('\n') + '\n'
  }
  const rows = [['series', xLabel, yLabel || 'y'].map(csvQuote).join(',')]
  for (const s of series) {
    s.x.forEach((xValue, i) => rows.push([csvQuote(s.label), csvNumber(xValue), csvNumber(s.y[i])].join(',')))
  }
  return rows.join('\n') + '\n'
}

/**
 * A rectangular SVG line plot: several series on shared axes.
 *
 * The axes can be logarithmic. A drag zooms into a box (double-click resets), and hovering shows the nearest sample.
 * Long sweeps are drawn thinned to a few samples per pixel column (see `visibleIndices`).
 *
 * @param {object} props
 * @param {{ id: string, label: string, color: string, x: number[], y: (number|null)[], dash?: boolean }[]} props.series
 *   The lines. `dash` draws a dashed line, for a fit say.
 * @param {string} [props.xLabel] The x axis label.
 * @param {string} [props.yLabel] The y axis label.
 * @param {boolean} [props.logX] A logarithmic x axis.
 * @param {boolean} [props.logY] A logarithmic y axis.
 * @param {(x: number) => string} [props.xFormat] Writes the x tick labels.
 * @param {((x: number) => string)|null} [props.hoverXFormat] Writes x in the hover read-out, `xFormat` when not given.
 *   A frequency in full there, say, while the ticks stay short.
 * @param {{ y: number, label: string }[]} [props.markers] Horizontal marker lines, always kept in view.
 * @param {boolean} [props.fit] Fill the height the parent gives (the parent must be a flex column) instead of keeping a
 *   fixed aspect ratio.
 * @param {number} [props.padX] Room left and right of the first and last points, as a fraction of the x range, so they
 *   are not drawn on the frame. Linear x axis only.
 * @param {boolean} [props.wheelZoom] The mouse wheel zooms about the pointer: both axes over the plot, x alone over the
 *   x ticks, y alone left of the plot. With `tools` it is a toolbar toggle and this is only its start.
 * @param {((x: number) => void)|null} [props.onPick] A click (not a drag) on the plot picks that x.
 * @param {{ x: number, label?: string }[]} [props.vlines] Vertical marker lines, a picked frequency say.
 * @param {boolean} [props.tools] Show a toolbar: box zoom or pan for a drag, zoom in and out, reset, full screen, and
 *   export of the plot as PNG or SVG (as shown, with a legend, in the light theme) or the data as CSV.
 * @param {string} [props.exportName] The exported files' name.
 * @param {string} [props.className] Extra classes on the outer element.
 * @param {boolean} [props.equalAspect] One unit as long across as up, so a circle draws round. Linear axes only.
 * @param {'top'|'right'} [props.toolsSide] 'right' puts the toolbar beside the plot as a column, not over its corner.
 * @param {number} [props.width] The drawing's width when not `fit` (SVG px). A smaller one draws the text larger.
 * @param {number} [props.height] The drawing's height when not `fit` (SVG px).
 */
export default function LineChart({
  series, xLabel, yLabel, logX = false, logY = false, xFormat = fmt, hoverXFormat = null, markers = NONE, fit: fitProp = false, padX = 0,
  wheelZoom = false, onPick = null, vlines = NONE, tools = false, exportName = 'plot', className = '', equalAspect = false,
  toolsSide = 'top', width = DEFAULT_W, height = DEFAULT_H,
}) {
  const svg = useRef(null)
  const plot = useRef(null)
  // Each chart clips to its own rectangle: a url(#id) reference resolves to the first element with that id in the page.
  const clipId = `linechart-clip-${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  // The measured size of the plot area when `fit`.
  const [box, setBox] = useState(null)
  // The zoomed view, { x: [lo, hi], y: [lo, hi] }, or null for the full range.
  const [zoom, setZoom] = useState(null)
  // A drag in SVG px: { x0, y0, x1, y1 } for a box zoom, or { pan, x0, y0, x1, y1, view } for a pan.
  const [drag, setDrag] = useState(null)
  const [hover, setHover] = useState(null)
  // What a drag does with tools: 'zoom' (a box) or 'pan'.
  const [mode, setMode] = useState('zoom')
  const [big, setBig] = useState(false)
  const [menu, setMenu] = useState(false)
  const [wheel, setWheel] = useState(wheelZoom)
  const fit = fitProp || big
  useEffect(() => {
    if (!big) return undefined
    const onKey = (e) => e.key === 'Escape' && setBig(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [big])

  useEffect(() => {
    if (!fit || !plot.current || typeof ResizeObserver === 'undefined') return undefined
    const watch = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setBox({ w: Math.round(width), h: Math.round(height) })
    })
    watch.observe(plot.current)
    return () => watch.disconnect()
  }, [fit])

  const W = fit && box ? Math.max(MIN_W, box.w) : width
  const H = fit && box ? Math.max(MIN_H, box.h) : height

  const full = useMemo(() => {
    const xRange = extent(series, 'x', logX)
    // A marker line (a convergence target, say) is always in view, also when no sample comes near it.
    const yRange = extent([...series, { y: markers.map((m) => m.y) }], 'y', logY)
    if (!xRange || !yRange) return null
    const yPad = logY ? 0 : (yRange[1] - yRange[0]) * Y_PAD_FRACTION
    const xPad = logX ? 0 : (xRange[1] - xRange[0]) * padX
    const range = {
      x: [xRange[0] - xPad, xRange[1] + xPad],
      y: logY ? [yRange[0] / LOG_Y_PAD_FACTOR, yRange[1] * LOG_Y_PAD_FACTOR] : [yRange[0] - yPad, yRange[1] + yPad],
    }
    if (equalAspect && !logX && !logY) {
      // Widen the shorter range about its middle so a unit is as long across as up.
      const xUnitsPerPx = (range.x[1] - range.x[0]) / (W - M.left - M.right)
      const yUnitsPerPx = (range.y[1] - range.y[0]) / (H - M.top - M.bottom)
      if (xUnitsPerPx > yUnitsPerPx) range.y = growRange(range.y, xUnitsPerPx / yUnitsPerPx)
      else range.x = growRange(range.x, yUnitsPerPx / xUnitsPerPx)
    }
    return range
  }, [series, logX, logY, markers, padX, equalAspect, W, H])

  const view = zoom || full
  // Which series are long sweeps with ascending x: those are drawn and searched only where they are in view.
  const sorted = useMemo(() => new Map(series.map((s) => [s.id, s.x.length > THIN_ABOVE_SAMPLES && ascending(s.x)])), [series])
  // The lines as drawn for a view, kept while only the hover changes.
  const drawn = useRef({ key: null, series: null, lines: null })
  const pw = W - M.left - M.right
  const ph = H - M.top - M.bottom

  // The wheel listener is not passive, so the page does not scroll while the chart zooms.
  const wheelRef = useRef(null)
  wheelRef.current = view ? { view, W, H, pw, ph, logX, logY } : null
  useEffect(() => {
    const el = svg.current
    if (!wheel || !el) return undefined
    const onWheel = (e) => {
      const geometry = wheelRef.current
      if (!geometry) return
      const rect = el.getBoundingClientRect()
      const px = ((e.clientX - rect.left) / rect.width) * geometry.W
      const py = ((e.clientY - rect.top) / rect.height) * geometry.H
      const axes = wheelAxes(px, py, geometry.W, geometry.H)
      if (!axes) return
      e.preventDefault()
      const factor = Math.exp(e.deltaY * WHEEL_STEP) // > 1 zooms out
      const next = { x: geometry.view.x, y: geometry.view.y }
      if (axes.includes('x')) next.x = zoomRangeAt(geometry.view.x, geometry.logX, (px - M.left) / geometry.pw, factor)
      if (axes.includes('y')) next.y = zoomRangeAt(geometry.view.y, geometry.logY, (M.top + geometry.ph - py) / geometry.ph, factor)
      setZoom(next)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [wheel, Boolean(view)]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!view) return <div className="linechart-empty muted">Nothing to plot.</div>

  const tx = (v) => toAxis(v, logX)
  const ty = (v) => toAxis(v, logY)
  const x0 = tx(view.x[0])
  const x1 = tx(view.x[1])
  const y0 = ty(view.y[0])
  const y1 = ty(view.y[1])
  const sx = (v) => M.left + ((tx(v) - x0) / (x1 - x0 || 1)) * pw
  const sy = (v) => M.top + ph - ((ty(v) - y0) / (y1 - y0 || 1)) * ph
  const ux = (px) => fromAxis(x0 + ((px - M.left) / pw) * (x1 - x0), logX)
  const uy = (py) => fromAxis(y0 + ((M.top + ph - py) / ph) * (y1 - y0), logY)

  // A missing or non-finite value, or one a log axis cannot show, is not drawn.
  const unplottable = (xv, v) => v === null || v === undefined || !Number.isFinite(v) || (logY && v <= 0) || (logX && xv <= 0)

  // A series as drawn: the point lists of its polylines, broken at unplottable samples.
  const lineParts = (s) => {
    const parts = []
    let current = []
    let indices = null
    if (sorted.get(s.id)) {
      const lo = Math.min(view.x[0], view.x[1])
      const hi = Math.max(view.x[0], view.x[1])
      indices = visibleIndices(s.x, s.y, lo, hi, (v) => sx(v), pw, unplottable)
    }
    const add = (xv, i) => {
      const v = s.y[i]
      if (unplottable(xv, v)) {
        if (current.length) parts.push(current.join(' '))
        current = []
      } else {
        current.push(`${sx(xv)},${sy(v)}`)
      }
    }
    if (indices) indices.forEach((i) => add(s.x[i], i))
    else s.x.forEach(add)
    if (current.length) parts.push(current.join(' '))
    return { s, parts }
  }

  const xTicks = logX ? logTicks(view.x[0], view.x[1]) : niceTicks(view.x[0], view.x[1], 7)
  const yTicks = logY ? logTicks(view.y[0], view.y[1]) : niceTicks(view.y[0], view.y[1], 6)

  function pointer(e) {
    const rect = svg.current.getBoundingClientRect()
    return [((e.clientX - rect.left) / rect.width) * W, ((e.clientY - rect.top) / rect.height) * H]
  }
  const inside = (px, py) => px >= M.left && px <= W - M.right && py >= M.top && py <= H - M.bottom

  function onDown(e) {
    const [px, py] = pointer(e)
    if (!inside(px, py)) return
    setMenu(false)
    if (tools && mode === 'pan') setDrag({ pan: true, x0: px, y0: py, x1: px, y1: py, view })
    else setDrag({ x0: px, y0: py, x1: px, y1: py })
  }

  // A view moved by (dpx, dpy) pixels of the plot, in each axis's own scale.
  const panned = (v, dpx, dpy) => ({ x: shiftRange(v.x, logX, dpx / pw), y: shiftRange(v.y, logY, -dpy / ph) })

  const zoomed = (factor) => {
    setZoom({ x: zoomRangeAboutMiddle(view.x, logX, factor), y: zoomRangeAboutMiddle(view.y, logY, factor) })
  }

  // The nearest sample to the pointer over all series, in pixels, as { d, s, i } with d the squared distance.
  function nearestSample(px, py) {
    let best = null
    for (const s of series) {
      let from = 0
      let to = s.x.length - 1
      // For an ascending x, only the samples within the hover radius across of the pointer.
      if (sorted.get(s.id)) {
        const a = ux(px - HOVER_RADIUS_PX)
        const b = ux(px + HOVER_RADIUS_PX)
        from = Math.max(0, lowerBound(s.x, Math.min(a, b)) - 1)
        to = Math.min(s.x.length - 1, lowerBound(s.x, Math.max(a, b)))
      }
      for (let i = from; i <= to; i++) {
        const v = s.y[i]
        if (unplottable(s.x[i], v)) continue
        const d = (sx(s.x[i]) - px) ** 2 + (sy(v) - py) ** 2
        if (!best || d < best.d) best = { d, s, i }
      }
    }
    return best
  }

  function onMove(e) {
    const [px, py] = pointer(e)
    if (drag?.pan) {
      setDrag({ ...drag, x1: px, y1: py })
      setZoom(panned(drag.view, px - drag.x0, py - drag.y0))
      return
    }
    if (drag) {
      setDrag({ ...drag, x1: px, y1: py })
      return
    }
    if (!inside(px, py)) {
      setHover(null)
      return
    }
    const best = nearestSample(px, py)
    if (best && best.d < HOVER_RADIUS_PX ** 2) setHover({ s: best.s, x: best.s.x[best.i], y: best.s.y[best.i] })
    else setHover(null)
  }

  function onUp() {
    if (!drag) return
    const dx = Math.abs(drag.x1 - drag.x0)
    const dy = Math.abs(drag.y1 - drag.y0)
    if (onPick && dx <= CLICK_SLOP_PX && dy <= CLICK_SLOP_PX) onPick(ux(drag.x0))
    if (!drag.pan && dx > MIN_ZOOM_BOX_PX && dy > MIN_ZOOM_BOX_PX) {
      const xa = ux(Math.min(drag.x0, drag.x1))
      const xb = ux(Math.max(drag.x0, drag.x1))
      const ya = uy(Math.max(drag.y0, drag.y1))
      const yb = uy(Math.min(drag.y0, drag.y1))
      setZoom({ x: [xa, xb], y: [ya, yb] })
    }
    setDrag(null)
  }

  // The plot as shown, with a legend added and the hover mark and zoom box left out, or every sample as CSV.
  async function exportAs(format) {
    setMenu(false)
    const stem = fileStem(exportName, 'plot')
    if (format === 'csv') {
      download(`${stem}.csv`, seriesCsv(series, xLabel || 'x', yLabel || 'y'), 'text/csv')
      return
    }
    await exportDrawing(svg.current, stem, format, {
      prepare: (copy) => {
        copy.querySelectorAll('.lch-hover, .lch-zoombox').forEach((el) => el.remove())
        copy.appendChild(legendFor(series))
      },
    })
  }

  // The drawn lines are worked out again only when the view, the size or the series change.
  const linesKey = `${view.x}|${view.y}|${W}|${H}|${logX}|${logY}`
  if (drawn.current.key !== linesKey || drawn.current.series !== series) {
    drawn.current = { key: linesKey, series, lines: series.map((s) => lineParts(s)) }
  }
  const lines = drawn.current.lines

  const toolClass = (on) => 'lch-tool' + (on ? ' on' : '')

  return (
    <div className={'linechart' + (fit ? ' fit' : '') + (big ? ' full' : '') + (className ? ` ${className}` : '')} data-tour="results-chart">
      {big && <div className="linechart-backdrop" onClick={() => setBig(false)} aria-hidden="true" />}
      <div className={'linechart-plot' + (tools && toolsSide === 'right' ? ' tools-right' : '')} ref={plot}>
      {tools && (
        <div className="lch-toolbar" role="toolbar" aria-label="Plot tools" onMouseDown={(e) => e.stopPropagation()}>
          <button type="button" className={toolClass(mode === 'zoom')} aria-pressed={mode === 'zoom'} aria-label="Box zoom" title="Box zoom: drag a box to zoom into it" onClick={() => setMode('zoom')}>
            <SquareDashedMousePointer size={15} />
          </button>
          <button type="button" className={toolClass(mode === 'pan')} aria-pressed={mode === 'pan'} aria-label="Pan" title="Pan: drag to move the view" onClick={() => setMode('pan')}>
            <Hand size={15} />
          </button>
          <button type="button" className="lch-tool" aria-label="Zoom in" title="Zoom in" onClick={() => zoomed(ZOOM_BUTTON_FACTOR)}>
            <ZoomIn size={15} />
          </button>
          <button type="button" className="lch-tool" aria-label="Zoom out" title="Zoom out" onClick={() => zoomed(1 / ZOOM_BUTTON_FACTOR)}>
            <ZoomOut size={15} />
          </button>
          <button type="button" className={toolClass(wheel)} aria-pressed={wheel} aria-label="Wheel zoom" title="Wheel zoom: the mouse wheel zooms about the pointer (over an axis, that axis alone)" onClick={() => setWheel(!wheel)}>
            <Mouse size={15} />
          </button>
          <button type="button" className="lch-tool" aria-label="Reset view" title="Reset the view (double-click does too)" onClick={() => setZoom(null)} disabled={!zoom}>
            <RotateCcw size={15} />
          </button>
          <button type="button" className={toolClass(big)} aria-pressed={big} aria-label={big ? 'Exit full screen' : 'Full screen'} title={big ? 'Back (Esc)' : 'Full screen'} onClick={() => setBig(!big)}>
            {big ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
          <span className="lch-tool-menu">
            <button type="button" className={toolClass(menu)} aria-label="Export" aria-expanded={menu} title="Export the plot or its data" onClick={() => setMenu(!menu)}>
              <Download size={15} />
            </button>
            {menu && (
              <span className="lch-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => exportAs('png')}>PNG image (as shown)</button>
                <button type="button" role="menuitem" onClick={() => exportAs('svg')}>SVG (vector, as shown)</button>
                <button type="button" role="menuitem" onClick={() => exportAs('csv')}>CSV data (every sample)</button>
              </span>
            )}
          </span>
        </div>
      )}
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        className="linechart-svg"
        role="img"
        aria-label={`${yLabel || 'Value'} versus ${xLabel || 'x'}`}
        onMouseDown={onDown}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onMouseLeave={() => {
          setHover(null)
          setDrag(null)
        }}
        onDoubleClick={() => setZoom(null)}
      >
        <defs>
          <clipPath id={clipId}>
            <rect x={M.left} y={M.top} width={pw} height={ph} />
          </clipPath>
        </defs>
        {xTicks.map((t) => (
          <g key={`x${t}`}>
            <line className="lch-grid" x1={sx(t)} x2={sx(t)} y1={M.top} y2={M.top + ph} />
            <text className="lch-tick" x={sx(t)} y={M.top + ph + 16} textAnchor="middle">
              {xFormat(t)}
            </text>
          </g>
        ))}
        {yTicks.map((t) => (
          <g key={`y${t}`}>
            <line className="lch-grid" x1={M.left} x2={M.left + pw} y1={sy(t)} y2={sy(t)} />
            <text className="lch-tick" x={M.left - 8} y={sy(t) + 4} textAnchor="end">
              {fmt(t, 4)}
            </text>
          </g>
        ))}
        <rect className="lch-frame" x={M.left} y={M.top} width={pw} height={ph} />
        <g clipPath={`url(#${clipId})`}>
          {vlines.map((v) => (
            <g key={`v${v.x}`} className="lch-vline" data-vline={v.x}>
              <line x1={sx(v.x)} x2={sx(v.x)} y1={M.top} y2={M.top + ph} />
              {v.label && (
                <text x={sx(v.x) + 4} y={M.top + 12}>
                  {v.label}
                </text>
              )}
            </g>
          ))}
          {markers.map((m) => (
            <g key={m.label}>
              <line className="lch-marker" x1={M.left} x2={M.left + pw} y1={sy(m.y)} y2={sy(m.y)} />
              <text className="lch-marker-label" x={M.left + pw - 4} y={sy(m.y) - 4} textAnchor="end">
                {m.label}
              </text>
            </g>
          ))}
          {lines.map(({ s, parts }) => (
            <g key={s.id} stroke={s.color} fill={s.color}>
              {parts.map((p, i) => (
                <polyline key={i} points={p} fill="none" strokeWidth="1.8" strokeDasharray={s.dash ? '7 4' : undefined} />
              ))}
              {s.x.length <= DOTS_UP_TO_SAMPLES &&
                parts.flatMap((p) => p.split(' ')).map((point, i) => {
                  const [cx, cy] = point.split(',')
                  return <circle key={i} cx={cx} cy={cy} r="2.6" stroke="none" />
                })}
            </g>
          ))}
          {hover && (
            <circle className="lch-hover" cx={sx(hover.x)} cy={sy(hover.y)} r="5" fill="none" stroke={hover.s.color} strokeWidth="2" />
          )}
        </g>
        {drag && (
          <rect
            className="lch-zoombox"
            x={Math.min(drag.x0, drag.x1)}
            y={Math.min(drag.y0, drag.y1)}
            width={Math.abs(drag.x1 - drag.x0)}
            height={Math.abs(drag.y1 - drag.y0)}
          />
        )}
        <text className="lch-label" x={M.left + pw / 2} y={H - 6} textAnchor="middle">
          {xLabel}
        </text>
        <text className="lch-label" transform={`translate(14 ${M.top + ph / 2}) rotate(-90)`} textAnchor="middle">
          {yLabel}
        </text>
      </svg>
      </div>
      <div className="linechart-foot">
        <div className="linechart-readout" aria-live="polite" data-tour="chart-readout">
          {hover ? (
            <>
              <span className="linechart-swatch" style={{ background: hover.s.color }} />
              {hover.s.label}: {xLabel ? `${xLabel} ` : ''}
              {(hoverXFormat ?? xFormat)(hover.x)}, {yLabel ? `${yLabel} ` : ''}
              {fmt(hover.y, 5)}
            </>
          ) : (
            <span className="muted">Hover for values · drag to zoom{wheel ? ' · wheel to zoom (on an axis: that axis alone)' : ''} · double-click to reset</span>
          )}
        </div>
        {zoom && !tools && (
          <button type="button" className="btn btn-small" onClick={() => setZoom(null)} data-tour="chart-reset-zoom">
            Reset zoom
          </button>
        )}
      </div>
    </div>
  )
}

const SVG_NS = 'http://www.w3.org/2000/svg'

/** The legend added to an exported drawing: a short line in each series' color and its label. */
function legendFor(series) {
  const legend = document.createElementNS(SVG_NS, 'g')
  legend.setAttribute('class', 'lch-legend')
  series.forEach((s, k) => {
    const y = M.top + 16 + k * 16
    const line = document.createElementNS(SVG_NS, 'line')
    const attributes = { x1: M.left + 10, x2: M.left + 30, y1: y - 4, y2: y - 4, stroke: s.color, 'stroke-width': 2 }
    for (const [name, value] of Object.entries(attributes)) line.setAttribute(name, String(value))
    const text = document.createElementNS(SVG_NS, 'text')
    text.setAttribute('x', String(M.left + 36))
    text.setAttribute('y', String(y))
    text.setAttribute('class', 'lch-tick')
    text.textContent = s.label
    legend.append(line, text)
  })
  return legend
}
