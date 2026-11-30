// DesignViewer: "virtual" shapes - hit-only shapes that stand for things which
// are not Qiskit Metal geometry (backend services/virtual_shapes.py).
//
//  - An OPEN END's cutout: {virtual: 'open_end', subtract: true, component: 'open end'}
//  - A junction WIRE's metal: {virtual: 'jj_wire', subtract: false, component: 'jj'}
// The Design page appends them (ids >= 1_000_000) to the shapes it gives the
// viewer, so that the Gap / Metal tools can pick them and Fine mesh can rule them.
//
// Rules the viewer follows:
//  - they are drawn in their own `.layer-vshapes` group, never in layer-metal /
//    layer-cutouts (so they are not snap targets and the Display toggles do not hide them);
//  - the group is invisible; it only catches the pointer (class `active`) in Metal / Gap mode;
//  - Gap mode picks the open-end gap (not the wire), Metal mode the wire (not the gap);
//  - Object mode and the other tools never pick them (the layer is not `active`: the CSS gives it
//    pointer-events none; jsdom has no CSS hit-testing, so the class is what is asserted);
//  - a selected virtual shape is highlighted by the normal selection overlay.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VIRTUAL_OPEN_END, VIRTUAL_WIRE, makeDesign } from '../test-utils/designFixtures.js'
import { installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

const base = makeDesign().shapes
const design = () => makeDesign({ shapes: [...base, VIRTUAL_OPEN_END, VIRTUAL_WIRE] })
const GAP_AT = [0.7, 0.115] // inside the open end's gap
const WIRE_AT = [0.3, 0.85] // on the junction wire
const vshape = (c, id) => c.querySelector(`.layer-vshapes [data-shape="${id}"]`)

describe('where virtual shapes are drawn', () => {
  it('in .layer-vshapes only: not in the metal or cutout layers', () => {
    const v = renderViewer(design())
    expect(vshape(v.container, 1000000)).not.toBeNull()
    expect(vshape(v.container, 1000001)).not.toBeNull()
    expect(v.container.querySelector('.layer-metal [data-shape="1000001"]')).toBeNull()
    expect(v.container.querySelector('.layer-cutouts [data-shape="1000000"]')).toBeNull()
    expect(v.container.querySelector('.layer-cutouts [data-shape="1000001"]')).toBeNull()
  })

  it('the layer only catches the pointer in Metal / Gap mode (class active)', () => {
    const v = renderViewer(design(), { mode: 'component' })
    const layers = () => [...v.container.querySelectorAll('.layer-vshapes')]
    expect(layers().length).toBeGreaterThan(0)
    for (const mode of ['component', 'measure', 'portobj', 'junction']) {
      v.rerender({ mode })
      expect(layers().every((l) => !l.classList.contains('active'))).toBe(true)
    }
    for (const mode of ['metal', 'gap']) {
      v.rerender({ mode })
      expect(layers().every((l) => l.classList.contains('active'))).toBe(true)
    }
  })

  it('they are not snap targets: the measure tool ignores their corners', () => {
    const v = renderViewer(design(), { mode: 'measure' })
    v.pointer.move(0.6003, 0.1003) // 0.3 um from the open end's corner
    expect(v.container.querySelector('.viewer-coords').textContent).toMatch(/^x 600\.30 µm {3}y 100\.30 µm/)
    expect(v.container.querySelector('.measure-cursor.snapped-corner')).toBeNull()
  })
})

describe('picking them', () => {
  it('Gap mode: a click on the open end gap reports its id', () => {
    const v = renderViewer(design(), { mode: 'gap' })
    v.pointer.click(...GAP_AT, {}, vshape(v.container, 1000000))
    expect(v.onShapeClick).toHaveBeenCalledWith(1000000, false)
  })

  it('Metal mode: a click on a junction wire selects it (Ctrl adds)', () => {
    const v = renderViewer(design(), { mode: 'metal' })
    v.pointer.click(...WIRE_AT, {}, vshape(v.container, 1000001))
    expect(v.onShapeClick).toHaveBeenCalledWith(1000001, false)
    v.pointer.click(...WIRE_AT, { ctrlKey: true }, vshape(v.container, 1000001))
    expect(v.onShapeClick).toHaveBeenLastCalledWith(1000001, true)
  })

  it('Metal mode does not pick the open end gap, Gap mode does not pick the wire (kind must match)', () => {
    const v = renderViewer(design(), { mode: 'metal' })
    v.pointer.click(...GAP_AT, {}, vshape(v.container, 1000000))
    expect(v.onShapeClick).toHaveBeenLastCalledWith(null, false)
    v.rerender({ mode: 'gap' })
    v.pointer.click(...WIRE_AT, {}, vshape(v.container, 1000001))
    expect(v.onShapeClick).toHaveBeenLastCalledWith(null, false)
  })

  it('a hovered virtual gap is outlined like any hovered gap', () => {
    const v = renderViewer(design(), { mode: 'gap' })
    v.pointer.move(...GAP_AT, {}, vshape(v.container, 1000000))
    expect(v.container.querySelector('.overlay-hovered [data-shape="1000000"]')).not.toBeNull()
  })
})

describe('selection overlay', () => {
  it('a selected open end gap is highlighted in the overlay', () => {
    const v = renderViewer(design(), { mode: 'gap', selectedShapes: [1000000] })
    expect(v.container.querySelector('.overlay-selected [data-shape="1000000"]')).not.toBeNull()
  })

  it('a selected junction wire is highlighted in the overlay', () => {
    const v = renderViewer(design(), { mode: 'metal', selectedShapes: [1000001] })
    expect(v.container.querySelector('.overlay-selected [data-shape="1000001"]')).not.toBeNull()
  })
})
