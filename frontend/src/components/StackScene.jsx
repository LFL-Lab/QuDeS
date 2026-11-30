import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { BRIDGE_FILM, BRIDGE_TOP, VIEWS, archOutline, framing, stretchZ, stretchedBounds } from '../utils/stackGeometry.js'
import { BUMP_VERTICES } from '../utils/bumpRules.js'
import { disposeTree } from '../utils/disposeTree.js'

// Size of the corner axes triad, in CSS px.
const TRIAD_PX = 96
// Offset of the triad from the canvas's bottom-left corner, in px.
const TRIAD_MARGIN_PX = 8

const GOLD_METAL = '#e3b43c'
const GROUND_TINT = '#8b93a3' // gray the chip color is blended toward for the ground plane
const DEFAULT_BRIDGE_COLOR = '#ff5a36'
// Bumps are pink and hardstops teal: both stand out against either theme's background and apart from the metal (gold)
// and the underbump metal (gray).
const BUMP_COLOR = '#e8609c'
const HARDSTOP_COLOR = '#2ec4b6'
const UBM_COLOR = '#8f9bab'

/** three.js shapes from polygons given as [outer ring, ...hole rings] of [x, y] points. Degenerate rings are skipped. */
function shapesOf(polygons) {
  const out = []
  for (const poly of polygons) {
    const [outer, ...holes] = poly
    if (!outer || outer.length < 3) continue
    const shape = new THREE.Shape(outer.map((p) => new THREE.Vector2(p[0], p[1])))
    for (const h of holes) if (h.length >= 3) shape.holes.push(new THREE.Path(h.map((p) => new THREE.Vector2(p[0], p[1]))))
    out.push(shape)
  }
  return out
}

/**
 * The three.js drawing of a chip stack. It only draws; StackView3D decides what is shown.
 *
 * Left drag turns the stack about the point looked at with z staying up, a turntable like the mesh viewer. Right or
 * middle drag pans, the wheel zooms toward the pointer, and a double-click on a part makes it the point turned about.
 * A corner triad shows which way x (red), y (green) and z (blue) point.
 *
 * @param {object} props
 * @param {object} props.plan `scenePlan()` of the build: the chips with their slabs and patterned faces, and the bumps
 *   and hardstops, all in mm.
 * @param {number} [props.zScale] Stretches the height of everything but the substrates, because a bump is a few um
 *   tall between chips hundreds of um thick.
 * @param {boolean} [props.stretchMetal] When false, the chips' metal keeps its own thickness under the stretch.
 * @param {Set<string>} [props.hidden] Ids of the chips not drawn.
 * @param {number} [props.opacity] Opacity of the substrates, down to nearly clear so every chip's structures show.
 * @param {boolean} [props.showSubstrates] When false, the slabs and their outlines are not drawn.
 * @param {boolean} [props.showMetal] When false, the metal films and airbridges are not drawn.
 * @param {boolean} [props.showFixtures] When false, the bumps, hardstops and underbumps are not drawn.
 * @param {{name: string, n: number}|null} [props.view] Look from a named side of VIEWS; `n` changes with every request.
 * @param {*} [props.fitKey] Frames the stack whenever it changes.
 * @param {{axis: 'x'|'y'|'z', pos: number, flip: boolean}|null} [props.section] Cuts everything by a plane at `pos`
 *   (mm; z as built, before the height stretch). The side toward +axis is kept, or the other side with `flip`, and
 *   each cut substrate shows its filled section.
 * @returns {JSX.Element} The host element of the WebGL canvas.
 */
