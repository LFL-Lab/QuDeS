import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LayoutCanvas from './LayoutCanvas.jsx'
import { setBumpRules } from '../utils/bumpRules.js'

// The Design canvas while bumps / hardstops / flux holes are put down one at a time (components/LayoutCanvas.jsx):
//   - a ghost of what a click would put down follows the pointer: its real shape and size (a bump its 64-vertex outline, a
//     hardstop its square), at the point the click would use (snapped to the grid when snapping is on), never in the way of
//     the click; where a click would be refused (checkPlace says why) it is drawn as refused with the reason beside it;
//   - it goes when the pointer leaves the canvas or the placing ends, and is not there while a grid area is dragged;
//   - the corner zones no bump may reach into are drawn (hatched, with a tooltip) only while bumps are being placed;
//   - a bump that breaks the bump rules is drawn as such, its tooltip saying why; one dragged where it may not go too.

const doc = { tool: 'gdsfactory', name: 'd', chip: { size_x: 6, size_y: 4 }, instances: [], connections: [] }
const design = { bounds: [-3, -2, 3, 2], chips: [{ name: 'main', bounds: [-3, -2, 3, 2] }], ground: [], shapes: [] }

function renderCanvas(props = {}) {
  const handlers = { onSelect: vi.fn(), onPinClick: vi.fn(), onMove: vi.fn(), onPlaceFixture: vi.fn(), onSelectFixture: vi.fn(), onFixtureMove: vi.fn() }
  const utils = render(<LayoutCanvas design={design} instances={{}} doc={doc} selected={null} pending={null} {...handlers} {...props} />)
  return { ...handlers, ...utils }
}
const svg = () => screen.getByRole('img', { name: 'Layout preview' })
// the client point of a point of the chip (mm): the canvas box is at 0, 0 in jsdom
function client(x, y) {
  const el = document.querySelector('.layout-canvas')
  const [cx, cy, scale] = el.dataset.cam.split(',').map(Number)
  const [w, h] = el.dataset.size.split(',').map(Number)
  return { clientX: w / 2 + (x - cx) * scale, clientY: h / 2 - (y - cy) * scale }
}
const ghost = () => screen.queryByTestId('place-ghost')
const center = (poly) => {
  const pts = poly.getAttribute('points').split(' ').map((p) => p.split(',').map(Number))
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length, pts]
}
const BUMP = { kind: 'bump', size: 0.02, shape: 'round' }

