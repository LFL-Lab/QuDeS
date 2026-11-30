// The Mesh page's 3D view (components/MeshScene.jsx): three.js drawing of the mesh groups the page hands it.
//
// What it is for: the Mesh page (pages/MeshViewer.jsx) loads the surface / line mesh of each group (a conductor, a gap,
// a volume's skin) and passes them here as `layers`. This component only draws; the page decides what is shown.
//
// How it works:
// - one WebGLRenderer, PerspectiveCamera (z up) and OrbitControls live as long as the component; without WebGL the host
//   <div> is marked data-webgl="unavailable" and nothing else happens. The renderer's canvas fills the host; a
//   ResizeObserver keeps the drawing buffer and camera aspect at the host's size (800 x 500 when it has none).
// - every layer becomes a THREE.Group: a surface (dim 2) gets a solid Mesh (its triangles) plus LineSegments of every
//   triangle's three edges; a line layer (dim 1) only gets LineSegments of its index pairs. A layer object is built once
//   and only rebuilt when the page hands a new object for the same name; a layer that disappears is removed and freed.
// - display: 'solid' = faces only, 'mesh' = element edges only (in the group's color), 'both' = faces with dark edges.
//   Groups not in `visible` are hidden. `zScale` stretches the world group in z.
// - section {axis, pos, flip, cut}: a clipping plane keeps the side coordinate >= pos (<= pos when flipped) on every
//   solid and edge material; `cut` adds, for each visible volume, its cut triangles (faces) and cut lines (mesh) in the plane.
// - camera: a new `fitKey` frames `bounds` (from the iso corner, or straight from above for a flat 2D mesh, which also
//   switches rotation off); a new `view.n` moves to a named view (VIEWS in mesh/meshData.js). Every controls change
//   resets near / far from the camera distance so a close look is not clipped.
// - mouse: double-click on an object makes the point under the mouse the orbit point; with `picking`, a click (press and
//   release within 4 px, left button) on a visible object calls onPick(its group name).
//
// jsdom has no WebGL: WebGLRenderer is replaced by a recorder that keeps what it was asked to draw (and updates the
// world matrices as a real render does); everything else - scene graph, camera, raycasting, OrbitControls - is real three.js.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { VIEWS } from '../mesh/meshData.js'

const gl = vi.hoisted(() => ({ renderers: [], controls: [], observers: [], fail: false }))

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal()
  class WebGLRenderer {
    constructor(options) {
      if (gl.fail) throw new Error('WebGL is not available')
      this.options = options
      this.domElement = document.createElement('canvas')
      this.domElement.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 500, width: 800, height: 500, x: 0, y: 0 })
      this.domElement.setPointerCapture = () => {}
      this.domElement.releasePointerCapture = () => {}
      this.domElement.hasPointerCapture = () => false
      this.renders = []
      this.disposed = false
      gl.renderers.push(this)
    }
    setPixelRatio(r) { this.pixelRatio = r }
    setSize(w, h, style) { this.size = [w, h, style] }
    render(scene, camera) {
      scene.updateMatrixWorld()
      camera.updateMatrixWorld()
      this.renders.push({ scene, camera })
    }
    dispose() { this.disposed = true }
    forceContextLoss() { this.contextLost = true }
  }
  return { ...actual, WebGLRenderer }
})

vi.mock('three/examples/jsm/controls/OrbitControls.js', async (importOriginal) => {
  const actual = await importOriginal()
  class OrbitControls extends actual.OrbitControls {
    constructor(...args) {
      super(...args)
      gl.controls.push(this)
    }
    dispose() {
      this.disposed = true
      super.dispose()
    }
  }
  return { OrbitControls }
})

const { default: MeshScene } = await import('./MeshScene.jsx')

class FakeResizeObserver {
  constructor(cb) {
    this.cb = cb
    this.targets = []
    this.disconnected = false
    gl.observers.push(this)
  }
  observe(el) { this.targets.push(el) }
  disconnect() { this.disconnected = true }
}

