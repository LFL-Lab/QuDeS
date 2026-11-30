// The 3D drawing of a chip stack (components/StackScene.jsx) and how its toolbar (components/StackView3D.jsx) drives it.
//
// What it is for: the Design tab's multi-chip view shows the whole assembly - every chip as a see-through slab with its
// patterned face, and the bumps / hardstops between the chips - so the user can check the stack from any side.
//
// How it works:
// - input is scenePlan() of the build (utils/stackGeometry.js): chips {id, color, flipped, center, size, z0, z1, face, dir,
//   film, metal, ground} and fixtures {id, kind, shape, x, y, size, z0, z1}, in mm, plus their bounds.
// - each chip is a group: a box slab (size x size x thickness) at its center, its outline edges, a ground film (the chip
//   color mixed 60 % towards gray) as a solid of the film thickness standing on the patterned face, and a gold metal film
//   (drawn over it) of the same thickness. On a flipped chip the films stand towards the outside (down) and are mirrored in x.
//   Polygons are [outer ring, ...holes]; rings with fewer than 3 points are skipped.
// - fixtures: a bump is a pink cylinder standing along z, a hardstop / square fixture a teal box; never thinner than 0.1 um.
// - what is shown (hidden chips, slab opacity - fully clear hides the slab, metal, fixtures) and the z stretch are applied
//   without rebuilding, and again after every rebuild of the plan.
// - camera: a new fitKey looks from the iso corner, a new view.n from the named side (VIEWS of stackGeometry.js) at
//   3 x the framing radius (framing() includes the z stretch); near / far follow the radius. The current camera position is
//   written to the host's data-camera attribute (what the end-to-end tests read).
// - every draw renders the scene, then an x/y/z triad in a 96 px corner viewport that turns with the camera. Turntable
//   (Orbit) controls with z up draw on every change - no animation loop; unmounting frees everything.
//
// jsdom has no WebGL: WebGLRenderer is replaced by a recorder; the scene graph, cameras and OrbitControls are real.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { VIEWS, framing, scenePlan, stretchedBounds } from '../utils/stackGeometry.js'

const gl = vi.hoisted(() => ({ renderers: [], controls: [], observers: [], frames: [], cancelled: [], fail: false }))

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal()
  class WebGLRenderer {
    constructor(options) {
      if (gl.fail) throw new Error('WebGL is not available')
      this.options = options
      this.domElement = document.createElement('canvas')
      this.domElement.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 500, width: 800, height: 500, x: 0, y: 0 })
      this.renders = []
      this.viewports = []
      this.disposed = false
      gl.renderers.push(this)
    }
    setPixelRatio(r) { this.pixelRatio = r }
    setSize(w, h, style) { this.size = [w, h, style] }
    setScissorTest() {}
    setScissor() {}
    clearDepth() {}
    setViewport(...v) { this.viewports.push(v) }
    render(scene, camera) {
      scene.updateMatrixWorld()
      camera.updateMatrixWorld()
      this.renders.push({ scene, camera, triadCamera: camera.isOrthographicCamera ? camera.position.clone() : null })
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
      this.updates = 0
      gl.controls.push(this)
    }
    update() {
      this.updates++
      super.update()
    }
    dispose() {
      this.disposed = true
      super.dispose()
    }
  }
  return { OrbitControls }
})

const { default: StackScene } = await import('./StackScene.jsx')
const { default: StackView3D } = await import('./StackView3D.jsx')

class FakeResizeObserver {
  constructor(cb) {
    this.cb = cb
    this.disconnected = false
    gl.observers.push(this)
  }
  observe() {}
  disconnect() { this.disconnected = true }
}

const ring = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
const PLAN = {
  chips: [
    {
      id: 'a', label: 'Carrier', color: '#4361ee', flipped: false, center: [0, 0], size: [5, 3], z0: -0.5, z1: 0, face: 0, dir: 1, film: 0.0005,
      metal: [[ring(-1, -0.1, 1, 0.1)], [[[0, 0], [1, 1]]]], // the second polygon has only 2 points: skipped
      ground: [[ring(-2, -1, 2, 1), ring(-1.5, -0.5, 1.5, 0.5), [[0, 0], [1, 0]]]], // one real hole, one 2-point ring ignored
    },
    {
      id: 'b', label: 'Flip chip', color: '#e4572e', flipped: true, center: [1, 0.5], size: [4, 2], z0: 0.012, z1: 0.512, face: 0.012, dir: -1, film: 0.0005,
      metal: [[ring(0.2, 0, 1, 0.3)]], ground: [],
    },
  ],
  fixtures: [
    { id: 'bump1', kind: 'bump', shape: 'round', x: 1, y: 0, size: 0.024, z0: 0, z1: 0.012 },
    { id: 'hs1', kind: 'hardstop', shape: 'square', x: -1, y: 0.2, size: 0.08, z0: 0, z1: 0.012 },
    { id: 'flat', kind: 'bump', shape: 'round', x: 0, y: 0, size: 0.024, z0: 0.006, z1: 0.006 },
  ],
  bounds: [[-2.5, -1.5, -0.5], [3, 1.5, 0.512]],
}

