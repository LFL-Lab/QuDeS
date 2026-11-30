import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { TrackballControls } from 'three/examples/jsm/controls/TrackballControls.js'
import { Loader2, Maximize2, X } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import { VIEWS, framing } from '../utils/stackGeometry.js'
import { BUMP_VERTICES } from '../utils/bumpRules.js'
import { disposeTree } from '../utils/disposeTree.js'
import './SimModel3D.css'

const COLORS = { substrate: '#7c8aa5', box: '#38bdf8', metal: '#e3b43c', wave: '#ef4444', lumped: '#22c55e', bumps: '#a855f7', hardstops: '#94a3b8', fill: '#84cc16' }
// The smallest box or post height drawn (um), so a zero-thickness part still has a geometry.
const MIN_HEIGHT_UM = 1e-6
// How far the camera stands from the model's center, in units of its bounding radius.
const CAMERA_DISTANCE = 2.6

// A bump: a post along z, round (a cylinder) or square.
function bumpMesh(b, material) {
  const h = Math.max(b.z1 - b.z0, MIN_HEIGHT_UM)
  let g
  if (b.shape === 'square') {
    g = new THREE.BoxGeometry(b.size, b.size, h)
  } else {
    // The same many-sided post the Ansys model has.
    g = new THREE.CylinderGeometry(b.size / 2, b.size / 2, h, BUMP_VERTICES)
    // three.js cylinders stand along y.
    g.rotateX(Math.PI / 2)
  }
  const mesh = new THREE.Mesh(g, material)
  mesh.position.set(b.center[0], b.center[1], (b.z0 + b.z1) / 2)
  mesh.name = b.id
  return mesh
}

// three.js shapes for polygons given as [outer ring, ...holes], skipping rings of fewer than 3 points.
function shapesOf(polygons) {
  const shapes = []
  for (const poly of polygons || []) {
    const [outer, ...holes] = poly
    if (!outer || outer.length < 3) continue
    const shape = new THREE.Shape(outer.map((p) => new THREE.Vector2(p[0], p[1])))
    for (const hole of holes) {
      if (hole.length >= 3) shape.holes.push(new THREE.Path(hole.map((p) => new THREE.Vector2(p[0], p[1]))))
    }
    shapes.push(shape)
  }
  return shapes
}

// A see-through box with its edges drawn, from [x0, y0, z0, x1, y1, z1].
function boxMesh([x0, y0, z0, x1, y1, z1], color, opacity) {
  const g = new THREE.BoxGeometry(x1 - x0, y1 - y0, Math.max(z1 - z0, MIN_HEIGHT_UM))
  const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false }))
  mesh.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2)
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g), new THREE.LineBasicMaterial({ color }))
  edges.position.copy(mesh.position)
  const grp = new THREE.Group()
  grp.add(mesh, edges)
  return grp
}

// A port: a see-through quad with its outline, from its four corners.
function quadMesh(corners, color) {
  const g = new THREE.BufferGeometry()
  const [a, b, c, d] = corners
  g.setAttribute('position', new THREE.Float32BufferAttribute([...a, ...b, ...c, ...a, ...c, ...d], 3))
  const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false }))
  const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(corners.map((p) => new THREE.Vector3(...p))),
    new THREE.LineBasicMaterial({ color }))
  const grp = new THREE.Group()
  grp.add(mesh, line)
  return grp
}

// The substrate: a group of one box per chip plus the gap fills for a chip stack, else the one box.
function substrateParts(scene) {
  if (!scene.substrates) return boxMesh(scene.substrate, COLORS.substrate, 0.35)
  const substrate = new THREE.Group()
  for (const s of scene.substrates) {
    const m = boxMesh(s.box, COLORS.substrate, 0.35)
    m.name = s.chip
    substrate.add(m)
  }
  for (const f of scene.gap_fills ?? []) substrate.add(boxMesh(f, COLORS.fill, 0.2))
  return substrate
}

// A group of posts sharing one material, or null when there are none.
function postParts(posts, material) {
  if (!posts?.length) return null
  const group = new THREE.Group()
  const mat = material()
  for (const b of posts) group.add(bumpMesh(b, mat))
  return group
}

