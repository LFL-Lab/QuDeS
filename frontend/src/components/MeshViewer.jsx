import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useThemeChange } from '../hooks/useThemeChange.js'
import { meshEdges, project, unionBox, VIEW_PRESETS } from '../utils/results.js'
import './MeshViewer.css'

// Above this many triangles the painter's sort is too slow to redraw while dragging, so only edges are drawn.
const MAX_FILL_TRIANGLES = 60000
// While dragging, at most about this many edges are drawn (every k-th edge of a bigger mesh).
const MAX_EDGES_DRAGGING = 40000
// The narrowest canvas (CSS px).
const MIN_WIDTH_PX = 320
// The share of the canvas's smaller side the model fills at zoom 1.
const FILL_FRACTION = 0.92
// Triangles smaller than this on screen are not filled (twice the area, CSS px²).
const MIN_FILL_AREA = 0.05
// Rotation per pixel of drag (rad).
const ROTATE_PER_PX = 0.008
// Zoom per wheel pixel, and the zoom range.
const WHEEL_STEP = 0.0015
const MIN_ZOOM = 0.1
const MAX_ZOOM = 60

// The camera of a view preset, unzoomed and centered.
function presetCamera(preset) {
  return { ...VIEW_PRESETS[preset], zoom: 1, panX: 0, panY: 0 }
}

function prepare(obj) {
  return {
    ...obj,
    edges: meshEdges(obj.triangles),
    xyz: Float32Array.from(obj.vertices),
  }
}

/**
 * A 3D mesh viewer on a plain 2D canvas, with no WebGL dependency.
 *
 * It draws an orthographic projection and has the usual CAD mouse: a left drag rotates, a right or middle drag (or
 * Shift + left) pans, and the wheel zooms towards the pointer. A drag goes on outside the canvas until the button is let
 * go, and a double-click resets the view.
 *
 * @param {object} props
 * @param {{ name: string, color: string, vertices: number[], triangles: number[], bbox?: number[] }[]} props.objects
 *   The meshes. `vertices` are xyz triples and `triangles` vertex index triples.
 * @param {'wire'|'solid'} [props.mode] Edges only, or flat-shaded triangles drawn back to front plus edges.
 * @param {number} [props.zStretch] Stretches the height.
 * @param {string} [props.preset] The view preset, a key of VIEW_PRESETS.
 * @param {number} [props.presetKey] Changes on every preset button press, so pressing the same preset re-aims the camera.
 * @param {number} [props.height] The canvas height (CSS px).
 */