beforeEach(() => localStorage.setItem('qudes.layout.grid.v1', JSON.stringify({ show: false, snap: false, spacing: 0.01, unit: 'um' })))
afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('the ghost of what a click puts down', () => {
  it('follows the pointer with the real shape and size, and catches no clicks', () => {
    const { onPlaceFixture } = renderCanvas({ placing: 'bump', placeMode: 'single', ghost: BUMP, checkPlace: () => null })
    expect(ghost()).toBeNull() // not before the pointer is over the canvas
    fireEvent.mouseMove(svg(), client(1, 0.5))
    const g = ghost()
    expect(g).toHaveClass('lc-ghost', 'bump')
    expect(g).not.toHaveClass('refused')
    const [x, y, pts] = center(g.querySelector('polygon'))
    expect(pts).toHaveLength(64)
    expect(x).toBeCloseTo(1, 3)
    expect(y).toBeCloseTo(0.5, 3)
    expect(Math.hypot(pts[0][0] - x, pts[0][1] - y)).toBeCloseTo(0.01, 6) // 20 µm across
    fireEvent.mouseMove(svg(), client(-1, -0.5))
    expect(center(ghost().querySelector('polygon'))[0]).toBeCloseTo(-1, 3)
    fireEvent.mouseDown(svg(), { ...client(-1, -0.5), button: 0 })
    fireEvent.mouseUp(window)
    expect(onPlaceFixture).toHaveBeenCalledTimes(1)
  })

  it('is never in the way of the pointer (pointer-events: none)', async () => {
    const fs = await import('node:fs')
    const css = fs.readFileSync(`${import.meta.dirname}/LayoutCanvas.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rule = (sel) => [...css.matchAll(new RegExp(`(^|\\})\\s*\\${sel}\\s*\\{([^}]*)\\}`, 'g'))].map((m) => m[2]).join(';')
    expect(rule('.lc-ghost')).toMatch(/pointer-events:\s*none/)
    expect(rule('.lc-ghost-note')).toMatch(/pointer-events:\s*none/)
  })

  it('a hardstop is its square; a flux hole its own shape', () => {
    renderCanvas({ placing: 'hardstop', placeMode: 'single', ghost: { kind: 'hardstop', size: 0.1, shape: 'square' }, checkPlace: () => null })
    fireEvent.mouseMove(svg(), client(0.5, 0.5))
    const r = ghost().querySelector('rect')
    expect(Number(r.getAttribute('width'))).toBeCloseTo(0.1, 9)
    expect(Number(r.getAttribute('x')) + 0.05).toBeCloseTo(0.5, 3)
    cleanup()
    renderCanvas({ placing: 'hole', placeMode: 'single', ghost: { kind: 'hole', size: 0.01, shape: 'round' } })
    fireEvent.mouseMove(svg(), client(0.5, 0.5))
    expect(Number(ghost().querySelector('circle').getAttribute('r'))).toBeCloseTo(0.005, 9)
  })

  it('stands where the click would put it: on the grid when snapping is on', () => {
    localStorage.setItem('qudes.layout.grid.v1', JSON.stringify({ show: false, snap: true, spacing: 0.1, unit: 'mm' }))
    const { onPlaceFixture } = renderCanvas({ placing: 'bump', placeMode: 'single', ghost: BUMP, checkPlace: () => null })
    fireEvent.mouseMove(svg(), client(1.03, 0.47))
    const [x, y] = center(ghost().querySelector('polygon'))
    expect(x).toBeCloseTo(1, 9)
    expect(y).toBeCloseTo(0.5, 9)
    fireEvent.mouseDown(svg(), { ...client(1.03, 0.47), button: 0 })
    fireEvent.mouseUp(window)
    expect(onPlaceFixture.mock.calls[0][0]).toBeCloseTo(x, 9)
    expect(onPlaceFixture.mock.calls[0][1]).toBeCloseTo(y, 9)
  })

  it('where a click would be refused it is drawn as refused, with the reason', () => {
    const checkPlace = vi.fn((x) => (x < 0 ? 'No bumps in the 300 µm corner zones of a chip: it would reach into a corner of Level 1.' : null))
    renderCanvas({ placing: 'bump', placeMode: 'single', ghost: BUMP, checkPlace })
    fireEvent.mouseMove(svg(), client(-2.9, -1.9))
    expect(ghost()).toHaveClass('refused')
    expect(ghost()).toHaveAttribute('data-refused', 'true')
    expect(ghost().querySelector('title').textContent).toMatch(/corner zones/)
    expect(screen.getByTestId('place-ghost-note')).toHaveTextContent('No bumps in the 300 µm corner zones')
    fireEvent.mouseMove(svg(), client(1, 1))
    expect(ghost()).not.toHaveClass('refused')
    expect(screen.queryByTestId('place-ghost-note')).toBeNull()
    expect(checkPlace).toHaveBeenLastCalledWith(expect.closeTo(1, 3), expect.closeTo(1, 3))
  })

  it('goes when the pointer leaves the canvas or the placing ends, and is not there for a grid area', () => {
    const { rerender } = renderCanvas({ placing: 'bump', placeMode: 'single', ghost: BUMP, checkPlace: () => null })
    fireEvent.mouseMove(svg(), client(1, 1))
    expect(ghost()).not.toBeNull()
    fireEvent.mouseLeave(svg())
    expect(ghost()).toBeNull()
    fireEvent.mouseMove(svg(), client(1, 1))
    expect(ghost()).not.toBeNull()
    const base = { design, instances: {}, doc, selected: null, pending: null, onPlaceFixture: vi.fn() }
    rerender(<LayoutCanvas {...base} placing={null} ghost={null} />) // Escape / another tool
    expect(ghost()).toBeNull()
    rerender(<LayoutCanvas {...base} placing="bump" placeMode="single" ghost={BUMP} />)
    expect(ghost()).toBeNull() // not at the old place: only once the pointer moves again
    rerender(<LayoutCanvas {...base} placing="bump" placeMode="area" ghost={null} />)
    fireEvent.mouseMove(svg(), client(1, 1))
    expect(ghost()).toBeNull()
  })
})

describe('the bump rules on the canvas', () => {
  // a made-up foundry's rules (utils/foundry.js bumpRulesOf): 300 µm corner zones, a 30 µm gap
  beforeEach(() => setBumpRules({ min_gap: 0.03, corner_zone: 0.3 }))
  afterEach(() => setBumpRules({}))
  const zones = [{ chip: 'chip1', label: 'Level 1', rect: [-3, -2, -2.7, -1.7] }, { chip: 'chip1', label: 'Level 1', rect: [2.7, 1.7, 3, 2] }]

  it('the corner zones are drawn only while bumps are being placed, with a tooltip', () => {
    const { rerender } = renderCanvas({ placing: 'bump', placeMode: 'single', bumpZones: zones })
    const drawn = screen.getAllByTestId('bump-zone')
    expect(drawn).toHaveLength(2)
    expect(drawn[0].querySelector('title').textContent).toBe('No bumps: 300 µm corner zone of Level 1')
    expect(Number(drawn[0].querySelector('rect').getAttribute('width'))).toBeCloseTo(0.3, 9)
    const base = { design, instances: {}, doc, selected: null, pending: null, bumpZones: zones }
    rerender(<LayoutCanvas {...base} placing="hardstop" placeMode="single" />)
    expect(screen.queryAllByTestId('bump-zone')).toHaveLength(0)
    rerender(<LayoutCanvas {...base} placing={null} />)
    expect(screen.queryAllByTestId('bump-zone')).toHaveLength(0)
  })

  it('a bump is its 64-vertex outline; one that breaks the rules is drawn as such and says why', () => {
    const fixtures = [
      { id: 'B1', kind: 'bump', shape: 'round', size: 0.02, lx: 0, ly: 0 },
      { id: 'B2', kind: 'bump', shape: 'round', size: 0.04, lx: -2.9, ly: -1.9, problem: 'in a 300 µm corner zone of Level 1' },
    ]
    renderCanvas({ fixtures })
    const [b1, b2] = screen.getAllByTestId('fixture')
    expect(b1.querySelector('polygon').getAttribute('points').split(' ')).toHaveLength(64)
    expect(b1).not.toHaveClass('broken')
    expect(b2).toHaveClass('broken')
    expect(b2.querySelector('title').textContent).toBe('Bump B2 - breaks the bump rules: in a 300 µm corner zone of Level 1')
  })

  it('a bump dragged where it may not go is drawn as refused while it is dragged', () => {
    const fixtures = [{ id: 'B1', kind: 'bump', shape: 'round', size: 0.02, lx: 0, ly: 0 }]
    const checkPlace = vi.fn((x, y, id) => (id === 'B1' && x > 0.5 ? 'Bumps keep at least 30 µm apart, edge to edge: it would be 5 µm from B2.' : null))
    const { onFixtureMove } = renderCanvas({ fixtures, checkPlace })
    const b1 = screen.getByTestId('fixture')
    fireEvent.mouseDown(b1.querySelector('polygon'), { ...client(0, 0), button: 0 })
    fireEvent.mouseMove(window, client(1, 0))
    expect(screen.getByTestId('fixture')).toHaveClass('broken')
    expect(screen.getByTestId('fixture').querySelector('title').textContent).toMatch(/5 µm from B2/)
    fireEvent.mouseMove(window, client(0.3, 0))
    expect(screen.getByTestId('fixture')).not.toHaveClass('broken')
    fireEvent.mouseUp(window, client(0.3, 0))
    expect(onFixtureMove).toHaveBeenLastCalledWith('B1', expect.closeTo(0.3, 3), expect.closeTo(0, 3), true)
  })
})

describe('the underbumps', () => {
  const sq = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]
  // the UBM square of each bump, and one rectangle for a merged group
  const one = { owner: 'B1', members: ['B1'], middle: [2.98, 0.48, 3.02, 0.52] }
  const group = { owner: 'G1', members: ['B2', 'B3'], middle: [0.98, 1.98, 1.07, 2.02] }
  const fixtures = [
    { id: 'B1', kind: 'bump', shape: 'round', size: 0.02, lx: 3, ly: 0.5, pads: { middle: 0.04 } },
    { id: 'B2', kind: 'bump', shape: 'round', size: 0.02, lx: 1, ly: 2, pads: { middle: 0.04 } },
    { id: 'B3', kind: 'bump', shape: 'round', size: 0.02, lx: 1.05, ly: 2, pads: { middle: 0.04 } },
  ]

  it('are drawn under the bumps: a UBM square per bump, one rectangle for a merged group, which picks its bumps', () => {
    const onSelectMarkers = vi.fn()
    renderCanvas({ fixtures, underbumps: [one, group], onSelectMarkers })
    const middle = screen.getAllByTestId('underbump-middle')
    expect(middle.map((g) => g.dataset.underbump)).toEqual(['B1', 'G1'])
    expect(Number(middle[0].querySelector('.lc-underbump-middle').getAttribute('width'))).toBeCloseTo(0.04, 9)
    expect(middle[1]).toHaveClass('merged')
    expect(Number(middle[1].querySelector('.lc-underbump-middle').getAttribute('width'))).toBeCloseTo(0.09, 9)
    // the UBM squares, then the bumps on top
    const order = [...document.querySelectorAll('[data-testid^="underbump"], [data-testid="fixture"]')].map((e) => e.dataset.testid)
    expect(order).toEqual(['underbump-middle', 'underbump-middle', 'fixture', 'fixture', 'fixture'])
    fireEvent.mouseDown(middle[1].querySelector('rect'), { button: 0 })
    expect(onSelectMarkers).toHaveBeenCalledWith(['B2', 'B3'], false)
  })

  it('the ghost of a bump has its UBM square under it', () => {
    renderCanvas({ placing: 'bump', placeMode: 'single', ghost: { ...BUMP, pads: { middle: 0.04 } }, checkPlace: () => null })
    fireEvent.mouseMove(svg(), client(1, 0.5))
    const pads = ghost().querySelectorAll('.lc-ghost-pad')
    expect(pads).toHaveLength(1)
    const [middle] = pads
    expect(middle).toHaveClass('middle')
    expect(Number(middle.getAttribute('width'))).toBeCloseTo(0.04, 9)
    expect(Number(middle.getAttribute('x')) + 0.02).toBeCloseTo(1, 3)
  })

  describe('Smart measure moves a bump or a merged group', () => {
    const design = {
      bounds: [-3, -2, 3, 2],
      chips: [{ name: 'main', bounds: [-3, -2, 3, 2] }],
      ground: [],
      shapes: [
        { id: 0, component: 'A', element: '1/0', subtract: false, helper: false, polygons: [sq(0, 0, 1, 1)] },
        { id: 'B1:underbump', component: 'B1', element: 'underbump', fixture: 'B1', subtract: false, helper: false, polygons: [sq(...one.middle)] },
        { id: 'G1:underbump', component: 'G1', element: 'underbump', fixture: 'G1', subtract: false, helper: false, polygons: [sq(...group.middle)] },
      ],
    }
    const smartDoc = { ...doc, instances: [{ id: 'A', component: 'a', params: {}, x: 0, y: 0, rotation: 0, mirror: false }] }
    const instances = { A: { x: 0, y: 0, ports: [], placed_by: null } }
    const click = (x, y) => {
      fireEvent.mouseDown(svg(), { ...client(x, y), button: 0 })
      fireEvent.mouseUp(window, client(x, y))
    }
    const measure = (onMarkerMove, from, to) => {
      renderCanvas({ design, instances, doc: smartDoc, fixtures, underbumps: [one, group], onMarkerMove })
      fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
      click(...from)
      click(...to)
      fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
    }
    const set = (who, um) => {
      fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${who} · `) }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: um } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    }

    it('the box is kept whole inside the canvas, however tall its choices make it', () => {
      const tall = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function h() {
        return this.classList?.contains('lc-smart') ? 420 : 0
      })
      try {
        measure(vi.fn(() => null), [1, 0.5], [2.98, 0.5])
        const box = screen.getByRole('form', { name: 'Set measured length' })
        const [, height] = document.querySelector('.layout-canvas').dataset.size.split(',').map(Number)
        expect(parseFloat(box.style.top) + 420).toBeLessThanOrEqual(height - 4)
        expect(parseFloat(box.style.top)).toBeGreaterThanOrEqual(4)
        expect(box.style.overflowY).toBe('auto')
      } finally {
        tall.mockRestore()
      }
    })

    it('from a component to the edge of a bump\'s UBM square: the bump moves', () => {
      const onMarkerMove = vi.fn(() => null)
      measure(onMarkerMove, [1, 0.5], [2.98, 0.5])
      expect(screen.getByRole('radio', { name: 'B1 · bump' })).toBeEnabled()
      // the choice under the pointer is outlined on the canvas, with its name
      fireEvent.mouseEnter(screen.getByRole('radio', { name: 'B1 · bump' }).closest('label'))
      const [target] = screen.getAllByTestId('smart-target')
      expect(target).toHaveTextContent('B1')
      expect(parseFloat(target.style.width)).toBeGreaterThan(8)
      set('B1', '1000')
      expect(onMarkerMove).toHaveBeenCalledWith('B1', expect.closeTo(-0.98, 1), expect.closeTo(0, 1)) // the clicks snap to within a pixel
      expect(document.querySelectorAll('[data-ruler-label]').length).toBe(1) // kept as a dimension
      // set again: a double-click on the length set opens it, and the new length takes the old one's place
      fireEvent.doubleClick(document.querySelector('[data-ruler-label="d0"]'))
      expect(screen.getByRole('textbox', { name: 'Length' })).toBeInTheDocument() // (the fake move left the bump where it was)
      set('B1', '900')
      expect(onMarkerMove).toHaveBeenCalledTimes(2)
      expect(document.querySelectorAll('[data-ruler-label]').length).toBe(1)
    })

    it('to a merged rectangle: the whole group moves; refused by the rules, nothing is kept', () => {
      const onMarkerMove = vi.fn(() => 'No bumps in the 300 µm corner zones of a chip: it would reach into a corner of Level 1.')
      measure(onMarkerMove, [1.02, 1], [1.02, 1.98])
      set('G1', '500')
      expect(onMarkerMove).toHaveBeenCalledWith('G1', expect.closeTo(0, 1), expect.closeTo(-0.48, 1))
      expect(document.querySelectorAll('[data-ruler-label]').length).toBe(1) // the ruler stays a ruler: no dimension added
    })
  })

  describe('Smart and Cross measure set the underbump sizes', () => {
    const design = {
      bounds: [-3, -2, 3, 2],
      chips: [{ name: 'main', bounds: [-3, -2, 3, 2] }],
      ground: [],
      shapes: [
        { id: 'B1:underbump', component: 'B1', element: 'underbump', fixture: 'B1', subtract: false, helper: false, polygons: [sq(...one.middle)] },
        { id: 'G1:underbump', component: 'G1', element: 'underbump', fixture: 'G1', subtract: false, helper: false, polygons: [sq(...group.middle)] },
      ],
    }
    const click = (x, y) => {
      fireEvent.mouseDown(svg(), { ...client(x, y), button: 0 })
      fireEvent.mouseUp(window, client(x, y))
    }
    const measure = (onUnderbumpSize, from, to, tool = 'Smart measure', shapes = []) => {
      renderCanvas({ design: { ...design, shapes: [...design.shapes, ...shapes] }, fixtures, underbumps: [one, group], onUnderbumpSize, onMarkerMove: vi.fn(() => null) })
      fireEvent.click(screen.getByRole('button', { name: tool }))
      click(...from)
      click(...to)
    }
    const apply = (um) => {
      fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: um } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    }

    it('across a bump\'s UBM square: the UBM square of every bump, chosen at once; the ruler goes', () => {
      const onUnderbumpSize = vi.fn(() => null)
      measure(onUnderbumpSize, [2.98, 0.5], [3.02, 0.5])
      fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
      expect(screen.getByRole('radio', { name: /UBM square of every bump/ })).toBeChecked()
      expect(screen.queryByRole('radio', { name: /Outer underbump square/ })).toBeNull()
      for (const r of screen.getAllByRole('radio', { name: /^B1/ })) expect(r).toBeDisabled() // both ends on it: it cannot be moved
      apply('50')
      expect(onUnderbumpSize).toHaveBeenCalledWith({ kind: 'pads', key: 'middle', value: expect.closeTo(0.05, 9) })
      expect(document.querySelectorAll('[data-ruler-label]').length).toBe(0)
    })

    it('across a merged rectangle: the group\'s margin that way; refused by the rules, the ruler stays', () => {
      const onUnderbumpSize = vi.fn(() => 'No bumps in the 300 µm corner zones of a chip: it would reach into a corner of Level 1.')
      measure(onUnderbumpSize, [0.98, 2.0], [1.07, 2.0])
      fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
      const radio = screen.getByRole('radio', { name: /G1: merged UBM rectangle, width/ })
      expect(radio).toBeChecked()
      apply('110')
      expect(onUnderbumpSize).toHaveBeenCalledWith({ kind: 'margin', group: 'G1', key: 'margin_x', value: expect.closeTo(0.01, 6) })
      expect(document.querySelectorAll('[data-ruler-label]').length).toBe(1)
    })

    it('a merged rectangle never smaller than its squares; Cross measure sets the y part', () => {
      const onUnderbumpSize = vi.fn(() => null)
      measure(onUnderbumpSize, [0.98, 1.98], [1.07, 2.02], 'Cross measure')
      fireEvent.doubleClick(document.querySelector('[data-ruler-label="0x"]'))
      fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '70' } })
      expect(screen.getByRole('radio', { name: /G1: merged UBM rectangle, width/ })).toBeDisabled()
      expect(screen.getByText(/smaller than the squares of its bumps \(at least 90 µm\)/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      fireEvent.doubleClick(document.querySelector('[data-ruler-label="0y"]'))
      apply('60')
      expect(onUnderbumpSize).toHaveBeenCalledWith({ kind: 'margin', group: 'G1', key: 'margin_y', value: expect.closeTo(0.01, 6) })
    })

    it('the bump circle is fixed: offered, refused, with why', () => {
      const circle = Array.from({ length: 64 }, (_, k) => [3 + 0.01 * Math.cos((2 * Math.PI * k) / 64), 0.5 + 0.01 * Math.sin((2 * Math.PI * k) / 64)])
      const bumpShape = { id: 'B1:bump', component: 'B1', element: 'bump', fixture: 'B1', subtract: false, helper: false, polygons: [[circle]] }
      measure(vi.fn(), [2.99, 0.5], [3.01, 0.5], 'Smart measure', [bumpShape])
      fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
      expect(screen.getByRole('radio', { name: /B1: the bump itself/ })).toBeDisabled()
      expect(screen.getByText(/a bump is a fixed 20 µm circle/)).toBeInTheDocument()
    })
  })
})

