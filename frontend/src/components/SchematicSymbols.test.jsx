import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import SchematicSymbol from './SchematicSymbols.jsx'
import { QUBIT_BLOCKS, terminalLayout } from '../utils/schematicSymbols.js'

// SchematicSymbol: the drawing of one Schematic-tab component (components/SchematicSymbols.jsx).
//
// Each component type has a drawing in its own frame - terminals where utils/schematicSymbols.js puts them (two-terminal
// parts at x = -40 / +40, one-terminal parts at the origin, N-port blocks down both sides). Drawings are strokes in the
// current color, so the canvas recolors a selected or failing part from outside. Text inside a symbol (pin numbers,
// codes such as "ATT", the port number) stays upright and unmirrored however the part is turned: it sits in a group
// with the inverse transform, scale(mirror ? -1 : 1, 1) rotate(-rotation).
// Some drawings follow the parameters: the port shows its number ('#' when blank), the n-th order junction "n=<order>",
// the isolator's arrow its source port, Touchstone blocks "S<n>p" with n ports, the splitter "1:<n>".
// An unknown type draws nothing.

function draw(comp) {
  const { container } = render(
    <svg>
      <g data-testid="sym">
        <SchematicSymbol comp={{ rotation: 0, mirror: false, params: {}, ...comp }} />
      </g>
    </svg>,
  )
  return container.querySelector('[data-testid="sym"]')
}
const texts = (g) => [...g.querySelectorAll('text')].map((t) => t.textContent)
const lines = (g) => [...g.querySelectorAll('line')].map((l) => ['x1', 'y1', 'x2', 'y2'].map((a) => Number(l.getAttribute(a))))

const TWO_TERMINAL = ['resistor', 'capacitor', 'inductor', 'capacitor_q', 'inductor_q', 'series_z', 'shunt_y', 'jj', 'jj2', 'jjn', 'jjs', 'coupling', 'squid', 'thru', 'attenuator', 'isolator', 'impedance_mismatch', 'lossless_mismatch', 'tline', 'cpw', 'mline', 'coax', 'rect_wg', 'circ_wg', 'freespace', 'distributed', 'defined_line']
const ONE_TERMINAL = ['port', 'ground', 'node', 'open', 'short', 'match', 'load', 'delay_open', 'delay_short', 'delay_load', ...QUBIT_BLOCKS]
const MULTI = ['touchstone', 'tee', 'splitter', 'hybrid', 'quad_hybrid', 'hybrid180', 'coupler', 'dual_coupler', 'mutual', 'ml', 'circuit']

describe('SchematicSymbol: every type has a drawing', () => {
  it.each([...TWO_TERMINAL, ...ONE_TERMINAL, ...MULTI])('%s draws something', (type) => {
    expect(draw({ type }).children.length).toBeGreaterThan(0)
  })

  it('an unknown type draws nothing', () => {
    expect(draw({ type: 'warp_drive' }).children).toHaveLength(0)
  })

  it.each(TWO_TERMINAL.filter((t) => t !== 'resistor'))('%s reaches both terminals (x = -40 and x = +40) with its leads', (type) => {
    const xs = lines(draw({ type })).flatMap(([x1, , x2]) => [x1, x2])
    expect(xs).toContain(-40)
    expect(xs).toContain(40)
  })

  it('the resistor is one zig-zag from terminal to terminal', () => {
    const poly = draw({ type: 'resistor' }).querySelector('polyline')
    const pts = poly.getAttribute('points').split(' ')
    expect(pts[0]).toBe('-40,0')
    expect(pts.at(-1)).toBe('40,0')
  })

  it('bodies are filled with the surface color so wires do not show through, and the strokes are left to the canvas', () => {
    const rect = draw({ type: 'attenuator' }).querySelector('rect')
    expect(rect).toHaveAttribute('fill', 'var(--color-surface)')
    expect(rect).not.toHaveAttribute('stroke')
  })
})

