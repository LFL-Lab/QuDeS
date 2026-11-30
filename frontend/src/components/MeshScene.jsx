import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { VIEWS } from '../mesh/meshData.js'
import { disposeTree } from '../utils/disposeTree.js'

const AXIS = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) }

// The highest device pixel ratio rendered at; sharper costs too much on 4K screens.
const MAX_PIXEL_RATIO = 2
// A press and release further apart than this is a drag, not a pick (CSS px).
const PICK_SLOP_PX = 4
// The camera distance of a framed view, in radii of the framed box.
const VIEW_DISTANCE_RADII = 2.4
// The camera offset of the default 3D view, in radii of the framed box: right, in front and above.
const ISO_OFFSET_RADII = [1.1, -1.9, 1.3]
// The color and opacity of the element edges drawn over the faces.
const EDGE_OVER_FACES_COLOR = '#1b1b1b'
const EDGE_OVER_FACES_OPACITY = 0.55
// The opacity of the element edges drawn alone (mesh display, or a 1D layer).
const EDGE_ALONE_OPACITY = 0.9

// The element edges as line segments: three per triangle (an inner edge is drawn twice, which costs nothing).
function triangleEdges(indices) {
  const n = indices.length / 3
  const segments = new Uint32Array(n * 6)
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      segments[i * 6 + k * 2] = indices[i * 3 + k]
      segments[i * 6 + k * 2 + 1] = indices[i * 3 + ((k + 1) % 3)]
    }
  }
  return segments
}

/**
 * The 3D drawing of the mesh viewer, in three.js. It only draws; the page decides what is shown.
 *
 * Mouse: a left drag rotates about the orbit point, a right or middle drag (or Shift + left) pans, and the wheel zooms
 * towards the mouse. A double-click on an object makes the point under the mouse the orbit point. Coordinates are µm
 * and z is up.
 *
 * @param {object} props
 * @param {{ name: string, dim: number, positions: Float32Array, indices: Uint32Array, color: string, opacity: number,
 *   colors?: Float32Array }[]} props.layers The groups to draw. `positions` are xyz triples; `colors`, an rgb triple per
 *   vertex, draws a field on the surface instead of the one color.
 * @param {Set<string>} props.visible The names of the groups to draw.
 * @param {'solid'|'mesh'|'both'} [props.display] The faces, the element edges, or both.
 * @param {{ axis: 'x'|'y'|'z', pos: number, flip?: boolean, cut?: Object<string, { triangles?: Float32Array,
 *   lines?: Float32Array, color: string, colors?: Float32Array }> }|null} [props.section] A section plane. Everything on
 *   its far side is cut away, and the cut volumes show their mesh in the plane.
 * @param {number} [props.zScale] Stretches the height, because the chip is thin.
 * @param {number[][]} props.bounds [[x0, y0, z0], [x1, y1, z1]], framed when `fitKey` changes (not when only the bounds
 *   change).
 * @param {boolean} [props.flat] A 2D mesh: seen from above, with no rotation.
 * @param {*} props.fitKey Frames the bounds again when it changes.
 * @param {{ name: string, n: number }|null} [props.view] Moves the camera to a standard view of `bounds` when `n` changes.
 * @param {boolean} [props.picking] A click on an object calls `onPick` with its group name.
 * @param {((name: string) => void)|null} [props.onPick]
 */