const renderer = () => gl.renderers.at(-1)
const controls = () => gl.controls.at(-1)
const mainRender = () => renderer().renders.findLast((r) => r.camera.isPerspectiveCamera)
const camera = () => mainRender().camera
const world = () => mainRender().scene.children[0]
const content = () => world().children[0]
const chipGroup = (i) => content().children[i]
const fixtures = () => content().children.at(-1)
const part = (i, name) => chipGroup(i).children.find((o) => o.name === name) ?? null
const slab = (i) => chipGroup(i).children[0]
const host = () => screen.getByTestId('stack-scene')

function draw(props = {}) {
  const all = { plan: PLAN, hidden: new Set(), fitKey: 1, ...props }
  const utils = render(<StackScene {...all} />)
  return { ...utils, rerender: (more) => utils.rerender(<StackScene {...all} {...more} />) }
}
const near = (v, [x, y, z], digits = 5) => {
  expect(v.x).toBeCloseTo(x, digits)
  expect(v.y).toBeCloseTo(y, digits)
  expect(v.z).toBeCloseTo(z, digits)
}
// where a named view puts the camera
function expectedCamera(name, plan = PLAN, zScale = 1) {
  const { center, radius } = framing(stretchedBounds(plan, zScale), 1)
  const dir = new THREE.Vector3(...VIEWS[name].dir).normalize()
  if (Math.abs(dir.z) > 0.999) dir.set(0, -1e-3, Math.sign(dir.z)).normalize() // z stays up: straight down/up from a hair towards -y
  return { center, radius, position: [center[0] + dir.x * radius * 3, center[1] + dir.y * radius * 3, center[2] + dir.z * radius * 3] }
}

