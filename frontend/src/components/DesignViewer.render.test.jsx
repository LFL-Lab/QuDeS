// DesignViewer: what the SVG draws for a design payload, and the display
// toggles (the page's "Display" checkboxes = `visibility`).
//
// Layer order (bottom to top): ground plane, cutouts (always present as
// invisible hit targets so gaps can be clicked), metal, Qiskit Metal
// junctions, helpers, chip outline, then overlays / tool graphics.
// World y is up; the SVG uses -y, so a point (x, y) appears as "x -y".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDesign } from '../test-utils/designFixtures.js'
import { installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'
import { DEFAULT_VISIBILITY } from '../state/designState.js'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

const ids = (c, sel) => [...c.querySelectorAll(`${sel} [data-shape]`)].map((p) => Number(p.getAttribute('data-shape')))

describe('DesignViewer rendering', () => {
  it('draws nothing until the container has a size (no ResizeObserver report = no svg)', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    expect(() => renderViewer(makeDesign())).toThrow(/not rendered/)
  })

  it('sorts shapes into layers by category', () => {
    const v = renderViewer(makeDesign())
    expect(ids(v.container, '.layer-metal')).toEqual([0, 2, 6])
    expect(ids(v.container, '.layer-cutouts')).toEqual([1, 3])
    expect(ids(v.container, '.layer-junctions')).toEqual([4])
    expect(v.container.querySelector('.layer-helpers')).toBeNull() // helpers off by default
  })

  it('paths carry their component and shape id (what a click hits); y is flipped', () => {
    const v = renderViewer(makeDesign())
    const pad = v.container.querySelector('.layer-metal [data-shape="0"]')
    expect(pad.getAttribute('data-comp')).toBe('Q1')
    expect(pad.getAttribute('d')).toBe('M0.2 -0.4L0.4 -0.4L0.4 -0.6L0.2 -0.6L0.2 -0.4Z')
  })

  it('a zero-width path is drawn as a line (class "line")', () => {
    const v = renderViewer(makeDesign())
    const line = v.container.querySelector('[data-shape="6"]')
    expect(line).toHaveClass('line')
    expect(line.getAttribute('d')).toBe('M0.6 -0.2L0.8 -0.2')
  })

  it('draws the ground plane (with its holes) and the chip outline', () => {
    const v = renderViewer(makeDesign())
    const d = v.container.querySelector('.layer-ground path').getAttribute('d')
    expect(d.match(/M/g)).toHaveLength(3) // outer + 2 holes
    const chip = v.container.querySelector('.layer-chips rect')
    expect(['x', 'y', 'width', 'height'].map((a) => chip.getAttribute(a))).toEqual(['0', '-1', '1', '1'])
  })

  it('cutouts are invisible hit targets unless "Cutout outlines" is on', () => {
    const v = renderViewer(makeDesign())
    expect(v.container.querySelector('.layer-cutouts')).toHaveClass('hit-only')
    v.rerender({ visibility: { ...DEFAULT_VISIBILITY, cutouts: true } })
    expect(v.container.querySelector('.layer-cutouts')).not.toHaveClass('hit-only')
  })

  it.each([
    ['ground', '.layer-ground'],
    ['metal', '.layer-metal'],
    ['junctions', '.layer-junctions'],
    ['chips', '.layer-chips'],
  ])('turning off "%s" hides %s', (key, sel) => {
    const v = renderViewer(makeDesign())
    expect(v.container.querySelector(sel)).not.toBeNull()
    v.rerender({ visibility: { ...DEFAULT_VISIBILITY, [key]: false } })
    expect(v.container.querySelector(sel)).toBeNull()
  })

  it('helpers show when turned on', () => {
    const v = renderViewer(makeDesign(), { visibility: { ...DEFAULT_VISIBILITY, helpers: true } })
    expect(ids(v.container, '.layer-helpers')).toEqual([5])
  })

  it('hidden layers hide their shapes and ground plane', () => {
    const d = makeDesign({ layers: [1, 2] })
    d.shapes = d.shapes.map((s) => (s.id === 2 ? { ...s, layer: 2 } : s))
    const v = renderViewer(d, { visibility: { ...DEFAULT_VISIBILITY, hiddenLayers: [1] } })
    expect(ids(v.container, '.layer-metal')).toEqual([2])
    expect(v.container.querySelector('.layer-ground path')).toBeNull()
  })

  it('a shape merged into ground ("ground": true) is drawn only as part of the ground plane', () => {
    const d = makeDesign()
    d.shapes = d.shapes.map((s) => (s.id === 2 ? { ...s, ground: true } : s))
    const v = renderViewer(d)
    expect(ids(v.container, '.layer-metal')).toEqual([0, 6])
  })

  it('nothing tool-related is drawn by default (no rulers, cuts, ports, open ends, junctions)', () => {
    const v = renderViewer(makeDesign())
    for (const sel of ['.layer-rulers', '.layer-cuts', '.layer-ports', '.layer-open-ends', '.layer-jj', '.layer-mesh-cuts',
      '.region-outer', '.region-inner', '.open-edge-hover', '.measure-cursor']) {
      expect(v.container.querySelector(sel)).toBeNull()
    }
  })

  it('the container carries the mode as a class (CSS cursors per tool)', () => {
    const v = renderViewer(makeDesign(), { mode: 'port' })
    expect(v.container.querySelector('.design-viewer')).toHaveClass('mode-port')
  })

  it('units other than mm are shown as plain numbers', () => {
    const d = makeDesign({ units: 'um', bounds: [0, 0, 1000, 1000], chips: [{ name: 'main', bounds: [0, 0, 1000, 1000] }] })
    const v = renderViewer(d, { mode: 'measure' })
    v.pointer.move(700, 800)
    expect(v.container.querySelector('.viewer-coords')).toHaveTextContent(/^x 700\.0000 y 800\.0000/) // (toHaveTextContent collapses whitespace)
  })
})