// Each layer's metal at its height: extruded when it is solid and thick, else a flat sheet.
function metalParts(layers) {
  const metal = new THREE.Group()
  for (const L of layers) {
    const shapes = shapesOf(L.polygons)
    if (!shapes.length) continue
    // The polygon offset draws the metal in front of the substrate face it lies on.
    const mat = new THREE.MeshBasicMaterial({ color: COLORS.metal, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })
    let geo
    if (L.solid && L.z1 > L.z0) geo = new THREE.ExtrudeGeometry(shapes, { depth: L.z1 - L.z0, bevelEnabled: false })
    else geo = new THREE.ShapeGeometry(shapes)
    const mesh = new THREE.Mesh(geo, mat)
    mesh.position.z = L.z0
    mesh.name = L.name
    metal.add(mesh)
  }
  return metal
}

// The ports that have four corners, wave ports and lumped ports in their own colors.
function portParts(ports) {
  const group = new THREE.Group()
  for (const p of ports) {
    if (p.corners?.length !== 4) continue
    const q = quadMesh(p.corners, p.kind === 'wave' ? COLORS.wave : COLORS.lumped)
    q.name = p.name
    group.add(q)
  }
  return group
}

/**
 * The three.js drawing of a build's 3D model.
 *
 * Drag to rotate, right-drag to pan, and turn the wheel (or middle-drag) to zoom.
 *
 * @param {object} props
 * @param {object|null} props.scene The model from POST /sim/scene, in um.
 * @param {number} [props.zScale=1] Stretches the heights, since a metal film of a few hundred nm sits on a substrate
 *   hundreds of um thick.
 * @param {Object<string, boolean>} props.show Which parts are drawn: substrate, box, metal, ports, bumps, hardstops.
 * @param {{name: string, n: number}|null} [props.view=null] A camera view to jump to; a new `n` jumps again.
 */