beforeEach(() => {
  gl.renderers.length = 0
  gl.controls.length = 0
  gl.observers.length = 0
  gl.frames.length = 0
  gl.cancelled.length = 0
  gl.fail = false
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  // the scene has no animation loop: any frame it asks for is recorded here, so a test can check there are none
  vi.stubGlobal('requestAnimationFrame', (cb) => gl.frames.push(cb))
  vi.stubGlobal('cancelAnimationFrame', (id) => gl.cancelled.push(id))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('StackScene: without WebGL', () => {
  it('marks itself unavailable and ignores prop changes', () => {
    gl.fail = true
    const { rerender } = draw()
    expect(host()).toHaveAttribute('data-webgl', 'unavailable')
    expect(host().querySelector('canvas')).toBeNull()
    expect(() => rerender({ zScale: 4, view: { name: 'top', n: 1 }, fitKey: 2, plan: null })).not.toThrow()
  })
})

describe('StackScene: the renderer, the lights, the loop', () => {
  it('puts the canvas in the host, sizes it (800 x 500 by default) and follows resizes', () => {
    draw()
    expect(host().querySelector('canvas')).toBe(renderer().domElement)
    expect(renderer().size).toEqual([800, 500, false])
    expect(camera().aspect).toBeCloseTo(1.6)
    Object.defineProperty(host(), 'clientWidth', { value: 600, configurable: true })
    Object.defineProperty(host(), 'clientHeight', { value: 600, configurable: true })
    act(() => gl.observers[0].cb())
    expect(renderer().size).toEqual([600, 600, false])
    expect(camera().aspect).toBe(1)
  })

  it('lights the bumps with an ambient and a directional light', () => {
    draw()
    const lights = mainRender().scene.children.filter((o) => o.isLight)
    expect(lights.map((l) => l.type)).toEqual(['AmbientLight', 'DirectionalLight'])
  })

  it('a turntable: left drag turns, right and middle pan, the wheel zooms to the pointer, no drift after the mouse stops', () => {
    draw()
    expect(controls().enableDamping).toBe(false)
    expect(controls().zoomToCursor).toBe(true)
    expect(controls().screenSpacePanning).toBe(true)
    expect(controls().rotateSpeed).toBe(0.8)
    expect(controls().mouseButtons).toEqual({ LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN })
  })

  it('draws when the controls move, with no animation loop; near and far follow the distance looked from', () => {
    draw()
    expect(gl.frames).toHaveLength(0)
    const n = renderer().renders.length
    const d = camera().position.distanceTo(controls().target)
    act(() => controls().dispatchEvent({ type: 'change' }))
    expect(renderer().renders.length).toBe(n + 2) // the scene and the triad
    expect(camera().near).toBeCloseTo(d / 2000, 9)
    expect(camera().far).toBeGreaterThanOrEqual(d * 400)
  })

  it('draws the scene, then the axis triad in a 96 px corner, turned like the camera', () => {
    draw()
    const n = renderer().renders.length
    const [main, triad] = renderer().renders.slice(n - 2)
    expect(main.camera.isPerspectiveCamera).toBe(true)
    expect(triad.camera.isOrthographicCamera).toBe(true)
    expect(triad.scene.children[0].type).toBe('AxesHelper')
    expect(renderer().viewports.slice(-2)).toEqual([[0, 0, 800, 500], [8, 8, 96, 96]])
    const look = main.camera.position.clone().sub(controls().target).normalize().multiplyScalar(5)
    near(triad.triadCamera, [look.x, look.y, look.z])
  })
})

describe('StackScene: building the chips', () => {
  it('a chip is a see-through slab of its size and thickness, with its outline', () => {
    draw()
    const s = slab(0)
    expect(s.geometry.type).toBe('BoxGeometry')
    expect(s.geometry.parameters).toMatchObject({ width: 5, height: 3, depth: 0.5 })
    near(s.position, [0, 0, -0.25])
    expect(s.material.color.getHexString()).toBe('4361ee')
    expect(s.material.transparent).toBe(true)
    expect(s.material.depthWrite).toBe(false)
    const edges = chipGroup(0).children[1]
    expect(edges.isLineSegments).toBe(true)
    expect(edges.geometry.type).toBe('EdgesGeometry')
    near(edges.position, [0, 0, -0.25])
  })

  it('the ground film (with its holes) is a solid of the film thickness on the face of a face-up chip, in the chip color grayed', () => {
    draw()
    const ground = part(0, 'ground')
    const shapes = ground.geometry.parameters.shapes
    expect(shapes).toHaveLength(1)
    expect(shapes[0].holes).toHaveLength(1)
    near(ground.position, [0, 0, 0.00025]) // a solid from the face up to the film's thickness
    expect(ground.geometry.type).toBe('ExtrudeGeometry')
    expect(ground.scale.x).toBe(1)
    const gray = new THREE.Color('#4361ee').lerp(new THREE.Color('#8b93a3'), 0.6)
    expect(ground.material.color.getHex()).toBe(gray.getHex())
    expect(ground.material.side).toBe(THREE.DoubleSide)
    expect(ground.material.polygonOffsetFactor).toBe(-1)
  })

  it('the metal is gold, at the top of the base metal like the ground (drawn over it); polygons of fewer than 3 points are skipped', () => {
    draw()
    const metal = part(0, 'metal')
    expect(metal.geometry.parameters.shapes).toHaveLength(1)
    expect(metal.material.color.getHexString()).toBe('e3b43c')
    near(metal.position, [0, 0, 0.00025])
    expect(metal.material.polygonOffsetFactor).toBe(-2)
  })

  it('a flipped chip has its films mirrored in x and hanging below its (lower) face; no ground, no ground film', () => {
    draw()
    expect(part(1, 'ground')).toBeNull()
    const metal = part(1, 'metal')
    expect(metal.scale.x).toBe(-1)
    near(metal.position, [1, 0.5, 0.012 - 0.00025])
    // a point of the chip's own frame at x = 0.5 lands at x = 1 - 0.5 in the shared frame
    metal.updateMatrixWorld(true)
    near(new THREE.Vector3(0.5, 0.2, 0).applyMatrix4(metal.matrixWorld), [0.5, 0.7, 0.01175])
  })

  it('a bump is a pink cylinder standing along z, a hardstop a teal box, each named by its id', () => {
    draw()
    const [bump, hs, flat] = fixtures().children
    expect(bump.name).toBe('bump1')
    expect(bump.geometry.type).toBe('CylinderGeometry')
    expect(bump.geometry.parameters).toMatchObject({ radiusTop: 0.012, radiusBottom: 0.012, height: 0.012, radialSegments: 64 }) // the 64-sided post
    bump.geometry.computeBoundingBox()
    const bb = bump.geometry.boundingBox
    expect(bb.max.z - bb.min.z).toBeCloseTo(0.012) // turned so its axis is z
    expect(bb.max.x - bb.min.x).toBeCloseTo(0.024)
    near(bump.position, [1, 0, 0.006])
    expect(bump.material.type).toBe('MeshStandardMaterial')
    expect(bump.material.color.getHexString()).toBe('e8609c') // pink, as on the canvas
    expect(hs.name).toBe('hs1')
    expect(hs.geometry.type).toBe('BoxGeometry')
    expect(hs.geometry.parameters).toMatchObject({ width: 0.08, height: 0.08, depth: 0.012 })
    expect(hs.material.color.getHexString()).toBe('2ec4b6')
    near(hs.position, [-1, 0.2, 0.006])
    expect(flat.geometry.parameters.height).toBe(1e-4) // a zero-height fixture is still drawn
  })

  it('a new plan replaces (and frees) the old drawing; no plan leaves the scene empty', () => {
    const { rerender } = draw()
    const old = content()
    const freed = vi.fn()
    slab(0).geometry.addEventListener('dispose', freed)
    const smaller = { ...PLAN, chips: [PLAN.chips[0]], fixtures: [] }
    rerender({ plan: smaller })
    expect(content()).not.toBe(old)
    expect(freed).toHaveBeenCalled()
    expect(content().children).toHaveLength(2) // one chip + the (empty) fixtures group
    rerender({ plan: null })
    expect(world().children).toHaveLength(0)
  })
})

describe('StackScene: airbridges', () => {
  // an airbridge on each chip: 20 um span, 7.5 um wide, turned 90 degrees; feet 10 um long beyond the span
  const bridge = { id: 'AB1', layer: 7, x: 0.5, y: 0.2, angle: 90, span: 0.02, width: 0.0075, feet: [[ring(-0.02, -0.004, -0.01, 0.004)], [ring(0.01, -0.004, 0.02, 0.004)]] }
  const plan = { ...PLAN, chips: PLAN.chips.map((c) => ({ ...c, airbridges: [{ ...bridge, id: `AB_${c.id}` }] })) }
  const meshes = (i) => part(i, 'airbridges').children

  it('each is an arch over its span, BRIDGE_TOP to its top above the base metal, and its feet lying on the metal, turned with it', () => {
    draw({ plan })
    const [arch, feet] = meshes(0)
    expect(arch.name).toBe('airbridge:AB_a')
    expect(feet.geometry.parameters.options.depth).toBeCloseTo(0.0005, 12) // its drawn film
    arch.geometry.computeBoundingBox()
    const box = arch.geometry.boundingBox
    // turned 90 degrees: its span along y, its width along x
    expect(box.max.y - box.min.y).toBeCloseTo(0.02, 7) // (float32 vertices)
    expect(box.max.x - box.min.x).toBeCloseTo(0.0075, 7)
    expect(box.max.z - box.min.z).toBeCloseTo(0.002, 7)
    // from the top of the face-up chip's base metal (0.0005) up
    expect(arch.position.z + box.min.z).toBeCloseTo(0.0005, 7)
    expect(arch.position.z + box.max.z).toBeCloseTo(0.0025, 7)
  })

  it('on a flipped chip it hangs from the base metal, mirrored; it is hidden with the metal', () => {
    const { rerender } = draw({ plan })
    const [arch] = meshes(1)
    arch.geometry.computeBoundingBox()
    const box = arch.geometry.boundingBox
    expect(arch.scale.x).toBe(-1)
    expect(arch.position.z + box.max.z).toBeCloseTo(0.012 - 0.0005, 7) // the flip chip's metal's underside
    expect(arch.position.z + box.min.z).toBeCloseTo(0.012 - 0.0005 - 0.002, 7)
    rerender({ showMetal: false })
    expect(part(0, 'airbridges').visible).toBe(false)
  })
})

describe('StackScene: what is shown', () => {
  it('hides the chips in `hidden`', () => {
    const { rerender } = draw({ hidden: new Set(['b']) })
    expect(chipGroup(0).visible).toBe(true)
    expect(chipGroup(1).visible).toBe(false)
    rerender({ hidden: new Set() })
    expect(chipGroup(1).visible).toBe(true)
  })

  it('sets the slabs opacity; fully clear removes the slab but keeps the structures', () => {
    const { rerender } = draw({ opacity: 0.6 })
    expect(slab(0).material.opacity).toBe(0.6)
    expect(slab(0).visible).toBe(true)
    rerender({ opacity: 0 })
    expect(slab(0).visible).toBe(false)
    expect(part(0, 'metal').visible).toBe(true)
  })

  it('switches the metal (ground and metal films) and the fixtures', () => {
    const { rerender } = draw({ showMetal: false, showFixtures: false })
    expect(part(0, 'ground').visible).toBe(false)
    expect(part(0, 'metal').visible).toBe(false)
    expect(fixtures().visible).toBe(false)
    rerender({ showMetal: true, showFixtures: true })
    expect(part(0, 'metal').visible).toBe(true)
    expect(fixtures().visible).toBe(true)
  })

  it('stretches the height of all but the substrates', () => {
    draw({ zScale: 20 })
    near(world().scale, [1, 1, 1])
    // the 12 um gap drawn 240 um tall; the substrates keep their thickness, the upper one moved up by the stretch
    near(slab(0).position, [0, 0, -0.25])
    near(slab(1).position, [1, 0.5, 0.24 + 0.25])
    expect(slab(1).scale.z).toBe(1)
    const [bump] = fixtures().children
    expect(bump.position.z).toBeCloseTo(0.12, 6)
    expect(bump.scale.z).toBeCloseTo(20, 6)
    // the metal under the flip chip: 20 times as thick, hanging from its face
    expect(part(1, 'metal').position.z).toBeCloseTo(0.24 - 0.00025 * 20, 6)
    expect(part(1, 'metal').scale.z).toBeCloseTo(20, 6)
  })

  it('hides the substrates (their slabs and outlines), keeping the metal and the bumps', () => {
    const { rerender } = draw({ showSubstrates: false })
    expect(slab(0).visible).toBe(false)
    expect(chipGroup(0).children[1].visible).toBe(false)
    expect(part(0, 'metal').visible).toBe(true)
    expect(fixtures().visible).toBe(true)
    rerender({ showSubstrates: true })
    expect(slab(0).visible).toBe(true)
  })

  it('a rebuilt plan keeps the current choices', () => {
    const { rerender } = draw({ hidden: new Set(['a']), opacity: 0.1, showMetal: false })
    rerender({ hidden: new Set(['a']), opacity: 0.1, showMetal: false, plan: { ...PLAN } })
    expect(chipGroup(0).visible).toBe(false)
    expect(slab(1).material.opacity).toBe(0.1)
    expect(part(1, 'metal').visible).toBe(false)
  })
})

describe('StackScene: the camera', () => {
  it('frames the stack from the iso corner and writes the position to data-camera', () => {
    draw()
    const { center, radius, position } = expectedCamera('iso')
    near(controls().target, center)
    near(camera().position, position)
    expect(camera().near).toBeCloseTo((3 * radius) / 2000, 9) // near and far follow the distance, 3 x the radius
    expect(camera().far).toBeCloseTo(Math.max(3 * radius * 400, radius * 50), 6)
    expect(host().dataset.camera).toBe(position.map((v) => v.toFixed(3)).join(','))
  })

  it.each(Object.keys(VIEWS))('the %s view looks from its side, z kept up (the turntable needs it)', (name) => {
    const { rerender } = draw()
    rerender({ view: { name, n: 1 } })
    near(camera().position, expectedCamera(name).position)
    near(camera().up, [0, 0, 1])
  })

  it('an unknown view is the iso view; asking twice with the same number does nothing', () => {
    const { rerender } = draw()
    rerender({ view: { name: 'top', n: 1 } })
    rerender({ view: { name: 'mystery', n: 2 } })
    near(camera().position, expectedCamera('iso').position)
    camera().position.set(9, 9, 9)
    rerender({ view: { name: 'top', n: 2 } })
    near(camera().position, [9, 9, 9])
  })

  it('frames the stretched stack', () => {
    const { rerender } = draw({ zScale: 10 })
    rerender({ zScale: 10, view: { name: 'front', n: 1 } })
    near(camera().position, expectedCamera('front', PLAN, 10).position)
  })

  it('a new fitKey goes back to the iso framing', () => {
    const { rerender } = draw()
    rerender({ view: { name: 'top', n: 1 } })
    rerender({ view: { name: 'top', n: 1 }, fitKey: 2 })
    near(camera().position, expectedCamera('iso').position)
  })

  it('without a plan there is nothing to frame', () => {
    draw({ plan: null })
    expect(host().dataset.camera).toBe('0.000,0.000,0.000')
  })
})

describe('StackScene: unmounting', () => {
  it('stops the observer and frees the controls, renderer, drawing and canvas', () => {
    const { unmount } = draw()
    const r = renderer()
    const c = controls()
    const freed = vi.fn()
    part(0, 'metal').material.addEventListener('dispose', freed)
    unmount()
    expect(gl.observers[0].disconnected).toBe(true)
    expect(c.disposed).toBe(true)
    expect(r.disposed).toBe(true)
    expect(r.domElement.isConnected).toBe(false)
    expect(freed).toHaveBeenCalled()
  })
})

describe('StackView3D drives the scene', () => {
  const design = {
    chips: [
      { name: 'a', label: 'Carrier', size: [5, 3], offset: [0, 0], flipped: false, material: 'silicon', z_bottom: -0.5, z_top: 0, z_face: 0 },
      { name: 'b', label: 'Flip chip', size: [4, 2], offset: [0, 0], flipped: true, material: 'silicon', z_bottom: 0.012, z_top: 0.512, z_face: 0.012 },
    ],
    shapes: [{ chip: 'a', polygons: [[ring(0, 0, 1, 1)]] }],
    ground: [],
    fixtures: [{ id: 'f1', kind: 'bump', shape: 'round', x: 0, y: 0, size: 0.024, z_bottom: 0, z_top: 0.012 }],
  }
  const at = (name, zScale = 1) => expectedCamera(name, scenePlan(design), zScale).position.map((v) => v.toFixed(3)).join(',')

  it('a view button moves the camera to that side; the fit button back to iso', () => {
    render(<StackView3D design={design} />)
    expect(host().dataset.camera).toBe(at('iso'))
    const views = screen.getByRole('group', { name: 'View from' })
    fireEvent.click(within(views).getByRole('button', { name: 'Top' }))
    expect(host().dataset.camera).toBe(at('top'))
    fireEvent.click(within(views).getByRole('button', { name: 'Back' }))
    expect(host().dataset.camera).toBe(at('back'))
    fireEvent.click(screen.getByRole('button', { name: 'Fit the stack' }))
    expect(host().dataset.camera).toBe(at('iso'))
  })

  it('the toolbar choices reach the drawing', () => {
    render(<StackView3D design={design} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show Carrier' }))
    expect(chipGroup(0).visible).toBe(false)
    fireEvent.change(screen.getByRole('slider', { name: 'Chip opacity' }), { target: { value: '0.5' } })
    expect(slab(1).material.opacity).toBe(0.5)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Metal' }))
    expect(part(0, 'metal').visible).toBe(false)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bumps and hardstops' }))
    expect(fixtures().visible).toBe(false)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Substrates' }))
    expect(slab(1).visible).toBe(false)
    fireEvent.change(screen.getByRole('slider', { name: 'Height stretch' }), { target: { value: '12' } })
    expect(fixtures().children[0].scale.z).toBeCloseTo(12, 6)
    expect(part(0, 'metal').scale.z).toBeCloseTo(12, 6) // the metal thickened by default
    fireEvent.click(screen.getByRole('checkbox', { name: 'Thicken metal' }))
    expect(part(0, 'metal').scale.z).toBeCloseTo(1, 6)
    expect(fixtures().children[0].scale.z).toBeGreaterThan(11) // the bump still stretched (less the metal it reaches through)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Thicken metal' })) // back on, as the framing below expects
    fireEvent.click(screen.getByRole('button', { name: 'Front' }))
    expect(host().dataset.camera).toBe(at('front', 12))
  })

  it('reframes when the stack changes shape, not when only its contents change', () => {
    const { rerender } = render(<StackView3D design={design} />)
    fireEvent.click(screen.getByRole('button', { name: 'Top' }))
    rerender(<StackView3D design={{ ...design, shapes: [] }} />)
    expect(host().dataset.camera).toBe(at('top')) // a component edit: the camera stays
    const bigger = { ...design, chips: [{ ...design.chips[0], size: [9, 3] }, design.chips[1]] }
    rerender(<StackView3D design={bigger} />)
    expect(host().dataset.camera).toBe(expectedCamera('iso', scenePlan(bigger)).position.map((v) => v.toFixed(3)).join(','))
  })
})