describe('SchematicSymbol: labels', () => {
  it.each([
    ['attenuator', 'ATT'],
    ['coupling', 'g'],
    ['circuit', 'CIR'],
    ['capacitor_q', 'C·Q'],
    ['inductor_q', 'L·Q'],
    ['series_z', 'Z'],
    ['shunt_y', 'Y'],
    ['lossless_mismatch', 'Γ'],
    ['distributed', 'RLGC'],
    ['defined_line', 'A·ε'],
    ['jj2', '2'],
    ['jjs', 'saw'],
    ['mutual', 'K'],
    ['ml', 'K'],
    ['load', 'Γ'],
    ['delay_open', 'τ'],
    ['delay_short', 'τ'],
  ])('%s is marked "%s"', (type, code) => {
    expect(texts(draw({ type }))).toContain(code)
  })

  it('delay into a load shows the delay and the load', () => {
    expect(texts(draw({ type: 'delay_load' }))).toEqual(['τ', 'Γ'])
  })

  it.each([
    ['transmon', 'TM'],
    ['tunable_transmon', 'TT'],
    ['fluxonium', 'FX'],
    ['flux_qubit', 'FQ'],
    ['zeropi', '0π'],
    ['full_zeropi', 'F0π'],
    ['cos2phi', 'C2φ'],
    ['generic_qubit', 'GQ'],
    ['oscillator', 'OSC'],
    ['kerr_oscillator', 'KO'],
  ])('the scqubits block %s is a box marked %s', (type, abbr) => {
    expect(texts(draw({ type }))).toEqual([abbr])
  })

  it('qubit blocks carry a junction cross, oscillator blocks a wave', () => {
    const qubit = draw({ type: 'transmon' })
    expect(qubit.querySelector('path')).toBeNull()
    expect(qubit.querySelectorAll('line').length).toBe(3) // lead + the two strokes of the cross
    const osc = draw({ type: 'oscillator' })
    expect(osc.querySelector('path')).not.toBeNull()
  })

  it('the n-th order junction shows its order, 3 when it is blank', () => {
    expect(texts(draw({ type: 'jjn', params: { order: '5' } }))).toEqual(['n=5'])
    expect(texts(draw({ type: 'jjn', params: { order: '  ' } }))).toEqual(['n=3'])
    expect(texts(draw({ type: 'jjn', params: {} }))).toEqual(['n=3'])
  })

  it('a port shows its number, "#" until it has one', () => {
    expect(texts(draw({ type: 'port', params: { num: ' 2 ' } }))).toEqual(['2'])
    expect(texts(draw({ type: 'port', params: { num: '' } }))).toEqual(['#'])
    expect(draw({ type: 'port' }).querySelector('text')).toHaveClass('sch-port-num')
  })
})

describe('SchematicSymbol: drawings that follow the parameters', () => {
  it('the isolator arrow points away from its source port', () => {
    const fwd = draw({ type: 'isolator', params: { source: '1' } }).querySelector('polyline').getAttribute('points')
    const back = draw({ type: 'isolator', params: { source: '2' } }).querySelector('polyline').getAttribute('points')
    expect(fwd).toBe('6,-5 12,0 6,5') // head on the right: 1 -> 2
    expect(back).toBe('-6,-5 -12,0 -6,5') // head on the left: 2 -> 1
    expect(draw({ type: 'isolator' }).querySelector('polyline').getAttribute('points')).toBe(fwd) // default source 1
  })

  it('a Touchstone block is "S<n>p" with its port numbers down the sides', () => {
    const g = draw({ type: 'touchstone', params: { nports: '4' } })
    expect(texts(g)).toEqual(['1', '2', '3', '4', 'S4p'])
    const leads = lines(g)
    for (const t of terminalLayout('touchstone', { nports: '4' })) expect(leads).toContainEqual([t.x, t.y, t.x < 0 ? -22 : 22, t.y])
  })

  it('a Touchstone block without a port count is a 2-port', () => {
    expect(texts(draw({ type: 'touchstone' }))).toEqual(['1', '2', 'S2p'])
  })

  it('the block grows with the port count', () => {
    const h = (n) => Number(draw({ type: 'touchstone', params: { nports: String(n) } }).querySelector('rect').getAttribute('height'))
    expect(h(8)).toBeGreaterThan(h(2))
  })

  it('a splitter is "Split" "1:<n>"; a tee is a 3-port', () => {
    expect(texts(draw({ type: 'splitter', params: { n: '5' } }))).toEqual(['1', '2', '3', '4', '5', 'Split', '1:5'])
    expect(texts(draw({ type: 'tee' }))).toEqual(['1', '2', '3', 'Tee'])
  })

  it.each([
    ['hybrid', '3 dB'],
    ['quad_hybrid', '90°'],
    ['hybrid180', '180°'],
    ['coupler', 'CPL'],
    ['dual_coupler', '2×CPL'],
  ])('the four-port %s shows its ports and "%s"', (type, label) => {
    const t = texts(draw({ type }))
    expect(t.at(-1)).toBe(label)
    expect(t.slice(0, 4).sort()).toEqual(['1', '2', '3', '4'])
  })

  it('the dual coupler has ports 1 / 3 on the left, the others 1 / 4', () => {
    const left = (type) =>
      [...draw({ type }).querySelectorAll('text[text-anchor="start"]')].map((t) => t.textContent)
    expect(left('dual_coupler')).toEqual(['1', '3'])
    expect(left('hybrid')).toEqual(['1', '4'])
  })
})

describe('SchematicSymbol: text stays upright', () => {
  const tagTransform = (comp) => draw({ type: 'attenuator', ...comp }).querySelector('text').parentElement.getAttribute('transform')

  it('undoes the rotation and the mirror of the part', () => {
    expect(tagTransform({})).toBe('translate(0 4) scale(1 1) rotate(0)')
    expect(tagTransform({ rotation: 90 })).toBe('translate(0 4) scale(1 1) rotate(-90)')
    expect(tagTransform({ rotation: 270, mirror: true })).toBe('translate(0 4) scale(-1 1) rotate(-270)')
  })

  it('a part without a rotation counts as unturned', () => {
    expect(tagTransform({ rotation: undefined })).toBe('translate(0 4) scale(1 1) rotate(0)')
  })
})
