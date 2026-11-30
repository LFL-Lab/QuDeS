// The GDS 4 Fab source of the modules (gdsSource.js): the layout GDS 4 Fab has open, the roles remembered per file and
// the viewer design of a cell's bodies.
import { beforeEach, describe, expect, it } from 'vitest'
import { bodiesDesign, loadGdsSettings, readOpenGdsFab, saveGdsSettings } from './gdsSource.js'

const RING = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]

describe('gdsSource', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
  })

  it('reads the layout and cell GDS 4 Fab has open', () => {
    expect(readOpenGdsFab()).toBeNull()
    sessionStorage.setItem('qudes.gdsfab.open', JSON.stringify({ id: 'a1', cell: 'TOP' }))
    expect(readOpenGdsFab()).toEqual({ id: 'a1', cell: 'TOP' })
    sessionStorage.setItem('qudes.gdsfab.open', 'not json')
    expect(readOpenGdsFab()).toBeNull()
  })

  it('remembers roles and the strip width per file path', () => {
    expect(loadGdsSettings('D:/a.gds')).toEqual({ roles: {}, strip_um: '' })
    saveGdsSettings('D:/a.gds', { roles: { '1/1': 'cut' }, strip_um: '30' })
    saveGdsSettings('D:/b.gds', { roles: { '2/0': 'ignore' }, strip_um: '' })
    expect(loadGdsSettings('D:/a.gds')).toEqual({ roles: { '1/1': 'cut' }, strip_um: '30' })
    expect(loadGdsSettings('D:/b.gds').roles).toEqual({ '2/0': 'ignore' })
    // A layout that was never saved has no path and remembers nothing.
    saveGdsSettings(null, { roles: { '1/1': 'cut' }, strip_um: '' })
    expect(loadGdsSettings(null)).toEqual({ roles: {}, strip_um: '' })
  })

  it('makes the viewer design: the ground as the plane, every other body a component', () => {
    const design = bodiesDesign({
      bbox: [0, 0, 10, 10],
      bodies: [{ name: 'ground', ground: true, polygons: [[RING]] }, { name: 'body_1', ground: false, polygons: [[RING]] },
        { name: 'strip_1', ground: false, polygons: [[RING]] }],
    })
    expect(design.units).toBe('um')
    expect(design.ground).toHaveLength(1)
    expect(design.shapes.map((s) => s.component)).toEqual(['body_1', 'strip_1'])
    expect(design.components.map((c) => c.name)).toEqual(['body_1', 'strip_1'])
    expect(design.chips[0].bounds).toEqual([0, 0, 10, 10])
    expect(bodiesDesign(null)).toBeNull()
  })
})

describe('the viewer design of a cell', () => {
  it('is drawn by the design viewer: the ground plane, one component per body, picked by name', async () => {
    const { installResizeObserver, renderViewer } = await import('../test-utils/viewerHarness.jsx')
    installResizeObserver()
    const ring = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]
    const design = bodiesDesign({
      bbox: [0, 0, 1000, 600],
      bodies: [
        { name: 'ground', ground: true, polygons: [[ring(0, 0, 1000, 600), ring(300, 200, 700, 400)]] },
        { name: 'body_1', ground: false, polygons: [[ring(320, 220, 480, 380)]] },
        { name: 'body_2', ground: false, polygons: [[ring(520, 250, 680, 350)]] },
      ],
    })
    const v = renderViewer(design)
    expect(v.container.querySelector('.layer-ground path').getAttribute('d').match(/M/g)).toHaveLength(2)
    expect([...v.container.querySelectorAll('.layer-metal [data-comp]')].map((p) => p.getAttribute('data-comp'))).toEqual(['body_1', 'body_2'])
  })
})
