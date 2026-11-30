// The 3D model window's drawing (SimModelScene in components/SimModel3D.jsx) and the window states the basic test
// (SimModel3D.test.jsx) leaves out.
//
// What it is for: before a simulation is built, the Simulate page can show the model the build will make
// (backend/services/sim_scene.py, POST /sim/scene): the substrate, the vacuum box, every metal layer at its height and the ports.
//
// How the drawing works (all lengths um, z up):
// - substrate and vacuum box ([x0, y0, z0, x1, y1, z1]) are see-through boxes (substrate 35 %, box 4 %) with outlines;
//   no box in the scene -> none drawn.
// - each metal layer's polygons ([outer, ...holes]) become gold shapes at z0: extruded to z1 when the layer is `solid`
//   and has a thickness, flat sheets otherwise; a layer with no usable polygon is left out. Each mesh is named after its layer.
// - a port with 4 corners is a quad (two triangles, 55 % opaque) and its outline: wave ports red, lumped ports green;
//   a port without 4 corners (one that could not be placed) is not drawn.
// - `show` {substrate, box, metal, ports} switches the parts, `zScale` stretches heights; both re-applied after a rebuild.
// - the camera looks from the iso corner whenever a new scene arrives and from a named side (VIEWS) on a new view.n, at
//   2.6 x the framing radius; near / far follow the radius.
//
// jsdom has no WebGL: WebGLRenderer is replaced by a recorder; the scene graph, camera and TrackballControls are real.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { api } from '../api/client.js'
import { VIEWS, framing } from '../utils/stackGeometry.js'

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
const SCENE = {
  units: 'um',
  substrate: [-500, -400, -430, 500, 400, 0],
  box: [-500, -400, -930, 500, 400, 1000],
  layers: [
    { layer: 1, name: 'metal_L1', z0: 0, z1: 0.2, solid: true, polygons: [[ring(-100, -10, 100, 10)], [ring(-200, -200, 200, 200), ring(-150, -150, 150, 150)]] },
    { layer: 2, name: 'metal_L2', z0: 5, z1: 5, solid: true, polygons: [[ring(0, 0, 10, 10)]] }, // no thickness: a sheet
    { layer: 7, name: 'metal_L7', z0: 9, z1: 9.5, solid: false, polygons: [[ring(0, 0, 10, 10)]] }, // a sheet by choice
    { layer: 4, name: 'empty', z0: 0, z1: 1, solid: true, polygons: [[[[0, 0], [1, 1]]]] }, // nothing usable: left out
  ],
  ports: [
    { name: 'W1', kind: 'wave', corners: [[-500, -75, -100], [-500, 75, -100], [-500, 75, 100], [-500, -75, 100]], error: null },
    { name: 'L1', kind: 'lumped', corners: [[50, -5, 0.2], [70, -5, 0.2], [70, 5, 0.2], [50, 5, 0.2]], error: null },
    { name: 'W2', kind: 'wave', corners: [], error: 'Needs the vacuum box.' },
  ],
  bounds: [[-500, -400, -930], [500, 400, 1000]],
}
const ALL = { substrate: true, box: true, metal: true, ports: true }

const renderer = () => gl.renderers.at(-1)
const controls = () => gl.controls.at(-1)
const last = () => renderer().renders.at(-1)
const camera = () => last().camera
const world = () => last().scene.children[0]
const parts = () => world().children[0] // [substrate, metal, ports, box?]
const [substrateOf, metalOf, portsOf] = [0, 1, 2].map((i) => () => parts().children[i])
const boxOf = () => parts().children[3]
const near = (v, [x, y, z], digits = 4) => {
  expect(v.x).toBeCloseTo(x, digits)
  expect(v.y).toBeCloseTo(y, digits)
  expect(v.z).toBeCloseTo(z, digits)
}

function draw(props = {}) {
  const all = { scene: SCENE, show: ALL, ...props }
  const utils = render(<SimModelScene {...all} />)
  return { ...utils, rerender: (more) => utils.rerender(<SimModelScene {...all} {...more} />) }
}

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

