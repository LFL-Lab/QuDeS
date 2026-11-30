import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'

// The drawing's width and margins, in SVG units. The left margin holds the substrate labels.
const W = 560
const M = { left: 150, right: 12, top: 18, bottom: 26 }
// Heights in SVG units. They are not to scale: a substrate is hundreds of µm and the metal a fraction of one, so each
// part is drawn big enough to see, with its size written beside it.
const SUB_H = 34 // a substrate
const GAP_H = 22 // the space between two chips
const AIR_H = 18 // above the top, below the bottom
const METAL_H = 5

// How long the cut waits after the last model change before asking the backend, in ms.
const CUT_DELAY_MS = 400

const um = (v) => `${Number(v.toPrecision(4))} µm`

/** The single substrate of a design that is not a stack, in the shape of a stack's substrate entry. */
function singleSubstrate(xs, lengthUm) {
  const thicknessUm = xs.substrate?.thickness_um ?? 0
  return {
    chip: 'substrate',
    label: 'Substrate',
    material: xs.substrate?.material,
    z0_um: -thicknessUm,
    z1_um: 0,
    thickness_um: thicknessUm,
    intervals: [[0, lengthUm]],
  }
}

/** The block whose face (`faceKey`: 'z0_um' or 'z1_um') is nearest the height zUm. */
function nearestBlock(blocks, zUm, faceKey) {
  return blocks.reduce((best, block) => (Math.abs(block[faceKey] - zUm) < Math.abs(best[faceKey] - zUm) ? block : best))
}

/**
 * Lays out the drawing of a cross-section.
 *
 * Across, positions are to scale along the line. Up, the substrates are stacked top first with fixed heights and a
 * fixed space for each gap between chips.
 *
 * @param {object} xs the cut from POST /sim/cross-section: `length_um`, `substrates` (or `substrate`) and `layers`.
 * @returns {{L: number, x: (s: number) => number, blocks: object[], bars: object[], height: number}} the line length
 *   (µm), the map from a position along the line (µm) to SVG x, the substrate blocks, the metal bars and the drawing's
 *   height.
 */
export function crossSectionLayout(xs) {
  const L = xs.length_um || 1
  const substrates = xs.substrates?.length ? xs.substrates : [singleSubstrate(xs, L)]
  const topFirst = substrates.slice().sort((a, b) => b.z1_um - a.z1_um)
  const x = (s) => M.left + (s / L) * (W - M.left - M.right)

  let y = M.top + AIR_H
  const blocks = topFirst.map((substrate, i) => {
    const top = y
    y += SUB_H
    const gap = i < topFirst.length - 1 ? substrate.z0_um - topFirst[i + 1].z1_um : null
    const block = { ...substrate, top, bottom: top + SUB_H, gap }
    if (gap !== null) y += GAP_H
    return block
  })
  const height = y + AIR_H + M.bottom

  // Each metal layer is drawn on the face it sits on: on top of an upright chip, under a flipped one.
  const bars = []
  for (const row of xs.layers ?? []) {
    const face = row.down ? nearestBlock(blocks, row.z0_um, 'z0_um') : nearestBlock(blocks, row.z0_um, 'z1_um')
    const y0 = row.down ? face.bottom : face.top - METAL_H
    for (const conductor of row.conductors ?? []) {
      for (const [start, end] of conductor.intervals) {
        bars.push({
          key: `${row.name}-${conductor.net}-${start}`,
          x0: x(start),
          x1: x(end),
          y0,
          net: conductor.net,
          ground: conductor.ground,
          layer: row.name,
        })
      }
    }
  }
  return { L, x, blocks, bars, height }
}

/**
 * What a Q2D build draws along the cross-section line (backend cross_section.build).
 *
 * It shows the substrate (one per chip for a stack, with the gap between them) and the metal the line crosses, ground
 * and signal conductors. The cut is asked for again a moment after the model settings change.
 *
 * @param {object} props
 * @param {object} props.settings the simulation settings; the cut depends on `settings.model`.
 * @param {boolean} props.complete true once the settings are complete enough to cut.
 * @returns {JSX.Element|null} nothing until the settings are complete.
 */
export default function CrossSectionPreview({ settings, complete }) {
  const [state, setState] = useState({ loading: false, error: null, xs: null })
  const key = complete ? JSON.stringify(settings.model) : null
  useEffect(() => {
    if (!key) return undefined
    let live = true
    setState((s) => ({ ...s, loading: true, error: null }))
    const timer = setTimeout(() => {
      api.sim
        .crossSection(settings)
        .then((xs) => {
          if (live) setState({ loading: false, error: null, xs })
        })
        .catch((e) => {
          if (live) setState({ loading: false, error: stripStatusLoose(String(e?.message ?? e)), xs: null })
        })
    }, CUT_DELAY_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // The key is settings.model, which is all the cut depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  if (!complete) return null
  const { loading, error, xs } = state
  if (error) return <p className="lp-error" role="alert">{error}</p>
  if (!xs) {
    return (
      <p className="sim-hint">
        <Loader2 className="spin" size={13} aria-hidden="true" /> Cutting the design{loading ? '…' : ''}
      </p>
    )
  }
  const { L, x, blocks, bars, height } = crossSectionLayout(xs)
  const signals = xs.nets?.signals ?? []
  const summary = `The cross-section: ${blocks.length} substrate${blocks.length > 1 ? 's' : ''}, ${signals.length} signal conductor${signals.length === 1 ? '' : 's'}`
  return (
    <figure className="xsection-preview" aria-label="Cross-section preview" data-stacked={xs.stacked ? 'true' : 'false'}>
      <svg viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={summary}>
        {blocks.map((b) => (
          <g key={b.chip} data-substrate={b.chip}>
            {b.intervals.map(([s0, s1]) => (
              <rect key={s0} x={x(s0)} y={b.top} width={Math.max(1, x(s1) - x(s0))} height={b.bottom - b.top} className={`xs-substrate xs-${b.material ?? 'substrate'}`} />
            ))}
            <text x={6} y={b.top + 14} className="xs-label">{b.label}</text>
            <text x={6} y={b.top + 27} className="xs-label xs-muted">
              {b.material ?? ''} {um(b.thickness_um)}{b.flipped ? ', face down' : ''}
            </text>
            {b.gap !== null && (
              <text x={6} y={b.bottom + GAP_H / 2 + 4} className="xs-label xs-muted">
                gap {um(b.gap)}
              </text>
            )}
          </g>
        ))}
        {bars.map((m) => (
          <rect key={m.key} x={m.x0} y={m.y0} width={Math.max(1, m.x1 - m.x0)} height={METAL_H} className={m.ground ? 'xs-ground' : 'xs-signal'} data-net={m.net}>
            <title>{`${m.net} (${m.layer})`}</title>
          </rect>
        ))}
        <line x1={x(0)} x2={x(L)} y1={height - M.bottom + 6} y2={height - M.bottom + 6} className="xs-axis" />
        <text x={x(0)} y={height - 6} className="xs-label" textAnchor="start">A</text>
        <text x={x(L)} y={height - 6} className="xs-label" textAnchor="end">B · {um(L)}</text>
      </svg>
      <figcaption className="sim-hint">
        {xs.stacked ? 'Every chip of the stack is cut along the line. ' : ''}
        Signal conductors: {signals.join(', ') || 'none'}{xs.nets?.ground ? '; ground' : ''}. Along the line to scale; heights not (the sizes are written).
      </figcaption>
    </figure>
  )
}
