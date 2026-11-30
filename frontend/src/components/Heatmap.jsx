import { useMemo, useState } from 'react'
import { fmt, niceTicks } from '../utils/results.js'
import { valueRange } from '../utils/scqSheet.js'
import './LineChart.css'
import './Heatmap.css'

// The drawing's size and margins, in SVG units. The right margin holds the color bar.
const W = 520
const H = 400
const M = { left: 62, right: 78, top: 12, bottom: 44 }

// Stops of the color bar's gradient.
const GRADIENT_STOPS = 12

// Viridis-like sequential stops, as [R, G, B].
const SEQUENTIAL = [
  [68, 1, 84],
  [72, 40, 120],
  [62, 74, 137],
  [49, 104, 142],
  [38, 130, 142],
  [31, 158, 137],
  [53, 183, 121],
  [109, 205, 89],
  [180, 222, 44],
  [253, 231, 37],
]
// Blue, white and red stops around zero, as [R, G, B]. They are the seven-class RdBu scheme of ColorBrewer (Cynthia
// Brewer, Mark Harrower and The Pennsylvania State University, Apache-style license); THIRD_PARTY_NOTICES.md carries
// the notice.
const DIVERGING = [
  [33, 102, 172],
  [103, 169, 207],
  [209, 229, 240],
  [247, 247, 247],
  [253, 219, 199],
  [239, 138, 98],
  [178, 24, 43],
]

/** The [R, G, B] at fraction t (clamped to 0..1) along the color stops, interpolated linearly between two stops. */
function color(stops, t) {
  const position = Math.min(1, Math.max(0, t)) * (stops.length - 1)
  const i = Math.min(stops.length - 2, Math.floor(position))
  const fraction = position - i
  return stops[i].map((c, k) => Math.round(c + (stops[i + 1][k] - c) * fraction))
}

// jsdom has no working canvas, so the cells image is skipped there.
const canDraw = typeof document !== 'undefined' && typeof navigator !== 'undefined' && !/jsdom/i.test(navigator.userAgent)

/** The cells drawn one pixel each into a canvas, as a data URL, or null when there is no canvas. */
function cellsImage(z, range, stops) {
  if (!canDraw) return null
  const rows = z.length
  const cols = z[0].length
  const canvas = document.createElement('canvas')
  canvas.width = cols
  canvas.height = rows
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const img = ctx.createImageData(cols, rows)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // Row 0 of z is the bottom of the map, but row 0 of the image is its top.
      const v = z[rows - 1 - r][c]
      const offset = (r * cols + c) * 4
      if (v === null || v === undefined || !Number.isFinite(v)) {
        img.data[offset + 3] = 0
        continue
      }
      const [R, G, B] = color(stops, (v - range[0]) / (range[1] - range[0] || 1))
      img.data[offset] = R
      img.data[offset + 1] = G
      img.data[offset + 2] = B
      img.data[offset + 3] = 255
    }
  }
  ctx.putImageData(img, 0, 0)
  return canvas.toDataURL()
}

/**
 * A map of z[row][column] over the axes x (columns) and y (rows, increasing upwards).
 *
 * It has a color bar and a readout of the cell under the pointer. The cells are drawn into one image, so a 200 x 200
 * map is a single element; the axes, the color bar and the readout are SVG and text and work without a canvas.
 *
 * @param {object} props
 * @param {number[]} props.x the column positions.
 * @param {number[]} props.y the row positions.
 * @param {(number|null)[][]} props.z the values, z[row][column]; null leaves a cell empty.
 * @param {string} [props.xLabel] the x axis label.
 * @param {string} [props.yLabel] the y axis label.
 * @param {string} [props.zLabel] the value label, over the color bar.
 * @param {boolean} [props.diverging] color around zero (blue, white, red) instead of a sequential scale.
 * @param {string} [props.title] the caption.
 */