export function SimModelScene({ scene, zScale = 1, show, view = null }) {
  const host = useRef(null)
  const three = useRef(null)
  const sceneRef = useRef(scene)
  sceneRef.current = scene
  const zRef = useRef(zScale)
  zRef.current = zScale

  useEffect(() => {
    const el = host.current
    let renderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
    } catch {
      el.dataset.webgl = 'unavailable'
      return undefined
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    el.appendChild(renderer.domElement)
    const s3 = new THREE.Scene()
    const world = new THREE.Group()
    s3.add(world, new THREE.AmbientLight(0xffffff, 1.6))
    const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1e7)
    camera.up.set(0, 0, 1)
    const controls = new TrackballControls(camera, renderer.domElement)
    controls.staticMoving = true
    controls.rotateSpeed = 3
    const state = { w: 800, h: 500 }
    const render = () => renderer.render(s3, camera)
    controls.addEventListener('change', render)
    const resize = () => {
      state.w = el.clientWidth || 800
      state.h = el.clientHeight || 500
      renderer.setSize(state.w, state.h, false)
      renderer.domElement.style.width = '100%'
      renderer.domElement.style.height = '100%'
      camera.aspect = state.w / state.h
      camera.updateProjectionMatrix()
      controls.handleResize()
      render()
    }
    const ro = new ResizeObserver(resize)
    ro.observe(el)
    // TrackballControls moves the camera in update(). With staticMoving there is no inertia, so the loop runs only
    // while the mouse is down or the wheel turns, and a moment after, not every frame while the page is open.
    let raf = 0
    let pressed = false
    let until = 0
    const tick = () => {
      controls.update()
      const keepGoing = pressed || performance.now() < until
      raf = keepGoing ? requestAnimationFrame(tick) : 0
    }
    // Keeps the loop running for at least `ms` more milliseconds.
    const wake = (ms) => {
      until = Math.max(until, performance.now() + ms)
      if (!raf) raf = requestAnimationFrame(tick)
    }
    const down = () => {
      pressed = true
      wake(0)
    }
    const up = () => {
      pressed = false
      wake(200)
    }
    const wheel = () => wake(300)
    const canvas = renderer.domElement
    canvas.addEventListener('pointerdown', down)
    window.addEventListener('pointerup', up)
    canvas.addEventListener('wheel', wheel, { passive: true })
    canvas.addEventListener('keydown', wheel)
    wake(0)
    three.current = { renderer, world, camera, controls, render, parts: null }
    resize()
    return () => {
      cancelAnimationFrame(raf)
      canvas.removeEventListener('pointerdown', down)
      window.removeEventListener('pointerup', up)
      canvas.removeEventListener('wheel', wheel)
      canvas.removeEventListener('keydown', wheel)
      ro.disconnect()
      controls.dispose()
      if (three.current.parts) disposeTree(three.current.parts.group)
      renderer.dispose()
      // The browser keeps only about 16 WebGL contexts, so give this one back now.
      renderer.forceContextLoss()
      renderer.domElement.remove()
      three.current = null
    }
  }, [])

  // The model, rebuilt when it changes.
  useEffect(() => {
    const t = three.current
    if (!t) return
    if (t.parts) {
      t.world.remove(t.parts.group)
      disposeTree(t.parts.group)
      t.parts = null
    }
    if (!scene) return t.render()
    const group = new THREE.Group()
    const substrate = substrateParts(scene)
    const bumps = postParts(scene.bumps, () => new THREE.MeshBasicMaterial({ color: COLORS.bumps }))
    // Silicon hardstop posts, which a region keeps.
    const hardstops = postParts(
      scene.hardstops,
      () => new THREE.MeshBasicMaterial({ color: COLORS.hardstops, transparent: true, opacity: 0.7 }),
    )
    const box = scene.box ? boxMesh(scene.box, COLORS.box, 0.04) : null
    const metal = metalParts(scene.layers)
    const ports = portParts(scene.ports)
    group.add(substrate, metal, ports)
    if (box) group.add(box)
    // The posts go last, so the parts before them keep their places in the group.
    if (bumps) group.add(bumps)
    if (hardstops) group.add(hardstops)
    t.world.add(group)
    t.parts = { group, substrate, box, metal, ports, bumps, hardstops }
    t.restyle?.()
    t.render()
  }, [scene])

  useEffect(() => {
    const t = three.current
    if (!t) return
    t.restyle = () => {
      t.world.scale.set(1, 1, zScale)
      if (!t.parts) return
      t.parts.substrate.visible = show.substrate
      if (t.parts.box) t.parts.box.visible = show.box
      t.parts.metal.visible = show.metal
      t.parts.ports.visible = show.ports
      if (t.parts.bumps) t.parts.bumps.visible = show.bumps !== false
      if (t.parts.hardstops) t.parts.hardstops.visible = show.hardstops !== false
    }
    t.restyle()
    t.render()
  }, [scene, zScale, show])

  // Points the camera at the model from one of VIEWS, framing all of it.
  const look = (name) => {
    const t = three.current
    const sc = sceneRef.current
    if (!t || !sc) return
    const { center, radius } = framing(sc.bounds, zRef.current)
    const v = VIEWS[name] ?? VIEWS.iso
    const dir = new THREE.Vector3(...v.dir).normalize()
    t.camera.up.set(...v.up)
    t.camera.position.set(
      center[0] + dir.x * radius * CAMERA_DISTANCE,
      center[1] + dir.y * radius * CAMERA_DISTANCE,
      center[2] + dir.z * radius * CAMERA_DISTANCE,
    )
    t.controls.target.set(...center)
    t.camera.near = radius / 500
    t.camera.far = radius * 100
    t.camera.updateProjectionMatrix()
    t.camera.lookAt(...center)
    t.controls.update()
    t.render()
  }
  useEffect(() => look('iso'), [scene]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (view) look(view.name)
  }, [view?.n]) // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={host} className="sim3d-scene" data-testid="sim3d-scene" />
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`

// The part toggles: the bumps and hardstops only when the model has them.
function partLabels(scene) {
  const labels = {
    substrate: scene?.substrates ? 'Substrates' : 'Substrate',
    box: 'Vacuum box',
    metal: 'Metal',
    ports: 'Ports',
  }
  if (scene?.bumps?.length) labels.bumps = 'Bumps'
  if (scene?.hardstops?.length) labels.hardstops = 'Hardstops'
  return labels
}

// The legend's opening: each chip's thickness for a stack, with its posts and gap fill, else the substrate's.
function substrateLegend(scene) {
  if (!scene.substrates) return `Substrate ${Math.round(scene.substrate[5] - scene.substrate[2])} µm`
  const chips = scene.substrates.map((s) => `${s.label} ${Math.round(s.box[5] - s.box[2])} µm${s.flipped ? ' face down' : ''}`)
  let text = `Chips: ${chips.join(', ')}`
  if (scene.bumps?.length) text += ` · ${plural(scene.bumps.length, 'bump')} (purple)`
  if (scene.hardstops?.length) text += ` · ${plural(scene.hardstops.length, 'silicon hardstop')} (gray)`
  if (scene.gap_fills?.length) text += ' · gap fill (green)'
  return text
}

// The vacuum box's size in the legend.
function boxLegend(box) {
  if (!box) return ', no vacuum box'
  return `, vacuum box ${Math.round(box[3] - box[0])} × ${Math.round(box[4] - box[1])} × ${Math.round(box[5] - box[2])} µm`
}

/**
 * The 3D model window: asks the backend for the model of the current settings and draws it with its controls.
 *
 * The model (backend/services/sim_scene.py, POST /sim/scene) holds the substrate, the vacuum box, each layer's metal at its
 * height, and the ports: wave ports standing on the box's faces and lumped ports on the metal.
 *
 * @param {object} props
 * @param {object} props.settings The simulation settings to build the model from.
 * @param {() => void} props.onClose Closes the window.
 */
export default function SimModel3D({ settings, onClose }) {
  const [state, setState] = useState({ loading: true, error: null, scene: null })
  const [zScale, setZScale] = useState(1)
  const [show, setShow] = useState({ substrate: true, box: true, metal: true, ports: true, bumps: true, hardstops: true })
  const [view, setView] = useState(null)
  useEffect(() => {
    let live = true
    api.sim
      .scene(settings)
      .then((scene) => live && setState({ loading: false, error: null, scene }))
      .catch((e) => live && setState({ loading: false, error: stripStatusLoose(String(e?.message ?? e)), scene: null }))
    return () => {
      live = false
    }
  }, [settings])
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const { scene } = state
  const waves = scene?.ports.filter((p) => p.kind === 'wave') ?? []
  const lumped = scene?.ports.filter((p) => p.kind === 'lumped') ?? []
  const toggle = (k) => setShow((s) => ({ ...s, [k]: !s[k] }))
  return (
    <div className="sim3d-backdrop" role="dialog" aria-label="3D model" onClick={onClose}>
      <div className="sim3d-window" onClick={(e) => e.stopPropagation()}>
        <div className="sim3d-head">
          <strong>3D model</strong>
          <span className="muted">what the build makes: substrate, vacuum box, metal, ports</span>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="sim3d-tools">
          {Object.entries(partLabels(scene)).map(([k, label]) => (
            <label key={k} className="sim3d-check">
              <input type="checkbox" checked={show[k]} onChange={() => toggle(k)} disabled={k === 'box' && scene && !scene.box} />
              <span className="sim3d-swatch" style={{ background: k === 'ports' ? COLORS.wave : COLORS[k] }} /> {label}
            </label>
          ))}
          <label className="sim3d-check" title="Stretch the heights: the metal is a fraction of a um on a substrate hundreds of um thick">
            Height × <input type="range" min="1" max="20" step="1" value={zScale} aria-label="Height stretch"
              onChange={(e) => setZScale(Number(e.target.value))} /> {zScale}
          </label>
          <span className="sim3d-views" role="group" aria-label="View">
            {Object.entries(VIEWS).map(([k, v]) => (
              <button key={k} type="button" className="btn btn-small" onClick={() => setView({ name: k, n: Date.now() })}>
                {k === 'iso' ? <Maximize2 size={12} /> : null} {v.label}
              </button>
            ))}
          </span>
        </div>
        <div className="sim3d-body">
          {state.loading && <p className="sim-hint"><Loader2 className="spin" size={14} /> Making the model…</p>}
          {state.error && <p className="lp-error" role="alert">{state.error}</p>}
          {scene && <SimModelScene scene={scene} zScale={zScale} show={show} view={view} />}
        </div>
        {scene && (
          <p className="sim-hint sim3d-legend">
            {substrateLegend(scene)}
            {boxLegend(scene.box)}
            {' · '}{scene.layers.length} metal layer{scene.layers.length === 1 ? '' : 's'}
            {' · '}wave ports (red): {waves.map((p) => p.name).join(', ') || 'none'}
            {' · '}lumped ports (green): {lumped.map((p) => p.name).join(', ') || 'none'}
            {scene.ports.filter((p) => p.error).map((p) => <span key={p.name} className="mesh-warning">{p.name}: {p.error}</span>)}
          </p>
        )}
      </div>
    </div>
  )
}