describe('SimModelScene: the parts of the model', () => {
  it('the substrate and the vacuum box are see-through boxes with outlines', () => {
    draw()
    const [slab, outline] = substrateOf().children
    expect(slab.geometry.parameters).toMatchObject({ width: 1000, height: 800, depth: 430 })
    near(slab.position, [0, 0, -215])
    expect(slab.material.opacity).toBe(0.35)
    expect(slab.material.color.getHexString()).toBe('7c8aa5')
    expect(outline.isLineSegments).toBe(true)
    near(outline.position, [0, 0, -215])
    const box = boxOf().children[0]
    expect(box.geometry.parameters).toMatchObject({ width: 1000, height: 800, depth: 1930 })
    expect(box.material.opacity).toBe(0.04)
    expect(box.material.color.getHexString()).toBe('38bdf8')
  })

  it('without a vacuum box only the substrate, metal and ports are drawn', () => {
    draw({ scene: { ...SCENE, box: null } })
    expect(parts().children).toHaveLength(3)
  })

  it('a solid layer with a thickness is extruded from z0 to z1; holes are kept', () => {
    draw()
    const m = metalOf().children[0]
    expect(m.name).toBe('metal_L1')
    expect(m.geometry.type).toBe('ExtrudeGeometry')
    expect(m.geometry.parameters.options).toMatchObject({ depth: 0.2, bevelEnabled: false })
    expect(m.geometry.parameters.shapes).toHaveLength(2)
    expect(m.geometry.parameters.shapes[1].holes).toHaveLength(1)
    expect(m.position.z).toBe(0)
    expect(m.material.color.getHexString()).toBe('e3b43c')
  })

  it('a layer without thickness, or not solid, is a flat sheet at z0; one with no usable polygon is left out', () => {
    draw()
    const byName = Object.fromEntries(metalOf().children.map((m) => [m.name, m]))
    expect(Object.keys(byName)).toEqual(['metal_L1', 'metal_L2', 'metal_L7'])
    expect(byName.metal_L2.geometry.type).toBe('ShapeGeometry')
    expect(byName.metal_L2.position.z).toBe(5)
    expect(byName.metal_L7.geometry.type).toBe('ShapeGeometry')
    expect(byName.metal_L7.position.z).toBe(9)
  })

  it('wave ports are red quads, lumped ports green; a port that could not be placed is not drawn', () => {
    draw()
    const ports = portsOf().children
    expect(ports.map((p) => p.name)).toEqual(['W1', 'L1'])
    const [quad, outline] = ports[0].children
    expect(quad.geometry.getAttribute('position').count).toBe(6) // two triangles
    expect(quad.material.color.getHexString()).toBe('ef4444')
    expect(quad.material.opacity).toBe(0.55)
    expect(quad.material.side).toBe(THREE.DoubleSide)
    expect(outline.type).toBe('LineLoop')
    expect(outline.geometry.getAttribute('position').count).toBe(4)
    expect(ports[1].children[0].material.color.getHexString()).toBe('22c55e')
  })

  it('a layer or port list that is missing polygons does not break the drawing', () => {
    draw({ scene: { ...SCENE, layers: [{ name: 'x', z0: 0, z1: 1, solid: true }], ports: [{ name: 'P', kind: 'lumped' }] } })
    expect(metalOf().children).toHaveLength(0)
    expect(portsOf().children).toHaveLength(0)
  })

  it('a new scene replaces (and frees) the old drawing; no scene leaves it empty', () => {
    const { rerender } = draw()
    const old = parts()
    const freed = vi.fn()
    substrateOf().children[0].geometry.addEventListener('dispose', freed)
    rerender({ scene: { ...SCENE } })
    expect(parts()).not.toBe(old)
    expect(freed).toHaveBeenCalled()
    rerender({ scene: null })
    expect(world().children).toHaveLength(0)
  })
})

describe('SimModelScene: what is shown', () => {
  it('each part can be switched off', () => {
    const { rerender } = draw()
    rerender({ show: { substrate: false, box: false, metal: true, ports: false } })
    expect(substrateOf().visible).toBe(false)
    expect(boxOf().visible).toBe(false)
    expect(metalOf().visible).toBe(true)
    expect(portsOf().visible).toBe(false)
  })

  it('stretches the heights, and keeps the choices for a new scene', () => {
    const { rerender } = draw({ zScale: 1 })
    rerender({ zScale: 7, show: { ...ALL, metal: false } })
    near(world().scale, [1, 1, 7])
    rerender({ zScale: 7, show: { ...ALL, metal: false }, scene: { ...SCENE } })
    expect(metalOf().visible).toBe(false)
  })
})

describe('SimModelScene: the camera', () => {
  const expected = (name, zScale = 1) => {
    const { center, radius } = framing(SCENE.bounds, zScale)
    const d = new THREE.Vector3(...VIEWS[name].dir).normalize()
    return { center, radius, position: [center[0] + d.x * radius * 2.6, center[1] + d.y * radius * 2.6, center[2] + d.z * radius * 2.6] }
  }

  it('looks at a new model from the iso corner', () => {
    draw()
    const { center, radius, position } = expected('iso')
    near(controls().target, center)
    near(camera().position, position)
    expect(camera().near).toBeCloseTo(radius / 500)
    expect(camera().far).toBeCloseTo(radius * 100)
  })

  it.each(['top', 'bottom', 'left'])('the %s view looks from that side', (name) => {
    const { rerender } = draw()
    rerender({ view: { name, n: 1 } })
    near(camera().position, expected(name).position)
    near(camera().up, VIEWS[name].up)
  })

  it('an unknown view is iso; the views frame the stretched height', () => {
    const { rerender } = draw({ zScale: 3 })
    rerender({ zScale: 3, view: { name: '??', n: 5 } })
    near(camera().position, expected('iso', 3).position)
  })
})