export default function MeshViewer({ objects, mode = 'wire', zStretch = 1, preset = 'iso', presetKey = 0, height = 560 }) {
  const canvas = useRef(null)
  const wrap = useRef(null)
  const [size, setSize] = useState({ w: 800, h: height })
  const [cam, setCam] = useState(presetCamera(preset))
  const dragging = useRef(null)
  const [moving, setMoving] = useState(false)
  // The background and edge colors come from the theme, so a theme change redraws.
  const theme = useThemeChange()

  const prepared = useMemo(() => objects.map(prepare), [objects])
  const box = useMemo(() => unionBox(objects.map((o) => o.bbox || bboxOf(o.vertices))), [objects])

  // A preset button press (new presetKey) re-aims the camera.
  const presetId = `${preset}:${presetKey}`
  const [seenPreset, setSeenPreset] = useState(presetId)
  if (seenPreset !== presetId) {
    setSeenPreset(presetId)
    setCam(presetCamera(preset))
  }

  useEffect(() => {
    const el = wrap.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const measure = () => setSize({ w: Math.max(MIN_WIDTH_PX, el.clientWidth), h: height })
    const resizeObserver = new ResizeObserver(measure)
    resizeObserver.observe(el)
    measure()
    return () => resizeObserver.disconnect()
  }, [height])

  const draw = useCallback(() => {
    const cv = canvas.current
    if (!cv) return
    const dpr = window.devicePixelRatio || 1
    cv.width = size.w * dpr
    cv.height = size.h * dpr
    const ctx = cv.getContext('2d')
    // jsdom has no 2D context.
    if (!ctx) return
    ctx.scale(dpr, dpr)
    const css = getComputedStyle(cv)
    ctx.fillStyle = css.getPropertyValue('--mesh-bg').trim() || '#16181d'
    ctx.fillRect(0, 0, size.w, size.h)
    if (!box) return

    const center = [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2]
    const view = { yaw: cam.yaw, pitch: cam.pitch, center, zScale: zStretch }
    const radius = Math.max(
      1e-9,
      Math.hypot(box[3] - box[0], box[4] - box[1], (box[5] - box[2]) * zStretch) / 2,
    )
    const scale = (Math.min(size.w, size.h) / 2 / radius) * FILL_FRACTION * cam.zoom
    const ox = size.w / 2 + cam.panX
    const oy = size.h / 2 + cam.panY

    // Project every vertex once, to screen x, y and depth.
    const projected = prepared.map((o) => {
      const n = o.xyz.length / 3
      const p = new Float32Array(n * 3)
      for (let i = 0; i < n; i++) {
        const [sx, sy, depth] = project(o.xyz[3 * i], o.xyz[3 * i + 1], o.xyz[3 * i + 2], view)
        p[3 * i] = ox + sx * scale
        p[3 * i + 1] = oy - sy * scale
        p[3 * i + 2] = depth
      }
      return p
    })

    const triangleTotal = prepared.reduce((a, o) => a + o.triangles.length / 3, 0)
    if (mode === 'solid' && triangleTotal <= MAX_FILL_TRIANGLES) {
      // Each triangle as [object index, a, b, c, mean depth, twice its screen area].
      const triangles = []
      prepared.forEach((o, oi) => {
        const p = projected[oi]
        for (let i = 0; i < o.triangles.length; i += 3) {
          const a = o.triangles[i] * 3
          const b = o.triangles[i + 1] * 3
          const c = o.triangles[i + 2] * 3
          // The z of the screen-space normal; screen y points down, hence the sign.
          const cross = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a])
          triangles.push([oi, a, b, c, (p[a + 2] + p[b + 2] + p[c + 2]) / 3, Math.abs(cross)])
        }
      })
      triangles.sort((u, v) => u[4] - v[4])
      ctx.globalAlpha = 0.85
      for (const [oi, a, b, c, , area] of triangles) {
        const p = projected[oi]
        if (area < MIN_FILL_AREA) continue
        ctx.fillStyle = prepared[oi].color
        ctx.beginPath()
        ctx.moveTo(p[a], p[a + 1])
        ctx.lineTo(p[b], p[b + 1])
        ctx.lineTo(p[c], p[c + 1])
        ctx.closePath()
        ctx.fill()
      }
      ctx.globalAlpha = 1
    }

    // Edges. While dragging a big mesh, draw every k-th edge.
    const edgeTotal = prepared.reduce((a, o) => a + o.edges.length / 2, 0)
    const skip = moving && edgeTotal > MAX_EDGES_DRAGGING ? Math.ceil(edgeTotal / MAX_EDGES_DRAGGING) : 1
    ctx.lineWidth = 1
    ctx.globalAlpha = mode === 'solid' ? 0.55 : 0.9
    prepared.forEach((o, oi) => {
      const p = projected[oi]
      ctx.strokeStyle = mode === 'solid' ? css.getPropertyValue('--mesh-edge').trim() || '#000' : o.color
      ctx.beginPath()
      for (let e = 0; e < o.edges.length; e += 2 * skip) {
        const a = o.edges[e] * 3
        const b = o.edges[e + 1] * 3
        ctx.moveTo(p[a], p[a + 1])
        ctx.lineTo(p[b], p[b + 1])
      }
      ctx.stroke()
    })
    ctx.globalAlpha = 1
  }, [prepared, box, cam, size, mode, zStretch, moving])

  useEffect(() => {
    draw()
  }, [draw, theme])

  function onDown(e) {
    e.preventDefault()
    // Keep the drag when the pointer leaves the canvas.
    e.currentTarget.setPointerCapture?.(e.pointerId)
    dragging.current = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 1 || e.button === 2 }
    setMoving(true)
  }

  function onMove(e) {
    const drag = dragging.current
    if (!drag) return
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    drag.x = e.clientX
    drag.y = e.clientY
    setCam((c) => {
      if (drag.pan) return { ...c, panX: c.panX + dx, panY: c.panY + dy }
      // The model follows the mouse, as in the 3D model views: dragging right turns the side facing you to the right,
      // and dragging down tilts its top towards you.
      return {
        ...c,
        yaw: c.yaw + dx * ROTATE_PER_PX,
        pitch: Math.max(-Math.PI / 2, Math.min(Math.PI / 2, c.pitch + dy * ROTATE_PER_PX)),
      }
    })
  }

  function onUp(e) {
    if (e?.pointerId !== undefined) e.currentTarget.releasePointerCapture?.(e.pointerId)
    dragging.current = null
    setMoving(false)
  }

  // React's onWheel is passive; a native listener can stop the page scrolling.
  useEffect(() => {
    const cv = canvas.current
    if (!cv) return undefined
    // Zoom towards the pointer, keeping the point under it in place. The drawing is centered on the canvas plus the pan.
    const wheel = (e) => {
      e.preventDefault()
      const rect = cv.getBoundingClientRect()
      const mx = e.clientX - rect.left - rect.width / 2
      const my = e.clientY - rect.top - rect.height / 2
      setCam((c) => {
        const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, c.zoom * Math.exp(-e.deltaY * WHEEL_STEP)))
        const factor = zoom / c.zoom
        return { ...c, zoom, panX: mx - (mx - c.panX) * factor, panY: my - (my - c.panY) * factor }
      })
    }
    cv.addEventListener('wheel', wheel, { passive: false })
    return () => cv.removeEventListener('wheel', wheel)
  }, [])

  return (
    <div className="meshviewer" ref={wrap} data-tour="mesh-viewer">
      <canvas
        ref={canvas}
        style={{ width: size.w, height: size.h }}
        aria-label="3D mesh view"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onLostPointerCapture={onUp}
        onAuxClick={(e) => e.preventDefault()}
        onContextMenu={(e) => e.preventDefault()}
        onDoubleClick={() => setCam(presetCamera(preset))}
      />
      {!objects.length && <div className="meshviewer-empty muted">Tick objects in the list to draw their mesh.</div>}
      <div className="meshviewer-hint muted">Drag: rotate · right / middle drag: pan · wheel: zoom at the pointer · double-click: reset</div>
    </div>
  )
}

/** The bounding box [x0, y0, z0, x1, y1, z1] of xyz triples, or null for none. */
function bboxOf(v) {
  if (!v.length) return null
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (let i = 0; i < v.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      b[k] = Math.min(b[k], v[i + k])
      b[k + 3] = Math.max(b[k + 3], v[i + k])
    }
  }
  return b
}