export default function MeshScene({
  layers, visible, display = 'both', section = null, zScale = 1, bounds, flat = false, fitKey, view = null,
  picking = false, onPick = null,
}) {
  const host = useRef(null)
  const three = useRef(null)
  const boundsRef = useRef(bounds)
  boundsRef.current = bounds
  const pickRef = useRef({ picking, onPick })
  pickRef.current = { picking, onPick }

  // The renderer, camera and controls live as long as the component.
  useEffect(() => {
    const el = host.current
    let renderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
    } catch {
      el.dataset.webgl = 'unavailable'
      return undefined
    }
    renderer.localClippingEnabled = true
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO))
    el.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    // The z stretch is applied to this group.
    const world = new THREE.Group()
    scene.add(world)
    const camera = new THREE.PerspectiveCamera(40, 1, 1, 1e7)
    camera.up.set(0, 0, 1)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = false
    controls.zoomToCursor = true
    controls.screenSpacePanning = true
    controls.rotateSpeed = 0.8
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN }
    const render = () => renderer.render(scene, camera)
    // The clipping planes follow the zoom, so a close look at the metal is not cut away.
    const fitClipping = () => {
      const distance = camera.position.distanceTo(controls.target)
      camera.near = Math.max(distance / 2000, 1e-4)
      camera.far = Math.max(distance * 400, (three.current?.radius ?? 1) * 50)
      camera.updateProjectionMatrix()
    }
    controls.addEventListener('change', () => {
      fitClipping()
      render()
    })
    // The object (its group name) and the point under the mouse.
    const raycaster = new THREE.Raycaster()
    const hitAt = (ev) => {
      const t = three.current
      if (!t) return null
      const rect = renderer.domElement.getBoundingClientRect()
      const ndcX = ((ev.clientX - rect.left) / rect.width) * 2 - 1
      const ndcY = -((ev.clientY - rect.top) / rect.height) * 2 + 1
      raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera)
      const targets = [...t.objects.values()].filter((e) => e.group.visible && e.solid).map((e) => e.solid)
      const hit = raycaster.intersectObjects(targets, false)[0]
      if (!hit) return null
      const name = [...t.objects.entries()].find(([, e]) => e.solid === hit.object)?.[0]
      return { name, point: hit.point }
    }
    const onDouble = (ev) => {
      const hit = hitAt(ev)
      if (!hit) return
      camera.position.add(hit.point.clone().sub(controls.target))
      controls.target.copy(hit.point)
      controls.update()
    }
    let down = null
    const onDown = (ev) => {
      down = { x: ev.clientX, y: ev.clientY }
    }
    const onUp = (ev) => {
      const { picking: isPicking, onPick: pick } = pickRef.current
      if (!isPicking || !pick || !down || ev.button !== 0) return
      if (Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > PICK_SLOP_PX) return
      const hit = hitAt(ev)
      if (hit?.name) pick(hit.name)
    }
    renderer.domElement.addEventListener('dblclick', onDouble)
    renderer.domElement.addEventListener('pointerdown', onDown)
    renderer.domElement.addEventListener('pointerup', onUp)
    const resize = () => {
      const w = el.clientWidth || 800
      const h = el.clientHeight || 500
      renderer.setSize(w, h, false)
      renderer.domElement.style.width = '100%'
      renderer.domElement.style.height = '100%'
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      render()
    }
    const resizeObserver = new ResizeObserver(resize)
    resizeObserver.observe(el)
    three.current = { renderer, scene, world, camera, controls, render, objects: new Map(), cut: null, resize }
    resize()
    return () => {
      resizeObserver.disconnect()
      renderer.domElement.removeEventListener('dblclick', onDouble)
      renderer.domElement.removeEventListener('pointerdown', onDown)
      renderer.domElement.removeEventListener('pointerup', onUp)
      controls.dispose()
      for (const entry of three.current.objects.values()) disposeEntry(entry)
      disposeCut(three.current)
      renderer.dispose()
      // The browser keeps only about 16 WebGL contexts, so give this one back now.
      renderer.forceContextLoss()
      renderer.domElement.remove()
      three.current = null
    }
  }, [])

  // Frame the mesh when a new one arrives.
  useEffect(() => {
    const t = three.current
    const frame = boundsRef.current
    if (!t || !frame) return
    const [lo, hi] = frame
    // The world is stretched in z by zScale, so the frame is too.
    const center = new THREE.Vector3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, ((lo[2] + hi[2]) / 2) * zScale)
    const radius = Math.max(Math.hypot(hi[0] - lo[0], hi[1] - lo[1], (hi[2] - lo[2]) * zScale) / 2, 1)
    t.controls.target.copy(center)
    if (flat) {
      t.camera.up.set(0, 1, 0)
      t.camera.position.set(center.x, center.y, center.z + radius * VIEW_DISTANCE_RADII)
      t.controls.enableRotate = false
    } else {
      const [dx, dy, dz] = ISO_OFFSET_RADII
      t.camera.up.set(0, 0, 1)
      t.camera.position.set(center.x + radius * dx, center.y + radius * dy, center.z + radius * dz)
      t.controls.enableRotate = true
    }
    t.radius = radius
    t.camera.near = radius / 500
    t.camera.far = radius * 50
    t.camera.updateProjectionMatrix()
    t.controls.update()
    t.render()
  }, [fitKey, flat])

  // A standard view of what is framed.
  useEffect(() => {
    const t = three.current
    const frame = boundsRef.current
    if (!t || !frame || !view || flat) return
    const [lo, hi] = frame
    const center = new THREE.Vector3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, ((lo[2] + hi[2]) / 2) * zScale)
    const radius = Math.max(Math.hypot(hi[0] - lo[0], hi[1] - lo[1], (hi[2] - lo[2]) * zScale) / 2, 1)
    const preset = VIEWS[view.name] ?? VIEWS.iso
    const direction = new THREE.Vector3(...preset.dir).normalize()
    t.radius = radius
    t.controls.target.copy(center)
    t.camera.up.set(...preset.up)
    t.camera.position.copy(center).addScaledVector(direction, radius * VIEW_DISTANCE_RADII)
    t.camera.lookAt(center)
    t.controls.update()
    t.render()
  }, [view?.n]) // eslint-disable-line react-hooks/exhaustive-deps

  // Build a layer's geometry once, then only show, hide or restyle it.
  useEffect(() => {
    const t = three.current
    if (!t) return
    const names = new Set(layers.map((l) => l.name))
    for (const [name, entry] of t.objects) {
      if (!names.has(name)) {
        t.world.remove(entry.group)
        disposeEntry(entry)
        t.objects.delete(name)
      }
    }
    for (const layer of layers) {
      const old = t.objects.get(layer.name)
      if (old?.layer === layer) continue
      if (old) {
        t.world.remove(old.group)
        disposeEntry(old)
      }
      const entry = buildEntry(layer)
      t.objects.set(layer.name, entry)
      t.world.add(entry.group)
    }
  }, [layers])

  // Visibility, display mode, clipping, the z stretch and the section.
  useEffect(() => {
    const t = three.current
    if (!t) return
    t.world.scale.set(1, 1, zScale)
    const plane = sectionPlane(section, zScale)
    for (const [name, entry] of t.objects) {
      const on = visible.has(name)
      entry.group.visible = on
      if (!on) continue
      const flatLayer = entry.layer.dim === 1
      const edgesAlone = display === 'mesh' || flatLayer
      if (entry.solid) {
        entry.solid.visible = !flatLayer && display !== 'mesh'
        entry.solid.material.clippingPlanes = plane ? [plane] : []
      }
      if (entry.edges) {
        entry.edges.visible = flatLayer || display !== 'solid'
        entry.edges.material.clippingPlanes = plane ? [plane] : []
        entry.edges.material.color.set(edgesAlone ? entry.layer.color : EDGE_OVER_FACES_COLOR)
        entry.edges.material.opacity = edgesAlone ? EDGE_ALONE_OPACITY : EDGE_OVER_FACES_OPACITY
      }
    }
    disposeCut(t)
    if (section?.cut) {
      const group = buildCutGroup(section.cut, visible, display)
      t.world.add(group)
      t.cut = group
    }
    t.render()
  }, [layers, visible, display, section, zScale])

  return <div ref={host} className={'mesh-scene' + (picking ? ' picking' : '')} data-testid="mesh-scene" />
}