export default function Heatmap({ x, y, z, xLabel, yLabel, zLabel, diverging = false, title }) {
  const [hover, setHover] = useState(null)
  const stops = diverging ? DIVERGING : SEQUENTIAL
  const range = useMemo(() => (z?.length && z[0]?.length ? valueRange(z, diverging) : null), [z, diverging])
  const image = useMemo(() => (range ? cellsImage(z, range, stops) : null), [z, range, stops])

  if (!range) return <div className="heatmap-empty muted">Nothing to plot.</div>
  const rows = z.length
  const cols = z[0].length
  const pw = W - M.left - M.right
  const ph = H - M.top - M.bottom
  const xr = [x[0], x[x.length - 1]]
  const yr = [y[0], y[y.length - 1]]
  const sx = (v) => M.left + ((v - xr[0]) / (xr[1] - xr[0] || 1)) * pw
  const sy = (v) => M.top + ph - ((v - yr[0]) / (yr[1] - yr[0] || 1)) * ph
  const xt = niceTicks(Math.min(...xr), Math.max(...xr), 6)
  const yt = niceTicks(Math.min(...yr), Math.max(...yr), 6)
  const zt = niceTicks(range[0], range[1], 5)
  const lastStop = GRADIENT_STOPS - 1
  const gradient = Array.from({ length: GRADIENT_STOPS }, (_, i) => {
    const [R, G, B] = color(stops, 1 - i / lastStop)
    return <stop key={i} offset={`${(i / lastStop) * 100}%`} stopColor={`rgb(${R},${G},${B})`} />
  })
  const gid = `hm-grad-${diverging ? 'd' : 's'}`

  function onMove(e) {
    const rect = e.currentTarget.getBoundingClientRect()
    const px = ((e.clientX - rect.left) / rect.width) * W
    const py = ((e.clientY - rect.top) / rect.height) * H
    if (px < M.left || px > M.left + pw || py < M.top || py > M.top + ph) {
      setHover(null)
      return
    }
    const column = Math.min(cols - 1, Math.max(0, Math.floor(((px - M.left) / pw) * cols)))
    const row = Math.min(rows - 1, Math.max(0, Math.floor(((M.top + ph - py) / ph) * rows)))
    setHover({ c: column, r: row })
  }

  return (
    <figure className="heatmap">
      {title && <figcaption>{title}</figcaption>}
      <svg viewBox={`0 0 ${W} ${H}`} className="heatmap-svg" role="img" aria-label={`${zLabel || 'Value'} over ${xLabel || 'x'} and ${yLabel || 'y'}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            {gradient}
          </linearGradient>
        </defs>
        {image && <image href={image} x={M.left} y={M.top} width={pw} height={ph} preserveAspectRatio="none" className="heatmap-cells" />}
        <rect className="lch-frame" x={M.left} y={M.top} width={pw} height={ph} />
        {xt.map((t) => (
          <g key={`x${t}`}>
            <line className="lch-grid" x1={sx(t)} x2={sx(t)} y1={M.top + ph} y2={M.top + ph + 4} />
            <text className="lch-tick" x={sx(t)} y={M.top + ph + 17} textAnchor="middle">
              {fmt(t, 4)}
            </text>
          </g>
        ))}
        {yt.map((t) => (
          <g key={`y${t}`}>
            <line className="lch-grid" x1={M.left - 4} x2={M.left} y1={sy(t)} y2={sy(t)} />
            <text className="lch-tick" x={M.left - 8} y={sy(t) + 4} textAnchor="end">
              {fmt(t, 4)}
            </text>
          </g>
        ))}
        <text className="lch-label" x={M.left + pw / 2} y={H - 6} textAnchor="middle">
          {xLabel}
        </text>
        <text className="lch-label" transform={`translate(14 ${M.top + ph / 2}) rotate(-90)`} textAnchor="middle">
          {yLabel}
        </text>
        <rect x={W - M.right + 18} y={M.top} width={14} height={ph} fill={`url(#${gid})`} stroke="var(--color-text-muted)" strokeWidth="1" />
        {zt.map((t) => {
          const f = (t - range[0]) / (range[1] - range[0] || 1)
          return (
            <text key={`z${t}`} className="lch-tick" x={W - M.right + 36} y={M.top + ph - f * ph + 4}>
              {fmt(t, 3)}
            </text>
          )
        })}
        {zLabel && (
          <text className="lch-label" x={W - M.right + 18} y={M.top - 2}>
            {zLabel}
          </text>
        )}
        {hover && (
          <rect
            className="heatmap-cursor"
            x={M.left + (hover.c / cols) * pw}
            y={M.top + ph - ((hover.r + 1) / rows) * ph}
            width={pw / cols}
            height={ph / rows}
          />
        )}
      </svg>
      <div className="heatmap-readout" aria-live="polite" data-testid="heatmap-readout">
        {hover ? (
          <>
            {xLabel} {fmt(x[hover.c], 5)}, {yLabel} {fmt(y[hover.r], 5)}: {zLabel ? `${zLabel} ` : ''}
            {fmt(z[hover.r][hover.c], 5)}
          </>
        ) : (
          <span className="muted">Hover for values</span>
        )}
      </div>
    </figure>
  )
}