// A chip stack loaded whole (Simulate): each chip in its Design-tab color - blue the bottom chip, pink the one above - its
// ground tinted with it, and a hidden chip's metal (X-ray) see-through in its color.
describe('a chip stack, colored as the Design tab', () => {
  const sq = (x0, y0, s) => [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]
  const stackDesign = () => makeDesign({
    layers: [1, 1001],
    shapes: [
      { id: 0, component: 'Q1', layer: 1, kind: 'poly', subtract: false, helper: false, polygons: [sq(0.1, 0.1, 0.2)], lines: [] },
      { id: 1, component: 'T1', layer: 1001, kind: 'poly', subtract: false, helper: false, polygons: [sq(0.5, 0.5, 0.2)], lines: [] },
    ],
    ground: [{ chip: 'chip1', layer: 1, polygons: [sq(0, 0, 1)] }, { chip: 'chip2', layer: 1001, polygons: [sq(0.2, 0.2, 0.6)] }],
    stack: { whole: true, chips: [{ id: 'chip1', index: 0, layers: { 1: 1 } }, { id: 'chip2', index: 1, layers: { 1: 1001 } }] },
  })
  const chipOf = (el) => el.style.getPropertyValue('--chip')

  it('metal and ground in their chip colors', () => {
    const v = renderViewer(stackDesign())
    expect(v.container.querySelector('.layer-metal')).toHaveClass('chips')
    expect(chipOf(v.container.querySelector('.layer-metal [data-shape="0"]'))).toBe('#3f8fe0')
    expect(chipOf(v.container.querySelector('.layer-metal [data-shape="1"]'))).toBe('#e0508a')
    const grounds = [...v.container.querySelectorAll('.layer-ground path')]
    expect(grounds.map((g) => [g.getAttribute('data-ground-layer'), chipOf(g)])).toEqual([['1', '#3f8fe0'], ['1001', '#e0508a']])
    expect(grounds.every((g) => g.classList.contains('tinted'))).toBe(true)
  })

  it('a hidden chip is the X-ray, in its own color', () => {
    const v = renderViewer(stackDesign(), { visibility: { ...DEFAULT_VISIBILITY, hiddenLayers: [1001] }, xrayLayers: [1001] })
    expect(v.container.querySelector('.layer-metal [data-shape="1"]')).toBeNull()
    expect(chipOf(v.container.querySelector('.layer-xray [data-shape="1"]'))).toBe('#e0508a')
  })

  it('its bumps (round: the 64-vertex outline) and hardstops are drawn where they are, and hide with Bumps & hardstops', () => {
    const fixtures = [
      { id: 'B1', kind: 'bump', shape: 'round', x: 0.4, y: 0.3, size: 0.015, chip: 'chip1' },
      { id: 'H1', kind: 'hardstop', shape: 'square', x: 0.1, y: 0.9, size: 0.1, chip: 'chip1' },
    ]
    const d = stackDesign()
    const v = renderViewer({ ...d, stack: { ...d.stack, fixtures } })
    const bump = v.container.querySelector('.layer-fixtures polygon[data-fixture="B1"]')
    expect(bump).toHaveClass('bump')
    const pts = bump.getAttribute('points').split(' ').map((p) => p.split(',').map(Number))
    expect(pts).toHaveLength(64)
    expect(pts[0][0]).toBeCloseTo(0.4075, 6) // y is flipped, as the paths
    expect(pts[0][1]).toBeCloseTo(-0.3, 6)
    const stop = v.container.querySelector('.layer-fixtures rect[data-fixture="H1"]')
    expect(['x', 'y', 'width'].map((a) => Math.round(Number(stop.getAttribute(a)) * 1e9) / 1e9)).toEqual([0.05, -0.95, 0.1])
    v.rerender({ visibility: { ...DEFAULT_VISIBILITY, bumps: false } })
    expect(v.container.querySelector('.layer-fixtures')).toBeNull()
  })

  it('the underbumps: a UBM square under each bump, one rectangle for a merged group, hidden with Underbumps', () => {
    const fixtures = [
      { id: 'B1', kind: 'bump', shape: 'round', x: 0.4, y: 0.3, size: 0.015, chip: 'chip1' },
      { id: 'B2', kind: 'bump', shape: 'round', x: 0.6, y: 0.3, size: 0.015, chip: 'chip1' },
      { id: 'B3', kind: 'bump', shape: 'round', x: 0.635, y: 0.3, size: 0.015, chip: 'chip1' },
    ]
    const d = stackDesign()
    const v = renderViewer({ ...d, stack: { ...d.stack, fixtures, bump_pads: { middle: 0.03 }, bump_groups: [{ id: 'G1', members: ['B2', 'B3'] }] } })
    const r9 = (el, a) => Math.round(Number(el.getAttribute(a)) * 1e9) / 1e9
    const rects = [...v.container.querySelectorAll('.layer-underbumps rect')]
    expect(rects.map((r) => r.getAttribute('data-underbump'))).toEqual(['G1', 'B1'])
    expect(['x', 'y', 'width', 'height'].map((a) => r9(rects[1], a))).toEqual([0.385, -0.315, 0.03, 0.03])
    expect(rects[0]).toHaveClass('merged')
    expect(r9(rects[0], 'width')).toBe(0.065) // 35 um apart, 30 um squares
    // under the bumps
    const order = [...v.container.querySelectorAll('.layer-underbumps, .layer-fixtures')].map((g) => g.getAttribute('class'))
    expect(order).toEqual(['layer-underbumps', 'layer-fixtures'])
    v.rerender({ visibility: { ...DEFAULT_VISIBILITY, underbumps: false } })
    expect(v.container.querySelector('.layer-underbumps')).toBeNull()
    expect(v.container.querySelector('.layer-fixtures')).not.toBeNull() // the bumps stay
  })

  it('a design of one chip is drawn as one chip', () => {
    const v = renderViewer(makeDesign())
    expect(v.container.querySelector('.layer-metal')).not.toHaveClass('chips')
    expect(chipOf(v.container.querySelector('.layer-metal [data-shape="0"]'))).toBe('')
  })
})