/**
 * The clipping plane of a section, or null without one.
 *
 * The plane keeps the side its normal points to: coordinate >= pos, or <= pos when flipped. The z stretch moves a z
 * plane with the drawing.
 */
function sectionPlane(section, zScale) {
  if (!section) return null
  const side = section.flip ? -1 : 1
  const stretch = section.axis === 'z' ? zScale : 1
  return new THREE.Plane(AXIS[section.axis].clone().multiplyScalar(side), -side * section.pos * stretch)
}

/** The cut faces and mesh lines of the visible volumes in the section plane. */
function buildCutGroup(cuts, visible, display) {
  const group = new THREE.Group()
  for (const [name, cut] of Object.entries(cuts)) {
    if (!visible.has(name)) continue
    if (cut.triangles?.length && display !== 'mesh') {
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.BufferAttribute(cut.triangles, 3))
      if (cut.colors) geometry.setAttribute('color', new THREE.BufferAttribute(cut.colors, 3))
      const faces = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        color: cut.colors ? '#ffffff' : cut.color, vertexColors: !!cut.colors, transparent: !cut.colors,
        opacity: cut.colors ? 1 : 0.55, side: THREE.DoubleSide, depthWrite: !!cut.colors,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      }))
      group.add(faces)
    }
    if (cut.lines?.length) {
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.BufferAttribute(cut.lines, 3))
      group.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: display === 'solid' ? cut.color : '#101010' })))
    }
  }
  return group
}

function disposeCut(t) {
  if (!t?.cut) return
  t.world.remove(t.cut)
  disposeTree(t.cut)
  t.cut = null
}

function disposeEntry(entry) {
  disposeTree(entry.group)
}

/** A layer's three.js group: its faces (unless it is a 1D layer) and its element edges, sharing one position buffer. */
function buildEntry(layer) {
  const group = new THREE.Group()
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(layer.positions, 3))
  const entry = { group, layer, solid: null, edges: null }
  if (layer.dim !== 1) {
    geometry.setIndex(new THREE.BufferAttribute(layer.indices, 1))
    if (layer.colors) geometry.setAttribute('color', new THREE.BufferAttribute(layer.colors, 3))
    entry.solid = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
      color: layer.colors ? '#ffffff' : layer.color, vertexColors: !!layer.colors,
      side: THREE.DoubleSide, transparent: layer.opacity < 1, opacity: layer.opacity,
      depthWrite: layer.opacity >= 1, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    }))
    group.add(entry.solid)
  }
  const edgeGeometry = new THREE.BufferGeometry()
  edgeGeometry.setAttribute('position', geometry.getAttribute('position'))
  edgeGeometry.setIndex(new THREE.BufferAttribute(layer.dim === 1 ? layer.indices : triangleEdges(layer.indices), 1))
  entry.edges = new THREE.LineSegments(edgeGeometry, new THREE.LineBasicMaterial({
    color: EDGE_OVER_FACES_COLOR, transparent: true, opacity: EDGE_OVER_FACES_OPACITY,
  }))
  group.add(entry.edges)
  return entry
}