describe('the corners of rounded corners while measuring', () => {
  it('near the pointer, the corner a rounded corner rounds off is drawn: a ring, and the edges dashed on to it', () => {
    const arc = Array.from({ length: 9 }, (_, k) => [0.9 + 0.1 * Math.cos(-Math.PI / 2 + (k * Math.PI) / 16), 0.1 + 0.1 * Math.sin(-Math.PI / 2 + (k * Math.PI) / 16)])
    const rounded = { ...design, shapes: [{ id: 0, component: 'Q1', element: 'a', subtract: false, helper: false, polygons: [[[[0, 0], ...arc, [1, 0.4], [0, 0.4], [0, 0]]]] }] }
    renderCanvas({ design: rounded })
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }))
    expect(document.querySelector('[data-virtual-corner]')).toBeNull()
    fireEvent.mouseMove(svg(), client(0.95, 0.05))
    const hint = document.querySelector('[data-virtual-corner]')
    expect(hint).not.toBeNull()
    expect(hint.querySelectorAll('line')).toHaveLength(2)
    expect(hint.getAttribute('data-virtual-corner').split(',').map(Number)).toEqual([expect.closeTo(1, 9), expect.closeTo(0, 9)])
  })
})

describe('switching the chip shown', () => {
  it('keeps a zoomed-in view on the same place of the stack, instead of framing the whole chip again', () => {
    const props = { design, instances: {}, doc, selected: null, pending: null, onSelect: vi.fn(), onPinClick: vi.fn(), onMove: vi.fn() }
    const { rerender, container } = render(<LayoutCanvas {...props} frame={{ dx: 0, dy: 0, s: 1 }} />)
    const cam = () => container.querySelector('.layout-canvas').dataset.cam.split(',').map(Number)
    fireEvent.wheel(container.querySelector('.layout-canvas'), { deltaY: -400, clientX: 100, clientY: 100 })
    const [cx, cy, scale] = cam()
    // the face-down chip, 4 x 4 mm, 0.5 mm along x over the stack, seen from the top: its view runs the same way as the stack
    rerender(<LayoutCanvas {...props} doc={{ ...doc, chip: { size_x: 4, size_y: 4 } }} mirrored frame={{ dx: 0.5, dy: 0, s: 1 }} />)
    const [cx2, cy2, scale2] = cam()
    expect(scale2).toBe(scale) // not zoomed out
    expect(cx2 + 0.5).toBeCloseTo(cx, 9) // the same place over the stack
    expect(cy2).toBeCloseTo(cy, 9)
  })
})