// A 20 x 20 um square in the plane z = `z`, two triangles.
function square(name, x0, x1, { z = 0, dim = 2, color = '#ff0000', opacity = 1 } = {}) {
  return {
    name, dim, color, opacity,
    positions: new Float32Array([x0, -10, z, x1, -10, z, x1, 10, z, x0, 10, z]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  }
}
function polyline(name, color = '#00ff00') {
  return { name, dim: 1, color, opacity: 1, positions: new Float32Array([0, 0, 0, 5, 0, 0, 5, 5, 0]), indices: new Uint32Array([0, 1, 1, 2]) }
}
const A = square('conductor_A', -10, 10, { color: '#e4572e' })
const B = square('conductor_B', 20, 40, { color: '#17bebb' })
const BOUNDS = [[-10, -10, 0], [40, 10, 0]]

const renderer = () => gl.renderers.at(-1)
const controls = () => gl.controls.at(-1)
const last = () => renderer().renders.at(-1)
const world = () => last().scene.children[0]
const camera = () => last().camera
// the group drawn for a layer (groups are added to the world in layer order; the section's cut group is added last)
const groupOf = (layer) => world().children.find((g) => g.children.some((o) => o.geometry?.getAttribute('position')?.array === layer.positions))
const solidOf = (layer) => groupOf(layer).children.find((o) => o.isMesh) ?? null
const edgesOf = (layer) => groupOf(layer).children.find((o) => o.isLineSegments)

function draw(props = {}) {
  const all = { layers: [A, B], visible: new Set(['conductor_A', 'conductor_B']), bounds: BOUNDS, fitKey: 1, ...props }
  const utils = render(<MeshScene {...all} />)
  return { ...utils, rerender: (more) => utils.rerender(<MeshScene {...all} {...more} />) }
}

// the client (mouse) position of a world point on the 800 x 500 canvas
function toClient(p) {
  const v = new THREE.Vector3(...p).project(camera())
  return { clientX: ((v.x + 1) / 2) * 800, clientY: ((1 - v.y) / 2) * 500 }
}
const near = (v, [x, y, z], digits = 4) => {
  expect(v.x).toBeCloseTo(x, digits)
  expect(v.y).toBeCloseTo(y, digits)
  expect(v.z).toBeCloseTo(z, digits)
}

beforeEach(() => {
  gl.renderers.length = 0
  gl.controls.length = 0
  gl.observers.length = 0
  gl.fail = false
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('MeshScene: without WebGL', () => {
  it('marks itself unavailable and ignores every later prop change', () => {
    gl.fail = true
    const { rerender } = draw()
    const host = screen.getByTestId('mesh-scene')
    expect(host).toHaveAttribute('data-webgl', 'unavailable')
    expect(host.querySelector('canvas')).toBeNull()
    expect(gl.observers).toHaveLength(0)
    expect(() => rerender({ display: 'mesh', zScale: 5, fitKey: 2, view: { name: 'top', n: 1 }, section: { axis: 'x', pos: 0 } })).not.toThrow()
  })
})

describe('MeshScene: the renderer, camera and controls', () => {
  it('puts a canvas in the host, clipping on, pixel ratio capped at 2, z up', () => {
    vi.stubGlobal('devicePixelRatio', 3)
    draw()
    const host = screen.getByTestId('mesh-scene')
    expect(host).toHaveClass('mesh-scene')
    expect(host.querySelector('canvas')).toBe(renderer().domElement)
    expect(renderer().options).toEqual({ antialias: true, alpha: true, preserveDrawingBuffer: true })
    expect(renderer().localClippingEnabled).toBe(true)
    expect(renderer().pixelRatio).toBe(2)
    expect(camera().isPerspectiveCamera).toBe(true)
    expect(camera().fov).toBe(40)
    near(camera().up, [0, 0, 1])
  })

  it('mouse: left drag rotates, middle and right drag pan, the wheel zooms towards the cursor, no damping', () => {
    draw()
    const c = controls()
    expect(c.mouseButtons).toEqual({ LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN })
    expect(c.zoomToCursor).toBe(true)
    expect(c.screenSpacePanning).toBe(true)
    expect(c.enableDamping).toBe(false)
    expect(c.rotateSpeed).toBe(0.8)
  })

  it('sizes the drawing to the host (800 x 500 while it has no size) and follows it when it resizes', () => {
    draw()
    expect(renderer().size).toEqual([800, 500, false])
    expect(camera().aspect).toBeCloseTo(1.6)
    expect(renderer().domElement.style.width).toBe('100%')
    const host = screen.getByTestId('mesh-scene')
    expect(gl.observers[0].targets).toEqual([host])
    Object.defineProperty(host, 'clientWidth', { value: 1200, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 400, configurable: true })
    const before = renderer().renders.length
    act(() => gl.observers[0].cb())
    expect(renderer().size).toEqual([1200, 400, false])
    expect(camera().aspect).toBeCloseTo(3)
    expect(renderer().renders.length).toBeGreaterThan(before)
  })
})

describe('MeshScene: building the groups from the layers', () => {
  it('a surface gets solid faces and the three edges of every triangle', () => {
    draw()
    expect(world().children).toHaveLength(2)
    const solid = solidOf(A)
    expect(solid.geometry.index.array).toEqual(A.indices)
    expect(solid.material.color.getHexString()).toBe('e4572e')
    expect(solid.material.side).toBe(THREE.DoubleSide)
    expect(solid.material.transparent).toBe(false)
    expect(solid.material.depthWrite).toBe(true)
    expect(solid.material.polygonOffset).toBe(true)
    const edges = edgesOf(A)
    expect(edges.geometry.getAttribute('position')).toBe(solid.geometry.getAttribute('position'))
    expect([...edges.geometry.index.array]).toEqual([0, 1, 1, 2, 2, 0, 0, 2, 2, 3, 3, 0])
  })

  it('a see-through layer (a volume skin) does not write depth, so the metal inside shows', () => {
    const skin = square('substrate', -10, 10, { opacity: 0.35 })
    draw({ layers: [skin], visible: new Set(['substrate']) })
    const m = solidOf(skin).material
    expect(m.transparent).toBe(true)
    expect(m.opacity).toBe(0.35)
    expect(m.depthWrite).toBe(false)
  })

  it('a line layer (dim 1) is only its segments, drawn in its own color', () => {
    const line = polyline('conductor_line')
    draw({ layers: [line], visible: new Set(['conductor_line']) })
    expect(solidOf(line)).toBeNull()
    const edges = edgesOf(line)
    expect([...edges.geometry.index.array]).toEqual([0, 1, 1, 2])
    expect(edges.visible).toBe(true)
    expect(edges.material.color.getHexString()).toBe('00ff00')
    expect(edges.material.opacity).toBe(0.9)
  })

  it('the same layer object is kept, a new object for a name is rebuilt, a missing name is removed and freed', () => {
    const { rerender } = draw()
    const groupA = groupOf(A)
    const groupB = groupOf(B)
    const freedB = vi.fn()
    groupB.children[0].geometry.addEventListener('dispose', freedB)
    const A2 = square('conductor_A', -10, 10, { color: '#000000' })
    const freedA = vi.fn()
    groupA.children[0].material.addEventListener('dispose', freedA)
    rerender({ layers: [A2], visible: new Set(['conductor_A']) })
    expect(world().children).toHaveLength(1)
    expect(world().children).not.toContain(groupA)
    expect(groupOf(A2)).toBeDefined()
    expect(freedA).toHaveBeenCalled()
    expect(freedB).toHaveBeenCalled()
    const rebuilt = groupOf(A2)
    rerender({ layers: [A2], visible: new Set(['conductor_A']), display: 'mesh' })
    expect(groupOf(A2)).toBe(rebuilt)
  })
})

describe('MeshScene: what is shown', () => {
  it("'both' draws the faces with dark, faint element edges", () => {
    draw({ display: 'both' })
    expect(solidOf(A).visible).toBe(true)
    expect(edgesOf(A).visible).toBe(true)
    expect(edgesOf(A).material.color.getHexString()).toBe('1b1b1b')
    expect(edgesOf(A).material.opacity).toBe(0.55)
  })

  it("'solid' draws only the faces", () => {
    draw({ display: 'solid' })
    expect(solidOf(A).visible).toBe(true)
    expect(edgesOf(A).visible).toBe(false)
  })

  it("'mesh' draws only the element edges, in the group's color", () => {
    draw({ display: 'mesh' })
    expect(solidOf(A).visible).toBe(false)
    expect(edgesOf(A).visible).toBe(true)
    expect(edgesOf(A).material.color.getHexString()).toBe('e4572e')
    expect(edgesOf(B).material.color.getHexString()).toBe('17bebb')
    expect(edgesOf(A).material.opacity).toBe(0.9)
  })

  it('a group not in `visible` is hidden; ticking it again shows it', () => {
    const { rerender } = draw({ visible: new Set(['conductor_A']) })
    expect(groupOf(A).visible).toBe(true)
    expect(groupOf(B).visible).toBe(false)
    rerender({ visible: new Set(['conductor_B']) })
    expect(groupOf(A).visible).toBe(false)
    expect(groupOf(B).visible).toBe(true)
  })

  it('zScale stretches the height of everything', () => {
    const { rerender } = draw({ zScale: 1 })
    near(world().scale, [1, 1, 1])
    rerender({ zScale: 8 })
    near(world().scale, [1, 1, 8])
  })
})

describe('MeshScene: the section plane', () => {
  const plane = (layer) => solidOf(layer).material.clippingPlanes[0]

  it('keeps the side x >= pos, on the faces and the edges', () => {
    draw({ section: { axis: 'x', pos: 5 } })
    near(plane(A).normal, [1, 0, 0])
    expect(plane(A).constant).toBe(-5)
    // a point at x = 6 is kept (in front of the plane), one at x = 4 is cut away
    expect(plane(A).distanceToPoint(new THREE.Vector3(6, 0, 0))).toBeGreaterThan(0)
    expect(plane(A).distanceToPoint(new THREE.Vector3(4, 0, 0))).toBeLessThan(0)
    expect(edgesOf(A).material.clippingPlanes).toEqual([plane(A)])
  })

  it('flipped, it keeps the side y <= pos', () => {
    draw({ section: { axis: 'y', pos: 2, flip: true } })
    near(plane(A).normal, [0, -1, 0])
    expect(plane(A).constant).toBe(2)
    expect(plane(A).distanceToPoint(new THREE.Vector3(0, 1, 0))).toBeGreaterThan(0)
  })

  it('a z plane moves with the height stretch', () => {
    draw({ section: { axis: 'z', pos: 2 }, zScale: 10 })
    near(plane(A).normal, [0, 0, 1])
    expect(plane(A).constant).toBe(-20)
  })

  it('no section clips nothing', () => {
    const { rerender } = draw({ section: { axis: 'x', pos: 5 } })
    rerender({ section: null })
    expect(solidOf(A).material.clippingPlanes).toEqual([])
    expect(edgesOf(A).material.clippingPlanes).toEqual([])
  })

  const CUT = {
    substrate: { triangles: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), lines: new Float32Array([0, 0, 0, 1, 0, 0]), color: '#5b7fa6' },
    vacuum: { triangles: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), lines: new Float32Array([0, 0, 0, 1, 0, 0]), color: '#9aa6b2' },
  }
  const cutGroup = () => world().children.at(-1)

  it('the cut of each visible volume shows its faces and its mesh (dark lines) in the plane', () => {
    draw({ visible: new Set(['conductor_A', 'substrate']), section: { axis: 'z', pos: 0, cut: CUT } })
    expect(world().children).toHaveLength(3)
    const parts = cutGroup().children
    expect(parts).toHaveLength(2) // the vacuum is hidden: no cut drawn for it
    const [faces, lines] = parts
    expect(faces.isMesh).toBe(true)
    expect(faces.geometry.getAttribute('position').array).toBe(CUT.substrate.triangles)
    expect(faces.material.color.getHexString()).toBe('5b7fa6')
    expect(faces.material.opacity).toBe(0.55)
    expect(lines.isLineSegments).toBe(true)
    expect(lines.material.color.getHexString()).toBe('101010')
  })

  it("in 'mesh' display the cut is only its lines; in 'solid' the lines take the volume's color", () => {
    const { rerender } = draw({ display: 'mesh', visible: new Set(['substrate']), section: { axis: 'z', pos: 0, cut: CUT } })
    expect(cutGroup().children.map((o) => o.type)).toEqual(['LineSegments'])
    rerender({ display: 'solid', visible: new Set(['substrate']), section: { axis: 'z', pos: 0, cut: CUT } })
    const lines = cutGroup().children.find((o) => o.isLineSegments)
    expect(lines.material.color.getHexString()).toBe('5b7fa6')
  })

  it('a new section replaces the old cut and frees it; removing the section removes the cut', () => {
    const { rerender } = draw({ visible: new Set(['substrate']), section: { axis: 'z', pos: 0, cut: CUT } })
    const old = cutGroup()
    const freed = vi.fn()
    old.children[0].geometry.addEventListener('dispose', freed)
    rerender({ visible: new Set(['substrate']), section: { axis: 'z', pos: 1, cut: CUT } })
    expect(world().children).not.toContain(old)
    expect(freed).toHaveBeenCalled()
    rerender({ visible: new Set(['substrate']), section: null })
    expect(world().children).toHaveLength(2) // only the two layer groups
  })
})

describe('MeshScene: framing and the named views', () => {
  // BOUNDS: center (15, 0, 0), radius hypot(50, 20, 0) / 2
  const R = Math.hypot(50, 20) / 2

  it('a new fitKey frames the bounds from the iso corner and turns rotation on', () => {
    draw()
    near(controls().target, [15, 0, 0])
    near(camera().position, [15 + R * 1.1, -R * 1.9, R * 1.3])
    near(camera().up, [0, 0, 1])
    expect(controls().enableRotate).toBe(true)
  })

  it('frames the stretched world: the z center and the extent are scaled by zScale', () => {
    draw({ bounds: [[0, 0, -500], [100, 0, 0]], zScale: 8 })
    near(controls().target, [50, 0, -2000])
    const radius = Math.hypot(100, 0, 500 * 8) / 2
    near(camera().position, [50 + radius * 1.1, -radius * 1.9, -2000 + radius * 1.3])
  })

  it('new bounds alone do not move the camera; the next fitKey does', () => {
    const { rerender } = draw()
    const before = camera().position.clone()
    rerender({ bounds: [[0, 0, 0], [100, 100, 100]] })
    near(camera().position, [before.x, before.y, before.z])
    rerender({ bounds: [[0, 0, 0], [100, 100, 100]], fitKey: 2 })
    near(controls().target, [50, 50, 50])
  })

  it('a flat 2D mesh is seen from straight above with y up and cannot be rotated', () => {
    draw({ flat: true })
    // (OrbitControls keeps the camera a hair off the pole, hence 2 digits)
    near(camera().position, [15, 0, R * 2.4], 2)
    near(camera().up, [0, 1, 0])
    expect(controls().enableRotate).toBe(false)
  })

  it('a tiny mesh is framed at a radius of at least 1 um', () => {
    draw({ bounds: [[0, 0, 0], [0.1, 0.1, 0]] })
    near(camera().position, [0.05 + 1.1, 0.05 - 1.9, 1.3])
  })

  it('every controls change resets near / far from the camera distance', () => {
    draw()
    const d = camera().position.distanceTo(controls().target)
    expect(camera().near).toBeCloseTo(d / 2000)
    expect(camera().far).toBeCloseTo(Math.max(d * 400, R * 50))
    camera().position.sub(controls().target).multiplyScalar(0.001).add(controls().target) // zoomed right in
    const before = renderer().renders.length
    act(() => controls().dispatchEvent({ type: 'change' }))
    const d2 = camera().position.distanceTo(controls().target)
    expect(camera().near).toBeCloseTo(Math.max(d2 / 2000, 1e-4))
    expect(camera().far).toBeCloseTo(R * 50) // never closer than 50 radii, so the far side of the chip stays
    expect(renderer().renders.length).toBe(before + 1)
  })

  it.each(Object.entries(VIEWS))('the %s view looks from its side of the framed bounds', (name, v) => {
    const { rerender } = draw()
    rerender({ view: { name, n: 1 } })
    const dir = new THREE.Vector3(...v.dir).normalize()
    near(controls().target, [15, 0, 0])
    near(camera().position, [15 + dir.x * R * 2.4, dir.y * R * 2.4, dir.z * R * 2.4], 2)
    near(camera().up, v.up)
  })

  it('an unknown view name is the iso view; the same request number does not move the camera again', () => {
    const { rerender } = draw()
    rerender({ view: { name: 'nonsense', n: 1 } })
    const dir = new THREE.Vector3(...VIEWS.iso.dir).normalize()
    near(camera().position, [15 + dir.x * R * 2.4, dir.y * R * 2.4, dir.z * R * 2.4])
    camera().position.set(1, 2, 3)
    rerender({ view: { name: 'top', n: 1 } })
    near(camera().position, [1, 2, 3])
  })

  it('the views frame the stretched height', () => {
    const { rerender } = draw({ bounds: [[0, 0, 0], [10, 10, 2]], zScale: 5 })
    rerender({ bounds: [[0, 0, 0], [10, 10, 2]], zScale: 5, view: { name: 'top', n: 1 } })
    const r = Math.hypot(10, 10, 10) / 2
    near(controls().target, [5, 5, 5])
    near(camera().position, [5, 5, 5 + r * 2.4], 2)
  })

  it('a flat mesh ignores the view buttons', () => {
    const { rerender } = draw({ flat: true })
    const before = camera().position.clone()
    rerender({ flat: true, view: { name: 'front', n: 1 } })
    near(camera().position, [before.x, before.y, before.z])
  })
})

describe('MeshScene: the mouse', () => {
  const canvas = () => renderer().domElement
  function click(at, { button = 0, moveBy = 0 } = {}) {
    fireEvent.pointerDown(canvas(), { ...at, button, pointerType: 'mouse', pointerId: 1 })
    fireEvent.pointerUp(canvas(), { clientX: at.clientX + moveBy, clientY: at.clientY, button, pointerType: 'mouse', pointerId: 1 })
  }

  it('a double-click on an object makes the point under the mouse the orbit point, keeping the view direction', () => {
    draw()
    const offset = camera().position.clone().sub(controls().target)
    fireEvent.doubleClick(canvas(), toClient([0, 5, 0]))
    near(controls().target, [0, 5, 0], 2)
    const after = camera().position.clone().sub(controls().target)
    near(after, [offset.x, offset.y, offset.z], 2)
  })

  it('a double-click on empty space changes nothing', () => {
    draw()
    const target = controls().target.clone()
    fireEvent.doubleClick(canvas(), toClient([15, 0, 0])) // between the two squares
    near(controls().target, [target.x, target.y, target.z])
  })

  it('in pick mode a click on an object reports its group name', () => {
    const onPick = vi.fn()
    draw({ picking: true, onPick })
    expect(screen.getByTestId('mesh-scene')).toHaveClass('picking')
    click(toClient([30, 0, 0]))
    expect(onPick).toHaveBeenCalledWith('conductor_B')
    click(toClient([0, 0, 0]))
    expect(onPick).toHaveBeenLastCalledWith('conductor_A')
  })

  it('a drag, the right button, a click on nothing or pick mode off do not pick', () => {
    const onPick = vi.fn()
    const { rerender } = draw({ picking: true, onPick })
    click(toClient([30, 0, 0]), { moveBy: 6 }) // more than 4 px: a rotation, not a click
    click(toClient([30, 0, 0]), { button: 2 })
    click(toClient([15, 0, 0]))
    expect(onPick).not.toHaveBeenCalled()
    rerender({ picking: false, onPick })
    expect(screen.getByTestId('mesh-scene')).not.toHaveClass('picking')
    click(toClient([30, 0, 0]))
    expect(onPick).not.toHaveBeenCalled()
  })

  it('a small wobble (up to 4 px) still counts as a click', () => {
    const onPick = vi.fn()
    draw({ picking: true, onPick })
    click(toClient([30, 0, 0]), { moveBy: 3 })
    expect(onPick).toHaveBeenCalledWith('conductor_B')
  })

  it('hidden groups and line-only layers cannot be picked; the pick goes through to what is behind', () => {
    const onPick = vi.fn()
    const below = square('substrate_top', -10, 10, { z: -5 })
    const line = polyline('conductor_line')
    draw({ layers: [A, below, line], visible: new Set(['substrate_top', 'conductor_line']), picking: true, onPick })
    click(toClient([0, 0, 0]))
    expect(onPick).toHaveBeenCalledWith('substrate_top')
    expect(onPick).not.toHaveBeenCalledWith('conductor_A')
    onPick.mockClear()
    click(toClient([5, 0, 0])) // on the line, above the substrate square
    expect(onPick).toHaveBeenCalledWith('substrate_top')
  })

  it('the newest onPick is used without rebuilding the renderer', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = draw({ picking: true, onPick: first })
    rerender({ picking: true, onPick: second })
    expect(gl.renderers).toHaveLength(1)
    click(toClient([30, 0, 0]))
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith('conductor_B')
  })
})

describe('MeshScene: unmounting', () => {
  it('stops observing, frees the controls, the renderer, every group and the cut, and removes the canvas', () => {
    const CUT = { substrate: { triangles: new Float32Array(9), lines: new Float32Array(6), color: '#5b7fa6' } }
    const { unmount } = draw({ visible: new Set(['conductor_A', 'substrate']), section: { axis: 'z', pos: 0, cut: CUT } })
    const r = renderer()
    const c = controls()
    const groupFreed = vi.fn()
    const cutFreed = vi.fn()
    groupOf(A).children[0].geometry.addEventListener('dispose', groupFreed)
    world().children.at(-1).children[0].material.addEventListener('dispose', cutFreed)
    const canvas = r.domElement
    unmount()
    expect(gl.observers[0].disconnected).toBe(true)
    expect(c.disposed).toBe(true)
    expect(r.disposed).toBe(true)
    expect(canvas.isConnected).toBe(false)
    expect(groupFreed).toHaveBeenCalled()
    expect(cutFreed).toHaveBeenCalled()
  })
})
