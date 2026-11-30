import './SmithChart.css'

const RADIUS_PX = 180 // radius of the unit circle
const SIZE_PX = RADIUS_PX * 2 + 40 // the unit circle plus a 20 px margin on every side
const CENTER_PX = SIZE_PX / 2
const RESISTANCE_CIRCLES = [0.2, 0.5, 1, 2, 5] // normalized resistance r of each grid circle
const REACTANCE_ARCS = [0.2, 0.5, 1, 2, 5] // normalized reactance |x| of each pair of grid arcs
const MAX_POINTS_WITH_MARKERS = 60 // longer series are drawn as a bare line

const toX = (re) => CENTER_PX + re * RADIUS_PX
const toY = (im) => CENTER_PX - im * RADIUS_PX

/**
 * A Smith chart of reflection coefficients, drawn in SVG.
 *
 * The grid shows the usual constant-resistance circles and constant-reactance arcs. Each series is one polyline, with a
 * dot on every point when the series is short enough to read them.
 *
 * @param {object} props
 * @param {Array<{id: string, label: string, color: string, points: Array<{re: number, im: number}>}>} props.series
 *   the curves to draw, each point a complex reflection coefficient.
 */
export default function SmithChart({ series }) {
  return (
    <div className="smith">
      <svg viewBox={`0 0 ${SIZE_PX} ${SIZE_PX}`} className="smith-svg" role="img" aria-label="Smith chart">
        <defs>
          <clipPath id="smith-clip">
            <circle cx={CENTER_PX} cy={CENTER_PX} r={RADIUS_PX} />
          </clipPath>
        </defs>
        <g clipPath="url(#smith-clip)" className="smith-grid">
          {RESISTANCE_CIRCLES.map((r) => (
            <circle key={`r${r}`} cx={toX(r / (1 + r))} cy={CENTER_PX} r={RADIUS_PX / (1 + r)} />
          ))}
          {REACTANCE_ARCS.flatMap((x) => [
            <circle key={`xp${x}`} cx={toX(1)} cy={toY(1 / x)} r={RADIUS_PX / x} />,
            <circle key={`xn${x}`} cx={toX(1)} cy={toY(-1 / x)} r={RADIUS_PX / x} />,
          ])}
          <line x1={CENTER_PX - RADIUS_PX} y1={CENTER_PX} x2={CENTER_PX + RADIUS_PX} y2={CENTER_PX} />
        </g>
        <circle cx={CENTER_PX} cy={CENTER_PX} r={RADIUS_PX} className="smith-rim" />
        {series.map((curve) => (
          <g key={curve.id} stroke={curve.color} fill={curve.color}>
            <polyline
              points={curve.points.map((p) => `${toX(p.re)},${toY(p.im)}`).join(' ')}
              fill="none"
              strokeWidth="1.8"
            />
            {curve.points.length <= MAX_POINTS_WITH_MARKERS &&
              curve.points.map((p, i) => <circle key={i} cx={toX(p.re)} cy={toY(p.im)} r="2.4" stroke="none" />)}
          </g>
        ))}
      </svg>
      <ul className="smith-legend">
        {series.map((curve) => (
          <li key={curve.id}>
            <span className="smith-swatch" style={{ background: curve.color }} />
            {curve.label}
          </li>
        ))}
      </ul>
    </div>
  )
}