describe('SimModelScene: life cycle', () => {
  it('without WebGL it says so and does nothing else', () => {
    gl.fail = true
    const { rerender } = draw()
    expect(screen.getByTestId('sim3d-scene')).toHaveAttribute('data-webgl', 'unavailable')
    expect(() => rerender({ zScale: 2, view: { name: 'top', n: 1 }, scene: null })).not.toThrow()
  })

  it('follows the host size, updates the controls every frame and frees everything when closed', () => {
    const { unmount } = draw()
    const host = screen.getByTestId('sim3d-scene')
    expect(host.querySelector('canvas')).toBe(renderer().domElement)
    expect(renderer().size).toEqual([800, 500])
    Object.defineProperty(host, 'clientWidth', { value: 1000, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 250, configurable: true })
    act(() => gl.observers[0].cb())
    expect(camera().aspect).toBe(4)
    const update = vi.spyOn(controls(), 'update')
    act(() => gl.frames.shift()())
    expect(update).toHaveBeenCalledTimes(1)
    const r = renderer()
    const c = controls()
    const freed = vi.fn()
    metalOf().children[0].geometry.addEventListener('dispose', freed)
    unmount()
    expect(gl.cancelled).toHaveLength(1)
    expect(gl.observers[0].disconnected).toBe(true)
    expect(c.disposed).toBe(true)
    expect(r.disposed).toBe(true)
    expect(r.domElement.isConnected).toBe(false)
    expect(freed).toHaveBeenCalled()
  })
})

describe('SimModel3D window: states the basic test leaves out', () => {
  it('says it is making the model until the backend answers', async () => {
    let answer
    vi.spyOn(api.sim, 'scene').mockReturnValue(new Promise((r) => { answer = r }))
    render(<SimModel3D settings={{}} onClose={() => {}} />)
    expect(screen.getByText(/Making the model/)).toBeInTheDocument()
    await act(async () => answer(SCENE))
    expect(screen.queryByText(/Making the model/)).toBeNull()
  })

  it('a model without a vacuum box: the box switch is disabled and the legend says so; singular layer, no ports', async () => {
    vi.spyOn(api.sim, 'scene').mockResolvedValue({ ...SCENE, box: null, layers: [SCENE.layers[0]], ports: [] })
    render(<SimModel3D settings={{}} onClose={() => {}} />)
    await screen.findByTestId('sim3d-scene')
    expect(screen.getByRole('checkbox', { name: /Vacuum box/ })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: /Substrate/ })).toBeEnabled()
    const legend = screen.getByText(/Substrate 430 µm/)
    expect(legend).toHaveTextContent(', no vacuum box')
    expect(legend).toHaveTextContent('1 metal layer ·')
    expect(legend).toHaveTextContent('wave ports (red): none')
    expect(legend).toHaveTextContent('lumped ports (green): none')
  })

  it('the switches and the height slider reach the drawing; a view button moves the camera', async () => {
    vi.spyOn(api.sim, 'scene').mockResolvedValue(SCENE)
    render(<SimModel3D settings={{}} onClose={() => {}} />)
    await screen.findByTestId('sim3d-scene')
    fireEvent.click(screen.getByRole('checkbox', { name: /Metal/ }))
    expect(metalOf().visible).toBe(false)
    fireEvent.click(screen.getByRole('checkbox', { name: /Ports/ }))
    expect(portsOf().visible).toBe(false)
    fireEvent.change(screen.getByLabelText('Height stretch'), { target: { value: '4' } })
    near(world().scale, [1, 1, 4])
    fireEvent.click(screen.getByRole('button', { name: /Top/ }))
    near(camera().up, [0, 1, 0])
  })

  it('a click inside the window does not close it', async () => {
    vi.spyOn(api.sim, 'scene').mockResolvedValue(SCENE)
    const onClose = vi.fn()
    render(<SimModel3D settings={{}} onClose={onClose} />)
    await screen.findByTestId('sim3d-scene')
    fireEvent.click(screen.getByText('3D model'))
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('new settings ask again; an answer for old settings that comes late is dropped', async () => {
    let first
    const spy = vi.spyOn(api.sim, 'scene')
      .mockReturnValueOnce(new Promise((r) => { first = r }))
      .mockResolvedValueOnce({ ...SCENE, box: null })
    const { rerender } = render(<SimModel3D settings={{ a: 1 }} onClose={() => {}} />)
    rerender(<SimModel3D settings={{ a: 2 }} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText(/no vacuum box/)).toBeInTheDocument())
    await act(async () => first(SCENE))
    expect(spy).toHaveBeenCalledTimes(2)
    expect(screen.getByText(/no vacuum box/)).toBeInTheDocument()
  })

  it('an error without a status code is shown as it is', async () => {
    vi.spyOn(api.sim, 'scene').mockRejectedValue('backend down')
    render(<SimModel3D settings={{}} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('backend down'))
    expect(screen.queryByTestId('sim3d-scene')).toBeNull()
  })
})