export default function StackScene({ plan, zScale = 1, stretchMetal = true, hidden, opacity = 0.25, showSubstrates = true, showMetal = true, showFixtures = true, view = null, fitKey = 0, section = null }) {
  const host = useRef(null)
  const three = useRef(null)
  const planRef = useRef(plan)
  planRef.current = plan
  const zRef = useRef(zScale)
  zRef.current = zScale
  const metalRef = useRef(stretchMetal)
  metalRef.current = stretchMetal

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
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.localClippingEnabled = true // for the section plane
    el.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    const world = new THREE.Group() // holds everything the height stretch moves
    scene.add(world)
    scene.add(new THREE.AmbientLight(0xffffff, 1.6))
    const sun = new THREE.DirectionalLight(0xffffff, 1.4)
    sun.position.set(1, -2, 3)
    scene.add(sun)
    const camera = new THREE.PerspectiveCamera(40, 1, 0.001, 1e4)
    camera.up.set(0, 0, 1)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = false
    controls.zoomToCursor = true
    controls.screenSpacePanning = true
    controls.rotateSpeed = 0.8
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN }

    const triad = new THREE.Scene()
    triad.add(new THREE.AxesHelper(1))
    const triadCamera = new THREE.OrthographicCamera(-1.5, 1.5, 1.5, -1.5, 0.1, 20)

    const state = { w: 800, h: 500 }
    const render = () => {
      renderer.setScissorTest(false)
      renderer.setViewport(0, 0, state.w, state.h)
      renderer.autoClear = true
      renderer.render(scene, camera)
      triadCamera.position.copy(camera.position).sub(controls.target).normalize().multiplyScalar(5)
      triadCamera.up.copy(camera.up)
      triadCamera.lookAt(0, 0, 0)
      renderer.autoClear = false
      renderer.clearDepth()
      renderer.setScissorTest(true)
      renderer.setViewport(TRIAD_MARGIN_PX, TRIAD_MARGIN_PX, TRIAD_PX, TRIAD_PX)
      renderer.setScissor(TRIAD_MARGIN_PX, TRIAD_MARGIN_PX, TRIAD_PX, TRIAD_PX)
      renderer.render(triad, triadCamera)
      renderer.setScissorTest(false)
      renderer.autoClear = true
      const p = camera.position
      el.dataset.camera = [p.x, p.y, p.z].map((v) => v.toFixed(3)).join(',')
    }
    // The near and far planes follow the zoom, so a close look at the gap between two chips is not cut away.
    const fitClipping = () => {
      const d = camera.position.distanceTo(controls.target)
      camera.near = Math.max(d / 2000, 1e-6)
      camera.far = Math.max(d * 400, (three.current?.radius ?? 1) * 50)
      camera.updateProjectionMatrix()
    }
    controls.addEventListener('change', () => {
      fitClipping()
      render()
    })
    // A double-click on a part makes it the point turned about. A point cut away by the section does not count.
    const raycaster = new THREE.Raycaster()
    const onDouble = (ev) => {
      const t = three.current
      if (!t?.content) return
      const rect = renderer.domElement.getBoundingClientRect()
      const ndcX = ((ev.clientX - rect.left) / rect.width) * 2 - 1
      const ndcY = -((ev.clientY - rect.top) / rect.height) * 2 + 1
      raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera)
      const shown = (o) => {
        for (let q = o; q; q = q.parent) if (!q.visible) return false
        return true
      }
      const clippedAway = (h) => (h.object.material.clippingPlanes ?? []).some((pl) => pl.distanceToPoint(h.point) < 0)
      const hit = raycaster
        .intersectObject(t.content.group, true)
        .find((h) => h.object.isMesh && shown(h.object) && !clippedAway(h))
      if (!hit) return
      camera.position.add(hit.point.clone().sub(controls.target))
      controls.target.copy(hit.point)
      controls.update()
    }
    renderer.domElement.addEventListener('dblclick', onDouble)
    const resize = () => {
      state.w = el.clientWidth || 800
      state.h = el.clientHeight || 500
      renderer.setSize(state.w, state.h, false)
      renderer.domElement.style.width = '100%'
      renderer.domElement.style.height = '100%'
      camera.aspect = state.w / state.h
      camera.updateProjectionMatrix()
      render()
    }
    const ro = new ResizeObserver(resize)
    ro.observe(el)
    three.current = { renderer, scene, world, camera, controls, render, content: null, resize, radius: 1, fitClipping }
    resize()
    return () => {
      renderer.domElement.removeEventListener('dblclick', onDouble)
      ro.disconnect()
      controls.dispose()
      if (three.current.content) disposeTree(three.current.content.group)
      if (three.current.caps) disposeTree(three.current.caps)
      renderer.dispose()
      renderer.forceContextLoss() // browsers keep only about 16 WebGL contexts, so give this one back now
      renderer.domElement.remove()
      three.current = null
    }
  }, [])

  // The chips, their patterned faces and the bumps, rebuilt when the build changes.
  useEffect(() => {
    const t = three.current
    if (!t) return
    if (t.content) {
      t.world.remove(t.content.group)
      disposeTree(t.content.group)
      t.content = null
    }
    if (!plan) return t.render()
    const group = new THREE.Group()
    const chips = new Map()
    for (const c of plan.chips) {
      const g = new THREE.Group()
      const slab = new THREE.Mesh(
        new THREE.BoxGeometry(c.size[0], c.size[1], c.z1 - c.z0),
        new THREE.MeshBasicMaterial({ color: c.color, transparent: true, opacity: 0.25, depthWrite: false }),
      )
      slab.position.set(c.center[0], c.center[1], (c.z0 + c.z1) / 2)
      slab.userData.z = (c.z0 + c.z1) / 2 // height before the stretch; restyle places everything again
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(slab.geometry), new THREE.LineBasicMaterial({ color: c.color }))
      edges.position.copy(slab.position)
      edges.userData.z = slab.userData.z
      g.add(slab, edges)
      const film = (polygons, color, name, lift) => {
        const shapes = shapesOf(polygons)
        if (!shapes.length) return null
        // The base metal is a solid of its own thickness on the face, and the underbump plates stand on its top. It is
        // centered in z so the height stretch can thicken it. Ground and metal are the same film, kept apart on screen
        // only by their depth offsets.
        const geometry = new THREE.ExtrudeGeometry(shapes, { depth: c.film, bevelEnabled: false, curveSegments: 1 })
        geometry.translate(0, 0, -c.film / 2)
        const mesh = new THREE.Mesh(
          geometry,
          new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -lift, polygonOffsetUnits: -lift }),
        )
        // A flipped chip's own frame is mirrored about the y axis, then moved to where the chip is.
        mesh.scale.x = c.flipped ? -1 : 1
        mesh.position.set(c.center[0], c.center[1], c.face + (c.dir * c.film) / 2)
        mesh.userData.span = [c.face, c.face + c.dir * c.film, c.film]
        mesh.name = name
        g.add(mesh)
        return mesh
      }
      const ground = film(c.ground, new THREE.Color(c.color).lerp(new THREE.Color(GROUND_TINT), 0.6), 'ground', 1)
      const metal = film(c.metal, GOLD_METAL, 'metal', 2)
      // Each airbridge span is an arch BRIDGE_FILM thick whose top is BRIDGE_TOP above the base metal's top. Its feet are
      // that much metal lying on the landing pads. Both are drawn in the chip's frame, mirrored with a flipped chip.
      const bridges = new THREE.Group()
      bridges.name = 'airbridges'
      const base = c.face + c.dir * c.film // top of the base metal, or its underside on a flipped chip
      const bridgeMaterial = new THREE.MeshStandardMaterial({ color: c.bridgeColor ?? DEFAULT_BRIDGE_COLOR, metalness: 0.3, roughness: 0.45, side: THREE.DoubleSide })
      for (const a of c.airbridges ?? []) {
        const parts = []
        const arch = new THREE.ExtrudeGeometry(new THREE.Shape(archOutline(a.span).map(([x, z]) => new THREE.Vector2(x, z))), { depth: a.width, bevelEnabled: false, curveSegments: 1 })
        arch.rotateX(Math.PI / 2) // stands the (x, z) outline upright, with its width along y
        arch.translate(0, a.width / 2, 0)
        parts.push(arch)
        const feet = shapesOf(a.feet)
        if (feet.length) parts.push(new THREE.ExtrudeGeometry(feet, { depth: BRIDGE_FILM, bevelEnabled: false, curveSegments: 1 }))
        for (const geometry of parts) {
          geometry.rotateZ((a.angle * Math.PI) / 180)
          geometry.translate(a.x, a.y, -BRIDGE_TOP / 2) // centered in z, so the height stretch can raise it
          if (c.dir < 0) geometry.scale(1, 1, -1) // hanging from a flipped chip's face
          const mesh = new THREE.Mesh(geometry, bridgeMaterial)
          mesh.scale.x = c.flipped ? -1 : 1
          mesh.position.set(c.center[0], c.center[1], base + (c.dir * BRIDGE_TOP) / 2)
          mesh.userData.span = [base, base + c.dir * BRIDGE_TOP, BRIDGE_TOP]
          mesh.name = `airbridge:${a.id}`
          bridges.add(mesh)
        }
      }
      g.add(bridges)
      group.add(g)
      chips.set(c.id, { group: g, slab, edges, ground, metal, bridges })
    }
    const fixtures = new THREE.Group()
    for (const f of plan.fixtures) {
      const h = Math.max(f.z1 - f.z0, 1e-4)
      const geometry = f.shape === 'square' ? new THREE.BoxGeometry(f.size, f.size, h) : new THREE.CylinderGeometry(f.size / 2, f.size / 2, h, BUMP_VERTICES)
      if (f.shape !== 'square') geometry.rotateX(Math.PI / 2) // turns the cylinder's axis along z
      const color = f.kind === 'bump' ? BUMP_COLOR : HARDSTOP_COLOR
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, metalness: 0.3, roughness: 0.5 }))
      mesh.position.set(f.x, f.y, (f.z0 + f.z1) / 2)
      mesh.userData.span = [f.z0, f.z1, h]
      mesh.name = f.id
      fixtures.add(mesh)
    }
    // At both ends of each bump sits the underbump metal (UBM): a thin plate on each chip's base metal. A merged group
    // of bumps gets one rectangle.
    for (const u of plan.underbumps ?? []) {
      const r = u.middle
      const plate = new THREE.Mesh(new THREE.BoxGeometry(r[2] - r[0], r[3] - r[1], u.ubm), new THREE.MeshStandardMaterial({ color: UBM_COLOR, metalness: 0.2, roughness: 0.6 }))
      plate.position.set((r[0] + r[2]) / 2, (r[1] + r[3]) / 2, u.z + u.dir * (u.film + u.ubm / 2))
      plate.userData.span = [u.z + u.dir * u.film, u.z + u.dir * (u.film + u.ubm), u.ubm]
      plate.name = `${u.owner}:middle${u.dir < 0 ? ':down' : ''}`
      fixtures.add(plate)
    }
    group.add(fixtures)
    t.world.add(group)
    t.content = { group, chips, fixtures }
    t.restyle?.()
    t.render()
  }, [plan])

  // What is shown, how clear the chips are and how tall everything is drawn.
  useEffect(() => {
    const t = three.current
    if (!t) return
    const restyle = () => {
      if (!t.content) return
      // Place every object again at its stretched height. The substrates keep their thickness.
      const m = stretchZ(planRef.current, zScale, { metal: stretchMetal })
      t.content.group.traverse((o) => {
        if (o.userData.z !== undefined) o.position.z = m(o.userData.z)
        if (o.userData.span) {
          const [a, b, h] = o.userData.span
          o.position.z = (m(a) + m(b)) / 2
          o.scale.z = Math.abs(m(b) - m(a)) / h || 1
        }
      })
      for (const [id, o] of t.content.chips) {
        o.group.visible = !hidden?.has(id)
        o.slab.material.opacity = opacity
        o.slab.visible = showSubstrates && opacity > 0.001
        o.edges.visible = showSubstrates
        if (o.ground) o.ground.visible = showMetal
        if (o.metal) o.metal.visible = showMetal
        o.bridges.visible = showMetal
      }
      t.content.fixtures.visible = showFixtures
      cut(m)
    }
    // The section clips every material by the plane and draws it from both sides, so a cut solid shows its inside.
    // Where the plane crosses a substrate, that rectangle is filled in the chip's color.
    const cut = (m) => {
      if (t.caps) {
        t.world.remove(t.caps)
        disposeTree(t.caps)
        t.caps = null
      }
      const k = section ? ['x', 'y', 'z'].indexOf(section.axis) : -1
      const at = k === 2 ? m(section.pos) : section?.pos
      const side = section?.flip ? -1 : 1
      const normal = new THREE.Vector3(...[0, 1, 2].map((i) => (i === k ? side : 0)))
      const plane = k >= 0 ? new THREE.Plane(normal, -side * at) : null
      t.content.group.traverse((o) => {
        if (!o.material) return
        if (o.userData.side === undefined) o.userData.side = o.material.side
        o.material.clippingPlanes = plane ? [plane] : null
        o.material.side = plane ? THREE.DoubleSide : o.userData.side
        o.material.needsUpdate = true
      })
      if (!plane || !showSubstrates) return
      const caps = new THREE.Group()
      caps.name = 'section'
      for (const c of planRef.current.chips) {
        if (hidden?.has(c.id)) continue
        const lo = [c.center[0] - c.size[0] / 2, c.center[1] - c.size[1] / 2, m(c.z0)]
        const hi = [c.center[0] + c.size[0] / 2, c.center[1] + c.size[1] / 2, m(c.z1)]
        if (at < lo[k] || at > hi[k]) continue
        const [u, v] = [0, 1, 2].filter((i) => i !== k) // the two axes the section spans
        const corners = [[lo[u], lo[v]], [hi[u], lo[v]], [hi[u], hi[v]], [lo[u], hi[v]]].map(([a, b]) => {
          const q = [0, 0, 0]
          q[k] = at
          q[u] = a
          q[v] = b
          return new THREE.Vector3(...q)
        })
        const face = new THREE.BufferGeometry().setFromPoints([corners[0], corners[1], corners[2], corners[0], corners[2], corners[3]])
        const fill = new THREE.Mesh(face, new THREE.MeshBasicMaterial({ color: c.color, transparent: true, opacity: Math.max(opacity, 0.55), side: THREE.DoubleSide, depthWrite: false }))
        fill.name = `section:${c.id}`
        const outline = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(corners), new THREE.LineBasicMaterial({ color: c.color }))
        caps.add(fill, outline)
      }
      t.world.add(caps)
      t.caps = caps
    }
    t.restyle = restyle
    restyle()
    t.render()
  }, [plan, zScale, stretchMetal, hidden, opacity, showSubstrates, showMetal, showFixtures, section?.axis, section?.pos, section?.flip]) // eslint-disable-line react-hooks/exhaustive-deps

  // Looks at the stack from one side and frames it.
  const look = (name) => {
    const t = three.current
    const p = planRef.current
    if (!t || !p) return
    const { center, radius } = framing(stretchedBounds(p, zRef.current, { metal: metalRef.current }), 1)
    const v = VIEWS[name] ?? VIEWS.iso
    // The turntable needs z to stay up, so a view straight down or up is tilted a hair toward -y. That keeps +y up on
    // the screen.
    const dir = new THREE.Vector3(...v.dir).normalize()
    if (Math.abs(dir.z) > 0.999) dir.set(0, -1e-3, Math.sign(dir.z)).normalize()
    t.camera.up.set(0, 0, 1)
    t.camera.position.set(center[0] + dir.x * radius * 3, center[1] + dir.y * radius * 3, center[2] + dir.z * radius * 3)
    t.controls.target.set(...center)
    t.radius = radius
    t.controls.update()
    t.fitClipping()
    t.render()
    t.render()
  }
  useEffect(() => look('iso'), [fitKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (view) look(view.name)
  }, [view?.n]) // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={host} className="stack-scene" data-testid="stack-scene" />
}
