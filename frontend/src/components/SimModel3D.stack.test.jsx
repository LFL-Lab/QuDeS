// The 3D model window of a chip stack (backend/services/sim_scene.py for a stack): a see-through substrate per chip at its height,
// a dielectric gap fill when there is one, the bumps as posts (a Bumps switch appears only when there are bumps), and a
// legend that names each chip and how it faces. A single chip's model is drawn as a single chip (see SimModel3D.scene.test.jsx).
//
// jsdom has no WebGL: WebGLRenderer is replaced by a recorder; the scene graph is real.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'

const gl = vi.hoisted(() => ({ renderers: [], controls: [], observers: [], frames: [], cancelled: [], fail: false }))

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal()
  class WebGLRenderer {
    constructor() {
      if (gl.fail) throw new Error('WebGL is not available')
      this.domElement = document.createElement('canvas')
      this.domElement.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 500, width: 800, height: 500, x: 0, y: 0 })
      this.renders = []
      this.disposed = false
      gl.renderers.push(this)
    }
    setPixelRatio() {}
    setSize(w, h) { this.size = [w, h] }
    render(scene, camera) {
      scene.updateMatrixWorld()
      this.renders.push({ scene, camera })
    }
    dispose() { this.disposed = true }
    forceContextLoss() { this.contextLost = true }
  }
  return { ...actual, WebGLRenderer }
})

vi.mock('three/examples/jsm/controls/TrackballControls.js', async (importOriginal) => {
  const actual = await importOriginal()
  class TrackballControls extends actual.TrackballControls {
    constructor(...args) {
      super(...args)
      gl.controls.push(this)
    }
    dispose() {
      this.disposed = true
      super.dispose()
    }
  }
  return { TrackballControls }
})

const { default: SimModel3D, SimModelScene } = await import('./SimModel3D.jsx')

class FakeResizeObserver {
  constructor(cb) {
    this.cb = cb
    gl.observers.push(this)
  }
  observe() {}
  disconnect() { this.disconnected = true }
}

const ring = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
const STACK = {
  units: 'um',
  substrate: [-1000, -1000, -500, 1000, 1000, 0],
  substrates: [
    { chip: 'chip1', label: 'Level 1', material: 'silicon', flipped: false, box: [-1000, -1000, -500, 1000, 1000, 0] },
    { chip: 'chip2', label: 'Level 2', material: 'sapphire', flipped: true, box: [-600, -800, 10, 1000, 800, 510] },
  ],
  gap_fills: [[-600, -800, 0, 1000, 800, 10]],
  bumps: [
    { id: 'B1', shape: 'round', center: [600, 500], size: 30, z0: 0.2, z1: 9.8 },
    { id: 'B2', shape: 'square', center: [-400, -500], size: 30, z0: 0.2, z1: 9.8 },
  ],
  box: [-1000, -1000, -800, 1000, 1000, 910],
  layers: [
    { layer: 1, name: 'L1_metal_L1', z0: 0, z1: 0.2, solid: true, polygons: [[ring(100, -100, 300, 100)]] },
    { layer: 1001, name: 'L2_metal_L1', z0: 9.8, z1: 10, solid: true, polygons: [[ring(-100, -100, 100, 100)]] },
  ],
  ports: [],
  bounds: [[-1000, -1000, -800], [1000, 1000, 910]],
}
const ALL = { substrate: true, box: true, metal: true, ports: true, bumps: true }
const last = () => gl.renderers.at(-1).renders.at(-1)
const parts = () => last().scene.children[0].children[0] // [substrates, metal, ports, box, bumps]

beforeEach(() => {
  gl.renderers.length = 0
  gl.controls.length = 0
  gl.observers.length = 0
  gl.frames.length = 0
  gl.cancelled.length = 0
  gl.fail = false
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('requestAnimationFrame', (cb) => gl.frames.push(cb))
  vi.stubGlobal('cancelAnimationFrame', (id) => gl.cancelled.push(id))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('3D model of a chip stack', () => {
  it('draws a substrate per chip at its height and the gap fill with them', () => {
    render(<SimModelScene scene={STACK} show={ALL} />)
    const [subs] = parts().children
    expect(subs.children.map((c) => c.name)).toEqual(['chip1', 'chip2', ''])
    const top = subs.children[1].children[0]
    expect(top.position.z).toBeCloseTo(260)
    expect(top.geometry.parameters).toMatchObject({ width: 1600, height: 1600, depth: 500 })
    const fill = subs.children[2].children[0]
    expect(fill.material.color.getHexString()).toBe('84cc16')
  })

  it('a stack scene without a single substrate box still draws', () => {
    const { substrate: _single, ...noSingle } = STACK
    render(<SimModelScene scene={noSingle} show={ALL} />)
    const [subs] = parts().children
    expect(subs.children.map((c) => c.name)).toEqual(['chip1', 'chip2', ''])
  })

  it('draws the bumps as posts between the chips: a cylinder along z, a square post', () => {
    render(<SimModelScene scene={STACK} show={ALL} />)
    const bumps = parts().children[4]
    const [round, square] = bumps.children
    expect([round.name, square.name]).toEqual(['B1', 'B2'])
    expect(round.geometry.type).toBe('CylinderGeometry')
    expect(round.geometry.parameters).toMatchObject({ radiusTop: 15 })
    expect(round.geometry.parameters.height).toBeCloseTo(9.6, 6)
    expect(round.position.z).toBeCloseTo(5)
    expect(square.geometry.type).toBe('BoxGeometry')
  })

  it('switches the bumps off with the others', () => {
    const { rerender } = render(<SimModelScene scene={STACK} show={ALL} />)
    rerender(<SimModelScene scene={STACK} show={{ ...ALL, bumps: false }} />)
    expect(parts().children[4].visible).toBe(false)
  })

  it('the window has a Bumps switch and a legend naming each chip', async () => {
    vi.spyOn(api.sim, 'scene').mockResolvedValue(STACK)
    render(<SimModel3D settings={{}} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByLabelText(/Bumps/)).toBeChecked())
    expect(screen.getByLabelText(/Substrates/)).toBeChecked()
    expect(screen.getByText(/Chips: Level 1 500 µm, Level 2 500 µm face down · 2 bumps \(purple\) · gap fill \(green\)/)).toBeInTheDocument()
  })

  it('a single chip has no Bumps switch', async () => {
    const { substrates: _s, bumps: _b, gap_fills: _g, ...single } = STACK
    vi.spyOn(api.sim, 'scene').mockResolvedValue(single)
    render(<SimModel3D settings={{}} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByLabelText(/Substrate/)).toBeChecked())
    expect(screen.queryByLabelText(/Bumps/)).toBeNull()
  })
})
